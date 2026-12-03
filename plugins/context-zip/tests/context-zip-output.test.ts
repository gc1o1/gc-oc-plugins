import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { scrubOutput, scrubOutputInfo, OutputBuffer } from "../src/core/outputguard.ts"
import { guardHttpResponse, scrubWireBody } from "../src/core/httpwrap.ts"
import { wrapLanguageModel } from "../src/core/languagewrap.ts"
import type { LanguageModelV3, LanguageModelV3StreamPart } from "@ai-sdk/provider"

const open = (name: string) => "<" + name + ">"
const close = (name: string) => "<" + "/" + name + ">"
const ref = "@" + "123@"
const call = open("tool_call") + open("function=compress") + open("parameter=topic") + "secret topic" + close("parameter") + open("parameter=content") + '[{"summary":"secret summary"}]' + close("parameter") + close("function") + close("tool_call")
const reminder = open("context-zip-reminder") + "\nsecret prompt\n" + close("context-zip-reminder")
const sse = (body: unknown) => "data: " + JSON.stringify(body) + "\n\n"
const parseSSE = (text: string) => text.split("\n\n").flatMap((frame) => {
  const data = frame.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n")
  return data && data !== "[DONE]" ? [JSON.parse(data)] : []
})

test("the canvas session's call shape is withheld, including its payload", () => {
  const text = readFileSync(new URL("./fixtures/leaked-call.txt", import.meta.url), "utf8")
  assert.equal(scrubOutput(text), "")
})

for (const [name, text] of [
  ["XML call", call],
  ["hidden prompt", reminder],
  ["inline quote", "`" + reminder + "`"],
  ["fenced quote", "```text\n" + reminder + "\n```"],
  ["mixed fenced code", "```ts\nconst x = 1;\n" + call + "\n```"],
  ["multiline opener", open("context-zip-reminder\nfoo=bar") + "secret prompt" + close("context-zip-reminder")],
  ["unclosed prompt", open("context-zip-reminder") + "\nsecret prompt"],
  ["unclosed call", open("function=compress") + "secret summary"],
  ["namespaced call", open("antml:invoke name=compress") + "secret summary" + close("antml:invoke")],
  ["case insensitive", open("TOOL_CALL") + "secret summary" + close("TOOL_CALL")],
] as const) {
  test(`strict output filtering has no Markdown quote exemption: ${name}`, () => {
    const cleaned = scrubOutput(text)
    assert.ok(!cleaned.includes("secret"), cleaned)
    assert.ok(!cleaned.includes("compress"), cleaned)
    assert.ok(!cleaned.includes("reminder"), cleaned)
    const buffer = new OutputBuffer()
    for (const char of text) assert.equal(buffer.push(char), "", "nothing is released before validation")
    assert.equal(buffer.flush(), cleaned)
  })
}

test("partial openers are reserved at the end; quoted reference tags survive in code", () => {
  for (const tail of ["<fun", "<function=comp", "<context-zip-rem", "<tool_call", "<antml:invoke"])
    assert.equal(scrubOutput("safe " + tail), "safe")
  assert.equal(scrubOutput("before `" + ref + "` after " + ref), "before `" + ref + "` after")
})

test("ordinary code, prose, links, XML and JSON are preserved", () => {
  const text = 'Before\n```ts\nconst data = {"content": [1, 2]};\n```\n<x>hello</x>\nhttps://example.com\n2 < 3'
  assert.equal(scrubOutput(text), text)
})

test("a distinctive raw compression JSON payload is withheld", () => {
  assert.equal(scrubOutput('Done.\n{"topic":"private", "content":[{"summary":"private"}]}'), "Done.")
  assert.equal(scrubOutput('Done.\n{"messageId":"x", "summary":"private"}'), "Done.")
})

