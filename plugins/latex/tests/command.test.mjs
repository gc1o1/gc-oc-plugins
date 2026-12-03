import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runCommand } from "../src/command.js";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "latex-command-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), PATH: process.env.PATH || "" };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return { root, env, stage: "test-stage", cwd: root, timeoutMs: 3000 };
}
function script(f, body) {
  const path = join(f.root, "fake child script.cjs");
  writeFileSync(path, body);
  return path;
}

test("argv substitutes literally and exposes all placeholders in env", async (t) => {
  const f = fixture(t);
  const path = script(f, "console.log(JSON.stringify({args:process.argv.slice(2),env:process.env,cwd:process.cwd()}))");
  const values = { tex: "a path/$(not-a-command) 'x'.tex", pdf: "a b.pdf", outdir: f.root, jobname: "a b", dpi: 150, outPattern: "out-%d.png", outPrefix: "out a" };
  const command = [process.execPath, path, "pre-{tex}-post", "{pdf}", "{outdir}", "{jobname}", "{dpi}", "{outPattern}", "{outPrefix}", "{tex}{pdf}"];
  const result = await runCommand({ ...f, command, values });
  assert.equal(result.ok, true, result.error);
  const data = JSON.parse(result.stdout);
  assert.deepEqual(data.args, [`pre-${values.tex}-post`, values.pdf, values.outdir, values.jobname, "150", values.outPattern, values.outPrefix, values.tex + values.pdf]);
  for (const [name, value] of Object.entries({ LATEX_TEX: values.tex, LATEX_PDF: values.pdf, LATEX_OUTDIR: values.outdir, LATEX_JOBNAME: values.jobname, LATEX_DPI: "150", LATEX_OUT_PATTERN: values.outPattern, LATEX_OUT_PREFIX: values.outPrefix })) assert.equal(data.env[name], value);
  assert.equal(data.env.HOME, f.root);
  assert.equal(realpathSync(data.cwd), realpathSync(f.root));
});

test("trusted shell uses env rather than interpolating user data", async (t) => {
  const f = fixture(t);
  const path = script(f, "console.log(JSON.stringify([process.env.LATEX_TEX,process.env.LATEX_PDF]))");
  f.env.TEST_NODE = process.execPath; f.env.TEST_SCRIPT = path; f.env.latex_pdf = "stale";
  const command = process.platform === "win32" ? '"%TEST_NODE%" "%TEST_SCRIPT%"' : '"$TEST_NODE" "$TEST_SCRIPT"';
  const tex = 'spaces; $(echo unsafe) "quoted" & more';
  const result = await runCommand({ ...f, command, values: { tex } });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(JSON.parse(result.stdout), [tex, ""]);
  assert.throws(() => runCommand({ ...f, command: "echo {tex}" }), /environment variables/);
});

test("placeholder properties are snapshotted once for argv and env", async (t) => {
  const f = fixture(t); let reads = 0;
  const values = { get tex() { return ++reads === 1 ? "safe value" : "changed"; } };
  const path = script(f, "console.log(JSON.stringify([process.argv[2],process.env.LATEX_TEX]))");
  const result = await runCommand({ ...f, command: [process.execPath, path, "{tex}"], values });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(JSON.parse(result.stdout), ["safe value", "safe value"]);
  assert.equal(reads, 1);
});

test("reports missing command, nonzero and signal with stage and output", async (t) => {
  const f = fixture(t);
  const missing = await runCommand({ ...f, command: [join(f.root, "missing-executable")] });
  assert.equal(missing.ok, false); assert.match(missing.error, /test-stage:.*(ENOENT|not found)/i);
  const path = script(f, "console.log('out'); console.error('err'); process.exitCode=7");
  const failed = await runCommand({ ...f, command: [process.execPath, path] });
  assert.equal(failed.ok, false); assert.equal(failed.code, 7); assert.match(failed.error, /test-stage:.*exit 7/);
  assert.match(failed.stdout, /out/); assert.match(failed.stderr, /err/);
  if (process.platform !== "win32") {
    writeFileSync(path, "process.kill(process.pid, 'SIGTERM')");
    const killed = await runCommand({ ...f, command: [process.execPath, path] });
    assert.equal(killed.ok, false); assert.equal(killed.signal, "SIGTERM"); assert.match(killed.error, /signal SIGTERM/);
  }
});

