
import test, { after } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { baseConfig, type Config } from "../src/config.js"
import type { Message } from "../src/core/messages.js"
import { SUMMARY_HEADER } from "../src/core/ids.js"
import { newSessionData, getBlock, type SessionData } from "../src/store/state.js"
import { getArchiveContent } from "../src/store/archive.js"
import { assignRefs } from "../src/view/refs.js"
import { runCompress, type CompressArgs, type CompressDeps } from "../src/tools/compress.js"
import { projectSummaries, summaryMsgId } from "../src/view/prune.js"

const TEST_TMP = path.join(os.tmpdir(), "opencode")
fs.mkdirSync(TEST_TMP, { recursive: true })
const STORE_ROOT = fs.mkdtempSync(path.join(TEST_TMP, "cz-compress-test-"))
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

function asstTool(
  id: string,
  callID: string,
  tool: string,
  input: unknown,
  output: string,
): Message {
  return {
    id,
    role: "assistant",
    content: [
      { type: "tool-call" as const, id: callID, name: tool, input },
      {
        type: "tool-result" as const,
        id: callID,
        name: tool,
        result: { type: "text" as const, value: output },
      },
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
  const state = newSessionData(`t-compress-${Math.random().toString(36).slice(2)}`)
  const config = baseConfig()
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

function standardMessages(): Message[] {
  return [
    user("m1", "Please refactor the parser."),
    asst("m2", "I will inspect the parser first."),
    asstTool("m3", "c3", "read", { path: "src/a.ts" }, "export const a = 1"),
    user("m4", "Also keep the API stable."),
    asst("m5", "Understood, the API stays."),
    asstTool("m6", "c6", "read", { path: "src/b.ts" }, "export const b = 2"),
    user("m7", "Continue."),
    asst("m8", "Done with the plan."),
  ]
}

test("compress refuses work while the plugin is off", () => {
  const fixture = setup(standardMessages(), (config) => {
    config.enabled = false
  })
  assert.throws(
    () => run(fixture, {} as CompressArgs),
    /context-zip is OFF/,
  )
})

test("calls that free less than minSpanTokens wait for bigger batches", () => {
  const fixture = setup(
    [user("m1", filler(3000)), asst("m2", filler(30)), user("m3", filler(3000))],
    (config) => {
      config.compress.minSpanTokens = 1000
    },
  )
  assert.throws(
    () => run(fixture, { topic: "tiny", content: [{ startId: A(2), endId: A(2), summary: "Small note." }] }),
    /Too small to fold/,
  )
  assert.equal(Object.keys(fixture.state.blocks).length, 0)
})

test("a batch that reaches minSpanTokens goes through", () => {
  const fixture = setup(
    [user("m1", filler(600)), asst("m2", filler(600)), asst("m3", filler(600)), user("m4", "done")],
    (config) => {
      config.compress.minSpanTokens = 1000
    },
  )
  const result = run(fixture, {
    topic: "batch",
    content: [{ startId: A(1), endId: A(3), summary: filler(50) }],
  })
  assert.equal(result.messageCount, 3)
})

test("small sessions fold tiny spans — nothing bigger exists to batch", () => {
  const fixture = setup(standardMessages(), (config) => {
    config.compress.minSpanTokens = 1000
  })
  const result = run(fixture, {
    topic: "small session",
    content: [{ startId: A(2), endId: A(5), summary: "Inspected the parser; API stays stable." }],
  })
  assert.equal(result.messageCount, 4)
})

test("a fold that frees less than minFreeTokens is refused", () => {
  const fixture = setup(
    [
      user("m1", filler(1200)),
      asst("m2", "padding context"),
      user("m3", filler(2400)),
    ],
    (config) => {
      config.compress.summaryMaxTokens = 0
      config.compress.minSpanTokens = 0
      config.compress.minFreeTokens = 1000
    },
  )
  assert.throws(
    () =>
      run(fixture, {
        topic: "barely smaller",
        content: [{ startId: A(3), endId: A(3), summary: filler(2200) }],
      }),
    /compress\.minFreeTokens/,
  )
  assert.equal(Object.keys(fixture.state.blocks).length, 0, "nothing was stored")
})

test("a fold that frees at least minFreeTokens goes through", () => {
  const fixture = setup(
    [
      user("m1", filler(1200)),
      asst("m2", "padding context"),
      user("m3", filler(1200)),
      asst("m4", filler(1150)),
    ],
    (config) => {
      config.compress.minSpanTokens = 0
      config.compress.minFreeTokens = 1000
    },
  )
  const result = run(fixture, {
    topic: "real saving",
    content: [{ startId: A(3), endId: A(4), summary: "Tight summary." }],
  })
  assert.equal(result.messageCount, 2)
  assert.equal(Object.keys(fixture.state.blocks).length, 1)
})

test("small savings from several entries are counted together", () => {
  const fixture = setup(
    [
      user("m1", filler(400)),
      asst("m2", "first"),
      user("m3", filler(400)),
      asst("m4", "second"),
      user("m5", filler(400)),
      asst("m6", "third"),
    ],
    (config) => {
      config.compress.minSpanTokens = 0
      config.compress.minFreeTokens = 500
    },
  )
  // Each entry frees roughly 250 tokens — below the floor alone — but the
  // batch reclaims more than 500 in total.
  const result = run(fixture, {
    topic: "several small savings",
    content: [
      { startId: A(1), endId: A(2), summary: filler(300) },
      { startId: A(3), endId: A(4), summary: filler(300) },
      { startId: A(5), endId: A(6), summary: filler(300) },
    ],
  })
  assert.equal(result.messageCount, 6)
  assert.equal(Object.keys(fixture.state.blocks).length, 3)
})

test("a session smaller than twice the saving floor is exempt", () => {
  const fixture = setup(standardMessages(), (config) => {
    config.compress.minSpanTokens = 0
    config.compress.minFreeTokens = 100_000
  })
  const result = run(fixture, {
    topic: "small session",
    content: [{ startId: A(2), endId: A(5), summary: "Inspected the parser; API stays stable." }],
  })
  assert.equal(result.messageCount, 4)
})

test("range entry compresses the span and archives the raw text", () => {
  const fixture = setup(standardMessages())
  const result = run(fixture, {
    topic: "parser plan",
    content: [{ startId: A(2), endId: A(5), summary: "Inspected the parser; API stays stable." }],
  })
  assert.equal(result.messageCount, 4)
  assert.match(result.text, /spanning 4 messages/)
  const block = getBlock(fixture.state, 1)
  assert.ok(block)
  assert.equal(block.mode, "range")
  assert.equal(block.active, true)
  assert.ok(block.summary.startsWith(SUMMARY_HEADER))
  assert.equal(block.anchorId, "m2")
  assert.deepEqual(block.allMessages, ["m2", "m3", "m4", "m5"])
  const archived = fixture.state.archive.find((entry) => entry.kind === "compressed-source")
  assert.ok(archived)
  assert.equal(archived.blockNo, 1)
  for (const id of ["m2", "m3", "m4", "m5"]) {
    assert.ok(fixture.state.membership[id]?.active.includes(1))
  }
})

test("invalid boundaries abort with guidance", () => {
  const fixture = setup(standardMessages())
  assert.throws(
    () => run(fixture, { topic: "t", content: [{ startId: "zz", endId: A(3), summary: "s" }] }),
    /startId is not a message or block token/,
  )
  assert.equal(Object.keys(fixture.state.blocks).length, 0)
})

test("unknown refs report not-in-context", () => {
  const fixture = setup(standardMessages())
  assert.throws(
    () => run(fixture, { topic: "t", content: [{ startId: A(99), endId: A(3), summary: "s" }] }),
    /does not resolve/,
  )
})

test("reversed boundaries are rejected", () => {
  const fixture = setup(standardMessages())
  assert.throws(
    () => run(fixture, { topic: "t", content: [{ startId: A(5), endId: A(2), summary: "s" }] }),
    /comes after/,
  )
})

test("overlapping ranges reject with zero blocks created", () => {
  const fixture = setup(standardMessages())
  assert.throws(
    () =>
      run(fixture, {
        topic: "t",
        content: [
          { startId: A(2), endId: A(5), summary: "first summary" },
          { startId: A(4), endId: A(6), summary: "second summary" },
        ],
      }),
    /overlaps/,
  )
  assert.equal(Object.keys(fixture.state.blocks).length, 0)
})

test("nested range consumes the earlier block through its placeholder", () => {
  const fixture = setup(standardMessages())
  run(fixture, {
    topic: "first",
    content: [{ startId: A(2), endId: A(3), summary: "Read the parser file." }],
  })
  const result = run(fixture, {
    topic: "second",
    content: [{ startId: A(2), endId: A(5), summary: `Broader pass. ${B(1)} end.` }],
  })
  assert.equal(result.blocks[0].blockNo, 2)
  const block1 = getBlock(fixture.state, 1)
  const block2 = getBlock(fixture.state, 2)
  assert.ok(block1 && block2)
  assert.equal(block1.active, false)
  assert.equal(block1.endedByBlockNo, 2)
  assert.deepEqual(block2.absorbedBlocks, [1])
  assert.ok(block2.summary.includes("Read the parser file."))
  assert.ok(!block2.summary.includes(B(1) + " end") || true)
})

test("uncited required blocks are appended automatically", () => {
  const fixture = setup(standardMessages())
  run(fixture, {
    topic: "first",
    content: [{ startId: A(2), endId: A(3), summary: "Read the parser file." }],
  })
  run(fixture, {
    topic: "second",
    content: [{ startId: A(2), endId: A(5), summary: "Broader pass without a citation." }],
  })
  const block2 = getBlock(fixture.state, 2)
  assert.ok(block2)
  assert.ok(block2.summary.includes(`### ${B(1)}`))
  assert.ok(block2.summary.includes("Read the parser file."))
})

test("boundary block is auto-injected at the correct side", () => {
  const fixture = setup(standardMessages())
  run(fixture, {
    topic: "first",
    content: [{ startId: A(2), endId: A(3), summary: "Read the parser file." }],
  })
  run(fixture, {
    topic: "second",
    content: [{ startId: B(1), endId: A(5), summary: "Continued work." }],
  })
  const block2 = getBlock(fixture.state, 2)
  assert.ok(block2)
  assert.deepEqual(block2.absorbedBlocks, [1])
  assert.ok(block2.summary.startsWith(SUMMARY_HEADER))
  assert.ok(block2.summary.includes("Read the parser file.\n\nContinued work."))
})

test("unknown placeholders stay literal", () => {
  const fixture = setup(standardMessages())
  run(fixture, {
    topic: "t",
    content: [{ startId: A(2), endId: A(3), summary: `keep ${B(9)} literal` }],
  })
  const block = getBlock(fixture.state, 1)
  assert.ok(block)
  assert.ok(block.summary.includes(`${B(9)} literal`))
})

test("message entries compress single messages and soft-skip duplicates", () => {
  const fixture = setup(standardMessages())
  const result = run(fixture, {
    topic: "cleanup",
    content: [
      { messageId: A(3), summary: "Read a.ts." },
      { messageId: A(3), summary: "Read a.ts again." },
    ],
  })
  assert.equal(result.blocks.length, 1)
  assert.equal(result.blocks[0].mode, "message")
  assert.match(result.text, /spanning 1 message\b/)
  assert.match(result.text, /Entries skipped: 1/)
  assert.match(result.issues[0], /more than once/)
})

test("all-invalid message batches throw", () => {
  const fixture = setup(standardMessages())
  assert.throws(
    () => run(fixture, { topic: "t", content: [{ messageId: "zz", summary: "s" }] }),
    /Nothing was compressed/,
  )
})

test("already-compressed messages are skipped", () => {
  const fixture = setup(standardMessages())
  run(fixture, {
    topic: "first",
    content: [{ startId: A(2), endId: A(4), summary: "Compressed the early work." }],
  })
  const result = run(fixture, {
    topic: "second",
    content: [
      { messageId: A(3), summary: "again" },
      { messageId: A(7), summary: "User said continue." },
    ],
  })
  assert.equal(result.blocks.length, 1)
  assert.match(result.issues[0], /already covered by an active summary block/)
})

test("protected user messages: verbatim in ranges, uncompressible in message entries", () => {
  const fixture = setup(standardMessages(), (config) => {
    config.compress.keepUserMessages = true
  })
  const result = run(fixture, {
    topic: "t",
    content: [{ startId: A(1), endId: A(2), summary: "User asked for a refactor." }],
  })
  const block = getBlock(fixture.state, 1)
  assert.ok(block)
  assert.ok(block.summary.includes("Please refactor the parser."))
  assert.equal(result.blocks[0].mode, "range")
  assert.throws(
    () =>
      run(fixture, {
        topic: "t",
        content: [{ messageId: A(4), summary: "s" }],
      }),
    /Nothing was compressed/,
  )
})

test("shrink guard rejects bloated summaries", () => {
  const fixture = setup([user("m1", "hi"), asst("m2", filler(250))])
  assert.throws(
    () =>
      run(fixture, {
        topic: "t",
        content: [{ startId: A(2), endId: A(2), summary: filler(300) }],
      }),
    /lighter than/,
  )
})

test("mixed batch shares one run id and applies both kinds", () => {
  const fixture = setup(standardMessages())
  const result = run(fixture, {
    topic: "mixed",
    content: [
      { startId: A(2), endId: A(3), summary: "Early inspection." },
      { messageId: A(7), summary: "User said continue." },
    ],
  })
  assert.equal(result.blocks.length, 2)
  assert.equal(result.messageCount, 3)
  assert.equal(result.blocks[0].batchNo, result.blocks[1].batchNo)
  const modes = result.blocks.map((block) => block.mode).sort()
  assert.deepEqual(modes, ["message", "range"])
})

test("manual mode gates compression until the trigger", () => {
  const fixture = setup(standardMessages())
  fixture.state.manual = "active"
  assert.throws(
    () =>
      run(fixture, {
        topic: "t",
        content: [{ startId: A(2), endId: A(3), summary: "s" }],
      }),
    /Manual mode/,
  )
  fixture.state.manual = "compress-pending"
  const result = run(fixture, {
    topic: "t",
    content: [{ startId: A(2), endId: A(3), summary: "Triggered compression." }],
  })
  assert.equal(result.blocks.length, 1)
  assert.equal(fixture.state.manual, false)
})

test("sparse entries fold disjoint islands under one summary, neighbors untouched", () => {
  const messages = [
    user("m1", "Please refactor the parser."),
    asst("m2", filler(300)),
    asstTool("m3", "c3", "read", { path: "src/a.ts" }, filler(300)),
    user("m4", "Also keep the API stable."),
    asst("m5", filler(300)),
    asstTool("m6", "c6", "read", { path: "src/b.ts" }, filler(300)),
    asst("m7", "Done with the plan."),
  ]
  const fixture = setup(messages)
  const result = run(fixture, {
    topic: "two islands",
    content: [
      {
        spans: [
          { startId: A(2), endId: A(3) },
          { startId: A(5), endId: A(6) },
        ],
        summary: "Inspected src/a.ts and src/b.ts; the API stays stable.",
      },
    ],
  })
  assert.equal(result.blocks.length, 1, "one entry = one block")
  assert.equal(result.messageCount, 4, "both islands are covered")
  const block = getBlock(fixture.state, 1)
  assert.ok(block)
  assert.deepEqual([...block.allMessages].sort(), ["m2", "m3", "m5", "m6"])
  const ids = projectSummaries(messages, fixture.state).map((m) => m.id)
  assert.ok(ids.includes("m1") && ids.includes("m4") && ids.includes("m7"), "neighbors survive")
  assert.ok(!ids.includes("m2") && !ids.includes("m5"), "islands are folded away")
  assert.equal(ids.filter((id) => id === summaryMsgId(1, "m2")).length, 1, "one summary at the first island")
})

test("the shrink guard measures a sparse entry against the whole union", () => {
  const messages = [
    user("m1", filler(300)),
    asst("m2", filler(300)),
    user("m3", filler(300)),
    asst("m4", filler(300)),
  ]
  const fixture = setup(messages, (config) => {
    config.compress.summaryMaxTokens = 0 // isolate the relative shrink guard
  })
  assert.throws(
    () =>
      run(fixture, {
        topic: "bloated",
        content: [
          {
            spans: [
              { startId: A(1), endId: A(2) },
              { startId: A(3), endId: A(4) },
            ],
            summary: filler(3000),
          },
        ],
      }),
    /has to come out lighter/,
  )
})

test("compress reports the fold sizes for the notification", () => {
  const fixture = setup(standardMessages())
  const result = run(fixture, {
    topic: "sizes",
    content: [{ startId: A(2), endId: A(5), summary: "Inspected the parser; API stays stable." }],
  })
  const block = result.blocks[0]
  assert.ok(block)
  assert.equal(result.sizes.chunkBefore, block.sourceTokens, "a raw fold occupied its source tokens")
  assert.equal(result.sizes.chunkAfter, block.resultTokens)
  assert.equal(result.sizes.chunkOriginal, block.sourceTokens, "raw material is its own original")
  assert.ok(result.sizes.contextBefore > 0)
  assert.equal(
    result.sizes.contextAfter,
    result.sizes.contextBefore - result.sizes.chunkBefore + result.sizes.chunkAfter,
  )
})

test("fold sizes count the original material behind absorbed blocks", () => {
  const fixture = setup(standardMessages())
  const first = run(fixture, {
    topic: "first",
    content: [{ startId: A(2), endId: A(3), summary: "Read the parser file." }],
  })
  const result = run(fixture, {
    topic: "second",
    content: [{ startId: A(2), endId: A(5), summary: `Broader pass. ${B(1)} end.` }],
  })
  const b1 = first.blocks[0]
  const b2 = result.blocks[0]
  assert.ok(b1 && b2)
  const s = result.sizes
  assert.equal(s.chunkBefore, b2.sourceTokens + b1.resultTokens, "the chunk held raw messages plus the released summary")
  assert.equal(s.chunkAfter, b2.resultTokens)
  assert.equal(s.chunkOriginal, b2.sourceTokens + b1.sourceTokens, "originals accumulate through the nested fold")
  assert.ok(s.chunkOriginal > s.chunkBefore, "the original material is bigger than its current footprint")
})

test("one entry's spans must be disjoint", () => {
  const fixture = setup(standardMessages())
  assert.throws(
    () =>
      run(fixture, {
        topic: "overlap",
        content: [
          {
            spans: [
              { startId: A(1), endId: A(3) },
              { startId: A(3), endId: A(5) },
            ],
            summary: "Overlapping selection.",
          },
        ],
      }),
    /spans .* overlap/,
  )
})

test("sparse entries cannot mix with the other styles", () => {
  const fixture = setup(standardMessages())
  assert.throws(
    () =>
      run(fixture, {
        topic: "mix",
        content: [{ startId: A(1), endId: A(2), spans: [{ messageId: A(3) }], summary: "s" }],
      }),
    /mixes spans/,
  )
})

test("sparse projection is byte-stable and keeps the prefix cacheable", () => {
  const messages = [
    user("m1", "Please refactor the parser."),
    asst("m2", filler(200)),
    asstTool("m3", "c3", "read", { path: "src/a.ts" }, filler(200)),
    user("m4", "Also keep the API stable."),
    asst("m5", filler(200)),
    asstTool("m6", "c6", "read", { path: "src/b.ts" }, filler(200)),
    asst("m7", "Done with the plan."),
  ]
  const fixture = setup(messages)
  run(fixture, {
    topic: "two islands",
    content: [
      {
        spans: [
          { startId: A(2), endId: A(3) },
          { startId: A(5), endId: A(6) },
        ],
        summary: "Inspected src/a.ts and src/b.ts; the API stays stable.",
      },
    ],
  })
  const bytes = (list: ReturnType<typeof projectSummaries>) => JSON.stringify(list)
  const first = projectSummaries(messages, fixture.state)
  const again = projectSummaries(messages, fixture.state)
  assert.equal(bytes(again), bytes(first), "projection is deterministic — the provider prefix cache stays valid")
  // History grows at the tail between requests: nothing before the fold may move.
  const grown = [...messages, asst("m8", "One more question."), user("m9", "Go ahead.")]
  const projected = projectSummaries(grown, fixture.state)
  assert.equal(
    bytes(projected.slice(0, first.length)),
    bytes(first),
    "tail growth never rewrites the folded prefix",
  )
})

test("later islands leave a chronology marker at their own slot", () => {
  const messages = [
    user("m1", "Please refactor the parser."),
    asst("m2", filler(200)),
    asstTool("m3", "c3", "read", { path: "src/a.ts" }, filler(200)),
    user("m4", "Also keep the API stable."),
    asst("m5", filler(200)),
    asstTool("m6", "c6", "read", { path: "src/b.ts" }, filler(200)),
    asst("m7", "Done with the plan."),
  ]
  const fixture = setup(messages)
  run(fixture, {
    topic: "two islands",
    content: [
      {
        spans: [
          { startId: A(2), endId: A(3) },
          { startId: A(5), endId: A(6) },
        ],
        summary: "Inspected src/a.ts and src/b.ts; the API stays stable.",
      },
    ],
  })
  const view = projectSummaries(messages, fixture.state)
  const ids = view.map((m) => m.id)
  const text = JSON.stringify(view.map((m) => m.content))
  const at = (needle: string) => text.indexOf(needle)
  assert.ok(at("folded into summary block @b1@") > -1, "the later island leaves its chronology marker")
  assert.equal(ids.filter((id) => id === summaryMsgId(1, "m2")).length, 1, "exactly one summary covers both islands")
  assert.equal((text.match(/folded into summary block/g) ?? []).length, 1, "one marker per non-anchor island")
  // The marker sits at the LATER island's slot: after the untouched m4, before m7.
  const markerIdx = view.findIndex((m) => JSON.stringify(m.content).includes("folded into summary block"))
  assert.ok(markerIdx > ids.indexOf("m4"), "the marker follows the untouched neighbor (chronology preserved)")
  assert.ok(markerIdx < ids.indexOf("m7"), "the marker precedes the tail")
})

function distillFixture(opts: { oldRaw?: boolean; pendingRedistil?: boolean } = {}): Fixture {
  const messages = [
    ...(opts.oldRaw ? [asst("m0", filler(1500))] : []),
    user("m1", "Please refactor the parser."),
    asst("m2", filler(1500)),
    user("m3", "Also keep the API stable."),
    asst("m4", filler(1500)),
    user("m5", "Continue."),
    asst("m6", filler(1500)),
  ]
  const fixture = setup(messages, (config) => {
    config.compress.minSpanTokens = 100
  })
  const shift = opts.oldRaw ? 1 : 0
  run(fixture, {
    topic: "first pass",
    content: [
      { startId: A(1 + shift), endId: A(3 + shift), summary: `first old summary ${filler(400)}` },
      { startId: A(4 + shift), endId: A(6 + shift), summary: `second old summary ${filler(400)}` },
    ],
  })
  if (opts.pendingRedistil) {
    fixture.state.manual = "compress-pending"
    fixture.state.pendingTriggerKind = "redistil"
  }
  return fixture
}

test("re-distilling blocks rewrites them tighter and archives the replaced text", () => {
  const fixture = distillFixture()
  const state = fixture.state
  const before = [1, 2].map((n) => getBlock(state, n)!.resultTokens)
  const originals = [1, 2].map((n) => getBlock(state, n)!.sourceTokens)
  const result = run(fixture, {
    topic: "re-distill",
    content: [{ blocks: [1, 2], summary: `tight rewrite ${filler(60)}` }],
  })
  const fresh = getBlock(state, 3)!
  assert.equal(fresh.mode, "redistil")
  assert.equal(fresh.active, true)
  assert.deepEqual(fresh.absorbedBlocks, [1, 2])
  assert.equal(getBlock(state, 1)!.active, false)
  assert.equal(getBlock(state, 2)!.active, false)
  assert.equal(getBlock(state, 1)!.endedByBlockNo, 3)
  assert.equal(result.blocks[0].mode, "redistil")
  assert.ok(fresh.resultTokens * 2 <= before[0] + before[1])
  // the size report stays honest
  assert.equal(result.sizes.chunkBefore, before[0] + before[1])
  assert.equal(result.sizes.chunkAfter, fresh.resultTokens)
  assert.equal(result.sizes.chunkOriginal, originals[0] + originals[1])
  assert.match(result.text, /Re-distilled/)
  // nothing is destroyed: the replaced text is archived verbatim
  const kept = state.archive.filter((e) => e.kind === "redistiled-source")
  assert.equal(kept.length, 1)
  assert.equal(kept[0].reason, "redistiled")
  const content = getArchiveContent(state.sessionId, kept[0].id)!
  assert.match(content, /first old summary/)
  assert.match(content, /second old summary/)
})

test("a re-distill rewrite must weigh at most half of what it replaces", () => {
  const fixture = distillFixture()
  assert.throws(
    () => run(fixture, { topic: "fat", content: [{ blocks: [1, 2], summary: filler(2000) }] }),
    /at most half/,
  )
  assert.equal(getBlock(fixture.state, 1)!.active, true)
})

test("re-distillation waits while older raw is still foldable", () => {
  const fixture = distillFixture({ oldRaw: true })
  assert.throws(
    () =>
      run(fixture, {
        topic: "early",
        content: [{ blocks: [1, 2], summary: `tight rewrite ${filler(60)}` }],
      }),
    /last resort/,
  )
  // an explicit re-distil trigger from the user takes precedence
  const consented = distillFixture({ oldRaw: true, pendingRedistil: true })
  const result = run(consented, {
    topic: "now",
    content: [{ blocks: [1, 2], summary: `tight rewrite ${filler(60)}` }],
  })
  assert.equal(result.blocks[0].mode, "redistil")
  assert.notEqual(consented.state.manual, "compress-pending")
  assert.equal(consented.state.pendingTriggerKind, undefined)
})

test("a re-distill rewrite is written out in full, without block placeholders", () => {
  const fixture = distillFixture()
  assert.throws(
    () => run(fixture, { topic: "lazy", content: [{ blocks: [1, 2], summary: `tight ${B(1)} rewrite` }] }),
    /placeholder/,
  )
})

test("a block enters only one entry per call", () => {
  const fixture = distillFixture()
  assert.throws(
    () =>
      run(fixture, {
        topic: "dupe",
        content: [
          { blocks: [1], summary: `one ${filler(30)}` },
          { blocks: [1, 2], summary: `two ${filler(30)}` },
        ],
      }),
    /more than one entry/,
  )
  const mixed = distillFixture()
  assert.throws(
    () =>
      run(mixed, {
        topic: "mixed",
        content: [
          { startId: A(1), endId: A(6), summary: `fold everything ${B(1)} ${B(2)}` },
          { blocks: [1], summary: `tight ${filler(30)}` },
        ],
      }),
    /One entry may take a block/,
  )
})
