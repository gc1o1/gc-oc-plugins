// Salvage + dead-turn recovery: a context-zip call the model wrote as TEXT is
// stripped from the visible reply (no spillout) AND replayed as the REAL tool
// call it meant to be; anything foreign stays strictly stripped and an emptied
// turn is reported so index.ts can re-prompt. Call-syntax tags are assembled
// from fragments here (see the note in tests/context-zip-leak-guard.test.ts).
import { test } from "node:test"
import assert from "node:assert/strict"
import type { LanguageModelV3, LanguageModelV3StreamPart } from "@ai-sdk/provider"

import { salvageFrom, isDeadTurn, isIntentionalSilence, SALVAGE_COMPRESS, SALVAGE_RETRIEVE } from "../src/core/salvage.ts"
import { wrapLanguageModel } from "../src/core/languagewrap.ts"
import { scrubWireBody } from "../src/core/httpwrap.ts"

const open = (name: string): string => "<" + name + ">"
const close = (name: string): string => "<" + "/" + name + ">"

const BATCH = JSON.stringify({
  topic: "b3 notes",
  content: [{ startId: "@1@", endId: "@2@", summary: "fold research into block 3" }],
})
const LEAK_TEXT = "Let me write it.\n\n" + BATCH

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

function fakeEvents(): { events: { strip?: (d: { salvaged: boolean }) => void; emptyTurn?: (k: string) => void }; strips: { salvaged: boolean }[]; empties: string[] } {
  const strips: { salvaged: boolean }[] = []
  const empties: string[] = []
  return {
    events: {
      strip: (d) => void strips.push(d),
      emptyTurn: (k) => void empties.push(k),
    },
    strips,
    empties,
  }
}

const sse = (...bodies: Record<string, unknown>[]): string =>
  bodies.map((body) => "data: " + JSON.stringify(body)).join("\n\n")
const parseSse = (text: string): Record<string, any>[] =>
  text.split("\n\n").map((frame) => JSON.parse(frame.replace(/^data: /, "")))

// ---------- salvageFrom ----------

test("a compress batch written as text is salvageable", () => {
  const salvaged = salvageFrom(LEAK_TEXT)
  assert.ok(salvaged)
  assert.equal(salvaged.tool, SALVAGE_COMPRESS)
  const args = JSON.parse(salvaged.input)
  assert.equal(args.topic, "b3 notes")
  assert.equal(args.content[0].startId, "@1@")
  assert.equal(args.content[0].summary, "fold research into block 3")
})

test("a bare entry with one boundary is salvageable", () => {
  const salvaged = salvageFrom('{"messageId": "m1", "summary": "s"}')
  assert.ok(salvaged)
  assert.equal(salvaged.tool, SALVAGE_COMPRESS)
  assert.equal(JSON.parse(salvaged.input).content[0].messageId, "m1")
})

test("an envelope call with named parameters is salvageable", () => {
  const text =
    open("invoke=compress") +
    open("parameter=topic") + "t1" + close("parameter") +
    open("parameter=content") + BATCH + close("parameter") +
    close("invoke")
  const salvaged = salvageFrom(text)
  assert.ok(salvaged)
  assert.equal(salvaged.tool, SALVAGE_COMPRESS)
  // The embedded batch JSON is the earlier shape and defines the call: its
  // own topic and boundaries win over the envelope's topic parameter.
  const args = JSON.parse(salvaged.input)
  assert.equal(args.topic, "b3 notes")
  assert.equal(args.content[0].startId, "@1@")
})

test("retrieve leaks are salvageable (envelope and wrapper JSON)", () => {
  const envelope =
    open("invoke=" + SALVAGE_RETRIEVE) +
    open("parameter=id") + "zip-0001" + close("parameter") +
    close("invoke")
  const fromEnvelope = salvageFrom(envelope)
  assert.ok(fromEnvelope)
  assert.equal(fromEnvelope.tool, SALVAGE_RETRIEVE)
  assert.equal(JSON.parse(fromEnvelope.input).id, "zip-0001")
  const fromWrapper = salvageFrom('{"name": "context_retrieve", "arguments": {"id": "zip-0001"}}')
  assert.ok(fromWrapper)
  assert.equal(fromWrapper.tool, SALVAGE_RETRIEVE)
})

