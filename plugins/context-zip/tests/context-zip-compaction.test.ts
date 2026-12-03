// The nuclear option: automatic host compaction after a sustained size breach.

import test from "node:test"
import assert from "node:assert/strict"

import { baseConfig, COMPRESS_TOOL, type Config } from "../src/config.js"
import type { UsageMeasurement } from "../src/core/tokens.js"
import { newSessionData, type SessionData } from "../src/store/state.js"
import { parseState, serializeState } from "../src/store/persistence.js"
import { composeCompaction, compressionsEnabled, pruningEnabled } from "../src/view/compact.js"
import { buildRequestView } from "../src/view/pipeline.js"

function configured(
  mode: Config["compaction"]["mode"] = "nuclear",
  overrides: Partial<Config["compaction"]> = {},
): Config {
  const config = baseConfig()
  config.compaction = { ...config.compaction, mode, threshold: 200000, ...overrides }
  return config
}

function freshState(): SessionData {
  return newSessionData("t-compact")
}

function reading(tokens: number, responseId: string): UsageMeasurement {
  return { responseId, completedAt: Date.now(), tokens }
}

function input(usage?: UsageMeasurement, createAnchors = true) {
  return { createAnchors, usage, modelContextLimit: 1_000_000 }
}

test("sustained=1 fires on the first reading over the threshold", () => {
  const state = freshState()
  const config = configured("nuclear", { sustained: 1 })
  assert.equal(composeCompaction(state, config, input(reading(250000, "r1"))), true)
  // The same response is one clock tick: never a second fire.
  assert.equal(composeCompaction(state, config, input(reading(250000, "r1"))), false)
})

test("one transient spike never compacts (default: two readings in a row)", () => {
  const state = freshState()
  const config = configured() // default sustained = 2
  assert.equal(composeCompaction(state, config, input(reading(250000, "r1"))), false)
  assert.equal(composeCompaction(state, config, input(reading(250000, "r2"))), true)
})

test("a dip below the threshold resets the streak and re-arms", () => {
  const state = freshState()
  const config = configured("nuclear", { sustained: 3 })
  assert.equal(composeCompaction(state, config, input(reading(250000, "r1"))), false)
  assert.equal(composeCompaction(state, config, input(reading(10000, "r2"))), false)
  assert.equal(composeCompaction(state, config, input(reading(250000, "r3"))), false)
  assert.equal(composeCompaction(state, config, input(reading(250000, "r4"))), false)
  assert.equal(composeCompaction(state, config, input(reading(250000, "r5"))), true)
})

test("a compaction that never lands is retried every few responses", () => {
  const state = freshState()
  const config = configured("nuclear", { sustained: 1 })
  assert.equal(composeCompaction(state, config, input(reading(250000, "r1"))), true)
  assert.equal(composeCompaction(state, config, input(reading(250000, "r2"))), false)
  assert.equal(composeCompaction(state, config, input(reading(250000, "r3"))), false)
  assert.equal(composeCompaction(state, config, input(reading(250000, "r4"))), true)
})

test("off mode, manual mode, and auxiliary requests never fire", () => {
  const state = freshState()
  assert.equal(composeCompaction(state, configured("off", { sustained: 1 }), input(reading(250000, "r1"))), false)
  state.manual = "active"
  assert.equal(composeCompaction(state, configured("nuclear", { sustained: 1 }), input(reading(250000, "r2"))), false)
  state.manual = false
  assert.equal(composeCompaction(state, configured("nuclear", { sustained: 1 }), input(reading(250000, "r3"), false)), false)
  // Missing/invalid metering leaves the trigger quiet.
  assert.equal(composeCompaction(state, configured("nuclear", { sustained: 1 }), { createAnchors: true }), false)
})

test("compactions-only mode withholds the fold tool and silences fold nudges", () => {
  assert.equal(compressionsEnabled(configured("only")), false)
  assert.equal(compressionsEnabled(configured("nuclear")), true)
  assert.equal(compressionsEnabled(configured("off")), true)
  assert.equal(pruningEnabled(configured("only", { prune: true })), true)
  assert.equal(pruningEnabled(configured("only", { prune: false })), false)
  assert.equal(pruningEnabled(configured("nuclear", { prune: false })), true)

  const out = buildRequestView({
    sessionId: "t-compact",
    messages: [],
    system: [],
    config: configured("only", { sustained: 1 }),
    state: freshState(),
    modelKey: "test/model",
    isSubAgent: false,
    kind: "context",
    usage: reading(250000, "r1"),
  })
  assert.ok(out.toolsRemoved.includes(COMPRESS_TOOL))
  assert.equal(out.messages.length, 0) // no fold reminders in the view
  assert.equal(out.compactNow, true)
})

test("the trigger state survives persistence", () => {
  const state = freshState()
  state.compaction = { lastResponseId: "r7", armed: false, sinceFired: 2, streak: 1 }
  const restored = parseState("t-compact", serializeState(state))
  assert.ok(restored)
  assert.deepEqual(restored.compaction, { lastResponseId: "r7", armed: false, sinceFired: 2, streak: 1 })
})
