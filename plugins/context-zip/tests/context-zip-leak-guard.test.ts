// Regression guards for tool-call XML spilling into visible output: literal
// call-syntax close tags inside parameter text mis-carve the call at parse
// time and the remainder is rendered as raw text. Call-syntax tags are
// assembled from fragments here — literal close tags in source have proven
// unreliable (see the note in src/view/strip.ts).
import { test } from "node:test"
import assert from "node:assert/strict"
import type { LanguageModelV3, LanguageModelV3StreamPart } from "@ai-sdk/provider"

import { StreamScrub, scrubResidue } from "../src/view/strip.ts"
import { wrapLanguageModel } from "../src/core/languagewrap.ts"
import { baseConfig } from "../src/config.ts"
import { buildRequestView, type PipelineInput } from "../src/view/pipeline.ts"
import { newSessionData } from "../src/store/state.ts"
import type { Message } from "../src/core/messages.ts"
import { SYSTEM_PROMPT_TEXT, TOOL_USAGE_GUIDE } from "../src/prompts.ts"

const open = (name: string): string => "<" + name + ">"
const close = (name: string): string => "<" + "/" + name + ">"

// The exact shape reported from a live session: a fence whose opening line
// starts a function= call, paired parameter blocks, and an invoke closer tail.
const REPORTED_LEAK = [
  "```" + open("function=compress") + open("parameter=topic") + "Ctrl+O menu research" + close("parameter"),
  open("parameter=content") +
    '[{"startId": "@1@", "endId": "@5@", "summary": "User asked how the menu picks sessions."}]' +
    close("parameter"),
  close("invoke"),
  "```",
].join("\n")

test("the reported mixed-convention leak is removed whole", () => {
  const text = "Done.\n" + REPORTED_LEAK + "\nAfter."
  const out = scrubResidue(text)
  assert.ok(!out.includes("function=compress"))
  assert.ok(!out.includes(close("parameter")))
  assert.ok(!out.includes(close("invoke")))
  assert.ok(out.includes("Done."))
  assert.ok(out.includes("After."))
})

test("an unfenced call fragment goes away with its payload", () => {
  const text =
    "Calling now:\n" + open("function=compress") + open("parameter=content") + '[{"a": 1}]' + close("parameter") + close("invoke")
  assert.equal(scrubResidue(text), "Calling now:")
})

test("a truncated call at end of text dies with its payload", () => {
  assert.equal(scrubResidue("Hold\n" + open("parameter=content") + '[{"a": 1}'), "Hold")
})

test("id-glued close-tag tails (issue #555 family) are stripped at the end", () => {
  assert.equal(scrubResidue("answer\nm0001" + close("parameter")), "answer")
  assert.equal(scrubResidue("answer\nm0001" + close("invoke")), "answer")
  assert.equal(scrubResidue("answer\nm0001" + close("function")), "answer")
})

test("stray closers mid-prose go, the prose stays", () => {
  const out = scrubResidue("check\n" + close("invoke") + "\nmore")
  assert.ok(!out.includes(close("invoke")))
  assert.ok(out.includes("check"))
  assert.ok(out.includes("more"))
})

test("quoted examples survive: fenced prose mixed with a call, and inline tags", () => {
  const fence = [
    "```",
    "example:",
    open("function=compress") + open("parameter=t") + "x" + close("parameter") + close("function"),
    "end",
    "```",
  ].join("\n")
  const text = fence + "\nand `" + open("parameter") + "` inline"
  const out = scrubResidue(text)
  assert.ok(out.includes("example:"))
  assert.ok(out.includes("end"))
  assert.ok(out.includes("`" + open("parameter") + "`"))
})

test("bare mention words in prose are not cut (only call-shaped openers are)", () => {
  const out = scrubResidue("the " + open("parameter") + " word and more prose")
  assert.ok(out.includes("the  word and more prose"))
})

const CORPUS: [string, string][] = [
  ["plain prose", "alpha beta\ngamma delta\ntrailing epsilon\n"],
  ["reported leak", "Before.\n" + REPORTED_LEAK + "\nAfter.\n"],
  ["unfenced fragment", "Start line\n" + open("function=compress") + open("parameter=topic") + "x" + close("parameter") + close("invoke") + "\n"],
  ["fenced quote", "lead\n```\ncode with " + open("invoke") + " inside\n```\ntail\n"],
  ["split-tag stress", "word " + open("parameter=name") + "value" + close("parameter") + " word\n"],
  ["id tail", "answer\nm0001" + close("parameter") + "\n"],
]

for (const [name, text] of CORPUS) {
  test(`stream scrub is chunk-invariant and matches the full-text scrub: ${name}`, () => {
    const reference = scrubResidue(text).trimEnd()
    for (const size of [1, 2, 3, 7, 16, 64, 4096]) {
      const scrub = new StreamScrub()
      let out = ""
      for (let i = 0; i < text.length; i += size) out += scrub.push(text.slice(i, i + size))
      out += scrub.flush()
      assert.equal(out.trimEnd(), reference, `chunk size ${size}`)
    }
  })
}

test("the stream scrub never emits call syntax for leaks", () => {
  for (const text of ["Before.\n" + REPORTED_LEAK + "\nAfter.\n", "x\n" + open("parameter=content") + "[{"]) {
    const scrub = new StreamScrub()
    let emitted = ""
    for (let i = 0; i < text.length; i += 3) emitted += scrub.push(text.slice(i, i + 3))
    emitted += scrub.flush()
    assert.ok(!emitted.includes("function=compress"))
    assert.ok(!emitted.includes(open("parameter=content")))
    assert.ok(!emitted.includes(close("invoke")))
  }
})

