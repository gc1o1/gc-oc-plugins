import test from "node:test"
import assert from "node:assert/strict"
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  legacyConfigFile,
  loadButtons,
  saveButtons,
  userConfigFile,
} from "../config.js"
import { DEFAULT_BUTTONS } from "../shared.js"

// Every test gets its own HOME/XDG sandbox.  Path resolution takes the env
// explicitly, so nothing here can touch the developer's real config tree.
function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "buttons-config-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = {
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "xdg"),
  }
  return { root, env }
}

function writeConfig(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value))
}

const ONE_PROMPT = [{ kind: "prompt", text: "hi" }]

// ---- paths ------------------------------------------------------------------

test("userConfigFile is plugin-options/buttons.json under XDG_CONFIG_HOME", () => {
  const env = { HOME: "/home/u", XDG_CONFIG_HOME: "/xdg" }
  assert.equal(userConfigFile(env), "/xdg/opencode/plugin-options/buttons.json")
})

test("userConfigFile honours HOME when XDG_CONFIG_HOME is unset or blank", () => {
  assert.equal(
    userConfigFile({ HOME: "/home/u" }),
    "/home/u/.config/opencode/plugin-options/buttons.json",
  )
  assert.equal(
    userConfigFile({ HOME: "/home/u", XDG_CONFIG_HOME: "   " }),
    "/home/u/.config/opencode/plugin-options/buttons.json",
  )
})

test("legacyConfigFile is the old top-level config-dir buttons.json", () => {
  const env = { HOME: "/home/u", XDG_CONFIG_HOME: "/xdg" }
  assert.equal(legacyConfigFile(env), "/xdg/opencode/buttons.json")
})

// ---- loading ----------------------------------------------------------------

test("loadButtons defaults when no config file exists", (t) => {
  const { env } = sandbox(t)
  const loaded = loadButtons(env)
  assert.equal(loaded.source, "default")
  assert.equal(loaded.file, undefined)
  assert.deepEqual(loaded.buttons, DEFAULT_BUTTONS)
})

test("loadButtons reads the primary plugin-options file", (t) => {
  const { env } = sandbox(t)
  writeConfig(userConfigFile(env), ONE_PROMPT)
  const loaded = loadButtons(env)
  assert.equal(loaded.source, "file")
  assert.equal(loaded.file, userConfigFile(env))
  assert.equal(loaded.buttons.length, 1)
  assert.equal(loaded.buttons[0].text, "hi")
})

test("loadButtons still reads a legacy top-level buttons.json", (t) => {
  const { env } = sandbox(t)
  writeConfig(legacyConfigFile(env), ONE_PROMPT)
  const loaded = loadButtons(env)
  assert.equal(loaded.source, "file")
  assert.equal(loaded.file, legacyConfigFile(env))
  assert.equal(loaded.buttons.length, 1)
})

test("the primary plugin-options file wins over the legacy location", (t) => {
  const { env } = sandbox(t)
  writeConfig(legacyConfigFile(env), ONE_PROMPT)
  writeConfig(userConfigFile(env), [
    { kind: "command", slash: "cz", fallback: "cz.panel" },
  ])
  const loaded = loadButtons(env)
  assert.equal(loaded.file, userConfigFile(env))
  assert.equal(loaded.buttons[0].kind, "command")
})

test("a corrupt primary file falls through to the legacy location", (t) => {
  const { env } = sandbox(t)
  writeConfig(userConfigFile(env), "{ not json")
  writeConfig(legacyConfigFile(env), ONE_PROMPT)
  const loaded = loadButtons(env)
  assert.equal(loaded.file, legacyConfigFile(env))
  assert.equal(loaded.buttons[0].text, "hi")
})

test("an explicit empty list in the legacy file is honoured", (t) => {
  const { env } = sandbox(t)
  writeConfig(legacyConfigFile(env), { version: 1, buttons: [] })
  const loaded = loadButtons(env)
  assert.equal(loaded.source, "file")
  assert.deepEqual(loaded.buttons, [])
})

// ---- saving -----------------------------------------------------------------

test("saveButtons writes plugin-options/buttons.json and creates the directory", (t) => {
  const { env } = sandbox(t)
  const path = saveButtons(ONE_PROMPT, env)
  assert.equal(path, userConfigFile(env))
  assert.ok(existsSync(path))
  assert.deepEqual(readdirSync(dirname(path)), ["buttons.json"])
})

test("saveButtons round-trips through loadButtons", (t) => {
  const { env } = sandbox(t)
  const buttons = [
    { kind: "command", slash: "sstats", fallback: "sstats.open" },
    { kind: "prompt", label: "Go", text: "do it", delivery: "steer" },
  ]
  saveButtons(buttons, env)
  const loaded = loadButtons(env)
  assert.equal(loaded.source, "file")
  assert.equal(loaded.file, userConfigFile(env))
  assert.deepEqual(loaded.buttons, buttons)
})

test("saveButtons normalizes on the way out", (t) => {
  const { env } = sandbox(t)
  saveButtons([{ kind: "prompt", text: "ok" }, { kind: "command" }], env)
  assert.equal(loadButtons(env).buttons.length, 1)
})

test("saveButtons writes a versioned document with a trailing newline", (t) => {
  const { env } = sandbox(t)
  const path = saveButtons(ONE_PROMPT, env)
  const text = readFileSync(path, "utf8")
  assert.match(text, /"version": 1/)
  assert.ok(text.endsWith("\n"))
})

test("saveButtons leaves no temporary sibling behind", (t) => {
  const { env } = sandbox(t)
  saveButtons(ONE_PROMPT, env)
  assert.deepEqual(readdirSync(dirname(userConfigFile(env))), ["buttons.json"])
})

test("saveButtons writes through a symlinked config path, keeping the link", (t) => {
  const { root, env } = sandbox(t)
  const target = join(root, "repo", "plugin-options", "buttons.json")
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify(ONE_PROMPT))
  const link = userConfigFile(env)
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(target, link)

  assert.equal(saveButtons([{ kind: "prompt", text: "new" }], env), link)
  assert.ok(lstatSync(link).isSymbolicLink(), "the config path must stay a symlink")
  assert.equal(JSON.parse(readFileSync(target, "utf8")).buttons[0].text, "new")
  assert.deepEqual(readdirSync(dirname(target)), ["buttons.json"])
})

test("saveButtons returns null when the target cannot be created", (t) => {
  const { root } = sandbox(t)
  const blocked = join(root, "blocked")
  writeFileSync(blocked, "not a directory")
  assert.equal(saveButtons(ONE_PROMPT, { HOME: root, XDG_CONFIG_HOME: blocked }), null)
})
