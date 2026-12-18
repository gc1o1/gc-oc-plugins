// tests/timelimit-shared.test.mjs — unit tests for the timelimit plugin's
// pure core (../shared.js): the duration grammar, the label/note formatters.
// node:test, siblings' convention.

import test from "node:test"
import assert from "node:assert/strict"
import {
  DEFAULT_TIMELIMIT_MESSAGE,
  MAX_TIME_LIMIT_MIN,
  TIMELIMIT_PRESETS_MIN,
  fmtTimeLimit,
  formatElapsed,
  hasRunningJob,
  isRunningJob,
  isTaskActive,
  liftedNoteText,
  parseTimeLimitArg,
  parseTimelimitCommand,
  taskTimeStatusText,
  usageText,
  warningNoteText,
  workingOf,
  wrapUpNoteText,
} from "../shared.js"

test("parseTimeLimitArg: bare numbers are minutes", () => {
  assert.equal(parseTimeLimitArg("30"), 30)
  assert.equal(parseTimeLimitArg(" 30 "), 30)
  assert.equal(parseTimeLimitArg("0.5"), 0.5)
  assert.equal(parseTimeLimitArg("0"), 0)
  assert.equal(parseTimeLimitArg("-5"), 0)
})

test("parseTimeLimitArg: unit suffixes and combinations", () => {
  assert.equal(parseTimeLimitArg("45m"), 45)
  assert.equal(parseTimeLimitArg("90s"), 1.5)
  assert.equal(parseTimeLimitArg("2h"), 120)
  assert.equal(parseTimeLimitArg("1h30m"), 90)
  assert.equal(parseTimeLimitArg("2h15s"), 120.25)
  assert.equal(parseTimeLimitArg("1H30M"), 90) // case-insensitive
})

test("parseTimeLimitArg: invalid, empty, and over the 24h cap", () => {
  assert.equal(parseTimeLimitArg(""), 0)
  assert.equal(parseTimeLimitArg("abc"), 0)
  assert.equal(parseTimeLimitArg("h"), 0) // no unit at all
  assert.equal(parseTimeLimitArg("12x"), 0)
  assert.equal(parseTimeLimitArg(String(MAX_TIME_LIMIT_MIN)), MAX_TIME_LIMIT_MIN)
  assert.equal(parseTimeLimitArg(String(MAX_TIME_LIMIT_MIN + 1)), 0)
  assert.equal(parseTimeLimitArg("25h"), 0)
})

test("fmtTimeLimit: seconds below 1.5m, minutes below an hour, h+m above", () => {
  assert.equal(fmtTimeLimit(0.5), "30s")
  assert.equal(fmtTimeLimit(0.75), "45s")
  assert.equal(fmtTimeLimit(1.5), "1.5m")
  assert.equal(fmtTimeLimit(12), "12m")
  assert.equal(fmtTimeLimit(90), "1h30m")
  assert.equal(fmtTimeLimit(120), "2h")
  assert.equal(fmtTimeLimit(59.5 + 0.5), "1h") // 60m rounds into "1h"
})

test("formatElapsed: 45s / 3m12s / 1h5m2s", () => {
  assert.equal(formatElapsed(null), "")
  assert.equal(formatElapsed(45_000), "45s")
  assert.equal(formatElapsed(192_000), "3m12s")
  assert.equal(formatElapsed(3_902_000), "1h5m2s")
})

test("parseTimelimitCommand: legacy target word splitting", () => {
  assert.deepEqual(parseTimelimitCommand("action 90s"), { target: "action", arg: "90s" })
  assert.deepEqual(parseTimelimitCommand("  ACTION "), { target: "action", arg: "" })
  assert.deepEqual(parseTimelimitCommand("task 2h"), { target: "task", arg: "2h" })
  assert.deepEqual(parseTimelimitCommand("task"), { target: "task", arg: "" })
  assert.deepEqual(parseTimelimitCommand("off"), { target: null, arg: "off" })
  assert.deepEqual(parseTimelimitCommand(""), { target: null, arg: "" })
  assert.deepEqual(parseTimelimitCommand("actionable"), { target: null, arg: "actionable" })
})

