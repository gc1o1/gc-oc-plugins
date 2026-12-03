
import test, { after } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { baseConfig, type Config } from "../src/config.js"
import type { Message } from "../src/core/messages.js"
import { SUMMARY_HEADER } from "../src/core/ids.js"
import {
  newSessionData,
  getBlock,
  claimBlockNo,
  claimBatchNo,
  reconcileBlocks,
  type SessionData,
  type SummaryBlock,
} from "../src/store/state.js"
import { getArchiveContent } from "../src/store/archive.js"
import { assignRefs } from "../src/view/refs.js"
import { runCompress, type CompressArgs, type CompressDeps } from "../src/tools/compress.js"
import { projectSummaries, summaryMsgId, projectStubs, pairToolParts } from "../src/view/prune.js"

const TEST_TMP = path.join(os.tmpdir(), "opencode")
fs.mkdirSync(TEST_TMP, { recursive: true })
const STORE_ROOT = fs.mkdtempSync(path.join(TEST_TMP, "cz-subsumption-test-"))
const PREV_STORAGE_DIR = process.env.CONTEXT_ZIP_STORAGE_DIR
process.env.CONTEXT_ZIP_STORAGE_DIR = STORE_ROOT
after(() => {
  if (PREV_STORAGE_DIR === undefined) delete process.env.CONTEXT_ZIP_STORAGE_DIR
  else process.env.CONTEXT_ZIP_STORAGE_DIR = PREV_STORAGE_DIR
  fs.rmSync(STORE_ROOT, { recursive: true, force: true })
})

function textPart(text: string) {
  return { type: "text" as const, text }
}

function user(id: string, text: string): Message {
  return { id, role: "user", content: [textPart(text)] }
}

function asst(id: string, text: string): Message {
  return { id, role: "assistant", content: [textPart(text)] }
}

function filler(words: number): string {
  return Array.from({ length: words }, (_, i) => `filler${i}`).join(" ")
}

interface Fixture {
  state: SessionData
  config: Config
  messages: Message[]
}

function setup(messages: Message[], mutate?: (config: Config) => void): Fixture {
  const state = newSessionData(`t-subsumption-${Math.random().toString(36).slice(2)}`)
  const config = baseConfig()
  config.compress.minSpanTokens = 100
  config.compress.minFreeTokens = 0
  mutate?.(config)
  assignRefs(state, messages, { isSubAgent: false })
  return { state, config, messages }
}

function deps(fixture: Fixture): CompressDeps {
  return {
    state: fixture.state,
    config: fixture.config,
    messages: fixture.messages,
  }
}

function run(fixture: Fixture, args: CompressArgs) {
  return runCompress(args, deps(fixture))
}

function makeBlock(state: SessionData, over: Partial<SummaryBlock> = {}): SummaryBlock {
  const block: SummaryBlock = {
    blockNo: claimBlockNo(state),
    batchNo: claimBatchNo(state),
    active: true,
    userReleased: false,
    mode: "range",
    topic: "test topic",
    startRef: "m1",
    endRef: "m1",
    anchorId: "m1",
    originMessageId: "m1",
    containedBlocks: [],
    absorbedBlocks: [],
    absorbedInto: [],
    newMessages: [],
    newCalls: [],
    allMessages: ["m1"],
    allCalls: [],
    sourceTokens: 100,
    resultTokens: 10,
    madeAt: 1,
    summary: `${SUMMARY_HEADER}\nbody`,
    ...over,
  }
  state.blocks[String(block.blockNo)] = block
  return block
}

function baseMessages(): Message[] {
  return [
    user("m1", "start"),
    asst("m2", filler(300)),
    asst("m3", filler(300)),
    asst("m4", filler(300)),
    asst("m5", filler(300)),
    asst("m6", filler(300)),
    asst("m7", filler(300)),
    asst("m8", filler(300)),
  ]
}

const LIVE_IDS = new Set(["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8"])

function masterFixture(): Fixture {
  const fixture = setup(baseMessages())
  makeBlock(fixture.state, {
    mode: "redistil",
    anchorId: "m2",
    originMessageId: "m2",
    allMessages: ["m2", "m3", "m4", "m5"],
    sourceTokens: 0,
    resultTokens: 300,
    summary: `${SUMMARY_HEADER}\nfirst master record kept verbatim ${filler(20)}`,
  })
  makeBlock(fixture.state, {
    mode: "redistil",
    anchorId: "m2",
    originMessageId: "m2",
    allMessages: ["m2", "m3", "m4", "m5", "m6", "m7", "m8"],
    sourceTokens: 0,
    resultTokens: 400,
    summary: `${SUMMARY_HEADER}\nsecond master record kept verbatim ${filler(20)}`,
  })
  return fixture
}