test("restore leaks are salvageable (wrapper JSON, envelope, block token)", () => {
  const fromWrapper = salvageFrom('{"name": "context_retrieve", "arguments": {"restore": 2, "mode": "file"}}')
  assert.ok(fromWrapper)
  assert.equal(fromWrapper.tool, SALVAGE_RETRIEVE)
  assert.deepEqual(JSON.parse(fromWrapper.input), { restore: 2, mode: "file" })

  const envelope =
    open("invoke=" + SALVAGE_RETRIEVE) +
    open("parameter=restore") + "@b2@" + close("parameter") +
    open("parameter=mode") + "context" + close("parameter") +
    close("invoke")
  const fromEnvelope = salvageFrom(envelope)
  assert.ok(fromEnvelope)
  assert.deepEqual(JSON.parse(fromEnvelope.input), { restore: 2, mode: "context" })

  const bareToken = salvageFrom(
    open("invoke=" + SALVAGE_RETRIEVE) + open("parameter=restore") + "3" + close("parameter") + close("invoke"),
  )
  assert.ok(bareToken)
  assert.deepEqual(JSON.parse(bareToken.input), { restore: 3 })
})

test("invalid or ambiguous restore leaks stay strictly stripped", () => {
  assert.equal(salvageFrom('{"name": "context_retrieve", "arguments": {"restore": 0}}'), undefined)
  assert.equal(salvageFrom('{"name": "context_retrieve", "arguments": {"restore": "x"}}'), undefined)
  assert.equal(salvageFrom('{"name": "context_retrieve", "arguments": {"restore": 2, "id": "zip-0001"}}'), undefined)
  assert.equal(salvageFrom('{"name": "context_retrieve", "arguments": {"restore": 2, "mode": "elsewhere"}}'), undefined)
  assert.equal(salvageFrom('{"name": "context_retrieve", "arguments": {"mode": "file"}}'), undefined)
  assert.equal(salvageFrom('{"name": "search", "arguments": {"restore": 2}}'), undefined)
})

test("a foreign wrapper owns its payload: a nested batch is not replayed", () => {
  const text = 'x {"name": "search", "arguments": {"query": ' + BATCH + "}} y"
  assert.equal(salvageFrom(text), undefined)
})

test("a foreign envelope owns its payload: not replayed", () => {
  const text =
    open("invoke=search") +
    open("parameter=content") + BATCH + close("parameter") +
    close("invoke")
  assert.equal(salvageFrom(text), undefined)
})

test("a batch without any boundary target is not salvageable", () => {
  assert.equal(salvageFrom('{"topic": "x", "content": [{"summary": "y"}]}'), undefined)
})

test("empty boundary strings are absent: not salvageable", () => {
  assert.equal(salvageFrom('{"startId": "", "endId": "", "summary": "s"}'), undefined)
})

// ---------- isDeadTurn ----------

test("isDeadTurn: reasoning-only stop is dead; text, tools and other finishes are not", () => {
  assert.equal(isDeadTurn({ type: "assistant", finish: "stop", content: [{ type: "reasoning", text: "mhm" }] }), true)
  assert.equal(isDeadTurn({ type: "assistant", content: [] }), true)
  assert.equal(isDeadTurn({ type: "assistant", finish: "stop", content: [{ type: "text", text: "hi" }] }), false)
  assert.equal(isDeadTurn({ type: "assistant", finish: "stop", content: [{ type: "tool", name: "read" }] }), false)
  assert.equal(isDeadTurn({ type: "assistant", finish: "tool-calls", content: [] }), false)
  assert.equal(isDeadTurn({ type: "user", content: [] }), false)
})

