// End-to-end data/rendering smoke test: a session with no todos still shows
// a task digest, and the visible rows change when the digest updates. The
// model is stubbed; no OpenCode host or network is needed.
import test from "node:test"
import assert from "node:assert/strict"
import { createDigestEngine } from "../src/digest-engine.mjs"
import { sessionSnapshot } from "../src/session-snapshot.mjs"
import { buildDigestRows } from "../src/view-rows.mjs"

const COLORS = {
  base: "base",
  muted: "muted",
  accent: "accent",
  red: "red",
  green: "green",
  yellow: "yellow",
  orange: "orange",
  cyan: "cyan",
  blue: "blue",
  purple: "purple",
}

async function flush() {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
}

function prompt(id, text) {
  return { id, type: "user", text }
}

function assistant(id, parts) {
  return { id, type: "assistant", content: parts }
}

function output(id, text) {
  return { id, type: "text", text }
}

function tool(id, name, input, out = "") {
  return { id, type: "tool", tool: name, state: { status: "completed", input, output: out } }
}

function stateFor(messages, sessionID = "ses_smoke") {
  return {
    sessionID,
    messages,
    revert: null,
    loaded: true,
    error: null,
  }
}

function allText(rows) {
  return rows.map((row) => row.text).join("\n")
}

test("no todos, digest visible and updating through the pure view pipeline", async () => {
  const timers = []
  const calls = []
  const engine = createDigestEngine({
    complete: (request) => new Promise((resolve) => calls.push({ request, resolve })),
    setTimer: (fn, ms) => {
      timers.push({ fn, ms })
      return timers.length
    },
    clearTimer: () => {},
    options: {},
  })
  const messages = [
    prompt("u1", "Find the failing parser test"),
    assistant("a1", [
      output("x1", "The tokenizer drops an empty token."),
      tool("t1", "bash", { command: "pnpm test" }, "3 failing"),
    ]),
  ]
  const state = stateFor(messages)
  engine.setSource({ sessionID: state.sessionID, messages, revert: null, running: true })
  engine.setVisible(true)
  assert.equal(calls.length, 0, "no request before the debounce fires or refreshNow is called")

  const first = engine.refreshNow()
  assert.equal(calls.length, 1)
  calls[0].resolve({ text: "- Tokenizer drops empty token\n  - failing test identified", modelLabel: "acme/model-a" })
  await flush()
  await first

  let rows = buildDigestRows(engine.view(), 80, COLORS, "")
  let text = allText(rows)
  assert.match(text, /Digest \u00b7 working \u00b7 task 1\/1 \u00b7 acme\/model-a/)
  assert.match(text, /Tokenizer drops empty token/)
  assert.doesNotMatch(text, /No todos recorded in this session/)

  messages[1].content.push(output("x2", "Fix applied; tests pass."))
  engine.setSource({ sessionID: state.sessionID, messages, revert: null, running: true })
  const second = engine.refreshNow()
  assert.equal(calls.length, 2)
  assert.match(calls[1].request.messages[1].content, /Fix applied; tests pass/)
  calls[1].resolve({ text: "- Tokenizer drops empty token\n  - fix applied; tests pass", modelLabel: "acme/model-a" })
  await flush()
  await second

  rows = buildDigestRows(engine.view(), 80, COLORS, "", false, 2)
  text = allText(rows)
  assert.match(text, /fix applied; tests pass/)
  assert.equal(engine.view().entry.pendingEvents, 0)
  // A status-only change must reach the displayed header even when no
  // messages or outline content have changed.
  engine.setSource({ sessionID: state.sessionID, messages, revert: null, running: false })
  assert.match(allText(buildDigestRows(engine.view(), 80, COLORS, "")), /Digest · idle · task 1\/1/)
  engine.setSource({ sessionID: state.sessionID, messages, revert: null, running: true })
  assert.match(allText(buildDigestRows(engine.view(), 80, COLORS, "")), /Digest · working · task 1\/1/)
  engine.destroy()
})

test("a session switch is not rendered or summarized with old messages", async () => {
  const oldMessages = [
    prompt("old-u1", "Old session task"),
    assistant("old-a1", [output("old-x1", "old session result")]),
  ]
  const oldState = stateFor(oldMessages, "ses_old")
  const calls = []
  const engine = createDigestEngine({
    complete: (request) => new Promise((resolve) => calls.push({ request, resolve })),
    setTimer: () => 1,
    clearTimer: () => {},
    options: {},
  })
  const next = sessionSnapshot(oldState, "ses_new")
  engine.setSource({ sessionID: "ses_new", messages: next.messages, revert: next.revert, running: true })
  engine.setVisible(true)
  assert.equal(engine.view().total, 0)
  assert.equal(engine.view().entry, null)
  const noRequest = await engine.refreshNow()
  assert.equal(noRequest, false)
  assert.equal(calls.length, 0)

  // Once the new session's own messages arrive, the task appears normally.
  const newMessages = [prompt("new-u1", "New session task"), assistant("new-a1", [output("new-x1", "new result")])]
  engine.setSource({ sessionID: "ses_new", messages: newMessages, revert: null, running: true })
  const request = engine.refreshNow()
  assert.equal(calls.length, 1)
  assert.doesNotMatch(calls[0].request.messages[1].content, /Old session task|old session result/)
  calls[0].resolve({ text: "- New session outline", modelLabel: "acme/model-a" })
  await flush()
  await request
  const rows = buildDigestRows(engine.view(), 80, COLORS, "")
  assert.match(allText(rows), /New session outline/)
  assert.doesNotMatch(allText(rows), /old session result/)
  engine.destroy()
})
