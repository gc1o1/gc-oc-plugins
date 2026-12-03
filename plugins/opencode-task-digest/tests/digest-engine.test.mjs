import test from "node:test"
import assert from "node:assert/strict"
import { createDigestEngine } from "../src/digest-engine.mjs"
import { digestCoverage, keyedWindows, taskKey } from "../src/digest-data.mjs"
import { runTextJob } from "../src/digest-llm.mjs"

async function flush() {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
}

function makeTimers() {
  let seq = 0
  const items = []
  return {
    setTimer(fn, ms) {
      const item = { id: ++seq, fn, ms, cancelled: false, ran: false }
      items.push(item)
      return item.id
    },
    clearTimer(id) {
      const item = items.find((entry) => entry.id === id)
      if (item) item.cancelled = true
    },
    pending() {
      return items.filter((item) => !item.cancelled && !item.ran)
    },
    get(id) {
      return items.find((item) => item.id === id)
    },
    run(id) {
      const item = items.find((entry) => entry.id === id)
      if (!item || item.cancelled || item.ran) return false
      item.ran = true
      item.fn()
      return true
    },
    runNext() {
      const item = this.pending()[0]
      return item ? this.run(item.id) : false
    },
  }
}

function deferred(listenAbort = false) {
  const calls = []
  const complete = (request) => new Promise((resolve, reject) => {
    const call = { request, resolve, reject }
    if (listenAbort) {
      request.signal?.addEventListener("abort", () => {
        const error = new Error("aborted")
        error.name = "AbortError"
        reject(error)
      }, { once: true })
    }
    calls.push(call)
  })
  return { calls, complete }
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

function session(text = "Fix the parser") {
  return [
    prompt("u1", text),
    assistant("a1", [
      output("x1", "Found the failing branch."),
      tool("t1", "bash", { command: "pnpm test" }, "3 failing"),
    ]),
  ]
}

function makeEngine(options = {}, messages = session()) {
  const timers = makeTimers()
  const io = deferred()
  let clock = 10_000
  const updates = []
  const logs = []
  const engine = createDigestEngine({
    complete: io.complete,
    now: () => clock,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    onUpdate: () => updates.push(1),
    log: (line) => logs.push(line),
    options,
  })
  engine.setSource({ sessionID: "ses_test", messages, running: true })
  engine.setVisible(true)
  return {
    engine,
    timers,
    io,
    updates,
    logs,
    tick(ms = 1000) {
      clock += ms
    },
    now: () => clock,
  }
}

async function resolveNext(harness, value) {
  const call = harness.io.calls[harness.io.calls.length - 1]
  assert.ok(call, "expected a model call")
  call.resolve(value)
  await flush()
  return call
}

async function resolveCall(harness, index, value) {
  const call = harness.io.calls[index]
  assert.ok(call, `expected model call ${index}`)
  call.resolve(value)
  await flush()
  return call
}

test("regenerate rebuilds a current digest from empty coverage, retaining fallback on failures", async () => {
  const h = makeEngine({ maxAttempts: 1 })
  let request = h.engine.refreshNow()
  await resolveNext(h, { text: "- old good" }); await request
  const entry = h.engine.entryForTest(taskKey("ses_test", "u1"))
  const oldSeen = { ...entry.seen }
  h.engine.regenerate()
  assert.equal(h.engine.view().entry.text, "- old good")
  assert.equal(h.engine.view().entry.rebuilding, true)
  request = h.engine.refreshNow()
  const sent = h.io.calls.at(-1).request
  assert.equal(sent.entry.text, "")
  assert.deepEqual(sent.entry.seen, {})
  assert.doesNotMatch(sent.messages[1].content, /old good|outline so far/)
  assert.match(sent.messages[1].content, /Found the failing branch/)
  await resolveNext(h, { text: '<tool_call name="x">secret</tool_call>' }); await request
  assert.equal(h.engine.view().entry.text, "- old good")
  assert.deepEqual(entry.seen, oldSeen)
  assert.deepEqual(entry.rebuild.seen, {})
  assert.equal(h.engine.view().entry.failed, true)
  assert.equal(await h.engine.refreshNow(), false)
  h.engine.retry()
  request = h.engine.refreshNow()
  await resolveNext(h, { text: "- fresh" }); await request
  assert.equal(h.engine.view().entry.text, "- fresh")
  assert.equal(h.engine.view().entry.rebuilding, false)
  assert.equal(h.engine.view().entry.pendingEvents, 0)
})

test("legacy malformed cache is neither shown nor sent during regeneration", async () => {
  const h = makeEngine()
  let request = h.engine.refreshNow()
  await resolveNext(h, { text: "- old" }); await request
  h.engine.entryForTest(taskKey("ses_test", "u1")).text = '<tool_call name="x">secret</tool_call>'
  assert.equal(h.engine.view().entry.text, "")
  h.engine.regenerate()
  request = h.engine.refreshNow()
  assert.doesNotMatch(JSON.stringify(h.io.calls.at(-1).request.messages), /secret|tool_call/)
  await resolveNext(h, { text: "- clean" }); await request
  assert.equal(h.engine.view().entry.text, "- clean")
})

test("multi-batch rebuild covers later changes without publishing partial work", async () => {
  const messages = [prompt("u1", "Large"), assistant("a1", Array.from({ length: 8 }, (_, i) => output(`x${i}`, `event ${i} ` + "z".repeat(220))))]
  const h = makeEngine({ maxInputChars: 1000 }, messages)
  const entry = h.engine.entryForTest(taskKey("ses_test", "u1"))
  entry.text = "- fallback"
  entry.seen = Object.fromEntries(keyedWindows("ses_test", messages)[0].events.map(e => [e.key, e.hash]))
  h.engine.regenerate()
  let round = 0
  while (h.engine.view().entry.rebuilding && round < 20) {
    const request = h.engine.refreshNow()
    assert.equal(h.engine.view().entry.text, "- fallback")
    if (round === 1) {
      messages[1].content.push(output("later", "later change"))
      h.engine.setSource({ sessionID: "ses_test", messages, running: true })
      await resolveNext(h, { text: "- stale" }); await request
    } else {
      await resolveNext(h, { text: `- rebuilt ${round}` }); await request
    }
    round++
  }
  assert.ok(round > 2 && round < 20)
  assert.equal(h.engine.view().entry.pendingEvents, 0)
  assert.equal(digestCoverage(keyedWindows("ses_test", messages)[0].events, entry.seen).pending, 0)
  assert.ok(h.io.calls.some(call => call.request.messages[1].content.includes("later change")))
})

test("removing a staged-only event restarts the rebuild without losing the fallback or surviving events", async () => {
  const base = [output("base", "original result")]
  const h = makeEngine({ maxInputChars: 1000 }, [prompt("u1", "Task"), assistant("a1", base)])
  let request = h.engine.refreshNow()
  await resolveNext(h, { text: "- fallback" }); await request
  const entry = h.engine.entryForTest(taskKey("ses_test", "u1"))
  const committed = { ...entry.seen }
  const additions = Array.from({ length: 8 }, (_, i) => output(`x${i}`, `event ${i} ` + "z".repeat(220)))
  const messages = [prompt("u1", "Task"), assistant("a1", [...base, ...additions])]
  h.engine.setSource({ sessionID: "ses_test", messages })
  h.engine.regenerate()
  request = h.engine.refreshNow()
  await resolveNext(h, { text: "- staged partial" }); await request
  const events = keyedWindows("ses_test", messages)[0].events
  const stagedOnly = events.find(e => entry.rebuild.seen[e.key] && !committed[e.key])
  assert.ok(stagedOnly, "first batch covers a staged-only event")
  const removed = additions.find(part => stagedOnly.text.includes(part.text.slice(0, 16)))
  assert.ok(removed)
  const late = h.engine.refreshNow()
  const lateIndex = h.io.calls.length - 1
  const surviving = [prompt("u1", "Task"), assistant("a1", [...base, ...additions.filter(p => p !== removed)])]
  h.engine.setSource({ sessionID: "ses_test", messages: surviving })
  assert.equal(h.io.calls[lateIndex].request.signal.aborted, true)
  assert.equal(h.engine.view().entry.text, "- fallback")
  assert.equal(h.engine.view().entry.rebuilding, true)
  assert.deepEqual(entry.seen, committed)
  assert.deepEqual(entry.rebuild.seen, {})
  assert.equal(entry.calls, 2, "restart does not reset the call budget")
  request = h.engine.refreshNow()
  assert.doesNotMatch(h.io.calls.at(-1).request.messages[1].content, /staged partial|outline so far/)
  await resolveCall(h, lateIndex, { text: "- stale removed event" }); await late
  assert.equal(h.engine.view().entry.text, "- fallback")
  assert.equal(h.engine.view().entry.pending, true, "late result cannot clear the new request")
  await resolveNext(h, { text: "- fresh partial" }); await request
  let rounds = 1
  while (h.engine.view().entry.rebuilding && rounds < 20) {
    assert.equal(h.engine.view().entry.text, "- fallback")
    request = h.engine.refreshNow()
    await resolveNext(h, { text: `- fresh ${rounds}` }); await request
    rounds++
  }
  assert.ok(rounds > 1 && rounds < 20)
  assert.equal(h.engine.view().entry.rebuilding, false)
  assert.notEqual(h.engine.view().entry.text, "- fallback")
  assert.equal(digestCoverage(keyedWindows("ses_test", surviving)[0].events, entry.seen).pending, 0)
  assert.equal(digestCoverage(keyedWindows("ses_test", surviving)[0].events, entry.seen).gone, 0)
})

test("removing committed coverage invalidates the fallback without publishing partial rebuilds", async () => {
  const base = [output("a", "committed one"), output("b", "committed two")]
  const h = makeEngine({ maxInputChars: 1000 }, [prompt("u1", "Task"), assistant("a1", base)])
  let request = h.engine.refreshNow()
  await resolveNext(h, { text: "- fallback" }); await request
  const additions = Array.from({ length: 6 }, (_, i) => output(`x${i}`, `event ${i} ` + "z".repeat(220)))
  const messages = [prompt("u1", "Task"), assistant("a1", [...base, ...additions])]
  h.engine.setSource({ sessionID: "ses_test", messages })
  h.engine.regenerate()
  request = h.engine.refreshNow()
  await resolveNext(h, { text: "- partial" }); await request
  const late = h.engine.refreshNow()
  const lateIndex = h.io.calls.length - 1
  const surviving = [prompt("u1", "Task"), assistant("a1", [base[0], ...additions])]
  h.engine.setSource({ sessionID: "ses_test", messages: surviving })
  assert.equal(h.io.calls[lateIndex].request.signal.aborted, true)
  assert.equal(h.engine.view().entry.text, "")
  assert.equal(h.engine.view().entry.rebuilding, true)
  assert.match(h.engine.view().entry.resetReason, /removed/)
  await resolveCall(h, lateIndex, { text: "- stale" }); await late
  let rounds = 0
  while (h.engine.view().entry.rebuilding && rounds < 20) {
    assert.equal(h.engine.view().entry.text, "")
    request = h.engine.refreshNow()
    await resolveNext(h, { text: `- rebuilt ${rounds}` }); await request
    rounds++
  }
  assert.ok(rounds > 1 && rounds < 20)
  const entry = h.engine.entryForTest(taskKey("ses_test", "u1"))
  assert.equal(digestCoverage(keyedWindows("ses_test", surviving)[0].events, entry.seen).pending, 0)
})

test("removing an event only in the in-flight batch aborts it without discarding valid staged work", async () => {
  const base = [output("base", "original")]
  const h = makeEngine({ maxInputChars: 1000 }, [prompt("u1", "Task"), assistant("a1", base)])
  let request = h.engine.refreshNow()
  await resolveNext(h, { text: "- fallback" }); await request
  const additions = Array.from({ length: 8 }, (_, i) => output(`x${i}`, `event ${i} ` + "z".repeat(220)))
  const messages = [prompt("u1", "Task"), assistant("a1", [...base, ...additions])]
  h.engine.setSource({ sessionID: "ses_test", messages })
  h.engine.regenerate()
  request = h.engine.refreshNow()
  await resolveNext(h, { text: "- staged" }); await request
  const entry = h.engine.entryForTest(taskKey("ses_test", "u1"))
  const stagedSeen = { ...entry.rebuild.seen }
  const late = h.engine.refreshNow()
  const lateIndex = h.io.calls.length - 1
  const event = keyedWindows("ses_test", messages)[0].events.find(e => !stagedSeen[e.key] && h.io.calls[lateIndex].request.messages[1].content.includes(e.text.slice(0, 16)))
  assert.ok(event)
  const removed = additions.find(p => event.text.includes(p.text.slice(0, 16)))
  assert.ok(removed)
  const surviving = [prompt("u1", "Task"), assistant("a1", [...base, ...additions.filter(p => p !== removed)])]
  h.engine.setSource({ sessionID: "ses_test", messages: surviving })
  assert.equal(h.io.calls[lateIndex].request.signal.aborted, true)
  await resolveCall(h, lateIndex, { text: "- stale" }); await late
  assert.equal(h.engine.view().entry.text, "- fallback")
  assert.equal(h.engine.view().entry.rebuilding, true)
  assert.deepEqual(entry.rebuild.seen, stagedSeen)
  assert.equal(entry.rebuild.text, "- staged")
})

async function finalEventRace() {
  const base = output("base", "original result")
  const middle = output("middle", "middle " + "m".repeat(500))
  const last = output("last", "last " + "z".repeat(500))
  const h = makeEngine({ maxInputChars: 1000, maxCalls: 2 }, [prompt("u1", "Task"), assistant("a1", [base])])
  let request = h.engine.refreshNow()
  await resolveNext(h, { text: "- fallback", modelLabel: "acme/old" }); await request
  const messages = [prompt("u1", "Task"), assistant("a1", [base, middle, last])]
  h.engine.setSource({ sessionID: "ses_test", messages })
  h.engine.regenerate()
  request = h.engine.refreshNow()
  await resolveNext(h, { text: "- complete surviving outline", modelLabel: "acme/fresh" }); await request
  const entry = h.engine.entryForTest(taskKey("ses_test", "u1"))
  assert.equal(h.engine.view().entry.text, "- fallback")
  assert.equal(h.engine.view().entry.pendingEvents, 1, "only the final event remains")
  const stagedAt = entry.updatedAt
  h.tick(1000)
  const late = h.engine.refreshNow()
  const lateIndex = h.io.calls.length - 1
  assert.match(h.io.calls[lateIndex].request.messages[1].content, /last z/)
  return { h, base, middle, last, entry, late, lateIndex, stagedAt }
}

test("removing the only in-flight event commits complete staged coverage without a call", async () => {
  const { h, base, middle, entry, late, lateIndex, stagedAt } = await finalEventRace()
  const surviving = [prompt("u1", "Task"), assistant("a1", [base, middle])]
  const calls = h.io.calls.length
  h.engine.setSource({ sessionID: "ses_test", messages: surviving })
  assert.equal(h.io.calls[lateIndex].request.signal.aborted, true)
  assert.equal(h.engine.view().entry.text, "- complete surviving outline")
  assert.equal(h.engine.view().entry.rebuilding, false)
  assert.equal(h.engine.view().entry.pendingEvents, 0)
  assert.equal(entry.model, "acme/fresh")
  assert.equal(entry.updatedAt, stagedAt)
  assert.equal(entry.lastAttemptAt, h.now())
  assert.equal(entry.calls, 2, "completion does not reset the call budget")
  const coverage = digestCoverage(keyedWindows("ses_test", surviving)[0].events, entry.seen)
  assert.equal(coverage.upToDate, true)
  assert.equal(h.io.calls.length, calls)
  assert.equal(await h.engine.refreshNow(), false)
  h.engine.retry()
  assert.equal(await h.engine.refreshNow(), false)
  assert.equal(h.io.calls.length, calls)
  await resolveCall(h, lateIndex, { text: "- stale" }); await late
  assert.equal(h.engine.view().entry.text, "- complete surviving outline")
})

test("a new event in the removal race keeps the fallback until the new batch succeeds", async () => {
  const { h, base, middle, entry, late, lateIndex } = await finalEventRace()
  const newEvent = output("new", "new result")
  const surviving = [prompt("u1", "Task"), assistant("a1", [base, middle, newEvent])]
  h.engine.setSource({ sessionID: "ses_test", messages: surviving })
  assert.equal(h.engine.view().entry.text, "- fallback")
  assert.equal(h.engine.view().entry.rebuilding, true)
  assert.equal(h.engine.view().entry.pendingEvents, 1)
  assert.equal(entry.calls, 2)
  assert.equal(await h.engine.refreshNow(), false, "the call budget remains bounded")
  h.engine.retry()
  const next = h.engine.refreshNow()
  assert.match(h.io.calls.at(-1).request.messages[1].content, /new result/)
  const active = h.engine.activeForTest()
  await resolveCall(h, lateIndex, { text: "- stale" }); await late
  assert.deepEqual(h.engine.activeForTest(), active)
  assert.equal(h.engine.view().entry.text, "- fallback")
  assert.equal(h.engine.view().entry.pending, true)
  await resolveNext(h, { text: "- rebuilt with new event", modelLabel: "acme/fresh" }); await next
  assert.equal(h.engine.view().entry.text, "- rebuilt with new event")
  assert.equal(digestCoverage(keyedWindows("ses_test", surviving)[0].events, entry.seen).upToDate, true)
})

test("removing committed coverage during the final request discards the fallback and staged output", async () => {
  const { h, middle, entry, late, lateIndex } = await finalEventRace()
  const surviving = [prompt("u1", "Task"), assistant("a1", [middle])]
  h.engine.setSource({ sessionID: "ses_test", messages: surviving })
  assert.equal(h.engine.view().entry.text, "")
  assert.equal(h.engine.view().entry.rebuilding, true)
  assert.deepEqual(entry.rebuild.seen, {})
  assert.equal(entry.calls, 2)
  h.engine.retry()
  const next = h.engine.refreshNow()
  await resolveCall(h, lateIndex, { text: "- stale" }); await late
  assert.equal(h.engine.view().entry.text, "")
  assert.equal(h.engine.view().entry.pending, true)
  await resolveNext(h, { text: "- surviving result" }); await next
  assert.equal(h.engine.view().entry.text, "- surviving result")
  assert.equal(digestCoverage(keyedWindows("ses_test", surviving)[0].events, entry.seen).upToDate, true)
})

test("removing all events without staged output waits for activity and ignores a late result", async () => {
  const base = output("base", "original")
  const h = makeEngine({}, [prompt("u1", "Task"), assistant("a1", [base])])
  let request = h.engine.refreshNow()
  await resolveNext(h, { text: "- fallback" }); await request
  h.engine.regenerate()
  const late = h.engine.refreshNow()
  const lateIndex = h.io.calls.length - 1
  h.engine.setSource({ sessionID: "ses_test", messages: [prompt("u1", "Task")] })
  const entry = h.engine.entryForTest(taskKey("ses_test", "u1"))
  assert.equal(h.io.calls[lateIndex].request.signal.aborted, true)
  assert.equal(h.engine.view().entry.text, "")
  assert.equal(h.engine.view().entry.totalEvents, 0)
  assert.equal(h.engine.view().entry.rebuilding, true)
  assert.equal(entry.calls, 1)
  assert.equal(await h.engine.refreshNow(), false)
  h.engine.retry()
  assert.equal(await h.engine.refreshNow(), false)
  assert.equal(h.io.calls.length, 2)
  const messages = [prompt("u1", "Task"), assistant("a2", [output("new", "new activity")])]
  h.engine.setSource({ sessionID: "ses_test", messages })
  request = h.engine.refreshNow()
  await resolveCall(h, lateIndex, { text: "- stale" }); await late
  assert.equal(h.engine.view().entry.text, "")
  assert.equal(h.engine.view().entry.pending, true)
  await resolveNext(h, { text: "- new activity" }); await request
  assert.equal(h.engine.view().entry.text, "- new activity")
})

test("a fresh g after removal is not overwritten by the aborted response", async () => {
  const { h, base, middle, late, lateIndex } = await finalEventRace()
  h.engine.setSource({ sessionID: "ses_test", messages: [prompt("u1", "Task"), assistant("a1", [base, middle])] })
  assert.equal(h.engine.view().entry.text, "- complete surviving outline")
  h.engine.regenerate()
  const next = h.engine.refreshNow()
  assert.equal(h.engine.view().entry.rebuilding, true)
  const active = h.engine.activeForTest()
  await resolveCall(h, lateIndex, { text: "- stale" }); await late
  assert.deepEqual(h.engine.activeForTest(), active)
  assert.equal(h.engine.view().entry.text, "- complete surviving outline")
  await resolveNext(h, { text: "- regenerated again" }); await next
  assert.equal(h.engine.view().entry.text, "- regenerated again")
})

test("regeneration rejects late responses on restart, task/session switch, revert, close and update", async () => {
  for (const action of ["restart", "task", "session", "revert", "close", "update"]) {
    const messages = [prompt("u1", "First"), assistant("a1", [output("x1", "first")]), prompt("u2", "Second"), assistant("a2", [output("x2", "second")])]
    const h = makeEngine({}, messages)
    h.engine.regenerate()
    const request = h.engine.refreshNow()
    if (action === "restart") h.engine.regenerate()
    if (action === "task") h.engine.previousTask()
    if (action === "session") h.engine.setSource({ sessionID: "other", messages })
    if (action === "revert") h.engine.setSource({ sessionID: "ses_test", messages, revert: "a2" })
    if (action === "close") h.engine.setVisible(false)
    if (action === "update") h.engine.setSource({ sessionID: "ses_test", messages: [...messages, assistant("a3", [output("x3", "new")])] })
    await resolveNext(h, { text: "- stale" }); await request
    assert.notEqual(h.engine.entryForTest(taskKey("ses_test", "u2"))?.text, "- stale", action)
  }
})

test("regeneration does nothing while invisible or without a task or events", async () => {
  for (const messages of [session(), [], [prompt("u1", "No activity")]]) {
    const h = makeEngine({}, messages)
    if (messages.length > 1) h.engine.setVisible(false)
    h.engine.regenerate()
    assert.equal(await h.engine.refreshNow(), false)
    assert.equal(h.io.calls.length, 0)
  }
})

test("regeneration of a pinned task leaves the latest task untouched", async () => {
  const messages = [prompt("u1", "First"), assistant("a1", [output("x1", "first")]), prompt("u2", "Second"), assistant("a2", [output("x2", "second")])]
  const h = makeEngine({}, messages)
  let request = h.engine.refreshNow()
  await resolveNext(h, { text: "- latest" }); await request
  h.engine.previousTask()
  h.engine.regenerate()
  request = h.engine.refreshNow()
  assert.equal(h.io.calls.at(-1).request.task.promptID, "u1")
  await resolveNext(h, { text: "- first fresh" }); await request
  h.engine.latestTask()
  assert.equal(h.engine.view().entry.text, "- latest")
})

test("all rebuild failure forms keep the fallback and stop at the call budget", async () => {
  for (const kind of ["empty", "truncated", "network"]) {
    const h = makeEngine({ maxCalls: 1, maxAttempts: 4 })
    let request = h.engine.refreshNow()
    await resolveNext(h, { text: "- fallback" }); await request
    h.engine.regenerate()
    request = h.engine.refreshNow()
    if (kind === "network") { h.io.calls.at(-1).reject(new Error("network failure")); await request }
    else { await resolveNext(h, kind === "empty" ? { text: " " } : { text: "- incomplete", truncated: true }); await request }
    assert.equal(h.engine.view().entry.text, "- fallback", kind)
    assert.equal(h.engine.view().entry.limitReached, true, kind)
    assert.equal(h.engine.view().entry.pendingEvents, 2, kind)
    assert.equal(await h.engine.refreshNow(), false, kind)
  }
})

test("does no digest work while the full-screen view is closed", async () => {
  const harness = makeEngine()
  harness.engine.setVisible(false)
  const result = await harness.engine.refreshNow()
  assert.equal(result, false)
  assert.equal(harness.io.calls.length, 0)
  assert.equal(harness.timers.pending().filter((item) => item.ms === 900).length, 0)
})

test("true debounce restarts on source changes and ignores unchanged refreshes", async () => {
  const harness = makeEngine()
  const debounce = harness.engine.options.debounceMs
  const first = harness.timers.pending().find((item) => item.ms === debounce)
  assert.ok(first)

  // A real event change restarts the quiet period: the old timer is
  // cancelled and a fresh one is armed.
  const changed = session()
  changed[1].content.push(output("x2", "new event"))
  harness.engine.setSource({ sessionID: "ses_test", messages: changed, running: true })
  const second = harness.timers.pending().find((item) => item.ms === debounce)
  assert.ok(second)
  assert.notEqual(second.id, first.id)
  assert.equal(harness.timers.get(first.id).cancelled, true)

  // An unchanged periodic refresh must not delay an armed timer.
  harness.engine.setSource({ sessionID: "ses_test", messages: changed, running: true })
  const third = harness.timers.pending().find((item) => item.ms === debounce)
  assert.equal(third.id, second.id)
  assert.equal(harness.timers.get(second.id).cancelled, false)

  harness.timers.run(third.id)
  assert.equal(harness.io.calls.length, 1)
  await resolveNext(harness, { text: "- Done" })
})

test("streaming the latest task does not restart a pinned older task's debounce", () => {
  const messages = [
    prompt("u1", "First task"),
    assistant("a1", [output("x1", "first result")]),
    prompt("u2", "Second task"),
    assistant("a2", [output("x2", "second result")]),
  ]
  const harness = makeEngine({}, messages)
  const debounce = harness.engine.options.debounceMs
  harness.engine.previousTask() // pin u1
  const pinned = harness.timers.pending().find((item) => item.ms === debounce)
  assert.ok(pinned, "expected a debounce timer for the pinned task")

  // Activity in the latest task changes the window set, but not the shown
  // (pinned) task. Its quiet period must keep running.
  const latestChanged = messages.map((message) =>
    message.id === "a2"
      ? assistant("a2", [...message.content, output("x3", "latest streaming")])
      : message,
  )
  harness.engine.setSource({ sessionID: "ses_test", messages: latestChanged, running: true })
  const stillPinned = harness.timers.pending().find((item) => item.ms === debounce)
  assert.equal(stillPinned.id, pinned.id)
  assert.equal(harness.timers.get(pinned.id).cancelled, false)

  // Activity in the pinned task itself still restarts its quiet period.
  const pinnedChanged = messages.map((message) =>
    message.id === "a1"
      ? assistant("a1", [...message.content, output("x4", "pinned streaming")])
      : message,
  )
  harness.engine.setSource({ sessionID: "ses_test", messages: pinnedChanged, running: true })
  const restarted = harness.timers.pending().find((item) => item.ms === debounce)
  assert.notEqual(restarted.id, pinned.id)
  assert.equal(harness.timers.get(pinned.id).cancelled, true)
})

test("updates incrementally from the previous outline plus new events", async () => {
  const harness = makeEngine()
  const first = harness.engine.refreshNow()
  assert.equal(harness.io.calls.length, 1)
  const request = harness.io.calls[0].request
  assert.match(request.messages[0].content, /Never reveal private reasoning/)
  assert.match(request.messages[1].content, /<task>\nFix the parser\n<\/task>/)
  assert.match(request.messages[1].content, /\[output\] Found the failing branch/)
  assert.match(request.messages[1].content, /\[tool\] bash/)
  await resolveNext(harness, { text: "- Parser bug\n  - tests fail", modelLabel: "acme/model-a" })
  await first
  assert.equal(harness.engine.view().entry.text, "- Parser bug\n  - tests fail")
  assert.equal(harness.engine.view().entry.pendingEvents, 0)
  assert.equal(harness.engine.view().entry.model, "acme/model-a")

  const messages = session()
  messages[1].content.push(output("x2", "Second result"))
  harness.engine.setSource({ sessionID: "ses_test", messages, running: true })
  const second = harness.engine.refreshNow()
  assert.equal(harness.io.calls.length, 2)
  const content = harness.io.calls[1].request.messages[1].content
  assert.match(content, /<outline so far>\n- Parser bug\n  - tests fail\n<\/outline so far>/)
  assert.doesNotMatch(content, /<task>/)
  assert.match(content, /\[output\] Second result/)
  assert.doesNotMatch(content, /Found the failing branch/)
  await resolveNext(harness, { text: "- Parser bug\n  - tests fail\n  - second result" })
  await second
  assert.equal(harness.engine.view().entry.pendingEvents, 0)
})

test("splits oversized event sets across calls without losing any event", async () => {
  const big = Array.from({ length: 8 }, (_, index) => output(`x${index}`, `event ${index} ` + "z".repeat(220)))
  const messages = [prompt("u1", "Large task"), assistant("a1", big)]
  const harness = makeEngine({ maxInputChars: 1000 }, messages)
  const key = taskKey("ses_test", "u1")
  let rounds = 0
  while (rounds < 20) {
    const view = harness.engine.view()
    if (view.entry.pendingEvents === 0) break
    const pending = harness.engine.refreshNow()
    if (harness.io.calls.length <= rounds) {
      await pending
      break
    }
    await resolveNext(harness, { text: Array.from({ length: rounds + 1 }, (_, i) => `- thread ${i}`).join("\n") })
    await pending
    rounds += 1
  }
  assert.ok(rounds > 1, `expected several requests, got ${rounds}`)
  const entry = harness.engine.entryForTest(key)
  const windows = keyedWindows("ses_test", messages)
  const coverage = digestCoverage(windows[0].events, entry.seen)
  assert.equal(coverage.pending, 0)
  assert.equal(coverage.gone, 0)
  assert.equal(Object.keys(entry.seen).length, big.length)
  // The first request did not fit every event, and every later request kept
  // the previous outline.
  assert.doesNotMatch(harness.io.calls[0].request.messages[1].content, /event 7/)
  assert.match(harness.io.calls[1].request.messages[1].content, /<outline so far>/)
})

test("re-sends streaming text that changed after it was covered", async () => {
  const messages = session()
  const harness = makeEngine({}, messages)
  const first = harness.engine.refreshNow()
  await resolveNext(harness, { text: "- Streaming" })
  await first
  assert.equal(harness.engine.view().entry.pendingEvents, 0)

  messages[1].content[0].text = "Found the failing branch, and more detail."
  harness.engine.setSource({ sessionID: "ses_test", messages, running: true })
  const second = harness.engine.refreshNow()
  const content = harness.io.calls[1].request.messages[1].content
  assert.match(content, /and more detail/)
  assert.match(content, /\[output\]/)
  await resolveNext(harness, { text: "- Streaming\n  - more detail" })
  await second
  assert.equal(harness.engine.view().entry.pendingEvents, 0)
})

test("a revert invalidates the old outline and a stale response cannot restore it", async () => {
  const messages = [
    prompt("u1", "Task"),
    assistant("a1", [output("x1", "kept")]),
    assistant("a2", [output("x2", "removed by revert")]),
  ]
  const harness = makeEngine({}, messages)
  const first = harness.engine.refreshNow()
  assert.equal(harness.io.calls.length, 1)

  harness.engine.setSource({ sessionID: "ses_test", messages, running: true, revert: "a2" })
  assert.equal(harness.engine.view().entry.text, "")
  await resolveNext(harness, { text: "- stale\n  - removed by revert" })
  await first
  assert.equal(harness.engine.view().entry.text, "")

  const second = harness.engine.refreshNow()
  assert.equal(harness.io.calls.length, 2)
  assert.doesNotMatch(harness.io.calls[1].request.messages[1].content, /removed by revert/)
  assert.match(harness.io.calls[1].request.messages[1].content, /kept/)
  await resolveNext(harness, { text: "- fresh" })
  await second
  assert.equal(harness.engine.view().entry.text, "- fresh")
})

test("a manual retry invalidates the response it replaces", async () => {
  const harness = makeEngine()
  const first = harness.engine.refreshNow()
  harness.engine.retry()
  await resolveNext(harness, { text: "- old response" })
  await first
  assert.notEqual(harness.engine.view().entry.text, "- old response")

  const second = harness.engine.refreshNow()
  assert.equal(harness.io.calls.length, 2)
  await resolveNext(harness, { text: "- new response" })
  await second
  assert.equal(harness.engine.view().entry.text, "- new response")
})

test("failures are visible and a retry clears the error", async () => {
  const harness = makeEngine()
  const first = harness.engine.refreshNow()
  harness.io.calls[0].reject(
    new Error("HTTP 500 at https://internal.example/v1?token=SECRET_TOKEN Bearer sk-leak"),
  )
  await first
  const failed = harness.engine.view().entry
  assert.equal(failed.failed, true)
  assert.match(failed.error, /HTTP 500/)
  assert.doesNotMatch(failed.error, /internal\.example|SECRET_TOKEN|sk-leak/)
  assert.equal(failed.attempts, 1)

  harness.engine.retry()
  assert.equal(harness.engine.view().entry.attempts, 0)
  const second = harness.engine.refreshNow()
  await resolveNext(harness, { text: "- recovered" })
  await second
  assert.equal(harness.engine.view().entry.failed, false)
  assert.equal(harness.engine.view().entry.error, "")
  assert.equal(harness.engine.view().entry.attempts, 0)
})

test("an empty reply is reported instead of replacing a good outline", async () => {
  const harness = makeEngine()
  const first = harness.engine.refreshNow()
  await resolveNext(harness, { text: "- good outline" })
  await first

  const messages = session()
  messages[1].content.push(output("x2", "new event"))
  harness.engine.setSource({ sessionID: "ses_test", messages, running: true })
  const second = harness.engine.refreshNow()
  await resolveNext(harness, { text: "   ", modelLabel: "acme/model-a" })
  await second
  const entry = harness.engine.view().entry
  assert.equal(entry.text, "- good outline")
  assert.equal(entry.failed, true)
  assert.match(entry.error, /empty reply from acme\/model-a/)
})

test("malformed markup preserves prior text and exact coverage, then automatically recovers", async () => {
  const harness = makeEngine({ cooldownMs: 2000 })
  let request = harness.engine.refreshNow()
  await resolveNext(harness, { text: "- Good outline\n  - Finding" })
  await request
  const key = taskKey("ses_test", "u1")
  const before = { ...harness.engine.entryForTest(key).seen }
  const messages = session()
  messages[1].content.push(output("x2", "new event"))
  harness.engine.setSource({ sessionID: "ses_test", messages, running: true })
  request = harness.engine.refreshNow()
  const raw = '- Plausible\n```xml\n<tool_call name="example">\n<arguments>PRIVATE_COMMAND_123</arguments>\n</tool_call>\n```'
  await resolveNext(harness, { text: raw })
  await request
  let entry = harness.engine.view().entry
  assert.equal(entry.text, "- Good outline\n  - Finding")
  assert.deepEqual(harness.engine.entryForTest(key).seen, before)
  assert.equal(entry.failed, true)
  assert.match(entry.error, /tool-call markup/)
  assert.ok(entry.pendingEvents > 0)
  assert.doesNotMatch(JSON.stringify([entry.error, harness.logs]), /PRIVATE_COMMAND_123|<arguments/)
  const retry = harness.timers.pending().find((item) => item.ms === 2000)
  assert.ok(retry, "automatic retry uses cooldown/backoff")
  harness.timers.run(retry.id)
  assert.match(harness.io.calls[2].request.messages[1].content, /new event/)
  await resolveNext(harness, { text: "- Good outline\n  - New finding" })
  entry = harness.engine.view().entry
  assert.equal(entry.text, "- Good outline\n  - New finding")
  assert.equal(entry.pendingEvents, 0)
  assert.equal(entry.attempts, 0)
  assert.equal(entry.error, "")
})

test("first malformed replies stay uncovered and stop at the retry limits", async () => {
  for (const options of [{ maxAttempts: 2, maxCalls: 9 }, { maxAttempts: 9, maxCalls: 2 }]) {
    const harness = makeEngine({ ...options, cooldownMs: 2000 })
    let request = harness.engine.refreshNow()
    const invalid = "< TOOL_CALL >\n< FUNCTION = example >\n< PARAMETER = arg >PRIVATE_COMMAND_123</parameter>\n</function>\n</ TOOL_CALL >"
    await resolveNext(harness, { text: invalid })
    await request
    let entry = harness.engine.view().entry
    assert.equal(entry.text, "")
    assert.equal(entry.failed, true)
    assert.match(entry.error, /tool-call markup/)
    assert.ok(entry.pendingEvents > 0)
    assert.deepEqual(harness.engine.entryForTest(taskKey("ses_test", "u1")).seen, {})
    assert.doesNotMatch(JSON.stringify([entry.error, harness.logs]), /PRIVATE_COMMAND_123|<parameter/i)
    const retry = harness.timers.pending().find((item) => item.ms === 2000)
    assert.ok(retry)
    harness.timers.run(retry.id)
    await resolveNext(harness, { text: invalid })
    entry = harness.engine.view().entry
    assert.equal(entry.attempts, 2)
    assert.equal(entry.text, "")
    assert.ok(entry.pendingEvents > 0)
    assert.equal(harness.timers.pending().length, 0)
    assert.equal(await harness.engine.refreshNow(), false)
    assert.equal(harness.io.calls.length, 2)
  }
})

test("a prose bullet mentioning a tool-call tag remains a valid outline", async () => {
  const harness = makeEngine()
  const request = harness.engine.refreshNow()
  const text = "- Document <tool_call> and <function=example> tags\n  - Compare <function=example> with <parameter=arg>"
  await resolveNext(harness, { text })
  await request
  assert.equal(harness.engine.view().entry.text, text)
  assert.equal(harness.engine.view().entry.pendingEvents, 0)
})

test("inline JSON tool calls preserve coverage and retry into a literal tag-pair outline", async () => {
  const harness = makeEngine({ cooldownMs: 2000 })
  let request = harness.engine.refreshNow()
  await resolveNext(harness, { text: "- Prior outline" })
  await request
  const key = taskKey("ses_test", "u1")
  const seen = { ...harness.engine.entryForTest(key).seen }
  const messages = session()
  messages[1].content.push(output("x2", "new finding"))
  harness.engine.setSource({ sessionID: "ses_test", messages, running: true })
  request = harness.engine.refreshNow()
  const call = 'Result: <tool_call id="x">{"name":"bash","arguments":{"command":"pwd"}}</tool_call>'
  await resolveNext(harness, { text: call })
  await request
  let entry = harness.engine.view().entry
  assert.equal(entry.text, "- Prior outline")
  assert.equal(entry.failed, true)
  assert.match(entry.error, /tool-call markup/)
  assert.ok(entry.pendingEvents > 0)
  assert.deepEqual(harness.engine.entryForTest(key).seen, seen)
  assert.doesNotMatch(JSON.stringify([entry.error, harness.logs]), /pwd|<tool_call|arguments/)
  const retry = harness.timers.pending().find((item) => item.ms === 2000)
  assert.ok(retry, "invalid response schedules the existing backoff")
  harness.timers.run(retry.id)
  assert.match(harness.io.calls[2].request.messages[1].content, /new finding/)
  const prose = "- Document the <tool_call></tool_call> tags"
  await resolveNext(harness, { text: prose })
  entry = harness.engine.view().entry
  assert.equal(entry.text, prose)
  assert.equal(entry.pendingEvents, 0)
  assert.equal(entry.error, "")
  assert.equal(entry.attempts, 0)
})

test("incomplete unwrapped call retains prior coverage, then tag-description prose recovers", async () => {
  const harness = makeEngine({ cooldownMs: 2000 })
  let request = harness.engine.refreshNow()
  await resolveNext(harness, { text: "- Prior outline" })
  await request
  const key = taskKey("ses_test", "u1")
  const seen = { ...harness.engine.entryForTest(key).seen }
  const messages = session()
  messages[1].content.push(output("x2", "new finding"))
  harness.engine.setSource({ sessionID: "ses_test", messages, running: true })
  request = harness.engine.refreshNow()
  await resolveNext(harness, { text: '- Finding\n<function=example><parameter=arg>PRIVATE_COMMAND_123' })
  await request
  let entry = harness.engine.view().entry
  assert.equal(entry.text, "- Prior outline")
  assert.deepEqual(harness.engine.entryForTest(key).seen, seen)
  assert.ok(entry.pendingEvents > 0)
  assert.equal(entry.failed, true)
  assert.match(entry.error, /tool-call markup/)
  assert.doesNotMatch(JSON.stringify([entry.error, harness.logs]), /PRIVATE_COMMAND_123|<parameter/i)
  const retry = harness.timers.pending().find((item) => item.ms === 2000)
  assert.ok(retry)
  harness.timers.run(retry.id)
  assert.match(harness.io.calls[2].request.messages[1].content, /new finding/)
  const prose = '- Document opening \u003ctool_call\u003e and closing \u003c/tool_call\u003e tags'
  await resolveNext(harness, { text: prose })
  entry = harness.engine.view().entry
  assert.equal(entry.text, prose)
  assert.equal(entry.pendingEvents, 0)
  assert.notDeepEqual(harness.engine.entryForTest(key).seen, seen)
  assert.equal(entry.error, "")
  assert.equal(entry.attempts, 0)
})

test("fake API replies keep coverage pending through malformed text and structured calls", async () => {
  for (const transport of ["chat", "responses"]) {
    const timers = makeTimers()
    const logs = []
    const requests = []
    const good = (text) => transport === "chat"
      ? { choices: [{ message: { content: text } }] }
      : { output: [{ type: "reasoning", summary: [] }, { type: "message", content: [{ type: "output_text", text }] }] }
    const structured = transport === "chat"
      ? { choices: [{ message: { content: "- misleading", tool_calls: [{ function: { arguments: "PRIVATE_COMMAND_123" } }] } }] }
      : { output_text: "- misleading", output: [{ type: "web_search_call", action: { query: "PRIVATE_COMMAND_123" } }] }
    const replies = [
      good("- Prior outline"),
      good('Result: \u003ctool_call name="example"\u003ePRIVATE_COMMAND_123\u003c/tool_call\u003e'),
      structured,
      good("- Document \u003ctool_call\u003e[args]\u003c/tool_call\u003e syntax"),
    ]
    const pc = {
      provider: { acme: {
        npm: transport === "chat" ? "@ai-sdk/openai-compatible" : "@ai-sdk/openai",
        models: { "model-a": { id: "model-a" } },
        options: { baseURL: "https://gateway.example" },
      } },
      smallModel: { providerID: "acme", modelID: "model-a" },
    }
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body)
      assert.equal("tools" in body, false)
      requests.push({ url, body })
      const reply = replies.shift()
      assert.ok(reply, "unexpected model request")
      return { ok: true, text: async () => JSON.stringify(reply) }
    }
    const engine = createDigestEngine({
      complete: async (request) => {
        const result = await runTextJob({ pc, messages: request.messages, signal: request.signal, fetchImpl })
        return { text: result.text, truncated: result.truncated, disabled: result.disabled }
      },
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      log: (line) => logs.push(line),
      options: { cooldownMs: 2000, maxAttempts: 3 },
    })
    const messages = session()
    engine.setSource({ sessionID: "ses_test", messages, running: true })
    engine.setVisible(true)
    await engine.refreshNow()
    const key = taskKey("ses_test", "u1")
    const priorSeen = { ...engine.entryForTest(key).seen }
    messages[1].content.push(output("x2", "fresh finding"))
    engine.setSource({ sessionID: "ses_test", messages, running: true })
    await engine.refreshNow()
    let entry = engine.view().entry
    assert.equal(entry.text, "- Prior outline")
    assert.ok(entry.pendingEvents > 0)
    assert.deepEqual(engine.entryForTest(key).seen, priorSeen)
    assert.match(entry.error, /tool-call markup/)
    let retry = timers.pending().find((timer) => timer.ms === 2000)
    assert.ok(retry)
    timers.run(retry.id)
    await flush()
    entry = engine.view().entry
    assert.equal(entry.text, "- Prior outline")
    assert.ok(entry.pendingEvents > 0)
    assert.deepEqual(engine.entryForTest(key).seen, priorSeen)
    assert.match(entry.error, /structured tool call/)
    assert.doesNotMatch(JSON.stringify([entry.error, logs]), /PRIVATE_COMMAND_123|<arguments/)
    retry = timers.pending().find((timer) => timer.ms === 4000)
    assert.ok(retry, "second failure uses exponential backoff")
    timers.run(retry.id)
    await flush()
    entry = engine.view().entry
    assert.equal(entry.text, "- Document <tool_call>[args]</tool_call> syntax")
    assert.equal(entry.pendingEvents, 0)
    assert.equal(entry.error, "")
    assert.equal(entry.attempts, 0)
    assert.equal(requests.length, 4)
    assert.match(requests[0].url, transport === "chat" ? /\/chat\/completions$/ : /\/responses$/)
    assert.match(JSON.stringify(requests[2].body), /fresh finding/)
    engine.destroy()
  }
})

