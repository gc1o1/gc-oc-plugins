import test from "node:test"
import assert from "node:assert/strict"
import {
  STATUS_MAX_AGE_MS,
  confirmedSessionStaleNotice,
  createSessionStatusPoller,
  createSessionStatusTracker,
  statusPollingNeeded,
} from "../src/session-status.mjs"

function todo(content, status = "pending") {
  return { content, status, priority: "medium" }
}

const UNFINISHED = [todo("a", "pending")]

function fakeClock() {
  let now = 0
  let nextId = 1
  const timers = new Map()
  const schedule = (fn, ms, interval) => {
    const period = Math.max(1, Math.floor(Number(ms) || 1))
    const id = nextId
    nextId += 1
    timers.set(id, { fn, due: now + period, period, interval })
    return id
  }
  return {
    now: () => now,
    setInterval: (fn, ms) => schedule(fn, ms, true),
    clearInterval: (id) => timers.delete(id),
    setTimeout: (fn, ms) => schedule(fn, ms, false),
    clearTimeout: (id) => timers.delete(id),
    advance(ms) {
      const target = now + ms
      let guard = 0
      while (guard < 10000) {
        guard += 1
        const next = [...timers.entries()]
          .filter(([, timer]) => timer.due <= target)
          .sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0]
        if (!next) break
        const [id, timer] = next
        now = timer.due
        if (timer.interval) timer.due += timer.period
        else timers.delete(id)
        timer.fn()
      }
      now = target
    },
    timerCount: () => [...timers.values()].filter((timer) => timer.interval).length,
    timeoutCount: () => [...timers.values()].filter((timer) => !timer.interval).length,
  }
}

async function flush() {
  for (let i = 0; i < 24; i += 1) await Promise.resolve()
}

function noticeAt(tracker, clock, sessionID, todos = UNFINISHED) {
  const state = tracker.statusFor(sessionID, { now: clock.now(), maxAgeMs: STATUS_MAX_AGE_MS })
  return confirmedSessionStaleNotice(state?.confirmed === true, state?.kind, todos)
}

function makePoller(clock, tracker, intervalMs = 4000) {
  return createSessionStatusPoller({
    probe: (sessionID, options) => tracker.probe(sessionID, options),
    intervalMs,
    setIntervalFn: clock.setInterval,
    clearIntervalFn: clock.clearInterval,
  })
}

test("an idle sidebar polls through a missed external run and back without events", async () => {
  const clock = fakeClock()
  let active = {}
  const tracker = createSessionStatusTracker({
    probeActive: async () => active,
    now: clock.now,
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  })
  const poller = makePoller(clock, tracker)

  await tracker.probe("ses_a")
  assert.equal(noticeAt(tracker, clock, "ses_a"), "Last seen idle \u00b7 list may be stale")
  poller.watch("ses_a", statusPollingNeeded(UNFINISHED))
  assert.equal(poller.isPolling(), true)
  assert.equal(clock.timerCount(), 1)

  // Another client starts a run; this client receives no event.
  active = { ses_a: { type: "running" } }
  clock.advance(4000)
  await flush()
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "running", confirmed: true })
  assert.equal(noticeAt(tracker, clock, "ses_a"), null)

  // It finishes without an event. The next poll has to restore the warning.
  active = {}
  clock.advance(4000)
  await flush()
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "idle", confirmed: true })
  assert.equal(noticeAt(tracker, clock, "ses_a"), "Last seen idle \u00b7 list may be stale")

  // Polling continued through both hidden states.
  assert.equal(poller.isPolling(), true)
  poller.stop()
  assert.equal(poller.isPolling(), false)
  assert.equal(clock.timerCount(), 0)
})

test("polling also continues while running, so a silent finish reveals the hint", async () => {
  const clock = fakeClock()
  let active = { ses_a: { type: "running" } }
  const tracker = createSessionStatusTracker({
    probeActive: async () => active,
    now: clock.now,
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  })
  const poller = makePoller(clock, tracker)

  await tracker.probe("ses_a")
  assert.equal(noticeAt(tracker, clock, "ses_a"), null)
  poller.watch("ses_a", statusPollingNeeded(UNFINISHED))

  active = {}
  clock.advance(4000)
  await flush()
  assert.equal(noticeAt(tracker, clock, "ses_a"), "Last seen idle \u00b7 list may be stale")
  poller.stop()
})