test("isIntentionalSilence: only a fresh matched mark after an answered request blesses the silence", () => {
  const now = 1_000_000
  const dead = { type: "assistant", finish: "stop", content: [] }
  const mark = { messageID: "m-fold", at: now - 60_000 }
  const answered = [
    { id: "m-user", type: "user", content: [{ type: "text", text: "Where is tmp?" }] },
    { id: "m-fold", type: "assistant", content: [{ type: "text", text: "TMPDIR designates the temp directory." }] },
    dead,
  ]
  assert.equal(isIntentionalSilence(answered, mark, now), true, "matched, fresh, answered: silence is correct")
  assert.equal(isIntentionalSilence(answered, undefined, now), false, "no mark: fail toward re-prompting")
  assert.equal(isIntentionalSilence(answered, { messageID: "m-other", at: now - 60_000 }, now), false, "id mismatch")
  assert.equal(isIntentionalSilence(answered, { messageID: "m-fold", at: now - 20 * 60_000 }, now), false, "stale mark")
  assert.equal(isIntentionalSilence(answered, { messageID: "m-fold", at: now + 10 * 60_000 }, now), false, "clock skew")
  const unanswered = [
    { id: "m-user", type: "user", content: [{ type: "text", text: "Where is tmp?" }] },
    { id: "m-fold", type: "assistant", content: [{ type: "tool", name: "compress" }] },
    dead,
  ]
  assert.equal(isIntentionalSilence(unanswered, mark, now), false, "nothing answered yet")
  const far = [
    { id: "m-fold", type: "assistant", content: [{ type: "text", text: "Answer." }] },
    { id: "m-user", type: "user", content: [{ type: "text", text: "Where is tmp?" }] },
    { id: "m-later", type: "assistant", content: [{ type: "reasoning", text: "hm" }] },
    dead,
  ]
  assert.equal(isIntentionalSilence(far, mark, now), false, "the housekeeping call must be the last thing before the silence")
  assert.equal(isIntentionalSilence([], mark, now), false)
  assert.equal(isIntentionalSilence([dead], mark, now), false)
  assert.equal(isIntentionalSilence(answered, { messageID: "m-fold", at: Number.NaN }, now), false)
})

// ---------- languagewrap: replay as a REAL tool call ----------

test("doGenerate: the leak is stripped from text and replayed as one tool call", async () => {
  const { events, strips, empties } = fakeEvents()
  const model = {
    doGenerate: async () => ({
      content: [
        { type: "reasoning", text: "Call the tool." },
        { type: "text", text: LEAK_TEXT },
      ],
      finishReason: "stop",
    }),
  }
  const result = await wrapLanguageModel(asModel(model), events).doGenerate({} as never)
  assert.equal(result.content.length, 3)
  assert.equal((result.content[0] as { text: string }).text, "Call the tool.")
  assert.equal((result.content[1] as { text: string }).text, "Let me write it.")
  const call = result.content[2] as { type: string; toolName: string; input: string }
  assert.equal(call.type, "tool-call")
  assert.equal(call.toolName, SALVAGE_COMPRESS)
  assert.equal(JSON.parse(call.input).topic, "b3 notes")
  assert.deepEqual(strips, [{ salvaged: true }])
  assert.deepEqual(empties, [])
})

test("doGenerate: a foreign leak stays stripped and the empty turn is reported", async () => {
  const { events, strips, empties } = fakeEvents()
  const leak = open("invoke=search") + open("parameter=q") + "x" + close("parameter") + close("invoke")
  const model = {
    doGenerate: async () => ({
      content: [
        { type: "reasoning", text: "One thought." },
        { type: "text", text: leak },
      ],
      finishReason: { unified: "stop", raw: "stop" },
    }),
  }
  const result = await wrapLanguageModel(asModel(model), events).doGenerate({} as never)
  assert.equal(result.content.length, 1, "no replay for foreign calls")
  assert.deepEqual(strips, [{ salvaged: false }])
  assert.deepEqual(empties, ["generate"])
})

