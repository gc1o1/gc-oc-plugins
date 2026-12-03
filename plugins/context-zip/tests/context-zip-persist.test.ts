import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { loadState, parseState, saveState, serializeState, stateFile } from "../src/store/persistence.ts"
import { newSessionData, type SessionData } from "../src/store/state.ts"

const TEST_TMP = path.join(os.tmpdir(), "opencode")
fs.mkdirSync(TEST_TMP, { recursive: true })

function withStore(t: unknown, fn: () => void): void {
  const root = fs.mkdtempSync(path.join(TEST_TMP, "cz-persist-"))
  const prev = process.env.CONTEXT_ZIP_STORAGE_DIR
  process.env.CONTEXT_ZIP_STORAGE_DIR = root
  try {
    fn()
  } finally {
    if (prev === undefined) delete process.env.CONTEXT_ZIP_STORAGE_DIR
    else process.env.CONTEXT_ZIP_STORAGE_DIR = prev
    fs.rmSync(root, { recursive: true, force: true })
  }
  void t
}

function richState(): SessionData {
  const state = newSessionData("session-9", true)
  state.blocks["1"] = {
    blockNo: 1,
    batchNo: 1,
    active: true,
    userReleased: false,
    mode: "range",
    topic: "topic",
    groupTopic: "batch",
    startRef: "@1@",
    endRef: "@5@",
    anchorId: "msg-1",
    originMessageId: "msg-c",
    originCallId: "call-c",
    containedBlocks: [1],
    absorbedBlocks: [],
    absorbedInto: [],
    newMessages: ["msg-1"],
    newCalls: ["call-1"],
    allMessages: ["msg-1"],
    allCalls: ["call-1"],
    sourceTokens: 120,
    resultTokens: 30,
    elapsedMs: 900,
    madeAt: 5,
    summary: "stored",
  }
  state.liveBlocks = [1]
  state.anchorToBlock = { "msg-1": 1 }
  state.membership["msg-1"] = { all: [1], active: [1] }
  state.memberTokens["msg-1"] = 120
  state.prunedCalls["call-1"] = { tokens: 11, kind: "dedup" }
  state.purgedInputs = ["call-2"]
  state.archive.push({
    id: "zip-0001",
    kind: "omitted-read",
    callID: "call-3",
    tool: "read",
    path: "a.ts",
    reason: "edited",
    chars: 4,
    placeholder: "stub",
    madeAt: 3,
  })
  state.callArchive["call-3"] = "zip-0001"
  state.nextArchiveId = 2
  state.nudges = { lastResponseId: "r3", lastCompletedAt: 3, since: 1, ceilingNudges: 2, reminder: "context-limit", compressionResponseId: "r4" }
  state.stats.freedTotal = 77
  state.compactionsSeen = 2
  state.supersessionOverride = false
  state.archiveOverride = true
  state.refs = { refById: { "msg-1": 1 }, refCounter: 99 }
  state.callCache = [{ callID: "call-x", tool: "read", input: {}, status: "completed", turn: 1, tokens: 0 }]
  return state
}

test("state survives a save/load round-trip", () => {
  withStore(null, () => {
    const state = richState()
    saveState(state)
    const loaded = loadState("session-9")!
    assert.ok(loaded)
    assert.equal(loaded.manual, "active")
    assert.equal(loaded.supersessionOverride, false)
    assert.equal(loaded.archiveOverride, true)
    assert.deepEqual(loaded.blocks["1"], state.blocks["1"])
    assert.deepEqual(loaded.anchorToBlock, { "msg-1": 1 })
    assert.deepEqual(loaded.membership["msg-1"], { all: [1], active: [1] })
    assert.deepEqual(loaded.prunedCalls["call-1"], { tokens: 11, kind: "dedup" })
    assert.deepEqual(loaded.purgedInputs, ["call-2"])
    assert.equal(loaded.archive.length, 1)
    assert.equal(loaded.callArchive["call-3"], "zip-0001")
    assert.deepEqual(loaded.nudges, state.nudges)
    assert.equal(loaded.stats.freedTotal, 77)
    assert.equal(loaded.compactionsSeen, 2)
  })
})

test("runtime-only fields are never serialized", () => {
  withStore(null, () => {
    const text = serializeState(richState())
    assert.ok(!text.includes("refCounter"))
    assert.ok(!text.includes("callCache"))
    const parsed = JSON.parse(text) as Record<string, unknown>
    assert.equal("refs" in parsed, false)
    assert.equal("callCache" in parsed, false)
  })
})

test("malformed state files are ignored wholesale", () => {
  assert.equal(parseState("s", "not json"), undefined)
  assert.equal(parseState("s", "[]"), undefined)
  assert.equal(parseState("s", "{}"), undefined)
  const good = JSON.parse(serializeState(richState())) as Record<string, unknown>
  const missingStats = { ...good }
  delete missingStats.stats
  assert.equal(parseState("s", JSON.stringify(missingStats)), undefined)
  const badBlocks = JSON.parse(serializeState(richState())) as any
  badBlocks.prune.blocks = []
  assert.equal(parseState("s", JSON.stringify(badBlocks)), undefined)
  const badArchive = JSON.parse(serializeState(richState())) as any
  badArchive.archive = "nope"
  assert.equal(parseState("s", JSON.stringify(badArchive)), undefined)
})

test("retired anchors and malformed controller fields are dropped without losing blocks", () => {
  const raw = JSON.parse(serializeState(richState())) as any
  raw.nudges = { turn: ["old"], quietAbove: 344320, foldFails: 2, overflow: true,
    lastResponseId: 17, lastCompletedAt: -1, since: "bad", ceilingNudges: 100, reminder: "overflow", compressionResponseId: "r4" }
  const loaded = parseState("s", JSON.stringify(raw))!
  assert.deepEqual(loaded.nudges, { ceilingNudges: 2, compressionResponseId: "r4" })
  assert.equal(loaded.blocks["1"].summary, "stored")
  assert.equal(loaded.archive.length, 1)
})

test("missing state file loads as undefined", () => {
  withStore(null, () => {
    assert.equal(loadState("absent"), undefined)
    assert.ok(stateFile("absent").endsWith("absent.json"))
  })
})
