import test from "node:test"
import assert from "node:assert/strict"
import {
  beginSessionRefresh,
  blankSessionState,
  createSerialGate,
  sessionSnapshot,
} from "../src/session-snapshot.mjs"

function state(sessionID, text = "hello") {
  return {
    sessionID,
    snapshots: [{ id: "s1", signature: "sig", time: 1, todos: [], done: 0 }],
    current: { id: "s1", signature: "sig", time: 1, todos: [], done: 0 },
    messages: [{ id: "m1", type: "user", text }],
    revert: { messageID: "m2" },
    loaded: true,
    error: null,
  }
}

test("switching sessions blanks immediately, before refresh completes", () => {
  const old = state("ses_old", "old session prompt")
  const next = beginSessionRefresh(old, "ses_new")
  assert.equal(next.sessionID, "ses_new")
  assert.deepEqual(next.messages, [])
  assert.deepEqual(next.snapshots, [])
  assert.equal(next.current, null)
  assert.equal(next.revert, null)
  assert.equal(next.loaded, false)
  assert.notEqual(next.messages, old.messages)
  assert.equal(old.messages[0].text, "old session prompt", "old state is not mutated")
})

test("a same-session refresh preserves the current snapshot", () => {
  const old = state("ses_one")
  assert.equal(beginSessionRefresh(old, "ses_one"), old)
})

test("sessionSnapshot never pairs a new session id with old messages", () => {
  const old = state("ses_old", "secret old prompt")
  const isolated = sessionSnapshot(old, "ses_new")
  assert.equal(isolated.sessionID, "ses_new")
  assert.deepEqual(isolated.messages, [])
  assert.equal(isolated.revert, null)

  const same = sessionSnapshot(old, "ses_old")
  assert.equal(same, old)
  assert.deepEqual(sessionSnapshot(old, ""), blankSessionState(null))
})

test("the refresh gate accepts only the newest response", () => {
  const gate = createSerialGate()
  const first = gate.begin()
  const second = gate.begin()
  assert.equal(gate.isCurrent(first), false)
  assert.equal(gate.isCurrent(second), true)
  const third = gate.begin()
  assert.equal(gate.isCurrent(second), false)
  assert.equal(gate.isCurrent(third), true)
})
