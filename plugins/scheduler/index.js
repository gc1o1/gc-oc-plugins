// scheduler/index.js — server half of the scheduler plugin: a background
// firing loop plus the "sched" RPC the TUI half manages entries through, and
// the model-facing `scheduler` tool so chat requests ("remind me in 1 hour")
// schedule through the very same store. Ported from the companion TUI's
// scheduler (its rule engine + the dispatch/reconcile glue) so scheduled
// prompts work in the VANILLA TUI: the timer runs in the background service,
// so schedules fire even when no TUI is open, and one dispatcher owns the store
// (ctx.storage, durable across restarts).
//
// Dispatch admission is id-first like the companion TUI: the occurrence's messageID is
// allocated BEFORE the network call and posted as
// ctx.session.prompt({id, text, delivery:"steer"}); prompt admission is
// idempotent by id.  Outcome mapping is a deliberate simplification of
// the companion TUI's decideAdmissionOutcome evidence table (its
// admission module): accepted -> fired (uncorrelated receipts are recorded as
// evidence but still fired), 4xx -> failed (provably never admitted; a
// recurring rule's next occurrence is its own retry), anything else ->
// unresolved "unknown" (never "fired" — the id is preserved so recovery
// cannot duplicate).  Reconciliation probes ctx.session.context: the id
// visible -> settled fired; a complete scan without it -> "missing"
// (auto-resend stays unsafe until server duplicate-id semantics are pinned);
// unreadable -> unchanged.  A provably-gone session (definite 404 / not-found;
// external cleanup deletes sessions out of band) resolves to "session-gone"
// and drops that session's schedules from the store.

import { appendFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  SCHEDULE_VERSION,
  SchedRpc,
  applyStartupMissPolicy,
  buildWhenPrompt,
  clearScheduleEntryAlert,
  collectDueSchedules,
  compareScheduleEntries,
  createScheduleEntry,
  describeScheduleRule,
  dispatchScheduleEntry,
  isSessionGoneError,
  nextOccurrence,
  normalizeScheduleStore,
  parseInterpretedWhen,
  parseToolWhen,
  pickWhenModel,
  purgeSpentScheduleEntries,
  readOptionsFile,
  reconcileScheduleEntry,
  scheduleEntryAlert,
  scheduleEntryState,
  scheduleRowTitle,
} from "./shared.js"
import { createSchedulerTool } from "./tools.js"

// The server runtime resolves no @opencode/plugin* import (same as
// msg-summary/index.js, timeline/index.js) — a local passthrough stands in
// for Plugin.define.
const Plugin = { define: (def) => def }

// Breadcrumb trail (pinned-sessions idiom).
const LOG = join(tmpdir(), "opencode", "scheduler.log")
function dbg(stage, detail) {
  try {
    mkdirSync(dirname(LOG), { recursive: true })
    appendFileSync(LOG, `${new Date().toISOString()} ${stage}${detail ? " " + JSON.stringify(detail) : ""}\n`)
  } catch {}
}

const DEFAULT_TICK_MS = 15_000