test("an unresolved model is a stable unavailable state with no auto retry", async () => {
  const harness = makeEngine()
  const first = harness.engine.refreshNow()
  await resolveNext(harness, { text: "", disabled: true })
  await first
  const entry = harness.engine.view().entry
  assert.equal(entry.noModel, true)
  assert.equal(entry.failed, true)
  assert.match(entry.error, /no model resolved/)
  assert.equal(
    harness.timers.pending().filter((item) => item.ms === harness.engine.options.debounceMs).length,
    0,
  )
})

test("a timeout is a failure, not a silent cancellation", async () => {
  const harness = makeEngine({ timeoutMs: 5000 })
  const first = harness.engine.refreshNow()
  assert.equal(harness.io.calls.length, 1)
  const timeout = harness.timers.pending().find((item) => item.ms === 5000)
  assert.ok(timeout, "expected a timeout timer")
  harness.timers.run(timeout.id)
  await flush()
  await first
  const entry = harness.engine.view().entry
  assert.equal(entry.failed, true)
  assert.match(entry.error, /timeout/)
  assert.equal(entry.cancelled, false)
  assert.equal(entry.attempts, 1)
})

test("retries stop at digestMaxAttempts until the user retries", async () => {
  const harness = makeEngine({ maxAttempts: 1 })
  const first = harness.engine.refreshNow()
  harness.io.calls[0].reject(new Error("boom"))
  await first
  assert.equal(harness.engine.view().entry.attempts, 1)
  const second = await harness.engine.refreshNow()
  assert.equal(second, false)
  assert.equal(harness.io.calls.length, 1)
  harness.engine.retry()
  const third = harness.engine.refreshNow()
  assert.equal(harness.io.calls.length, 2)
  await resolveNext(harness, { text: "- fixed" })
  await third
})

