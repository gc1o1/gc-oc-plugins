import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, lstatSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_OPTIONS, resolveOptions, saveOptions, userOptionsPath } from "../src/options.js";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "latex-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const legacyPath = join(root, "legacy", "options.json");
  const userPath = userOptionsPath(env);
  return { root, env, legacyPath, userPath };
}
function put(path, data) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, data); }

test("per-key precedence and validation", (t) => {
  const f = fixture(t);
  put(f.legacyPath, JSON.stringify({ dpi: 80, pdfPasses: 1, pagePreset: "letter" }));
  put(f.userPath, JSON.stringify({ dpi: 120, pdfPasses: 0, pngCommand: ["convert", "input"] }));
  const result = resolveOptions({ dpi: 200, timeoutMs: 4000, unknown: 1 }, f);
  assert.equal(result.options.dpi, 200);
  assert.equal(result.options.pdfPasses, 1);
  assert.equal(result.options.pagePreset, "letter");
  assert.deepEqual(result.options.pngCommand, ["convert", "input"]);
  assert.equal(result.options.timeoutMs, 4000);
  assert.equal(result.diagnostics.length, 2);
});

test("missing, corrupt and non-object files fall back", (t) => {
  const f = fixture(t);
  assert.deepEqual(resolveOptions({}, f).options, DEFAULT_OPTIONS);
  put(f.legacyPath, '{"dpi":90}'); put(f.userPath, "{");
  let result = resolveOptions({}, f);
  assert.equal(result.options.dpi, 90); assert.equal(result.diagnostics.length, 1);
  put(f.legacyPath, "[]");
  result = resolveOptions({}, f);
  assert.equal(result.options.dpi, DEFAULT_OPTIONS.dpi); assert.equal(result.diagnostics.length, 2);
});

test("XDG fallback, save creates directories and replaces atomically", (t) => {
  const f = fixture(t); delete f.env.XDG_CONFIG_HOME;
  assert.equal(userOptionsPath(f.env), join(f.root, ".config", "opencode", "plugin-options", "latex.json"));
  const path = saveOptions({ dpi: 123 }, f);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { dpi: 123 });
  const inode = statSync(path).ino;
  saveOptions({ dpi: 456 }, f);
  assert.notEqual(statSync(path).ino, inode);
  assert.deepEqual(readdirSync(dirname(path)), ["latex.json"]);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { dpi: 456 });
  assert.equal(resolveOptions({}, f).options.dpi, 456);
});

test("relative symlinks are followed and cycles are rejected", (t) => {
  const f = fixture(t);
  mkdirSync(dirname(f.userPath), { recursive: true });
  symlinkSync("relative.json", f.userPath);
  const target = saveOptions({ dpi: 99 }, f);
  assert.equal(target, join(dirname(f.userPath), "relative.json"));
  assert.ok(lstatSync(f.userPath).isSymbolicLink());
  rmSync(target);
  symlinkSync("latex.json", target);
  assert.throws(() => saveOptions({}, f), /symlink cycle/);
  assert.ok(lstatSync(f.userPath).isSymbolicLink());
});

test("save follows existing, chained and dangling symlinks", (t) => {
  const f = fixture(t), target = join(f.root, "target", "settings.json");
  mkdirSync(dirname(f.userPath), { recursive: true });
  mkdirSync(join(f.root, "target"));
  symlinkSync(target, join(f.root, "middle"));
  symlinkSync(join(f.root, "middle"), f.userPath);
  assert.equal(saveOptions({ dpi: 200 }, f), target);
  assert.ok(lstatSync(f.userPath).isSymbolicLink());
  assert.ok(lstatSync(join(f.root, "middle")).isSymbolicLink());
  assert.equal(JSON.parse(readFileSync(target)).dpi, 200);
  saveOptions({ dpi: 300 }, f);
  assert.ok(lstatSync(f.userPath).isSymbolicLink());
  assert.equal(resolveOptions({}, f).options.dpi, 300);
});

test("viewer defaults are text width and dark, and validate", (t) => {
  const f = fixture(t);
  const defaults = resolveOptions({}, f);
  assert.equal(defaults.options.defaultFit, "text");
  assert.equal(defaults.options.defaultDark, true);
  const explicit = resolveOptions({ defaultFit: "page", defaultDark: false }, f);
  assert.equal(explicit.options.defaultFit, "page");
  assert.equal(explicit.options.defaultDark, false);
  assert.deepEqual(explicit.diagnostics, []);
  const invalid = resolveOptions({ defaultFit: "cover", defaultDark: "yes" }, f);
  assert.equal(invalid.options.defaultFit, "text");
  assert.equal(invalid.options.defaultDark, true);
  assert.equal(invalid.diagnostics.length, 2);
  assert.ok(invalid.diagnostics.some((line) => line.includes("defaultFit")));
  assert.ok(invalid.diagnostics.some((line) => line.includes("defaultDark")));
});

test("example is generic and resolves without diagnostics", (t) => {
  const f = fixture(t);
  const example = JSON.parse(readFileSync(new URL("../options.example.json", import.meta.url), "utf8"));
  assert.deepEqual(resolveOptions(example, f).diagnostics, []);
  assert.deepEqual(example, DEFAULT_OPTIONS);
});
