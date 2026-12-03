// Incremental task-digest controller for opencode-task-digest.
//
// The controller is deliberately UI-free and model-free: the TUI provides
// one `complete(messages, options)` function and a clock, and the tests can
// provide fakes. It owns the per-session/per-task digest cache, event
// coverage, debouncing, one-request-at-a-time scheduling, retries, stale
// response rejection and honest failure state.
//
// Guarantees that matter to callers:
//   - work starts only while `setVisible(true)` is in effect;
//   - events are consumed in order and only after they were actually sent,
//     so a truncated batch leaves the rest pending instead of dropping them;
//   - a changed event (streaming text growing) is re-sent as a revision;
//   - events disappearing (revert/reload) invalidate that task's outline and
//     any in-flight response for it;
//   - one response per task is applied at a time; a reset or a manual retry
//     makes older responses stale and ignored;
//   - failures, an empty reply and an unresolved model are visible states,
//     not endless spinners.

import {
  DIGEST_OUTPUT_CLIP,
  digestCoverage,
  hashText,
  hasDigestToolCallMarkup,
  keyedWindows,
  mergeSeen,
  normalizeDigestText,
  redactErrorText,
  selectDigestBatch,
} from "./digest-data.mjs"

const DEFAULT_ENGINE_OPTIONS = {
  debounceMs: 900,
  cooldownMs: 1500,
  maxInputChars: 24000,
  maxAttempts: 3,
  maxCalls: 60,
  timeoutMs: 60000,
}

function clamp(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(max, Math.round(number)))
}

function errorText(error) {
  const text = redactErrorText(error?.message ?? error ?? "request failed")
  return text.slice(0, 180) || "request failed"
}

function isAbort(error) {
  return error?.name === "AbortError" || error?.code === "ABORT_ERR"
}