test("the per-task call cap bounds traffic and a retry resets it", async () => {
  const harness = makeEngine({ maxCalls: 1 })
  const first = harness.engine.refreshNow()
  await resolveNext(harness, { text: "- one" })
  await first
  const messages = session()
  messages[1].content.push(output("x2", "another event"))
  harness.engine.setSource({ sessionID: "ses_test", messages, running: true })
  const blocked = await harness.engine.refreshNow()
  assert.equal(blocked, false)
  assert.equal(harness.engine.view().entry.limitReached, true)
  assert.equal(harness.io.calls.length, 1)

  harness.engine.retry()
  const second = harness.engine.refreshNow()
  assert.equal(harness.io.calls.length, 2)
  await resolveNext(harness, { text: "- two" })
  await second
  assert.equal(harness.engine.view().entry.limitReached, false)
})

test("navigates previous/next/latest and caches each task's outline", async () => {
  const messages = [
    prompt("u1", "First task"),
    assistant("a1", [output("x1", "first result")]),
    prompt("u2", "Second task"),
    assistant("a2", [output("x2", "second result")]),
    prompt("u3", "Third task"),
    assistant("a3", [output("x3", "third result")]),
  ]
  const harness = makeEngine({}, messages)
  let view = harness.engine.view()
  assert.equal(view.position, 3)
  assert.equal(view.followingLatest, true)
  assert.deepEqual(view.tasks.map((task) => task.goal), ["First task", "Second task", "Third task"])

  let request = harness.engine.refreshNow()
  await resolveNext(harness, { text: "- third" })
  await request

  harness.engine.previousTask()
  view = harness.engine.view()
  assert.equal(view.position, 2)
  assert.equal(view.followingLatest, false)
  assert.equal(view.entry.promptText, "Second task")

  request = harness.engine.refreshNow()
  await resolveNext(harness, { text: "- second" })
  await request

  harness.engine.previousTask()
  request = harness.engine.refreshNow()
  await resolveNext(harness, { text: "- first" })
  await request

  harness.engine.nextTask()
  view = harness.engine.view()
  assert.equal(view.position, 2)
  assert.equal(view.entry.text, "- second")
  harness.engine.nextTask()
  view = harness.engine.view()
  assert.equal(view.position, 3)
  assert.equal(view.entry.text, "- third")
  assert.equal(view.followingLatest, true)

  const cached = await harness.engine.refreshNow()
  assert.equal(cached, false)
  assert.equal(harness.io.calls.length, 3)
})

