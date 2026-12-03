import test from "node:test"
import assert from "node:assert/strict"

import { childReportFromEntries, childSessionId } from "../src/core/child.js"
import { newSessionData } from "../src/store/state.js"
import { baseConfig, type Config } from "../src/config.js"
import { buildRequestView } from "../src/view/pipeline.js"
import type { Message } from "../src/core/messages.js"

function subagentConfig(): Config {
  const config = baseConfig()
  config.experimental.subagents = true
  return config
}

function assistantEntry(text: string, folded = false): unknown {
  return {
    type: "assistant",
    content: [
      { type: "text", text: { text } },
      ...(folded ? [{ type: "tool", name: "compress", state: { status: "completed" } }] : []),
    ],
  }
}

function taskConversation(output: string): Message[] {
  return [
    { role: "user", id: "u1", content: [{ type: "text", text: "look into it" }] },
    {
      role: "assistant",
      id: "a1",
      content: [
        { type: "tool-call", id: "c1", name: "task", input: { description: "explore" } },
        {
          type: "tool-result",
          id: "c1",
          name: "task",
          result: { type: "text", value: output },
          metadata: { sessionId: "child-1" },
        },
      ],
    },
  ]
}

function resultValue(messages: Message[]): string {
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === "tool-result") {
        return String((part as { result: { value: unknown } }).result.value)
      }
    }
  }
  return ""
}

test("childReportFromEntries: last assistant text is the report", () => {
  const entries = [assistantEntry("first"), assistantEntry("final report")]
  assert.equal(childReportFromEntries(entries), "final report")
})

test("childReportFromEntries: a report folded by compress keeps the earlier text too", () => {
  const entries = [assistantEntry("earlier findings"), assistantEntry("closing note", true)]
  assert.equal(childReportFromEntries(entries), "earlier findings\n\nclosing note")
})

test("childReportFromEntries: empty without assistant text", () => {
  assert.equal(childReportFromEntries([]), "")
  assert.equal(childReportFromEntries([{ type: "assistant", content: [] }]), "")
})

test("childSessionId: accepts both spellings of the session id metadata", () => {
  assert.equal(childSessionId({ sessionId: "x" }), "x")
  assert.equal(childSessionId({ sessionID: "y" }), "y")
  assert.equal(childSessionId({}), undefined)
  assert.equal(childSessionId({ sessionId: "" }), undefined)
})

test("pipeline re-fills task outputs with the child report", () => {
  const config = subagentConfig()
  const state = newSessionData("t-sub-1")
  const input = taskConversation("<task_result>old text</task_result>")
  const out = buildRequestView({
    sessionId: "t-sub-1",
    messages: input,
    system: [],
    config,
    state,
    modelKey: "p/m",
    isSubAgent: false,
    kind: "context",
    childReports: () => "FULL CHILD REPORT",
  })
  const value = resultValue(out.messages)
  assert.ok(value.includes("FULL CHILD REPORT"))
  assert.ok(value.includes("<task_result>"))
  assert.ok(value.includes("</task_result>"))
  // Input is never mutated.
  assert.equal(resultValue(input), "<task_result>old text</task_result>")
})

test("pipeline leaves outputs alone when subagents are off or no report exists", () => {
  const input = taskConversation("<task_result>old text</task_result>")
  const state = newSessionData("t-sub-2")
  const off = buildRequestView({
    sessionId: "t-sub-2",
    messages: input,
    system: [],
    config: baseConfig(),
    state,
    modelKey: "p/m",
    isSubAgent: false,
    kind: "context",
    childReports: () => "FULL CHILD REPORT",
  })
  assert.ok(resultValue(off.messages).startsWith("<task_result>old text</task_result>"))
  assert.ok(!resultValue(off.messages).includes("FULL CHILD REPORT"))

  const on = buildRequestView({
    sessionId: "t-sub-2",
    messages: taskConversation("<task_result>old text</task_result>"),
    system: [],
    config: subagentConfig(),
    state,
    modelKey: "p/m",
    isSubAgent: false,
    kind: "context",
    childReports: () => undefined,
  })
  assert.ok(resultValue(on.messages).startsWith("<task_result>old text</task_result>"))
  assert.ok(!resultValue(on.messages).includes("FULL CHILD REPORT"))
})

test("pipeline skips calls whose output was archived", () => {
  const config = subagentConfig()
  const state = newSessionData("t-sub-3")
  state.callArchive["c1"] = "zip-0001"
  const out = buildRequestView({
    sessionId: "t-sub-3",
    messages: taskConversation("<task_result>old text</task_result>"),
    system: [],
    config,
    state,
    modelKey: "p/m",
    isSubAgent: false,
    kind: "context",
    childReports: () => "FULL CHILD REPORT",
  })
  assert.ok(resultValue(out.messages).startsWith("<task_result>old text</task_result>"))
  assert.ok(!resultValue(out.messages).includes("FULL CHILD REPORT"))
})

test("subagent wrappers with attributes keep their opening tag", () => {
  const config = subagentConfig()
  const state = newSessionData("t-sub-4")
  const open = "<" + "subagent name=" + String.fromCharCode(34) + "explore" + String.fromCharCode(34) + ">"
  const out = buildRequestView({
    sessionId: "t-sub-4",
    messages: taskConversation(`${open}old</subagent>`),
    system: [],
    config,
    state,
    modelKey: "p/m",
    isSubAgent: false,
    kind: "context",
    childReports: () => "FULL CHILD REPORT",
  })
  const value = resultValue(out.messages)
  assert.ok(value.includes(open))
  assert.ok(value.includes("FULL CHILD REPORT"))
  assert.ok(value.includes("</subagent>"))
})
