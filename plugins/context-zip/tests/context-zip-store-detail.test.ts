import { test } from "node:test"
import assert from "node:assert/strict"

import { formatBlockRef, formatMessageRef } from "../src/core/ids.js"
import type { ArchiveEntry } from "../src/store/archive.js"
import { newSessionData, type SessionData, type SummaryBlock } from "../src/store/state.js"
import { buildItemDetail } from "../src/ui/snapshot.js"

function entry(over: Partial<ArchiveEntry> = {}): ArchiveEntry {
  return {
    id: "zip-0001",
    kind: "swept-output",
    tool: "shell",
    reason: "sweep",
    chars: 120,
    placeholder: "[stub]",
    madeAt: 1,
    ...over,
  }
}

function makeBlock(session: SessionData, blockNo: number): SummaryBlock {
  const block: SummaryBlock = {
    blockNo,
    batchNo: 1,
    active: true,
    userReleased: false,
    mode: "range",
    topic: "test topic",
    startRef: formatMessageRef(1),
    endRef: formatMessageRef(2),
    anchorId: "m-a",
    containedBlocks: [],
    absorbedBlocks: [],
    absorbedInto: [],
    newMessages: ["m-a"],
    newCalls: [],
    allMessages: ["m-a"],
    allCalls: [],
    sourceTokens: 1000,
    resultTokens: 100,
    madeAt: 1,
    summary: `[Compressed conversation section]\nbody\n\n${formatBlockRef(blockNo)}`,
  }
  session.blocks[String(blockNo)] = block
  return block
}

function walkNoUndefined(value: unknown, at = "root"): void {
  if (Array.isArray(value)) {
    value.forEach((item, i) => walkNoUndefined(item, `${at}[${i}]`))
    return
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      assert.notEqual(item, undefined, `${at}.${key} must be omitted, not undefined`)
      walkNoUndefined(item, `${at}.${key}`)
    }
  }
}

test("item detail omits undefined keys and carries the original text", () => {
  const state = newSessionData("t-detail")
  const out = buildItemDetail(state, entry({ path: undefined, callID: undefined }), "hello")
  walkNoUndefined(out)
  assert.equal(out.found, true)
  assert.equal(out.text, "hello")
  assert.equal(out.reason, "swept to save context")
  assert.equal("path" in out, false)
  assert.equal("blockNo" in out, false)
})

test("fold-source items add block number, topic and token sizes", () => {
  const state = newSessionData("t-detail2")
  makeBlock(state, 3)
  const out = buildItemDetail(
    state,
    entry({ kind: "compressed-source", reason: "folded", blockNo: 3, chars: 4000 }),
    "raw bytes",
  )
  walkNoUndefined(out)
  assert.equal(out.blockNo, 3)
  assert.equal(out.topic, "test topic")
  assert.equal(out.sourceTokens, 1000)
  assert.equal(out.resultTokens, 100)
  assert.match(String(out.summary), /Compressed conversation/)
})
