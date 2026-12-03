import test from "node:test"
import assert from "node:assert/strict"
import {
  IDLE_STALE_NOTICE,
  IDLE_STALE_NOTICE_MEDIUM,
  IDLE_STALE_NOTICE_SHORT,
  IDLE_STALE_NOTICE_TINY,
  activeSessionIDs,
  classifySessionStatus,
  confirmedSessionStaleNotice,
  createSessionStatusTracker,
  eventType,
  isSessionStatusEvent,
  sessionActivityFromEvent,
  sessionStaleNotice,
  staleNoticeForWidth,
  statusEventSessionID,
  statusPollingNeeded,
} from "../src/session-status.mjs"
import { cellWidth } from "../src/todo-data.mjs"
import { sessionSnapshot } from "../src/session-snapshot.mjs"

function todo(content, status) {
  return { content, status, priority: "medium" }
}

function event(type, sessionID, extra = {}) {
  return { details: { type, data: { sessionID, ...extra } } }
}

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test("classifies idle, running and unknown host status values", () => {
  assert.equal(classifySessionStatus("idle"), "idle")
  assert.equal(classifySessionStatus("IDLE"), "idle")
  assert.equal(classifySessionStatus({ type: "idle" }), "idle")
  assert.equal(classifySessionStatus({ status: "idle" }), "idle")
  assert.equal(classifySessionStatus({ type: "busy" }), "running")
  assert.equal(classifySessionStatus("retry"), "running")
  assert.equal(classifySessionStatus("running"), "running")
  assert.equal(classifySessionStatus(undefined), "unknown")
  assert.equal(classifySessionStatus(null), "unknown")
  assert.equal(classifySessionStatus(""), "unknown")
  assert.equal(classifySessionStatus("ready"), "unknown")
  assert.equal(classifySessionStatus({ type: "waiting" }), "unknown")
})

test("warns only when the agent is definitively idle with unfinished work", () => {
  const unfinished = [todo("a", "completed"), todo("b", "pending"), todo("c", "cancelled")]
  assert.equal(sessionStaleNotice("idle", unfinished), IDLE_STALE_NOTICE)
  assert.equal(sessionStaleNotice("idle", [todo("a", "in_progress")]), IDLE_STALE_NOTICE)
  assert.equal(sessionStaleNotice("busy", unfinished), null)
  assert.equal(sessionStaleNotice("retry", unfinished), null)
  assert.equal(sessionStaleNotice("running", unfinished), null)
  assert.equal(sessionStaleNotice(undefined, unfinished), null)
  assert.equal(sessionStaleNotice("", unfinished), null)
  assert.equal(sessionStaleNotice("idle", []), null)
  // Complete and cancelled-only lists are not unfinished.
  assert.equal(sessionStaleNotice("idle", [todo("a", "completed")]), null)
  assert.equal(sessionStaleNotice("idle", [todo("a", "cancelled"), todo("b", "completed")]), null)
})

test("the warning is a last-seen snapshot and fits the sidebar width", () => {
  assert.equal(cellWidth(IDLE_STALE_NOTICE), 34)
  assert.equal(cellWidth(IDLE_STALE_NOTICE_MEDIUM), 23)
  assert.equal(cellWidth(IDLE_STALE_NOTICE_SHORT), 17)
  assert.equal(cellWidth(IDLE_STALE_NOTICE_TINY), 11)
  assert.match(IDLE_STALE_NOTICE, /^Last seen idle/)
  assert.ok(!IDLE_STALE_NOTICE.includes("Agent idle"))
  assert.equal(staleNoticeForWidth(40), IDLE_STALE_NOTICE)
  assert.equal(staleNoticeForWidth(34), IDLE_STALE_NOTICE)
  assert.equal(staleNoticeForWidth(33), IDLE_STALE_NOTICE_MEDIUM)
  assert.equal(staleNoticeForWidth(24), IDLE_STALE_NOTICE_MEDIUM)
  assert.equal(staleNoticeForWidth(23), IDLE_STALE_NOTICE_MEDIUM)
  assert.equal(staleNoticeForWidth(22), IDLE_STALE_NOTICE_SHORT)
  assert.equal(staleNoticeForWidth(17), IDLE_STALE_NOTICE_SHORT)
  assert.equal(staleNoticeForWidth(16), IDLE_STALE_NOTICE_TINY)
  assert.equal(staleNoticeForWidth(11), IDLE_STALE_NOTICE_TINY)
  assert.ok(cellWidth(staleNoticeForWidth(10)) <= 10)
  assert.ok(cellWidth(staleNoticeForWidth(4)) <= 4)
  assert.equal(staleNoticeForWidth(0), "")
  for (const width of [4, 10, 11, 16, 17, 22, 23, 24, 33, 34]) {
    assert.ok(cellWidth(staleNoticeForWidth(width)) <= width)
  }
})

