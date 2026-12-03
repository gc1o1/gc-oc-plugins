import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveToolchain } from "../src/toolchain.js";
import { runCommand } from "../src/command.js";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "latex-discovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = join(root, "bin with spaces"), second = join(root, "other bin");
  mkdirSync(first); mkdirSync(second);
  return { root, first, second, env: { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), PATH: [first, second].join(":") } };
}
function add(dir, name, mode = 0o755) {
  const path = join(dir, name);
  writeFileSync(path, "not an executable program", { mode });
  return path;
}
const posix = { skip: process.platform === "win32" };
const pdfNames = ["pdflatex", "xelatex", "lualatex", "tectonic", "latexmk"];
const pngNames = ["pdftoppm", "mutool", "gs", "magick"];

test("all PDF and PNG candidates follow preference rather than PATH order", posix, (t) => {
  const f = fixture(t);
  for (const name of [...pdfNames, ...pngNames]) add(f.second, name);
  add(f.first, "latexmk"); add(f.first, "magick");
  for (const name of pdfNames) {
    const result = resolveToolchain({}, { env: f.env, platform: "linux" });
    assert.equal(result.pdf.name, name); assert.equal(result.pdf.executable, join(name === "latexmk" ? f.first : f.second, name));
    rmSync(join(f.second, name));
    if (name === "latexmk") break;
  }
  // Remove the extra late-preference executables before checking exhaustion.
  rmSync(join(f.first, "latexmk"));
  assert.equal(resolveToolchain({}, { env: f.env, platform: "linux" }).pdf.mode, "unavailable");
  for (const name of pngNames) {
    const result = resolveToolchain({}, { env: f.env, platform: "linux" });
    assert.equal(result.png.name, name);
    assert.equal(result.png.executable, join(name === "magick" ? f.first : f.second, name));
    rmSync(join(f.second, name));
  }
  rmSync(join(f.first, "magick"));
  assert.match(resolveToolchain({}, { env: f.env, platform: "linux" }).png.diagnostic, /no executable found.*pdftoppm.*magick/);
});

test("skips non-executable files and directories; follows usable symlinks", posix, (t) => {
  const f = fixture(t);
  const path = add(f.first, "pdflatex", 0o644);
  mkdirSync(join(f.first, "xelatex"));
  const target = add(f.second, "actual engine");
  symlinkSync(target, join(f.first, "lualatex"));
  let result = resolveToolchain({}, { env: f.env, platform: "linux" });
  assert.equal(result.pdf.name, "lualatex");
  assert.equal(result.pdf.executable, join(f.first, "lualatex"));
  chmodSync(path, 0o755);
  result = resolveToolchain({}, { env: f.env, platform: "linux" });
  assert.equal(result.pdf.executable, path);
});

test("PATH is explicit, absolute, literal, and does not default to the host", posix, (t) => {
  const f = fixture(t); add(f.first, "pdflatex");
  for (const env of [{}, { PATH: "" }, { PATH: `:${f.first.slice(1)}:~/$TEST` }, { Path: f.first }]) {
    assert.equal(resolveToolchain({}, { env, platform: "linux" }).pdf.mode, "unavailable");
  }
  const result = resolveToolchain({}, { env: { PATH: `:${f.first}:` }, platform: "linux" });
  assert.equal(result.pdf.executable, join(f.first, "pdflatex"));
  assert.equal(resolveToolchain().pdf.mode, "unavailable");
});

test("Windows PATH/PATHEXT ordering, case-insensitive env keys and script exclusion", (t) => {
  const f = fixture(t);
  add(f.first, "pdflatex.CMD"); add(f.first, "pdflatex.BAT");
  add(f.first, "xelatex.EXE"); add(f.second, "pdflatex.EXE"); add(f.first, "pdflatex.COM");
  add(f.second, "gswin64c.EXE"); add(f.first, "gswin32c.EXE");
  const env = { Path: `${f.first};${f.second}`, PathExt: ".CMD;.EXE;.COM;.BAT" };
  let result = resolveToolchain({}, { env, platform: "win32" });
  assert.equal(result.pdf.executable, join(f.first, "pdflatex.COM"));
  assert.equal(result.png.executable, join(f.second, "gswin64c.EXE"));
  rmSync(join(f.first, "pdflatex.COM"));
  result = resolveToolchain({}, { env, platform: "win32" });
  assert.equal(result.pdf.executable, join(f.second, "pdflatex.EXE"));
  result = resolveToolchain({}, { env: { Path: f.first, PathExt: ".CMD;.BAT" }, platform: "win32" });
  assert.equal(result.pdf.mode, "unavailable");
  result = resolveToolchain({}, { env: { Path: f.first }, platform: "win32" });
  assert.equal(result.pdf.name, "xelatex");
});

