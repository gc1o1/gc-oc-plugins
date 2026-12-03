import { test } from "node:test"
import assert from "node:assert/strict"

import { baseConfig, type Config } from "../src/config.ts"
import type { Message, ToolCallPart, ToolResultPart } from "../src/core/messages.ts"
import { buildRequestView, computeGroupOwners, type PipelineInput } from "../src/view/pipeline.ts"
import { newSessionData, type SessionData } from "../src/store/state.ts"

function user(id: string, body: string): Message {
  return { id, role: "user", content: [{ type: "text", text: body }] }
}

function assistant(id: string, parts: Message["content"], metadata?: Record<string, unknown>): Message {
  return { id, role: "assistant", content: parts, metadata }
}

function call(id: string, name = "read", input: unknown = { path: "a.ts" }): ToolCallPart {
  return { type: "tool-call", id, name, input }
}

function result(id: string, name = "read", value = "output", type = "text"): ToolResultPart {
  return { type: "tool-result", id, name, result: { type, value } }
}

function toolMessage(id: string, parts: Message["content"]): Message {
  return { id, role: "tool", content: parts }
}

function input(over: Partial<PipelineInput> & { messages: Message[]; state?: SessionData }): PipelineInput {
  const state = over.state ?? newSessionData("s1")
  return {
    sessionId: "s1",
    system: ["host system"],
    config: baseConfig(),
    state,
    modelKey: "prov/model",
    modelContextLimit: 200000,
    isSubAgent: false,
    kind: "context",
    ...over,
  }
}

test("the request input is never mutated", () => {
  const messages = [user("u1", "hello"), assistant("a1", [call("c1"), result("c1", "read", "out")])]
  const before = JSON.stringify(messages)
  const out = buildRequestView(input({ messages, state: newSessionData("s1") }))
  assert.equal(JSON.stringify(messages), before)
  assert.notDeepEqual(out.messages, messages)
})

test("hidden index entries land after tool-result groups, never mid-group", () => {
  const messages = [
    user("u1", "hello"),
    assistant("a1", [call("c1")]),
    toolMessage("t1", [result("c1")]),
    assistant("a2", [call("c2")]), // pending: no boundary this request
    user("u2", "more"),
  ]
  const out = buildRequestView(input({ messages, state: newSessionData("s1") }))
  const texts = out.messages
    .filter((m) => m.role === "user" && m.content[0] && (m.content[0] as { text?: string }).text?.includes("Reference index entry"))
    .map((m) => ((m.content[0] as { text: string }).text.match(/@(\d+)@/) ?? ["", "?"])[1])
  // entries for u1 (after u1) and a1 (after t1) and u2; a2 has a pending call so none
  assert.deepEqual(texts, ["1", "2", "5"])
  const positions = out.messages.map((m, i) => ({ m, i }))
  const t1At = positions.find((p) => p.m.id === "t1")!.i
  const a1Entry = out.messages.findIndex((m) => m.content[0] && (m.content[0] as { text?: string }).text?.includes("= assistant"))
  assert.ok(a1Entry > t1At)
})

test("group owners map tool results to their assistant and skip pending calls", () => {
  const messages = [
    user("u1", "x"),
    assistant("a1", [call("c1")]),
    toolMessage("t1", [result("c1")]),
    assistant("a2", [call("c2")]), // c2 never resolves: pending
    toolMessage("t2", [result("cx")]), // orphan result: no owner
  ]
  assert.deepEqual(computeGroupOwners(messages), [0, 1, 1, undefined, undefined])
})

