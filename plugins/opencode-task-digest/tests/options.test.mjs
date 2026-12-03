import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  DEFAULT_OPTIONS,
  DIGEST_EFFORT_NAMES,
  appendPluginLog,
  legacyOptionsPath,
  normalizeOptions,
  readOptionsFile,
  resolveOptions,
  saveDigestModel,
  stateLogPath,
  userOptionsPath,
} from "../src/options.mjs"

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..")
const EXAMPLE = path.join(PLUGIN_ROOT, "options.example.json")

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "digest-options-"))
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
    "/home/u/xdg/opencode/plugin-options/opencode-task-digest.json",
  )
  assert.equal(
    userOptionsPath({}, "/home/u"),
    "/home/u/.config/opencode/plugin-options/opencode-task-digest.json",
  )
  assert.equal(legacyOptionsPath(), path.join(PLUGIN_ROOT, "options.json"))
})

test("state log path honours XDG_STATE_HOME and falls back to ~/.local/state", () => {
  assert.equal(
    stateLogPath({ XDG_STATE_HOME: "/home/u/state" }, "/home/u"),
    "/home/u/state/opencode/opencode-task-digest.log",
  )
  assert.equal(
    stateLogPath({}, "/home/u"),
    "/home/u/.local/state/opencode/opencode-task-digest.log",
  )
})

test("defaults apply when no file exists", (t) => {
  const root = tempRoot(t)
  const env = { XDG_CONFIG_HOME: path.join(root, "config"), XDG_STATE_HOME: path.join(root, "state") }
  const options = resolveOptions({}, env, path.join(root, "home"), path.join(root, "legacy.json"))
  assert.deepEqual(options, normalizeOptions({}))
  assert.equal(options.digestEnabled, true)
  assert.equal(options.digestModel, "")
})

test("precedence is registration > user config > adjacent legacy > defaults", (t) => {
  const root = tempRoot(t)
  const home = path.join(root, "home")
  const env = { XDG_CONFIG_HOME: path.join(root, "config"), XDG_STATE_HOME: path.join(root, "state") }
  const user = userOptionsPath(env, home)
  const legacy = path.join(root, "legacy.json")
  writeJson(legacy, { digestModel: "acme/model-a", digestDebounceMs: 300 })
  writeJson(user, { digestModel: "acme/model-b" })

  const fileOnly = resolveOptions({}, env, home, legacy)
  assert.equal(fileOnly.digestModel, "acme/model-b", "user file wins over legacy")
  // File layers are whole-object precedence, the house convention: a
  // present user file replaces the adjacent legacy file rather than merging
  // keys from it. Defaults still fill every key the winning layer omits.
  assert.equal(fileOnly.digestDebounceMs, DEFAULT_OPTIONS.digestDebounceMs)

  const withRegistration = resolveOptions({ digestDebounceMs: 1500 }, env, home, legacy)
  assert.equal(withRegistration.digestDebounceMs, 1500, "registration wins")
  assert.equal(withRegistration.digestModel, "acme/model-b", "registration omission keeps user value")
})

test("a malformed user file falls back to the legacy file, then defaults", (t) => {
  const root = tempRoot(t)
  const home = path.join(root, "home")
  const env = { XDG_CONFIG_HOME: path.join(root, "config"), XDG_STATE_HOME: path.join(root, "state") }
  const user = userOptionsPath(env, home)
  const legacy = path.join(root, "legacy.json")
  writeJson(user, "{ not json")
  writeJson(legacy, { digestModel: "acme/model-a" })
  assert.equal(resolveOptions({}, env, home, legacy).digestModel, "acme/model-a")

  writeJson(user, "[1,2,3]")
  assert.equal(resolveOptions({}, env, home, legacy).digestModel, "acme/model-a", "arrays are not options")

  writeJson(legacy, "also broken")
  assert.equal(resolveOptions({}, env, home, legacy).digestModel, DEFAULT_OPTIONS.digestModel)
})

