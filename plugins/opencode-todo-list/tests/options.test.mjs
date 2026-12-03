import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  DEFAULT_OPTIONS,
  appendPluginLog,
  legacyOptionsPath,
  normalizeOptions,
  readOptionsFile,
  resolveOptions,
  stateLogPath,
  userOptionsPath,
} from "../src/options.mjs"

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..")
const EXAMPLE = path.join(PLUGIN_ROOT, "options.example.json")

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "todo-options-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), "utf8")
}

test("user config path honours XDG_CONFIG_HOME and falls back to ~/.config", () => {
  assert.equal(
    userOptionsPath({ XDG_CONFIG_HOME: "/home/u/xdg" }, "/home/u"),
    "/home/u/xdg/opencode/plugin-options/opencode-todo-list.json",
  )
  assert.equal(
    userOptionsPath({}, "/home/u"),
    "/home/u/.config/opencode/plugin-options/opencode-todo-list.json",
  )
  assert.equal(legacyOptionsPath(), path.join(PLUGIN_ROOT, "options.json"))
})

test("state log path honours XDG_STATE_HOME and falls back to ~/.local/state", () => {
  assert.equal(
    stateLogPath({ XDG_STATE_HOME: "/home/u/state" }, "/home/u"),
    "/home/u/state/opencode/opencode-todo-list.log",
  )
  assert.equal(
    stateLogPath({}, "/home/u"),
    "/home/u/.local/state/opencode/opencode-todo-list.log",
  )
})

test("defaults apply when no file exists", (t) => {
  const root = tempRoot(t)
  const env = { XDG_CONFIG_HOME: path.join(root, "config"), XDG_STATE_HOME: path.join(root, "state") }
  const options = resolveOptions({}, env, path.join(root, "home"), path.join(root, "legacy.json"))
  assert.deepEqual(options, normalizeOptions({}))
  assert.equal(options.maxSidebarItems, 8)
})

test("precedence is registration > user config > adjacent legacy > defaults", (t) => {
  const root = tempRoot(t)
  const home = path.join(root, "home")
  const env = { XDG_CONFIG_HOME: path.join(root, "config"), XDG_STATE_HOME: path.join(root, "state") }
  const user = userOptionsPath(env, home)
  const legacy = path.join(root, "legacy.json")
  writeJson(legacy, { maxSidebarItems: 4 })
  writeJson(user, { maxSidebarItems: 7 })

  const fileOnly = resolveOptions({}, env, home, legacy)
  assert.equal(fileOnly.maxSidebarItems, 7, "user file wins over legacy")

  const withRegistration = resolveOptions({ maxSidebarItems: 12 }, env, home, legacy)
  assert.equal(withRegistration.maxSidebarItems, 12, "registration wins")

  // File layers are whole-object precedence, the house convention: a
  // present user file replaces the adjacent legacy file rather than merging
  // keys from it.
  writeJson(user, {})
  assert.equal(resolveOptions({}, env, home, legacy).maxSidebarItems, DEFAULT_OPTIONS.maxSidebarItems)
})

test("a malformed user file falls back to the legacy file, then defaults", (t) => {
  const root = tempRoot(t)
  const home = path.join(root, "home")
  const env = { XDG_CONFIG_HOME: path.join(root, "config"), XDG_STATE_HOME: path.join(root, "state") }
  const user = userOptionsPath(env, home)
  const legacy = path.join(root, "legacy.json")
  writeJson(user, "{ not json")
  writeJson(legacy, { maxSidebarItems: 5 })
  assert.equal(resolveOptions({}, env, home, legacy).maxSidebarItems, 5)

  writeJson(user, "[1,2,3]")
  assert.equal(resolveOptions({}, env, home, legacy).maxSidebarItems, 5, "arrays are not options")

  writeJson(legacy, "also broken")
  assert.equal(resolveOptions({}, env, home, legacy).maxSidebarItems, DEFAULT_OPTIONS.maxSidebarItems)
})

test("registration values are validated and clamped, unknown keys ignored", () => {
  const options = normalizeOptions({
    maxSidebarItems: "99",
    nonsense: true,
  })
  assert.equal(options.maxSidebarItems, 20)
  assert.equal("nonsense" in options, false)
  assert.equal(normalizeOptions({ maxSidebarItems: 1 }).maxSidebarItems, 3)
})

test("the example file parses and documents only shipped defaults", () => {
  const raw = JSON.parse(fs.readFileSync(EXAMPLE, "utf8"))
  assert.ok(raw && typeof raw === "object" && !Array.isArray(raw))
  for (const key of Object.keys(raw)) assert.ok(key in DEFAULT_OPTIONS, `unexpected example key ${key}`)
  for (const value of Object.values(raw)) {
    if (typeof value === "string") {
      assert.doesNotMatch(value, /@|https?:|Users|home\//i)
    }
  }
})

test("the plugin ignores a real adjacent options.json", () => {
  const ignored = fs.readFileSync(path.join(PLUGIN_ROOT, ".gitignore"), "utf8")
  assert.match(ignored, /^options\.json$/m)
})

test("appendPluginLog creates the XDG state directory and writes there", (t) => {
  const root = tempRoot(t)
  const env = { XDG_STATE_HOME: path.join(root, "state") }
  const file = appendPluginLog("hello", env, path.join(root, "home"))
  assert.equal(file, path.join(root, "state", "opencode", "opencode-todo-list.log"))
  assert.match(fs.readFileSync(file, "utf8"), /hello/)
})

test("the TUI loader writes its breadcrumb only to the XDG state tree", () => {
  const tui = fs.readFileSync(path.join(PLUGIN_ROOT, "tui.js"), "utf8")
  const index = fs.readFileSync(path.join(PLUGIN_ROOT, "index.js"), "utf8")
  assert.doesNotMatch(tui, /node:os|tmpdir\(/)
  assert.match(tui, /appendPluginLog/)
  assert.doesNotMatch(index, /node:os|tmpdir\(/)
})

test("readOptionsFile accepts an explicit legacy path and never needs HOME", (t) => {
  const root = tempRoot(t)
  const legacy = path.join(root, "legacy.json")
  writeJson(legacy, { maxSidebarItems: 6 })
  const env = { XDG_CONFIG_HOME: path.join(root, "config") }
  assert.deepEqual(readOptionsFile(env, path.join(root, "home"), legacy), { maxSidebarItems: 6 })
  assert.deepEqual(readOptionsFile(env, path.join(root, "home"), path.join(root, "missing.json")), {})
})
