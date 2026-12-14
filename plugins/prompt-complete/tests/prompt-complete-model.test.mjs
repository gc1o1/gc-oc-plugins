import test from "node:test"
import assert from "node:assert/strict"
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { MODEL_ROW_KEY, SETTING_FIELDS, SHOW_CHIP_ROW_KEY, TRIGGER_KEY_ROW_KEY, applyCompletionModelChoice, completionEffortChoices, completionModelRowFor, completionModelRows, isModelRow, isShowChipRow, isTriggerKeyRow, modelRef, settingsRows } from "../shared.js"
import { userOptionsPath, writeOptionsFile } from "../config.js"

// Every test runs against its own XDG tree; no default HOME or config path is
// ever read or written.
function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "prompt-complete-model-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, env: { XDG_CONFIG_HOME: join(root, "config") }, home: join(root, "home") }
}

function tempFiles(dir) {
  return readdirSync(dir).filter(
    (name) => name.startsWith(".prompt-complete-") && name.endsWith(".tmp"),
  )
}

const CATALOG = [
  { providerID: "acme", id: "m-alpha", name: "Alpha", enabled: true },
  { providerID: "acme", id: "m-bravo", modelID: "model-bravo", name: "bravo", enabled: true },
  { providerID: "acme", id: "m-delta", enabled: true },
  { providerID: "Zeta", id: "z-one", name: "Zulu", enabled: true },
  { providerID: "acme", id: "hidden", name: "Hidden", enabled: false },
  { providerID: "", id: "no-provider", name: "No provider" },
  { providerID: "acme", id: "", name: "No id" },
  null,
  "junk",
  [],
]

test("completionModelRows keeps enabled usable models, sorted, with stable values", () => {
  const rows = completionModelRows(CATALOG)
  assert.deepEqual(rows.map((row) => row.title), ["Alpha", "bravo", "m-delta", "Zulu"])
  assert.deepEqual(rows.map((row) => row.value), ["0", "1", "2", "3"])
  assert.deepEqual(rows.map((row) => row.description), [
    "acme/m-alpha",
    "acme/model-bravo",
    "acme/m-delta",
    "Zeta/z-one",
  ])
  // The catalog record rides along untouched; modelID wins over id.
  assert.equal(rows[1].model.modelID, "model-bravo")
  assert.equal(rows[1].model.id, "m-bravo")
  // A missing name falls back to the model id.
  assert.equal(rows[2].title, "m-delta")
  assert.deepEqual(completionModelRows(), [])
  assert.deepEqual(completionModelRows("nope"), [])
})

test("completionModelRowFor matches the provider and the modelID-or-id", () => {
  const rows = completionModelRows(CATALOG)
  assert.equal(completionModelRowFor(rows, modelRef("acme/model-bravo"))?.title, "bravo")
  assert.equal(completionModelRowFor(rows, { providerID: "acme", id: "m-delta" })?.title, "m-delta")
  assert.equal(completionModelRowFor(rows, { providerID: "Zeta", id: "z-one" })?.title, "Zulu")
  assert.equal(completionModelRowFor(rows, { providerID: "other", id: "model-bravo" }), undefined)
  assert.equal(completionModelRowFor(rows, null), undefined)
  assert.equal(completionModelRowFor(undefined, { providerID: "acme", id: "m-alpha" }), undefined)
})

test("applyCompletionModelChoice preserves every other key and deletes the variant for the default", () => {
  const raw = {
    model: "old/default",
    timeoutMs: 2500,
    maxChars: 1500,
    maxSuffix: 120,
    contextChars: 3000,
    enabled: false,
    showStatusChip: true,
    triggerKey: "alt+x",
    custom: { keep: true },
  }
  // No variant arg (or an empty one) is the default: no variant key is written.
  const next = applyCompletionModelChoice(raw, " acme ", " model-bravo ")
  assert.deepEqual(next, { ...raw, model: "acme/model-bravo" })
  assert.equal(raw.model, "old/default")
  assert.deepEqual(next.custom, { keep: true })
  assert.equal("variant" in next, false, "no variant key for the default")
  // A stale variant from a previous choice is removed when the default is picked.
  assert.equal("variant" in applyCompletionModelChoice({ variant: "high" }, "acme", "m"), false)
  assert.equal("variant" in applyCompletionModelChoice({ variant: "high" }, "acme", "m", ""), false)
  assert.equal("variant" in applyCompletionModelChoice({ variant: "high" }, "acme", "m", "   "), false)
  assert.deepEqual(applyCompletionModelChoice(null, "acme", "m"), { model: "acme/m" })
  assert.throws(() => applyCompletionModelChoice({}, "", "m"), TypeError)
  assert.throws(() => applyCompletionModelChoice({}, "acme", "   "), TypeError)
})

test("applyCompletionModelChoice writes a non-empty top-level variant and does not mutate the input", () => {
  const raw = { model: "old/default", timeoutMs: 2500, custom: { keep: true }, variant: "low" }
  const next = applyCompletionModelChoice(raw, "acme", "model-bravo", " high ")
  assert.deepEqual(next, {
    model: "acme/model-bravo", timeoutMs: 2500, custom: { keep: true }, variant: "high",
  })
  // The raw object is never mutated; other keys survive untouched.
  assert.equal(raw.model, "old/default")
  assert.equal(raw.variant, "low")
  assert.deepEqual(raw.custom, { keep: true })
  assert.equal(applyCompletionModelChoice({}, "acme", "m", "medium").variant, "medium")
  assert.deepEqual(applyCompletionModelChoice(null, "zeta", "z", "max"), { model: "zeta/z", variant: "max" })
})

