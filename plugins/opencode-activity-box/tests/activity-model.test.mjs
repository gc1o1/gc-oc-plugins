import test from "node:test"
import assert from "node:assert/strict"
import {
  chmodSync,
  existsSync,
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
import {
  activityModelRows,
  activityModelRowFor,
  activityModelVariants,
  composeActivityModel,
  saveActivityModel,
  legacyOptionsPath,
  userOptionsPath,
} from "../src/display-options.mjs"
import { parseModelReference } from "../src/llm.mjs"

// Isolate HOME / XDG_CONFIG_HOME in a per-test temp dir and always pass an
// explicit env/home — no test ever touches the real plugin-options file.
const withTemp = (t) => {
  const root = mkdtempSync(join(tmpdir(), "activity-model-"))
  const home = join(root, "home")
  const env = { XDG_CONFIG_HOME: join(root, "xdg") }
  const path = userOptionsPath(env, home)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, home, env, path }
}

const writeJson = (path, value) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

const tmpLeftovers = (dir) =>
  existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".tmp")) : []

const modeOf = (path) => statSync(path).mode & 0o777

test("activityModelRows filters to enabled usable models and sorts by provider/name/id", () => {
  const models = [
    { providerID: "zebra", modelID: "m2", name: "Zebra Two" },
    { providerID: "acme", modelID: "b", name: "   " }, // blank name -> modelID
    { providerID: "acme", modelID: "a", name: "Alpha" },
    { providerID: "acme", modelID: "off", enabled: false }, // disabled
    { providerID: "", modelID: "no-provider" }, // no provider
    { providerID: "acme" }, // no model id
    null,
    "not an object",
    [],
    { providerID: "acme", id: "c", name: "Charlie" }, // id fallback
  ]
  const rows = activityModelRows(models)
  assert.deepEqual(
    rows.map((r) => r.description),
    ["acme/a", "acme/b", "acme/c", "zebra/m2"],
  )
  // Stable string-index values and the original catalog record are kept.
  assert.deepEqual(rows.map((r) => r.value), ["0", "1", "2", "3"])
  assert.equal(rows[0].model, models[2])
  assert.equal(rows[1].title, "b") // blank name falls back to the model id
  assert.equal(rows[2].title, "Charlie")
  assert.equal(rows[3].title, "Zebra Two")
  // Case-insensitive sort: "Alpha" < "b" < "Charlie".
  assert.deepEqual(activityModelRows(undefined), [])
  assert.deepEqual(activityModelRows("nope"), [])
})

test("activityModelRowFor matches by providerID + modelID", () => {
  const rows = activityModelRows([
    { providerID: "acme", modelID: "model-a" },
    { providerID: "acme", id: "model-b" },
    { providerID: "other", modelID: "model-a" },
  ])
  const ref = parseModelReference("acme/model-b:high")
  assert.equal(activityModelRowFor(rows, ref).description, "acme/model-b")
  // A scheduler-style {providerID, id} ref works too.
  assert.equal(activityModelRowFor(rows, { providerID: "other", id: "model-a" }).description, "other/model-a")
  assert.equal(activityModelRowFor(rows, { providerID: "acme", modelID: "missing" }), undefined)
  assert.equal(activityModelRowFor(rows, parseModelReference("bogus")), undefined)
  assert.equal(activityModelRowFor(rows, null), undefined)
  assert.equal(activityModelRowFor(undefined, ref), undefined)
})

test("composeActivityModel builds provider/model[:effort] and rejects invalid input", () => {
  assert.equal(composeActivityModel("acme", "model-a", ""), "acme/model-a")
  assert.equal(composeActivityModel("acme", "model-a", "high"), "acme/model-a:high")
  assert.equal(composeActivityModel(" acme ", " model-a ", " max "), "acme/model-a:max")
  assert.equal(composeActivityModel("acme", "model-a", "1.5"), "acme/model-a:1.5")
  // Non-empty provider/model are required.
  assert.throws(() => composeActivityModel("", "m", ""), TypeError)
  assert.throws(() => composeActivityModel("p", "", "high"), TypeError)
  assert.throws(() => composeActivityModel(null, null), TypeError)
  // Effort is restricted to [A-Za-z0-9._-].
  assert.throws(() => composeActivityModel("p", "m", "bad effort"), TypeError)
  assert.throws(() => composeActivityModel("p", "m", "a:b"), TypeError)
  assert.throws(() => composeActivityModel("p", "m", "a/b"), TypeError)
})

test("activityModelVariants returns non-empty named variant options", () => {
  assert.deepEqual(
    activityModelVariants({ variants: [{ id: "low" }, { id: " high " }, { id: "" }, { id: "  " }, {}, null, "max"] }),
    [
      { value: "low", title: "low" },
      { value: "high", title: "high" },
    ],
  )
  assert.deepEqual(activityModelVariants({}), [])
  assert.deepEqual(activityModelVariants(undefined), [])
  assert.deepEqual(activityModelVariants({ variants: "nope" }), [])
})

