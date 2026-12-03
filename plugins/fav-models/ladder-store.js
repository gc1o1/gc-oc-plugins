// Persistent ladder storage for the fav-models plugin.
//
// The ladder is a plain JSON file so it survives server restarts and can be
// edited by hand:
//
//   $XDG_CONFIG_HOME/opencode/fav-models/ladder.json
//   (defaults to ~/.config/opencode/fav-models/ladder.json)
//
// A documented override, FAV_MODELS_LADDER, points at a different file. When
// the user file does not exist, a ladder.json shipped beside the plugin is
// used; otherwise the built-in seed ladder is returned.
//
// Shape:
//   {
//     "version": 1,
//     "cursor": 0,
//     "entries": [
//       { "label": "small-fast",
//         "providerID": "acme",
//         "modelID": "model-small-2026-01-01",
//         "variant": "low",
//         "note": "cost $0.42 · IQ 41" }
//     ]
//   }
//
// Nothing here talks to OpenCode; it is pure file handling so it can be unit
// tested with plain node.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const CONFIG_SUBDIR = "fav-models";
export const CONFIG_FILE = "ladder.json";
export const ENV_OVERRIDE = "FAV_MODELS_LADDER";

/**
 * Built-in fallback used when no file exists. Empty by design: the plugin
 * ships no provider- or model-specific defaults, and the user file is the
 * source of truth.
 */
export function defaultLadder() {
  return { version: 1, cursor: 0, entries: [] };
}

function cleanString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Short display text for the picker's right-hand column. Collapse all
 * whitespace (including newlines) so one row can never break the dialog's
 * line budget; an empty value removes the note.
 */
function cleanNote(value) {
  const text = cleanString(value);
  return text ? text.replace(/\s+/g, " ") : null;
}

function expandHome(path, home) {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}

/**
 * Absolute path of the ladder file.
 *
 * Precedence:
 *   1. FAV_MODELS_LADDER (a full path; `~` is expanded)
 *   2. $XDG_CONFIG_HOME/opencode/fav-models/ladder.json
 *   3. ~/.config/opencode/fav-models/ladder.json
 */
export function resolveLadderPath(env = process.env, home = homedir()) {
  const override = cleanString(env && env[ENV_OVERRIDE]);
  if (override) return expandHome(override, home);

  const xdg = cleanString(env && env.XDG_CONFIG_HOME);
  const base = xdg ? expandHome(xdg, home) : join(home, ".config");
  return join(base, "opencode", CONFIG_SUBDIR, CONFIG_FILE);
}

/** Ladder file shipped next to the plugin, used as a read-only fallback. */
export function adjacentLadderPath() {
  return fileURLToPath(new URL(`./${CONFIG_FILE}`, import.meta.url));
}

/**
 * Coerce arbitrary parsed JSON into a valid ladder. Invalid entries are
 * dropped, `id` is accepted as an alias for `modelID` (the wire field), and
 * the cursor is clamped into range.
 */
export function normalizeLadder(raw) {
  const seed = defaultLadder();
  if (!raw || typeof raw !== "object") {
    return { version: seed.version, cursor: 0, entries: [] };
  }

  const entries = [];
  const source = Array.isArray(raw.entries) ? raw.entries : [];
  for (const item of source) {
    if (!item || typeof item !== "object") continue;
    const modelID = cleanString(item.modelID) || cleanString(item.id);
    const providerID = cleanString(item.providerID);
    if (!modelID || !providerID) continue;

    const entry = { providerID, modelID };
    const label = cleanString(item.label);
    if (label) entry.label = label;
    const variant = cleanString(item.variant);
    if (variant) entry.variant = variant;
    const note = cleanNote(item.note);
    if (note) entry.note = note;
    entries.push(entry);
  }

  const version = Number.isInteger(raw.version) ? raw.version : seed.version;
  const cursor = Number.isInteger(raw.cursor) ? raw.cursor : 0;
  return {
    version,
    cursor: entries.length ? Math.min(Math.max(cursor, 0), entries.length - 1) : 0,
    entries,
  };
}