test("status polling is needed only while work is unfinished", () => {
  assert.equal(statusPollingNeeded([]), false)
  assert.equal(statusPollingNeeded([todo("a", "completed")]), false)
  assert.equal(statusPollingNeeded([todo("a", "cancelled"), todo("b", "completed")]), false)
  assert.equal(statusPollingNeeded([todo("a", "pending")]), true)
  assert.equal(statusPollingNeeded([todo("a", "in_progress")]), true)
  assert.equal(statusPollingNeeded([todo("a", "completed"), todo("b", "pending")]), true)
})

test("a cold cached status is not trusted until the session is confirmed", () => {
  const unfinished = [todo("a", "pending")]
  assert.equal(confirmedSessionStaleNotice(false, "idle", unfinished), null)
  assert.equal(confirmedSessionStaleNotice(true, "idle", unfinished), IDLE_STALE_NOTICE)
  assert.equal(confirmedSessionStaleNotice(true, "busy", unfinished), null)
  assert.equal(confirmedSessionStaleNotice(true, undefined, unfinished), null)
})

test("a snapshot isolated to another session cannot produce the notice", () => {
  const current = { id: "s1", signature: "s1", time: 1, done: 0, todos: [todo("a", "pending")] }
  const state = { sessionID: "ses_a", current, snapshots: [current], messages: [], loaded: true, error: null }

  const active = sessionSnapshot(state, "ses_a")
  assert.equal(sessionStaleNotice("idle", active.current.todos), IDLE_STALE_NOTICE)

  const switched = sessionSnapshot(state, "ses_b")
  assert.equal(switched.current, null)
  assert.equal(sessionStaleNotice("idle", switched.current?.todos ?? []), null)
})

test("validates the V2 active-session map strictly", () => {
  // The generated V2 client returns `SessionActiveOutput.data`, an unwrapped
  // map of session id to `{ type: "running" }`.
  assert.deepEqual(activeSessionIDs({ ses_a: { type: "running" } }), ["ses_a"])
  assert.deepEqual(
    activeSessionIDs({ ses_a: { type: "running" }, ses_b: { type: "running" } }),
    ["ses_a", "ses_b"],
  )
  // A single-key raw-output envelope is tolerated for host compatibility.
  assert.deepEqual(activeSessionIDs({ data: { ses_a: { type: "running" } } }), ["ses_a"])
  // An empty map is a valid authoritative "nothing is running" answer.
  assert.deepEqual(activeSessionIDs({}), [])
  assert.deepEqual(activeSessionIDs({ data: {} }), [])
  assert.deepEqual(activeSessionIDs(Object.assign(Object.create(null), { ses_a: { type: "running" } })), ["ses_a"])

  // The endpoint is a map, not an array, Map, primitive or envelope. A
  // malformed response must never be read as an empty active map.
  for (const value of [
    undefined,
    null,
    "ses_a",
    42,
    [],
    ["ses_a", "ses_b"],
    new Map([["ses_a", { type: "running" }]]),
    new Date(),
    { error: { message: "unavailable" } },
    { data: null },
    { data: "ses_a" },
    { data: [] },
    { data: {}, extra: true },
  ]) {
    assert.equal(activeSessionIDs(value), null)
  }

  // Partial or wrong-schema entries invalidate the whole snapshot rather than
  // being silently dropped (which would imply the dropped session is idle).
  for (const value of [
    { ses_a: null },
    { ses_a: {} },
    { ses_a: "running" },
    { ses_a: { type: "idle" } },
    { ses_a: { type: "running" }, ses_b: null },
    { ses_a: { type: "running" }, ses_b: { type: "idle" } },
    { ses_a: { type: 1 } },
  ]) {
    assert.equal(activeSessionIDs(value), null)
  }
})

