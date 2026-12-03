// Per-entry absolute summary cap: the fully rendered stored summary, after
// placeholders expand and protected text is carried, must fit the configured
// token ceiling. Rejections happen before any block or archive mutation.

import test, { after } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { baseConfig, type Config } from "../src/config.ts"
import type { Message } from "../src/core/messages.ts"
import { SUMMARY_HEADER, unwrapSummary, wrapSummary } from "../src/core/ids.ts"
import { measureTokens } from "../src/core/tokens.ts"
import { newSessionData, getBlock, type SessionData, type SummaryBlock } from "../src/store/state.ts"
import { assignRefs } from "../src/view/refs.ts"
import { runCompress, type CompressArgs, type CompressDeps } from "../src/tools/compress.ts"
import { projectSummaries } from "../src/view/prune.ts"
import { candidateSpans } from "../src/view/candidates.ts"

const TEST_TMP = path.join(os.tmpdir(), "opencode")
fs.mkdirSync(TEST_TMP, { recursive: true })
const STORE_ROOT = fs.mkdtempSync(path.join(TEST_TMP, "cz-summary-cap-"))
const PREV_STORAGE_DIR = process.env.CONTEXT_ZIP_STORAGE_DIR
process.env.CONTEXT_ZIP_STORAGE_DIR = STORE_ROOT
after(() => {
  if (PREV_STORAGE_DIR === undefined) delete process.env.CONTEXT_ZIP_STORAGE_DIR
  else process.env.CONTEXT_ZIP_STORAGE_DIR = PREV_STORAGE_DIR
  fs.rmSync(STORE_ROOT, { recursive: true, force: true })
})

const AT = String.fromCharCode(64)
const A = (n: number): string => `${AT}${n}${AT}`
const B = (n: number): string => `${AT}b${n}${AT}`

function textPart(text: string) {
  return { type: "text" as const, text }
}

function user(id: string, text: string): Message {
  return { id, role: "user", content: [textPart(text)] }
}

function asst(id: string, text: string): Message {
  return { id, role: "assistant", content: [textPart(text)] }
}

function asstTool(id: string, callID: string, tool: string, input: unknown, output: string): Message {
  return {
    id,
    role: "assistant",
    content: [
      { type: "tool-call" as const, id: callID, name: tool, input },
      { type: "tool-result" as const, id: callID, name: tool, result: { type: "text" as const, value: output } },
    ],
  }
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
  const state = newSessionData(`t-cap-${Math.random().toString(36).slice(2)}`)
  const config = baseConfig()
  config.compress.minSpanTokens = 0
  mutate?.(config)
  assignRefs(state, messages, { isSubAgent: false })
  return { state, config, messages }
}

function run(fixture: Fixture, args: CompressArgs) {
  const deps: CompressDeps = { state: fixture.state, config: fixture.config, messages: fixture.messages }
  return runCompress(args, deps)
}

function captureError(fn: () => unknown): Error | undefined {
  try {
    fn()
    return undefined
  } catch (error) {
    return error as Error
  }
}

function standardMessages(): Message[] {
  return [
    user("m1", "Please refactor the parser."),
    asst("m2", filler(1200)),
    asstTool("m3", "c3", "read", { path: "src/a.ts" }, filler(1200)),
    user("m4", "Also keep the API stable."),
    asst("m5", filler(1200)),
    asstTool("m6", "c6", "read", { path: "src/b.ts" }, filler(1200)),
    user("m7", "Continue."),
    asst("m8", "Done with the plan."),
  ]
}

test("the exact rendered boundary is accepted and one token over is rejected", () => {
  const body = "Boundary detail. ".repeat(80).trim()
  const boundary = measureTokens(wrapSummary(body, 1))
  const exact = setup(standardMessages(), (config) => {
    config.compress.summaryMaxTokens = boundary
  })
  const result = run(exact, {
    topic: "boundary",
    content: [{ startId: A(2), endId: A(5), summary: body }],
  })
  assert.equal(result.blocks.length, 1)
  assert.equal(getBlock(exact.state, 1)?.resultTokens, boundary)

  const over = setup(standardMessages(), (config) => {
    config.compress.summaryMaxTokens = boundary - 1
  })
  const error = captureError(() =>
    run(over, {
      topic: "boundary",
      content: [{ startId: A(2), endId: A(5), summary: body }],
    }),
  )
  assert.ok(error)
  assert.match(
    error.message,
    new RegExp(`fully rendered summary is ${boundary} tokens, above the per-entry cap of ${boundary - 1} tokens`),
  )
  assert.match(error.message, /Split the range into smaller entries/)
  assert.match(error.message, /do not discard required detail/)
})

test("an over-cap entry rejects atomically before blocks or archives change", () => {
  const fixture = setup(standardMessages())
  fixture.config.compress.summaryMaxTokens = 80
  assert.throws(
    () =>
      run(fixture, {
        topic: "mixed",
        content: [
          { startId: A(2), endId: A(2), summary: filler(400) },
          { startId: A(3), endId: A(5), summary: "Short and under the cap." },
        ],
      }),
    /per-entry cap/,
  )
  assert.equal(Object.keys(fixture.state.blocks).length, 0)
  assert.equal(fixture.state.archive.length, 0)
  assert.deepEqual(fixture.state.liveBlocks, [])
})

