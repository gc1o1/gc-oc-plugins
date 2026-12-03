// User configuration and persistent log location for opencode-task-digest.
//
// Settings resolve in this order (highest first):
//   1. options passed to the plugin at registration (ctx.options)
//   2. $XDG_CONFIG_HOME/opencode/plugin-options/opencode-task-digest.json
//      (default ~/.config/opencode/plugin-options/opencode-task-digest.json)
//   3. an options.json beside the plugin, kept as a legacy fallback
//   4. the built-in defaults below
//
// A missing, unreadable, malformed or non-object layer is skipped, never
// fatal: the next layer still applies. The view's model picker (`m`) is the
// only writer: it saves `digestModel` to the user config path, atomically and
// without touching any other key. It never creates the adjacent legacy file,
// and no real options file is shipped; options.example.json documents the
// shape.
//
// The breadcrumb/debug log lives in the XDG state tree, not in the plugin
// directory and not in the OS temporary directory:
//   $XDG_STATE_HOME/opencode/opencode-task-digest.log
//   default ~/.local/state/opencode/opencode-task-digest.log

import {
  appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export const PLUGIN_NAME = "opencode-task-digest"

export const DEFAULT_OPTIONS = Object.freeze({
  // `digestModel` empty means "use the server default model"; a pin is
  // written as "provider/model" and may carry an optional :effort.
  digestEnabled: true,
  digestModel: "",
  // The digest only summarizes, so a low reasoning effort is enough. Empty
  // keeps the default model's own effort; a pinned digestModel uses the
  // effort in its reference instead.
  digestEffort: "low",
  // Hidden reasoning is usually the largest event stream and the least
  // useful digest input; excluding it by default keeps the queue small.
  digestIncludeThoughts: false,
  digestDebounceMs: 900,
  // Draining a backlog is one model call per batch; a shorter gap and a
  // larger batch cut the wall-clock time without changing the work.
  digestCooldownMs: 1500,
  autoRefreshMs: 5000,
  digestMaxInputChars: 24000,
  digestMaxAttempts: 3,
  digestMaxCalls: 60,
  digestTimeoutMs: 60000,
})

function configBase(env, home) {
  const xdg = typeof env?.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME.trim()
  return xdg ? env.XDG_CONFIG_HOME.trim() : join(home, ".config")
}

export function userOptionsPath(env = process.env, home = homedir()) {
  return join(configBase(env, home), "opencode", "plugin-options", `${PLUGIN_NAME}.json`)
}

/** The compatibility file beside the plugin. Never the preferred home and
 *  never created by the plugin. */
export function legacyOptionsPath() {
  return fileURLToPath(new URL("../options.json", import.meta.url))
}

export function stateLogPath(env = process.env, home = homedir()) {
  const xdg = typeof env?.XDG_STATE_HOME === "string" && env.XDG_STATE_HOME.trim()
  const base = xdg ? env.XDG_STATE_HOME.trim() : join(home, ".local", "state")
  return join(base, "opencode", `${PLUGIN_NAME}.log`)
}

/** Parse an options file. Returns a plain object or null for missing,
 *  unreadable, malformed and non-object files (including arrays). */
export function readOptionsObject(path) {
  try {
    if (!path || !existsSync(path)) return null
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    return parsed
  } catch {
    return null
  }
}

/** The first usable file layer: user config, then the adjacent legacy file,
 *  then {}. `legacyPath` is injectable so tests never touch a real adjacent
 *  user file. */
export function readOptionsFile(env = process.env, home = homedir(), legacyPath = legacyOptionsPath()) {
  return readOptionsObject(userOptionsPath(env, home))
    ?? readOptionsObject(legacyPath)
    ?? {}
}

function bool(value, fallback) {
  if (value === true || value === false) return value
  if (value === 0 || value === 1) return value === 1
  if (typeof value === "string") {
    const raw = value.trim().toLowerCase()
    if (raw === "true" || raw === "1" || raw === "yes" || raw === "on") return true
    if (raw === "false" || raw === "0" || raw === "no" || raw === "off") return false
  }
  return fallback
}

function int(value, fallback, min, max) {
  const number = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(max, Math.round(number)))
}

// Effort names a direct provider request accepts. An empty string keeps the
// model's own effort; anything unrecognized falls back to the default. The
// exported list is also the picker's fallback when a model advertises no
// named variants, so validation and the select share one source.
export const DIGEST_EFFORT_NAMES = Object.freeze(["minimal", "low", "medium", "high", "xhigh", "max"])

const EFFORT_NAMES = new Set(["", ...DIGEST_EFFORT_NAMES])

function effortName(value, fallback) {
  if (typeof value !== "string") return fallback
  const name = value.trim().toLowerCase()
  return EFFORT_NAMES.has(name) ? name : fallback
}

/** Validate and clamp a raw options object. Unknown keys are ignored, so a
 *  newer config stays readable by an older plugin. */