test("custom and disabled modes are independent, copied, and never searched", (t) => {
  const f = fixture(t); const custom = ["renderer", "{pdf}", "{outPattern}"];
  const result = resolveToolchain({ pdfCommand: [" none "], pngCommand: custom }, { env: f.env });
  assert.equal(result.pdf.mode, "disabled"); assert.match(result.pdf.diagnostic, /disabled/);
  assert.equal(result.png.mode, "custom"); assert.deepEqual(result.png.command, custom);
  assert.notEqual(result.png.command, custom); custom[0] = "changed";
  assert.equal(result.png.command[0], "renderer"); assert.equal(result.png.executable, null);
  const shell = "trusted shell uses $LATEX_PDF";
  const reverse = resolveToolchain({ pdfCommand: shell, pngCommand: "none" }, { env: f.env });
  assert.equal(reverse.pdf.command, shell); assert.equal(reverse.png.mode, "disabled");
  assert.equal(resolveToolchain({ pdfCommand: ["auto"] }, { env: {}, platform: "linux" }).pdf.mode, "unavailable");
  for (const command of ["", "  ", [], ["x", ""], ["x", , "y"], ["x\0"], 3]) {
    assert.throws(() => resolveToolchain({ pdfCommand: command }), TypeError);
  }
});

test("all built-ins have expected flags and runner-compatible literal substitutions", posix, async (t) => {
  const f = fixture(t);
  const spy = join(f.root, "fake child.cjs");
  writeFileSync(spy, "console.log(JSON.stringify(process.argv.slice(2)))");
  const values = { tex: "input space/$(unsafe).tex", pdf: "result space/a.pdf", outdir: f.root, jobname: "name space", dpi: 123, outPattern: "output space/p-%d.png", outPrefix: "output space/p" };
  const templates = {
    pdflatex: ["-interaction=nonstopmode", "-halt-on-error", "-file-line-error", "-no-shell-escape", "-output-directory={outdir}", "-jobname={jobname}", "{tex}"],
    xelatex: ["-interaction=nonstopmode", "-halt-on-error", "-file-line-error", "-no-shell-escape", "-output-directory={outdir}", "-jobname={jobname}", "{tex}"],
    lualatex: ["-interaction=nonstopmode", "-halt-on-error", "-file-line-error", "-no-shell-escape", "-output-directory={outdir}", "-jobname={jobname}", "{tex}"],
    tectonic: ["--keep-logs", "--outdir", "{outdir}", "{tex}"],
    latexmk: ["-pdf", "-interaction=nonstopmode", "-halt-on-error", "-file-line-error", "-outdir={outdir}", "-jobname={jobname}", "-pdflatex=pdflatex -no-shell-escape %O %S", "{tex}"],
    pdftoppm: ["-png", "-r", "{dpi}", "{pdf}", "{outPrefix}"],
    mutool: ["draw", "-q", "-r", "{dpi}", "-o", "{outPattern}", "{pdf}"],
    gs: ["-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=png16m", "-r{dpi}", "-sOutputFile={outPattern}", "{pdf}"],
    magick: ["-density", "{dpi}", "{pdf}", "{outPattern}"],
  };
  for (const [name, expected] of Object.entries(templates)) {
    const executable = add(f.first, name);
    const stage = pdfNames.includes(name) ? "pdf" : "png";
    const result = resolveToolchain({}, { env: f.env, platform: "linux" })[stage];
    assert.equal(result.name, name); assert.deepEqual(result.command, [executable, ...expected]);
    // Run only a Node spy, never the fake executable or a compiler.
    const run = await runCommand({ command: [process.execPath, spy, ...result.command.slice(1)], stage, cwd: f.root, timeoutMs: 3000, values, env: f.env });
    assert.equal(run.ok, true, run.error);
    assert.deepEqual(JSON.parse(run.stdout), expected.map((arg) => arg.replace(/\{(\w+)\}/g, (_, key) => String(values[key]))));
    rmSync(executable);
  }
});