test("expanded block placeholders count toward the cap", () => {
  const fixture = setup(standardMessages(), (config) => {
    config.compress.summaryMaxTokens = 0
  })
  run(fixture, {
    topic: "first",
    content: [{ startId: A(2), endId: A(3), summary: filler(300) }],
  })
  const block1 = getBlock(fixture.state, 1)
  assert.ok(block1)
  const authored = `Lead. ${B(1)}`
  const expandedBody = `Lead. ${unwrapSummary(block1.summary)}`
  const expandedTokens = measureTokens(wrapSummary(expandedBody, 2))
  const authoredTokens = measureTokens(wrapSummary("Lead.", 2))
  const cap = expandedTokens - 1
  assert.ok(cap > authoredTokens, "the authored text alone fits; expansion is what overflows")
  fixture.config.compress.summaryMaxTokens = cap
  assert.throws(
    () =>
      run(fixture, {
        topic: "second",
        content: [{ startId: A(2), endId: A(5), summary: authored }],
      }),
    /per-entry cap/,
  )
  assert.equal(getBlock(fixture.state, 2), undefined)
  assert.equal(block1.active, true)
  assert.equal(fixture.state.archive.filter((entry) => entry.kind === "compressed-source").length, 1)
})

test("protected text carried verbatim counts toward the cap", () => {
  const longUser = filler(900)
  const messages = [user("m1", longUser), asst("m2", filler(900)), user("m3", "continue")]
  const fixture = setup(messages, (config) => {
    config.compress.keepUserMessages = true
    config.compress.summaryMaxTokens = 120
  })
  assert.throws(
    () =>
      run(fixture, {
        topic: "protected",
        content: [{ startId: A(1), endId: A(2), summary: "Short authored text." }],
      }),
    /per-entry cap.*protected text carried verbatim/s,
  )
  assert.equal(Object.keys(fixture.state.blocks).length, 0)
})

test("sparse entries share the same cap", () => {
  const fixture = setup(standardMessages(), (config) => {
    config.compress.summaryMaxTokens = 60
  })
  assert.throws(
    () =>
      run(fixture, {
        topic: "sparse",
        content: [
          {
            spans: [
              { startId: A(2), endId: A(3) },
              { startId: A(5), endId: A(6) },
            ],
            summary: filler(300),
          },
        ],
      }),
    /per-entry cap/,
  )
  assert.equal(Object.keys(fixture.state.blocks).length, 0)
})

test("message entries share the same cap", () => {
  const fixture = setup(standardMessages(), (config) => {
    config.compress.summaryMaxTokens = 60
  })
  assert.throws(
    () =>
      run(fixture, {
        topic: "message",
        content: [{ messageId: A(2), summary: filler(300) }],
      }),
    /per-entry cap/,
  )
  assert.equal(Object.keys(fixture.state.blocks).length, 0)
})

test("re-distill entries share the same cap without touching the target block", () => {
  const oldBody = filler(400)
  const summary = wrapSummary(oldBody, 1)
  const state = newSessionData("t-cap-redistil")
  const config = baseConfig()
  config.compress.minSpanTokens = 0
  config.compress.summaryMaxTokens = 80
  const messages = [user("m1", filler(2000)), asst("m2", "closed work")]
  assignRefs(state, messages, { isSubAgent: false })
  const resultTokens = measureTokens(summary)
  state.blocks["1"] = {
    blockNo: 1,
    batchNo: 1,
    active: true,
    userReleased: false,
    mode: "range",
    topic: "old",
    startRef: A(1),
    endRef: A(1),
    anchorId: "m1",
    containedBlocks: [1],
    absorbedBlocks: [],
    absorbedInto: [],
    newMessages: ["m1"],
    newCalls: [],
    allMessages: ["m1"],
    allCalls: [],
    sourceTokens: 6000,
    resultTokens,
    madeAt: 1,
    summary,
  } satisfies SummaryBlock
  state.liveBlocks = [1]
  state.pendingTriggerKind = "redistil"
  const archiveBefore = state.archive.length
  assert.throws(
    () =>
      runCompress(
        { topic: "tighten", content: [{ blocks: [1], summary: filler(120) }] },
        { state, config, messages },
      ),
    /per-entry cap/,
  )
  assert.equal(state.blocks["1"]?.summary, summary)
  assert.equal(state.blocks["1"]?.active, true)
  assert.equal(state.blocks["2"], undefined)
  assert.equal(state.archive.length, archiveBefore)
})

