import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

// These are argv templates for command.js, not shell programs.
const PDF = [
  ...["pdflatex", "xelatex", "lualatex"].map((name) => ({
    name, names: [name], args: ["-interaction=nonstopmode", "-halt-on-error", "-file-line-error", "-no-shell-escape", "-output-directory={outdir}", "-jobname={jobname}", "{tex}"],
  })),
  { name: "tectonic", names: ["tectonic"], args: ["--keep-logs", "--outdir", "{outdir}", "{tex}"] },
  { name: "latexmk", names: ["latexmk"], args: ["-pdf", "-interaction=nonstopmode", "-halt-on-error", "-file-line-error", "-outdir={outdir}", "-jobname={jobname}", "-pdflatex=pdflatex -no-shell-escape %O %S", "{tex}"] },
];
const PNG = [
  { name: "pdftoppm", names: ["pdftoppm"], args: ["-png", "-r", "{dpi}", "{pdf}", "{outPrefix}"] },
  { name: "mutool", names: ["mutool"], args: ["draw", "-q", "-r", "{dpi}", "-o", "{outPattern}", "{pdf}"] },
  { name: "gs", names: ["gs"], windowsNames: ["gswin64c", "gswin32c", "gs"], args: ["-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=png16m", "-r{dpi}", "-sOutputFile={outPattern}", "{pdf}"] },
  { name: "magick", names: ["magick"], args: ["-density", "{dpi}", "{pdf}", "{outPattern}"] },
];

function environmentValue(env, key, windows) {
  if (Object.hasOwn(env, key)) return env[key];
  if (windows) {
    const match = Object.keys(env).find((item) => item.toUpperCase() === key);
    if (match !== undefined) return env[match];
  }
  return undefined;
}

// Search absolute PATH entries only: no implicit cwd and no shell expansion.
function findExecutable(names, env, platform) {
  const windows = platform === "win32";
  const path = environmentValue(env, "PATH", windows);
  if (typeof path !== "string" || !path) return null;
  const rawExtensions = environmentValue(env, "PATHEXT", true);
  const extensions = windows
    ? (typeof rawExtensions === "string" && rawExtensions ? rawExtensions : ".COM;.EXE;.BAT;.CMD")
      .split(";").filter((ext) => /^\.[a-z0-9]+$/i.test(ext) && !/^\.(?:bat|cmd)$/i.test(ext))
    : [""];
  // Name preference precedes PATH preference, notably for Ghostscript on Windows.
  for (const name of names) for (const dir of path.split(windows ? ";" : ":")) {
    if (!dir || !isAbsolute(dir) || dir.includes("\0")) continue;
    for (const extension of extensions) {
      const candidate = join(dir, name + extension);
      try {
        if (!statSync(candidate).isFile()) continue;
        if (!windows) accessSync(candidate, constants.X_OK);
        return candidate;
      } catch { /* Missing, inaccessible, or otherwise unusable candidate. */ }
    }
  }
  return null;
}

function select(stage, input, candidates, env, platform) {
  if (!(typeof input === "string" && input.trim() && !input.includes("\0")) &&
      !(Array.isArray(input) && input.length && Array.from({ length: input.length }, (_, i) =>
        Object.hasOwn(input, i) && typeof input[i] === "string" && input[i].length && !input[i].includes("\0")).every(Boolean))) {
    throw new TypeError(`${stage}Command must be a nonempty command string or argv array`);
  }
  const mode = typeof input === "string" ? input.trim() : input.length === 1 ? input[0].trim() : "custom";
  if (mode === "none") return { mode: "disabled", command: null, executable: null, diagnostic: `${stage}: disabled` };
  if (mode !== "auto") return { mode: "custom", command: Array.isArray(input) ? [...input] : input, executable: null, diagnostic: null };
  for (const candidate of candidates) {
    const names = platform === "win32" && candidate.windowsNames ? candidate.windowsNames : candidate.names;
    const executable = findExecutable(names, env, platform);
    if (executable) return { mode: "auto", name: candidate.name, command: [executable, ...candidate.args], executable, diagnostic: null };
  }
  const hint = stage === "pdf" ? "install a TeX engine" : "install a PDF rasterizer";
  return { mode: "unavailable", command: null, executable: null, diagnostic: `${stage}: no executable found (tried ${candidates.map((item) => item.name).join(", ")}); ${hint} (run check-deps.sh --install)` };
}

/** Resolve independent PDF/PNG modes using only the supplied environment and filesystem. */
export function resolveToolchain({ pdfCommand = "auto", pngCommand = "auto" } = {}, { env = {}, platform = process.platform } = {}) {
  if (!env || typeof env !== "object" || Array.isArray(env) || typeof platform !== "string" || !platform) {
    throw new TypeError("env must be an object and platform must be a nonempty string");
  }
  return {
    pdf: select("pdf", pdfCommand, PDF, env, platform),
    png: select("png", pngCommand, PNG, env, platform),
  };
}
