// Candidate-span selection for automatic reminders: oldest-first, stable
// boundaries, conservative exclusions, and estimated size breakdowns.

import test from "node:test"
import assert from "node:assert/strict"

import { baseConfig, type Config } from "../src/config.ts"
import type { Message } from "../src/core/messages.ts"
import { newSessionData, type SessionData } from "../src/store/state.ts"
import { candidateSpans, MAX_CANDIDATES } from "../src/view/candidates.ts"

function text(text: string) {
  return { type: "text" as const, text }
}

function user(id: string, body: string): Message {
  return { id, role: "user", content: [text(body)] }
}

function asst(id: string, body: string): Message {
  return { id, role: "assistant", content: [text(body)] }
}

function toolMessage(id: string, callID: string, body: string): Message {
  return {
    id,
    role: "tool",
    content: [{ type: "tool-result" as const, id: callID, name: "read", result: { type: "text" as const, value: body } }],
  }
}

function callMessage(id: string, callID: string, tool = "read"): Message {
  return {
    id,
    role: "assistant",
    content: [{ type: "tool-call" as const, id: callID, name: tool, input: { path: "src/a.ts" } }],
  }
}

function asstTool(id: string, callID: string, tool: string, output: string): Message {
  return {
    id,
    role: "assistant",
    content: [
      { type: "tool-call" as const, id: callID, name: tool, input: { path: "src/a.ts" } },
      { type: "tool-result" as const, id: callID, name: tool, result: { type: "text" as const, value: output } },
    ],
  }
}

function fixture(messages: Message[], mutate?: (config: Config, state: SessionData) => void) {
  const state = newSessionData("s")
  const config = baseConfig()
  mutate?.(config, state)
  const refOfIndex = (index: number): string | undefined => `@${index + 1}@`
  return { state, config, messages, refOfIndex }
}

function spans(
  f: ReturnType<typeof fixture>,
  beforeIndex = f.messages.length,
  viewMessages?: readonly Message[],
) {
  return candidateSpans(f.messages, {
    state: f.state,
    config: f.config,
    refOfIndex: f.refOfIndex,
    beforeIndex,
    ...(viewMessages === undefined ? {} : { viewMessages }),
  })
}

test("candidates use stable injected boundaries and report size plus tool/text split", () => {
  const f = fixture([
    user("u1", "Question? ".repeat(20)),
    asst("a1", "Answer. ".repeat(100)),
    asstTool("a2", "c2", "read", "file body ".repeat(60)),
  ])
  const [span] = spans(f)
  assert.ok(span)
  assert.equal(span.startRef, "@1@")
  assert.equal(span.endRef, "@3@")
  assert.equal(span.messages, 3)
  assert.ok(span.tokens > 0)
  assert.ok(span.toolTokens > 0)
  assert.ok(span.textTokens > 0)
  assert.equal(span.tokens, span.toolTokens + span.textTokens)
})

test("the newest group is never suggested", () => {
  const f = fixture([user("u1", "old"), asst("a1", "older"), user("u2", "newest active work")])
  const [span] = spans(f, 2)
  assert.equal(span?.startRef, "@1@")
  assert.equal(span?.endRef, "@2@")
  assert.equal(span?.messages, 2)
})

test("a call/result pair stays atomic and the span ends on the trailing result", () => {
  const f = fixture([callMessage("a1", "c1"), toolMessage("t1", "c1", "result body"), user("u2", "next")])
  const [span] = spans(f, 2)
  assert.equal(span?.startRef, "@1@")
  assert.equal(span?.endRef, "@2@")
  assert.equal(span?.messages, 2)
})

test("a result whose message has no reference cannot be an end boundary", () => {
  const messages: Message[] = [
    callMessage("a1", "c1"),
    { role: "tool", content: [{ type: "tool-result", id: "c1", name: "read", result: { type: "text", value: "body" } }] },
  ]
  const f = fixture(messages)
  f.refOfIndex = (index) => (index === 1 ? undefined : `@${index + 1}@`)
  assert.deepEqual(spans(f), [])
})

test("unreferenced owners and in-flight calls break a run instead of being suggested", () => {
  const unref = fixture([user("u1", "a"), asst("a1", "b"), user("u2", "c")])
  unref.refOfIndex = (index) => (index === 1 ? undefined : `@${index + 1}@`)
  assert.deepEqual(spans(unref).map((s) => [s.startRef, s.endRef]), [
    ["@1@", "@1@"],
    ["@3@", "@3@"],
  ])

  const pending = fixture([user("u1", "a"), callMessage("a1", "c-missing"), user("u2", "c")])
  assert.deepEqual(spans(pending).map((s) => [s.startRef, s.endRef]), [
    ["@1@", "@1@"],
    ["@3@", "@3@"],
  ])
})

test("already-folded messages and sparse islands are barriers, never candidates", () => {
  const sparse = fixture(
    [user("u1", "a"), user("u2", "b"), user("u3", "c"), user("u4", "d"), user("u5", "e")],
    (_config, state) => {
      state.membership["u2"] = { all: [1], active: [1] }
      state.membership["u4"] = { all: [1], active: [1] }
    },
  )
  assert.deepEqual(spans(sparse).map((s) => [s.startRef, s.endRef]), [
    ["@1@", "@1@"],
    ["@3@", "@3@"],
    ["@5@", "@5@"],
  ])
})

test("blank user messages are transparent; unreferenced content is not", () => {
  const blank: Message = { id: "blank", role: "user", content: [] }
  const f = fixture([user("u1", "a"), blank, asst("a1", "b")])
  const [span] = spans(f)
  assert.equal(span?.startRef, "@1@")
  assert.equal(span?.endRef, "@3@")
})

