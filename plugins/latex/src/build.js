// One isolated document build: Markdown or TeX -> PDF -> PNG pages -> state.
// External programs are user-selected or auto-detected; none is a sandbox.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { markdownToTex } from "./markdown-tex.js";
import { resolveToolchain } from "./toolchain.js";
import { runCommand } from "./command.js";
import { publishJob, mirrorLivePdf, scratchRoot } from "./store.js";

export const MAX_SOURCE_BYTES = 2_000_000;
const PRESETS = new Map([["a4", "a4paper"], ["letter", "letterpaper"], ["legal", "legalpaper"]]);

const DEFAULT_PREAMBLE = [
  "\\documentclass[11pt]{article}",
  "\\usepackage{iftex}",
  "\\ifPDFTeX",
  "  \\usepackage[T1]{fontenc}",
  "  \\usepackage[utf8]{inputenc}",
  "\\fi",
  "\\IfFileExists{lmodern.sty}{\\usepackage{lmodern}}{}",
  "\\IfFileExists{amsmath.sty}{\\usepackage{amsmath}}{}",
  "\\IfFileExists{amssymb.sty}{\\usepackage{amssymb}}{}",
  "\\IfFileExists{microtype.sty}{\\usepackage{microtype}}{}",
  "\\setlength{\\parindent}{0pt}",
  "\\setlength{\\parskip}{0.5em}",
];

function geometry(preset, diagnostics) {
  if (typeof preset !== "string" || !preset.trim()) return "";
  const paper = PRESETS.get(preset.trim().toLowerCase());
  if (!paper) {
    diagnostics.push(`pagePreset: unknown preset ${JSON.stringify(preset)}; using the engine default`);
    return "";
  }
  return paper === "a4paper"
    ? "\\usepackage[a4paper,margin=1in]{geometry}"
    : `\\usepackage[${paper},margin=1in]{geometry}`;
}

/** Turn source into a complete document. Raw TeX may supply its own preamble. */
export function toDocument(source, kind, options, diagnostics) {
  const page = geometry(options.pagePreset, diagnostics);
  if (kind === "tex") {
    if (/\\documentclass\b/.test(source)) {
      if (page) diagnostics.push("pagePreset is ignored because the TeX source has its own \\documentclass");
      return source;
    }
    return [...DEFAULT_PREAMBLE, page, options.extraPreamble, "\\begin{document}", source, "\\end{document}", ""].join("\n");
  }
  const extra = [page, options.extraPreamble].filter(Boolean).join("\n");
  const converted = markdownToTex(source, { extraPreamble: extra });
  for (const item of converted.diagnostics) diagnostics.push(`line ${item.line}: ${item.message}`);
  return converted.tex;
}

