// Session activity for the sidebar's idle hint.
//
// V2's TUI data store implements `session.status(id)` as
// `session.active[id] ?? "idle"`. The active map is hydrated from the server's
// `session.active` endpoint when the TUI connects, and updated by durable
// execution lifecycle events. A cached "idle" is therefore also the value for
// an id that has not been hydrated yet, so it is not proof of idleness.
//
// This module never treats a bare idle status as confirmation. Initial
// hydration comes from the server's active-session map; running/idle
// transitions come from the execution lifecycle events (and the host's
// status/idle events when present). A failed hydration leaves the status
// unknown, which suppresses the hint rather than claiming idle.

import { cellWidth, todoProgress, truncateCells } from "./todo-data.mjs"

const RUNNING_STATUSES = new Set(["busy", "retry", "retrying", "running", "working", "active"])
const IDLE_STATUSES = new Set(["idle"])

export const IDLE_STALE_NOTICE = "Last seen idle \u00b7 list may be stale"
export const IDLE_STALE_NOTICE_MEDIUM = "Last seen idle \u00b7 stale?"
export const IDLE_STALE_NOTICE_SHORT = "list may be stale"
export const IDLE_STALE_NOTICE_TINY = "list stale?"

/** Poll the authoritative active-session map while the sidebar is mounted for
 *  a session that still has unfinished todos. It is not tied to whether the
 *  hint is currently visible: a run started or finished by another client
 *  must be picked up even while this client's event stream is disconnected,
 *  and a transient probe failure must recover on the next interval. */
export const STATUS_PROBE_INTERVAL_MS = 4000
/** A confirmed status older than this is not shown as current. This also
 *  covers a suspended/throttled poll and a disconnected HTTP channel. */
export const STATUS_MAX_AGE_MS = 9000
/** A probe that has not settled by this point is aborted and treated as
 *  unknown. The V2 client accepts `RequestOptions.signal` and forwards it to
 *  fetch, so the underlying request is cancelled rather than left hanging.
 *  The in-flight entry is released at the timeout, which lets the next poll
 *  recover after the network returns. */
export const STATUS_PROBE_TIMEOUT_MS = 8000

/** A complete, self-explanatory warning that fits the sidebar width. It says
 *  "last seen" on purpose: a successful poll is a snapshot, and an event
 *  stream that is down can miss a transition. At the default 24 cells the
 *  medium wording fits; narrower widths fall back rather than truncating the
 *  meaningful part away. */
export function staleNoticeForWidth(width) {
  const limit = Math.max(0, Math.floor(Number(width) || 0))
  if (cellWidth(IDLE_STALE_NOTICE) <= limit) return IDLE_STALE_NOTICE
  if (cellWidth(IDLE_STALE_NOTICE_MEDIUM) <= limit) return IDLE_STALE_NOTICE_MEDIUM
  if (cellWidth(IDLE_STALE_NOTICE_SHORT) <= limit) return IDLE_STALE_NOTICE_SHORT
  if (cellWidth(IDLE_STALE_NOTICE_TINY) <= limit) return IDLE_STALE_NOTICE_TINY
  return truncateCells(IDLE_STALE_NOTICE_TINY, limit)
}

function statusText(value) {
  if (typeof value === "string") return value
  if (!value || typeof value !== "object") return ""
  const nested = value.type ?? value.status ?? value.state
  if (typeof nested === "string") return nested
  if (nested && typeof nested === "object") {
    const inner = nested.type ?? nested.status
    if (typeof inner === "string") return inner
  }
  return ""
}

/** "idle", "running" or "unknown". Only an explicit idle status is idle;
 *  absent and unrecognised values stay unknown. */
export function classifySessionStatus(value) {
  const raw = statusText(value).trim().toLowerCase().replace(/[\s-]+/g, "_")
  if (IDLE_STATUSES.has(raw)) return "idle"
  if (RUNNING_STATUSES.has(raw)) return "running"
  return "unknown"
}

/** The warning row for an agent last observed idle that still has pending or
 *  in-progress todos. Completed and cancelled items do not count as
 *  unfinished; a completed or empty list is never polled. */
export function sessionStaleNotice(statusValue, todos) {
  if (classifySessionStatus(statusValue) !== "idle") return null
  const progress = todoProgress(Array.isArray(todos) ? todos : [])
  return progress.remaining > 0 ? IDLE_STALE_NOTICE : null
}