test("registration values are validated and clamped, unknown keys ignored", () => {
  const options = normalizeOptions({
    digestEnabled: 0,
    digestModel: "  acme/model-a  ",
    digestDebounceMs: 1,
    digestCooldownMs: 9999999,
    autoRefreshMs: 1,
    digestMaxInputChars: "nope",
    digestMaxAttempts: -2,
    digestMaxCalls: 1000,
    digestTimeoutMs: 1000,
    nonsense: true,
  })
  assert.equal(options.digestEnabled, false)
  assert.equal(options.digestModel, "acme/model-a")
  assert.equal(options.digestIncludeThoughts, false, "thoughts are off unless enabled")
  assert.equal(options.digestDebounceMs, 200)
  assert.equal(options.digestCooldownMs, 120000)
  assert.equal(options.autoRefreshMs, 1000)
  assert.equal(options.digestMaxInputChars, DEFAULT_OPTIONS.digestMaxInputChars)
  assert.equal(options.digestMaxAttempts, 0)
  assert.equal(options.digestMaxCalls, 500)
  assert.equal(options.digestTimeoutMs, 5000)
  assert.equal("nonsense" in options, false)
})

test("digest effort defaults to low and rejects unknown names", () => {
  assert.equal(DEFAULT_OPTIONS.digestEffort, "low")
  assert.equal(normalizeOptions({}).digestEffort, "low")
  assert.equal(normalizeOptions({ digestEffort: "  HIGH  " }).digestEffort, "high")
  assert.equal(normalizeOptions({ digestEffort: "" }).digestEffort, "", "empty keeps the model's own effort")
  assert.equal(normalizeOptions({ digestEffort: "turbo" }).digestEffort, "low")
  assert.equal(normalizeOptions({ digestEffort: 3 }).digestEffort, "low")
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
  assert.equal(file, path.join(root, "state", "opencode", "opencode-task-digest.log"))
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
  writeJson(legacy, { digestModel: "acme/model-a" })
  const env = { XDG_CONFIG_HOME: path.join(root, "config") }
  assert.deepEqual(readOptionsFile(env, path.join(root, "home"), legacy), { digestModel: "acme/model-a" })
  assert.deepEqual(readOptionsFile(env, path.join(root, "home"), path.join(root, "missing.json")), {})
})

test("DIGEST_EFFORT_NAMES is the one effort list for validation and the picker", () => {
  assert.deepEqual([...DIGEST_EFFORT_NAMES], ["minimal", "low", "medium", "high", "xhigh", "max"])
  assert.ok(Object.isFrozen(DIGEST_EFFORT_NAMES))
  for (const name of DIGEST_EFFORT_NAMES) {
    assert.equal(normalizeOptions({ digestEffort: name }).digestEffort, name)
  }
  assert.equal(normalizeOptions({ digestEffort: "" }).digestEffort, "")
})

test("saveDigestModel creates parent directories and writes only digestModel", (t) => {
  const root = tempRoot(t)
  const home = path.join(root, "home")
  const env = { XDG_CONFIG_HOME: path.join(root, "config") }
  const legacy = path.join(root, "legacy.json")
  const user = userOptionsPath(env, home)
  assert.equal(fs.existsSync(path.dirname(user)), false)

  assert.equal(saveDigestModel("  acme/model-a:high  ", env, home, legacy), true)
  assert.ok(fs.existsSync(path.dirname(user)), "the plugin-options directory is created")
  assert.deepEqual(JSON.parse(fs.readFileSync(user, "utf8")), { digestModel: "acme/model-a:high" })
  assert.equal(fs.statSync(user).mode & 0o777, 0o600, "a new private file is not world-readable")
  assert.equal(fs.existsSync(legacy), false, "the adjacent legacy file is never created")
  assert.deepEqual(
    fs.readdirSync(path.dirname(user)).filter((name) => name.endsWith(".tmp")),
    [],
    "the atomic replace leaves no temporary file",
  )
})