test("note texts carry the timekeeper persona", () => {
  assert.equal(
    wrapUpNoteText(60),
    `timekeeper (1h): ${DEFAULT_TIMELIMIT_MESSAGE}`,
  )
  assert.equal(wrapUpNoteText(1.5, "Wrap it up."), "timekeeper (1.5m): Wrap it up.")
  assert.equal(wrapUpNoteText(30, "  "), `timekeeper (30m): ${DEFAULT_TIMELIMIT_MESSAGE}`)
  assert.equal(
    warningNoteText(90_000),
    "timekeeper: Beware that you have about 2 minutes left for this task.",
  )
  assert.equal(
    warningNoteText(2_000),
    "timekeeper: Beware that you have about 1 minute left for this task.",
  )
  assert.equal(
    liftedNoteText(),
    "timekeeper: The time limit for this task has been lifted — carry on as usual.",
  )
  assert.match(usageText(), /usage: \/timelimit <n>/)
})

test("taskTimeStatusText: elapsed/limit with a timer, plain elapsed while running", () => {
  const t0 = 1_000_000
  const timer = { minutes: 60, dueAt: t0 + 3_600_000, startAt: t0, fired: false }
  // running under a limit: elapsed from the arm point / limit
  assert.equal(taskTimeStatusText({ now: t0 + 60_000, timer }), "1m0s/1h")
  // overdue keeps ticking (formatElapsed renders 61m as "1h1m0s")
  assert.equal(taskTimeStatusText({ now: t0 + 3_660_000, timer }), "1h1m0s/1h")
  // running without a limit
  assert.equal(taskTimeStatusText({ now: t0 + 45_000, startedAt: t0 }), "45s")
  // idle with a limit armed for the next task
  assert.equal(taskTimeStatusText({ now: t0, minutes: 30 }), "0s/30m")
  // idle, nothing armed
  assert.equal(taskTimeStatusText({ now: t0 }), "0s")
})

test("TIMELIMIT presets: positive minutes", () => {
  assert.ok(TIMELIMIT_PRESETS_MIN.every((m) => m > 0))
  assert.equal(TIMELIMIT_PRESETS_MIN.length, 8)
})

test("task activity: own working session status shapes are active", () => {
  assert.equal(workingOf("running"), true)
  assert.equal(workingOf("busy"), true)
  assert.equal(workingOf("IDLE"), false)
  assert.equal(workingOf({ type: "retry" }), true)
  assert.equal(workingOf({ status: "working" }), true)
  assert.equal(isTaskActive({ working: true }), true)
  assert.equal(isTaskActive({ working: false }), false)
  assert.equal(isTaskActive({}), false)
})

test("task activity: idle own execution with a running job stays active", () => {
  assert.equal(isRunningJob("running"), true)
  assert.equal(isRunningJob({ status: "running", kind: "shell" }), true)
  assert.equal(isRunningJob({ status: "completed", kind: "subagent" }), false)
  assert.equal(isRunningJob({ status: "error" }), false)
  assert.equal(hasRunningJob([{ status: "completed" }, { status: "running" }]), true)
  assert.equal(hasRunningJob([{ status: "cancelled" }]), false)
  assert.equal(isTaskActive({ working: false, jobs: [{ status: "running", kind: "shell" }] }), true)
})

test("task activity: idle own execution with a working child stays active", () => {
  assert.equal(isTaskActive({ working: false, children: ["idle", "running"] }), true)
  assert.equal(isTaskActive({ working: false, children: ["idle", { type: "busy" }] }), true)
})

test("task activity: inactive only when own status, jobs, and children are all idle", () => {
  assert.equal(
    isTaskActive({
      working: false,
      jobs: [
        { status: "completed", kind: "shell" },
        { status: "error", kind: "subagent" },
        { status: "cancelled", kind: "codemode" },
      ],
      children: ["idle", { type: "idle" }],
    }),
    false,
  )
})
