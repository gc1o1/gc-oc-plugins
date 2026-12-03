// canvas/store.js — durable per-canvas state. One JSON file per canvas under
// CANVAS_HOME (default: tmpdir()/canvas, i.e. the same TMPDIR discovery the
// other plugins use), written atomically behind a directory lock, with a
// capped undo/redo history carried in the same file. Everything here is async
// so the tool never blocks the event loop on I/O.

import { mkdir, readFile, writeFile, rename, readdir, stat, rm } from "node:fs/promises";
import { mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sanitizeName, emptyScene, normalizeScene, snapshot, restoreSnapshot } from "./scene.js";

export const HISTORY_LIMIT = 25;
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 15000;

export function canvasHome() {
  return process.env.CANVAS_HOME || join(tmpdir(), "canvas");
}

export function scenePath(name) {
  return join(canvasHome(), `${sanitizeName(name)}.json`);
}

export function exportDir() {
  return join(canvasHome(), "exports");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureDir(dir) {
  try {
    mkdirSync(dir, { recursive: true });
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
}

async function readRecord(name) {
  const path = scenePath(name);
  let raw;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  const parsed = JSON.parse(raw);
  const scene = normalizeScene(parsed);
  const history = Array.isArray(parsed.history) ? parsed.history.slice(-HISTORY_LIMIT) : [];
  const redo = Array.isArray(parsed.redo) ? parsed.redo.slice(-HISTORY_LIMIT) : [];
  return { scene, history, redo };
}

async function writeRecord(name, record) {
  await ensureDir(canvasHome());
  const path = scenePath(name);
  const payload = JSON.stringify(
    {
      ...record.scene,
      updatedAt: new Date().toISOString(),
      history: record.history.slice(-HISTORY_LIMIT),
      redo: record.redo.slice(-HISTORY_LIMIT),
    },
    null,
    1,
  );
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, payload, "utf8");
  await rename(tmp, path);
  return path;
}

// A directory is the lock: mkdir is atomic on every platform we run on, and a
// crashed writer leaves an old mtime that the stale check can reap.
async function acquire(name) {
  await ensureDir(canvasHome());
  const lock = `${scenePath(name)}.lock`;
  const started = Date.now();
  for (;;) {
    try {
      await mkdir(lock);
      return async () => {
        await rm(lock, { recursive: true, force: true }).catch(() => {});
      };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const info = await stat(lock).catch(() => null);
      if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS) {
        await rm(lock, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      if (Date.now() - started > LOCK_TIMEOUT_MS) {
        throw new Error(`canvas_busy: ${name} is locked by another writer (${lock})`);
      }
      await sleep(25 + Math.floor(Math.random() * 25));
    }
  }
}

// Read-modify-write one canvas. `fn` gets the live record ({scene, history,
// redo}) and may mutate it; whatever it returns is returned to the caller.
export async function withCanvas(name, fn, { create = true, defaults = {} } = {}) {
  const clean = sanitizeName(name);
  const release = await acquire(clean);
  try {
    let record = await readRecord(clean);
    if (!record) {
      if (!create) return { missing: true, name: clean };
      record = { scene: emptyScene({ name: clean, ...defaults }), history: [], redo: [] };
    }
    const result = await fn(record);
    await writeRecord(clean, record);
    return result;
  } finally {
    await release();
  }
}

export function pushHistory(record) {
  record.history.push(snapshot(record.scene));
  if (record.history.length > HISTORY_LIMIT) record.history.shift();
  record.redo = [];
}

export function undo(record) {
  const prev = record.history.pop();
  if (!prev) return false;
  record.redo.push(snapshot(record.scene));
  if (record.redo.length > HISTORY_LIMIT) record.redo.shift();
  restoreSnapshot(record.scene, prev);
  return true;
}

export function redo(record) {
  const next = record.redo.pop();
  if (!next) return false;
  record.history.push(snapshot(record.scene));
  if (record.history.length > HISTORY_LIMIT) record.history.shift();
  restoreSnapshot(record.scene, next);
  return true;
}

// Create a blank canvas. This is deliberately separate from withCanvas: the
// caller needs to know whether the name was already taken, and an existing
// drawing must never be overwritten by "new canvas".
export async function createCanvas(name, defaults = {}) {
  const clean = sanitizeName(name);
  const release = await acquire(clean);
  try {
    const existing = await readRecord(clean);
    if (existing) return { created: false, name: clean };
    const record = {
      scene: emptyScene({ name: clean, ...defaults }),
      history: [],
      redo: [],
    };
    await writeRecord(clean, record);
    return { created: true, name: clean, scene: record.scene };
  } finally {
    await release();
  }
}

// Listing used to re-read and re-validate every scene on every call, which put
// a full-store parse on the startup path and repeated it every few seconds.
// Rows are now cached per canvas and keyed by the file's size and mtime, so an
// unchanged scene costs one stat instead of a read plus a validation pass.
const LIST_CACHE = new Map();

export async function listCanvases() {
  const dir = canvasHome();
  await ensureDir(dir);
  const names = (await readdir(dir)).filter((f) => f.endsWith(".json"));
  const out = [];
  const seen = new Set();
  for (const file of names.sort()) {
    const path = join(dir, file);
    const name = file.replace(/\.json$/, "");
    try {
      const info = await stat(path);
      const stamp = `${info.size}:${info.mtimeMs}`;
      const cached = LIST_CACHE.get(name);
      if (cached && cached.stamp === stamp) {
        out.push(cached.row);
        seen.add(name);
        continue;
      }
      const raw = JSON.parse(await readFile(path, "utf8"));
      const width = Number(raw?.width);
      const height = Number(raw?.height);
      const row = {
        name,
        width: Number.isFinite(width) && width > 0 ? width : 960,
        height: Number.isFinite(height) && height > 0 ? height : 540,
        objects: Array.isArray(raw?.objects) ? raw.objects.length : 0,
        updatedAt: raw?.updatedAt ?? info.mtime.toISOString(),
        bytes: info.size,
      };
      LIST_CACHE.set(name, { stamp, row });
      seen.add(name);
      out.push(row);
    } catch {
      out.push({ name, corrupt: true });
    }
  }
  for (const key of LIST_CACHE.keys()) if (!seen.has(key)) LIST_CACHE.delete(key);
  return out;
}

export async function deleteCanvas(name) {
  const path = scenePath(name);
  const existed = existsSync(path);
  await rm(path, { force: true });
  return existed;
}

export { ensureDir };
