// shared.js — the timelimit plugin's pure core: duration parsing/formatting,
// the /timelimit argument grammar, the timekeeper note texts, and the task
// status label.  Everything here is side-effect-free and unit-tested in
// tests/timelimit-shared.test.mjs (siblings' convention).  Radically
// simplified from the companion TUI's /timelimit
// (the companion TUI's UI module): ONE task time — "from my prompt
// until the agent is done and all its owned work is idle" — and ONE limit.

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

// Per-user config lives at
// $XDG_CONFIG_HOME/opencode/plugin-options/timelimit.json (default
// ~/.config/opencode/plugin-options/timelimit.json), with an options.json
// next to this file as a self-contained fallback.  Explicit registration
// options still win on the caller side.
export function optionsPath(env = process.env, home = homedir()) {
  const base = env.XDG_CONFIG_HOME?.trim() || join(home, ".config")
  return join(base, "opencode", "plugin-options", "timelimit.json")
}

function readObject(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"))
    return value && typeof value === "object" && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

export function readOptionsFile(env = process.env, home = homedir()) {
  return readObject(optionsPath(env, home)) ?? readObject(new URL("./options.json", import.meta.url)) ?? {}
}

export const MAX_TIME_LIMIT_MIN = 1440 // 24h cap (matches the companion TUI)
export const TIMELIMIT_PRESETS_MIN = [5, 10, 15, 30, 60, 120, 240, 480]
export const DEFAULT_TIMELIMIT_MESSAGE =
  "It's taking long, please wrap up. Don't run more long tests, stop and summarize your progress."

/** Parse a /timelimit duration: a bare number or `<n>m` = minutes, `<n>s` =
 *  seconds (fractional minutes), `<n>h` = hours, and combinations like
 *  "1h30m" / "2h15s".  0 = invalid / empty / over the 24h cap. */
export function parseTimeLimitArg(arg) {
  const match = String(arg ?? "")
    .trim()
    .toLowerCase()
    .match(/^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?$|^(\d+(?:\.\d+)?)$/)
  if (!match) return 0
  const bare = match[4]
  let minutes
  if (bare !== undefined) {
    minutes = Number(bare)
  } else {
    if (!match[1] && !match[2] && !match[3]) return 0 // "" matched — no unit at all
    minutes = Number(match[1] || 0) * 60 + Number(match[2] || 0) + Number(match[3] || 0) / 60
  }
  if (!(minutes > 0)) return 0
  return minutes > MAX_TIME_LIMIT_MIN ? 0 : minutes
}

/** Render a minutes value for notices and the status label: seconds below
 *  1.5m, minutes below an hour, hour+minute combinations above ("45s",
 *  "12m", "1h30m", "2h"). */
export function fmtTimeLimit(minutes) {
  const seconds = minutes * 60
  if (seconds < 90) return `${Math.round(seconds)}s`
  if (minutes < 60) return `${Math.round(minutes * 10) / 10}m`
  let h = Math.floor(minutes / 60)
  let remM = Math.round(minutes - h * 60)
  if (remM === 60) {
    h += 1
    remM = 0
  }
  return `${h}h${remM ? `${remM}m` : ""}`
}

/** Elapsed-time rendering ("45s", "3m12s", "1h5m2s") — the companion TUI's el(). */
export function formatElapsed(ms) {
  if (ms == null) return ""
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${s % 60}s`
  const h = Math.floor(m / 60)
  return `${h}h${m % 60}m${s % 60}s`
}

/** Split a /timelimit body into its optional legacy target word and the
 *  rest.  There is only the task budget now; "task" is stripped and "action"
 *  is kept only so the caller can tell the user per-action limits are gone.
 *  "actionable" keeps its word (only bare "action"/"task" or a target
 *  followed by space count). */
export function parseTimelimitCommand(body) {
  let arg = String(body ?? "").trim().toLowerCase()
  let target = null
  if (/^action(\s|$)/.test(arg)) {
    target = "action"
    arg = arg.replace(/^action\s*/, "")
  } else if (/^task(\s|$)/.test(arg)) {
    target = "task"
    arg = arg.replace(/^task\s*/, "")
  }
  return { target, arg }
}

export function usageText() {
  return "usage: /timelimit <n>[h|m|s] (e.g. 90s, 2h, 1h30m) | /timelimit off"
}

// ── timekeeper note texts ─────────────────────────────────────────────────
// The notes ride in with a "timekeeper" persona prefix: it is what the agent
// reads and what re-identifies the note in a transcript (matches the companion TUI).

export function wrapUpNoteText(minutes, message) {
  const text = typeof message === "string" && message.trim() ? message : DEFAULT_TIMELIMIT_MESSAGE
  return `timekeeper (${fmtTimeLimit(minutes)}): ${text}`
}

/** The "about N minutes left" note — parked when a limit is enabled mid-task
 *  and at the ¼-budget reminder.  A 2s budget rounds up to "about 1 minute". */
export function warningNoteText(leftMs) {
  const left = Math.max(1, Math.ceil(leftMs / 60000))
  return `timekeeper: Beware that you have about ${left} minute${left === 1 ? "" : "s"} left for this task.`
}

export function liftedNoteText() {
  return "timekeeper: The time limit for this task has been lifted — carry on as usual."
}

// ── task activity ─────────────────────────────────────────────────────────
// Session status values that mean "a task is running" (pinned-sessions
// isBusy idiom).  A task also stays active while owned background jobs or
// sessions in its family tree (subagents) keep working after the session
// reports idle.
const WORKING_TYPES = new Set(["busy", "retry", "retrying", "running", "working"])

/** Normalize a status value to a lowercase string: a plain string or a
 *  {status}/{type} object (data.session.status() returns a plain STRING in
 *  current builds — reading .type on it is always undefined, the frozen "0s"
 *  root cause).  Unknown shapes become "". */
function statusOf(value) {
  if (typeof value === "string") return value.toLowerCase()
  const st = value?.status ?? value?.type
  return typeof st === "string" ? st.toLowerCase() : ""
}

/** True when a session status (plain string or {type}/{status} object,
 *  case-insensitive) is in WORKING_TYPES. */
export function workingOf(st) {
  return WORKING_TYPES.has(statusOf(st))
}

/** A background job is active only while its status (plain string or
 *  {status}/{type} object, case-insensitive) is "running";
 *  completed/error/cancelled jobs must not hold the clock. */
export function isRunningJob(job) {
  return statusOf(job) === "running"
}

function listOf(value) {
  if (!value) return []
  if (Array.isArray(value)) return value
  return typeof value === "object" ? Object.values(value) : []
}

export function hasRunningJob(jobs) {
  return listOf(jobs).some(isRunningJob)
}

/** True while any part of the task is still active: the session's own
 *  execution (working flag, from workingOf), an owned running background job,
 *  or a session in its family tree still working. */
export function isTaskActive({ working = false, jobs, children } = {}) {
  if (working === true) return true
  if (hasRunningJob(jobs)) return true
  return listOf(children).some(workingOf)
}

// ── status label ──────────────────────────────────────────────────────────

/** Status label for a session's task time — always present, a click target
 *  for /timelimit even when nothing runs.  With a running task: elapsed
 *  ("1m34s"), or elapsed/limit ("1m34s/60m") with a limit — past the limit
 *  the label keeps ticking in the overdue form ("61m/60m") until the task
 *  ends.  When no task runs: "0s", or "0s/30m" when the session has a limit
 *  armed for its next task.  timer = {minutes, dueAt, startAt, fired}. */
export function taskTimeStatusText({ now = Date.now(), timer = null, startedAt = null, minutes = 0 } = {}) {
  if (timer) {
    return `${formatElapsed(Math.max(0, now - (timer.dueAt - timer.minutes * 60000)))}/${fmtTimeLimit(timer.minutes)}`
  }
  if (startedAt) return formatElapsed(Math.max(0, now - startedAt))
  return minutes > 0 ? `0s/${fmtTimeLimit(minutes)}` : "0s"
}
