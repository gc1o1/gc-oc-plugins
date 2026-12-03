import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildDocument, formatBuildFailure, toDocument } from "../src/build.js";
import { DEFAULT_OPTIONS } from "../src/options.js";
import { encodePng } from "../src/image.js";
import { currentPath, mirrorLivePdf, readCurrent, stateHome } from "../src/store.js";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "latex-build-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { HOME: root, XDG_STATE_HOME: join(root, "state"), PATH: process.env.PATH || "" };
  const script = (name, body) => { const path = join(root, name); writeFileSync(path, body); return path; };
  return { root, env, script };
}

function png(width, height, rgb) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = rgb[0]; data[i * 4 + 1] = rgb[1]; data[i * 4 + 2] = rgb[2]; data[i * 4 + 3] = 255;
  }
  return encodePng({ width, height, data });
}

function fakeToolchain(f, pages = 2) {
  const pdf = f.script("fake-pdf.cjs", `
    const fs = require("node:fs");
    fs.mkdirSync(process.env.LATEX_OUTDIR, { recursive: true });
    fs.writeFileSync(process.env.LATEX_PDF, "%PDF-1.4 fake\\n");
  `);
  const pngScript = f.script("fake-png.cjs", `
    const fs = require("node:fs");
    const data = ${JSON.stringify(Array.from(png(40, 60, [10, 20, 30])))};
    for (let page = 1; page <= ${pages}; page += 1) {
      fs.writeFileSync(process.env.LATEX_OUT_PREFIX + "-" + page + ".png", Buffer.from(data));
    }
  `);
  return [process.execPath, pdf];
  // png command is returned separately below
}

const pngCommand = (f, pages = 2) => {
  const script = f.script(`fake-png-${pages}.cjs`, `
    const fs = require("node:fs");
    const data = Buffer.from(${JSON.stringify(Array.from(png(40, 60, [10, 20, 30])))});
    for (let page = 1; page <= ${pages}; page += 1) {
      fs.writeFileSync(process.env.LATEX_OUT_PREFIX + "-" + page + ".png", data);
    }
  `);
  return [process.execPath, script];
};

test("renders markdown, publishes pages and mirrors the live PDF", async (t) => {
  const f = fixture(t);
  const live = join(f.root, "live", "open.pdf");
  const options = {
    ...DEFAULT_OPTIONS, pdfPasses: 1, timeoutMs: 5000,
    pdfCommand: fakeToolchain(f), pngCommand: pngCommand(f, 2), livePdfPath: live,
  };
  const result = await buildDocument({ source: "Euler: $e^{i\\pi}+1=0$\n", kind: "markdown", options, env: f.env });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.record.pageCount, 2);
  assert.equal(existsSync(result.record.pdf), true);
  assert.equal(existsSync(live), true);
  assert.match(readFileSync(result.record.tex, "utf8"), /e\^\{i\\pi\}/);
  assert.equal(readCurrent(f.env).id, result.record.id);
  assert.equal(result.livePdfWarning, null);
});

test("a failing build keeps the previous successful job", async (t) => {
  const f = fixture(t);
  const okOptions = { ...DEFAULT_OPTIONS, pdfPasses: 1, timeoutMs: 5000, pdfCommand: fakeToolchain(f), pngCommand: pngCommand(f, 1) };
  const first = await buildDocument({ source: "first", kind: "markdown", options: okOptions, env: f.env });
  assert.equal(first.ok, true, first.error);
  const bad = f.script("bad-pdf.cjs", "console.error('boom'); process.exit(3)");
  const second = await buildDocument({
    source: "second", kind: "markdown", env: f.env,
    options: { ...okOptions, pdfCommand: [process.execPath, bad] },
  });
  assert.equal(second.ok, false);
  assert.match(second.error, /boom/);
  assert.equal(readCurrent(f.env).id, first.record.id);
  assert.equal(existsSync(first.record.pdf), true);
});

