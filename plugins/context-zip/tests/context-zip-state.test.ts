import { test } from "node:test"
import assert from "node:assert/strict"

import {
  absorbedIds,
  activeBlocks,
  claimBlockNo,
  claimBatchNo,
  foldNestedBlocks,
  newSessionData,
  releaseTarget,
  listActiveTargets,
  listReleasableTargets,
  markMessagesCompressed,
  reapplyTarget,
  findTarget,
  resetAfterCompaction,
  reconcileBlocks,
  type SummaryBlock,
  type SessionData,
} from "../src/store/state.ts"

function makeBlock(state: SessionData, over: Partial<SummaryBlock> = {}): SummaryBlock {
  const block: SummaryBlock = {
    blockNo: claimBlockNo(state),
    batchNo: claimBatchNo(state),
    active: true,
    userReleased: false,
    mode: "range",
    topic: "test",
    startRef: "@1@",
    endRef: "@2@",
    anchorId: "m1",
    originMessageId: "m1",
    containedBlocks: [],
    absorbedBlocks: [],
    absorbedInto: [],
    newMessages: ["m1"],
    newCalls: [],
    allMessages: ["m1"],
    allCalls: [],
    sourceTokens: 100,
    resultTokens: 10,
    madeAt: 1,
    summary: "[Compressed conversation section]\nbody",
    ...over,
  }
  state.blocks[String(block.blockNo)] = block
  return block
}

test("id allocation is monotonic and self-healing", () => {
  const state = newSessionData("s1")
  assert.equal(claimBlockNo(state), 1)
  assert.equal(claimBlockNo(state), 2)
  assert.equal(claimBatchNo(state), 1)
  state.nextBlockNo = 0
  assert.equal(claimBlockNo(state), 1)
})

test("reconcileBlocks deactivates blocks whose origin message vanished", () => {
  const state = newSessionData("s1")
  const block = makeBlock(state, { originMessageId: "msg_a" })
  reconcileBlocks(state, new Set(["msg_a", "msg_b"]))
  assert.equal(block.active, true)
  reconcileBlocks(state, new Set(["msg_b"]))
  assert.equal(block.active, false)
})

test("consumed blocks deactivate under an active consumer and record ancestry", () => {
  const state = newSessionData("s1")
  const outer = makeBlock(state, { anchorId: "m1" })
  const inner = makeBlock(state, { anchorId: "m0" })
  foldNestedBlocks(state, outer, [inner.blockNo], 99)
  assert.equal(inner.active, false)
  assert.equal(inner.endedByBlockNo, outer.blockNo)
  assert.ok(outer.absorbedInto.includes(inner.blockNo))
  assert.ok(inner.containedBlocks.includes(outer.blockNo))
  reconcileBlocks(state, new Set(["m0", "m1"]))
  assert.equal(outer.active, true)
  assert.equal(inner.active, false)
})

test("user decompression covers a message-mode run group and recompression restores it", () => {
  const state = newSessionData("s1")
  const a = makeBlock(state, { mode: "message", batchNo: 7, topic: "one" })
  const b = makeBlock(state, { mode: "message", batchNo: 7, topic: "two", groupTopic: "batch" })
  const solo = makeBlock(state, { mode: "range" })
  const live = new Set(["m0", "m1", "m2", "m3", "m4"])
  reconcileBlocks(state, live)

  const target = findTarget(state, a.blockNo)!
  assert.equal(target.blocks.length, 2)
  assert.ok(!target.blocks.some((x) => x.blockNo === solo.blockNo))

  releaseTarget(state, target, 100)
  reconcileBlocks(state, live)
  assert.equal(a.active, false)
  assert.equal(b.active, false)
  assert.equal(solo.active, true)
  assert.ok(a.userReleased && b.userReleased)

  const recompressible = listReleasableTargets(state, live)
  assert.equal(recompressible.length, 1)
  assert.equal(recompressible[0].blocks.length, 2)

  reapplyTarget(state, recompressible[0], 200)
  reconcileBlocks(state, live)
  assert.equal(a.active, true)
  assert.equal(b.active, true)
})

test("active targets group message-mode runs once with combined tokens", () => {
  const state = newSessionData("s1")
  makeBlock(state, { mode: "message", batchNo: 3, sourceTokens: 50, resultTokens: 5 })
  makeBlock(state, { mode: "message", batchNo: 3, sourceTokens: 70, resultTokens: 5 })
  makeBlock(state, { mode: "range", sourceTokens: 10, resultTokens: 1 })
  reconcileBlocks(state, new Set(["m1", "m2", "m3"]))
  const targets = listActiveTargets(state)
  assert.equal(targets.length, 2)
  const grouped = targets.find((t) => t.grouped)!
  assert.equal(grouped.sourceTokens, 120)
})

test("absorbedIds unions effective ids of active blocks", () => {
  const state = newSessionData("s1")
  makeBlock(state, {
    allMessages: ["m1", "m2"],
    allCalls: ["call-1"],
    newMessages: ["m1"],
  })
  makeBlock(state, {
    anchorId: "m3",
    allMessages: ["m3"],
    allCalls: ["call-2"],
    newMessages: ["m3"],
  })
  reconcileBlocks(state, new Set(["m1", "m2", "m3"]))
  const { messages, tools } = absorbedIds(state)
  assert.deepEqual([...messages].sort(), ["m1", "m2", "m3"])
  assert.deepEqual([...tools].sort(), ["call-1", "call-2"])
})

test("message membership tracks active subsets after consumption", () => {
  const state = newSessionData("s1")
  const outer = makeBlock(state, {})
  const inner = makeBlock(state, { anchorId: "m0" })
  markMessagesCompressed(state, "mX", outer.blockNo, 10)
  markMessagesCompressed(state, "mX", inner.blockNo, 20)
  foldNestedBlocks(state, outer, [inner.blockNo], 1)
  assert.deepEqual(state.membership["mX"].active, [outer.blockNo])
  assert.equal(state.memberTokens["mX"], 20)
})

test("compaction reset clears blocks, marks, refs and anchors but keeps archive and totals", () => {
  const state = newSessionData("s1")
  makeBlock(state, {})
  state.prunedCalls["call-1"] = { tokens: 5, kind: "sweep" }
  state.purgedInputs.push("call-2")
  state.nudges = { lastResponseId: "r1", since: 3, ceilingNudges: 2 }
  state.archive.push({
    id: "zip-0001",
    kind: "swept-output",
    callID: "call-9",
    tool: "read",
    reason: "sweep",
    chars: 3,
    placeholder: "stub",
    madeAt: 1,
  })
  state.refs = { refById: { m1: 1 }, refCounter: 2 }
  state.stats.freedTotal = 42
  resetAfterCompaction(state, 555)
  assert.deepEqual(state.blocks, {})
  assert.deepEqual(state.prunedCalls, {})
  assert.deepEqual(state.purgedInputs, [])
  assert.deepEqual(state.nudges, {})
  assert.equal(state.refs?.refCounter, 1)
  assert.equal(state.archive.length, 1)
  assert.equal(state.stats.freedTotal, 42)
  assert.equal(state.compactionsSeen, 555)
})

test("anchor mapping keeps the newest block per anchor", () => {
  const state = newSessionData("s1")
  makeBlock(state, { anchorId: "m1" })
  const newer = makeBlock(state, { anchorId: "m1" })
  reconcileBlocks(state, new Set(["m1"]))
  assert.equal(state.anchorToBlock["m1"], newer.blockNo)
  assert.equal(activeBlocks(state).length, 2)
})