test("saveDigestModel preserves unrelated keys and rejects invalid input", (t) => {
  const root = tempRoot(t)
  const home = path.join(root, "home")
  const env = { XDG_CONFIG_HOME: path.join(root, "config") }
  const legacy = path.join(root, "legacy.json")
  const user = userOptionsPath(env, home)
  const original = { digestEnabled: false, digestDebounceMs: 1200, digestIncludeThoughts: true }
  writeJson(user, original)

  assert.equal(saveDigestModel("acme/model-b", env, home, legacy), true)
  assert.deepEqual(JSON.parse(fs.readFileSync(user, "utf8")), { ...original, digestModel: "acme/model-b" })

  for (const invalid of ["", "   ", null, undefined, 42]) {
    assert.equal(saveDigestModel(invalid, env, home, legacy), false)
  }
  assert.deepEqual(
    JSON.parse(fs.readFileSync(user, "utf8")),
    { ...original, digestModel: "acme/model-b" },
    "a rejected save leaves the file untouched",
  )
})

test("saveDigestModel merges an adjacent legacy file when the user file is missing", (t) => {
  const root = tempRoot(t)
  const home = path.join(root, "home")
  const env = { XDG_CONFIG_HOME: path.join(root, "config") }
  const legacy = path.join(root, "legacy.json")
  const user = userOptionsPath(env, home)
  const legacyValue = { digestModel: "acme/old", digestEnabled: false, digestDebounceMs: 300 }
  writeJson(legacy, legacyValue)

  assert.equal(saveDigestModel("acme/new:low", env, home, legacy), true)
  assert.deepEqual(JSON.parse(fs.readFileSync(user, "utf8")), {
    digestModel: "acme/new:low",
    digestEnabled: false,
    digestDebounceMs: 300,
  })
  assert.deepEqual(JSON.parse(fs.readFileSync(legacy, "utf8")), legacyValue, "the legacy file is not rewritten")
})

test("saveDigestModel preserves the existing file mode", (t) => {
  const root = tempRoot(t)
  const home = path.join(root, "home")
  const env = { XDG_CONFIG_HOME: path.join(root, "config") }
  const user = userOptionsPath(env, home)
  writeJson(user, { digestEnabled: true })
  fs.chmodSync(user, 0o640)

  assert.equal(saveDigestModel("acme/model-a", env, home, path.join(root, "legacy.json")), true)
  assert.equal(fs.statSync(user).mode & 0o777, 0o640)
})

test("saveDigestModel follows a symlinked options file and keeps the link", (t) => {
  const root = tempRoot(t)
  const home = path.join(root, "home")
  const env = { XDG_CONFIG_HOME: path.join(root, "config") }
  const legacy = path.join(root, "legacy.json")
  const user = userOptionsPath(env, home)
  const target = path.join(root, "dotfiles", "task-digest.json")
  writeJson(target, { digestEnabled: false })
  fs.mkdirSync(path.dirname(user), { recursive: true })
  fs.symlinkSync(target, user)

  assert.equal(saveDigestModel("acme/model-b", env, home, legacy), true)
  assert.ok(fs.lstatSync(user).isSymbolicLink(), "the link stays a link")
  assert.equal(fs.readlinkSync(user), target)
  assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), { digestEnabled: false, digestModel: "acme/model-b" })
})

test("saveDigestModel resolves a dangling relative symlink against its directory", (t) => {
  const root = tempRoot(t)
  const home = path.join(root, "home")
  const env = { XDG_CONFIG_HOME: path.join(root, "config") }
  const user = userOptionsPath(env, home)
  const target = path.join(root, "dotfiles", "task-digest.json")
  fs.mkdirSync(path.dirname(user), { recursive: true })
  fs.symlinkSync(path.join("..", "..", "..", "dotfiles", "task-digest.json"), user)

  assert.equal(saveDigestModel("acme/model-c", env, home, path.join(root, "legacy.json")), true)
  assert.ok(fs.lstatSync(user).isSymbolicLink())
  assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), { digestModel: "acme/model-c" })
})

test("a failed save leaves no temporary file behind", (t) => {
  const root = tempRoot(t)
  const home = path.join(root, "home")
  const env = { XDG_CONFIG_HOME: path.join(root, "config") }
  const user = userOptionsPath(env, home)
  // A directory where the options file should be makes the final rename fail.
  fs.mkdirSync(user, { recursive: true })

  assert.equal(saveDigestModel("acme/model-a", env, home, path.join(root, "legacy.json")), false)
  assert.deepEqual(
    fs.readdirSync(path.dirname(user)).filter((name) => name.endsWith(".tmp")),
    [],
    "the temp file is removed on failure",
  )
})