test("a rewrite subsuming a predecessor retires it into the same block", () => {
  const fixture = masterFixture()
  const result = run(fixture, {
    topic: "master rewrite",
    content: [{ blocks: [2], summary: `tighter master record ${filler(40)}` }],
  })

  assert.equal(result.blocks[0].mode, "redistil")
  const fresh = getBlock(fixture.state, 3)!
  assert.deepEqual([...fresh.absorbedBlocks].sort(), [1, 2])
  const first = getBlock(fixture.state, 1)!
  assert.equal(first.active, false)
  assert.equal(first.endedByBlockNo, 3)
  assert.equal(getBlock(fixture.state, 2)!.active, false)

  const projected = projectSummaries(fixture.messages, fixture.state)
  const ids = projected.map((m) => m.id)
  assert.ok(ids.includes(summaryMsgId(3, "m2")))
  assert.equal(ids.filter((id) => id?.startsWith("msg_cz_summary_")).length, 1)
  assert.match(result.text, /Re-distilled/)
})

test("consumed predecessors stay retrievable from the archive", () => {
  const fixture = masterFixture()
  run(fixture, {
    topic: "master rewrite",
    content: [{ blocks: [2], summary: `tighter master record ${filler(40)}` }],
  })

  const entries = fixture.state.archive.filter((e) => e.kind === "redistiled-source")
  assert.equal(entries.length, 1)
  const content = getArchiveContent(fixture.state.sessionId, entries[0].id)!
  assert.match(content, /first master record/)
  assert.match(content, /second master record/)
})

test("partial overlap keeps the predecessor alive", () => {
  const fixture = setup(baseMessages())
  makeBlock(fixture.state, {
    mode: "redistil",
    anchorId: "m2",
    originMessageId: "m2",
    allMessages: ["m2", "m3", "m4"],
    sourceTokens: 0,
    resultTokens: 300,
    summary: `${SUMMARY_HEADER}\nfirst master record kept verbatim ${filler(20)}`,
  })
  makeBlock(fixture.state, {
    mode: "redistil",
    anchorId: "m2",
    originMessageId: "m2",
    allMessages: ["m2", "m3", "m5", "m6", "m7", "m8"],
    sourceTokens: 0,
    resultTokens: 400,
    summary: `${SUMMARY_HEADER}\nsecond master record kept verbatim ${filler(20)}`,
  })
  run(fixture, {
    topic: "master rewrite",
    content: [{ blocks: [2], summary: `tighter ${filler(40)}` }],
  })

  const fresh = getBlock(fixture.state, 3)!
  assert.deepEqual(fresh.absorbedBlocks, [2])
  assert.equal(getBlock(fixture.state, 1)!.active, true)
  const ids = projectSummaries(fixture.messages, fixture.state).map((m) => m.id)
  assert.ok(ids.includes(summaryMsgId(1, "m2")))
  assert.ok(ids.includes(summaryMsgId(3, "m2")))
})

test("a restart keeps the consumed predecessor retired", () => {
  const fixture = masterFixture()
  run(fixture, {
    topic: "master rewrite",
    content: [{ blocks: [2], summary: `tighter master record ${filler(40)}` }],
  })

  const reloaded = JSON.parse(JSON.stringify(fixture.state)) as SessionData
  reconcileBlocks(reloaded, new Set(LIVE_IDS))
  for (const state of [fixture.state, reloaded]) {
    assert.equal(getBlock(state, 1)!.active, false)
    assert.equal(getBlock(state, 1)!.endedByBlockNo, 3)
    assert.equal(getBlock(state, 2)!.active, false)
    assert.equal(getBlock(state, 3)!.active, true)
  }
})

test("an absorbed call takes its orphan result out of the view", () => {
  const messages: Message[] = [
    user("m1", "start"),
    asst("m2", filler(50)),
    {
      id: "m3",
      role: "assistant",
      content: [{ type: "tool-call", id: "c3", name: "read", input: { path: "src/a.ts" } }],
    },
    {
      id: "m4",
      role: "assistant",
      content: [
        {
          type: "tool-result",
          id: "c3",
          name: "read",
          result: { type: "text", value: filler(50) },
        },
      ],
    },
    asst("m5", filler(50)),
  ]
  const fixture = setup(messages)
  makeBlock(fixture.state, {
    mode: "redistil",
    anchorId: "m2",
    originMessageId: "m2",
    allMessages: ["m2", "m3", "m5"],
    allCalls: ["c3"],
    sourceTokens: 0,
    resultTokens: 300,
    summary: `${SUMMARY_HEADER}\nfirst master record kept verbatim ${filler(20)}`,
  })
  run(fixture, {
    topic: "master rewrite",
    content: [{ blocks: [1], summary: `tight ${filler(40)}` }],
  })

  const view = pairToolParts(projectStubs(projectSummaries(fixture.messages, fixture.state), fixture.state), fixture.state)
  assert.ok(!view.some((m) => m.id === "m4"))
  assert.ok(
    !view.some((m) => m.content.some((part) => part.type === "tool-call" || part.type === "tool-result" ? part.id === "c3" : false)),
  )
})