test("viewer failure summary selects the compiler cause without duplicating the stage", () => {
  assert.equal(formatBuildFailure({ stage: "pdf pass 1", error: "pdf pass 1: command failed (exit 1)\n./main.tex:25: LaTeX Error: Unicode character − (U+2212)\nmore details" }),
    "pdf pass 1: LaTeX Error: Unicode character − (U+2212)");
  assert.equal(formatBuildFailure({ stage: "pdf pass 1", error: "pdf pass 1: command failed (exit 1)\n! Undefined control sequence." }),
    "pdf pass 1: Undefined control sequence.");
  assert.equal(formatBuildFailure({ stage: "png", error: "png: timed out" }), "png: timed out");
});

test("TeX source with its own preamble passes through unchanged", () => {
  const diagnostics = [];
  const source = "\\documentclass{book}\\begin{document}Hi\\end{document}";
  assert.equal(toDocument(source, "tex", { ...DEFAULT_OPTIONS, extraPreamble: "" }, diagnostics), source);
  assert.match(diagnostics.join(" "), /pagePreset is ignored/);
});

test("raw TeX without a preamble is wrapped in a complete document", () => {
  const tex = toDocument("\\section{Hi}\n$$x^2$$", "tex", { ...DEFAULT_OPTIONS, extraPreamble: "" }, []);
  assert.match(tex, /\\documentclass/);
  assert.match(tex, /\\begin\{document\}/);
  assert.match(tex, /\\section\{Hi\}/);
});

test("Markdown conversion diagnostics reach the document diagnostics", () => {
  const diagnostics = [];
  toDocument("unclosed $x math", "markdown", { ...DEFAULT_OPTIONS, extraPreamble: "" }, diagnostics);
  assert.match(diagnostics.join(" "), /line 1: unclosed or empty math delimiter/);
});

test("disabled PDF with a custom PNG command renders pages only", async (t) => {
  const f = fixture(t);
  const options = {
    ...DEFAULT_OPTIONS, pdfCommand: "none", pngCommand: pngCommand(f, 1), timeoutMs: 5000,
  };
  const result = await buildDocument({ source: "page only", kind: "markdown", options, env: f.env });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.record.pdf, null);
  assert.equal(result.record.pageCount, 1);
});

test("nothing available is a diagnostic failure", async (t) => {
  const f = fixture(t);
  const result = await buildDocument({
    source: "x", kind: "markdown", env: f.env,
    options: { ...DEFAULT_OPTIONS, pdfCommand: "none", pngCommand: "none" },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /disabled/);
});

test("corrupt current state is treated as absent", (t) => {
  const f = fixture(t);
  const path = currentPath(f.env);
  mkdirSync(dirname(path), { recursive: true });
  assert.equal(readCurrent(f.env), null);
  assert.equal(stateHome(f.env), join(f.root, "state", "opencode", "latex"));
});

test("a failing PNG stage keeps the previous successful job", async (t) => {
  const f = fixture(t);
  const good = { ...DEFAULT_OPTIONS, pdfPasses: 1, timeoutMs: 5000, pdfCommand: fakeToolchain(f), pngCommand: pngCommand(f, 1) };
  const first = await buildDocument({ source: "first", kind: "markdown", options: good, env: f.env });
  assert.equal(first.ok, true, first.error);
  const badPng = f.script("bad-png.cjs", "console.error('no raster'); process.exit(4)");
  const second = await buildDocument({
    source: "second", kind: "markdown", env: f.env,
    options: { ...good, pngCommand: [process.execPath, badPng] },
  });
  assert.equal(second.ok, false);
  assert.equal(second.stage, "png");
  assert.match(second.error, /no raster/);
  assert.equal(readCurrent(f.env).id, first.record.id);
  assert.equal(existsSync(first.record.pages[0]), true);
});

test("a refused live-PDF replace leaves the previous file untouched", (t) => {
  const f = fixture(t);
  const liveDir = join(f.root, "live");
  mkdirSync(liveDir, { recursive: true });
  const target = join(liveDir, "open.pdf");
  writeFileSync(target, "previous");
  const source = join(f.root, "next.pdf");
  writeFileSync(source, "next");
  chmodSync(liveDir, 0o500);
  let result;
  try { result = mirrorLivePdf(source, target, f.env); }
  finally { chmodSync(liveDir, 0o700); }
  assert.match(result.warning ?? "", /left unchanged|EACCES|EPERM/);
  assert.equal(readFileSync(target, "utf8"), "previous");
});
