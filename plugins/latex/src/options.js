import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_OPTIONS = Object.freeze({
  pdfCommand: "auto", pngCommand: "auto", markdownCommand: "none",
  pdfPasses: 2, dpi: 150, pagePreset: "a4", extraPreamble: "",
  livePdfPath: null, defaultFit: "text", defaultDark: true, timeoutMs: 30000,
});

const command = (v) => (typeof v === "string" && v.length > 0) ||
  (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x.length > 0));
const validators = {
  pdfCommand: command, pngCommand: command, markdownCommand: command,
  pdfPasses: (v) => Number.isInteger(v) && v > 0,
  dpi: (v) => Number.isFinite(v) && v > 0,
  pagePreset: (v) => typeof v === "string" && v.length > 0,
  extraPreamble: (v) => typeof v === "string",
  livePdfPath: (v) => v === null || (typeof v === "string" && v.length > 0),
  defaultFit: (v) => ["width", "text", "page"].includes(v),
  defaultDark: (v) => typeof v === "boolean",
  timeoutMs: (v) => Number.isInteger(v) && v > 0,
};
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export function userOptionsPath(env = process.env) {
  const base = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config");
  return join(base, "opencode", "plugin-options", "latex.json");
}

function readOptions(path, diagnostics) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (!object(value)) throw new Error("expected a JSON object");
    return value;
  } catch (error) {
    if (error.code !== "ENOENT") diagnostics.push(`${path}: ${error.message}`);
    return {};
  }
}

// Per-key precedence lets a partial higher-priority object retain lower defaults.
export function resolveOptions(registration = {}, { env = process.env, legacyPath = fileURLToPath(new URL("../options.json", import.meta.url)) } = {}) {
  const diagnostics = [];
  const options = { ...DEFAULT_OPTIONS };
  for (const [name, source] of [
    ["legacy", readOptions(legacyPath, diagnostics)],
    ["user", readOptions(userOptionsPath(env), diagnostics)],
    ["registration", registration],
  ]) {
    if (!object(source)) { diagnostics.push(`${name}: expected an object`); continue; }
    for (const [key, value] of Object.entries(source)) {
      if (!Object.hasOwn(validators, key)) diagnostics.push(`${name}: unknown option ${key}`);
      else if (!validators[key](value)) diagnostics.push(`${name}: invalid option ${key}`);
      else options[key] = Array.isArray(value) ? [...value] : value;
    }
  }
  return { options, diagnostics };
}

// Resolve the final symlink itself, including dangling links; rename its target,
// never the link. Parent-directory symlinks are handled by the filesystem.
function targetPath(path) {
  let target = resolve(path);
  const seen = new Set();
  while (true) {
    if (seen.has(target)) throw new Error("config symlink cycle");
    seen.add(target);
    let info;
    try { info = lstatSync(target); } catch (error) {
      if (error.code === "ENOENT") return target;
      throw error;
    }
    if (!info.isSymbolicLink()) return target;
    const link = readlinkSync(target);
    target = isAbsolute(link) ? link : resolve(dirname(target), link);
  }
}

export function saveOptions(options, { env = process.env } = {}) {
  if (!object(options)) throw new TypeError("options must be an object");
  const path = targetPath(userOptionsPath(env));
  mkdirSync(dirname(path), { recursive: true });
  let mode = 0o600;
  try { mode = statSync(path).mode & 0o777; } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const temp = join(dirname(path), `.latex-${randomBytes(12).toString("hex")}.tmp`);
  try {
    writeFileSync(temp, `${JSON.stringify(options, null, 2)}\n`, { flag: "wx", mode });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
  return path;
}