test("recognises execution lifecycle and status events with their payloads", () => {
  const started = event("session.execution.started", "ses_a")
  const succeeded = event("session.execution.succeeded", "ses_a")
  const failed = event("session.execution.failed", "ses_a", { error: { type: "x", message: "x" } })
  const interrupted = event("session.execution.interrupted", "ses_a", { reason: "user" })
  const busy = event("session.status", "ses_a", { status: { type: "busy" } })
  const retry = event("session.status", "ses_a", { status: { type: "retry" } })
  const idle = event("session.status", "ses_a", { status: { type: "idle" } })

  assert.equal(eventType(started), "session.execution.started")
  assert.equal(statusEventSessionID(started), "ses_a")
  assert.equal(isSessionStatusEvent(started), true)
  assert.equal(isSessionStatusEvent({ details: { type: "message.updated" } }), false)
  assert.equal(isSessionStatusEvent(undefined), false)
  assert.equal(eventType({ details: { type: "message.updated" } }), "message.updated")
  assert.equal(eventType(undefined), "")

  assert.deepEqual(sessionActivityFromEvent(started), { sessionID: "ses_a", kind: "running", confirmed: true })
  for (const idleEvent of [succeeded, failed, interrupted, idle, { type: "session.idle", data: { sessionID: "ses_a" } }]) {
    assert.deepEqual(sessionActivityFromEvent(idleEvent), { sessionID: "ses_a", kind: "idle", confirmed: true })
  }
  assert.deepEqual(sessionActivityFromEvent(busy), { sessionID: "ses_a", kind: "running", confirmed: true })
  assert.deepEqual(sessionActivityFromEvent(retry), { sessionID: "ses_a", kind: "running", confirmed: true })
  assert.equal(sessionActivityFromEvent({ details: { type: "message.updated", data: { sessionID: "ses_a" } } }), null)
  assert.equal(sessionActivityFromEvent({ details: { type: "session.execution.started" } }), null)
})

test("the tracker hydrates idle only from the authoritative active-session map", async () => {
  const running = createSessionStatusTracker({
    probeActive: async () => ({ ses_a: { type: "running" } }),
  })
  assert.deepEqual(await running.probe("ses_a"), { kind: "running", confirmed: true })
  assert.deepEqual(running.statusFor("ses_a"), { kind: "running", confirmed: true })

  const idle = createSessionStatusTracker({
    probeActive: async () => ({}),
  })
  assert.deepEqual(await idle.probe("ses_a"), { kind: "idle", confirmed: true })
  assert.deepEqual(idle.statusFor("ses_a"), { kind: "idle", confirmed: true })

  const wrapped = createSessionStatusTracker({
    probeActive: async () => ({ data: { ses_a: { type: "running" } } }),
  })
  assert.deepEqual(await wrapped.probe("ses_a"), { kind: "running", confirmed: true })
})

test("a failed probe is unknown and never uses the cached host status", async () => {
  const tracker = createSessionStatusTracker({
    probeActive: async () => {
      throw new Error("offline")
    },
    // A stale host cache is not an authority, even when it says running.
    readStatus: () => "running",
  })
  assert.deepEqual(await tracker.probe("ses_a"), { kind: "unknown", confirmed: false })
  assert.equal(
    confirmedSessionStaleNotice(tracker.statusFor("ses_a").confirmed, tracker.statusFor("ses_a").kind, [
      todo("a", "pending"),
    ]),
    null,
  )
})

