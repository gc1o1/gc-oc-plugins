import { eligible, settings } from "./shared.js"

export function sameSnapshot(a, b) {
  return !!a && !!b && a.editor === b.editor && a.scope === b.scope && a.text === b.text && a.cursor === b.cursor && a.atEnd === b.atEnd
}

// No terminal or model dependencies: deterministic tests exercise the same
// race/acceptance logic that the real TUI uses. Completions are requested on
// demand only (trigger key, default Alt+C); one request returns several candidate suffixes and
// accept(index) inserts exactly one of them.
export function createCompleter({ snapshot, request, publish = () => {}, options = {}, now = Date.now }) {
  const opts = settings(options)
  let stopped = false, current = null, active = null
  let candidate = null
  let state = { status: "idle" }, reason = null
  const set = (next) => { state = next; publish(next) }
  const usable = (s) => !!s && s.atEnd && eligible(s.text, opts)
  const invalidate = () => {
    active?.controller.abort()
    candidate = null
    if (state.status !== "idle") set({ status: "idle" })
  }
  const start = (s) => {
    // Cancelled or expired requests are released: a transport that ignores
    // aborts must never wedge the completer forever.
    const running = !!active && !active.controller.signal.aborted && now() - active.started < opts.timeoutMs
    if (running) { reason = "busy"; return false }
    const job = { snapshot: s, controller: new AbortController(), started: now() }
    active = job
    reason = null
    set({ status: "loading" })
    Promise.resolve().then(() => request(s, job.controller.signal)).then((result) => {
      if (stopped || active !== job || job.controller.signal.aborted || !sameSnapshot(s, snapshot())) return
      const suffixes = Array.isArray(result?.suffixes)
        ? result.suffixes.filter((suffix) => typeof suffix === "string" && suffix)
        : []
      if (!suffixes.length) {
        // A request must never fail silently.
        set({ status: "error", error: "No suggestion for this draft" })
        return
      }
      candidate = { suffixes, snapshot: s }
      set({ status: "ready", suffixes, ms: result?.ms ?? 0 })
    }).catch((error) => {
      if (stopped || job.controller.signal.aborted || !sameSnapshot(s, snapshot())) return
      set({ status: "error", error: String(error?.message ?? error).slice(0, 160) })
    }).finally(() => { if (active === job) active = null })
    return true
  }
  return {
    poll() {
      if (stopped) return
      const next = snapshot()
      if (!sameSnapshot(next, current)) { invalidate(); current = next }
      if (active && !active.controller.signal.aborted && now() - active.started >= opts.timeoutMs) {
        active.controller.abort()
        if (sameSnapshot(active.snapshot, next)) set({ status: "error", error: "Completion timed out" })
      }
    },
    trigger() {
      if (stopped) { reason = "stopped"; return false }
      const s = snapshot()
      if (!s) { reason = "no-prompt"; return false }
      if (!s.atEnd) { reason = "caret"; return false }
      if (!eligible(s.text, opts)) { reason = "draft"; return false }
      invalidate()
      current = s
      return start(s)
    },
    accept(index = 0) {
      const s = snapshot(), ready = candidate
      const suffix = ready?.suffixes?.[index]
      if (!ready || !suffix || !usable(s) || !sameSnapshot(s, ready.snapshot)) { invalidate(); return false }
      // Never replace existing input or submit. The host supplies undo/history.
      try { s.editor.insertText(suffix) } catch { invalidate(); return false }
      invalidate()
      current = snapshot()
      return true
    },
    dismiss() {
      const visible = state.status === "ready" || state.status === "loading" || state.status === "error"
      invalidate()
      return visible
    },
    stop() { stopped = true; invalidate() },
    get state() { return state },
    get lastReason() { return reason },
  }
}