test("summaryMaxTokens 0 disables the cap while the relative shrink guard stays", () => {
  const messages = [user("m1", "hi"), asst("m2", filler(3000)), user("m3", "done")]
  const fixture = setup(messages, (config) => {
    config.compress.summaryMaxTokens = 0
  })
  const result = run(fixture, {
    topic: "big",
    content: [{ startId: A(1), endId: A(2), summary: filler(2000) }],
  })
  const block = getBlock(fixture.state, 1)
  assert.ok(block)
  assert.ok(block.resultTokens > 4000, "no absolute cap with 0")
  assert.equal(result.blocks.length, 1)

  const shrinkOnly = setup([user("m1", "hi"), asst("m2", filler(100))], (config) => {
    config.compress.summaryMaxTokens = 0
  })
  assert.throws(
    () =>
      run(shrinkOnly, {
        topic: "bloated",
        content: [{ startId: A(2), endId: A(2), summary: filler(300) }],
      }),
    /lighter than/,
  )
})

test("stored summaries keep their header after a capped fold", () => {
  const fixture = setup(standardMessages(), (config) => {
    config.compress.summaryMaxTokens = 400
  })
  run(fixture, { topic: "ok", content: [{ startId: A(2), endId: A(3), summary: "Read the parser." }] })
  const block = getBlock(fixture.state, 1)
  assert.ok(block?.summary.startsWith(SUMMARY_HEADER))
  const view = projectSummaries(fixture.messages, fixture.state)
  assert.ok(view.some((message) => message.content.some((part) => "text" in part && String(part.text).includes("Read the parser."))))
})

test("a rejected over-cap batch runs no housekeeping and changes no counters", () => {
  const fixture = duplicateReadSetup()
  fixture.config.compress.summaryMaxTokens = 5
  const before = {
    archive: structuredClone(fixture.state.archive),
    callArchive: structuredClone(fixture.state.callArchive),
    prunedCalls: structuredClone(fixture.state.prunedCalls),
    purgedInputs: [...fixture.state.purgedInputs],
    stats: { ...fixture.state.stats },
    nextArchiveId: fixture.state.nextArchiveId,
    nextBlockNo: fixture.state.nextBlockNo,
    nextBatchNo: fixture.state.nextBatchNo,
  }
  assert.throws(
    () =>
      run(fixture, {
        topic: "over cap",
        content: [{ startId: A(3), endId: A(3), summary: filler(300) }],
      }),
    /per-entry cap/,
  )
  assert.deepEqual(fixture.state.archive, before.archive)
  assert.deepEqual(fixture.state.callArchive, before.callArchive)
  assert.deepEqual(fixture.state.prunedCalls, before.prunedCalls)
  assert.deepEqual(fixture.state.purgedInputs, before.purgedInputs)
  assert.deepEqual(fixture.state.stats, before.stats)
  assert.equal(fixture.state.nextArchiveId, before.nextArchiveId)
  assert.equal(fixture.state.nextBlockNo, before.nextBlockNo)
  assert.equal(fixture.state.nextBatchNo, before.nextBatchNo)
})

test("a successful batch still runs housekeeping and archives the duplicate", () => {
  const fixture = duplicateReadSetup()
  const result = run(fixture, {
    topic: "fold one message",
    content: [{ startId: A(3), endId: A(3), summary: "Folded the closed note." }],
  })
  assert.equal(result.blocks.length, 1)
  assert.equal(fixture.state.callArchive.c2, "zip-0001")
  assert.ok(fixture.state.prunedCalls.c2)
  assert.ok(fixture.state.archive.some((entry) => entry.kind === "dedup-output" && entry.callID === "c2"))
  assert.ok(fixture.state.stats.freedTotal > 0)
})

function duplicateReadSetup(): Fixture {
  const messages = [
    user("m1", "go"),
    asstTool("m2", "c2", "read", { path: "src/a.ts" }, "identical output"),
    asst("m3", filler(300)),
    asstTool("m4", "c4", "read", { path: "src/a.ts" }, "identical output"),
    user("m5", "end"),
  ]
  const fixture = setup(messages)
  fixture.state.callCache = [
    { callID: "c2", tool: "read", input: { path: "src/a.ts" }, status: "completed", turn: 1, tokens: 50 },
    { callID: "c4", tool: "read", input: { path: "src/a.ts" }, status: "completed", turn: 2, tokens: 50 },
  ]
  return fixture
}

test("candidate boundaries are accepted verbatim by the compress executor", () => {
  const fixture = setup(standardMessages())
  const refOfIndex = (index: number): string | undefined => {
    const id = fixture.messages[index]?.id
    const n = id ? fixture.state.refs?.refById[id] : undefined
    return n === undefined ? undefined : A(n)
  }
  const spans = candidateSpans(fixture.messages, {
    state: fixture.state,
    config: fixture.config,
    refOfIndex,
    beforeIndex: 6,
  })
  assert.equal(spans.length, 1)
  const span = spans[0]!
  const result = run(fixture, {
    topic: "candidate",
    content: [{ startId: span.startRef, endId: span.endRef, summary: "Folded exactly the listed candidate." }],
  })
  assert.equal(result.blocks.length, 1)
  assert.equal(result.messageCount, span.messages)
})
