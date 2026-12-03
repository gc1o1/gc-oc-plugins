import { test } from "node:test"
import assert from "node:assert/strict"

import type { Message, ToolCallPart, ToolResultPart } from "../src/core/messages.ts"
import { pairToolParts, projectStubs, projectSummaries, summaryMsgId } from "../src/view/prune.ts"
import { newSessionData, type SummaryBlock, type SessionData } from "../src/store/state.ts"

function user(id: string, body: string): Message {
  return { id, role: "user", content: [{ type: "text", text: body }] }
}

function assistant(id: string, parts: Message["content"]): Message {
  return { id, role: "assistant", content: parts }
}

function call(id: string, name = "read", input: unknown = { path: "a.ts" }): ToolCallPart {
  return { type: "tool-call", id, name, input }
}

function result(id: string, name = "read", value: unknown = "output", type = "text"): ToolResultPart {
  return { type: "tool-result", id, name, result: { type, value } }
}

function block(over: Partial<SummaryBlock>): SummaryBlock {
  return {
    blockNo: 1,
    batchNo: 1,
    active: true,
    userReleased: false,
    mode: "range",
    topic: "t",
    startRef: "@1@",
    endRef: "@2@",
    anchorId: "m1",
    containedBlocks: [],
    absorbedBlocks: [],
    absorbedInto: [],
    newMessages: [],
    newCalls: [],
    allMessages: [],
    allCalls: [],
    sourceTokens: 10,
    resultTokens: 2,
    madeAt: 1,
    summary: "[Compressed conversation section]\nbody\n\n@b1@",
    ...over,
  }
}

function stateWith(blocks: SummaryBlock[]): SessionData {
  const state = newSessionData("s1")
  for (const b of blocks) state.blocks[String(b.blockNo)] = b
  return state
}

test("compressed ranges project a synthetic summary at the anchor", () => {
  const state = stateWith([
    block({
      blockNo: 1,
      anchorId: "m1",
      allMessages: ["m1", "m2"],
      summary: "[Compressed conversation section]\ninner\n\n@b1@",
    }),
  ])
  const messages = [user("m1", "one"), user("m2", "two"), user("m3", "three")]
  const out = projectSummaries(messages, state)
  assert.equal(out.length, 2)
  assert.equal(out[0].id, summaryMsgId(1, "m1"))
  assert.deepEqual(out[0].content, [{ type: "text", text: "[Compressed conversation section]\ninner\n\n@b1@" }])
  assert.equal(out[1].id, "m3")
  // stable across re-renders
  assert.equal(summaryMsgId(1, "m1"), out[0].id)
  assert.notEqual(summaryMsgId(2, "m1"), out[0].id)
})

test("two blocks on one anchor render in block order", () => {
  const state = stateWith([
    block({ blockNo: 2, anchorId: "m1", allMessages: ["m1"], summary: "second" }),
    block({ blockNo: 1, anchorId: "m1", allMessages: ["m1"], summary: "first" }),
  ])
  const out = projectSummaries([user("m1", "x")], state)
  assert.deepEqual(out.map((m) => m.content[0]), [
    { type: "text", text: "first" },
    { type: "text", text: "second" },
  ])
})

test("archived tool outputs become byte-stable stubs", () => {
  const state = newSessionData("s1")
  state.archive.push({
    id: "zip-0001",
    kind: "omitted-read",
    callID: "c1",
    tool: "read",
    path: "a.ts",
    reason: "edited",
    chars: 4,
    placeholder: "[context-zip: tool output #zip-0001 archived]",
    madeAt: 1,
  })
  state.callArchive["c1"] = "zip-0001"
  const messages: Message[] = [assistant("a1", [call("c1"), result("c1", "read", "original")])]
  const once = projectStubs(messages, state)
  const twice = projectStubs(once, state)
  const part = twice[0].content[1] as ToolResultPart
  assert.equal(part.result.value, "[context-zip: tool output #zip-0001 archived]")
  assert.equal(part.result.type, "text")
  // original untouched
  assert.equal((messages[0].content[1] as ToolResultPart).result.value, "original")
})

test("error results and non-string values are never stubbed", () => {
  const state = newSessionData("s1")
  state.archive.push({
    id: "zip-0001",
    kind: "dedup-output",
    callID: "c1",
    tool: "t",
    reason: "duplicate",
    chars: 1,
    placeholder: "stub",
    madeAt: 1,
  })
  state.callArchive["c1"] = "zip-0001"
  const messages: Message[] = [
    assistant("a1", [result("c1", "t", "boom", "error"), result("c2", "t", { json: true }, "json")]),
  ]
  const out = projectStubs(messages, state)
  assert.equal((out[0].content[0] as ToolResultPart).result.value, "boom")
  assert.deepEqual((out[0].content[1] as ToolResultPart).result.value, { json: true })
})