export function normalizeOptions(raw = {}) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  return {
    digestEnabled: bool(source.digestEnabled, DEFAULT_OPTIONS.digestEnabled),
    digestModel: typeof source.digestModel === "string" ? source.digestModel.trim() : DEFAULT_OPTIONS.digestModel,
    digestEffort: effortName(source.digestEffort, DEFAULT_OPTIONS.digestEffort),
    digestIncludeThoughts: bool(source.digestIncludeThoughts, DEFAULT_OPTIONS.digestIncludeThoughts),
    digestDebounceMs: int(source.digestDebounceMs, DEFAULT_OPTIONS.digestDebounceMs, 200, 10000),
    digestCooldownMs: int(source.digestCooldownMs, DEFAULT_OPTIONS.digestCooldownMs, 0, 120000),
    autoRefreshMs: int(source.autoRefreshMs, DEFAULT_OPTIONS.autoRefreshMs, 1000, 60000),
    digestMaxInputChars: int(source.digestMaxInputChars, DEFAULT_OPTIONS.digestMaxInputChars, 1000, 60000),
    digestMaxAttempts: int(source.digestMaxAttempts, DEFAULT_OPTIONS.digestMaxAttempts, 0, 10),
    digestMaxCalls: int(source.digestMaxCalls, DEFAULT_OPTIONS.digestMaxCalls, 0, 500),
    digestTimeoutMs: int(source.digestTimeoutMs, DEFAULT_OPTIONS.digestTimeoutMs, 5000, 300000),
  }
}

/** Merge registration options over the file layer over the defaults. Only
 *  own, defined registration keys participate: a key left out of the plugin
 *  registration must not erase a user file setting. */
export function resolveOptions(registered = {}, env = process.env, home = homedir(), legacyPath = legacyOptionsPath()) {
  const file = readOptionsFile(env, home, legacyPath)
  const overrides = {}
  if (registered && typeof registered === "object" && !Array.isArray(registered)) {
    for (const [key, value] of Object.entries(registered)) {
      if (value !== undefined && value !== null) overrides[key] = value
    }
  }
  return normalizeOptions({ ...file, ...overrides })
}

/** Replace one JSON file atomically: write a temp file in the same directory,
 *  set its mode explicitly (umask must not strip it), then rename over the
 *  target. A stale temp can never be clobbered (`wx`), and a `finally`
 *  removes it on any failure so no `*.tmp` litter survives a broken save. */
function writeObjectAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  let mode = 0o600
  try {
    mode = statSync(path).mode & 0o7777
  } catch (error) {
    if (error?.code !== "ENOENT") throw error
  }
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode, flag: "wx" })
    chmodSync(temp, mode)
    renameSync(temp, path)
  } finally {
    try {
      rmSync(temp, { force: true })
    } catch {}
  }
}

/** The file an atomic replace must land on. A config path that is a symlink
 *  (the common dotfiles layout: ~/.config/... -> a repo file) must keep its
 *  link; writing the link path with temp+rename would replace the link itself
 *  and leave the target untouched. Resolve the link first, so the temp file
 *  lives in the target's directory and the link stays intact. A dangling link
 *  resolves relative to its own directory: the first save creates the target. */
function writeTarget(path) {
  try {
    if (!lstatSync(path).isSymbolicLink()) return path
  } catch (error) {
    if (error?.code === "ENOENT") return path // nothing there yet
    throw error
  }
  try {
    return realpathSync(path)
  } catch (error) {
    if (error?.code !== "ENOENT") throw error
    const link = readlinkSync(path)
    return isAbsolute(link) ? link : resolve(dirname(path), link)
  }
}

/** Persist a `digestModel` reference to the primary user path, preserving
 *  every unrelated key from the file being shadowed: the existing user file
 *  when there is one, otherwise the fallback chain that supplied the active
 *  configuration (user path, then the adjacent legacy file). Without that
 *  fallback merge, the first save under an XDG path would hide a pin that
 *  only lived in the fallback. A symlinked settings path (a dotfiles setup)
 *  is updated through its link. Returns true on success; a write failure is
 *  reported to the caller and leaves the file untouched. */
export function saveDigestModel(reference, env = process.env, home = homedir(), legacyPath = legacyOptionsPath()) {
  try {
    const value = typeof reference === "string" ? reference.trim() : ""
    if (!value) return false
    const path = userOptionsPath(env, home)
    const next = { ...(readOptionsObject(path) ?? readOptionsFile(env, home, legacyPath)) }
    next.digestModel = value
    writeObjectAtomic(writeTarget(path), next)
    return true
  } catch {
    return false
  }
}

/** Append one line to the XDG state log. Best effort: an unwritable state
 *  directory must never break a render or a session. Returns the path used. */
export function appendPluginLog(line, env = process.env, home = homedir()) {
  const path = stateLogPath(env, home)
  try {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, `${new Date().toISOString()} ${String(line)}\n`)
  } catch {
    // Logging is diagnostic only.
  }
  return path
}
