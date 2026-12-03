import test from "node:test"
import assert from "node:assert/strict"
import { RING_MAX, applyKill, extractKill, isConsecutive, peekYank, peekYankPop, pushKill } from "../shared.js"

// ---------------------------------------------------------------- extractKill

test("extractKill forward: region starts at the caret", () => {
  // "hello |world" -> ctrl+k -> "hello "
  assert.equal(extractKill("hello world", "hello ", 6, "forward"), "world")
})

test("extractKill backward: region ends at the caret", () => {
  // "hello| world" -> kill-to-line-start -> " world"
  assert.equal(extractKill("hello world", " world", 5, "backward"), "hello")
})

test("extractKill forward at end of line captures the newline when the editor eats it", () => {
  // readline-style C-k at end of line kills the newline; the diff sees it.
  assert.equal(extractKill("ab\ncd", "ab", 2, "forward"), "\ncd")
  assert.equal(extractKill("ab\ncd", "abcd", 2, "forward"), "\n")
})

test("extractKill forward mid-line: kill to end of logical line, newline kept", () => {
  // "ab|XX\ncd" -> "ab\ncd"
  assert.equal(extractKill("abXX\ncd", "ab\ncd", 2, "forward"), "XX")
})

test("extractKill backward across a newline", () => {
  assert.equal(extractKill("ab\ncd", "cd", 3, "backward"), "ab\n")
})

test("extractKill returns empty for no deletion or growth", () => {
  assert.equal(extractKill("abc", "abc", 1, "forward"), "")
  assert.equal(extractKill("abc", "abcd", 3, "forward"), "")
  assert.equal(extractKill("abc", "abc", 0, "backward"), "")
})

test("extractKill rejects un-reconstructable edits (selection deletes, weirdness)", () => {
  // Same length delta, but the removed region is not at the caret.
  assert.equal(extractKill("abcd", "axd", 1, "forward"), "")
  assert.equal(extractKill("abcd", "axd", 1, "backward"), "")
  // Non-contiguous change: nothing at all passes the reconstruction.
  assert.equal(extractKill("abcd", "xyz", 0, "forward"), "")
})

test("extractKill rejects out-of-range cursors and bad input", () => {
  assert.equal(extractKill("abc", "a", 9, "forward"), "")
  assert.equal(extractKill("abc", "a", -1, "forward"), "")
  assert.equal(extractKill(undefined, "a", 0, "forward"), "")
})

// -------------------------------------------------------------- isConsecutive

test("isConsecutive requires the exact post-kill state", () => {
  const lastKill = { text: "hello ", cursor: 6 }
  assert.equal(isConsecutive(lastKill, "hello ", 6), true)
  // typing changed the text
  assert.equal(isConsecutive(lastKill, "hello x", 7), false)
  // cursor moved
  assert.equal(isConsecutive(lastKill, "hello ", 3), false)
  assert.equal(isConsecutive(null, "hello ", 6), false)
  assert.equal(isConsecutive(undefined, "hello ", 6), false)
})

// -------------------------------------------------------------------- pushKill

test("pushKill records kills newest-first and ignores empty kills", () => {
  const state = { entries: [] }
  assert.equal(pushKill(state, "one", "forward"), true)
  assert.equal(pushKill(state, "two", "forward"), true)
  assert.equal(pushKill(state, "", "forward"), false)
  assert.deepEqual(state.entries, ["two", "one"])
})

test("consecutive forward kills append into one entry", () => {
  const state = { entries: [] }
  pushKill(state, "cd", "forward", false)
  pushKill(state, "ef", "forward", true)
  assert.deepEqual(state.entries, ["cdef"])
})

test("consecutive backward kills prepend into one entry", () => {
  const state = { entries: [] }
  pushKill(state, "cd", "backward", false)
  pushKill(state, "ab", "backward", true)
  assert.deepEqual(state.entries, ["abcd"])
})

test("mixed directions within a run keep reading order", () => {
  const state = { entries: [] }
  // "ab|cd": kill forward "cd", then kill backward "ab" -> "abcd"
  pushKill(state, "cd", "forward", false)
  pushKill(state, "ab", "backward", true)
  assert.deepEqual(state.entries, ["abcd"])
  // ...and the other way round
  const state2 = { entries: [] }
  pushKill(state2, "ab", "backward", false)
  pushKill(state2, "cd", "forward", true)
  assert.deepEqual(state2.entries, ["abcd"])
})

test("a non-consecutive kill starts a fresh entry", () => {
  const state = { entries: [] }
  pushKill(state, "cd", "forward", false)
  pushKill(state, "ab", "forward", false) // user typed/moved in between
  assert.deepEqual(state.entries, ["ab", "cd"])
})

