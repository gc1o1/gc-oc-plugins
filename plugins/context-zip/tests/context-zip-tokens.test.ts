import { test } from "node:test"
import assert from "node:assert/strict"
import {
  COMPACTED_OUTPUT_NOTE,
  measureMessageTokens,
  measureMessagesTokens,
  measureTokens,
  roughTokens,
  payloadTexts,
} from "../src/core/tokens.ts"
import type { Message } from "../src/core/messages.ts"

function message(over: Partial<Message>): Message {
  return { role: "assistant", content: [], ...over }
}

test("token counting is positive and monotone", () => {
  assert.ok(measureTokens("hello world") > 0)
  assert.ok(measureTokens("hello world, more text here") > measureTokens("hello"))
  assert.ok(roughTokens(["a", "b"]) > 0)
})

test("message payloads include text, tool inputs and outputs", () => {
  const msg = message({
    role: "assistant",
    content: [
      { type: "text", text: "thinking text" },
      { type: "tool-call", id: "t1", name: "read", input: { path: "src/a.ts" } },
      { type: "tool-result", id: "t1", name: "read", result: { type: "text", value: "file output body" } },
    ],
  })
  const payloads = payloadTexts(msg)
  assert.ok(payloads.includes("thinking text"))
  assert.ok(payloads.some((p) => p.includes("src/a.ts")))
  assert.ok(payloads.includes("file output body"))
  assert.ok(measureMessageTokens(msg) > measureTokens("thinking text"))
})

test("compacted tool outputs count as the placeholder", () => {
  const msg = message({
    content: [
      {
        type: "tool-result",
        id: "t1",
        name: "read",
        result: { type: "text", value: "very long original output" },
        metadata: { time: { compacted: true } },
      },
    ],
  })
  assert.ok(payloadTexts(msg).includes(COMPACTED_OUTPUT_NOTE))
  assert.ok(!payloadTexts(msg).includes("very long original output"))
})

test("errored results and unknown parts count conservatively", () => {
  const msg = message({
    content: [
      { type: "tool-result", id: "t1", name: "edit", result: { type: "error", value: "boom" } },
      { type: "reasoning", text: "hidden chain" },
    ],
  })
  assert.ok(payloadTexts(msg).includes("boom"))
  assert.equal(measureMessagesTokens([msg, msg]) > measureMessageTokens(msg), true)
})