test("the prompt carries the anti-echo and delimiter-safety rules", () => {
  assert.ok(SYSTEM_PROMPT_TEXT.includes("re-issue it as a real tool call"))
  assert.ok(TOOL_USAGE_GUIDE.includes("DELIMITER SAFETY"))
})

// ---------- output-side wrapper (languagewrap) ----------

const asModel = (model: unknown): LanguageModelV3 => model as LanguageModelV3

function makeStream(parts: LanguageModelV3StreamPart[]): ReadableStream<LanguageModelV3StreamPart> {
  return new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) {
      for (const part of parts) controller.enqueue(part)
      controller.close()
    },
  })
}

async function collect(stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> {
  const out: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return out
    out.push(value)
  }
}

test("doGenerate: text scrubbed, tool parts untouched, a leaked OWN call is replayed", async () => {
  const model = {
    doGenerate: async () => ({
      content: [
        { type: "text", text: REPORTED_LEAK },
        { type: "text", text: "kept " + open("function=x") + close("invoke") },
        { type: "tool-call", toolCallId: "c1", toolName: "read", input: { path: "a.ts" } },
      ],
    }),
  }
  const wrapped = wrapLanguageModel(asModel(model))
  const result = await wrapped.doGenerate({} as never)
  // "kept" survives with its foreign fragment stripped, the read call is
  // untouched, and REPORTED_LEAK's compress call is REPLAYED as a real one.
  assert.equal(result.content.length, 3)
  assert.equal((result.content[0] as { text: string }).text, "kept")
  assert.equal(result.content[1].type, "tool-call")
  assert.equal((result.content[1] as { toolName: string }).toolName, "read")
  assert.equal(result.content[2].type, "tool-call")
  assert.equal((result.content[2] as { toolName: string }).toolName, "compress")
})

test("doStream: deltas scrubbed, tail flushed before the section end, finish preserved", async () => {
  const full = "safe line\n" + REPORTED_LEAK + "\nfinal line\n"
  const parts: LanguageModelV3StreamPart[] = [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t1" },
  ]
  for (let i = 0; i < full.length; i += 5) parts.push({ type: "text-delta", id: "t1", delta: full.slice(i, i + 5) })
  parts.push({ type: "text-end", id: "t1" }, { type: "finish", usage: {} as never, finishReason: "stop" as never })
  const wrapped = wrapLanguageModel(
    asModel({ doStream: async () => ({ stream: makeStream(parts) }) }),
  )
  const result = await wrapped.doStream({} as never)
  const seen = await collect(result.stream)
  const text = seen
    .filter((p): p is Extract<LanguageModelV3StreamPart, { type: "text-delta" }> => p.type === "text-delta")
    .map((p) => p.delta)
    .join("")
  assert.equal(text.trimEnd(), scrubResidue(full).trimEnd())
  assert.ok(!text.includes("function=compress"))
  const endIndex = seen.findIndex((p) => p.type === "text-end")
  const lastDelta = seen.map((p) => p.type).lastIndexOf("text-delta")
  assert.ok(endIndex > lastDelta, "the flushed tail lands before the section end")
  assert.ok(seen.some((p) => p.type === "finish"))
})

test("doStream: a truncated stream flushes and drops the call fragment", async () => {
  const parts: LanguageModelV3StreamPart[] = [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "Hold\n" },
    { type: "text-delta", id: "t1", delta: open("parameter=content") + '[{"' },
  ]
  const wrapped = wrapLanguageModel(asModel({ doStream: async () => ({ stream: makeStream(parts) }) }))
  const result = await wrapped.doStream({} as never)
  const seen = await collect(result.stream)
  const text = seen
    .filter((p): p is Extract<LanguageModelV3StreamPart, { type: "text-delta" }> => p.type === "text-delta")
    .map((p) => p.delta)
    .join("")
  assert.equal(text.trimEnd(), "Hold")
})

test("wrapping fails open: model errors propagate untouched", async () => {
  const wrapped = wrapLanguageModel(
    asModel({
      doGenerate: async () => {
        throw new Error("boom")
      },
      doStream: async () => {
        throw new Error("boom")
      },
    }),
  )
  await assert.rejects(() => Promise.resolve(wrapped.doGenerate({} as never)), /boom/)
  await assert.rejects(() => Promise.resolve(wrapped.doStream({} as never)), /boom/)
})

// ---------- request-view gate ----------

function pipelineInput(messages: Message[]): PipelineInput {
  return {
    sessionId: "s1",
    system: ["host system"],
    config: baseConfig(),
    state: newSessionData("s1"),
    modelKey: "prov/model",
    modelContextLimit: 200000,
    isSubAgent: false,
    kind: "context",
    messages,
  }
}

test("a quoted leak in user text survives; the model's echo is scrubbed", () => {
  const messages: Message[] = [
    { id: "u1", role: "user", content: [{ type: "text", text: "report:\n" + REPORTED_LEAK }] },
    { id: "a1", role: "assistant", content: [{ type: "text", text: REPORTED_LEAK }] },
  ]
  const out = buildRequestView(pipelineInput(messages))
  const u1 = out.messages.find((m) => m.id === "u1")!
  const a1 = out.messages.find((m) => m.id === "a1")!
  assert.ok((u1.content[0] as { text: string }).text.includes("function=compress"), "user quote is ground truth")
  assert.equal((a1.content[0] as { text: string }).text, "", "assistant echo is scrubbed")
})
