import { test } from "node:test"
import assert from "node:assert/strict"
import { baseConfig } from "../src/config.ts"
import { formatBlockRef } from "../src/core/ids.ts"
import type { Supersession } from "../src/core/staleness.ts"
import { parseState, serializeState } from "../src/store/persistence.ts"
import { newSessionData, type SessionData, type SummaryBlock } from "../src/store/state.ts"
import { compressedBlockGuidance, composeNudges, noteCompression, supersessionGuidance, usableContextLimit, type NudgeInput } from "../src/view/nudges.ts"

function fixture() {
  let state = newSessionData("s")
  const config = baseConfig()
  config.compress.nudgeCeiling = 100000
  const input = (id: number, tokens: number, over: Partial<NudgeInput> = {}): NudgeInput => ({
    anchorId: `a${id}`, anchorIndex: 20,
    priorities: new Map(), staleReads: [], refOfIndex: (i) => `@${i + 1}@`,
    modelKey: "prov/model", modelContextLimit: 200000, modelOutputLimit: 32000,
    createAnchors: true, usage: { responseId: `r${id}`, completedAt: id, tokens }, ...over,
  })
  return {
    get state() { return state }, config, input,
    tick: (id: number, tokens: number, over: Partial<NudgeInput> = {}) => composeNudges(state, config, input(id, tokens, over)),
    reload: () => { state = parseState("s", serializeState(state))! },
  }
}

test("three ordinary bands use one completed-response cadence", () => {
  const f = fixture()
  assert.deepEqual(f.tick(1, 49999), [])
  assert.equal(f.tick(2, 50000)[0]?.kind, "advisory")
  for (let i = 3; i < 7; i++) assert.deepEqual(f.tick(i, 60000), [])
  assert.equal(f.tick(7, 100000)[0]?.kind, "advisory")
  assert.equal(f.tick(8, 100001)[0]?.kind, "context-limit", "ceiling bypasses advisory cadence")
  assert.equal(f.tick(9, 120000)[0]?.kind, "context-limit")
  for (let i = 10; i < 14; i++) assert.deepEqual(f.tick(i, 120000), [])
  assert.equal(f.tick(14, 120000)[0]?.kind, "context-limit")
})

test("zero folds still exhaust the urgent burst and get periodic firm reminders", () => {
  const f = fixture()
  const fired: number[] = []
  for (let i = 1; i <= 22; i++) {
    const plans = f.tick(i, 120000)
    if (plans.length) {
      fired.push(i)
      assert.equal(plans[0].kind, "context-limit")
      assert.doesNotMatch(plans[0].text, /stands unmet and cannot|none is reachable|every request until/)
      assert.match(plans[0].text, /Backoff is not evidence/)
    }
  }
  assert.deepEqual(fired, [1, 2, 7, 12, 17, 22])
  assert.equal(f.state.nudges.ceilingNudges, 2)
})

test("retries reuse one decision without advancing the cadence or burst", () => {
  const f = fixture()
  const first = f.tick(1, 120000)
  const before = structuredClone(f.state.nudges)
  for (let i = 0; i < 20; i++) assert.deepEqual(f.tick(1, 120000), first)
  assert.deepEqual(f.state.nudges, before)
  assert.equal(f.tick(2, 120000).length, 1)
  assert.deepEqual(f.tick(3, 120000), [])
  const paused = structuredClone(f.state.nudges)
  for (let i = 0; i < 20; i++) assert.deepEqual(f.tick(3, 120000), [])
  assert.deepEqual(f.state.nudges, paused)
  assert.deepEqual(f.tick(2, 120000), [], "out-of-order observations are ignored")
})

test("auxiliary evaluations neither emit nor mutate the controller", () => {
  const f = fixture()
  assert.deepEqual(f.tick(1, 190000, { createAnchors: false }), [])
  assert.deepEqual(f.state.nudges, {})
  f.tick(1, 120000)
  const before = structuredClone(f.state.nudges)
  assert.deepEqual(f.tick(2, 190000, { createAnchors: false }), [])
  assert.deepEqual(f.state.nudges, before)
  assert.equal(f.tick(2, 120000)[0]?.kind, "context-limit", "auxiliary run did not spend follow-up")
})

test("compression-producing usage is pre-fold, not a result or another opportunity", () => {
  const f = fixture()
  f.tick(1, 120000)
  noteCompression(f.state, "r2")
  const remaining = f.state.nudges.ceilingNudges
  assert.deepEqual(f.tick(1, 120000), [], "cached pre-fold nag was invalidated")
  for (let i = 0; i < 10; i++) assert.deepEqual(f.tick(2, 120000), [])
  assert.equal(f.state.nudges.ceilingNudges, remaining)
  assert.equal(f.state.nudges.compressionResponseId, "r2")
  assert.equal(f.tick(3, 120000)[0]?.kind, "context-limit", "fresh evidence gets the one follow-up")
  assert.equal(f.state.nudges.compressionResponseId, undefined)
  noteCompression(f.state, "r4")
  assert.deepEqual(f.tick(4, 120000), [])
  assert.deepEqual(f.tick(5, 120000), [], "a second fold did not replenish the burst")
  assert.equal(f.state.nudges.ceilingNudges, 2)
})

