// canvas/settings.js — tiny per-user settings store. It lives beside the
// canvases (under CANVAS_HOME) so the plugin, the CLI and the TUI half share
// one remembered configuration without baking a machine-specific path into the
// code. Only explicit user choices are stored here.
//
// The publish directory is where canvas_show and canvas_publish put images for
// the user: an environment override (CANVAS_PUBLISH_DIR), then settings.json,
// then unset. Nothing is guessed.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { normalizeExportDir } from "./export-path.js";
import { canvasHome } from "./store.js";

export function settingsPath() {
  return join(canvasHome(), "config", "settings.json");
}

// A missing or damaged settings file must never stop drawing: fall back to
// defaults and let the next write replace it.
export async function readSettings() {
  let raw;
  try {
    raw = await readFile(settingsPath(), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export async function writeSettings(patch) {
  const next = { ...(await readSettings()), ...patch };
  const path = settingsPath();
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(next, null, 1), "utf8");
  await rename(tmp, path);
  return next;
}

// Returns { dir, source } with source "env", "settings" or "none".
export async function resolvePublishDir() {
  const fromEnv = normalizeExportDir(process.env.CANVAS_PUBLISH_DIR);
  if (fromEnv) return { dir: fromEnv, source: "env" };
  const stored = await readSettings();
  const dir = typeof stored.publishDir === "string" ? normalizeExportDir(stored.publishDir) : "";
  return { dir, source: dir ? "settings" : "none" };
}
