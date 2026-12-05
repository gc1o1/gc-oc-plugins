import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import {
  DEFAULTS, manifestPath, normalizeOptions, parsePinned, parseRunArgs, pinsFile,
  readOptionsFile, readPinned, saveOptionsFile, stateDir, userOptionsPath, writeManifest,
} from "../shared.js"

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "clean-old-sessions-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test("config path, missing or corrupt file, and file precedence", (t) => {
  const home = temp(t)
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, "config") }
  const file = userOptionsPath(env)
  assert.equal(file, join(env.XDG_CONFIG_HOME, "opencode/plugin-options/clean-old-sessions.json"))
  assert.equal(userOptionsPath({}, home), join(home, ".config/opencode/plugin-options/clean-old-sessions.json"))
  assert.deepEqual(normalizeOptions(readOptionsFile(env)), DEFAULTS)
  mkdirSync(dirname(file), { recursive: true })
  for (const invalid of ["{", "null", "[]", "true"]) {
    writeFileSync(file, invalid)
    assert.deepEqual(normalizeOptions(readOptionsFile(env)), DEFAULTS)
  }
  writeFileSync(file, JSON.stringify({ enabled: true, days: 20, minCandidates: 4, protectTabs: false, unused: 1 }))
  const registration = { enabled: false, days: 15, protectBusy: false }
  assert.deepEqual(normalizeOptions({ ...registration, ...readOptionsFile(env) }), {
    ...DEFAULTS, enabled: true, days: 20, minCandidates: 4, protectTabs: false, protectBusy: false,
  })
})

test("empty XDG and data directory overrides fall back to absolute base paths", (t) => {
  const HOME = temp(t)
  const data = join(HOME, "data")
  assert.equal(stateDir({ HOME, OPENCODE_DATA_DIR: "" }), join(HOME, ".local/state/opencode"))
  assert.equal(stateDir({ HOME, XDG_STATE_HOME: "", OPENCODE_DATA_DIR: data }), join(data, ".local/state/opencode"))
  assert.equal(userOptionsPath({ HOME, XDG_CONFIG_HOME: "" }), join(HOME, ".config/opencode/plugin-options/clean-old-sessions.json"))
})