test("doStream: the replayed call lands BEFORE finish", async () => {
  const { events, strips, empties } = fakeEvents()
  const parts: LanguageModelV3StreamPart[] = [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t1" },
  ]
  for (let i = 0; i < LEAK_TEXT.length; i += 5) {
    parts.push({ type: "text-delta", id: "t1", delta: LEAK_TEXT.slice(i, i + 5) })
  }
  parts.push({ type: "text-end", id: "t1" }, { type: "finish", usage: {} as never, finishReason: "stop" as never })
  const wrapped = wrapLanguageModel(asModel({ doStream: async () => ({ stream: makeStream(parts) }) }), events)
  const seen = await collect((await wrapped.doStream({} as never)).stream)
  const callIndex = seen.findIndex((part) => part.type === "tool-call")
  assert.ok(callIndex >= 0, "a tool-call part is injected")
  const call = seen[callIndex] as { toolName: string; input: string }
  assert.equal(call.toolName, SALVAGE_COMPRESS)
  assert.equal(JSON.parse(call.input).content[0].startId, "@1@")
  assert.ok(callIndex < seen.findIndex((part) => part.type === "finish"), "before finish")
  assert.deepEqual(strips, [{ salvaged: true }])
  assert.deepEqual(empties, [])
})

// ---------- httpwrap: replay as the REAL wire tool call ----------

test("chat SSE: a leak-only turn gets an injected tool_calls delta", () => {
  const { events, empties } = fakeEvents()
  const rendered = scrubWireBody(
    sse(
      { choices: [{ index: 0, delta: { role: "assistant", content: "" } }] },
      { choices: [{ index: 0, delta: { content: LEAK_TEXT }, finish_reason: "stop" }] },
    ),
    "chat",
    true,
    events,
  )
  const frames = parseSse(rendered)
  const callFrame = frames.find((frame) => frame.choices?.[0]?.delta?.tool_calls)
  assert.ok(callFrame, "the injected tool_calls frame exists")
  const toolCall = callFrame.choices[0].delta.tool_calls[0]
  assert.equal(toolCall.type, "function")
  assert.equal(toolCall.function.name, SALVAGE_COMPRESS)
  assert.equal(JSON.parse(toolCall.function.arguments).topic, "b3 notes")
  assert.equal(callFrame.choices[0].finish_reason, "tool_calls")
  assert.deepEqual(empties, [])
})

test("chat SSE: a foreign leak is NOT replayed and the empty turn is reported", () => {
  const { events, empties } = fakeEvents()
  const leak = open("invoke=search") + open("parameter=q") + "x" + close("parameter") + close("invoke")
  const rendered = scrubWireBody(
    sse({ choices: [{ index: 0, delta: { content: leak }, finish_reason: "stop" }] }),
    "chat",
    true,
    events,
  )
  const frames = parseSse(rendered)
  assert.equal(frames.length, 1)
  assert.ok(!frames[0].choices[0].delta.tool_calls, "no injection for foreign calls")
  assert.deepEqual(empties, ["chat"])
})

test("chat SSE: surviving prose stays AND the leaked call is still replayed", () => {
  const { events, empties } = fakeEvents()
  const rendered = scrubWireBody(
    sse(
      { choices: [{ index: 0, delta: { content: "All done:\n\n" + BATCH }, finish_reason: "stop" }] },
    ),
    "chat",
    true,
    events,
  )
  const frames = parseSse(rendered)
  assert.equal((frames[0].choices[0].delta.content as string).trimEnd(), "All done:")
  assert.equal(frames[0].choices[0].delta.tool_calls[0].function.name, SALVAGE_COMPRESS)
  assert.deepEqual(empties, [])
})

test("chat JSON: a leak-only body gets message.tool_calls", () => {
  const out = JSON.parse(
    scrubWireBody(JSON.stringify({ choices: [{ message: { role: "assistant", content: LEAK_TEXT } }] }), "chat", false),
  )
  const toolCall = out.choices[0].message.tool_calls[0]
  assert.equal(toolCall.function.name, SALVAGE_COMPRESS)
  assert.equal(out.choices[0].message.content, "Let me write it.")
})