test("purged inputs scrub string values only; question inputs get the answers marker", () => {
  const state = newSessionData("s1")
  state.purgedInputs.push("c1")
  state.prunedCalls["q1"] = { tokens: 3, kind: "sweep" }
  const messages: Message[] = [
    assistant("a1", [
      call("c1", "bash", { cmd: "rm -rf", depth: 7, nested: { keep: true } }),
      call("q1", "question", { questions: [{ label: "x" }], other: 1 }),
    ]),
  ]
  const out = projectStubs(messages, state)
  const first = (out[0].content[0] as ToolCallPart).input as Record<string, unknown>
  assert.equal(first.cmd, "[failed-call input was archived]")
  assert.equal(first.depth, 7)
  assert.deepEqual(first.nested, { keep: true })
  const second = (out[0].content[1] as ToolCallPart).input as Record<string, unknown>
  assert.equal(second.questions, "[question list archived; the answers remain in the output]")
  assert.equal(second.other, 1)
})

function toolMsg(id: string, parts: Message["content"]): Message {
  return { id, role: "tool", content: parts }
}

test("an absorbed call takes its trailing tool message with it (no orphan results)", () => {
  const state = stateWith([
    block({ blockNo: 1, anchorId: "u1", allMessages: ["u1", "a1"], allCalls: ["c1"] }),
  ])
  const messages = [
    user("u1", "one"),
    assistant("a1", [call("c1")]),
    toolMsg("t1", [result("c1", "read", "output")]),
    user("u2", "two"),
  ]
  const out = pairToolParts(projectSummaries(messages, state), state)
  const parts = out.flatMap((m) => m.content)
  assert.equal(parts.some((p) => p.type === "tool-result"), false)
  assert.equal(parts.some((p) => p.type === "tool-call"), false)
  assert.equal(out.some((m) => m.id === "t1"), false) // emptied tool message is gone
  assert.ok(out.some((m) => m.id === "u2"))
})

test("an absorbed result takes its surviving call part with it", () => {
  const state = stateWith([block({ blockNo: 1, anchorId: "u1", allMessages: ["u1", "t1"], allCalls: ["c1"] })])
  const messages = [
    user("u1", "one"),
    assistant("a1", [{ type: "text", text: "note" }, call("c1")]),
    toolMsg("t1", [result("c1", "read", "output")]),
    user("u2", "two"),
  ]
  const out = pairToolParts(projectSummaries(messages, state), state)
  const a1 = out.find((m) => m.id === "a1")
  assert.deepEqual(a1?.content, [{ type: "text", text: "note" }])
  assert.equal(out.some((m) => m.id === "t1"), false)
})

test("orphan results without a call are dropped; pending calls stay", () => {
  const messages = [
    user("u1", "one"),
    assistant("ap", [call("cPending")]), // no result yet — must survive
    assistant("ag", [result("cGhost", "read", "x")]), // no call anywhere — orphan
    assistant("a2", [call("c2"), result("c2", "read", "y")]), // intact pair
  ]
  const out = pairToolParts(messages, newSessionData("s1"))
  const parts = out.flatMap((m) => m.content)
  assert.equal(parts.some((p) => p.type === "tool-call" && (p as ToolCallPart).id === "cPending"), true)
  assert.equal(parts.some((p) => p.type === "tool-result" && p.id === "cGhost"), false)
  assert.equal(out.some((m) => m.id === "ag"), false) // emptied by scrubbing
  assert.equal(parts.some((p) => p.type === "tool-result" && p.id === "c2"), true)
})

test("pairing scrub is deterministic, idempotent, and never mutates its input", () => {
  const state = stateWith([block({ blockNo: 1, anchorId: "u1", allMessages: ["u1", "a1"], allCalls: ["c1"] })])
  const messages = [
    user("u1", "one"),
    assistant("a1", [call("c1")]),
    toolMsg("t1", [result("c1", "read", "output")]),
    user("u2", "two"),
  ]
  const before = JSON.stringify(messages)
  const once = pairToolParts(projectSummaries(messages, state), state)
  const twice = pairToolParts(projectSummaries(messages, state), state)
  assert.equal(JSON.stringify(messages), before)
  assert.deepEqual(once, twice)
  assert.deepEqual(pairToolParts(once, state), once)
})