test("caps stdout and stderr independently while draining", async (t) => {
  const f = fixture(t);
  const path = script(f, "process.stdout.write('a'.repeat(200000)); process.stderr.write('b'.repeat(200000))");
  const result = await runCommand({ ...f, command: [process.execPath, path], maxOutputBytes: 128 });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.stdout, "a".repeat(128)); assert.equal(result.stderr, "b".repeat(128));
  assert.equal(result.stdoutTruncated, true); assert.equal(result.stderrTruncated, true);
  const empty = await runCommand({ ...f, command: [process.execPath, path], maxOutputBytes: 0 });
  assert.equal(empty.stdout, ""); assert.equal(empty.stderr, ""); assert.ok(empty.stdoutTruncated && empty.stderrTruncated);
});

test("timeout kills the process group, including children holding pipes", { skip: process.platform === "win32" }, async (t) => {
  const f = fixture(t), marker = join(f.root, "survived"), ready = join(f.root, "ready");
  const descendant = join(f.root, "descendant.cjs");
  writeFileSync(descendant, "const fs=require('node:fs'); fs.writeFileSync(process.argv[3], 'ready'); setTimeout(()=>fs.writeFileSync(process.argv[2], 'survived'), 1500)");
  const parent = script(f, "require('node:child_process').spawn(process.execPath,[process.argv[2],process.argv[3],process.argv[4]],{stdio:'inherit'}); setInterval(()=>{},1000)");
  const result = await runCommand({ ...f, command: [process.execPath, parent, descendant, marker, ready], timeoutMs: 700 });
  assert.equal(existsSync(ready), true, "descendant started before timeout");
  assert.equal(result.ok, false); assert.equal(result.timedOut, true); assert.match(result.error, /test-stage:.*timed out/);
  await delay(1700);
  assert.equal(existsSync(marker), false, "descendant must not survive timeout");
});

test("rejects modes, invalid inputs and prototype-derived values", (t) => {
  const f = fixture(t);
  for (const command of ["none", "auto", " none ", ["none"], ["auto"], [], ["", "x"], ["x", 1], new Array(1), ["x", , "y"]]) {
    assert.throws(() => runCommand({ ...f, command }), TypeError);
  }
  for (const command of [["{tex}"], ["x", "{constructor}"], ["x", "{unknown}"]]) {
    assert.throws(() => runCommand({ ...f, command, values: Object.create({ tex: "inherited" }) }), TypeError);
  }
  assert.throws(() => runCommand({ ...f, command: ["x"], values: JSON.parse('{"__proto__":"surprise"}') }), /unknown placeholder/);
  const hidden = Object.defineProperty({}, "tex", { value: "bad\0value" });
  assert.throws(() => runCommand({ ...f, command: ["x"], values: hidden }), /invalid placeholder/);
  assert.throws(() => runCommand({ ...f, command: ["x"], cwd: "relative" }), /absolute/);
  assert.throws(() => runCommand({ ...f, command: ["x"], timeoutMs: 0 }), /timeoutMs/);
  assert.throws(() => runCommand({ ...f, command: ["x"], maxOutputBytes: 1048577 }), /maxOutputBytes/);
  assert.throws(() => runCommand(Object.assign(Object.create({ command: ["x"] }), f)), /command/);
});

test("server entry registers both tools", async () => {
  const plugin = (await import("../index.js")).default;
  assert.equal(plugin.id, "latex");
const names = [];
const ctx = { tool: { transform: async (fn) => { const editor = { add: (tool) => names.push(tool.name) }; await fn(editor); return { dispose() {} }; } }, options: {} };
await plugin.setup(ctx);
assert.deepEqual(names.sort(), ["latex_pdf_path", "latex_render"]);

});

test("successful parent completes though a background child holds the output pipes", { skip: process.platform === "win32" }, async (t) => {
  const f = fixture(t);
  const started = Date.now();
  // The shell exits immediately, but "sleep" inherits its stdout/stderr pipes.
  const result = await runCommand({ ...f, command: ["/bin/sh", "-c", "sleep 30 & echo done"], timeoutMs: 3000 });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.timedOut, false);
  assert.match(result.stdout, /done/);
  assert.ok(Date.now() - started < 2000, "must not wait for the background child");
});

test("argv accepts empty non-executable arguments", async (t) => {
  const f = fixture(t);
  const path = script(f, "console.log(JSON.stringify(process.argv.slice(2)))");
  const result = await runCommand({ ...f, command: [process.execPath, path, "", "x", ""] });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(JSON.parse(result.stdout), ["", "x", ""]);
});
