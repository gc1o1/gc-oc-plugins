import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { hoverGuard } from "../src/ui/pointer.ts"

// The selection may follow the mouse only when the mouse MOVES.  Everything
// else — the dialog appearing under a parked pointer, the list scrolling
// under it, coordinate-less events — must leave the keyboard selection
// alone (the "cursor thrown back near the middle" report).

test("the first hover of a dialog never re-targets the selection", () => {
  const guard = hoverGuard()
  assert.equal(guard.hover(10, 4), false, "a dialog opening under a parked pointer greets it with a synthetic over")
})

test("a parked pointer keeps firing hovers as the list scrolls — all ignored", () => {
  const guard = hoverGuard()
  guard.hover(10, 4)
  assert.equal(guard.hover(10, 4), false)
  assert.equal(guard.hover(10, 4), false)
  assert.equal(guard.hover(10, 4), false)
})

test("real pointer motion re-targets the selection", () => {
  const guard = hoverGuard()
  guard.hover(10, 4)
  assert.equal(guard.hover(11, 4), true)
  assert.equal(guard.hover(11, 5), true)
  assert.equal(guard.hover(11, 5), false, "same cell re-entry without motion is still")
})

test("coordinate-less events are denied and reset the tracker", () => {
  const guard = hoverGuard()
  guard.hover(10, 4)
  assert.equal(guard.hover(Number.NaN, 4), false)
  assert.equal(guard.hover(10, 4), false, "after a reset the next event counts as the first again")
  assert.equal(guard.hover(11, 4), true)
})

test("our own scroll writes quiet hover re-targets briefly", () => {
  let clock = 1000
  const guard = hoverGuard(() => clock)
  guard.hover(10, 4)
  guard.scrolled()
  assert.equal(guard.hover(12, 4), false, "the synthetic re-target right after our scrollTop write")
  clock += 149
  assert.equal(guard.hover(13, 4), false)
  clock += 2
  assert.equal(guard.hover(14, 4), true, "real motion after the quiet window is honored again")
})

test("tui.tsx routes hover through the guard and quiets it on scroll", () => {
  const src = readFileSync(fileURLToPath(new URL("../tui.tsx", import.meta.url)), "utf8")
  assert.ok(src.includes("const hover = hoverGuard()"), "the list dialog should own a hover guard")
  const scrolls = src.split("hover.scrolled()").length - 1
  assert.ok(scrolls >= 2, `both keepVisible branches should quiet hover (found ${scrolls})`)
  const start = src.indexOf("onMouseOver:")
  const handler = src.slice(start, src.indexOf("onMouseUp:", start))
  assert.ok(handler.includes("hover.hover("), "the row hover handler should ask the guard first")
  assert.ok(handler.indexOf("hover.hover(") < handler.indexOf("setSel("), "setSel only after the guard allows")
})