test("an excised call object takes only itself: the tail of the reply survives", () => {
  const text = 'Done.\n{"messageId":"x", "summary":"private"}\nAfter the example, prose continues.'
  assert.equal(scrubOutput(text), "Done.\n\nAfter the example, prose continues.")
  const two = 'a {"messageId":"x", "summary":"1"} mid {"messageId":"y", "summary":"2"} z'
  assert.equal(scrubOutput(two), "a  mid  z")
})

test("an interrupted call object is bounded to its paragraph, never the remainder", () => {
  assert.equal(scrubOutput('Before {"messageId":"x", "summary":"trunc'), "Before")
  assert.equal(
    scrubOutput('Before {"messageId":"x", "summary":"trunc\n\nAfter the break, prose continues.'),
    "Before\n\nAfter the break, prose continues.",
  )
})

test("cut positions and sizes are reported, with a flag for the interrupted fragment", () => {
  const obj = '{"messageId":"x", "summary":"1"}'
  const info = scrubOutputInfo("a " + obj + " b")
  assert.deepEqual(info.cuts, [{ at: 2, size: obj.length }])
  assert.equal(info.tail, false)
  const truncated = '{"messageId":"x", "summary":"1"'
  const interrupted = scrubOutputInfo("a " + truncated)
  assert.equal(interrupted.tail, true)
  assert.deepEqual(interrupted.cuts, [{ at: 2, size: truncated.length }])
  assert.equal(interrupted.text, "a")
  const tagged = "a " + call + " b"
  const envelope = scrubOutputInfo(tagged)
  assert.deepEqual(envelope.cuts, [{ at: 2, size: call.length }])
  assert.equal(envelope.tail, false)
})

test("native Chat SSE scrubs the entire text across frames, never real tool arguments", () => {
  const tool = { index: 0, id: "c1", type: "function", function: { name: "compress", arguments: JSON.stringify({ topic: reminder, content: [] }) } }
  const frames = [
    ...Array.from("Before\n" + call + "\nAfter").map((content) => ({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })),
    { choices: [{ index: 0, delta: { tool_calls: [tool] }, finish_reason: "tool_calls" }] },
    { choices: [], usage: { prompt_tokens: 123, completion_tokens: 456 } },
  ]
  const result = scrubWireBody(frames.map(sse).join("") + "data: [DONE]\n\n", "chat", true)
  const parsed = parseSSE(result)
  const text = parsed.map((p) => p.choices?.[0]?.delta?.content ?? "").join("")
  assert.equal(text, "Before\n\nAfter")
  assert.deepEqual(parsed.at(-2).choices[0].delta.tool_calls, [tool])
  assert.deepEqual(parsed.at(-1).usage, { prompt_tokens: 123, completion_tokens: 456 })
  assert.ok(result.endsWith("data: [DONE]\n\n"))
})

test("chat reasoning fields and details cannot bypass the native text guard", () => {
  const frames = [0, 1].map((i) => ({ choices: [{ delta: {
    reasoning_content: [open("tool_call"), "secret" + close("tool_call")][i],
    reasoning_details: [{ type: "reasoning.text", index: 0, text: [open("tool_call"), "secret" + close("tool_call")][i] }],
  } }] }))
  const parsed = parseSSE(scrubWireBody(frames.map(sse).join(""), "chat", true))
  for (const part of parsed) {
    assert.equal(part.choices[0].delta.reasoning_content, "")
    assert.equal(part.choices[0].delta.reasoning_details[0].text, "")
  }
})

test("signed thinking is never silently rewritten with an invalid signature", () => {
  const body = { content: [{ type: "thinking", thinking: reminder, signature: "opaque" }] }
  assert.throws(() => scrubWireBody(JSON.stringify(body), "messages", false), /signed reasoning/)
  body.content[0].thinking = "ordinary thinking"
  assert.deepEqual(JSON.parse(scrubWireBody(JSON.stringify(body), "messages", false)), body)
})

test("chat refusals share the text channel, including split envelopes", () => {
  const frames = [
    { choices: [{ delta: { content: open("tool_call") } }] },
    { choices: [{ delta: { refusal: "secret summary" + close("tool_call") } }] },
  ]
  const parsed = parseSSE(scrubWireBody(frames.map(sse).join(""), "chat", true))
  assert.equal(parsed[0].choices[0].delta.content, "")
  assert.equal(parsed[1].choices[0].delta.refusal, "")
})

