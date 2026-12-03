import test from "node:test"
import assert from "node:assert/strict"
import { sourceErrorState, sourceFingerprint, sourceStateFor } from "../src/source-state.mjs"

function message(id, parts) {
  return { id, type: "assistant", parts }
}

const first = [message("m1", [{ id: "p1", type: "text", text: "hello" }])]

test("an unchanged read returns the previous state untouched", () => {
  const state = sourceStateFor(null, "ses_1", first, null).state
  const again = sourceStateFor(state, "ses_1", [...first], null)
  assert.equal(again.changed, false)
  assert.equal(again.state, state, "the same object is published, so solid does not notify")
})

test("streaming growth and new parts are changes", () => {
  const state = sourceStateFor(null, "ses_1", first, null).state
  const grown = [{ ...first[0], parts: [{ ...first[0].parts[0], text: "hello world" }] }]
  assert.equal(sourceStateFor(state, "ses_1", grown, null).changed, true)

  const extra = [{ ...first[0], parts: [...first[0].parts, { id: "p2", type: "text", text: "!" }] }]
  assert.equal(sourceStateFor(state, "ses_1", extra, null).changed, true)
})

test("a part status change or a revert change is a change", () => {
  const state = sourceStateFor(null, "ses_1", first, null).state
  const tool = [message("m1", [{ id: "p1", type: "tool", state: { status: "running" } }])]
  const running = sourceStateFor(state, "ses_1", tool, null).state
  assert.equal(sourceStateFor(running, "ses_1", [message("m1", [{ id: "p1", type: "tool", state: { status: "completed" } }])], null).changed, true)
  assert.equal(sourceStateFor(state, "ses_1", first, { messageID: "m1" }).changed, true)
})

test("a session switch always publishes a new state", () => {
  const state = sourceStateFor(null, "ses_1", first, null).state
  const switched = sourceStateFor(state, "ses_2", first, null)
  assert.equal(switched.changed, true)
  assert.equal(switched.state.sessionID, "ses_2")
})

test("a repeating error is not a change; a different error is", () => {
  const state = sourceStateFor(null, "ses_1", first, null).state
  const failed = sourceErrorState(state, "ses_1", "network down")
  assert.equal(failed.changed, true)
  assert.equal(failed.state.error, "network down")
  const repeated = sourceErrorState(failed.state, "ses_1", "network down")
  assert.equal(repeated.changed, false)
  assert.equal(repeated.state, failed.state)
  assert.equal(sourceErrorState(failed.state, "ses_1", "timeout").changed, true)
  assert.equal(sourceErrorState(failed.state, "ses_2", "network down").changed, true)
})

test("the fingerprint tolerates missing parts and message wrappers", () => {
  assert.equal(sourceFingerprint(null, null), "|0")
  const wrapped = { info: { id: "m1", parts: [{ type: "text", text: "hi" }] } }
  assert.equal(sourceFingerprint([wrapped], null), sourceFingerprint([wrapped], null))
})
