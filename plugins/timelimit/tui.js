// tui.js — /timelimit for the native TUI: ONE per-session task time limit —
// "from my prompt until the agent is done and all its owned work is idle" — ported
// (radically simplified) from the companion TUI's /timelimit
// (the companion TUI's UI module).
//
//   /timelimit <n>[h|m|s] | off   arm/cancel the task limit.  A task still
//                                 running at its deadline gets a wrap-up
//                                 note parked into it (session.prompt with
//                                 delivery:"steer" — read at the agent's
//                                 next step boundary; the turn is never
//                                 aborted) plus a ¼-budget "about N minutes
//                                 left" warning.
//   /timelimit                      the preset picker (also reached by
//                                 clicking the status-bar counter)
//
// There is deliberately no per-action budget any more (it interrupt-raced
// the agent and its notes repeated): one clock, one limit.  Timers are
// process-lifetime; the armed limits persist in context.storage and re-arm
// at the next task start.  Identical notes are deduped across TUI instances
// (every open TUI enforces the shared stored limit).

import { appendFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Plugin } from "@opencode/plugin/tui"
import { jsx } from "@opentui/solid/jsx-runtime"
import { createSignal } from "solid-js"
import {
  TIMELIMIT_PRESETS_MIN,
  fmtTimeLimit,
  isTaskActive,
  liftedNoteText,
  parseTimeLimitArg,
  parseTimelimitCommand,
  readOptionsFile,
  taskTimeStatusText,
  usageText,
  warningNoteText,
  workingOf,
  wrapUpNoteText,
} from "./shared.js"

// Breadcrumb trail (pinned-sessions idiom) — one TUI reload shows which
// stages ran and where they failed.
const LOG = join(tmpdir(), "opencode", "timelimit.log")
function dbg(stage, detail) {
  try {
    mkdirSync(dirname(LOG), { recursive: true })
    appendFileSync(LOG, `${new Date().toISOString()} ${stage}${detail ? " " + JSON.stringify(detail) : ""}\n`)
  } catch {}
}
dbg("module")

function h(type, props, ...children) {
  const p = {}
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      // "ref" must stay a plain prop: the runtime calls it with the new
      // renderable (getter-wrapping would invoke it with no args).
      if (typeof value === "function" && !key.startsWith("on") && key !== "children" && key !== "ref") {
        Object.defineProperty(p, key, { get: value, enumerable: true, configurable: true })
      } else {
        p[key] = value
      }
    }
  }
  if (children.length >= 1) p.children = children.length === 1 ? children[0] : children
  return jsx(type, p)
}

function safe(fn) {
  try {
    return fn()
  } catch {
    return undefined
  }
}

const PROBE_SYNC_TIMEOUT_MS = 2000

