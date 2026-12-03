// User configuration for mcp-toggle.
//
// The plugin reads its settings from
//   $XDG_CONFIG_HOME/opencode/plugin-options/mcp-toggle.json
// and falls back to an options.json placed beside this file (useful for a
// self-contained checkout). No real options file is shipped with the plugin;
// options.example.json documents the shape.

import { randomBytes } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"

const PLUGIN = "mcp-toggle"

export function userOptionsPath(env = process.env, home = homedir()) {
  const base = typeof env.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME.trim()
    ? env.XDG_CONFIG_HOME.trim()
    : join(home, ".config")
  return join(base, "opencode", "plugin-options", `${PLUGIN}.json`)
}

export function adjacentOptionsPath() {
  return new URL("./options.json", import.meta.url)
}

function readObject(path) {
  try {
    if (!existsSync(path)) return {}
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function readOptionsFile(env = process.env, home = homedir()) {
  const user = readObject(userOptionsPath(env, home))
  if (Object.keys(user).length) return user
  return readObject(adjacentOptionsPath())
}

// Resolve the final target of an options file, following symlinks so an
// atomic rename replaces the TARGET (e.g. a symlink back into the working
// tree) and never clobbers the link itself.  A dangling link is fine: its
// (not-yet-existing) target is exactly where the file should be created.
// Parent-directory symlinks are handled by the filesystem.  Cycles are
// rejected instead of spinning forever.
function resolveOptionsTarget(path) {
  let target = resolve(path)
  const seen = new Set()
  for (let guard = 0; guard < 64; guard++) {
    if (seen.has(target)) throw new Error("mcp-toggle options symlink cycle")
    seen.add(target)
    let info
    try {
      info = lstatSync(target)
    } catch (error) {
      if (error.code === "ENOENT") return target
      throw error
    }
    if (!info.isSymbolicLink()) return target
    const link = readlinkSync(target)
    target = isAbsolute(link) ? link : resolve(dirname(target), link)
  }
  throw new Error("mcp-toggle options symlink cycle")
}

// Atomically persist one options file.  The temp file is `wx`-created in the
// SAME directory as the resolved target, so renameSync is atomic and a
// concurrent writer cannot be clobbered; the temp is removed in `finally`.
// An existing file's mode is preserved; a brand-new file is private (0o600).
// Returns the resolved target path.
function writeAtomic(path, options) {
  const target = resolveOptionsTarget(path)
  mkdirSync(dirname(target), { recursive: true })
  let mode = 0o600
  try {
    mode = statSync(target).mode & 0o777
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  const temp = join(dirname(target), `.${PLUGIN}-${randomBytes(12).toString("hex")}.tmp`)
  try {
    writeFileSync(temp, `${JSON.stringify(options, null, 2)}\n`, { flag: "wx", mode })
    renameSync(temp, target)
  } finally {
    rmSync(temp, { force: true })
  }
  return target
}

export function writeOptionsFile(options, env = process.env, home = homedir()) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("options must be an object")
  }
  const path = userOptionsPath(env, home)
  // Both branches go through the symlink-safe writer: the user path may be a
  // symlink into a working tree, and MCP_TOGGLE_OPTIONS_MIRROR may be one too.
  writeAtomic(path, options)
  const mirror = typeof env.MCP_TOGGLE_OPTIONS_MIRROR === "string"
    ? env.MCP_TOGGLE_OPTIONS_MIRROR.trim()
    : ""
  if (mirror) writeAtomic(mirror, options)
  return path
}