test("lifecycle events unlock the warning after a failed initial probe", async () => {
  const tracker = createSessionStatusTracker({
    probeActive: async () => {
      throw new Error("offline")
    },
  })
  const todos = [todo("a", "pending")]
  await tracker.probe("ses_a")
  assert.equal(tracker.statusFor("ses_a").confirmed, false)

  tracker.observe(event("session.execution.started", "ses_a"))
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "running", confirmed: true })
  assert.equal(confirmedSessionStaleNotice(true, tracker.statusFor("ses_a").kind, todos), null)

  tracker.observe(event("session.execution.succeeded", "ses_a"))
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "idle", confirmed: true })
  assert.equal(confirmedSessionStaleNotice(true, tracker.statusFor("ses_a").kind, todos), IDLE_STALE_NOTICE)
})

test("a probe hides the previous hint until its authoritative result arrives", async () => {
  const probe = deferred()
  const tracker = createSessionStatusTracker({
    probeActive: () => probe.promise,
  })
  const pending = tracker.probe("ses_a")
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "unknown", confirmed: false })
  probe.resolve({})
  await pending
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "idle", confirmed: true })
})

test("a quiet routine probe keeps the last-seen state visible while it checks", async () => {
  let call = 0
  let release
  const tracker = createSessionStatusTracker({
    probeActive: () => {
      call += 1
      if (call === 1) return Promise.resolve({})
      return new Promise((resolve) => {
        release = resolve
      })
    },
  })
  await tracker.probe("ses_a")
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "idle", confirmed: true })

  const quiet = tracker.probe("ses_a", { quiet: true })
  // "Last seen" is still true while the next snapshot is in flight; the
  // notice must not flash off on every polling interval.
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "idle", confirmed: true })
  release({ ses_a: { type: "running" } })
  await quiet
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "running", confirmed: true })
})

test("concurrent probes for one session share a single request", async () => {
  const probe = deferred()
  let calls = 0
  const tracker = createSessionStatusTracker({
    probeActive: () => {
      calls += 1
      return probe.promise
    },
  })
  const first = tracker.probe("ses_a")
  const second = tracker.probe("ses_a", { quiet: true })
  assert.equal(first, second)
  assert.equal(calls, 1)
  probe.resolve({})
  await Promise.all([first, second])
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "idle", confirmed: true })
})

test("switching sessions hides the previous visit's confirmed state first", async () => {
  const tracker = createSessionStatusTracker({
    probeActive: async () => ({}),
  })
  await tracker.probe("ses_a")
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "idle", confirmed: true })
  tracker.begin("ses_a")
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "idle", confirmed: false })
  assert.equal(
    confirmedSessionStaleNotice(tracker.statusFor("ses_a").confirmed, tracker.statusFor("ses_a").kind, [
      todo("a", "pending"),
    ]),
    null,
  )
})

test("tracker subscribers are notified on hydration and on lifecycle changes", async () => {
  let notifications = 0
  const tracker = createSessionStatusTracker({
    probeActive: async () => ({}),
  })
  const stop = tracker.subscribe(() => {
    notifications += 1
  })
  await tracker.probe("ses_a") // pending + idle
  assert.ok(notifications >= 2)
  tracker.observe(event("session.execution.started", "ses_a"))
  tracker.observe(event("session.execution.succeeded", "ses_a"))
  assert.ok(notifications >= 4)
  const seen = notifications
  stop()
  tracker.observe(event("session.execution.started", "ses_a"))
  assert.equal(notifications, seen)
})