test("settingsRows puts a visible Model / effort row above the numeric fields", () => {
  const rows = settingsRows()
  assert.equal(rows[0].key, MODEL_ROW_KEY)
  assert.equal(rows[0].key, "__model__")
  assert.equal(rows[0].label, "Model / effort")
  assert.equal(isModelRow(rows[0]), true)
  // The numeric fields follow, unchanged and in their original order.
  assert.deepEqual(rows.slice(1, 5), SETTING_FIELDS)
  assert.equal(SETTING_FIELDS.length, 4, "the model row is not a numeric setting")
  assert.equal(rows.slice(1).every((r) => !isModelRow(r)), true)
  assert.equal(isModelRow(undefined), false)
  assert.equal(isModelRow({ key: "timeoutMs" }), false)
  // Then the footer-chip toggle and trigger-key pseudo-rows.
  assert.equal(rows[5].key, SHOW_CHIP_ROW_KEY)
  assert.equal(rows[5].label, "Footer AC chip")
  assert.equal(isShowChipRow(rows[5]), true)
  assert.equal(rows[6].key, TRIGGER_KEY_ROW_KEY)
  assert.equal(rows[6].label, "Trigger key")
  assert.equal(isTriggerKeyRow(rows[6]), true)
  assert.equal(rows.length, 7)
  // Each predicate is true only for its own row.
  for (const fn of [isShowChipRow, isTriggerKeyRow]) {
    assert.equal(fn(rows[0]), false)
    assert.equal(fn(rows[1]), false)
  }
  assert.equal(isShowChipRow(rows[6]), false)
  assert.equal(isTriggerKeyRow(rows[5]), false)
  assert.equal(isShowChipRow(undefined), false)
  assert.equal(isTriggerKeyRow(undefined), false)
})

test("completionEffortChoices lists default first then named variants", () => {
  assert.deepEqual(completionEffortChoices({ variants: [{ id: "low" }, { id: " high " }, { id: "" }, null] }), [
    { value: "", title: "default (no effort)" },
    { value: "low", title: "low" },
    { value: "high", title: "high" },
  ])
  assert.deepEqual(completionEffortChoices({}), [{ value: "", title: "default (no effort)" }])
  assert.deepEqual(completionEffortChoices(undefined), [{ value: "", title: "default (no effort)" }])
})

test("completionModelRows carries variants through to the effort step", () => {
  const rows = completionModelRows([
    { providerID: "acme", id: "m", variants: [{ id: "low" }, { id: "high" }] },
  ])
  assert.equal(rows.length, 1)
  assert.deepEqual(completionEffortChoices(rows[0].model), [
    { value: "", title: "default (no effort)" },
    { value: "low", title: "low" },
    { value: "high", title: "high" },
  ])
})

test("modelRef accepts strings/objects and leaves the top-level variant to the caller", () => {
  assert.deepEqual(modelRef("provider/family/model"), { providerID: "provider", id: "family/model" })
  assert.deepEqual(modelRef({ providerID: "x", id: "y" }), { providerID: "x", id: "y" })
  // A variant carried on a model ref object is not folded into the ref; the
  // stored options keep it as a separate top-level `variant` key.
  assert.deepEqual(modelRef({ providerID: "x", id: "y", variant: "ignored" }), { providerID: "x", id: "y" })
  for (const value of [null, "", "/model", "provider/", "bad"]) assert.equal(modelRef(value), null)
})

test("writeOptionsFile replaces a symlink's target, never the link", (t) => {
  const { root, env, home } = tempRoot(t)
  const path = userOptionsPath(env, home)
  const target = join(root, "worktree", "options.json")
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, '{"model":"acme/old"}\n')
  chmodSync(target, 0o640)
  mkdirSync(dirname(path), { recursive: true })
  symlinkSync(target, path)

  const written = writeOptionsFile({ model: "acme/new", timeoutMs: 2000 }, env, home)

  assert.equal(written, path)
  assert.equal(lstatSync(path).isSymbolicLink(), true)
  assert.equal(readlinkSync(path), target)
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { model: "acme/new", timeoutMs: 2000 })
  assert.equal(readFileSync(target, "utf8").endsWith("\n"), true)
  assert.equal(statSync(target).mode & 0o777, 0o640, "existing mode is preserved")
  assert.deepEqual(tempFiles(dirname(target)), [])
  assert.deepEqual(tempFiles(dirname(path)), [])
})

test("writeOptionsFile creates through a dangling symlink and keeps the link", (t) => {
  const { root, env, home } = tempRoot(t)
  const path = userOptionsPath(env, home)
  const target = join(root, "tree", "nested", "options.json")
  mkdirSync(dirname(path), { recursive: true })
  symlinkSync(target, path)

  const options = { model: "acme/picked", maxChars: 900 }
  writeOptionsFile(options, env, home)

  assert.equal(lstatSync(path).isSymbolicLink(), true)
  assert.equal(readlinkSync(path), target)
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), options)
  assert.equal(statSync(target).mode & 0o777, 0o600, "a new file is private")
  assert.deepEqual(tempFiles(dirname(target)), [])
})