test("a session switch follows the new session and cannot overwrite its view", async () => {
  const harness = makeEngine()
  const oldRequest = harness.engine.refreshNow()
  assert.equal(harness.io.calls.length, 1)

  harness.engine.setSource({
    sessionID: "ses_other",
    messages: [prompt("b1", "Other task"), assistant("b2", [output("y1", "other result")])],
    running: false,
  })
  assert.equal(harness.engine.view().sessionID, "ses_other")
  assert.equal(harness.engine.view().position, 1)
  assert.equal(harness.engine.view().entry.text, "")
  assert.equal(harness.engine.view().followingLatest, true)

  await resolveNext(harness, { text: "- old session cache" })
  await oldRequest
  assert.equal(harness.engine.view().entry.text, "")

  const newRequest = harness.engine.refreshNow()
  assert.equal(harness.io.calls.length, 2)
  assert.match(harness.io.calls[1].request.messages[1].content, /other result/)
  await resolveNext(harness, { text: "- new session" })
  await newRequest
  assert.equal(harness.engine.view().entry.text, "- new session")
})

test("closing the view aborts the in-flight request without a failure state", async () => {
  const timers = makeTimers()
  const io = deferred(true)
  const engine = createDigestEngine({
    complete: io.complete,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    options: {},
  })
  engine.setSource({ sessionID: "ses_test", messages: session(), running: true })
  engine.setVisible(true)
  const request = engine.refreshNow()
  assert.equal(io.calls.length, 1)
  engine.setVisible(false)
  await flush()
  await request
  const entry = engine.view().entry
  assert.equal(entry.pending, false)
  assert.equal(entry.failed, false)
  assert.equal(entry.error, "")
  assert.equal(entry.cancelled, true)
  assert.equal(timers.pending().filter((item) => item.ms === 900).length, 0)
})

