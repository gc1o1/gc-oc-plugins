import { createHash, randomUUID as cryptoRandomUUID } from "node:crypto";
import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { utf8Bytes } from "./text.js";

export const PIN_LIMITS = Object.freeze({ perScope: 100, bytes: 4096 });

const FORMATS = new Set(["plain", "quote", "decision"]);
const SAFE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCOPE_KEYS = ["connection", "location", "projectID", "sessionCreated", "sessionID"];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Pins are only safe when the connection itself is identified. Session fields
 * alone can collide across servers, so there is no session-only fallback.
 */
function hasConnectionNamespace(scope) {
  return (
    isPlainObject(scope) &&
    typeof scope.connection === "string" &&
    scope.connection.trim().length > 0
  );
}

function absoluteDir(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return null;
  return trimmed;
}

function homeDir(home) {
  if (typeof home === "string" && home.trim()) return home.trim();
  return homedir();
}

/** JSON-safe value with recursively sorted object keys, used for hashing. */
function stableValue(value, seen = new WeakSet()) {
  if (value === null) return null;
  const kind = typeof value;
  if (kind === "string" || kind === "boolean") return value;
  if (kind === "number") return Number.isFinite(value) ? value : null;
  if (kind === "bigint") return String(value);
  if (kind !== "object") return null;
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    const array = value.map((entry) => stableValue(entry, seen));
    seen.delete(value);
    return array;
  }
  if (value instanceof Date) {
    seen.delete(value);
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const entry = stableValue(value[key], seen);
    if (entry !== undefined) out[key] = entry;
  }
  seen.delete(value);
  return out;
}

/**
 * Canonical scope fingerprint input. Only the five isolation-relevant fields
 * are read; location contributes only its directory. Unknown fields and
 * credentials never enter the hash.
 */
export function canonicalScope(scope) {
  const source = isPlainObject(scope) ? scope : {};
  const location = isPlainObject(source.location) ? source.location : null;
  const values = {
    connection: stableValue(source.connection) ?? null,
    location: location && typeof location.directory === "string" ? { directory: location.directory } : null,
    projectID: stableValue(source.projectID) ?? null,
    sessionCreated: stableValue(source.sessionCreated) ?? null,
    sessionID: stableValue(source.sessionID) ?? null,
  };
  const ordered = {};
  for (const key of Object.keys(values).sort()) ordered[key] = values[key];
  return JSON.stringify(ordered);
}

export function scopeHash(scope) {
  return createHash("sha256").update(canonicalScope(scope), "utf8").digest("hex");
}

/** `$XDG_STATE_HOME/opencode`, else ~/.local/state/opencode. */
export function stateRoot(env = process.env, home = homedir()) {
  const base = absoluteDir(env?.XDG_STATE_HOME) ?? path.join(homeDir(home), ".local", "state");
  return path.join(base, "opencode");
}

export function pinsDir(scope, { env = process.env, home = homedir() } = {}) {
  return path.join(stateRoot(env, home), "better-btw", "pins", "v1", scopeHash(scope));
}

function cleanPin(raw, expectedHash, expectedId) {
  if (!isPlainObject(raw)) return null;
  if (raw.version !== 1) return null;
  if (raw.id !== expectedId) return null;
  if (typeof raw.scopeHash !== "string" || raw.scopeHash !== expectedHash) return null;
  if (typeof raw.created !== "number" || !Number.isFinite(raw.created)) return null;
  if (typeof raw.text !== "string" || !raw.text.trim()) return null;
  if (utf8Bytes(raw.text) > PIN_LIMITS.bytes) return null;
  if (!FORMATS.has(raw.format)) return null;
  return {
    version: 1,
    id: raw.id,
    scopeHash: raw.scopeHash,
    created: raw.created,
    text: raw.text,
    format: raw.format,
  };
}

/**
 * Read this scope's pins. Corrupt notes, foreign scope hashes and unexpected
 * filenames are skipped individually so one bad file cannot hide siblings.
 */
