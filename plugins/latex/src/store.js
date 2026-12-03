// Durable render output and the live-PDF mirror. Configuration is not stored
// here: this is the XDG state tree only.
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export const JOB_LIMIT = 10;

export function stateHome(env = process.env) {
  const base = env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state");
  return join(base, "opencode", "latex");
}

export function currentPath(env = process.env) {
  return join(stateHome(env), "current.json");
}

export function jobPath(jobId, env = process.env) {
  return join(stateHome(env), "jobs", jobId);
}

export function scratchRoot(env = process.env) {
  return join(stateHome(env), "tmp");
}

export function expandHome(path, env = process.env) {
  if (path === "~") return env.HOME || homedir();
  if (path.startsWith("~/")) return join(env.HOME || homedir(), path.slice(2));
  return path;
}

function atomicWrite(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.latex-${randomBytes(8).toString("hex")}.tmp`);
  try {
    writeFileSync(temp, data);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** Read the last successful job; missing or corrupt state is simply absent. */
export function readCurrent(env = process.env) {
  let value;
  try { value = JSON.parse(readFileSync(currentPath(env), "utf8")); } catch { return null; }
  if (!isObject(value) || typeof value.id !== "string" ||
      !(value.pdf === null || typeof value.pdf === "string") ||
      !Array.isArray(value.pages) || !value.pages.every((page) => typeof page === "string")) return null;
  if (value.pdf !== null && !existsSync(value.pdf)) return null;
  if (!value.pages.every((page) => existsSync(page))) return null;
  return value;
}

// Copy a file into its destination under a temporary name, then rename it.
function install(source, destination, { atomic = true } = {}) {
  mkdirSync(dirname(destination), { recursive: true });
  if (!atomic) {
    copyFileSync(source, destination);
    return { warning: `${destination}: replaced non-atomically because the platform refused the rename` };
  }
  const temp = join(dirname(destination), `.latex-${randomBytes(8).toString("hex")}.tmp`);
  try {
    copyFileSync(source, temp);
    try {
      renameSync(temp, destination);
    } catch (error) {
      if (!["EPERM", "EBUSY", "EXDEV", "EACCES"].includes(error?.code)) throw error;
      // Leave the previous file untouched: a partial copy is worse than a
      // stale PDF for a viewer that keeps the file open.
      return { warning: `${destination}: left unchanged because the atomic replace failed (${error.code})` };
    }
  } finally {
    rmSync(temp, { force: true });
  }
  return {};
}

/**
 * Install one successful build as the current job. Previous successful files
 * are never removed by a failed build; only old successful jobs are pruned.
 */
export function publishJob({ pdf, pages, tex, source, title, diagnostics = [], env = process.env }) {
  if (pdf !== null && pdf !== undefined && (typeof pdf !== "string" || !existsSync(pdf))) {
    throw new Error("publishJob: PDF is missing");
  }
  if (!pdf && !pages.length) throw new Error("publishJob: no PDF or pages");
  const id = `${new Date().toISOString().replace(/[-:.TZ]/g, "")}-${randomBytes(4).toString("hex")}`;
  const dir = jobPath(id, env);
  mkdirSync(dir, { recursive: true });
  const targetPdf = pdf ? join(dir, "document.pdf") : null;
  if (pdf) copyFileSync(pdf, targetPdf);
  const targetPages = [];
  pages.forEach((page, index) => {
    const target = join(dir, `page-${index + 1}.png`);
    copyFileSync(page, target);
    targetPages.push(target);
  });
  atomicWrite(join(dir, "main.tex"), tex);
  if (typeof source === "string") atomicWrite(join(dir, "source.md"), source);
  const record = {
    id, title: typeof title === "string" ? title.slice(0, 200) : "",
    pdf: targetPdf, pages: targetPages, pageCount: targetPages.length,
    tex: join(dir, "main.tex"),
    updatedAt: new Date().toISOString(),
    diagnostics: diagnostics.slice(0, 40),
  };
  atomicWrite(currentPath(env), `${JSON.stringify(record, null, 2)}\n`);
  prune(env);
  return record;
}

/** Mirror the current PDF to the user-chosen live path, atomically when possible. */
export function mirrorLivePdf(pdf, livePdfPath, env = process.env) {
  if (typeof livePdfPath !== "string" || !livePdfPath) return {};
  const target = resolve(expandHome(livePdfPath, env));
  try {
    return install(pdf, target);
  } catch (error) {
    return { warning: `${target}: ${error?.message ?? error}` };
  }
}

function prune(env) {
  const root = join(stateHome(env), "jobs");
  let names;
  try { names = readdirSync(root); } catch { return; }
  // Job ids start with a fixed-width UTC timestamp, so name order is age order.
  const keep = new Set([...names].sort().slice(-JOB_LIMIT));
  for (const name of names) {
    if (keep.has(name)) continue;
    try { rmSync(join(root, name), { recursive: true, force: true }); } catch {}
  }
}

export function describeCurrent(record, env = process.env) {
  if (!record) return "No rendered document yet. Ask the agent to render one, or use /latex.";
  const pdf = record.pdf ? `\nPDF: ${record.pdf}` : "";
  return `${record.title || "document"}: ${record.pageCount} page(s), updated ${record.updatedAt}${pdf}`;
}