test("consecutive kill with an empty ring just records", () => {
  const state = { entries: [] }
  pushKill(state, "ab", "forward", true)
  assert.deepEqual(state.entries, ["ab"])
})

test("the ring is small: oldest entries fall off at max", () => {
  const state = { entries: [] }
  for (let i = 0; i < RING_MAX + 5; i++) pushKill(state, `k${i}`, "forward")
  assert.equal(state.entries.length, RING_MAX)
  assert.equal(state.entries[0], `k${RING_MAX + 4}`)
  assert.equal(state.entries[RING_MAX - 1], `k${5}`)
})

// ------------------------------------------------------- peekYank / peekYankPop

test("peekYank returns the most recent kill and null when empty", () => {
  assert.equal(peekYank({ entries: [] }), null)
  const state = { entries: [] }
  pushKill(state, "one", "forward")
  pushKill(state, "two", "forward")
  assert.deepEqual(peekYank(state), { text: "two", index: 0 })
})

test("peekYankPop cycles older kills and wraps to the newest", () => {
  const state = { entries: [] }
  for (const t of ["a", "b", "c"]) pushKill(state, t, "forward")
  // entries: ["c", "b", "a"]
  assert.deepEqual(peekYankPop(state, 0), { text: "b", index: 1 })
  assert.deepEqual(peekYankPop(state, 1), { text: "a", index: 2 })
  assert.deepEqual(peekYankPop(state, 2), { text: "c", index: 0 })
})

test("peekYankPop has nothing to cycle with fewer than two entries", () => {
  const state = { entries: [] }
  pushKill(state, "only", "forward")
  assert.equal(peekYankPop(state, 0), null)
  assert.equal(peekYankPop(state, undefined), null)
  assert.equal(peekYankPop({ entries: [] }, 0), null)
})

// ----------------------------------------------------------------- applyKill

test("applyKill records the kill and tracks the post-kill state", () => {
  const state = { entries: [], lastKill: null, lastYank: null }
  const recorded = applyKill(state, "hello world", "hello ", 6, 6, "forward")
  assert.equal(recorded, "world")
  assert.deepEqual(state.entries, ["world"])
  assert.deepEqual(state.lastKill, { text: "hello ", cursor: 6 })
})

test("applyKill merges a consecutive kill and keeps the run alive", () => {
  const state = { entries: [], lastKill: null, lastYank: null }
  applyKill(state, "alpha tail\nbeta", "alpha\nbeta", 5, 5, "forward")
  applyKill(state, "alpha\nbeta", "alpha", 5, 5, "forward")
  assert.deepEqual(state.entries, [" tail\nbeta"])
  assert.deepEqual(state.lastKill, { text: "alpha", cursor: 5 })
})

test("an EMPTY kill breaks the run instead of merging into the stale top entry", () => {
  const state = { entries: [], lastKill: null, lastYank: null }
  applyKill(state, "hello world", "hello ", 6, 6, "forward") // -> ["world"]
  // ctrl+k at end of line where the editor kills nothing: no text change
  const recorded = applyKill(state, "hello ", "hello ", 6, 6, "forward")
  assert.equal(recorded, "")
  assert.deepEqual(state.entries, ["world"])
  assert.equal(state.lastKill, null) // run broken
  // the NEXT kill therefore starts a fresh entry, not a merge into "world"
  applyKill(state, "hello more", "hello ", 6, 6, "forward")
  assert.deepEqual(state.entries, ["more", "world"])
})

test("applyKill clears the yank-pop run", () => {
  const state = { entries: [], lastKill: null, lastYank: { text: "x", index: 0, start: 0, end: 1 } }
  applyKill(state, "ab", "a", 1, 1, "forward")
  assert.equal(state.lastYank, null)
})

// ------------------------------------------------------------- realistic flow

test("two-line kill flow: consecutive ctrl+k's yank as one", () => {
  const state = { entries: [], lastKill: null, lastYank: null }

  // line 1: "alpha| tail" -> ctrl+k kills " tail"
  let before = "alpha tail\nbeta"
  let cursor = 5
  let after = "alpha\nbeta"
  let killed = extractKill(before, after, cursor, "forward")
  pushKill(state, killed, "forward", isConsecutive(state.lastKill, before, cursor))
  state.lastKill = { text: after, cursor: 5 }

  // consecutive (caret unmoved at 5): the second ctrl+k kills the rest —
  // "\nbeta" in one piece — and merges into the same entry:
  before = "alpha\nbeta"
  cursor = 5
  after = "alpha"
  killed = extractKill(before, after, cursor, "forward")
  pushKill(state, killed, "forward", isConsecutive(state.lastKill, before, cursor))

  assert.deepEqual(state.entries, [" tail\nbeta"])
  assert.deepEqual(peekYank(state), { text: " tail\nbeta", index: 0 })
})