function pageFiles(dir, prefix) {
  let names;
  try { names = readdirSync(dir); } catch { return []; }
  return names
    .map((name) => {
      const match = new RegExp(`^${prefix}-(\\d+)\\.png$`, "i").exec(name);
      return match ? { name, page: Number(match[1]) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.page - b.page)
    .map((item) => join(dir, item.name));
}

const tail = (value, limit) => (typeof value === "string" ? value.slice(-limit) : "");

function failure(stage, message, result) {
  const output = [tail(result?.stdout, 2000), tail(result?.stderr, 4000)].filter(Boolean).join("\n");
  return { ok: false, stage, error: output ? `${message}\n${output}` : message };
}

/** Fit the important compiler error on the viewer's single status line. */
export function formatBuildFailure(result) {
  const stage = String(result?.stage ?? "build");
  const error = String(result?.error ?? "command failed");
  const lines = error.split(/\r?\n/);
  const detail = lines.map((line) => /\.tex:\d+:\s*(.+)/.exec(line)?.[1] ?? /^!\s*(.+)/.exec(line)?.[1]).find(Boolean);
  const first = lines[0].startsWith(`${stage}: `) ? lines[0].slice(stage.length + 2) : lines[0];
  return `${stage}: ${detail || first}`;
}

/**
 * Build one document. Never throws for expected toolchain failures; a bad
 * option value still throws TypeError.
 */
export async function buildDocument({ source, kind = "markdown", options, env = process.env, platform = process.platform }) {
  if (typeof source !== "string" || !source.trim()) throw new TypeError("source must be a nonempty string");
  if (Buffer.byteLength(source, "utf8") > MAX_SOURCE_BYTES) throw new TypeError(`source exceeds ${MAX_SOURCE_BYTES} bytes`);
  if (!["markdown", "tex"].includes(kind)) throw new TypeError("kind must be markdown or tex");
  const diagnostics = [];
  let tex;
  try { tex = toDocument(source, kind, options, diagnostics); }
  catch (error) { return { ok: false, stage: "convert", error: String(error?.message ?? error) }; }

  let toolchain;
  try { toolchain = resolveToolchain({ pdfCommand: options.pdfCommand, pngCommand: options.pngCommand }, { env, platform }); }
  catch (error) { return { ok: false, stage: "configure", error: String(error?.message ?? error) }; }
  for (const stage of [toolchain.pdf, toolchain.png]) if (stage.diagnostic) diagnostics.push(stage.diagnostic);

  const root = scratchRoot(env);
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "build-"));
  const texFile = join(dir, "main.tex");
  const pdfFile = join(dir, "main.pdf");
  writeFileSync(texFile, tex);
  const values = {
    tex: texFile, pdf: pdfFile, outdir: dir, jobname: "main",
    dpi: options.dpi, outPrefix: join(dir, "page"), outPattern: join(dir, "page-%d.png"),
  };
  let pdf = null;
  let pages = [];
  let pngWarning = null;
  try {
    if (toolchain.pdf.mode === "disabled") {
      if (toolchain.png.mode === "disabled" || toolchain.png.mode === "unavailable") {
        return { ok: false, stage: "pdf", error: `${toolchain.pdf.diagnostic}; ${toolchain.png.diagnostic ?? "PNG rendering disabled"}`, diagnostics };
      }
    } else if (toolchain.pdf.mode === "unavailable") {
      if (toolchain.png.mode === "disabled" || toolchain.png.mode === "unavailable" || typeof options.pngCommand === "string" && options.pngCommand.trim() === "none") {
        return { ok: false, stage: "pdf", error: toolchain.pdf.diagnostic, diagnostics };
      }
      // A custom PNG command (for example a direct TeX -> PNG tool) may work without PDF.
      if (Array.isArray(options.pngCommand) && options.pngCommand.length > 1) {
        diagnostics.push("PDF stage unavailable; trying the custom PNG command against the TeX source");
      } else {
        return { ok: false, stage: "pdf", error: toolchain.pdf.diagnostic, diagnostics };
      }
    } else {
      const single = ["latexmk", "tectonic"].includes(toolchain.pdf.name);
      const passes = single ? 1 : options.pdfPasses;
      for (let pass = 1; pass <= passes; pass += 1) {
        const result = await runCommand({
          command: toolchain.pdf.command, stage: `pdf pass ${pass}`, cwd: dir,
          timeoutMs: options.timeoutMs, values, env,
        });
        if (!result.ok) return { ...failure(`pdf pass ${pass}`, result.error ?? "PDF command failed", result), diagnostics };
      }
      if (!existsSync(pdfFile)) return { ok: false, stage: "pdf", error: `pdf: command reported success but ${pdfFile} is missing`, diagnostics };
      pdf = pdfFile;
    }

    if (toolchain.png.mode === "custom" || toolchain.png.mode === "auto") {
      const result = await runCommand({
        command: toolchain.png.command, stage: "png", cwd: dir,
        timeoutMs: options.timeoutMs, values, env,
      });
      if (!result.ok) {
        // Preserve the previous successful job rather than publishing a
        // document whose viewer pages failed to render.
        return { ...failure("png", result.error ?? "PNG command failed", result), diagnostics };
      }
      pages = pageFiles(dir, "page");
      if (!pages.length) {
        return { ok: false, stage: "png", error: "png: command reported success but produced no page-N.png files", diagnostics };
      }
    }

    if (!pdf && !pages.length) {
      return { ok: false, stage: "png", error: pngWarning ?? "no PDF or PNG output was produced", diagnostics };
    }
    const record = publishJob({ pdf, pages, tex, source: kind === "markdown" ? source : undefined, title: options.title, diagnostics, env });
    const mirror = pdf ? mirrorLivePdf(record.pdf, options.livePdfPath, env) : {};
    if (mirror.warning) diagnostics.push(`livePdf: ${mirror.warning}`);
    return {
      ok: true, record, diagnostics,
      livePdf: pdf ? record.pdf : null,
      livePdfWarning: mirror.warning ?? null,
      pngWarning,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