test("a run started by another client is picked up without a lifecycle event", async () => {
  let active = {}
  const tracker = createSessionStatusTracker({
    probeActive: async () => active,
  })
  const todos = [todo("a", "pending")]
  await tracker.probe("ses_a")
  assert.equal(confirmedSessionStaleNotice(tracker.statusFor("ses_a").confirmed, tracker.statusFor("ses_a").kind, todos), IDLE_STALE_NOTICE)
  // The local event stream is disconnected: no started event arrives, but
  // the next authoritative poll sees the run.
  active = { ses_a: { type: "running" } }
  await tracker.probe("ses_a")
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "running", confirmed: true })
  assert.equal(confirmedSessionStaleNotice(tracker.statusFor("ses_a").confirmed, tracker.statusFor("ses_a").kind, todos), null)
})

test("a failed probe hides a previously confirmed idle hint", async () => {
  let offline = false
  const tracker = createSessionStatusTracker({
    probeActive: async () => {
      if (offline) throw new Error("disconnected")
      return {}
    },
  })
  const todos = [todo("a", "pending")]
  await tracker.probe("ses_a")
  assert.equal(confirmedSessionStaleNotice(tracker.statusFor("ses_a").confirmed, tracker.statusFor("ses_a").kind, todos), IDLE_STALE_NOTICE)
  offline = true
  await tracker.probe("ses_a")
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "unknown", confirmed: false })
  assert.equal(confirmedSessionStaleNotice(tracker.statusFor("ses_a").confirmed, tracker.statusFor("ses_a").kind, todos), null)
})

test("a confirmed status ages out without a fresh probe", async () => {
  let clock = 1000
  const tracker = createSessionStatusTracker({
    probeActive: async () => ({}),
    now: () => clock,
  })
  await tracker.probe("ses_a")
  assert.deepEqual(tracker.statusFor("ses_a", { now: 5000, maxAgeMs: 9000 }), { kind: "idle", confirmed: true })
  assert.deepEqual(tracker.statusFor("ses_a", { now: 10001, maxAgeMs: 9000 }), { kind: "unknown", confirmed: false })

  // A repeated successful probe refreshes the freshness stamp.
  clock = 20000
  await tracker.probe("ses_a")
  assert.deepEqual(tracker.statusFor("ses_a", { now: 25000, maxAgeMs: 9000 }), { kind: "idle", confirmed: true })
})

test("a probe that resolves after the freshness window is discarded", async () => {
  let clock = 1000
  let resolveProbe
  const tracker = createSessionStatusTracker({
    probeActive: () =>
      new Promise((resolve) => {
        resolveProbe = resolve
      }),
    now: () => clock,
  })
  const pending = tracker.probe("ses_a")
  clock += 20000
  resolveProbe({})
  await pending
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "unknown", confirmed: false })
})

test("a stale probe response cannot overwrite a newer lifecycle event", async () => {
  const probe = deferred()
  const tracker = createSessionStatusTracker({
    probeActive: () => probe.promise,
  })
  const pending = tracker.probe("ses_a")
  tracker.observe(event("session.execution.started", "ses_a"))
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "running", confirmed: true })
  probe.resolve({})
  await pending
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "running", confirmed: true })
})

test("a repeated lifecycle event still invalidates an in-flight probe", async () => {
  const probe = deferred()
  const tracker = createSessionStatusTracker({
    probeActive: () => probe.promise,
  })
  tracker.observe(event("session.execution.started", "ses_a"))
  const pending = tracker.probe("ses_a")
  tracker.observe(event("session.execution.started", "ses_a")) // same state
  probe.resolve({})
  await pending
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "running", confirmed: true })
})

test("the tracker isolates sessions and ignores unrelated events", async () => {
  const tracker = createSessionStatusTracker({
    probeActive: async () => ({ ses_a: { type: "running" } }),
  })
  await tracker.probe("ses_a")
  assert.deepEqual(tracker.statusFor("ses_a"), { kind: "running", confirmed: true })
  assert.equal(tracker.statusFor("ses_b"), null)
  assert.equal(tracker.observe({ details: { type: "message.updated", data: { sessionID: "ses_a" } } }), false)
  assert.equal(tracker.observe(event("session.execution.started", "ses_b")), true)
  assert.deepEqual(tracker.statusFor("ses_b"), { kind: "running", confirmed: true })
})