/** Whether a mounted sidebar should keep polling status for this list. It
 *  polls for running sessions too, so a run that ends while events are
 *  disconnected can still turn back into the warning. */
export function statusPollingNeeded(todos) {
  return todoProgress(Array.isArray(todos) ? todos : []).remaining > 0
}

/** The same notice, but only once the session's status is confirmed. A cold
 *  cached status is not proof. */
export function confirmedSessionStaleNotice(ready, statusValue, todos) {
  return ready === true ? sessionStaleNotice(statusValue, todos) : null
}

/** Event type across the shapes `data.listen` has delivered: current hosts
 *  nest the event under `details`, older ones pass it directly or wrap a
 *  sync event. */
export function eventType(event) {
  const type =
    event?.details?.type ??
    event?.type ??
    event?.data?.syncEvent?.type ??
    event?.syncEvent?.type ??
    ""
  return typeof type === "string" ? type : ""
}

function eventPayload(event) {
  return event?.details?.data ?? event?.data ?? event?.syncEvent?.data ?? event?.details ?? event
}

/** The session a status event belongs to, when the host includes it. */
export function statusEventSessionID(event) {
  const payload = eventPayload(event)
  const id = payload?.sessionID ?? event?.details?.sessionID ?? event?.sessionID
  return typeof id === "string" && id ? id : null
}

/** Status events that can carry a running/idle transition. */
export function isSessionStatusEvent(event) {
  const type = eventType(event)
  return (
    type === "session.status" ||
    type === "session.idle" ||
    type === "session.execution.started" ||
    type === "session.execution.succeeded" ||
    type === "session.execution.failed" ||
    type === "session.execution.interrupted"
  )
}

function isPlainRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isRunningActive(value) {
  // The V2 SDK's SessionActive is exactly `{ type: "running" }`. Any other
  // value means the response is partial or from an unknown schema.
  return isPlainRecord(value) && value.type === "running"
}

/** Normalise the V2 `session.active` response and validate it strictly.
 *
 *  The generated V2 client returns the unwrapped map
 *  `{ [sessionID]: { type: "running" } }`; a single-key `{ data }` wrapper is
 *  also accepted for hosts that expose the raw output envelope. Arrays, Maps,
 *  primitives, error envelopes and maps with any non-running value return
 *  `null`. A malformed or partially invalid response must never be read as an
 *  empty active map, because an empty map is a valid "nothing is running"
 *  answer and would otherwise imply that the session is idle. */
export function activeSessionIDs(value) {
  let source = value
  if (
    isPlainRecord(source) &&
    Object.keys(source).length === 1 &&
    Object.prototype.hasOwnProperty.call(source, "data")
  ) {
    source = source.data
  }
  if (!isPlainRecord(source)) return null
  const ids = []
  for (const [id, status] of Object.entries(source)) {
    if (!id || !isRunningActive(status)) return null
    ids.push(id)
  }
  return ids
}

/** The confirmed activity a host event carries, or null when the event does
 *  not describe activity for a specific session. */
export function sessionActivityFromEvent(event) {
  const type = eventType(event)
  const sessionID = statusEventSessionID(event)
  if (!sessionID) return null
  if (type === "session.execution.started") {
    return { sessionID, kind: "running", confirmed: true }
  }
  if (
    type === "session.execution.succeeded" ||
    type === "session.execution.failed" ||
    type === "session.execution.interrupted" ||
    type === "session.idle"
  ) {
    return { sessionID, kind: "idle", confirmed: true }
  }
  if (type === "session.status") {
    const kind = classifySessionStatus(eventPayload(event)?.status)
    if (kind !== "unknown") return { sessionID, kind, confirmed: true }
  }
  return null
}

/** A small session-activity tracker used by the TUI.
 *
 *  `probeActive(sessionID, { signal })` must return the server's authoritative
 *  active-session map (the V2 `session.active` endpoint). The tracker passes
 *  an AbortSignal and aborts a request that exceeds `probeTimeoutMs`.
 *
 *  The TUI's cached `session.status(id)` is deliberately not consulted: it can
 *  lag a missed finish event and would then keep a stale "running" value over
 *  a successful idle snapshot. A failed, timed-out or malformed probe becomes
 *  unknown, never idle.
 */
