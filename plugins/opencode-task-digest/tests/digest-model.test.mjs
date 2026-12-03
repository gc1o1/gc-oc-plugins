import test from "node:test"
import assert from "node:assert/strict"
import {
  composeDigestModel,
  digestEffortChoices,
  digestModelRowFor,
  digestModelRows,
} from "../src/digest-model.mjs"
import { parseModelReference, resolveDirectModel } from "../src/digest-llm.mjs"
import { DIGEST_EFFORT_NAMES } from "../src/options.mjs"

// A provider config exactly as src/digest-llm.mjs builds it: resolvable
// providers carry a supported wire package and a baseURL; the last two are
// listed by the host but cannot be called directly.
function pcFixture() {
  return {
    provider: {
      acme: {
        models: {
          "model-a": { id: "model-a" },
          "model-b": { id: "model-b" },
          // A config alias: the key is the selectable model, `id` is the
          // gateway name the request must carry.
          alias: { id: "gateway-real" },
        },
        npm: "@ai-sdk/openai-compatible",
        package: "@ai-sdk/openai-compatible",
        options: { baseURL: "https://gateway.example", apiKey: "TEST_LLM_API_KEY" },
      },
      beta: {
        models: { "model-c": { id: "model-c" } },
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: "https://beta.example" },
      },
      nobase: {
        models: { "model-x": { id: "model-x" } },
        npm: "@ai-sdk/openai-compatible",
        options: {},
      },
      blocked: {
        models: { "model-y": { id: "model-y" } },
        npm: "@ai-sdk/anthropic",
        options: { baseURL: "https://blocked.example" },
      },
    },
  }
}

const CATALOG = [
  { providerID: "acme", id: "model-b", name: "  Model Bee  ", variants: [{ id: "low" }, { id: "high" }] },
  { providerID: "acme", id: "model-a", name: "" },
  { providerID: "acme", id: "alias", name: "Alias", variants: [{ id: "xhigh" }] },
  { providerID: "acme", id: "unknown", name: "Unknown" },
  { providerID: "nobase", id: "model-x", name: "No Base" },
  { providerID: "blocked", id: "model-y", name: "Unsupported" },
  { providerID: "acme", id: "model-a", name: "model-a" },
  { providerID: "acme", id: "disabled", name: "Disabled", enabled: false },
  { id: "missing-provider", name: "Missing Provider" },
  { providerID: "acme", name: "Missing Model" },
  null,
]

test("rows keep only direct-callable models, trim names, sort and dedupe", () => {
  const rows = digestModelRows(pcFixture(), CATALOG)
  assert.deepEqual(
    rows.map((row) => row.description),
    ["acme/alias", "acme/model-b", "acme/model-a"],
    "unsafe, disabled, duplicated and malformed entries are dropped",
  )
  assert.deepEqual(rows.map((row) => row.value), ["0", "1", "2"], "values index the returned rows")
  assert.equal(rows[0].title, "Alias")
  assert.equal(rows[1].title, "Model Bee", "the catalog name is trimmed")
  assert.equal(rows[2].title, "model-a", "an empty name falls back to the model id")
  assert.deepEqual(rows[1].model.variants.map((variant) => variant.id), ["low", "high"])
})

test("an alias key stays the selectable model id", () => {
  const rows = digestModelRows(pcFixture(), [
    { providerID: "acme", modelID: "alias", id: "gateway-real", name: "Alias" },
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].description, "acme/alias")
  assert.equal(rows[0].model.modelID, "alias", "the key, not the gateway name")
  assert.equal(rows[0].model.id, "gateway-real", "the catalog record is preserved")
})

// The reverse shape: the host can store the selectable key in `id` and the
// gateway/wire name in `modelID` (buildProviderConfig indexes
// pc.provider[pid].models by the catalog entry's `id`).
function aliasPC() {
  return {
    provider: {
      acme: {
        models: { fast: { id: "fast" } },
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: "https://gateway.example", apiKey: "TEST_LLM_API_KEY" },
      },
    },
  }
}

test("an alias-shaped entry uses the provider catalog key as the model", () => {
  const pc = aliasPC()
  const rows = digestModelRows(pc, [
    { providerID: "acme", modelID: "gateway-b", id: "fast", name: "Fast", variants: [{ id: "v1.0" }, { id: "low" }] },
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].model.modelID, "fast", "the provider catalog key, not the gateway name")
  assert.equal(rows[0].description, "acme/fast")
  assert.equal(rows[0].title, "Fast")
  const resolved = resolveDirectModel(pc, [`${rows[0].model.providerID}/${rows[0].model.modelID}`])
  assert.equal(resolved?.model?.providerID, "acme")
  assert.equal(resolved?.model?.modelID, "fast", "the offered ref resolves to itself")
  assert.deepEqual(rows[0].model.variants.map((variant) => variant.id), ["v1.0", "low"])
})

test("a catalog of only alias-shaped entries is not empty", () => {
  const rows = digestModelRows(aliasPC(), [
    { providerID: "acme", modelID: "gateway-a", id: "fast", name: "Fast" },
    { providerID: "acme", modelID: "gateway-b", id: "fast", name: "Fast too" },
  ])
  assert.equal(rows.length, 1, "alias rows are offered, then deduped by key")
  assert.equal(rows[0].description, "acme/fast")
})

