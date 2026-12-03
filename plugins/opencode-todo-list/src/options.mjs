// User configuration and persistent log location for opencode-todo-list.
//
// Settings resolve in this order (highest first):
//   1. options passed to the plugin at registration (ctx.options)
//   2. $XDG_CONFIG_HOME/opencode/plugin-options/opencode-todo-list.json
//      (default ~/.config/opencode/plugin-options/opencode-todo-list.json)
//   3. an options.json beside the plugin, kept as a legacy fallback
//   4. the built-in defaults below
//
// A missing, unreadable, malformed or non-object layer is skipped, never
// fatal: the next layer still applies. No options file is written by the
// plugin, and no real options file is shipped; options.example.json
// documents the shape.
//
// The breadcrumb/debug log lives in the XDG state tree, not in the plugin
// directory and not in the OS temporary directory:
//   $XDG_STATE_HOME/opencode/opencode-todo-list.log
//   default ~/.local/state/opencode/opencode-todo-list.log

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export const PLUGIN_NAME = "opencode-todo-list"

export const DEFAULT_OPTIONS = Object.freeze({
  maxSidebarItems: 8,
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

function int(value, fallback, min, max) {
  const number = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(max, Math.round(number)))
}

/** Validate and clamp a raw options object. Unknown keys are ignored, so a
 *  newer config stays readable by an older plugin. */
export function normalizeOptions(raw = {}) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  return {
    maxSidebarItems: int(source.maxSidebarItems, DEFAULT_OPTIONS.maxSidebarItems, 3, 20),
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
