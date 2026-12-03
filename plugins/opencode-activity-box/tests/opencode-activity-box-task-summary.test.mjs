import test from "node:test"
import assert from "node:assert/strict"
import { clockTime, taskCostAmountText, taskSummaries, taskSummaryLines } from "../src/activity-items.mjs"

const start = 1700000000000

test("task totals include each request once, even without visible parts", () => {
  const tasks = taskSummaries([
    { role: "user", time: { created: start } },
    { role: "assistant", cost: 0.01, time: { completed: start + 2000 }, parts: [{ type: "text", text: "a" }, { type: "text", text: "b" }] },
    { role: "assistant", cost: 0.02, time: { completed: start + 5000 }, parts: [] },
    { role: "user", time: { created: start + 10000 } },
    { role: "assistant", cost: 0, parts: [{ type: "tool", state: { time: { completed: start + 12000 } } }] },
  ])
  assert.deepEqual(taskSummaryLines(tasks[0], false, start + 14000), ["2:", `3¢ · 5.0s · ${clockTime(start + 5000, start + 14000)}`])
  assert.deepEqual(taskSummaryLines(tasks[1], false, start + 14000), ["1:", `$0 · 2.0s · ${clockTime(start + 12000, start + 14000)}`])
  assert.deepEqual(taskSummaryLines(tasks[1], true, start + 14000), ["1:", "$0 · 4.0s* · …"])
})

test("unknown, partial, zero and missing timing remain distinct", () => {
  const [empty, unknown, partial] = taskSummaries([
    { role: "user" },
    { role: "user", time: { created: start } },
    { role: "assistant", cost: -1 },
    { role: "user", time: { created: start } },
    { role: "assistant", info: { cost: 0.012 } },
    { role: "assistant" },
  ])
  assert.deepEqual(taskSummaryLines(empty), ["0:", "$0 · ? · --:--:--"])
  assert.deepEqual(taskSummaryLines(unknown), ["1:", "? · ? · --:--:--"])
  assert.deepEqual(taskSummaryLines(partial, true, start + 3000), ["2:", "1.2¢+ · 3.0s* · …"])
  assert.deepEqual(taskSummaryLines(null), ["0:", "? · ? · --:--:--"])
})

test("latest completion shows its clock and dates earlier local days", () => {
  const now = new Date(2026, 10, 14, 12, 0, 0).getTime()
  const today = new Date(2026, 10, 14, 9, 12, 34).getTime()
  const yesterday = new Date(2026, 10, 13, 9, 12, 34).getTime()
  assert.deepEqual(taskSummaryLines({ end: today, start: today, cost: 0, requests: 0 }, false, now), ["0:", "$0 · 0ms · 09:12:34"])
  assert.deepEqual(taskSummaryLines({ end: yesterday, start: yesterday, cost: 0, requests: 0 }, false, now), ["0:", "$0 · 0ms · 09:12:34 2026-11-13"])
  assert.deepEqual(taskSummaryLines({ end: yesterday, start: yesterday, cost: 0, requests: 0 }, true, now), ["0:", "$0 · 26h47m* · …"])
  assert.deepEqual(taskSummaryLines({ end: today, start: today - 185000, cost: 0, requests: 1 }, false, now), ["1:", "$0 · 3m05s · 09:12:34"])
  assert.deepEqual(taskSummaryLines({ end: today, start: today - 7860000, cost: 0, requests: 1 }, false, now), ["1:", "$0 · 2h11m · 09:12:34"])
})

test("glyph breakdown sorts counts, removes spaces and crops without wrapping", () => {
  const task = { requests: 2, cost: 0.012, start, end: start + 5000 }
  const items = [{ icon: ">" }, { icon: "@" }, { icon: "@" }, { icon: "Δ" }, { icon: ":", mark: true }, { icon: ":", kind: "request" }]
  const clock = clockTime(start + 5000, start + 5000)
  assert.deepEqual(taskSummaryLines(task, false, start + 5000, items, 40), ["2: 2@ 1> 1Δ", `1.2¢ · 5.0s · ${clock}`])
  assert.deepEqual(taskSummaryLines(task, false, start + 5000, items, 8), ["2:2@1>1Δ", `1.2¢ · 5.0s · ${clock}`])
  assert.deepEqual(taskSummaryLines(task, false, start + 5000, items, 6), ["2:2@1>", `1.2¢ · 5.0s · ${clock}`])
})

test("the bare task amount stays distinct for complete, zero, partial and unknown totals", () => {
  assert.equal(taskCostAmountText({ cost: 0.012, requests: 2, unknown: 0 }), "1.2¢")
  assert.equal(taskCostAmountText({ cost: 0.0003132, requests: 1, unknown: 0 }), "0.03¢")
  assert.equal(taskCostAmountText({ cost: 0.0000005, requests: 1, unknown: 0 }), "<0.01¢")
  assert.equal(taskCostAmountText({ cost: 12.345, requests: 3, unknown: 0 }), "$12.35")
  assert.equal(taskCostAmountText({ cost: 0, requests: 1, unknown: 0 }), "$0")
  assert.equal(taskCostAmountText({ cost: 0, requests: 0, unknown: 0 }), "$0")
  assert.equal(taskCostAmountText({ cost: 0.012, requests: 2, unknown: 1 }), "1.2¢+")
  assert.equal(taskCostAmountText({ cost: 0, requests: 2, unknown: 2 }), "?")
  assert.equal(taskCostAmountText({ cost: 0, requests: 1, unknown: 1 }), "?")
  assert.equal(taskCostAmountText(null), null)
  assert.equal(taskCostAmountText(undefined), null)
})

test("taskSummaryLines keeps its cost column unchanged through the shared amount", () => {
  const cases = [
    { start, end: start + 5000, cost: 0.03, requests: 2, unknown: 0 },
    { start, end: start + 2000, cost: 0, requests: 1, unknown: 0 },
    { start, end: start + 3000, cost: 0.012, requests: 2, unknown: 1 },
    { start: null, end: null, cost: 0, requests: 2, unknown: 2 },
  ]
  for (const task of cases) {
    const [cost] = taskSummaryLines(task, false, start + 14000)[1].split(" · ")
    assert.equal(cost, taskCostAmountText(task))
  }
  assert.deepEqual(taskSummaryLines(cases[0], false, start + 14000), ["2:", `3¢ · 5.0s · ${clockTime(start + 5000, start + 14000)}`])
  assert.deepEqual(taskSummaryLines(cases[2], true, start + 3000), ["2:", "1.2¢+ · 3.0s* · …"])
  // A missing task still falls back to the unknown marker, not a blank.
  assert.deepEqual(taskSummaryLines(null), ["0:", "? · ? · --:--:--"])
  assert.equal(taskCostAmountText(null) ?? "?", "?")
})