test("parseModelReference round-trips composeActivityModel", () => {
  // The direct client's parser accepts [A-Za-z0-9_-] efforts; real model
  // variant ids fall in this set, so these round-trip exactly.
  for (const effort of ["", "high", "low", "max", "think-2"]) {
    const ref = parseModelReference(composeActivityModel("acme", "model-a", effort))
    assert.equal(ref.providerID, "acme")
    assert.equal(ref.modelID, "model-a")
    assert.equal(ref.effort ?? "", effort)
  }
  // Default effort round-trips as a bare provider/model (effort null).
  assert.deepEqual(parseModelReference(composeActivityModel("acme", "model-a", "")), {
    providerID: "acme",
    modelID: "model-a",
    effort: null,
  })
})

test("saveActivityModel preserves unrelated keys, preserves mode, leaves no temps", (t) => {
  const { home, env, path } = withTemp(t)
  writeJson(path, { model: "old/old", glyphRamp: "navy-cyan", custom: { keep: 42 }, list: [1, 2, 3] })
  chmodSync(path, 0o640)
  assert.equal(saveActivityModel("acme/model-b:high", env, home), true)
  const saved = JSON.parse(readFileSync(path, "utf8"))
  assert.equal(saved.model, "acme/model-b:high")
  assert.equal(saved.glyphRamp, "navy-cyan")
  assert.deepEqual(saved.custom, { keep: 42 })
  assert.deepEqual(saved.list, [1, 2, 3])
  assert.equal(modeOf(path), 0o640)
  assert.deepEqual(tmpLeftovers(dirname(path)), [])
  // The persisted string parses back into the requested model + effort.
  assert.deepEqual(parseModelReference(saved.model), {
    providerID: "acme",
    modelID: "model-b",
    effort: "high",
  })
})

test("saveActivityModel writes through a symlink, keeps the link, preserves target mode", (t) => {
  const { root, home, env, path } = withTemp(t)
  const target = join(root, "dotfiles", "opencode-activity-box.json")
  writeJson(target, { model: "old/old", custom: true })
  chmodSync(target, 0o660)
  mkdirSync(dirname(path), { recursive: true })
  symlinkSync(target, path)
  assert.equal(saveActivityModel("acme/model-a:low", env, home), true)
  assert.equal(lstatSync(path).isSymbolicLink(), true)
  assert.equal(readlinkSync(path), target)
  const saved = JSON.parse(readFileSync(target, "utf8"))
  assert.equal(saved.model, "acme/model-a:low")
  assert.equal(saved.custom, true)
  assert.equal(modeOf(target), 0o660)
  assert.deepEqual(tmpLeftovers(dirname(target)), [])
})

test("saveActivityModel creates a dangling symlink's target at mode 0600", (t) => {
  const { root, home, env, path } = withTemp(t)
  const target = join(root, "elsewhere", "opencode-activity-box.json")
  mkdirSync(dirname(path), { recursive: true })
  symlinkSync(target, path) // target does not exist yet
  assert.equal(saveActivityModel("acme/model-a", env, home), true)
  assert.equal(lstatSync(path).isSymbolicLink(), true)
  assert.equal(readlinkSync(path), target)
  const saved = JSON.parse(readFileSync(target, "utf8"))
  assert.equal(saved.model, "acme/model-a")
  assert.equal(modeOf(target), 0o600)
  assert.deepEqual(tmpLeftovers(dirname(target)), [])
})

test("saveActivityModel creates parent dirs on first save and carries fallback keys", (t) => {
  const { home, env, path } = withTemp(t)
  // No primary yet: the active config (including its custom key) comes from
  // the ~/.config fallback, and the new primary must carry those keys over.
  writeJson(legacyOptionsPath(home), { model: "provider/fallback", custom: "keep" })
  assert.equal(existsSync(path), false)
  assert.equal(saveActivityModel("acme/model-a:high", env, home), true)
  const saved = JSON.parse(readFileSync(path, "utf8"))
  assert.equal(saved.model, "acme/model-a:high")
  assert.equal(saved.custom, "keep")
  assert.equal(modeOf(path), 0o600)
  assert.deepEqual(tmpLeftovers(dirname(path)), [])
})

test("saveActivityModel rejects an empty model and writes nothing", (t) => {
  const { home, env, path } = withTemp(t)
  assert.equal(saveActivityModel("", env, home), false)
  assert.equal(saveActivityModel("   ", env, home), false)
  assert.equal(saveActivityModel(null, env, home), false)
  assert.equal(existsSync(path), false)
})