// Bound a probe sync so a hung server cannot wedge the scanner.  Clears the
// timer when the promise settles first; non-promise values pass straight
// through.
async function raceTimeout(value, ms, marker) {
  if (!value || typeof value.then !== "function") return value
  let timer = null
  try {
    return await Promise.race([
      value,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(marker), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// Message → plain text for the cross-instance dupe check.  User notes carry
// text parts; synthetic notes carry a bare text field (Session.Message.Synthetic).
function noteTextOf(m) {
  if (typeof m?.info?.text === "string") return m.info.text
  if (typeof m?.text === "string") return m.text
  const parts = m?.parts ?? m?.info?.parts ?? []
  return parts
    .filter((p) => p?.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n")
}

// Our own notes re-identify by their text prefix (the companion TUI's
// TIMEKEEPER_NOTE_PREFIX idiom) — a wake caused by one is not a new task.
const TIMEKEEPER_NOTE_PREFIX = /^timekeeper(?: \([^()]*\))?: /

function isTimekeeperNoteText(text) {
  return typeof text === "string" && TIMEKEEPER_NOTE_PREFIX.test(text)
}

export default Plugin.define({
  id: "timelimit",
  async setup(context) {
    dbg("setup.enter")
    const opts = { ...readOptionsFile(), ...(context.options ?? {}) }
    const wrapUpMessage = typeof opts.message === "string" && opts.message.trim() ? opts.message : undefined

    // ── state ────────────────────────────────────────────────────────────
    const [settings, updateSettings] = context.storage.store("timelimit", { initial: { sessions: {}, notes: {} } })
    // Plain mirrors of the persisted state (sessionID → minutes; sessionID →
    // {text, at} of the last parked note): reads stay cheap and the store's
    // signal-ish read shape stays an implementation detail.  Timers below
    // are process-lifetime.
    const budgets = new Map()
    const lastNote = new Map()
    let showMessages = true // picker toggle — show timekeeper notes in the transcript
    const timers = new Map() // sessionID → {minutes, dueAt, startAt, handle, quarter, quarterFired, fired}
    const taskStartAt = new Map() // sessionID → ms (elapsed clock + retro-billing base)
    const userPromptAt = new Map() // sessionID → ms of the last REAL user prompt
    const statusSeen = new Map() // sessionID → last observed active boolean

    function loadBudgets() {
      try {
        const src = typeof settings === "function" ? settings() : settings
        budgets.clear()
        for (const [id, entry] of Object.entries(src?.sessions ?? {})) {
          // Accept the old {taskMinutes, actionMinutes} shape and silently
          // drop its action half (per-action limits are gone).
          const minutes = Number(typeof entry === "number" ? entry : entry?.taskMinutes) || 0
          if (minutes > 0) budgets.set(id, minutes)
        }
        lastNote.clear()
        for (const [id, entry] of Object.entries(src?.notes ?? {})) {
          if (entry && typeof entry.text === "string") {
            lastNote.set(id, { text: entry.text, at: Number(entry.at) || 0 })
          }
        }
        showMessages = src?.show !== false
        dbg("budgets.loaded", { sessions: [...budgets.keys()] })
      } catch (e) {
        dbg("budgets.err", { error: String(e?.message ?? e) })
      }
    }
    loadBudgets()

    // Re-read the shared store when it changes: another instance may re-arm
    // the limit or flip the visibility toggle after this process started
    // (the "timekeeper (15m)…" firing under a 5m limit report).
    let storeFingerprint = ""
    function syncFromStore() {
      const src = typeof settings === "function" ? settings() : settings
      let fp = ""
      try {
        fp = JSON.stringify(src)
      } catch {}
      if (fp === storeFingerprint) return
      storeFingerprint = fp
      loadBudgets()
    }

    function setBudget(id, minutes) {
      if (minutes > 0) budgets.set(id, minutes)
      else budgets.delete(id)
      const next = Object.fromEntries(budgets)
      void updateSettings((draft) => {
        draft.sessions = next
      }).catch((e) => dbg("budgets.save.err", { error: String(e?.message ?? e) }))
    }

    function persistNote(id, record) {
      const next = Object.fromEntries(lastNote)
      void updateSettings((draft) => {
        draft.notes = next
      }).catch((e) => dbg("notes.save.err", { error: String(e?.message ?? e) }))
    }

    function setShowMessages(v) {
      showMessages = v !== false
      dbg("showMessages", { value: showMessages })
      void updateSettings((draft) => {
        draft.show = showMessages
      }).catch((e) => dbg("settings.save.err", { error: String(e?.message ?? e) }))
    }

    // ── stale-budget sweep ───────────────────────────────────────────────
    // Budgets live in shared storage and outlive their usefulness (test
    // sessions, abandoned work).  Drop budgets for sessions the server no
    // longer knows (404) or that have been idle for over a day.  Transient
    // errors drop nothing.
    const SWEEP_IDLE_MS = 24 * 60 * 60 * 1000

    function dropBudget(id, why) {
      budgets.delete(id)
      lastNote.delete(id)
      taskStartAt.delete(id)
      userPromptAt.delete(id)
      statusSeen.delete(id)
      const record = timers.get(id)
      if (record) {
        clearTimeout(record.handle)
        clearTimeout(record.quarter)
        timers.delete(id)
      }
      return { id, why }
    }

    async function sweepBudgets() {
      const dropped = []
      // Union of budgets AND notes: a stale note whose budget map is empty
      // still deserves its liveness probe (dropBudget clears both maps).
      for (const id of new Set([...budgets.keys(), ...lastNote.keys()])) {
        let info = null
        try {
          const res = await context.client.session.get({ sessionID: id })
          info = res?.data?.id !== undefined ? res.data : res
        } catch (e) {
          const msg = String((e?.status ?? "") + " " + (e?.message ?? e))
          if (/404|not.?found/i.test(msg)) dropped.push(dropBudget(id, "missing"))
          else dbg("sweep.err", { id, error: String(e?.message ?? e) })
          continue
        }
        const updated = Number(info?.time?.updated ?? info?.time?.created ?? 0)
        if (updated && Date.now() - updated > SWEEP_IDLE_MS) {
          dropped.push(dropBudget(id, "idle"))
        }
      }
      if (dropped.length) {
        void updateSettings((draft) => {
          draft.sessions = Object.fromEntries(budgets)
          draft.notes = Object.fromEntries(lastNote)
        }).catch((e) => dbg("budgets.save.err", { error: String(e?.message ?? e) }))
      }
      dbg("budgets.sweep", { dropped, left: budgets.size })
    }

    // ── session helpers ───────────────────────────────────────────────────
    function currentSessionID() {
      const route = safe(() => context.ui.router.current())
      return route?.type === "session" ? route.sessionID ?? route.params?.sessionID ?? null : null
    }

    // One id for everything (label, apply, scan, notes).  The slot props can
    // name a different session than the router in multi-session TUIs (the
    // frozen "0s" label bug), so the router — the same source the apply/scan
    // paths use — wins, and props candidates (plain non-empty strings only)
    // are fallbacks for when the router has no session.
    function sessionIDFor(props) {
      const candidates = []
      const push = (v) => {
        if (typeof v === "string" && v && !candidates.includes(v)) candidates.push(v)
      }
      push(currentSessionID())
      push(props?.sessionID)
      push(props?.slotProps?.sessionID)
      push(props?.slotProps?.session_id)
      return candidates[0] ?? null
    }

    // One breadcrumb on first render: the props shape settles which id source
    // diverged if the label and the budgets ever disagree again.
    let slotPropsDumped = false
    function dumpSlotProps(props) {
      if (slotPropsDumped) return
      slotPropsDumped = true
      dbg("slot.props", {
        router: currentSessionID(),
        propsType: typeof props,
        keys: props ? Object.keys(props) : [],
        sessionID: typeof props?.sessionID === "string" ? props.sessionID : typeof props?.sessionID,
        slotPropsSessionID:
          typeof props?.slotProps?.sessionID === "string" ? props.slotProps.sessionID : typeof props?.slotProps?.sessionID,
        chosen: sessionIDFor(props),
      })
    }

    // Owned activity for a session: its background jobs plus its family
    // sessions' statuses (self filtered out).
    function ownedActivityOf(id) {
      const family = safe(() => context.data.session.family(id)) ?? []
      const children = (Array.isArray(family) ? family : [])
        .filter((child) => child && child !== id)
        .map((child) => safe(() => context.data.session.status(child)))
      return { jobs: safe(() => context.data.job.list(id)), children }
    }

    function isActive(id) {
      const working = workingOf(safe(() => context.data.session.status(id)))
      if (working) return true
      return isTaskActive({ working, ...ownedActivityOf(id) })
    }

    // Fresh task-activity probe (the companion TUI's /session/status check):
    // sync the cached session from the server, then read the status the TUI
    // renders.  Only when the session's own execution is idle do we also
    // refresh its running jobs and inspect family sessions — that is how
    // the clock survives an idle gap while owned shell/subagent work runs.
    // Breadcrumbs log the raw shapes until they stabilize: working-detection
    // was silently returning false forever (the frozen "0s" hunt), and safe()
    // swallows the shape mismatch invisibly.
    let probeDbgCount = 0
    let probeLastShape = ""
    async function probeActive(id) {
      if (probeDbgCount < 5) dbg("probe.begin", { id })
      let syncRet = null
      try {
        // Cap each sync so a hung server cannot wedge the scanner, then read
        // the cache anyway.
        syncRet = await raceTimeout(context.data.session.sync(id), PROBE_SYNC_TIMEOUT_MS, "(sync-timeout)")
      } catch (e) {
        dbg("probe.sync.err", { id, error: String(e?.message ?? e) })
      }
      const st = safe(() => context.data.session.status(id))
      const working = workingOf(st)
      let jobs
      let childStatuses = []
      let jobSyncRet = null
      if (!working) {
        // V2 may report the session's own execution idle while owned jobs
        // (shell/subagent/codemode) still run.  Refresh those only on this
        // idle path: a session obviously working needs no extra round trip.
        // Failures/timeouts fall back to the cached list rather than throw.
        try {
          jobSyncRet = await raceTimeout(context.data.job.sync(id), PROBE_SYNC_TIMEOUT_MS, "(job-sync-timeout)")
        } catch (e) {
          dbg("probe.job-sync.err", { id, error: String(e?.message ?? e) })
        }
        const owned = ownedActivityOf(id)
        jobs = owned.jobs
        childStatuses = owned.children
      }
      // Re-read own status after the awaited job sync: an idle→working
      // transition during the await must not look inactive and end the task.
      const workingNow = working || workingOf(safe(() => context.data.session.status(id)))
      const active = isTaskActive({ working: workingNow, jobs, children: childStatuses })
      let shape = `${typeof st}/then=${typeof st?.then}:active=${active}`
      try {
        shape += ":" + JSON.stringify(st)
      } catch {}
      if (probeDbgCount < 5 || shape !== probeLastShape) {
        probeDbgCount += 1
        probeLastShape = shape
        let syncShape = typeof syncRet
        try {
          syncShape += ":" + JSON.stringify(syncRet)?.slice(0, 200)
        } catch {}
        let jobSyncShape = typeof jobSyncRet
        try {
          jobSyncShape += ":" + JSON.stringify(jobSyncRet)?.slice(0, 200)
        } catch {}
        dbg("probe", {
          id,
          st: shape,
          sync: syncShape,
          jobs: Array.isArray(jobs) ? jobs.length : jobs ? Object.keys(jobs).length : 0,
          children: childStatuses.length,
          jobSync: jobSyncShape,
        })
      }
      return active
    }

    function toast(message, variant = "error", duration = 3500) {
      safe(() => context.ui.toast.show({ title: "timelimit", message, variant, duration }))
    }

    function notify(title, message) {
      try {
        void context.attention.notify?.({ title, message, notification: { when: "blurred" } })
      } catch {}
    }

    /** Park a timekeeper note into a session.  delivery:"steer" is the inbox
     *  semantic that matches the companion TUI's noReply note: a still-running task
     *  reads it at its next step boundary and no turn is started of its own
     *  (we only park while the task is observed active).  "shown"
     *  delivery parks a user message (visible in the transcript); "hidden"
     *  parks a synthetic message — same inbox semantics, no user row.  The
     *  dedupe checks the SESSION's actual recent messages, not just local
     *  memory: every open TUI enforces the shared stored limit and each
     *  instance remembers only its own notes (the repeated "about 4 minutes
     *  left" report). */
    async function parkNote(id, text) {
      const nowMs = Date.now()
      // Only notes from the CURRENT task count as duplicates: two tasks 66s
      // apart park the identical "about 5 minutes left" text, and the plain
      // 90s window swallowed the second task's warning (caught live by a user
      // test).  taskStarted is 0 when the task start was never observed
      // (mid-task attach) — then the plain window applies.
      const taskStarted = taskStartAt.get(id) ?? 0
      const last = lastNote.get(id)
      const dupeLocal = Boolean(
        last && last.text === text && nowMs - last.at < 90_000 && last.at >= taskStarted,
      )
      let dupeSession = false
      if (!dupeLocal) {
        try {
          const res = await context.client.session.context({ sessionID: id })
          const list = res?.data ?? res ?? []
          // 5s slack: another instance stamps its taskStartAt a tick after
          // ours, and its note must still count as this task's.
          dupeSession = [...list]
            .reverse()
            .slice(0, 8)
            .some((m) => {
              const created = Number(m?.info?.time?.created ?? m?.time?.created ?? 0)
              return nowMs - created < 90_000 && created >= taskStarted - 5000 && noteTextOf(m) === text
            })
        } catch (e) {
          dbg("park.list.err", { id, error: String(e?.message ?? e) })
        }
      }
      if (dupeLocal || dupeSession) {
        dbg("park.dupe", { id, text, dupeLocal, dupeSession })
        return
      }
      lastNote.set(id, { text, at: nowMs })
      persistNote(id, lastNote.get(id))
      try {
        // Visibility read from the store value at park time — the toggle is
        // global, not this process's memory (another instance may have hidden
        // notes after this one started).
        const src = typeof settings === "function" ? settings() : settings
        const show = src?.show !== false
        if (show) {
          // resume:false = the companion TUI's noReply: delivered into the running
          // task at its next step boundary, but NEVER starts a task of its
          // own (a note waking an idle session resets the task clock and
          // re-parks the warning — "the timer resets to 0 without a new
          // prompt").
          await context.client.session.prompt({ sessionID: id, text, delivery: "steer", resume: false })
        } else {
          await context.client.session.synthetic({
            sessionID: id,
            text,
            description: "timekeeper",
            delivery: "steer",
            resume: false,
          })
        }
        dbg("park.ok", { id, text, hidden: !show })
      } catch (e) {
        dbg("park.err", { id, error: String(e?.message ?? e) })
        toast(`timekeeper note failed: ${String(e?.message ?? e)}`)
      }
    }

    // ── the task limit ────────────────────────────────────────────────────
    function staleTimerFor(id, record) {
      const t0 = taskStartAt.get(id)
      if (t0 !== undefined && record.startAt !== t0) return true
      return (budgets.get(id) ?? 0) !== record.minutes
    }

    function cancelTimer(id) {
      const timer = timers.get(id)
      if (!timer) return
      if (timer.handle) clearTimeout(timer.handle)
      if (timer.quarter) clearTimeout(timer.quarter)
      timers.delete(id)
    }

    function armTimer(id, minutes, fromTs = Date.now()) {
      cancelTimer(id)
      if (!(minutes > 0)) return
      const startAt = fromTs
      const dueAt = startAt + minutes * 60000
      const record = { minutes, dueAt, startAt, handle: null, quarter: null, quarterFired: false, fired: false }
      record.handle = setTimeout(() => {
        const timer = timers.get(id)
        if (timer) {
          timer.fired = true
          timer.handle = null
        }
        void fireTimeLimit(id, record)
      }, Math.max(0, dueAt - Date.now()))
      // ¼-budget reminder: "about N minutes left" when a quarter of the
      // limit remains (matches the companion TUI).
      const quarterAt = dueAt - (minutes * 60000) / 4
      if (quarterAt > Date.now()) {
        record.quarter = setTimeout(async () => {
          const cur = timers.get(id)
          if (cur !== record || cur.fired || cur.quarterFired) return
          cur.quarterFired = true
          if (!(await probeActive(id))) return
          if (timers.get(id) !== record || record.fired) return
          if (staleTimerFor(id, record)) return
          parkNote(id, warningNoteText(Math.max(0, record.dueAt - Date.now())))
        }, quarterAt - Date.now())
      }
      timers.set(id, record)
    }

    function armForTaskStart(id) {
      const minutes = budgets.get(id) ?? 0
      if (!(minutes > 0) || timers.has(id)) return
      armTimer(id, minutes, taskStartAt.get(id) ?? Date.now())
      // companion-TUI parity: every task start under a preset parks the
      // "about N minutes left" warning — the visible proof the limit is
      // armed for this task.
      void parkNote(id, warningNoteText(minutes * 60000))
    }

    /** The timer fired for a session: park the wrap-up note only when the
     *  task is still active — drop silently when the task already ended.
     *  The turn is never aborted; the label keeps ticking in its overdue
     *  form until the task ends or /timelimit off. */
    async function fireTimeLimit(id, record) {
      const minutes = budgets.get(id) ?? 0
      if (!(minutes > 0)) return
      if (!(await probeActive(id))) return
      if (record && staleTimerFor(id, record)) {
        dbg("fire.stale", { id, record: record.minutes, current: minutes })
        return
      }
      toast(`time limit reached (${fmtTimeLimit(minutes)}) — wrap-up note parked`, "warning", 4000)
      notify("Time limit", `wrap-up note parked (${fmtTimeLimit(minutes)})`)
      await parkNote(id, wrapUpNoteText(minutes, wrapUpMessage))
    }

    // ── apply a choice (picker and argument form share this) ──────────────
    // minutes > 0 arms the task limit — mid-task it is billed from the task's
    // start (retro-billing) with the immediate timekeeper warning; 0 turns it
    // off — a running task gets a note that the limit is lifted.
    async function applyChoice(minutes) {
      const id = currentSessionID()
      if (!id) {
        toast("timelimit: no active session")
        return
      }
      dbg("apply", { id, minutes })
      if (!(minutes > 0)) {
        cancelTimer(id)
        setBudget(id, 0)
        if (await probeActive(id)) parkNote(id, liftedNoteText())
        return
      }
      setBudget(id, minutes)
      cancelTimer(id) // a stale timer from an older budget must not survive a re-arm
      if (await probeActive(id)) {
        // The start is unknown only when the TUI attached to an
        // already-running turn (then "now" stands in — generous); later
        // tasks arm at their start (armForTaskStart).
        armTimer(id, minutes, taskStartAt.get(id) ?? Date.now())
        const timer = timers.get(id)
        const leftMs = (timer?.dueAt ?? 0) - Date.now()
        if (leftMs > 0) parkNote(id, warningNoteText(leftMs))
        // else: already exhausted — the timer fires on its next tick and the
        // wrap-up goes out directly.
      }
      setNow(Date.now())
    }

    // ── command + picker ──────────────────────────────────────────────────
    function runCommand(input) {
      const id = currentSessionID()
      if (!id) {
        toast("timelimit: no active session")
        return
      }
      const { target, arg } = parseTimelimitCommand(typeof input === "string" ? input : "")
      if (target === "action") {
        toast("per-action limits were removed — this sets the task limit", "warning", 4500)
      }
      if (!arg) {
        void openPicker()
        return
      }
      if (arg === "off") {
        void applyChoice(0)
        return
      }
      const minutes = parseTimeLimitArg(arg)
      if (!(minutes > 0)) {
        toast(usageText())
        return
      }
      void applyChoice(minutes)
    }

    async function openPicker() {
      const id = currentSessionID()
      if (!id) {
        toast("timelimit: no active session")
        return
      }
      const minutes = budgets.get(id) ?? 0
      const options = [
        {
          title: minutes > 0 ? `current: ${fmtTimeLimit(minutes)}` : "current: off",
          value: "__current__",
          description: "task limit (prompt → idle)",
          disabled: true,
        },
        { title: "off", value: "off", description: "cancel the limit" },
        {
          title: `timekeeper messages: ${showMessages ? "shown" : "hidden"}`,
          value: "__toggle_notes__",
          description: "hidden = the agent still gets them, the transcript stays clean",
        },
      ]
      for (const preset of TIMELIMIT_PRESETS_MIN) {
        options.push({ title: fmtTimeLimit(preset), value: `preset:${preset}`, category: "Presets" })
      }
      options.push({ title: "custom…", value: "custom", description: "type a duration (90s, 2h, 1h30m)" })
      const picked = await safe(() => context.ui.dialog.select({ title: "Time limit", hint: "enter apply", options }))
      if (picked == null) return
      if (picked === "__toggle_notes__") {
        setShowMessages(!showMessages)
        void openPicker()
        return
      }
      if (picked === "off") {
        void applyChoice(0)
        return
      }
      if (picked === "custom") {
        const typed = await safe(() =>
          context.ui.dialog.prompt({ title: "Time limit (e.g. 90s, 2h, 1h30m)", placeholder: "45m" }),
        )
        if (typed == null) return
        const minutes2 = parseTimeLimitArg(typed)
        if (!(minutes2 > 0)) {
          toast(usageText())
          return
        }
        void applyChoice(minutes2)
        return
      }
      const preset = Number(String(picked).split(":")[1])
      if (preset > 0) void applyChoice(preset)
    }

    // ── status scan + label ───────────────────────────────────────────────
    const [now, setNow] = createSignal(Date.now())

    /** True when an idle→busy wake was caused by a timekeeper note, not by a
     *  user prompt (notes are user messages and can start execution).  The
     *  session's last message is authoritative; the local note memory is the
     *  fallback when the fetch fails. */
    async function noteWakeFor(id) {
      try {
        const res = await context.client.session.context({ sessionID: id })
        const list = res?.data ?? res ?? []
        const m = [...list].pop()
        const created = Number(m?.info?.time?.created ?? m?.time?.created ?? 0)
        return isTimekeeperNoteText(noteTextOf(m)) && Date.now() - created < 60_000
      } catch (e) {
        dbg("noteWake.err", { id, error: String(e?.message ?? e) })
        const last = lastNote.get(id)
        return Boolean(last && isTimekeeperNoteText(last.text) && Date.now() - last.at < 30_000)
      }
    }
    let scanTick = 0

    /** Idle→active is a new task: stamp its start, arm the task limit.
     *  Active→idle (own execution, owned jobs, and family sessions all quiet)
     *  ends the task: drop its timer. */
    async function scanStatus() {
      scanTick += 1
      syncFromStore()
      const ids = new Set([...budgets.keys(), ...timers.keys(), ...taskStartAt.keys()])
      const cur = currentSessionID()
      if (cur) ids.add(cur)
      if (scanTick === 1) dbg("scan.start", { cur, ids: [...ids] })
      for (const id of ids) {
        // Fresh probe: the cached status is stale until synced (the frozen
        // "0s" bug — no idle→busy ever observed meant no task-start stamp,
        // no armed timer, and no timekeeper notes at all).  Perf: sync is a
        // server round trip, so the viewed session goes every tick and
        // background budgets every 5th.
        const active = id === cur || scanTick % 5 === 0 ? await probeActive(id) : isActive(id)
        const prev = statusSeen.get(id)
        statusSeen.set(id, active)
        if (active && prev !== true) {
          if (await noteWakeFor(id)) {
            // A timekeeper note waking the session is NOT a new task: keep
            // counting from the most recent REAL user prompt, arm nothing,
            // park no warning (the repeated "about N minutes" report).
            dbg("scan.note-wake", { id })
            const since = userPromptAt.get(id)
            if (since) taskStartAt.set(id, since)
          } else {
            dbg("scan.idle→busy", { id })
            const t0 = Date.now()
            taskStartAt.set(id, t0)
            userPromptAt.set(id, t0)
            armForTaskStart(id)
          }
        } else if (!active && prev === true) {
          dbg("scan.busy→idle", { id })
          cancelTimer(id)
          taskStartAt.delete(id)
        }
      }
      setNow(Date.now())
    }

    function taskLabel(id) {
      const t = now()
      return taskTimeStatusText({
        now: t,
        timer: timers.get(id) ?? null,
        startedAt: taskStartAt.get(id) ?? null,
        minutes: budgets.get(id) ?? 0,
      })
    }

    function taskOverdue(id) {
      const timer = timers.get(id)
      return Boolean(timer && now() >= timer.dueAt)
    }

    // ── wiring ────────────────────────────────────────────────────────────
    const cleanups = []

    function runSafely(flow) {
      return () => {
        void Promise.resolve()
          .then(flow)
          .catch((e) => toast(String(e?.message ?? e)))
      }
    }

    cleanups.push(
      context.keymap.layer(() => ({
        mode: "global",
        commands: [
          {
            id: "timelimit.set",
            title: "Time limit (task)",
            group: "Timelimit",
            palette: true,
            slash: { name: "timelimit", aliases: ["tl"], arguments: true },
            run: (input) => runSafely(() => runCommand(input))(),
          },
        ],
        bindings: [],
      })),
    )

    // The status counter: always present (a click target for /timelimit even
    // when nothing runs).  The span is a style run only — mouse events land
    // on the text node itself (scheduler's badge), so the node handles hover
    // and click.
    cleanups.push(
      context.ui.slot({
        // prepend: the counter sits at the left of the status strip, next to
        // the scheduler badge (scheduler prepends there too).
        prepend: "prompt.footer.status",
        render: (props) => {
          dumpSlotProps(props)
          const id = () => sessionIDFor(props)
          const muted = () => safe(() => context.theme?.text?.muted) ?? safe(() => context.theme?.text?.base)
          const base = () => safe(() => context.theme?.text?.base)
          const err = () => safe(() => context.theme?.text?.feedback?.error?.base) ?? base()
          // Hover must paint its own background (ctxbar's pairing):
          // text.action.primary.focused is an on-accent foreground, invisible
          // on its own over a light footer — "hover makes it disappear".
          const hot = () => safe(() => context.theme?.text?.action?.primary?.focused) ?? base()
          const hotBg = () =>
            safe(() => context.theme?.background?.action?.primary?.focused) ??
            safe(() => context.theme?.background?.raised?.high)
          // The style record patches PER KEY and silently skips undefined
          // (and garbles on null): an omitted bg keeps the previous bg
          // forever — "the hovered background is still sticky".  Always
          // paint an explicit bg; background.base is the footer's own
          // color, so the off state is visually transparent.
          const footerBg = () =>
            safe(() => context.theme?.background?.base) ??
            safe(() => context.theme?.background?.raised?.high) ??
            hotBg()
          const [hovered, setHovered] = createSignal(false)
          let textNode
          let hoverHold = null
          // Hover is self-healing: some OpenTUI builds never dispatch a leave
          // event (the chip stuck yellow after hovering away).  Real hover
          // streams motion events, so a short hold refreshed by motion/over
          // can light the chip but never stick: a departed mouse goes silent.
          const hoverOn = () => {
            if (!hovered()) dbg("hover", { ev: "on" })
            setHovered(true)
            if (hoverHold) clearTimeout(hoverHold)
            hoverHold = setTimeout(() => {
              hoverHold = null
              dbg("hover", { ev: "expire" })
              setHovered((prev) => (prev ? false : prev))
            }, 1000)
          }
          const hoverOff = (ev) => {
            dbg("hover", { ev })
            if (hoverHold) {
              clearTimeout(hoverHold)
              hoverHold = null
            }
            setHovered((prev) => (prev ? false : prev))
          }
          return h(
            "text",
            {
              ref: (r) => {
                textNode = r
              },
              onMouseOver: () => hoverOn(),
              onMouseMove: () => hoverOn(),
              onMouseEnter: () => hoverOn(),
              onMouseOut: () => hoverOff("out"),
              onMouseLeave: () => hoverOff("leave"),
              onMouseUp: () => runSafely(() => openPicker())(),
            },
            h(
              "span",
              {
                style: () => {
                  const on = hovered()
                  return {
                    fg: on ? hot() : taskOverdue(id()) ? err() : timers.has(id()) ? base() : muted(),
                    bg: on ? hotBg() : footerBg(),
                  }
                },
              },
              () => taskLabel(id()),
            ),
          )
        },
      }),
    )

    // The 1s tick: elapsed-time display plus the task start/end scanner (the
    // status cache only — no network beyond the probe's sync).
    // scanStatus is async: a plain try/catch around the call cannot see its
    // rejections, so catch the promise explicitly.
    void scanStatus().catch((e) => dbg("scan.err", { error: String(e?.message ?? e) }))
    const tick = setInterval(() => {
      void scanStatus().catch((e) => dbg("scan.err", { error: String(e?.message ?? e) }))
    }, 1000)
    cleanups.push(() => clearInterval(tick))

    // Budget hygiene: once shortly after setup (give the server a moment),
    // then hourly.
    const sweepFirst = setTimeout(() => {
      void sweepBudgets().catch((e) => dbg("sweep.err", { error: String(e?.message ?? e) }))
    }, 5000)
    const sweepEvery = setInterval(() => {
      void sweepBudgets().catch((e) => dbg("sweep.err", { error: String(e?.message ?? e) }))
    }, 60 * 60 * 1000)
    cleanups.push(() => {
      clearTimeout(sweepFirst)
      clearInterval(sweepEvery)
    })

    dbg("setup.ok", { wrapUpMessage: wrapUpMessage ?? "(default)" })
    return () => {
      // Timers must die with their setup: a hot-reload orphans them otherwise
      // (a previous instance's 15m wrap-up firing under a 5m limit).
      for (const record of timers.values()) {
        clearTimeout(record.handle)
        clearTimeout(record.quarter)
      }
      timers.clear()
      for (const fn of cleanups) {
        try {
          if (typeof fn === "function") fn()
        } catch {}
      }
    }
  },
})