function withTimeout(promise, ms, what) {
  let handle
  const timeout = new Promise((_, reject) => {
    handle = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(handle))
}

export default Plugin.define({
  id: "scheduler",
  async setup(ctx) {
    dbg("server.setup")
    const opts = { ...readOptionsFile(), ...(ctx.options ?? {}) }

    // Thin adapter so the shared dispatch/reconcile state machine stays pure
    // and unit-testable (the companion TUI passed its HTTP client here).
    const api = {
      prompt: (input) => ctx.session.prompt(input),
      context: (input) => ctx.session.context(input),
    }

    let store = { version: SCHEDULE_VERSION, sessions: {} }
    let changed = null
    const firing = new Set()
    let ticking = false

    // Handlers may be called before the first load finishes.
    let readyResolve
    const ready = new Promise((resolve) => { readyResolve = resolve })

    function countEntries() {
      return Object.values(store.sessions).reduce((total, list) => total + list.length, 0)
    }

    async function loadStore() {
      let raw = null
      try {
        raw = await ctx.storage?.get?.("store")
      } catch (e) {
        dbg("storage.get.err", { error: String(e?.message ?? e) })
      }
      raw = raw?.data ?? raw
      const now = Date.now()
      // normalizeScheduleStore is lossless: unknown occurrence states come
      // back quarantined as "unknown" and are never auto re-armed.
      store = normalizeScheduleStore(raw, raw?.queued, now)
      let missed = 0
      for (const list of Object.values(store.sessions)) {
        for (const entry of list) {
          const before = entry.lastOutcome
          applyStartupMissPolicy(entry, now)
          if (entry.lastOutcome === "missed" && before !== "missed") missed += 1
        }
      }
      dbg("store.loaded", { sessions: Object.keys(store.sessions).length, entries: countEntries(), missed })
    }

    // Persist and SURFACE a failure: a schedule mutation must not report
    // success unless it is durable (the model tells the user it scheduled).
    async function saveStore() {
      try {
        await ctx.storage?.set?.("store", store)
      } catch (e) {
        dbg("storage.set.err", { error: String(e?.message ?? e) })
        throw e
      }
    }

    // Best-effort save for dispatch / reconcile / load-time normalization: the
    // work already happened (or is a load-time fix-up), so a storage failure is
    // logged rather than crashing the firing loop.
    async function saveQuietly() {
      try {
        await saveStore()
      } catch {}
    }

    function emit(reason, extra = {}) {
      try {
        changed?.emit("changed", { reason, at: Date.now(), ...extra })
      } catch {}
    }

    function findEntry(id) {
      for (const [sessionID, list] of Object.entries(store.sessions)) {
        const entry = list.find((item) => item.id === id)
        if (entry) return { sessionID, entry, list }
      }
      return null
    }

    // Find an entry, optionally restricted to one session. A scoped miss is
    // indistinguishable from "not found" so an id from another session can
    // never be probed or managed through the model tool.
    function findOwned(id, scope) {
      const found = findEntry(String(id ?? ""))
      if (!found) return null
      if (scope != null && found.sessionID !== scope) return null
      return found
    }

    function entryRow(sessionID, entry, now = Date.now()) {
      return {
        ...entry,
        sessionID,
        state: scheduleEntryState(entry, now),
        title: scheduleRowTitle(entry, now),
        description: describeScheduleRule(entry.rule),
      }
    }

    // External cleanup (sh/cleanup_opencode_sessions.sh) deletes sessions out
    // of band: schedules keyed by a provably-gone session can never fire
    // usefully, so the whole session key is dropped from the store.  Transient
    // or unrecognised probe errors never drop anything (fail-safe).
    function dropSessionSchedules(sessionID, why) {
      const list = store.sessions[sessionID]
      if (!list) return
      const count = list.length
      delete store.sessions[sessionID]
      emit("session-drop", { sessionID, count, why })
      dbg("session.drop", { sessionID, count, why })
      void saveQuietly()
    }

    // Hourly liveness prune of the store's session keys: probe ctx.session.get
    // per key; only a definite "gone" verdict drops.
    let lastPruneAt = 0
    async function pruneGoneSessions(now = Date.now()) {
      if (now - lastPruneAt < 60 * 60 * 1000) return
      lastPruneAt = now
      for (const sessionID of Object.keys(store.sessions)) {
        try {
          await ctx.session?.get?.({ sessionID })
        } catch (e) {
          if (isSessionGoneError(e)) dropSessionSchedules(sessionID, "prune")
        }
      }
    }

    async function dispatchOne(sessionID, entry, source) {
      if (firing.has(entry.id)) return { outcome: "busy" }
      firing.add(entry.id)
      try {
        const result = await dispatchScheduleEntry(entry, sessionID, api, {
          now: Date.now(),
          source,
          onNote: (note) => dbg("dispatch.note", { id: entry.id, note }),
        })
        if (result.outcome === "session-gone") dropSessionSchedules(sessionID, "dispatch")
        await saveQuietly()
        emit("dispatch", { id: entry.id, sessionID, outcome: result.outcome, source })
        dbg("dispatch", { id: entry.id, sessionID, outcome: result.outcome, source })
        return result
      } finally {
        firing.delete(entry.id)
      }
    }

    async function runDue() {
      for (const { sessionID, entry } of collectDueSchedules(store, Date.now())) {
        await dispatchOne(sessionID, entry, "timer")
      }
    }

    async function reconcileAll() {
      for (const [sessionID, list] of Object.entries(store.sessions)) {
        for (const entry of list) {
          const state = entry.pending?.state
          if (state !== "unknown" && state !== "missing") continue
          if (firing.has(entry.id)) continue
          const result = await reconcileScheduleEntry(entry, sessionID, api, { now: Date.now() })
          if (result.state === "session-gone") {
            dropSessionSchedules(sessionID, "reconcile")
            break
          }
          if (result.state === "settled" || result.state === "missing") {
            await saveQuietly()
            emit("reconcile", { id: entry.id, sessionID, outcome: result.state })
            dbg("reconcile", { id: entry.id, sessionID, outcome: result.state })
          }
        }
      }
    }

    async function tickOnce() {
      if (ticking) return
      ticking = true
      try {
        await pruneGoneSessions()
        await reconcileAll()
        await runDue()
      } catch (e) {
        dbg("tick.err", { error: String(e?.message ?? e) })
      } finally {
        ticking = false
      }
    }

    // Resolve the invoking session's ROOT (walk parentID) so a reminder created
    // from a subagent / child session lands in the top-level conversation, the
    // same way /schedadd targets a session.
    async function resolveRootSession(sessionID) {
      let sid = String(sessionID || "")
      const seen = new Set()
      while (sid && !seen.has(sid)) {
        seen.add(sid)
        let info
        try {
          info = await ctx.session?.get?.({ sessionID: sid })
        } catch {
          break
        }
        info = info?.data ?? info
        const parent = info?.parentID
        if (!parent || parent === sid) break
        sid = String(parent)
      }
      return sid
    }

    // ---- shared schedule operations ----------------------------------------
    // One implementation backs BOTH the `sched` RPC (TUI) and the `scheduler`
    // tool (model), so chat- and UI-created schedules are a single set.
    // `fail(kind, message)` throws the surface-appropriate error (the RPC error
    // factory vs. a plain tool Error); validation kinds match across surfaces.
    // `scope` (update/toggle/remove/fire) optionally restricts the lookup to one
    // session — the tool passes the conversation root, the TUI passes nothing.
    const ops = {
      async list(sessionID) {
        await ready
        const now = Date.now()
        const entries = []
        for (const [sid, list] of Object.entries(store.sessions)) {
          if (sessionID && sid !== sessionID) continue
          for (const entry of list) entries.push(entryRow(sid, entry, now))
        }
        entries.sort(compareScheduleEntries)
        return { entries }
      },

      async add({ sessionID, prompt, when, enabled }, fail) {
        await ready
        const sid = typeof sessionID === "string" ? sessionID : ""
        const text = String(prompt ?? "").trim()
        const whenText = String(when ?? "").trim()
        if (!sid) return fail("no_session", "no sessionID given")
        if (!text) return fail("bad_prompt", "the prompt text is empty")
        const parsed = parseToolWhen(whenText)
        if (!parsed) return fail("bad_when", `not a When expression: ${whenText}`)
        const entry = createScheduleEntry({ prompt: text, rule: parsed.rule, nextRunAt: parsed.nextRunAt })
        if (enabled === false) entry.enabled = false
        const list = store.sessions[sid] ?? []
        store.sessions[sid] = list
        list.push(entry)
        try {
          await saveStore()
        } catch (e) {
          // Roll back the in-memory push so a failed save never leaves an
          // unpersisted schedule that could still fire.
          const at = list.indexOf(entry)
          if (at >= 0) list.splice(at, 1)
          if (!list.length) delete store.sessions[sid]
          return fail("save_failed", `could not persist the schedule: ${String(e?.message ?? e)}`)
        }
        emit("add", { id: entry.id, sessionID: sid })
        dbg("add", { id: entry.id, sessionID: sid, when: whenText })
        void tickOnce() // ASAP entries should fire without waiting a tick
        return { entry: entryRow(sid, entry) }
      },

      async update({ id, prompt, when, scope }, fail) {
        await ready
        const found = findOwned(id, scope)
        if (!found) return fail("no_entry", `no schedule with id ${id}`)
        const { sessionID, entry } = found
        const now = Date.now()
        if (prompt != null) {
          const text = String(prompt).trim()
          if (!text) return fail("bad_prompt", "the prompt text is empty")
          entry.prompt = text
        }
        if (when != null) {
          const parsed = parseToolWhen(String(when).trim())
          if (!parsed) return fail("bad_when", `not a When expression: ${when}`)
          entry.rule = parsed.rule
          entry.nextRunAt = parsed.nextRunAt
          // A FRESH occurrence is re-derived from the new rule; attempted
          // work keeps its identity and evidence (the companion TUI's R07 rule) — an unresolved
          // pending occurrence survives edits untouched.
          const pending = entry.pending
          if (pending && pending.state === "pending" && !pending.attempts) entry.pending = null
        }
        entry.updatedAt = now
        try {
          await saveStore()
        } catch (e) {
          return fail("save_failed", `could not persist the change: ${String(e?.message ?? e)}`)
        }
        emit("update", { id: entry.id, sessionID })
        dbg("update", { id: entry.id, sessionID, when: when ?? null })
        void tickOnce()
        return { entry: entryRow(sessionID, entry) }
      },

      async remove({ id, scope }, fail) {
        await ready
        const found = findOwned(id, scope)
        if (!found) return fail("no_entry", `no schedule with id ${id}`)
        const at = found.list.indexOf(found.entry)
        if (at >= 0) found.list.splice(at, 1)
        if (!found.list.length) delete store.sessions[found.sessionID]
        try {
          await saveStore()
        } catch (e) {
          return fail("save_failed", `could not persist the removal: ${String(e?.message ?? e)}`)
        }
        emit("remove", { id: found.entry.id, sessionID: found.sessionID })
        dbg("remove", { id: found.entry.id, sessionID: found.sessionID })
        return { ok: true, id: found.entry.id }
      },

      async toggle({ id, enabled, scope }, fail) {
        await ready
        const found = findOwned(id, scope)
        if (!found) return fail("no_entry", `no schedule with id ${id}`)
        const { sessionID, entry } = found
        const now = Date.now()
        const next = enabled !== false
        entry.enabled = next
        // Re-arm like normalizeScheduleStore does when there is no due time.
        if (next && !entry.pending && entry.nextRunAt == null && entry.rule?.type !== "manual") {
          if (entry.rule.type === "asap") entry.nextRunAt = now
          else if (entry.rule.type === "once") entry.nextRunAt = Number(entry.rule.at) > now ? Number(entry.rule.at) : null
          else entry.nextRunAt = nextOccurrence(entry.rule, now - 1)
          if (entry.nextRunAt == null) entry.enabled = false // nothing left to fire
        }
        entry.updatedAt = now
        try {
          await saveStore()
        } catch (e) {
          return fail("save_failed", `could not persist the change: ${String(e?.message ?? e)}`)
        }
        emit("toggle", { id: entry.id, sessionID, enabled: entry.enabled })
        dbg("toggle", { id: entry.id, sessionID, enabled: entry.enabled })
        void tickOnce()
        return { entry: entryRow(sessionID, entry) }
      },

      async fire({ id, scope }, fail) {
        await ready
        const found = findOwned(id, scope)
        if (!found) return fail("no_entry", `no schedule with id ${id}`)
        if (firing.has(found.entry.id)) return fail("busy", "that entry is already being dispatched")
        // Manual fire semantics (the companion TUI's schedules_fire): a regular recurring
        // rule survives (applyFire re-arms it), a one-shot runs and retires.
        const result = await dispatchOne(found.sessionID, found.entry, "manual")
        return { outcome: result.outcome, entry: entryRow(found.sessionID, found.entry) }
      },

      // Clear "needs attention" alerts — the picker's `c` (one row) / `C`
      // (every alerting row).  With `id`, one entry; without, every alerting
      // entry (optionally scoped to one session).  A stuck unresolved
      // occurrence is dropped and the rule re-armed (clearScheduleEntryAlert);
      // the TUI confirms that before calling.
      async clear({ id, scope } = {}, fail) {
        await ready
        const now = Date.now()
        const targets = []
        if (id != null) {
          const found = findOwned(id, scope)
          if (!found) return fail("no_entry", `no schedule with id ${id}`)
          if (firing.has(found.entry.id) || found.entry.pending?.state === "dispatching")
            return fail("busy", "that entry is already being dispatched")
          targets.push(found)
        } else {
          for (const [sessionID, list] of Object.entries(store.sessions)) {
            if (scope != null && sessionID !== scope) continue
            for (const entry of list) {
              if (!scheduleEntryAlert(entry, now)) continue
              if (firing.has(entry.id) || entry.pending?.state === "dispatching") continue
              targets.push({ sessionID, entry })
            }
          }
        }
        let cleared = 0
        let row = null
        for (const { sessionID, entry } of targets) {
          if (!clearScheduleEntryAlert(entry, now).cleared) continue
          cleared += 1
          row = entryRow(sessionID, entry, now)
        }
        if (!cleared) return { cleared: 0 }
        try {
          await saveStore()
        } catch (e) {
          return fail("save_failed", `could not persist the clear: ${String(e?.message ?? e)}`)
        }
        emit("clear", { cleared })
        dbg("clear", { cleared })
        return row ? { cleared, entry: row } : { cleared }
      },

      // Purge spent entries — the picker's "x" button.  Every entry that is
      // done and will never fire again (isSpentScheduleEntry) is deleted,
      // across sessions or within one `scope`; live rows are untouched.
      async purge({ scope } = {}, fail) {
        await ready
        const removed = purgeSpentScheduleEntries(store, scope)
        if (!removed) return { removed: 0 }
        try {
          await saveStore()
        } catch (e) {
          return fail("save_failed", `could not persist the purge: ${String(e?.message ?? e)}`)
        }
        emit("purge", { removed })
        dbg("purge", { removed })
        return { removed }
      },
    }

    // `sched` RPC — the TUI's view over the shared ops (no scope: the picker
    // manages every session's schedules).
    const registration = await ctx.rpc.register(SchedRpc, {
      list: (input) => ops.list(input?.sessionID),

      add: (input, { error }) =>
        ops.add(input, (kind, message) => { throw error(kind, message, {}) }),

      update: (input, { error }) =>
        ops.update(input, (kind, message) => { throw error(kind, message, {}) }),

      remove: (input, { error }) =>
        ops.remove(input, (kind, message) => { throw error(kind, message, {}) }),

      purge: (input, { error }) =>
        ops.purge(input ?? {}, (kind, message) => { throw error(kind, message, {}) }),

      toggle: (input, { error }) =>
        ops.toggle(input, (kind, message) => { throw error(kind, message, {}) }),

      fire: (input, { error }) =>
        ops.fire(input, (kind, message) => { throw error(kind, message, {}) }),

      clear: (input, { error }) =>
        ops.clear(input ?? {}, (kind, message) => { throw error(kind, message, {}) }),

      interpret: async (input, { error }) => {
        await ready
        const text = String(input.text ?? "").trim()
        if (!text) throw error("bad_when", "no description given", {})
        // Read the options per call so a TUI write to plugin-options/
        // scheduler.json is picked up by the NEXT interpretation, without a
        // reload.  tick_ms stays cached for the firing loop.
        const model = pickWhenModel({ ...readOptionsFile(), ...(ctx.options ?? {}) })
        if (!model) throw error("no_model", "no model in plugin config (model or models)", {})
        let result
        try {
          result = await withTimeout(ctx.generate.text({ model, prompt: buildWhenPrompt(text) }), 60_000, "interpret")
        } catch (e) {
          dbg("interpret.err", { error: String(e?.message ?? e) })
          throw error("model_failed", String(e?.message ?? e), {})
        }
        const parsed = parseInterpretedWhen(result?.text ?? result)
        if (!parsed) throw error("bad_when", "the model output is not a valid When expression", {})
        dbg("interpret", { text, when: parsed.when })
        return { when: parsed.when, description: describeScheduleRule(parsed.rule), nextRunAt: parsed.nextRunAt ?? null }
      },
    })
    // Breadcrumb after register: if this line is ever missing below a
    // "server.setup", ctx.rpc.register threw and no RPC got registered.
    changed = registration?.events ?? null
    dbg("rpc.register.ok")

    // Model-facing `scheduler` tool — how the agent schedules from chat.
    const toolRegistration = await ctx.tool.transform((editor) => {
      editor.add(createSchedulerTool({ ops, resolveRootSession }))
    })
    dbg("tool.register.ok")

    const tickMs = Number(opts.tick_ms) > 4_000 ? Number(opts.tick_ms) : DEFAULT_TICK_MS
    const timer = setInterval(() => void tickOnce(), tickMs)
    timer.unref?.()

    void (async () => {
      await loadStore()
      await saveQuietly() // persist the startup-miss policy results
      readyResolve()
      void tickOnce()
    })()

    return () => {
      clearInterval(timer)
      Promise.resolve(registration)
        .then((reg) => reg?.unregister?.())
        .catch(() => {})
      Promise.resolve(toolRegistration)
        .then((reg) => reg?.dispose?.())
        .catch(() => {})
    }
  },
})