test("protected user text and protected tool output are excluded from candidates", () => {
  const userProtected = fixture([user("u1", "a"), asst("a1", "b"), user("u2", "c")], (config) => {
    config.compress.keepUserMessages = true
  })
  assert.deepEqual(spans(userProtected).map((s) => [s.startRef, s.endRef]), [["@2@", "@2@"]])

  const toolProtected = fixture([user("u1", "a"), asstTool("a2", "c2", "task", "child report"), user("u3", "c")])
  assert.deepEqual(spans(toolProtected).map((s) => [s.startRef, s.endRef]), [
    ["@1@", "@1@"],
    ["@3@", "@3@"],
  ])

  const tagProtected = fixture(
    [user("u1", "before <protect>secret</protect> after"), asst("a1", "b"), user("u2", "c")],
    (config) => {
      config.compress.keepProtectTags = true
    },
  )
  assert.deepEqual(spans(tagProtected).map((s) => [s.startRef, s.endRef]), [["@2@", "@3@"]])
})

test("candidates are capped at five and stay oldest-first", () => {
  const messages: Message[] = []
  for (let i = 0; i < 7; i++) {
    messages.push(user(`u${i}`, `question ${i}`))
    messages.push({ id: `s${i}`, role: "system", content: [text("barrier")] })
  }
  const f = fixture(messages)
  const found = spans(f)
  assert.equal(found.length, MAX_CANDIDATES)
  assert.deepEqual(found.map((s) => s.startRef), ["@1@", "@3@", "@5@", "@7@", "@9@"])
})

test("a call whose result is outside the candidate group is excluded, as is a result without its call", () => {
  const split = fixture([
    user("u0", "start"),
    callMessage("a1", "c1"),
    user("u2", "middle"),
    toolMessage("t3", "c1", "result body"),
    user("u4", "end"),
  ])
  assert.deepEqual(spans(split, 5).map((s) => [s.startRef, s.endRef]), [
    ["@1@", "@1@"],
    ["@5@", "@5@"],
  ])

  const reverse = fixture([
    {
      id: "a1",
      role: "assistant",
      content: [
        { type: "tool-result" as const, id: "c1", name: "read", result: { type: "text" as const, value: "orphan result" } },
      ],
    },
    user("u2", "next"),
  ])
  assert.deepEqual(spans(reverse, 2).map((s) => [s.startRef, s.endRef]), [["@2@", "@2@"]])
})

test("nothing older than the clock boundary yields an empty list", () => {
  const f = fixture([user("u1", "only")])
  assert.deepEqual(spans(f, 0), [])
})

test("a duplicate notice dropped from the projected view is a barrier, not a candidate", () => {
  const raw = [
    user("u1", "first ".repeat(1200)),
    user("dup", "DUPLICATE NOTICE ".repeat(500)),
    user("u3", "third ".repeat(1200)),
  ]
  const view = [raw[0]!, raw[2]!]
  const found = spans(fixture(raw), raw.length, view)
  assert.deepEqual(found.map((s) => [s.startRef, s.endRef]), [
    ["@1@", "@1@"],
    ["@3@", "@3@"],
  ])
})

test("candidate sizes come from the projected view, not the raw pre-prune bytes", () => {
  const raw = [
    user("u1", "go"),
    asstTool("a2", "c2", "read", "tool body ".repeat(500)),
  ]
  const stub: Message = {
    ...raw[1]!,
    content: [
      { type: "tool-call", id: "c2", name: "read", input: { path: "src/a.ts" } },
      { type: "tool-result", id: "c2", name: "read", result: { type: "text", value: "[archived stub]" } },
    ],
  }
  const [fromRaw] = spans(fixture(raw))
  const [fromView] = spans(fixture(raw), 2, [raw[0]!, stub])
  assert.ok(fromRaw && fromView)
  assert.ok(fromView.tokens < fromRaw.tokens, "a stub is cheap in the view")
  assert.ok(fromView.toolTokens < fromRaw.toolTokens, "the pruned tool result is not counted raw")
})

test("a blank assistant message is not a candidate of its own", () => {
  const empty = fixture([{ id: "a1", role: "assistant", content: [] }])
  assert.deepEqual(spans(empty), [])
  const trailing = fixture([
    user("u1", "a".repeat(200)),
    { id: "a1", role: "assistant", content: [] },
  ])
  const [span] = spans(trailing)
  assert.equal(span?.messages, 1, "only the real user message is offered")
})

test("a blank assistant message does not split the foldable run", () => {
  const f = fixture([
    user("u1", "a".repeat(200)),
    { id: "a1", role: "assistant", content: [] },
    user("u2", "b".repeat(200)),
  ])
  const got = spans(f)
  assert.equal(got.length, 1)
  assert.equal(got[0]?.startRef, "@1@")
  assert.equal(got[0]?.endRef, "@3@")
  assert.equal(got[0]?.messages, 2)
})

test("a span below minSpanTokens is not recommended in a large session", () => {
  const messages: Message[] = [
    { id: "sys1", role: "system", content: [text("barrier")] },
    user("tiny1", "tiny"),
    asst("tiny2", "also tiny"),
    { id: "sys2", role: "system", content: [text("barrier")] },
  ]
  for (let i = 0; i < 24; i += 1) {
    messages.push(user(`big${i}`, Array.from({ length: 120 }, (_, j) => `word${i}_${j}`).join(" ")))
  }
  const f = fixture(messages)
  f.config.compress.minSpanTokens = 1000
  const got = spans(f)
  assert.equal(got.length, 1)
  assert.ok((got[0]?.tokens ?? 0) >= 1000, "the tiny run is not offered as a candidate")
})
