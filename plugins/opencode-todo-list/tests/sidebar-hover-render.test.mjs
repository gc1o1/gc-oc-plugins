import test from "node:test"
import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { lastJsonLine, rendererAvailable, runRendererFixture } from "./support/renderer-harness.mjs"

test("real TodoLine wraps, keeps hover alignment, and toggles from continuation", { timeout: 180000 }, (t) => {
  if (!rendererAvailable(t)) return
  const result = runRendererFixture(join(dirname(fileURLToPath(import.meta.url)), "sidebar-hover-render.fixture.tsx"))
  assert.equal(result.status, 0, result.stderr)
  const { initial, hover, collapsed, expanded, resized, initialColor, hoverColor, selected, afterDrag, dragToggles, returnedDragToggles, outsideDragToggles, unrelatedToggles, emojiInitial, emojiHover, emojiCollapsed, emojiWiderCollapsed, emojiExpanded, widths, graphemeFrames } = JSON.parse(lastJsonLine(result.stdout))
  assert.match(initial[0], /\[ \] !Alpha/)
  assert.match(initial[1], /gamma/)
  assert.ok(selected.length > 0, "drag selects actual text")
  assert.equal(dragToggles, 0)
  assert.equal(returnedDragToggles, 0, "dragging back to the start is not a click")
  assert.equal(outsideDragToggles, 0, "a release after a selection ended outside is unrelated")
  assert.equal(unrelatedToggles, 0)
  assert.match(afterDrag[1], /gamma/, "selection leaves the item expanded")
  assert.equal(hover[0][0], "▸")
  assert.equal(hover[0].slice(1), initial[0].slice(1))
  assert.equal(hover[1], initial[1])
  assert.notDeepEqual(initialColor, hoverColor)
  assert.deepEqual(hoverColor, [131, 165, 152, 255])
  assert.match(collapsed[0], /…/)
  assert.equal(collapsed[1].trim(), "")
  assert.match(expanded[1], /gamma/)
  assert.notEqual(resized[1], expanded[1])
  assert.ok(resized.join(" ").includes("epsilon"))
  assert.match(emojiInitial[0], /abcd\s*$/)
  assert.match(emojiInitial[1], /🚀.*XY/)
  assert.equal(emojiHover[0][0], "▸")
  assert.equal(emojiHover[0].slice(1), emojiInitial[0].slice(1))
  assert.match(emojiCollapsed[0], /abcd…/)
  assert.equal(emojiCollapsed[1].trim(), "", "collapse clears the continuation row")
  assert.match(emojiWiderCollapsed[0], /🚀.*…/)
  assert.match(emojiExpanded[0], /🚀/)
  assert.match(emojiExpanded[0], /🚀.*X/)
  assert.match(emojiExpanded[1], /Y/)
  for (const sample of widths) for (const mode of sample.modes) {
    assert.equal(mode.calculated, mode.native, `${sample.cluster}: OpenTUI ${mode.mode} width`)
  }
  for (const sample of graphemeFrames) {
    assert.equal(sample.widthMethod, "unicode")
    assert.ok(sample.before.join("").includes(sample.cluster), `${sample.cluster}: full rendered cluster`)
    assert.ok(sample.before.join("").includes("Z"), `${sample.cluster}: trailing content visible`)
    assert.equal(sample.hovered[0].slice(1), sample.before[0].slice(1), `${sample.cluster}: hover alignment`)
    assert.equal(sample.after[0].slice(1).trimEnd(), sample.expected.slice(1), `${sample.cluster}: intact collapsed ellipsis`)
    assert.equal(sample.after[1].trim(), "")
  }
})
