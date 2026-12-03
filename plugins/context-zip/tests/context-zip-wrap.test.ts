import { test } from "node:test"
import assert from "node:assert/strict"
import { wrapLines } from "../src/ui/wrap.ts"

const normalize = (s: string): string => s.trim().replace(/\s+/g, " ")

test("short text stays on one line", () => {
  assert.deepEqual(wrapLines("Firm compression pressure starts at this size (tokens or 50%).", 104), [
    "Firm compression pressure starts at this size (tokens or 50%).",
  ])
})

test("words wrap at the budget boundary", () => {
  assert.deepEqual(wrapLines("aa bb cc dd", 5), ["aa bb", "cc dd"])
})

test("a word longer than the width is hard-sliced, never lost", () => {
  assert.deepEqual(wrapLines("aaaaab", 3), ["aaa", "aab"])
})

test("explicit newlines are honored, blank lines stay blank", () => {
  assert.deepEqual(wrapLines("a\n\nb", 10), ["a", "", "b"])
})

test("empty text yields one empty line", () => {
  assert.deepEqual(wrapLines("", 10), [""])
})

test("trailing whitespace does not invent an extra line", () => {
  assert.deepEqual(wrapLines("aaaa  ", 4), ["aaaa"])
})

test("long descriptions fit the 110-column dialog budget on multiple lines", () => {
  const descriptions = [
    "Completed provider responses between periodic reminders (including tool continuations). Above the ceiling: two urgent reminders first. Model-capacity warnings always bypass this cadence.",
    "threshold: nudge above the floor. economic: nudge only when the saving beats the cost of invalidating the prompt cache.",
    "Future requests a compression's saving is counted over. 0 = automatic (requests so far, 5..200).",
  ]
  for (const description of descriptions) {
    const lines = wrapLines(description, 108)
    if (description.length > 108) assert.ok(lines.length >= 2, `expected a wrap: ${description}`)
    for (const line of lines) assert.ok(line.length <= 108, `line over budget: ${line}`)
    assert.ok(lines.every((line) => !line.endsWith("…")), "no line may be cropped")
    // The 2-space row indent still fits the budget.
    for (const line of lines) assert.ok(2 + line.length <= 110)
    assert.equal(lines.map((l) => l.trim()).join(" "), normalize(description))
  }
})

test("wrapping only moves text down, never drops it", () => {
  const text = "Compress when saving >= margin x one-time cost. Above 1 favors keeping the cache. " +
    "Provider prompt-cache lifetime; after this long idle, compressing costs no cache. 0 = never assume expiry."
  const lines = wrapLines(text, 40)
  assert.ok(lines.length > 2)
  assert.equal(lines.map((l) => l.trim()).join(" "), normalize(text))
})

test("a word exactly as wide as the budget starts its own line", () => {
  assert.deepEqual(wrapLines("12345 xy", 5), ["12345", "xy"])
})