test("Anthropic SSE joins block starts/deltas without touching tool JSON or signatures", () => {
  const frames = [
    { type: "content_block_start", index: 0, content_block: { type: "text", text: open("context-zip-reminder") } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "secret prompt" + close("context-zip-reminder") } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: call } },
    { type: "content_block_delta", index: 2, delta: { type: "signature_delta", signature: "opaque" } },
    { type: "message_stop" },
  ]
  const parsed = parseSSE(scrubWireBody(frames.map(sse).join(""), "messages", true))
  assert.equal(parsed[0].content_block.text, "")
  assert.equal(parsed[1].delta.text, "")
  assert.deepEqual(parsed.slice(2), frames.slice(2))
})

test("Responses deltas AND completed snapshots are scrubbed", () => {
  const frames = [
    { type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: open("tool_call") },
    { type: "response.output_text.delta", item_id: "m1", content_index: 0, delta: "secret summary" + close("tool_call") },
    { type: "response.output_text.done", item_id: "m1", content_index: 0, text: call },
    { type: "response.completed", response: { output: [{ type: "message", content: [{ type: "output_text", text: reminder }] }, { type: "function_call", arguments: call }], usage: { total_tokens: 42 } } },
  ]
  const parsed = parseSSE(scrubWireBody(frames.map(sse).join(""), "responses", true))
  assert.equal(parsed[0].delta, "")
  assert.equal(parsed[1].delta, "")
  assert.equal(parsed[2].text, "")
  assert.equal(parsed[3].response.output[0].content[0].text, "")
  assert.deepEqual(parsed[3].response.output[1], frames[3].response!.output[1])
  assert.deepEqual(parsed[3].response.usage, { total_tokens: 42 })
})

test("Gemini SSE joins text while preserving function calls", () => {
  const frames = [open("tool_call"), "secret summary" + close("tool_call")].map((text) => ({ candidates: [{ index: 0, content: { parts: [{ text }, { functionCall: { name: "compress", args: { topic: reminder } } }] } }] }))
  const parsed = parseSSE(scrubWireBody(frames.map(sse).join(""), "gemini", true))
  assert.equal(parsed[0].candidates[0].content.parts[0].text, "")
  assert.equal(parsed[1].candidates[0].content.parts[0].text, "")
  assert.deepEqual(parsed[0].candidates[0].content.parts[1], frames[0].candidates[0].content.parts[1])
})

for (const [protocol, body, get] of [
  ["chat", { choices: [{ message: { content: call }, finish_reason: "stop" }] }, (b: any) => b.choices[0].message.content],
  ["messages", { content: [{ type: "text", text: call }, { type: "tool_use", input: { text: call } }] }, (b: any) => b.content[0].text],
  ["responses", { output: [{ type: "message", content: [{ type: "output_text", text: call }] }] }, (b: any) => b.output[0].content[0].text],
  ["gemini", { candidates: [{ content: { parts: [{ text: call }] } }] }, (b: any) => b.candidates[0].content.parts[0].text],
] as const) {
  test(`${protocol}: nonstreaming JSON is protected too`, () => {
    assert.equal(get(JSON.parse(scrubWireBody(JSON.stringify(body), protocol, false))), "")
  })
}

test("SSE framing accepts CRLF, BOM, comments, event IDs and multiline data", () => {
  const text = '\uFEFF: keepalive\r\nid: 17\r\nevent: message\r\ndata: {"choices":\r\ndata: [{"delta":{"content":' + JSON.stringify(call) + '}}]}\r\n\r\ndata: [DONE]\r\n\r\n'
  const out = scrubWireBody(text, "chat", true)
  assert.equal(parseSSE(out)[0].choices[0].delta.content, "")
  assert.ok(out.includes("id: 17\nevent: message"))
  assert.ok(out.includes(": keepalive"))
})

