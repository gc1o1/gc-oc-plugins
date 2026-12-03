import { test } from "node:test"
import assert from "node:assert/strict"
import {
  rankMessages,
  priorityOf,
  HEAVY_MESSAGE_TOKENS,
  heavyIndexesBefore,
  MEDIUM_MESSAGE_TOKENS,
} from "../src/core/priority.ts"
import type { Message } from "../src/core/messages.ts"

const filler = (words: number) => (words > 0 ? "filler ".repeat(words).trim() : "")

test("priority buckets follow token thresholds", () => {
  assert.equal(priorityOf(0, false), "low")
  assert.equal(priorityOf(MEDIUM_MESSAGE_TOKENS, false), "medium")
  assert.equal(priorityOf(HEAVY_MESSAGE_TOKENS, false), "high")
  assert.equal(priorityOf(0, true), "high")
})

test("completed compression calls force high priority", () => {
  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: "do it" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "c1", name: "compress", input: {} }] },
    { role: "assistant", content: [{ type: "text", text: filler(30000) }] },
  ]
  const map = rankMessages(messages, { compressTool: "compress" })
  assert.equal(map.get(1), "high")
  assert.equal(map.get(2), "high") // large text is high on its own
  assert.equal(map.get(0), "low")
})

test("hidden and absorbed messages are not ranked", () => {
  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: "a" }] },
    { role: "assistant", content: [{ type: "text", text: "b" }] },
  ]
  const map = rankMessages(messages, { hiddenIndexes: new Set([0]), absorbedIndexes: new Set([1]) })
  assert.equal(map.size, 0)
})

test("high-priority listing stops at the anchor and sorts oldest first", () => {
  const priorities = new Map<number, "low" | "medium" | "high">([
    [0, "high"],
    [1, "low"],
    [2, "high"],
    [3, "medium"],
    [4, "high"],
  ])
  assert.deepEqual(heavyIndexesBefore(priorities, 3), [0, 2])
  assert.deepEqual(heavyIndexesBefore(priorities, 0), [])
})