test("repeated tiny folds cannot rearm the burst or invent an unreachable state", () => {
  const f = fixture()
  f.tick(1, 120000)
  f.tick(2, 120000)
  for (let i = 3; i < 15; i++) {
    noteCompression(f.state, `r${i}`)
    assert.deepEqual(f.tick(i, 120000), [])
    assert.equal(f.state.nudges.ceilingNudges, 2)
  }
  assert.equal(f.state.nudges.compressionResponseId, "r14")
  f.tick(15, 120000)
  assert.equal(f.state.nudges.ceilingNudges, 2)
  assert.equal("overflow" in f.state.nudges, false)
})

test("only a fresh at-or-below-ceiling measurement rearms the urgent burst", () => {
  const f = fixture()
  f.tick(1, 120000)
  f.tick(2, 120000)
  noteCompression(f.state, "r3")
  f.tick(3, 90000) // still pre-fold evidence
  assert.equal(f.state.nudges.ceilingNudges, 2)
  assert.deepEqual(f.tick(4, 100000), [])
  assert.equal(f.state.nudges.ceilingNudges, 0)
  assert.equal(f.tick(5, 120000)[0]?.kind, "context-limit")
  assert.equal(f.tick(6, 120000)[0]?.kind, "context-limit")
  assert.deepEqual(f.tick(7, 120000), [])
})

test("a below-ceiling fold buys one cadence, not a 15% regrowth window", () => {
  const f = fixture()
  f.tick(1, 80000)
  noteCompression(f.state, "r2")
  assert.deepEqual(f.tick(2, 80000), [])
  for (let i = 3; i < 7; i++) assert.deepEqual(f.tick(i, 60000), [])
  assert.equal(f.tick(7, 60000)[0]?.kind, "advisory", "no growth is required to resume cadence")
  assert.deepEqual(f.tick(8, 45000), [])
  assert.deepEqual(f.tick(9, 49000), [])
  assert.equal(f.tick(10, 50000)[0]?.kind, "advisory")
})

test("literal percentages and summary mass never extend the ceiling", () => {
  const f = fixture()
  f.config.compress.nudgeFloor = "5%"
  f.config.compress.nudgeCeiling = "10%"
  f.state.blocks["1"] = { active: true, resultTokens: 50000, blockNo: 1, allMessages: [], allCalls: [] } as unknown as SummaryBlock
  assert.equal(f.tick(1, 24000)[0]?.kind, "context-limit", "ceiling is 20k, not 70k")
})

test("capacity warnings always win over cadence, pending folds, and the configured ceiling", () => {
  const f = fixture()
  f.tick(1, 120000)
  f.tick(2, 120000)
  assert.deepEqual(f.tick(3, 120000), [])
  f.config.compress.nudgeCeiling = 500000
  noteCompression(f.state, "r4")
  for (let i = 4; i < 12; i++) {
    const plans = f.tick(i, 168000)
    assert.equal(plans.length, 1)
    assert.equal(plans[0].kind, "emergency")
    assert.match(plans[0].text, /ask the user to compact or start a new session/)
    assert.doesNotMatch(plans[0].text, /Usable model capacity|168000/)
  }
})

test("capacity calculation handles input caps, absent output facts and invalid limits", () => {
  assert.equal(usableContextLimit(200000, 32000), 168000)
  assert.equal(usableContextLimit(200000, 32000, 100000), 100000)
  assert.equal(usableContextLimit(200000), 191808)
  assert.equal(usableContextLimit(10000), 9000)
  assert.equal(usableContextLimit(undefined, 32000, 16000), 16000)
  assert.equal(usableContextLimit(undefined), undefined)
  assert.equal(usableContextLimit(NaN, Infinity), undefined)
  assert.equal(usableContextLimit(20000, 32000), 0, "inconsistent budget warns rather than overcommits")
})

test("manual mode, missing metering, invalid metering, and missing anchors stay quiet", () => {
  const f = fixture()
  for (const over of [
    { usage: undefined }, { anchorId: undefined },
    { usage: { responseId: "x", completedAt: 1, tokens: NaN } },
  ]) assert.deepEqual(f.tick(1, 190000, over), [])
  assert.deepEqual(f.state.nudges, {})
  f.state.manual = "active"
  assert.deepEqual(f.tick(1, 190000), [])
  assert.deepEqual(f.state.nudges, {})
})

