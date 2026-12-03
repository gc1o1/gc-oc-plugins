// Persisted view stats: the breakdown shown by /cz context and the TUI panel
// must survive plugin reloads (state.lastRaw is runtime-only and resets).
import { test } from "node:test"
import assert from "node:assert/strict"

import { baseConfig } from "../src/config.js"
import type { Message } from "../src/core/messages.js"
import { newSessionData } from "../src/store/state.js"
import { parseState, serializeState } from "../src/store/persistence.js"
import { handleCommand } from "../src/ui/commands.js"
import { buildRequestView } from "../src/view/pipeline.js"

function user(id: string, text: string): Message {
  return { id, role: "user", content: [{ type: "text", text }] } as unknown as Message
}

function asst(id: string, text: string): Message {
  return { id, role: "assistant", content: [{ type: "text", text }] } as unknown as Message
}

test("view stats survive a save/load round-trip", () => {
  const state = newSessionData("t-viewstats-1")
  state.viewStats = { system: 1, user: 2, assistant: 3, tools: 4, reasoning: 5, schemas: 6, total: 10, at: 5 }
  const loaded = parseState("t-viewstats-1", serializeState(state))
  assert.deepEqual(loaded?.viewStats, { system: 1, user: 2, assistant: 3, tools: 4, reasoning: 5, schemas: 6, total: 10, at: 5 })
})

test("context requests record the view stats; auxiliary requests leave the snapshot alone", () => {
  const state = newSessionData("t-viewstats-2")
  const config = baseConfig()
  const input = {
    sessionId: "t-viewstats-2",
    state,
    config,
    system: [] as string[],
    modelKey: "test/model",
    isSubAgent: false,
  }
  const messages = [user("m1", "hello"), asst("m2", "hi")]
  buildRequestView({ ...input, messages, kind: "context" })
  assert.ok(state.lastRaw, "context requests record the snapshot")
  assert.ok(state.viewStats, "context requests record the view stats")
  const before = state.lastRaw
  buildRequestView({ ...input, messages: [user("m3", "ping")], kind: "compaction" })
  assert.equal(state.lastRaw, before, "auxiliary requests never clobber the snapshot")
})

test("context report uses the persisted view stats without a live snapshot", () => {
  const state = newSessionData("t-viewstats-3")
  state.viewStats = { system: 1, user: 2, assistant: 3, tools: 4, reasoning: 5, schemas: 6, total: 4321, at: 5 }
  const result = handleCommand({ name: "cz", text: "context" }, { state, config: baseConfig() })
  assert.ok(!result.report.includes("No conversation snapshot"))
  assert.match(result.report, /Total in view ~4\.3K tokens/)
  assert.match(result.report, /Thoughts/)
  assert.match(result.report, /Schemas/)
})

test("thoughts and tool schemas count toward the view stats", () => {
  const state = newSessionData("t-viewstats-4")
  const config = baseConfig()
  const input = {
    sessionId: "t-viewstats-4",
    state,
    config,
    system: [] as string[],
    modelKey: "test/model",
    isSubAgent: false,
  }
  const messages = [
    user("m1", "hello"),
    {
      id: "m2",
      role: "assistant",
      content: [
        { type: "reasoning", text: "alpha beta gamma delta epsilon" },
        { type: "text", text: "hi" },
      ],
    } as unknown as Message,
  ]
  buildRequestView({
    ...input,
    messages,
    tools: { shell: { description: "run a command with a deliberately long schema body" } },
    kind: "context",
  })
  const vs = state.viewStats
  assert.ok(vs, "view stats recorded")
  assert.ok((vs.reasoning ?? 0) > 0, "hidden reasoning is counted")
  assert.ok((vs.schemas ?? 0) > 0, "tool schemas are counted")
  assert.equal(
    vs.total,
    vs.system + (vs.schemas ?? 0) + vs.user + vs.assistant + (vs.reasoning ?? 0) + vs.tools,
  )
})