test("normalization accepts safe integer limits and actual booleans", () => {
  for (const invalid of [-1, 2.5, NaN, Infinity, "2", null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(normalizeOptions({ days: invalid, minCandidates: invalid }), DEFAULTS)
  }
  assert.deepEqual(normalizeOptions({ days: 0, minCandidates: 0 }), { ...DEFAULTS, minCandidates: 0 })
  assert.deepEqual(normalizeOptions({ protectBusy: "false", dryRun: 1, enabled: null }), DEFAULTS)
  assert.deepEqual(normalizeOptions({ dryRun: true, protectBusy: false, days: 1, minCandidates: 1 }), {
    ...DEFAULTS, dryRun: true, protectBusy: false, days: 1, minCandidates: 1,
  })
  const example = JSON.parse(readFileSync(new URL("../options.example.json", import.meta.url), "utf8"))
  assert.deepEqual(example, DEFAULTS)
})

test("saving options creates parent directories and replaces malformed config with known keys", (t) => {
  const home = temp(t)
  const env = { XDG_CONFIG_HOME: join(home, "config") }
  const target = userOptionsPath(env, home)
  assert.equal(existsSync(dirname(target)), false)
  assert.deepEqual(saveOptionsFile({ days: 45, extra: "ignored" }, env, home), { ...DEFAULTS, days: 45 })
  assert.deepEqual(readOptionsFile(env, home), { ...DEFAULTS, days: 45 })

  writeFileSync(target, "{")
  const expected = { ...DEFAULTS, enabled: false, minCandidates: 0 }
  assert.deepEqual(saveOptionsFile({ enabled: false, minCandidates: 0, days: "45", extra: true }, env, home), expected)
  assert.deepEqual(readOptionsFile(env, home), expected)
  assert.equal(readFileSync(target, "utf8"), `${JSON.stringify(expected, null, 2)}\n`)
  assert.deepEqual(readdirSync(dirname(target)), ["clean-old-sessions.json"])
})

test("save failures return null and clean up temporary files", (t) => {
  const home = temp(t)
  const env = { HOME: home }
  const target = userOptionsPath(env)
  mkdirSync(dirname(dirname(target)), { recursive: true })
  writeFileSync(dirname(target), "blocked")
  assert.equal(saveOptionsFile({ days: 45 }, env), null)
  assert.equal(readFileSync(dirname(target), "utf8"), "blocked")
  assert.deepEqual(readdirSync(dirname(dirname(target))), ["plugin-options"])

  rmSync(dirname(target))
  mkdirSync(target, { recursive: true })
  assert.equal(saveOptionsFile({ days: 45 }, env), null)
  assert.deepEqual(readdirSync(dirname(target)), ["clean-old-sessions.json"])
})

test("run arguments accept a days override and dry in either order", () => {
  for (const [input, days, dryRun] of [
    [undefined, 30, false], [" ", 30, false], ["45", 45, false], ["dry", 30, true],
    ["dry 10", 10, true], ["10\t dry", 10, true],
  ]) {
    assert.deepEqual(parseRunArgs(input, DEFAULTS), { days, dryRun, error: null })
  }
  assert.deepEqual(parseRunArgs("9", { days: 60, dryRun: true }), { days: 9, dryRun: true, error: null })
  for (const input of ["garbage", "dry dry", "4 5", "-1", "0", "1.1", "1e3", "9007199254740992"]) {
    assert.match(parseRunArgs(input, DEFAULTS).error, /^Usage:/)
  }
})

test("pins use the TUI state paths and tolerate malformed or missing files", (t) => {
  const home = temp(t)
  const env = { XDG_STATE_HOME: join(home, "state"), OPENCODE_DATA_DIR: join(home, "data") }
  assert.equal(stateDir(env, home), join(env.XDG_STATE_HOME, "opencode"))
  assert.equal(stateDir({ OPENCODE_DATA_DIR: env.OPENCODE_DATA_DIR }, home), join(env.OPENCODE_DATA_DIR, ".local/state/opencode"))
  assert.equal(stateDir({}, home), join(home, ".local/state/opencode"))
  const file = pinsFile(env, home)
  assert.equal(file, join(stateDir(env, home), "session.json"))
  assert.deepEqual(readPinned(file), [])
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, "{")
  assert.deepEqual(readPinned(file), [])
  assert.deepEqual(parsePinned('{"pinned_slots":{"1":"legacy"}}'), [])
  assert.deepEqual(parsePinned('{"pinned":"a"}'), [])
  const raw = '{"pinned":["b",null,"a",123]}'
  writeFileSync(file, raw)
  assert.deepEqual(readPinned(file), ["b", "a"])
  assert.equal(readFileSync(file, "utf8"), raw)
})

test("manifest creates its directory, replaces the file and leaves no temp file", (t) => {
  const stateHome = join(temp(t), "state", "opencode")
  const data = { now: 10, cutoff: 5, days: 30, deleted: ["a"], failed: [], titles: { a: "Example" } }
  const file = writeManifest({ stateHome, ...data })
  assert.equal(file, manifestPath(stateHome, data.now))
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), data)
  const changed = { ...data, deleted: [], failed: [{ id: "a", error: "Example error" }] }
  assert.equal(writeManifest({ stateHome, ...changed }), file)
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), changed)
  assert.deepEqual(readdirSync(dirname(file)), ["10.json"])
  assert.equal(writeManifest({ stateHome: file, ...data }), null)
  assert.equal(writeManifest({ stateHome, ...data, titles: 1n }), null)
  assert.deepEqual(readdirSync(dirname(file)), ["10.json"])
})