test("the digest cache is keyed by session and prompt", async () => {
  const messages = session()
  const first = makeEngine({}, messages)
  const request = first.engine.refreshNow()
  await resolveNext(first, { text: "- cached" })
  await request
  const key = taskKey("ses_test", "u1")
  assert.ok(first.engine.entryForTest(key))
  assert.equal(first.engine.entryCount(), 1)
  first.engine.destroy()
})

test("returning to a task whose events disappeared resets only that task", async () => {
  const messages = [
    prompt("u1", "First"),
    assistant("a1", [output("x1", "first output")]),
    prompt("u2", "Second"),
    assistant("a2", [output("x2", "second output")]),
  ]
  const harness = makeEngine({}, messages)
  let request = harness.engine.refreshNow()
  await resolveNext(harness, { text: "- second" })
  await request
  harness.engine.previousTask()
  request = harness.engine.refreshNow()
  await resolveNext(harness, { text: "- first" })
  await request
  assert.equal(harness.engine.view().entry.text, "- first")

  // A revert to the first answer keeps the first prompt but removes its
  // events (native V2 excludes the reverted message and everything after).
  harness.engine.setSource({ sessionID: "ses_test", messages, running: false, revert: "a1" })
  assert.equal(harness.engine.view().position, 1)
  const entry = harness.engine.view().entry
  assert.equal(entry.text, "")
  assert.equal(entry.pendingEvents, 0)
})