export function createSessionStatusTracker({
  probeActive,
  now = () => Date.now(),
  probeTimeoutMs = STATUS_PROBE_TIMEOUT_MS,
  setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
  clearTimeoutFn = (timer) => clearTimeout(timer),
} = {}) {
  const states = new Map()
  const seqs = new Map()
  const probes = new Map()
  const listeners = new Set()
  let version = 0

  const seqFor = (sessionID) => seqs.get(sessionID) ?? 0
  const emit = () => {
    version += 1
    for (const listener of listeners) listener(version)
  }
  const publicState = (sessionID) => {
    const state = states.get(sessionID)
    return state ? { kind: state.kind, confirmed: state.confirmed } : null
  }
  const set = (sessionID, kind, confirmed) => {
    const previous = states.get(sessionID)
    if (previous && previous.kind === kind && previous.confirmed === confirmed) {
      // A repeated successful probe still refreshes the freshness stamp.
      states.set(sessionID, { ...previous, checkedAt: now() })
      return false
    }
    states.set(sessionID, { kind, confirmed, checkedAt: now() })
    seqs.set(sessionID, seqFor(sessionID) + 1)
    emit()
    return true
  }

  /** A probe is in flight: hide a previously confirmed hint without bumping
   *  the event sequence, so an execution event during the probe still wins. */
  const markPending = (sessionID, notify) => {
    const previous = states.get(sessionID)
    if (previous?.confirmed === false) return
    states.set(sessionID, {
      kind: previous?.kind ?? "unknown",
      confirmed: false,
      checkedAt: previous?.checkedAt ?? 0,
    })
    if (notify) emit()
  }

  /** Hide a previous visit's confirmed state synchronously before the
   *  switched-to sidebar renders. No signal write: the session switch itself
   *  re-renders the child, which then reads the pending state. */
  function begin(sessionID) {
    if (sessionID) markPending(sessionID, false)
  }

  function observe(event) {
    const update = sessionActivityFromEvent(event)
    if (!update) return false
    const changed = set(update.sessionID, update.kind, update.confirmed)
    // Even a repeated event is newer than an in-flight probe; invalidate that
    // probe so it cannot overwrite the event's state.
    if (!changed) seqs.set(update.sessionID, seqFor(update.sessionID) + 1)
    return true
  }

  async function runProbe(sessionID, options = {}) {
    const probeID = (probes.get(sessionID) ?? 0) + 1
    probes.set(sessionID, probeID)
    // A routine refresh keeps the previous observation visible: the notice
    // already says "last seen", so it must not flash off every interval. A
    // failure still resolves to unknown and hides it.
    if (options?.quiet !== true) markPending(sessionID, true)
    const seq = seqFor(sessionID)
    const startedAt = now()
    const timeoutMs = Math.max(1, Math.floor(Number(probeTimeoutMs) || STATUS_PROBE_TIMEOUT_MS))
    const controller = typeof AbortController === "function" ? new AbortController() : null
    let timer = null
    let timedOut = false
    const timeout = new Promise((resolve) => {
      timer = setTimeoutFn(() => {
        timedOut = true
        try {
          controller?.abort()
        } catch {
          // Keep the timeout result even when abort is unsupported.
        }
        resolve(null)
      }, timeoutMs)
    })
    let next
    try {
      const active = await Promise.race([
        Promise.resolve(probeActive?.(sessionID, { signal: controller?.signal })),
        timeout,
      ])
      if (timedOut) throw new Error("status probe timed out")
      const ids = activeSessionIDs(active)
      if (!ids) throw new Error("unrecognised active-session response")
      next = { kind: ids.includes(sessionID) ? "running" : "idle", confirmed: true }
    } catch {
      // A failure, malformed response or timeout is unknown. The cached host
      // status is not used as an authority: it can lag a missed event.
      next = { kind: "unknown", confirmed: false }
    } finally {
      if (timer !== null) clearTimeoutFn(timer)
    }
    // A response that took longer than the freshness window is not a current
    // snapshot; do not let a late resolution revive a stale idle claim.
    if (now() - startedAt > STATUS_MAX_AGE_MS) {
      next = { kind: "unknown", confirmed: false }
    }
    // A lifecycle event received while the request was in flight is newer
    // than this snapshot; it wins even if the request timed out or resolved
    // out of order.
    if (probes.get(sessionID) !== probeID) return publicState(sessionID)
    if (seqFor(sessionID) !== seq) return publicState(sessionID)
    set(sessionID, next.kind, next.confirmed)
    return publicState(sessionID)
  }

  // One probe per session at a time. A poller must never stack requests while
  // one is pending. The timeout aborts and releases a hung request, so a later
  // poll (including after switching away and back) can open a fresh one.
  const inflight = new Map()
  function probe(sessionID, options = {}) {
    if (!sessionID) return Promise.resolve(null)
    const active = inflight.get(sessionID)
    if (active) return active
    const task = runProbe(sessionID, options).finally(() => {
      if (inflight.get(sessionID) === task) inflight.delete(sessionID)
    })
    inflight.set(sessionID, task)
    return task
  }

  return {
    begin,
    observe,
    probe,
    /** The public status. Pass `{ now, maxAgeMs }` to treat a confirmed but
     *  stale state as unknown; a disconnected/suspended probe then hides the
     *  hint instead of leaving a definitive idle claim on screen. */
    statusFor: (sessionID, options = {}) => {
      const state = states.get(sessionID)
      if (!state) return null
      const maxAgeMs = Number(options?.maxAgeMs)
      if (state.confirmed === true && Number.isFinite(maxAgeMs)) {
        const at = Number.isFinite(Number(options?.now)) ? Number(options.now) : now()
        if (at - state.checkedAt > maxAgeMs) return { kind: "unknown", confirmed: false }
      }
      return publicState(sessionID)
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    revision: () => version,
  }
}

/** Interval controller for the sidebar's status polls.
 *
 *  It is deliberately independent of whether the hint is visible: it runs
 *  while a sidebar is mounted for a session whose current list still has
 *  unfinished work, and it also runs while the session is known to be
 *  running, so a run that ends without an event can turn back into the
 *  hint. Only one probe is allowed in flight; ticks that arrive while a
 *  request hangs are dropped rather than stacked. A session change or
 *  unmount clears the timer and invalidates the in-flight request.
 *
 *  `setIntervalFn`/`clearIntervalFn` are injectable so tests can drive a fake
 *  clock. `onTick` advances the caller's clock signal on every interval,
 *  including intervals where a probe is skipped, so a stale confirmation can
 *  age out of the display.
 */
export function createSessionStatusPoller({
  probe,
  intervalMs = STATUS_PROBE_INTERVAL_MS,
  setIntervalFn = (fn, ms) => setInterval(fn, ms),
  clearIntervalFn = (timer) => clearInterval(timer),
  onTick = () => {},
} = {}) {
  const period = Math.max(1, Math.floor(Number(intervalMs) || STATUS_PROBE_INTERVAL_MS))
  let sessionID = null
  let active = false
  let timer = null
  let generation = 0
  let inFlight = false

  const clear = () => {
    if (timer !== null) {
      clearIntervalFn(timer)
      timer = null
    }
  }

  const tick = () => {
    try {
      onTick()
    } catch {
      // A renderer callback must not break the schedule.
    }
    if (!active || !sessionID || inFlight || typeof probe !== "function") return
    const currentGeneration = generation
    inFlight = true
    Promise.resolve()
      .then(() => probe(sessionID, { quiet: true }))
      .catch(() => {
        // The tracker converts probe failures into unknown; an unexpected
        // rejection must not break later intervals.
      })
      .then(() => {
        if (generation === currentGeneration) inFlight = false
      })
  }

  /** Point the poller at a session. `shouldPoll` is false when the list has
   *  no unfinished todos; repeated calls with the same target are no-ops so
   *  a re-render does not reset the interval. */
  function watch(nextSessionID, shouldPoll = true) {
    const nextActive = shouldPoll === true && typeof nextSessionID === "string" && nextSessionID !== ""
    const next = nextActive ? nextSessionID : null
    if (next === sessionID && nextActive === active) return
    clear()
    generation += 1
    inFlight = false
    sessionID = next
    active = nextActive
    if (!nextActive) return
    timer = setIntervalFn(tick, period)
  }

  function stop() {
    clear()
    generation += 1
    inFlight = false
    sessionID = null
    active = false
  }

  return {
    watch,
    stop,
    tick,
    isPolling: () => timer !== null,
    target: () => sessionID,
  }
}