/** Read one ladder file. Missing or corrupt files yield the seed ladder. */
export function readLadderAt(path) {
  if (!path || !existsSync(path)) return defaultLadder();
  try {
    return normalizeLadder(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return defaultLadder();
  }
}

/**
 * Read the ladder. The user file wins; when it is missing, the plugin-adjacent
 * file is tried; otherwise the seed ladder is returned.
 */
export function readLadder(options = {}) {
  const env = options.env || process.env;
  const home = options.home || homedir();
  const userPath = options.path || resolveLadderPath(env, home);

  if (existsSync(userPath)) return readLadderAt(userPath);
  if (options.fallback === false) return defaultLadder();

  const fallbackPath =
    options.fallbackPath === undefined
      ? adjacentLadderPath()
      : options.fallbackPath;
  if (fallbackPath && fallbackPath !== userPath && existsSync(fallbackPath)) {
    return readLadderAt(fallbackPath);
  }
  return defaultLadder();
}

/** Atomically write one ladder file (temp file + rename in the same dir). */
export function writeLadderAt(ladder, path) {
  const normalized = normalizeLadder(ladder);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`);
  renameSync(tmp, path);
  return path;
}

/**
 * Write the ladder to the user's config path (never to the plugin-adjacent
 * fallback). Returns the path written.
 */
export function writeLadder(ladder, options = {}) {
  const path =
    options.path ||
    resolveLadderPath(options.env || process.env, options.home || homedir());
  return writeLadderAt(ladder, path);
}

function wrap(index, size) {
  return ((index % size) + size) % size;
}

/**
 * Find the ladder row matching a model selection.
 *
 * A selection is `{ providerID, modelID | id, variant? }`. An exact match
 * (provider, model and variant) wins. Otherwise a provider+model match is
 * used, preferring the persisted cursor when several rows share the model.
 * Returns -1 when the selection is unknown.
 */
export function findEntryIndex(ladder, selection) {
  const entries = ladder && Array.isArray(ladder.entries) ? ladder.entries : [];
  if (!selection) return -1;
  const providerID = cleanString(selection.providerID);
  const modelID =
    cleanString(selection.modelID) || cleanString(selection.id);
  if (!providerID || !modelID) return -1;
  const variant = cleanString(selection.variant);

  let modelMatch = -1;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.providerID !== providerID || entry.modelID !== modelID) continue;
    if (variant && entry.variant === variant) return index;
    if (modelMatch < 0) modelMatch = index;
  }

  // No exact variant match: when the cursor already sits on the same model,
  // prefer it over an arbitrary row. This keeps the variant-less selections
  // (e.g. a model default) on the rung the user was last using.
  if (Number.isInteger(ladder.cursor)) {
    const cursorEntry = entries[ladder.cursor];
    if (
      cursorEntry &&
      cursorEntry.providerID === providerID &&
      cursorEntry.modelID === modelID &&
      (!variant || cursorEntry.variant === variant)
    ) {
      return ladder.cursor;
    }
  }

  return modelMatch;
}

/**
 * Pick the row `delta` rungs away from the current model.
 *
 * Matches the native favourite-cycle behaviour: when the current model is not
 * in the ladder, "next" selects the first row and "previous" selects the last.
 * With no rows it returns `{ index: -1, entry: null }`.
 */
export function chooseStep(ladder, selection, delta = 1) {
  const entries = ladder && Array.isArray(ladder.entries) ? ladder.entries : [];
  if (!entries.length) return { index: -1, entry: null };

  const current = findEntryIndex(ladder, selection);
  const index =
    current < 0
      ? delta > 0
        ? 0
        : entries.length - 1
      : wrap(current + delta, entries.length);

  return { index, entry: entries[index] };
}

/** Append an entry. Returns a new ladder. */
export function addEntry(ladder, entry) {
  const next = normalizeLadder(ladder);
  const normalized = normalizeLadder({ entries: [entry] }).entries;
  if (!normalized.length) {
    throw new Error("entry needs providerID and modelID");
  }
  next.entries.push(normalized[0]);
  return next;
}

/** Remove by zero-based index (preferred) or by label/modelID. */
export function removeEntry(ladder, target) {
  const next = normalizeLadder(ladder);
  let index = -1;
  if (Number.isInteger(target)) {
    index = target;
  } else if (typeof target === "string" && target.trim()) {
    const needle = target.trim();
    index = next.entries.findIndex(
      (entry) => entry.label === needle || entry.modelID === needle,
    );
  }
  if (index < 0 || index >= next.entries.length) {
    throw new Error(`no ladder entry at ${JSON.stringify(target)}`);
  }

  next.entries.splice(index, 1);
  next.cursor = next.entries.length
    ? Math.min(next.cursor, next.entries.length - 1)
    : 0;
  return next;
}

/** Replace the entry at `index` (zero-based). Returns a new ladder. */
export function setEntry(ladder, index, patch) {
  const next = normalizeLadder(ladder);
  if (!Number.isInteger(index) || index < 0 || index >= next.entries.length) {
    throw new Error(`no ladder entry at index ${index}`);
  }

  const merged = { ...next.entries[index], ...(patch || {}) };
  const normalized = normalizeLadder({ entries: [merged] }).entries;
  if (!normalized.length) throw new Error("entry needs providerID and modelID");
  next.entries[index] = normalized[0];
  return next;
}

/** Human-readable one-line description of a ladder entry. */
export function describeEntry(entry, index, total) {
  if (!entry) return "no entries";
  const label = entry.label || entry.modelID;
  const effort = entry.variant ? `@${entry.variant}` : "";
  const pos = Number.isInteger(index) ? `${index + 1}/${total} · ` : "";
  return `${pos}${label} (${entry.modelID}${effort})`;
}
