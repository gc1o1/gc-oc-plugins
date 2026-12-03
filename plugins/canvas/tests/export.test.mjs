import test from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { exportFileName, normalizeExportDir } from "../export-path.js";

test("blank input means no directory", () => {
  assert.equal(normalizeExportDir(""), "");
  assert.equal(normalizeExportDir("   "), "");
  assert.equal(normalizeExportDir(null), "");
});

test("~ expands to the home directory", () => {
  assert.equal(normalizeExportDir("~"), homedir());
});

test("~/ expands under the home directory", () => {
  assert.equal(normalizeExportDir("~/shots/canvas"), join(homedir(), "shots/canvas"));
  assert.equal(normalizeExportDir("~/"), homedir());
});

test("relative paths resolve from the working directory", () => {
  assert.equal(normalizeExportDir("out/png"), resolve("out/png"));
});

test("absolute paths are kept", () => {
  const path = resolve("/var/tmp/canvas-export");
  assert.equal(normalizeExportDir(path), path);
});

test("quotes and surrounding whitespace are stripped", () => {
  assert.equal(normalizeExportDir('  "~/shots"  '), join(homedir(), "shots"));
  assert.equal(normalizeExportDir(" '~/shots' "), join(homedir(), "shots"));
});

test("export file names match canvas_show", () => {
  assert.equal(
    exportFileName("demo", "2026-11-02 21:27:28"),
    "demo-2026-11-02_21_27_28.png",
  );
  assert.equal(exportFileName("demo", "fixed"), "demo-fixed.png");
});