test("a model the direct client cannot resolve is never offered", () => {
  const rows = digestModelRows(pcFixture(), CATALOG)
  const descriptions = rows.map((row) => row.description)
  for (const unsafe of ["acme/unknown", "nobase/model-x", "blocked/model-y", "acme/disabled"]) {
    assert.ok(!descriptions.includes(unsafe), `${unsafe} is dropped`)
  }
  assert.equal(digestModelRows(null, CATALOG).length, 0, "no provider config means no callable model")
})

test("the provider catalog is the fallback when the location catalog is absent or empty", () => {
  const expected = ["acme/alias", "acme/model-a", "acme/model-b", "beta/model-c"]
  for (const catalog of [undefined, null, [], {}, "nope"]) {
    const rows = digestModelRows(pcFixture(), catalog)
    assert.deepEqual(rows.map((row) => row.description), expected, `fallback for ${JSON.stringify(catalog)}`)
    assert.ok(rows.every((row) => Array.isArray(row.model.variants) && row.model.variants.length === 0))
    assert.equal(rows[0].title, "alias", "the fallback has no display names")
  }
  assert.ok(
    !digestModelRows(pcFixture(), undefined).some((row) => row.description === "nobase/model-x"),
    "the fallback applies the same resolvability filter",
  )
})

test("rowFor matches parsed and raw references", () => {
  const rows = digestModelRows(pcFixture(), CATALOG)
  assert.equal(digestModelRowFor(rows, "acme/model-b:high")?.description, "acme/model-b")
  assert.equal(digestModelRowFor(rows, "  acme/model-a  ")?.description, "acme/model-a")
  assert.equal(digestModelRowFor(rows, { providerID: "acme", modelID: "model-a" })?.description, "acme/model-a")
  assert.equal(digestModelRowFor(rows, { providerID: "acme", id: "alias" })?.description, "acme/alias")
  assert.equal(digestModelRowFor(rows, "acme/missing"), undefined)
  assert.equal(digestModelRowFor(rows, "acme/model-b:nope:nope"), undefined)
  assert.equal(digestModelRowFor(rows, ""), undefined)
  assert.equal(digestModelRowFor(rows, null), undefined)
  assert.equal(digestModelRowFor(null, "acme/model-b"), undefined)
})

test("effort choices start with default, then named variants or the fixed names", () => {
  const labelled = digestEffortChoices({
    variants: [{ id: "low" }, { id: "  high  " }, { id: "   " }, null, { id: 7 }],
  })
  assert.deepEqual(labelled, [
    { value: "", title: "default (no effort)" },
    { value: "low", title: "low" },
    { value: "high", title: "high" },
  ])

  const fixed = digestEffortChoices({})
  assert.deepEqual(fixed[0], { value: "", title: "default (no effort)" })
  assert.deepEqual(fixed.slice(1).map((choice) => choice.value), [...DIGEST_EFFORT_NAMES])
  assert.ok(!fixed.slice(1).some((choice) => choice.value === ""), "only one default entry")

  const allBlank = digestEffortChoices({ variants: [{ id: "  " }, null] })
  assert.deepEqual(allBlank.map((choice) => choice.value), ["", ...DIGEST_EFFORT_NAMES])

  // A variant outside the reference parser's suffix charset would compose
  // into a string the parser reads as a bare model name; it is not offered.
  const dotted = digestEffortChoices({ variants: [{ id: "v1.0" }, { id: "low" }, { id: "xhigh" }] })
  assert.deepEqual(dotted, [
    { value: "", title: "default (no effort)" },
    { value: "low", title: "low" },
    { value: "xhigh", title: "xhigh" },
  ])
  const onlyDotted = digestEffortChoices({ variants: [{ id: "v1.0" }] })
  assert.deepEqual(onlyDotted.map((choice) => choice.value), ["", ...DIGEST_EFFORT_NAMES])

  assert.deepEqual([...DIGEST_EFFORT_NAMES], ["minimal", "low", "medium", "high", "xhigh", "max"])
  assert.ok(Object.isFrozen(DIGEST_EFFORT_NAMES))
})

test("compose builds and validates a provider/model[:effort] reference", () => {
  assert.equal(composeDigestModel("acme", "model-a", ""), "acme/model-a")
  assert.equal(composeDigestModel(" acme ", " model-a ", null), "acme/model-a")
  assert.equal(composeDigestModel("acme", "model-a", " high "), "acme/model-a:high")

  assert.deepEqual(parseModelReference(composeDigestModel("acme", "model-a", "xhigh")), {
    providerID: "acme",
    modelID: "model-a",
    effort: "xhigh",
  })
  assert.equal(parseModelReference(composeDigestModel("acme", "model-a", "")).effort, null)

  assert.throws(() => composeDigestModel("", "model-a", ""), TypeError)
  assert.throws(() => composeDigestModel("acme", "   ", ""), TypeError)
  assert.throws(() => composeDigestModel("acme", "model-a", "bad effort"), TypeError)
  assert.throws(() => composeDigestModel("acme", "model-a", "high:max"), TypeError)
  assert.throws(() => composeDigestModel("acme", "model-a", "v1.0"), TypeError, "a dot is not a parser suffix")

  const accepted = composeDigestModel("acme", "model-a", "low")
  assert.equal(accepted, "acme/model-a:low")
  assert.deepEqual(parseModelReference(accepted), { providerID: "acme", modelID: "model-a", effort: "low" })
})
