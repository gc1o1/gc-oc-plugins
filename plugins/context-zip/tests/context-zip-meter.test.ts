import assert from "node:assert/strict"
import test from "node:test"
import { reportedMeasurement, reportedUsage, type UsageEntry } from "../src/core/tokens.ts"

const books = { input: 100, output: 50, reasoning: 10, cache: { read: 200, write: 5 } }
const entry = (id: string, over: Partial<UsageEntry> = {}): UsageEntry => ({ id, type: "assistant", tokens: books, time: { completed: 1 }, ...over })

test("provider metering keeps response identity and completion alongside the total", () => {
  assert.deepEqual(reportedMeasurement([entry("r1")]), { responseId: "r1", completedAt: 1, tokens: 365 })
  assert.equal(reportedUsage([entry("r1")]), 365)
  // Equal totals are distinct evidence when their response IDs differ.
  assert.equal(reportedMeasurement([entry("r1"), entry("r2", { time: { completed: 2 } })])?.responseId, "r2")
})

test("in-flight responses with usage are not counted before tool settlement", () => {
  const inflight = entry("r2", { time: {} })
  assert.equal(reportedMeasurement([entry("r1"), inflight])?.responseId, "r1")
  assert.equal(reportedMeasurement([inflight]), undefined)
})

test("compaction usage and pre-compaction measurements are not live-window evidence", () => {
  assert.equal(reportedUsage([entry("r1"), entry("c", { type: "compaction" })]), 0)
  assert.equal(reportedUsage([entry("r1"), { type: "compaction" }, entry("r2")]), 365)
  assert.equal(reportedMeasurement([]), undefined)
})

test("malformed provider books never become a threshold or a clock tick", () => {
  const invalid: Partial<UsageEntry>[] = [
    { id: undefined }, { time: {} }, { time: { completed: NaN } },
    { tokens: undefined }, { tokens: { input: NaN } }, { tokens: { input: Infinity } },
    { tokens: { input: -1 } }, { tokens: { input: 10, output: -1 } }, { tokens: { input: 0 } },
    { tokens: { input: 10, cache: { read: NaN } } },
  ]
  for (const bad of invalid) {
    assert.equal(reportedMeasurement([entry("bad", bad)]), undefined)
    assert.equal(reportedMeasurement([entry("good"), entry("bad", bad)])?.responseId, "good")
  }
})
