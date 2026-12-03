// Regression for the display menu's redraw bug: MenuBox is built once when
// `o` opens the menu, so it must not capture menuView()'s result in the
// component body. A captured `const frame = menuFrame()` freezes the cursor
// row, the window and the option values; Down/Right then change state without
// repainting. Deriving the frame through an accessor inside the JSX keeps
// Solid's tracking on menuState()/props.display()/rows()/cols().
//
// Verification method: this suite has no OpenTUI renderer or live session, so
// the interactive check (open `o`, press Down/Right) cannot run headlessly.
// This is therefore a source-level assertion on the component, plus the pure
// menu model's own redraw-relevant coverage in the display-options suite.
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const source = readFileSync(new URL("../src/tui.tsx", import.meta.url), "utf8")
const start = source.indexOf("const MenuBox = () => {")
const end = source.indexOf('\n  return (\n    <box flexDirection="row"', start)
const menuBox = source.slice(start, end > start ? end : source.length)

test("the display menu frame is derived reactively, not captured once", () => {
  assert.ok(start > 0 && end > start, "MenuBox component is present")
  assert.match(menuBox, /const frame = \(\) => menuFrame\(\)/)
  // The exact bug: the initial frame object captured in the component body.
  assert.doesNotMatch(menuBox, /const\s+frame\s*=\s*menuFrame\(\)/)
  assert.doesNotMatch(menuBox, /frame\.(title|note|lines)/)
  // Every frame field is read through the accessor inside the JSX, where the
  // read is tracked by Solid's render effect.
  assert.match(menuBox, /frame\(\)\.title/)
  assert.match(menuBox, /frame\(\)\.note/)
  assert.match(menuBox, /frame\(\)\.lines\.map/)
  assert.match(menuBox, /<MenuRow line=\{line\} \/>/)
  // The footer in the status row is already live for the same reason.
  assert.match(source, /menuFrame\(\)\.footer/)
})

test("menu rows and swatch spans are rebuilt from the live frame", () => {
  // MenuRow must not capture the strip either: menuRowParts() clips the plain
  // text to the current body width and derives the click spans on every
  // render, so a resize or a highlight move repaints (and re-hit-tests) the
  // same cells.
  const rowStart = source.indexOf("const MenuRow = (p)")
  const rowBody = source.slice(rowStart, start)
  assert.ok(rowStart > 0 && rowBody.length > 0, "MenuRow is present")
  assert.match(rowBody, /menuRowParts\(p\.line\)/)
  assert.match(rowBody, /Number\.isInteger\(part\.part\.index\)/)
  assert.match(rowBody, /<SwatchCell line=\{p\.line\} part=\{part\.part\} text=\{part\.text\} \/>/)
  assert.match(source, /const menuRowParts = \(line\) => \{\s*const text = truncateCells\(line\.text, cols\(\)\)/)
  assert.doesNotMatch(rowBody, /const\s+\w+\s*=\s*menuRowParts\(p\.line\)/)
})