test("HTTP filtering is UTF-8/network-chunk invariant and removes stale body headers", async () => {
  const data = sse({ choices: [{ delta: { content: "Hello 🌍\n" + reminder + "\nBye" } }] }) + "data: [DONE]\n\n"
  const bytes = new TextEncoder().encode(data)
  for (const size of [1, 2, 7, 1024]) {
    let at = 0
    const response = new Response(new ReadableStream({ pull(c) {
      if (at === bytes.length) return c.close()
      c.enqueue(bytes.slice(at, at + size)); at = Math.min(at + size, bytes.length)
    } }), { headers: { "content-type": "text/event-stream", "content-length": "999", "content-encoding": "gzip", "x-request-id": "keep" } })
    const guarded = await guardHttpResponse(response, "https://example.com/v1/chat/completions")
    assert.equal(parseSSE(await guarded.text())[0].choices[0].delta.content, "Hello 🌍\n\nBye")
    assert.equal(guarded.headers.get("content-length"), null)
    assert.equal(guarded.headers.get("content-encoding"), null)
    assert.equal(guarded.headers.get("x-request-id"), "keep")
  }
})

test("malformed native payloads and unknown transports fail closed, not raw", async () => {
  const url = "https://example.com/v1/chat/completions"
  await assert.rejects(guardHttpResponse(new Response("data: {bad\n\n", { headers: { "content-type": "text/event-stream" } }), url), /withheld/)
  await assert.rejects(guardHttpResponse(new Response(call, { headers: { "content-type": "text/plain" } }), url), /unsupported/)
  await assert.rejects(guardHttpResponse(new Response(call), "https://example.com/unknown"), /unsupported/)
  const error = new Response("provider error", { status: 429 })
  assert.equal(await guardHttpResponse(error, url), error)
})

test("output buffer limits fail closed", () => {
  const buffer = new OutputBuffer()
  assert.throws(() => buffer.push("x".repeat(8 * 1024 * 1024 + 1)), /safety limit/)
})

test("AI SDK generate joins split envelopes and preserves class getters/private receivers", async () => {
  class Model {
    #name = "private-model"
    get modelId() { return this.#name }
    async doGenerate() { return { content: [{ type: "text", text: "<tool_" }, { type: "text", text: "call>secret" + close("tool_call") }] } }
  }
  const model = wrapLanguageModel(new Model() as unknown as LanguageModelV3)
  assert.equal(model.modelId, "private-model")
  assert.deepEqual((await model.doGenerate({} as never)).content, [])
})

test("AI SDK streams release no text/reasoning until validation, preserving structural calls", async () => {
  const parts: LanguageModelV3StreamPart[] = [
    { type: "text-start", id: "t" },
    { type: "text-delta", id: "t", delta: open("context-zip-reminder") + "\n" },
    { type: "reasoning-start", id: "r" },
    { type: "reasoning-delta", id: "r", delta: "safe thought" },
    { type: "text-delta", id: "t", delta: "secret prompt\n" + close("context-zip-reminder") },
    { type: "tool-call", toolCallId: "c", toolName: "compress", input: call },
    { type: "reasoning-end", id: "r" },
    { type: "text-end", id: "t" },
  ]
  const wrapped = wrapLanguageModel({ doStream: async () => ({ stream: new ReadableStream({ start(c) { parts.forEach((p) => c.enqueue(p)); c.close() } }) }) } as unknown as LanguageModelV3)
  const reader = (await wrapped.doStream({} as never)).stream.getReader()
  const seen: LanguageModelV3StreamPart[] = []
  for (;;) { const { done, value } = await reader.read(); if (done) break; seen.push(value) }
  assert.ok(!seen.some((p) => p.type === "text-delta"))
  assert.deepEqual(seen.find((p) => p.type === "tool-call"), parts[5])
  assert.equal(seen.filter((p) => p.type === "reasoning-delta").map((p) => p.delta).join(""), "safe thought")
})
