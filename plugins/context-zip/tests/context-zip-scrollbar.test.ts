import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { scrollbarChrome, SCROLLBAR_COLS } from "../src/ui/scrollbar.ts"

// The rail is the "there are more rows below" affordance of every list
// dialog.  Its one hard contract: visibility must stay AUTOMATIC.  Setting a
// `visible` key puts the host bar into manual-visibility mode and pins it —
// that is exactly how the overflow indicator ended up hidden forever.

test("scrollbar chrome never pins visibility", () => {
  const chrome = scrollbarChrome() as Record<string, unknown>
  assert.equal("visible" in chrome, false, "a visible key disables the host's show-on-overflow")
})

test("the rail is slim: track and thumb, no end arrows", () => {
  assert.deepEqual(scrollbarChrome(), { showArrows: false })
})

test("the layout slack reserves room for the rail", () => {
  assert.ok(Number.isInteger(SCROLLBAR_COLS) && SCROLLBAR_COLS >= 1)
})

test("tui.tsx wires the chrome instead of forcing the rail off", () => {
  const src = readFileSync(fileURLToPath(new URL("../tui.tsx", import.meta.url)), "utf8")
  assert.ok(!src.includes("scrollbarOptions: { visible: false }"), "an explicit visible:false pins the rail off")
  const wired = src.split("scrollbarOptions: scrollbarChrome()").length - 1
  assert.ok(wired >= 3, `every list dialog should share the chrome (found ${wired})`)
})