test("a failed probe returns to unknown and a later success recovers", async () => {
  const clock = fakeClock()
  let mode = "fail"
  const tracker = createSessionStatusTracker({
    probeActive: async () => {
      if (mode === "fail") throw new Error("temporarily unavailable")
      return {}
    },
    now: clock.now,
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  })
  const poller = makePoller(clock, tracker)

  await tracker.probe("ses_a")
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "unknown", confirmed: false })
  assert.equal(noticeAt(tracker, clock, "ses_a"), null)

  // The sidebar is mounted and unfinished, so polling starts even though the
  // hint is hidden. Recovery does not need an event or a session switch.
  poller.watch("ses_a", statusPollingNeeded(UNFINISHED))
  mode = "ok"
  clock.advance(4000)
  await flush()
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "idle", confirmed: true })
  assert.equal(noticeAt(tracker, clock, "ses_a"), "Last seen idle \u00b7 list may be stale")

  // A failure after a visible hint hides it again, and polling continues.
  mode = "fail"
  clock.advance(4000)
  await flush()
  assert.equal(noticeAt(tracker, clock, "ses_a"), null)
  mode = "ok"
  clock.advance(4000)
  await flush()
  assert.equal(noticeAt(tracker, clock, "ses_a"), "Last seen idle \u00b7 list may be stale")
  poller.stop()
})

test("a hanging probe is aborted once, never stacked, and recovers without a switch", async () => {
  const clock = fakeClock()
  let mode = "ok"
  let calls = 0
  let aborts = 0
  let outstanding = 0
  let maxOutstanding = 0
  let ticks = 0
  const tracker = createSessionStatusTracker({
    probeActive: (sessionID, { signal }) => {
      calls += 1
      if (mode === "ok") return Promise.resolve({})
      outstanding += 1
      maxOutstanding = Math.max(maxOutstanding, outstanding)
      return new Promise((resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => {
            aborts += 1
            outstanding -= 1
            reject(new Error("aborted"))
          },
          { once: true },
        )
      })
    },
    now: clock.now,
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  })
  await tracker.probe("ses_a")
  const poller = createSessionStatusPoller({
    probe: (sessionID, options) => tracker.probe(sessionID, options),
    intervalMs: 4000,
    setIntervalFn: clock.setInterval,
    clearIntervalFn: clock.clearInterval,
    onTick: () => {
      ticks += 1
    },
  })
  poller.watch("ses_a", statusPollingNeeded(UNFINISHED))

  mode = "hang"
  const baseline = calls
  clock.advance(4000) // interval starts the hung request
  await flush()
  assert.equal(calls, baseline + 1)
  assert.equal(outstanding, 1)
  assert.equal(aborts, 0)

  clock.advance(4000) // interval is skipped while the request is pending
  await flush()
  assert.equal(calls, baseline + 1)
  assert.equal(outstanding, 1)
  assert.equal(maxOutstanding, 1)

  clock.advance(4000) // 8s after it started: timeout aborts and releases it
  await flush()
  assert.equal(aborts, 1)
  assert.equal(outstanding, 0)
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "unknown", confirmed: false })
  assert.equal(noticeAt(tracker, clock, "ses_a"), null)

  // The network is back. The next interval starts a fresh request and the
  // session recovers without switching sessions or waiting for an event.
  mode = "ok"
  clock.advance(4000)
  await flush()
  assert.equal(calls, baseline + 2)
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "idle", confirmed: true })
  assert.equal(noticeAt(tracker, clock, "ses_a"), "Last seen idle \u00b7 list may be stale")
  assert.equal(ticks, 4)
  assert.equal(maxOutstanding, 1)

  poller.stop()
  const finalCalls = calls
  clock.advance(4000)
  await flush()
  assert.equal(calls, finalCalls)
})

test("a timed-out probe does not strand a same-session revisit", async () => {
  const clock = fakeClock()
  let mode = "hang"
  let calls = 0
  let aborts = 0
  const tracker = createSessionStatusTracker({
    probeActive: (sessionID, { signal }) => {
      calls += 1
      if (mode === "ok") return Promise.resolve({})
      return new Promise((resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => {
            aborts += 1
            reject(new Error("aborted"))
          },
          { once: true },
        )
      })
    },
    now: clock.now,
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  })
  const poller = makePoller(clock, tracker)

  poller.watch("ses_a", true)
  clock.advance(4000)
  await flush()
  const baseline = calls
  assert.equal(baseline, 1)

  // Leave and come back before the timeout. The request is still shared, not
  // duplicated, and the revisit is not stranded once it times out.
  poller.watch("ses_b", true)
  poller.watch("ses_a", true)
  clock.advance(4000)
  await flush()
  assert.equal(calls, baseline)
  clock.advance(4000)
  await flush()
  assert.equal(aborts, 1)
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "unknown", confirmed: false })

  mode = "ok"
  clock.advance(4000)
  await flush()
  assert.equal(calls, baseline + 1)
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "idle", confirmed: true })
  poller.stop()
})

