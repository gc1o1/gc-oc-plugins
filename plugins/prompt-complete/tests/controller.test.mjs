import test from "node:test"
import assert from "node:assert/strict"
import { createCompleter } from "../controller.js"

const flush = async () => { for (let i = 0; i < 8; ++i) await Promise.resolve() }
const LIST = { suffixes: [" and add tests", " to be safe", " and write docs"], model: "x/y", ms: 123 }
function harness(options = {}) {
  let time = 0, text = "Please improve this function", scope = "s1", atEnd = true
  const inserted = [], calls = [], editor = { insertText(s) { inserted.push(s); text += s } }
  let focused = true
  const snapshot = () => focused ? { editor, scope, text, cursor: text.length, atEnd } : null
  const controller = createCompleter({
    options, now: () => time, snapshot,
    request(s, signal) { return new Promise((resolve, reject) => calls.push({ s, signal, resolve, reject })) },
  })
  return {
    controller, calls, inserted,
    advance(ms) { time += ms; controller.poll() },
    edit(value) { text = value; controller.poll() },
    blur() { focused = false; controller.poll() },
    focus() { focused = true; controller.poll() },
    scope(value) { scope = value; controller.poll() },
    caretEnd(value) { atEnd = value; controller.poll() },
    get text() { return text },
  }
}

test("candidates arrive only on demand; accept inserts the picked one", async () => {
  const h = harness()
  h.advance(0); h.advance(100000); await flush()
  assert.equal(h.calls.length, 0, "nothing is requested without Alt+C")
  assert.equal(h.controller.trigger(), true); await flush()
  assert.equal(h.calls.length, 1)
  h.calls[0].resolve(LIST); await flush()
  assert.equal(h.controller.state.status, "ready")
  assert.deepEqual(h.controller.state.suffixes, LIST.suffixes)
  assert.deepEqual(h.inserted, [])
  assert.equal(h.controller.accept(1), true)
  assert.deepEqual(h.inserted, [" to be safe"])
  assert.equal(h.controller.accept(), false, "the list is consumed after insertion")
  h.advance(90000); await flush()
  assert.equal(h.calls.length, 1, "acceptance must not start an endless suggestion chain")
})

for (const [name, invalidate] of [
  ["typing", h => h.edit("Another draft completely")],
  ["switching sessions", h => h.scope("s2")],
  ["focus loss", h => h.blur()],
  ["moving caret", h => h.caretEnd(false)],
]) test("obsolete request cancelled after " + name, async () => {
  const h = harness()
  h.controller.trigger(); await flush()
  invalidate(h)
  assert.equal(h.calls[0].signal.aborted, true)
  h.calls[0].resolve({ suffixes: [" stale"] }); await flush()
  assert.notEqual(h.controller.state.status, "ready")
  assert.equal(h.controller.accept(), false)
  assert.deepEqual(h.inserted, [])
})

test("accept rechecks snapshot even between polling ticks", async () => {
  let live = true
  const editor = { insertText() { throw new Error("must not insert") } }
  const s = { editor, scope: "s", text: "Fix this", cursor: 8, atEnd: true }
  const controller = createCompleter({ snapshot: () => live ? s : null, request: async () => ({ suffixes: [" safely"] }) })
  controller.trigger(); await flush()
  assert.equal(controller.state.status, "ready")
  live = false
  assert.equal(controller.accept(), false)
})

test("Escape dismisses the list and ignores the late reply", async () => {
  const h = harness()
  h.controller.trigger(); await flush()
  assert.equal(h.controller.dismiss(), true)
  h.calls[0].resolve({ suffixes: [" hidden"] }); await flush()
  assert.equal(h.controller.state.status, "idle")
  assert.equal(h.controller.dismiss(), false)
  assert.deepEqual(h.inserted, [])
})

test("released requests never wedge the completer, even if cancellation is ignored", async () => {
  const h = harness()
  h.controller.trigger(); await flush()
  assert.equal(h.calls.length, 1)
  h.edit("Please use another prefix")
  assert.equal(h.controller.trigger(), true); await flush()
  assert.equal(h.calls.length, 2, "a cancelled request must not block new work")
  assert.equal(h.calls[0].signal.aborted, true)
  h.calls[0].resolve({ suffixes: [" stale"] }); await flush()
  assert.notEqual(h.controller.state.status, "ready", "a late stale reply must be ignored")
  h.calls[1].resolve(LIST); await flush()
  assert.equal(h.controller.state.status, "ready")
  assert.deepEqual(h.controller.state.suffixes, LIST.suffixes)
})

test("a new request cancels and replaces the in-flight one", async () => {
  const h = harness()
  h.controller.trigger(); await flush()
  assert.equal(h.controller.trigger(), true); await flush()
  assert.equal(h.calls.length, 2)
  assert.equal(h.calls[0].signal.aborted, true)
  h.calls[1].resolve(LIST); await flush()
  assert.equal(h.controller.state.status, "ready")
  h.calls[0].reject(new Error("cancelled")); await flush()
  assert.equal(h.controller.state.status, "ready")
})

test("manual requests explain why they were refused", async () => {
  const h = harness()
  h.blur()
  assert.equal(h.controller.trigger(), false)
  assert.equal(h.controller.lastReason, "no-prompt")
  h.focus(); h.caretEnd(false)
  assert.equal(h.controller.trigger(), false)
  assert.equal(h.controller.lastReason, "caret")
  h.caretEnd(true); h.edit(":native command")
  assert.equal(h.controller.trigger(), false)
  assert.equal(h.controller.lastReason, "draft")
  h.edit("Please improve this function")
  assert.equal(h.controller.trigger(), true); await flush()
  assert.equal(h.calls.length, 1)
})

test("timeout reports an error and releases the slot", async () => {
  const h = harness()
  h.controller.trigger(); await flush()
  h.advance(10001)
  assert.equal(h.calls[0].signal.aborted, true)
  assert.match(h.controller.state.error, /timed out/)
  h.calls[0].reject(new Error("cancelled")); await flush()
  assert.equal(h.calls.length, 1)
  assert.equal(h.controller.trigger(), true); await flush()
  assert.equal(h.calls.length, 2, "a timed-out request must not block new work")
})

test("empty replies report no suggestion, and stop() aborts active work", async () => {
  const h = harness()
  h.controller.trigger(); await flush()
  h.calls[0].resolve({ suffixes: [] }); await flush()
  assert.equal(h.controller.state.status, "error")
  assert.match(h.controller.state.error, /No suggestion/)
  assert.equal(h.controller.trigger(), true); await flush()
  assert.equal(h.calls.length, 2)
  h.controller.stop()
  assert.equal(h.calls[1].signal.aborted, true)
  h.calls[1].resolve(LIST); await flush()
  assert.equal(h.controller.state.status, "idle")
})