test("a response after abort cannot apply or clear another task's request", async () => {
  const messages = [
    prompt("u1", "First task"),
    assistant("a1", [output("x1", "first result")]),
    prompt("u2", "Second task"),
    assistant("a2", [output("x2", "second result")]),
  ]
  const harness = makeEngine({}, messages)
  const staleRequest = harness.engine.refreshNow() // latest: u2
  harness.engine.previousTask() // pins u1, aborts u2
  const currentRequest = harness.engine.refreshNow() // u1
  const tracked = harness.engine.activeForTest()
  assert.ok(tracked)
  assert.match(tracked.key, /:u1$/)

  await resolveCall(harness, 0, { text: "- stale second" })
  await staleRequest
  assert.equal(harness.engine.view().entry.text, "")
  assert.deepEqual(harness.engine.activeForTest(), tracked, "newer request must remain tracked")

  await resolveCall(harness, 1, { text: "- fresh first" })
  await currentRequest
  assert.equal(harness.engine.view().entry.text, "- fresh first")
})

test("an aborted same-task response is ignored even when the transport ignores abort", async () => {
  const harness = makeEngine()
  const request = harness.engine.refreshNow()
  assert.equal(harness.io.calls.length, 1)
  harness.engine.setVisible(false) // abort + invalidate serial
  await resolveNext(harness, { text: "- should not land" })
  await request
  const entry = harness.engine.view().entry
  assert.equal(entry.text, "")
  assert.equal(entry.pending, false)
  assert.equal(entry.cancelled, true)
})

