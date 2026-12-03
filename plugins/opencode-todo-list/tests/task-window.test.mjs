import test from "node:test"
import assert from "node:assert/strict"
import { isGenuinePrompt, latestPromptIndex } from "../src/task-window.mjs"

const prompt = (id, text) => ({ id, type: "user", text })

test("genuine user prompts start a task window", () => {
  assert.equal(isGenuinePrompt(prompt("u1", "Fix the parser")), true)
  assert.equal(
    isGenuinePrompt({ info: { id: "u2", role: "user" }, parts: [{ type: "text", text: "wrapped shape" }] }),
    true,
  )
})

test("synthetic, queued, system and non-user messages are not prompts", () => {
  assert.equal(isGenuinePrompt(prompt("sys-1", "Synthetic event")), false)
  assert.equal(isGenuinePrompt({ ...prompt("u1", "note"), synthetic: true }), false)
  assert.equal(isGenuinePrompt({ info: { id: "u1", role: "user", synthetic: true }, parts: [{ type: "text", text: "note" }] }), false)
  assert.equal(isGenuinePrompt({ info: { id: "u1", role: "user", queuedFlag: true }, parts: [{ type: "text", text: "queued" }] }), false)
  assert.equal(isGenuinePrompt({ id: "u1", role: "system", text: "system" }), false)
  assert.equal(isGenuinePrompt({ id: "a1", type: "assistant", text: "reply" }), false)
  assert.equal(isGenuinePrompt(prompt("u1", "   ")), false)
  assert.equal(isGenuinePrompt({ id: "u1", type: "user", parts: [{ type: "tool", tool: "bash" }] }), false)
  assert.equal(isGenuinePrompt({ id: "u1", type: "user", parts: [{ type: "text", text: "note", synthetic: true }] }), false)
})

test("the newest prompt is the current task boundary", () => {
  const messages = [
    prompt("u1", "First task"),
    { id: "a1", type: "assistant", parts: [{ type: "text", text: "working" }] },
    prompt("u2", "Second task"),
    { id: "a2", type: "assistant", parts: [{ type: "text", text: "working" }] },
  ]
  assert.equal(latestPromptIndex(messages), 2)
  assert.equal(latestPromptIndex(messages.slice(0, 2)), 0)
  assert.equal(latestPromptIndex([{ id: "a1", type: "assistant" }]), -1)
  assert.equal(latestPromptIndex(null), -1)
  assert.equal(latestPromptIndex([]), -1)
})

test("the revert cutoff removes the reverted prompt and everything after it", () => {
  const messages = [prompt("u1", "First"), prompt("u2", "Second"), { id: "a1", type: "assistant" }]
  assert.equal(latestPromptIndex(messages, { messageID: "u2" }), 0)
  assert.equal(latestPromptIndex(messages, "u2"), 0)
  assert.equal(latestPromptIndex(messages, "u1"), -1)
  assert.equal(latestPromptIndex(messages, "missing-id"), 1)
})