export function listPins(scope, deps = {}) {
  if (!hasConnectionNamespace(scope)) return [];
  const {
    env = process.env,
    home = homedir(),
    readdirSync = fs.readdirSync,
    readFileSync = fs.readFileSync,
  } = deps;
  const directory = pinsDir(scope, { env, home });
  let names;
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  const expectedHash = scopeHash(scope);
  const pins = [];
  for (const name of Array.isArray(names) ? names : []) {
    if (typeof name !== "string" || !name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    if (!SAFE_ID.test(id)) continue;
    try {
      const raw = readFileSync(path.join(directory, name), "utf8");
      const pin = cleanPin(JSON.parse(raw), expectedHash, id);
      if (pin) pins.push(pin);
    } catch {
      // Ignore this note only.
    }
  }
  pins.sort((a, b) => b.created - a.created || a.id.localeCompare(b.id));
  return pins;
}

function pinError(code, message) {
  return { ok: false, error: { code, message } };
}

/**
 * Persist one user-approved line. The file contains exactly the Pin v1 fields:
 * no question, prompt, source ids, transcript or raw location.
 */
export function savePin({ scope, text, format = "plain" } = {}, deps = {}) {
  if (!hasConnectionNamespace(scope)) {
    return pinError(
      "missing_connection",
      "Saving a pin requires an unambiguous connection namespace.",
    );
  }
  if (typeof text !== "string" || !text.trim()) {
    return pinError("empty", "Pin text is empty.");
  }
  if (utf8Bytes(text) > PIN_LIMITS.bytes) {
    return pinError("too_large", `Pins are limited to ${PIN_LIMITS.bytes} bytes.`);
  }
  if (!FORMATS.has(format)) {
    return pinError("invalid_format", "Pin format must be plain, quote or decision.");
  }

  const {
    env = process.env,
    home = homedir(),
    mkdirSync = fs.mkdirSync,
    writeFileSync = fs.writeFileSync,
    renameSync = fs.renameSync,
    chmodSync = fs.chmodSync,
    unlinkSync = fs.unlinkSync,
    randomUUID = cryptoRandomUUID,
  } = deps;

  const existing = listPins(scope, deps);
  if (existing.length >= PIN_LIMITS.perScope) {
    return pinError(
      "limit_reached",
      `This margin already has ${PIN_LIMITS.perScope} pins; delete one before saving another.`,
    );
  }

  let id;
  try {
    id = String(randomUUID());
  } catch (error) {
    return pinError("write_failed", error?.message ?? String(error));
  }
  if (!SAFE_ID.test(id)) {
    return pinError("write_failed", "Generated pin id is not a safe filename.");
  }

  const created = typeof deps.now === "function" ? deps.now() : Date.now();
  const pin = {
    version: 1,
    id,
    scopeHash: scopeHash(scope),
    created: Number.isFinite(created) ? created : Date.now(),
    text,
    format,
  };
  const directory = pinsDir(scope, { env, home });
  const target = path.join(directory, `${id}.json`);
  const temp = path.join(
    directory,
    `.${id}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`,
  );

  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    writeFileSync(temp, JSON.stringify(pin), { encoding: "utf8", mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, target);
    return { ok: true, pin };
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Best effort only.
    }
    return { ok: false, error: { code: "write_failed", message: error?.message ?? String(error) } };
  }
}

/** Delete one pin by its validated UUID filename; traversal is rejected. */
export function deletePin(scope, id, deps = {}) {
  if (!hasConnectionNamespace(scope)) return false;
  if (typeof id !== "string" || !SAFE_ID.test(id)) return false;
  const {
    env = process.env,
    home = homedir(),
    unlinkSync = fs.unlinkSync,
  } = deps;
  try {
    unlinkSync(path.join(pinsDir(scope, { env, home }), `${id}.json`));
    return true;
  } catch {
    return false;
  }
}

/** Bulk delete only the safe pin files in this scope directory. */
export function clearPins(scope, deps = {}) {
  if (!hasConnectionNamespace(scope)) return { deleted: 0 };
  const {
    env = process.env,
    home = homedir(),
    readdirSync = fs.readdirSync,
    unlinkSync = fs.unlinkSync,
  } = deps;
  const directory = pinsDir(scope, { env, home });
  let names;
  try {
    names = readdirSync(directory);
  } catch {
    return { deleted: 0 };
  }
  let deleted = 0;
  for (const name of Array.isArray(names) ? names : []) {
    if (typeof name !== "string") continue;
    const id = name.endsWith(".json") ? name.slice(0, -5) : null;
    if (!id || !SAFE_ID.test(id)) continue;
    try {
      unlinkSync(path.join(directory, name));
      deleted += 1;
    } catch {
      // Leave the rest readable.
    }
  }
  return { deleted };
}