test("a truncated reply keeps its batch pending and r retries the same events", async () => {
  const harness = makeEngine()
  const first = harness.engine.refreshNow()
  await resolveNext(harness, { text: "- first outline", modelLabel: "acme/model-a" })
  await first

  const messages = session()
  messages[1].content.push(output("x2", "second finding"))
  harness.engine.setSource({ sessionID: "ses_test", messages, running: true })
  const second = harness.engine.refreshNow()
  const secondContent = harness.io.calls[1].request.messages[1].content
  assert.match(secondContent, /second finding/)
  await resolveNext(harness, {
    text: "- first outline\n  - partial",
    truncated: true,
    modelLabel: "acme/model-a",
  })
  await second

  let entry = harness.engine.view().entry
  assert.equal(entry.text, "- first outline", "previous complete outline must be retained")
  assert.equal(entry.failed, true)
  assert.equal(entry.truncated, true)
  assert.match(entry.error, /truncated/)
  assert.ok(entry.pendingEvents >= 1, "truncated batch must stay uncovered")

  harness.engine.retry()
  const third = harness.engine.refreshNow()
  assert.equal(harness.io.calls.length, 3)
  assert.match(harness.io.calls[2].request.messages[1].content, /second finding/)
  await resolveNext(harness, { text: "- first outline\n  - second finding", modelLabel: "acme/model-a" })
  await third
  entry = harness.engine.view().entry
  assert.equal(entry.truncated, false)
  assert.equal(entry.error, "")
  assert.equal(entry.pendingEvents, 0)
})