test("one ceiling reminder lands after the entire newest call/result group", () => {
  const config = baseConfig()
  config.compress.nudgeCeiling = 100000
  const state = newSessionData("group-reminder")
  const out = buildRequestView(input({ config, state, messages: [
    user("u1", "work"),
    assistant("a1", [call("c1"), call("c2", "grep")]),
    toolMessage("t1", [result("c1")]),
    toolMessage("t2", [result("c2", "grep")]),
  ], usage: { responseId: "r1", completedAt: 1, tokens: 120000 } }))
  assert.equal(state.nudges.reminder, "context-limit")
  const positions = out.messages.map((message, index) => ({ message, index }))
  const reminder = positions.filter(({ message }) => JSON.stringify(message.content).includes("configured context ceiling is exceeded"))
  assert.equal(reminder.length, 1, "advisory text cannot overwrite or duplicate ceiling pressure")
  assert.match(JSON.stringify(reminder[0].message.content), /= assistant/)
  assert.ok(reminder[0].index > positions.find(({ message }) => message.id === "t2")!.index)
})

test("source text that mentions compress and failed tool results cannot reset pressure", () => {
  const config = baseConfig()
  config.compress.nudgeCeiling = 100000
  const state = newSessionData("source-not-a-fold")
  const out = buildRequestView(input({ config, state, messages: [
    user("u1", "work"),
    assistant("a1", [call("c1", "functions.execute", { code: 'await tools.compress({topic: "example"})' })]),
    toolMessage("t1", [result("c1", "functions.execute", "compression rejected", "error-text")]),
  ], usage: { responseId: "r1", completedAt: 1, tokens: 120000 } }))
  assert.match(JSON.stringify(out.messages), /configured context ceiling is exceeded/)
  assert.equal(state.nudges.reminder, "context-limit")
  assert.equal(state.nudges.compressionResponseId, undefined)
  assert.equal(state.nudges.ceilingNudges, 1)
})

test("disabled config and gated subagents pass through untouched", () => {
  const messages = [user("u1", "hello")]
  const disabled = baseConfig()
  disabled.enabled = false
  const off = buildRequestView(input({ messages, config: disabled, state: newSessionData("s1") }))
  assert.equal(off.messages, messages)
  assert.deepEqual(off.toolsRemoved, [])

  const gated = buildRequestView(
    input({ messages, isSubAgent: true, state: newSessionData("s2") }),
  )
  assert.equal(gated.messages, messages)
  assert.deepEqual(gated.toolsRemoved, ["compress", "context_retrieve"])

  const allowed = baseConfig()
  allowed.experimental.subagents = true
  const open = buildRequestView(
    input({ messages, isSubAgent: true, config: allowed, state: newSessionData("s3") }),
  )
  assert.notEqual(open.messages, messages)
  assert.deepEqual(open.toolsRemoved, [])
})

test("archive stubs and ref tags compose on tool outputs", () => {
  const state = newSessionData("s1")
  state.archive.push({
    id: "zip-0001",
    kind: "omitted-read",
    callID: "c1",
    tool: "read",
    path: "a.ts",
    reason: "edited",
    chars: 6,
    placeholder: "[stub body]",
    madeAt: 1,
  })
  state.callArchive["c1"] = "zip-0001"
  const messages = [
    user("u1", "hello"),
    assistant("a1", [call("c1")]),
    toolMessage("t1", [result("c1", "read", "original bytes")]),
  ]
  const out = buildRequestView(input({ messages, state }))
  const resultPart = out.messages
    .flatMap((m) => m.content)
    .find((p) => p.type === "tool-result") as ToolResultPart
  assert.ok(String(resultPart.result.value).startsWith("[stub body]"))
  assert.ok(String(resultPart.result.value).includes("<!--"))
})

test("compaction markers reset compression bookkeeping", () => {
  const state = newSessionData("s1")
  state.blocks["1"] = {
    blockNo: 1,
    batchNo: 1,
    active: true,
    userReleased: false,
    mode: "range",
    topic: "t",
    startRef: "@1@",
    endRef: "@1@",
    anchorId: "m1",
    containedBlocks: [],
    absorbedBlocks: [],
    absorbedInto: [],
    newMessages: [],
    newCalls: [],
    allMessages: [],
    allCalls: [],
    sourceTokens: 1,
    resultTokens: 1,
    madeAt: 1,
    summary: "s",
  }
  const messages: Message[] = [
    user("u1", "hello"),
    { id: "cmp", role: "assistant", content: [{ type: "compaction", provider: "prov", text: "summary" }] },
  ]
  void 0
  buildRequestView(input({ messages, state }))
  assert.deepEqual(state.blocks, {})
  assert.equal(state.compactionsSeen, 1)
})