test("messages JSON: a leak-only body gets a tool_use content block", () => {
  const body = { type: "message", role: "assistant", content: [{ type: "text", text: BATCH }] }
  const out = JSON.parse(scrubWireBody(JSON.stringify(body), "messages", false))
  assert.equal(out.content.length, 2)
  assert.equal(out.content[1].type, "tool_use")
  assert.equal(out.content[1].name, SALVAGE_COMPRESS)
  assert.equal(out.content[1].input.topic, "b3 notes")
})

test("gemini JSON: a leak-only candidate gets a functionCall part", () => {
  const body = { candidates: [{ index: 0, content: { parts: [{ text: BATCH }] } }] }
  const out = JSON.parse(scrubWireBody(JSON.stringify(body), "gemini", false))
  assert.equal(out.candidates[0].content.parts.length, 2)
  assert.equal(out.candidates[0].content.parts[1].functionCall.name, SALVAGE_COMPRESS)
})

test("responses JSON: a leak-only body gets a function_call output item", () => {
  const body = { output: [{ type: "output_text", text: BATCH, annotations: [] }] }
  const out = JSON.parse(scrubWireBody(JSON.stringify(body), "responses", false))
  assert.equal(out.output.length, 2)
  assert.equal(out.output[1].type, "function_call")
  assert.equal(out.output[1].name, SALVAGE_COMPRESS)
  assert.equal(JSON.parse(out.output[1].arguments).topic, "b3 notes")
})

test("strip events carry the cut detail used by the breadcrumb", async () => {
  const details: Array<{ cuts: Array<{ at: number; size: number }>; tail: boolean }> = []
  const events = {
    strip: (_data: { salvaged: boolean }, detail: { cuts: Array<{ at: number; size: number }>; tail: boolean }) =>
      void details.push(detail),
  }
  const model = {
    doGenerate: async () => ({
      content: [{ type: "text", text: LEAK_TEXT }],
      finishReason: "stop",
    }),
  }
  await wrapLanguageModel(asModel(model), events).doGenerate({} as never)
  assert.equal(details.length, 1)
  assert.equal(details[0].cuts.length, 1)
  assert.equal(details[0].tail, false)
})

test("responses SSE: the replay arrives as added/delta/done/done-item frames", () => {
  const rendered = scrubWireBody(
    sse({ type: "response.output_text.delta", item_id: "i1", output_index: 0, delta: BATCH }),
    "responses",
    true,
  )
  const frames = parseSse(rendered)
  const types = frames.map((frame) => frame.type)
  assert.deepEqual(types.slice(1), [
    "response.output_item.added",
    "response.function_call_arguments.delta",
    "response.function_call_arguments.done",
    "response.output_item.done",
  ])
  assert.equal(frames[1].item.name, SALVAGE_COMPRESS)
  assert.equal(JSON.parse(frames[3].arguments).topic, "b3 notes")
})

test("doGenerate: a restore written as text is replayed as a real tool call", async () => {
  const { events, strips, empties } = fakeEvents()
  const leak =
    open("invoke=" + SALVAGE_RETRIEVE) +
    open("parameter=restore") + "2" + close("parameter") +
    open("parameter=mode") + "file" + close("parameter") +
    close("invoke")
  const model = {
    doGenerate: async () => ({
      content: [
        { type: "reasoning", text: "Restore it." },
        { type: "text", text: "Working.\n\n" + leak },
      ],
      finishReason: "stop",
    }),
  }
  const result = await wrapLanguageModel(asModel(model), events).doGenerate({} as never)
  assert.equal((result.content[0] as { text: string }).text, "Restore it.")
  assert.equal((result.content[1] as { text: string }).text, "Working.")
  const call = result.content[2] as { type: string; toolName: string; input: string }
  assert.equal(call.type, "tool-call")
  assert.equal(call.toolName, SALVAGE_RETRIEVE)
  assert.deepEqual(JSON.parse(call.input), { restore: 2, mode: "file" })
  assert.deepEqual(strips, [{ salvaged: true }])
  assert.deepEqual(empties, [])
})
