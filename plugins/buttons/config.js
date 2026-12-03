// buttons/config.js — filesystem + path glue for the user-editable buttons
// config.  The pure parse/serialize rules live in shared.js; this module only
// decides WHERE the config lives and performs the reads/writes.
//
// The primary config file is a hand-editable `buttons.json` in the shared
// `plugin-options/` subdirectory of the user's OpenCode config dir (XDG:
// `$XDG_CONFIG_HOME/opencode/plugin-options` else
// `~/.config/opencode/plugin-options`), matching the sibling plugins.  It
// lives OUTSIDE the plugin tree on purpose so a plugin redeploy (which rsyncs
// over the plugin directory) never drops the user's buttons.  Two fallbacks
// are read when the primary is missing or does not parse: a `buttons.json`
// directly in the OpenCode config dir (the pre-plugin-options location) and a
// `buttons.json` sitting beside the plugin entry (so a hand-placed file next
// to the code still works).  `buttons.example.json` ships as a copy-able
// template.  All writes go to the primary path.  Missing/invalid/other-shaped
// files fall back to the default table (shared.parseConfig).

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { parseConfig, stringifyConfig } from "./shared.js"

// The user's OpenCode config dir.  Honours XDG and falls back to ~/.config.
function configDir(env) {
  const configHome =
    env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim()
      ? env.XDG_CONFIG_HOME
      : join(env.HOME ?? homedir(), ".config")
  return join(configHome, "opencode")
}

// The stable, redeploy-proof location for the user's buttons.json.  It sits in
// the shared plugin-options/ tree used by the sibling plugins.
export function userConfigFile(env = process.env) {
  return join(configDir(env), "plugin-options", "buttons.json")
}

// The pre-plugin-options location: a buttons.json directly in the OpenCode
// config dir.  Read as a compatibility fallback, never written.
export function legacyConfigFile(env = process.env) {
  return join(configDir(env), "buttons.json")
}

// A hand-editable file beside the plugin entry, read as a fallback.  Resolved
// from this module's own URL so it points at the plugin dir wherever loaded.
export function pluginConfigFile() {
  try {
    return new URL("./buttons.json", import.meta.url)
  } catch {
    return null
  }
}

// Candidate config sources, highest precedence first: the user config file,
// then the legacy config-dir file, then the plugin-adjacent one.  The first
// that exists AND parses to a real document wins; otherwise the caller falls
// back to the default table.
function candidateFiles(env) {
  const out = [userConfigFile(env), legacyConfigFile(env)]
  const plugin = pluginConfigFile()
  if (plugin) out.push(plugin)
  return out
}

// Load the button table.  Returns `{ buttons, source, file }` where `source`
// is "file" (a config document was honoured) or "default".  `file` is the
// path that was honoured, or undefined.
export function loadButtons(env = process.env) {
  for (const file of candidateFiles(env)) {
    const path = typeof file === "string" ? file : file?.pathname
    if (!path || !existsSync(path)) continue
    let text
    try {
      text = readFileSync(path, "utf8")
    } catch {
      continue
    }
    const parsed = parseConfig(text)
    if (parsed.source === "file") return { ...parsed, file: path }
  }
  return { buttons: parseConfig(undefined).buttons, source: "default" }
}

// The real file a write should land in.  When the config path is a symlink
// (a common way to keep the file under version control), resolve the link so
// the temporary-file + rename below replaces the TARGET, not the link itself.
function writeTarget(path) {
  try {
    if (!lstatSync(path).isSymbolicLink()) return path
    const link = readlinkSync(path)
    return isAbsolute(link) ? link : resolve(dirname(path), link)
  } catch {
    return path
  }
}

// Write a file atomically: a temporary sibling is written first and renamed
// over the target, so a crash mid-save never leaves a truncated config.
function writeFileAtomic(path, text) {
  const target = writeTarget(path)
  mkdirSync(dirname(target), { recursive: true })
  const tmp = join(dirname(target), `.${basename(target)}.${process.pid}.${Date.now()}.tmp`)
  try {
    writeFileSync(tmp, text)
    renameSync(tmp, target)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {}
    throw err
  }
}

// Persist the button table to the user config file (creating its directory).
// Returns the written path, or null if the write failed.  The table is
// normalized on the way out (dropped buttons can't be written back).
export function saveButtons(buttons, env = process.env) {
  const path = userConfigFile(env)
  try {
    writeFileAtomic(path, stringifyConfig(buttons))
    return path
  } catch {
    return null
  }
}