test("system assembly appends anti-echo and protected-tool notices", () => {
  const cfg = baseConfig()
  cfg.manual.enabled = true
  const state = newSessionData("s1")
  state.manual = "active"
  const out = buildRequestView(input({ messages: [user("u1", "hi")], config: cfg, state }))
  const system = out.system.join("\n---\n")
  assert.ok(system.includes("host system"))
  assert.ok(system.includes("Housekeeping rules for hidden metadata"))
  assert.ok(system.includes("environment-managed"))
  assert.ok(system.includes("Manual mode is active"))
})

test("assistant parts from a foreign model lose provider metadata only", () => {
  const messages = [
    user("u1", "hi"),
    assistant("a1", [{ type: "text", text: "keep", metadata: { sig: 1 }, providerMetadata: { x: {} } }], {
      model: { providerID: "other", id: "m2" },
    }),
    assistant("a2", [{ type: "text", text: "same", metadata: { sig: 2 } }], {
      model: { providerID: "prov", id: "model" },
    }),
  ]
  const out = buildRequestView(input({ messages, state: newSessionData("s1") }))
  const a1 = out.messages.find((m) => m.id === "a1")!
  const a2 = out.messages.find((m) => m.id === "a2")!
  assert.equal("metadata" in a1.content[0], false)
  assert.equal("providerMetadata" in a1.content[0], false)
  assert.equal((a1.content[0] as { text: string }).text, "keep")
  assert.equal("metadata" in a2.content[0], true)
})

test("residue echoed by the model is stripped before anything else", () => {
  const messages = [
    user("u1", "hi"),
    assistant("a1", [{ type: "text", text: "answer\n<context-zip-reminder>\nx\n</context-zip-reminder>\n" }]),
  ]
  const out = buildRequestView(input({ messages, state: newSessionData("s1") }))
  const a1 = out.messages.find((m) => m.id === "a1")!
  assert.equal((a1.content[0] as { text: string }).text, "answer")
})

test("an absorbed call never leaves its result behind (GPT pairing)", () => {
  const state = newSessionData("s1")
  state.blocks["1"] = {
    blockNo: 1,
    batchNo: 1,
    active: true,
    userReleased: false,
    mode: "range",
    topic: "t",
    startRef: "",
    endRef: "",
    anchorId: "u1",
    containedBlocks: [],
    absorbedBlocks: [],
    absorbedInto: [],
    newMessages: ["u1", "a1"],
    newCalls: ["c1"],
    allMessages: ["u1", "a1"],
    allCalls: ["c1"],
    sourceTokens: 1,
    resultTokens: 1,
    madeAt: 1,
    summary: "summary body",
  }
  const messages = [
    user("u1", "hello"),
    assistant("a1", [call("c1")]),
    toolMessage("t1", [result("c1", "read", "output")]),
    user("u2", "more"),
    assistant("a2", [call("c2")]),
    toolMessage("t2", [result("c2", "read", "out2")]),
  ]
  const out = buildRequestView(input({ messages, state }))
  const parts = out.messages.flatMap((m) => m.content)
  const callIds = parts.filter((p): p is ToolCallPart => p.type === "tool-call").map((p) => p.id)
  const resultIds = parts.filter((p): p is ToolResultPart => p.type === "tool-result").map((p) => p.id)
  // every result keeps its call: exactly the live pair survives
  assert.deepEqual(callIds.sort(), ["c2"])
  assert.deepEqual(resultIds.sort(), ["c2"])
  assert.equal(out.messages.some((m) => m.id === "t1"), false) // emptied tool message removed
  assert.ok(out.messages.some((m) => m.id === "t2"))
})