test("authoritative idle wins after a silent finish despite a stale host cache", async () => {
  const clock = fakeClock()
  let active = { ses_a: { type: "running" } }
  let staleHostCache = "running"
  const tracker = createSessionStatusTracker({
    probeActive: async () => active,
    // This is intentionally ignored by the tracker; the TUI no longer passes
    // it either. A missed finish event leaves this cache at running forever.
    readStatus: () => staleHostCache,
    now: clock.now,
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  })
  const poller = makePoller(clock, tracker)

  await tracker.probe("ses_a")
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "running", confirmed: true })
  assert.equal(noticeAt(tracker, clock, "ses_a"), null)
  poller.watch("ses_a", statusPollingNeeded(UNFINISHED))

  // The run finishes but no event arrives. The authoritative endpoint drops
  // the session; the stale cached "running" must not keep the hint hidden.
  active = {}
  clock.advance(4000)
  await flush()
  assert.equal(staleHostCache, "running")
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "idle", confirmed: true })
  assert.equal(noticeAt(tracker, clock, "ses_a"), "Last seen idle \u00b7 list may be stale")
  poller.stop()
})

test("malformed active responses are unknown and never produce an idle hint", async () => {
  const clock = fakeClock()
  let response = "not-a-map"
  const tracker = createSessionStatusTracker({
    probeActive: async () => response,
    now: clock.now,
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  })
  const poller = makePoller(clock, tracker)
  poller.watch("ses_a", statusPollingNeeded(UNFINISHED))

  for (const malformed of [
    "not-a-map",
    [],
    ["ses_a"],
    new Map([["ses_a", { type: "running" }]]),
    null,
    { error: { message: "unavailable" } },
    { ses_a: null },
    { ses_a: {} },
    { ses_a: { type: "idle" } },
    { ses_a: { type: "running" }, ses_b: null },
    { data: [] },
    { data: null },
  ]) {
    response = malformed
    clock.advance(4000)
    await flush()
    assert.deepEqual(tracker.statusFor("ses_a"), { kind: "unknown", confirmed: false })
    assert.equal(noticeAt(tracker, clock, "ses_a"), null)
  }

  // A valid empty map is the only shape that means "nothing is running".
  response = {}
  clock.advance(4000)
  await flush()
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "idle", confirmed: true })
  assert.equal(noticeAt(tracker, clock, "ses_a"), "Last seen idle \u00b7 list may be stale")
  poller.stop()
})

test("a timed-out probe cannot overwrite a newer execution event", async () => {
  const clock = fakeClock()
  const tracker = createSessionStatusTracker({
    probeActive: () => new Promise(() => {}),
    now: clock.now,
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  })
  const pending = tracker.probe("ses_a")
  tracker.observe({ details: { type: "session.execution.started", data: { sessionID: "ses_a" } } })
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "running", confirmed: true })

  clock.advance(8000)
  await flush()
  await pending
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "running", confirmed: true })
})

test("session switches clear the old interval and stale responses stay isolated", async () => {
  const clock = fakeClock()
  let resolveA
  const tracker = createSessionStatusTracker({
    probeActive: (sessionID) => {
      if (sessionID === "ses_a") {
        return new Promise((resolve) => {
          resolveA = resolve
        })
      }
      return Promise.resolve({})
    },
    now: clock.now,
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  })
  const poller = makePoller(clock, tracker)

  poller.watch("ses_a", true)
  clock.advance(4000)
  await flush()
  assert.equal(poller.target(), "ses_a")

  poller.watch("ses_b", true)
  assert.equal(poller.target(), "ses_b")
  assert.equal(clock.timerCount(), 1)
  clock.advance(4000)
  await flush()
  assert.deepEqual(tracker.statusFor("ses_b"), { kind: "idle", confirmed: true })

  // The old session's late response may update that session's own entry, but
  // it cannot change the watched session or leave it unpolled.
  resolveA({ ses_a: { type: "running" } })
  await flush()
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "running", confirmed: true })
  assert.deepEqual(tracker.statusFor("ses_b"), { kind: "idle", confirmed: true })
  assert.equal(poller.target(), "ses_b")
  assert.equal(clock.timerCount(), 1)

  poller.stop()
  assert.equal(clock.timerCount(), 0)
})

test("completed, cancelled and empty lists are not polled", async () => {
  const clock = fakeClock()
  let calls = 0
  const tracker = createSessionStatusTracker({
    probeActive: async () => {
      calls += 1
      return {}
    },
    now: clock.now,
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  })
  const poller = makePoller(clock, tracker)

  assert.equal(statusPollingNeeded([]), false)
  assert.equal(statusPollingNeeded([todo("a", "completed"), todo("b", "cancelled")]), false)
  assert.equal(statusPollingNeeded([todo("a", "in_progress")]), true)
  assert.equal(statusPollingNeeded([todo("a", "pending")]), true)

  poller.watch("ses_a", statusPollingNeeded([todo("a", "completed")]))
  assert.equal(poller.isPolling(), false)
  clock.advance(4000)
  await flush()
  assert.equal(calls, 0)

  poller.watch("ses_a", statusPollingNeeded([todo("a", "pending")]))
  assert.equal(poller.isPolling(), true)
  clock.advance(4000)
  await flush()
  assert.equal(calls, 1)

  poller.watch("ses_a", statusPollingNeeded([todo("a", "completed")]))
  assert.equal(poller.isPolling(), false)
  clock.advance(4000)
  await flush()
  assert.equal(calls, 1)
})