test("a first truncated reply does not commit a partial outline", async () => {
  const harness = makeEngine()
  const first = harness.engine.refreshNow()
  await resolveNext(harness, { text: "- partial only", truncated: true })
  await first
  const entry = harness.engine.view().entry
  assert.equal(entry.text, "")
  assert.equal(entry.failed, true)
  assert.ok(entry.pendingEvents > 0)
  harness.engine.retry()
  const second = harness.engine.refreshNow()
  assert.equal(harness.io.calls.length, 2)
  await resolveNext(harness, { text: "- complete" })
  await second
  assert.equal(harness.engine.view().entry.text, "- complete")
  assert.equal(harness.engine.view().entry.pendingEvents, 0)
})

test("a revert to a prompt removes that task and follows the earlier one", async () => {
  const messages = [
    prompt("u1", "First task"),
    assistant("a1", [output("x1", "first result")]),
    prompt("u2", "Second task"),
    assistant("a2", [output("x2", "second result")]),
  ]
  const harness = makeEngine({}, messages)
  assert.equal(harness.engine.view().position, 2)
  harness.engine.setSource({ sessionID: "ses_test", messages, running: true, revert: "u2" })
  const view = harness.engine.view()
  assert.equal(view.total, 1)
  assert.equal(view.position, 1)
  assert.equal(view.entry.promptText, "First task")
  assert.equal(view.entry.totalEvents, 1)
})