test("controller timing and pending evidence survive a reload", () => {
  const f = fixture()
  f.tick(1, 120000)
  f.reload()
  assert.equal(f.tick(1, 120000)[0]?.kind, "context-limit")
  assert.equal(f.state.nudges.ceilingNudges, 1)
  f.tick(2, 120000)
  f.tick(3, 120000)
  f.reload()
  for (let i = 4; i < 7; i++) assert.deepEqual(f.tick(i, 120000), [])
  assert.equal(f.tick(7, 120000)[0]?.kind, "context-limit")
  noteCompression(f.state, "r8")
  f.reload()
  assert.deepEqual(f.tick(8, 120000), [])
  assert.equal(f.state.nudges.compressionResponseId, "r8")
  assert.equal(f.state.nudges.ceilingNudges, 2)
})

test("all reminders list candidates without numeric budget, target, or capacity", () => {
  for (const [tokens, kind] of [[60000, "advisory"], [120000, "context-limit"], [190000, "emergency"]] as const) {
    const f = fixture()
    const messages = [
      { id: "old-a", role: "user" as const, content: [{ type: "text" as const, text: "old question ".repeat(40) }] },
      { id: "old-b", role: "assistant" as const, content: [{ type: "text" as const, text: "old answer ".repeat(120) }] },
      { id: "newest", role: "user" as const, content: [{ type: "text" as const, text: "newest request" }] },
    ]
    const [plan] = f.tick(1, tokens, {
      priorities: new Map([[0, "high"]]),
      messages,
      anchorIndex: 2,
      anchorId: "newest",
    })
    assert.equal(plan.kind, kind)
    assert.match(plan.text, /Compression candidates \(guidance, not permission\):/)
    assert.match(plan.text, /@1@\.\.@2@ — 2 messages, ~\d+ estimated tokens \(\d+ tool, \d+ text\)/)
    assert.match(plan.text, /Oldest first\. Sizes are estimates\./)
    assert.match(plan.text, /High-priority message IDs before this point: @1@/)
    assert.doesNotMatch(plan.text, /Fold target|Configured context ceiling|Usable model capacity|Last completed request/)
    assert.doesNotMatch(plan.text, new RegExp(String(tokens)))
    assert.doesNotMatch(plan.text, /\n\n/)
  }
})

test("candidates use the projected view, excluding a dropped duplicate notice", () => {
  const f = fixture()
  const messages = [
    { id: "old-a", role: "user" as const, content: [{ type: "text" as const, text: "old question" }] },
    { id: "dup", role: "user" as const, content: [{ type: "text" as const, text: "DUPLICATE NOTICE ".repeat(200) }] },
    { id: "old-b", role: "user" as const, content: [{ type: "text" as const, text: "another old question" }] },
    { id: "newest", role: "user" as const, content: [{ type: "text" as const, text: "newest request" }] },
  ]
  const viewMessages = [messages[0]!, messages[2]!, messages[3]!]
  const [plan] = f.tick(1, 60000, { messages, viewMessages, anchorIndex: 3, anchorId: "newest" })
  assert.match(plan.text, /@1@\.\.@1@/)
  assert.match(plan.text, /@3@\.\.@3@/)
  assert.doesNotMatch(plan.text, /@1@\.\.@3@/)
})

test("an empty candidate list is stated plainly and never invents a fallback", () => {
  const f = fixture()
  const [plan] = f.tick(1, 60000)
  assert.match(plan.text, /Compression candidates \(guidance, not permission\):\n- None\. No older run/)
  assert.match(plan.text, /Do not invent a span/)
  assert.doesNotMatch(plan.text, /@\d+@\.\.@\d+@/)
})


test("guidance blocks list blocks and cap superseded-read lists", () => {
  const state: SessionData = newSessionData("s")
  assert.ok(compressedBlockGuidance(state).includes("(none)"))
  state.blocks["1"] = { active: true, blockNo: 1 } as SummaryBlock
  assert.ok(compressedBlockGuidance(state).includes(formatBlockRef(1)))
  const stale: Supersession[] = Array.from({ length: 30 }, (_, i) => ({ callID: `c${i}`, tool: "read", path: `f${i}.ts`, rawIndex: i, reason: "edited", supersededAt: 50 }))
  assert.match(supersessionGuidance(stale, (i) => `@${i + 1}@`, 50), /\+6 more/)
  assert.match(supersessionGuidance(stale, (i) => `@${i + 1}@`, 50), /@1@ \(f0.ts\)/)
  assert.doesNotMatch(supersessionGuidance(stale, (i) => `@${i + 1}@`, 5), /more/)
})