export function createDigestEngine(deps = {}) {
  const complete = typeof deps.complete === "function" ? deps.complete : async () => ({ text: "", disabled: true })
  const now = typeof deps.now === "function" ? deps.now : () => Date.now()
  const setTimer = typeof deps.setTimer === "function" ? deps.setTimer : setTimeout
  const clearTimer = typeof deps.clearTimer === "function" ? deps.clearTimer : clearTimeout
  const onUpdate = typeof deps.onUpdate === "function" ? deps.onUpdate : () => {}
  const log = typeof deps.log === "function" ? deps.log : () => {}
  const makeAbortController = typeof deps.createAbortController === "function"
    ? deps.createAbortController
    : () => new AbortController()

  const options = {
    debounceMs: clamp(deps.options?.debounceMs, DEFAULT_ENGINE_OPTIONS.debounceMs, 200, 10000),
    cooldownMs: clamp(deps.options?.cooldownMs, DEFAULT_ENGINE_OPTIONS.cooldownMs, 0, 120000),
    maxInputChars: clamp(deps.options?.maxInputChars, DEFAULT_ENGINE_OPTIONS.maxInputChars, 1000, 60000),
    maxAttempts: clamp(deps.options?.maxAttempts, DEFAULT_ENGINE_OPTIONS.maxAttempts, 0, 10),
    maxCalls: clamp(deps.options?.maxCalls, DEFAULT_ENGINE_OPTIONS.maxCalls, 0, 500),
    timeoutMs: clamp(deps.options?.timeoutMs, DEFAULT_ENGINE_OPTIONS.timeoutMs, 5000, 300000),
    includeThoughts: deps.options?.includeThoughts === true,
  }

  const digests = new Map()
  let visible = false
  let destroyed = false
  let source = { sessionID: null, messages: [], revert: null, running: false }
  let windows = []
  let pinnedKey = null
  let timer = null
  let timerKey = null
  let active = null
  let requestSeq = 0

  function clearScheduled() {
    if (timer !== null) {
      clearTimer(timer)
      timer = null
    }
    timerKey = null
  }

  function latestWindow() {
    return windows.length ? windows[windows.length - 1] : null
  }

  function sameWindow(left, right) {
    if (left === right) return true
    if (!left || !right) return false
    if (left.key !== right.key || left.promptText !== right.promptText) return false
    if (left.events.length !== right.events.length) return false
    for (let index = 0; index < left.events.length; index += 1) {
      if (left.events[index].key !== right.events[index].key) return false
      if (left.events[index].hash !== right.events[index].hash) return false
    }
    return true
  }

  function sameWindows(left, right) {
    if (left === right) return true
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1) {
      if (!sameWindow(left[index], right[index])) return false
    }
    return true
  }

  function shownWindow() {
    if (!windows.length) return null
    if (pinnedKey) {
      const found = windows.find((window) => window.key === pinnedKey)
      if (found) return found
      // The pinned prompt is no longer in the session (revert/reload): keep
      // the view useful by following the latest task again.
      pinnedKey = null
    }
    return latestWindow()
  }

  function shownKey() {
    return shownWindow()?.key ?? null
  }

  function entryFor(window, create = true) {
    if (!window) return null
    let entry = digests.get(window.key)
    if (!entry && create) {
      entry = {
        key: window.key,
        sessionID: window.sessionID,
        promptID: window.promptID,
        text: "",
        seen: {},
        model: "",
        pending: false,
        failed: false,
        noModel: false,
        error: "",
        attempts: 0,
        calls: 0,
        serial: 0,
        lastAttemptAt: 0,
        updatedAt: 0,
        truncated: false,
        cancelled: false,
        limitReached: false,
        resetReason: "",
        rebuild: null,
      }
      digests.set(window.key, entry)
    }
    return entry ?? null
  }

  function abortActive(reason = "cancelled") {
    if (!active) return
    const current = active
    active = null
    const entry = digests.get(current.key)
    if (entry) {
      // Advance the serial so a transport that ignores AbortSignal still has
      // its late response rejected. The response also carries a unique
      // request id, so it can never clear a newer task's active request.
      entry.serial = Math.max(entry.serial, current.serial) + 1
      entry.pending = false
      entry.cancelled = true
    }
    try {
      current.controller.abort(new Error(reason))
    } catch {
      // The transport may ignore aborts; the serial/id checks still protect us.
    }
  }

  function resetEntry(entry, reason) {
    if (!entry) return
    entry.serial += 1
    entry.text = ""
    entry.seen = {}
    entry.rebuild = null
    entry.model = ""
    entry.pending = false
    entry.failed = false
    entry.noModel = false
    entry.error = ""
    entry.attempts = 0
    entry.updatedAt = 0
    entry.truncated = false
    entry.cancelled = false
    entry.limitReached = false
    entry.resetReason = reason
    if (active && active.key === entry.key) abortActive(reason)
    log(`reset ${entry.key}: ${reason}`)
  }

  function reconcile() {
    // A cached outline is valid only while every event it saw still exists.
    // A revert (or a reload that drops old messages) removes events; keeping
    // the old outline would show work that no longer happened.
    for (const window of windows) {
      const entry = digests.get(window.key)
      if (!entry) continue
      reconcileEntry(window, entry)
    }
  }

  function reconcileEntry(window, entry) {
    const committedGone = digestCoverage(window.events, entry.seen).gone
    const stagedGone = digestCoverage(window.events, entry.rebuild?.seen ?? {}).gone
    if (!committedGone && !stagedGone) return
    const reason = `${Math.max(committedGone, stagedGone)} event(s) removed`
    if (!entry.rebuild) {
      resetEntry(entry, reason)
      return
    }
    // A staged outline may describe a removed event even if its committed
    // fallback never did. Discard all staged work, not the valid fallback;
    // keep rebuild mode and budgets so partial results cannot be published.
    if (active?.key === entry.key) abortActive(reason)
    entry.serial += 1
    entry.rebuild = { text: "", seen: {}, model: "" }
    if (committedGone) {
      entry.text = ""
      entry.seen = {}
      entry.model = ""
      entry.updatedAt = 0
      entry.resetReason = reason
    }
    log(`restart rebuild ${entry.key}: ${reason}`)
  }

  function reconcileActive() {
    // A request may be in flight when a revert/reload removes events. The
    // entry may not have a `seen` map yet (the first outline is still being
    // generated), so compare the batch's keys against the current task
    // rather than relying on the cached coverage.
    if (!active) return
    const window = windows.find((item) => item.key === active.key)
    const entry = digests.get(active.key)
    if (!window) {
      if (entry) resetEntry(entry, "task removed")
      else abortActive("task removed")
      return
    }
    const keys = new Set(window.events.map((event) => event.key))
    if (active.eventKeys.some((key) => !keys.has(key))) {
      if (entry?.rebuild) abortActive("event(s) removed during request")
      else if (entry) resetEntry(entry, "event(s) removed during request")
      else abortActive("event(s) removed during request")
    }
  }

  function commitRebuild(window, entry) {
    const work = entry?.rebuild
    if (!work || entry.pending || !window?.events.length || !work.text ||
        hasDigestToolCallMarkup(work.text) ||
        !digestCoverage(window.events, work.seen).upToDate ||
        digestCoverage(window.events, entry.seen).gone) return false
    entry.text = work.text
    entry.seen = work.seen
    entry.model = work.model
    entry.rebuild = null
    entry.failed = false
    entry.noModel = false
    entry.error = ""
    entry.attempts = 0
    entry.truncated = false
    entry.cancelled = false
    entry.limitReached = false
    entry.resetReason = ""
    return true
  }

  function schedule(delayOverride, reset = false) {
    if (!visible || destroyed) return
    if (timer !== null) {
      if (!reset) return
      clearScheduled()
    }
    const window = shownWindow()
    if (!window) return
    const entry = entryFor(window)
    if (entry.pending) return
    if (commitRebuild(window, entry)) onUpdate()
    const coverage = digestCoverage(window.events, (entry.rebuild ?? entry).seen)
    if (coverage.upToDate) return
    if (entry.limitReached || entry.noModel) return
    if (options.maxAttempts > 0 && entry.attempts >= options.maxAttempts) return
    if (options.maxCalls > 0 && entry.calls >= options.maxCalls) {
      entry.limitReached = true
      onUpdate()
      return
    }
    let delay
    if (delayOverride !== undefined) {
      delay = Math.max(0, Number(delayOverride) || 0)
    } else {
      const cooldownLeft = entry.lastAttemptAt
        ? Math.max(0, entry.lastAttemptAt + options.cooldownMs - now())
        : 0
      const retryBackoff = entry.failed && entry.attempts > 0
        ? Math.min(60000, options.cooldownMs * Math.pow(2, entry.attempts - 1))
        : 0
      delay = Math.max(options.debounceMs, cooldownLeft, retryBackoff)
    }
    timerKey = window.key
    timer = setTimer(() => {
      timer = null
      timerKey = null
      void run()
    }, delay)
  }

  function withTimeout(promise, controller, onTimeout) {
    if (!options.timeoutMs) return promise
    return new Promise((resolve, reject) => {
      let settled = false
      const timeout = setTimer(() => {
        if (settled) return
        settled = true
        const error = new Error(`timeout after ${Math.round(options.timeoutMs / 1000)}s`)
        error.name = "TimeoutError"
        onTimeout()
        try {
          controller.abort(error)
        } catch {
          // ignore
        }
        reject(error)
      }, options.timeoutMs)
      promise.then(
        (value) => {
          if (settled) return
          settled = true
          clearTimer(timeout)
          resolve(value)
        },
        (error) => {
          if (settled) return
          settled = true
          clearTimer(timeout)
          reject(error)
        },
      )
    })
  }

  async function run() {
    if (!visible || destroyed) return false
    const window = shownWindow()
    if (!window) return false
    const entry = entryFor(window)
    if (entry.pending) return false
    // Old cache entries from earlier versions can contain tool-call markup.
    if (hasDigestToolCallMarkup(entry.text)) {
      entry.text = ""
      entry.seen = {}
    }
    let work = entry.rebuild ?? entry
    let coverage = digestCoverage(window.events, work.seen)
    if (coverage.gone > 0) {
      reconcileEntry(window, entry)
      work = entry.rebuild ?? entry
      coverage = digestCoverage(window.events, work.seen)
    }
    if (!window.events.length) {
      entry.limitReached = false
      return false
    }
    if (coverage.upToDate) {
      if (commitRebuild(window, entry)) onUpdate()
      entry.limitReached = false
      return false
    }
    if (entry.noModel) return false
    if (options.maxAttempts > 0 && entry.attempts >= options.maxAttempts) return false
    if (options.maxCalls > 0 && entry.calls >= options.maxCalls) {
      entry.limitReached = true
      onUpdate()
      return false
    }
    const batch = selectDigestBatch(
      window.events,
      work.seen,
      work.text,
      options.maxInputChars,
      window.promptText,
    )
    if (!batch.batch.length) return false

    const serial = ++entry.serial
    entry.pending = true
    entry.cancelled = false
    entry.error = ""
    entry.failed = false
    entry.truncated = false
    entry.calls += 1
    entry.lastAttemptAt = now()
    const controller = makeAbortController()
    const requestId = ++requestSeq
    active = {
      id: requestId,
      key: window.key,
      serial,
      controller,
      eventKeys: batch.batch.map((event) => event.key),
    }
    let timedOut = false
    log(`request ${window.key}: ${batch.batch.length}/${batch.pending.length} event(s), ${batch.inputChars} chars`)
    onUpdate()

    let result = null
    let failure = null
    try {
      result = await withTimeout(
        complete({
          messages: batch.messages,
          task: window,
          entry: { ...entry, text: work.text, seen: { ...work.seen }, rebuild: undefined },
          signal: controller.signal,
          modelRef: deps.modelRef ?? "",
        }),
        controller,
        () => {
          timedOut = true
        },
      )
    } catch (error) {
      failure = error
    }

    if (destroyed) return false
    // `resetEntry` (revert/session reload) bumps the serial; a manual retry
    // aborts and bumps it too. In both cases this response is stale.
    if (entry.serial !== serial) return false
    if (active && active.id === requestId) active = null
    entry.pending = false
    entry.lastAttemptAt = now()

    if (failure && isAbort(failure) && !timedOut) {
      entry.cancelled = true
      log(`cancelled ${window.key}: ${errorText(failure)}`)
      onUpdate()
      return false
    }
    entry.cancelled = false
    if (failure) {
      entry.failed = true
      entry.truncated = false
      entry.error = errorText(failure)
      entry.attempts += 1
      log(`failed ${window.key}: ${entry.error}`)
    } else if (result?.disabled) {
      entry.failed = true
      entry.truncated = false
      entry.noModel = true
      entry.error = String(result?.disabledReason || "no model resolved \u00b7 set digestModel or a default model")
      entry.attempts += 1
      log(`no model ${window.key}`)
    } else {
      const rawText = String(result?.text ?? "")
      const text = normalizeDigestText(rawText)
      const truncated = result?.truncated === true || rawText.length > DIGEST_OUTPUT_CLIP
      if (truncated) {
        // An incomplete reply must not consume events or replace a good
        // outline: the same batch stays pending, so r (or the next quiet
        // update) asks again for a complete one.
        entry.failed = true
        entry.truncated = true
        entry.attempts += 1
        entry.model = String(result?.modelLabel ?? result?.model ?? entry.model ?? "")
        entry.error = entry.model
          ? `model reply truncated from ${entry.model}`
          : "model reply truncated"
        log(`truncated ${window.key}: ${entry.error}`)
      } else if (hasDigestToolCallMarkup(rawText)) {
        // Do not log or retain any part of the malformed response.
        entry.failed = true
        entry.truncated = false
        entry.attempts += 1
        entry.error = "model reply contained tool-call markup"
        log(`invalid ${window.key}: ${entry.error}`)
      } else if (text) {
        work.text = text
        work.seen = mergeSeen(work.seen, batch.batch)
        work.model = String(result?.modelLabel ?? result?.model ?? work.model ?? "")
        commitRebuild(shownWindow(), entry)
        entry.failed = false
        entry.noModel = false
        entry.error = ""
        entry.attempts = 0
        entry.truncated = false
        entry.updatedAt = now()
        entry.resetReason = ""
        log(`updated ${window.key}: ${text.length} chars, ${batch.batch.length} event(s)`)
      } else {
        entry.failed = true
        entry.truncated = false
        entry.attempts += 1
        entry.model = String(result?.modelLabel ?? result?.model ?? entry.model ?? "")
        entry.error = entry.model ? `empty reply from ${entry.model}` : "empty reply"
        log(`empty ${window.key}: ${entry.error}`)
      }
    }
    onUpdate()
    schedule()
    return true
  }

  function setSource(next = {}) {
    const sessionID = next.sessionID == null ? null : String(next.sessionID)
    const messages = Array.isArray(next.messages) ? next.messages : []
    const revert = next.revert ?? null
    const sessionChanged = sessionID !== source.sessionID
    const previousWindows = windows
    const previousShown = shownWindow()
    source = { sessionID, messages, revert, running: next.running === true }
    windows = sessionID ? keyedWindows(sessionID, messages, revert, { includeThoughts: options.includeThoughts }) : []
    const sourceChanged = sessionChanged || !sameWindows(previousWindows, windows)
    // A streaming latest task must not keep restarting the quiet period of a
    // pinned older task. Only changes to the task actually being summarized
    // reset its debounce; changes elsewhere still schedule it if idle.
    const shownChanged = !sameWindow(previousShown, shownWindow())
    if (sessionChanged) {
      pinnedKey = null
      clearScheduled()
      abortActive("session changed")
    }
    reconcile()
    reconcileActive()
    if (pinnedKey && !windows.some((window) => window.key === pinnedKey)) pinnedKey = null
    if (active && active.key !== shownKey()) abortActive("task changed")
    if (active && shownChanged && digests.get(active.key)?.rebuild) abortActive("source changed")
    // A vanished in-flight event may have been the only event not already
    // covered by a valid staged outline. Publish it without another call,
    // after all removal checks and stale-request invalidation have run.
    for (const window of windows) {
      const entry = digests.get(window.key)
      if (entry) commitRebuild(window, entry)
    }
    if (timer !== null && timerKey !== shownKey()) clearScheduled()
    onUpdate()
    // True debounce: a real event/source change restarts the quiet period;
    // an unchanged periodic refresh must not delay an already scheduled retry.
    // Only the shown task's own changes restart its timer.
    schedule(undefined, sessionChanged || shownChanged)
  }

  function setVisible(value) {
    if (destroyed) return
    const next = value === true
    if (visible === next) return
    visible = next
    if (!visible) {
      clearScheduled()
      abortActive("view closed")
      onUpdate()
      return
    }
    onUpdate()
    schedule()
  }

  function selectTask(delta) {
    if (!windows.length) return
    const current = shownWindow()
    const index = current ? windows.indexOf(current) : windows.length - 1
    const target = Math.max(0, Math.min(windows.length - 1, index + delta))
    if (windows[target] === current) return
    pinnedKey = target === windows.length - 1 ? null : windows[target].key
    clearScheduled()
    abortActive("task changed")
    onUpdate()
    schedule()
  }

  function latestTask() {
    if (!windows.length) return
    if (pinnedKey === null) return
    pinnedKey = null
    clearScheduled()
    abortActive("task changed")
    onUpdate()
    schedule()
  }

  function previousTask() {
    selectTask(-1)
  }

  function nextTask() {
    selectTask(1)
  }

  function retry() {
    const window = shownWindow()
    if (!window) return
    const entry = entryFor(window)
    if (entry.pending) {
      entry.serial += 1
      abortActive("retry")
      entry.pending = false
    }
    entry.attempts = 0
    entry.calls = 0
    entry.limitReached = false
    entry.noModel = false
    entry.failed = false
    entry.truncated = false
    entry.error = ""
    clearScheduled()
    onUpdate()
    schedule(0)
  }

  function regenerate() {
    if (!visible || destroyed) return
    const window = shownWindow()
    if (!window || !window.events.length) return
    const entry = entryFor(window)
    clearScheduled()
    if (active?.key === entry.key) abortActive("regenerate")
    if (hasDigestToolCallMarkup(entry.text)) {
      entry.text = ""
      entry.seen = {}
    }
    entry.rebuild = { text: "", seen: {}, model: "" }
    entry.attempts = 0
    entry.calls = 0
    entry.limitReached = false
    entry.noModel = false
    entry.failed = false
    entry.truncated = false
    entry.error = ""
    entry.cancelled = false
    onUpdate()
    schedule()
  }

  function view() {
    const window = shownWindow()
    const entry = window ? entryFor(window, false) : null
    const index = window ? windows.indexOf(window) : -1
    const latest = latestWindow()
    const coverage = window && entry ? digestCoverage(window.events, (entry.rebuild ?? entry).seen) : null
    const running = Boolean(window && latest && window.key === latest.key && source.running)
    return {
      sessionID: source.sessionID,
      tasks: windows.map((item, position) => ({
        key: item.key,
        promptID: item.promptID,
        goal: item.goal,
        time: item.time,
        eventCount: item.events.length,
        position: position + 1,
      })),
      shownKey: window?.key ?? null,
      index,
      total: windows.length,
      position: window ? index + 1 : 0,
      followingLatest: pinnedKey === null,
      hasPrevious: index > 0,
      hasNext: index >= 0 && index < windows.length - 1,
      running,
      entry: entry
        ? {
            key: entry.key,
            text: hasDigestToolCallMarkup(entry.text) ? "" : entry.text,
            rebuilding: Boolean(entry.rebuild),
            promptText: window.promptText,
            goal: window.goal,
            time: window.time,
            model: entry.model,
            pending: entry.pending,
            failed: entry.failed,
            noModel: entry.noModel,
            error: entry.error,
            attempts: entry.attempts,
            calls: entry.calls,
            updatedAt: entry.updatedAt,
            truncated: entry.truncated,
            cancelled: entry.cancelled,
            limitReached: entry.limitReached,
            resetReason: entry.resetReason,
            pendingEvents: coverage ? coverage.pending : 0,
            totalEvents: coverage ? coverage.total : 0,
          }
        : window
          ? {
              key: window.key,
              text: "",
              promptText: window.promptText,
              goal: window.goal,
              time: window.time,
              model: "",
              pending: false,
              failed: false,
              noModel: false,
              error: "",
              attempts: 0,
              calls: 0,
              updatedAt: 0,
              truncated: false,
              cancelled: false,
              limitReached: false,
              resetReason: "",
              pendingEvents: window.events.length,
              totalEvents: window.events.length,
            }
          : null,
      visible,
    }
  }

  async function refreshNow() {
    clearScheduled()
    return run()
  }

  function entryCount() {
    return digests.size
  }

  function entryForTest(key) {
    return digests.get(key) ?? null
  }

  function activeForTest() {
    return active ? { id: active.id, key: active.key, serial: active.serial } : null
  }

  function destroy() {
    destroyed = true
    visible = false
    clearScheduled()
    abortActive("destroyed")
  }

  return {
    setSource,
    setVisible,
    view,
    previousTask,
    nextTask,
    latestTask,
    retry,
    regenerate,
    refreshNow,
    destroy,
    entryCount,
    entryForTest,
    activeForTest,
    options,
  }
}

export { hashText }
