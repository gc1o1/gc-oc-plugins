import test from "node:test"
import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { cellWidth } from "../src/todo-data.mjs"
import { lastJsonLine, rendererAvailable, runRendererFixture } from "./support/renderer-harness.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const fixture = join(here, "sidebar-flow-render.fixture.tsx")

test(
  "the sidebar appears only for the current task and its header stays one collapse target",
  { timeout: 180000 },
  (t) => {
    if (!rendererAvailable(t)) return

    const result = runRendererFixture(fixture)
    assert.equal(result.signal, null, "the renderer fixture timed out")
    assert.equal(
      result.status,
      0,
      `renderer fixture failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    )

    const payload = lastJsonLine(result.stdout)
    assert.ok(payload, `renderer fixture produced no JSON\nstdout:\n${result.stdout}`)
    const {
      markers,
      visibilityStates, tinyLine, tinyWidth,
      guardInitial, dragResults, guardedNonClicks,
      wideInitial, wideBase,
      wideTitleCollapse,
      wideCountExpand,
      wideOverflowClick,
      wideRowClick,
      reordered, reexpanded, otherSession, returned, bothCollapsed, firstExpanded,
      narrowInitial, narrowBase,
      narrowTitleCollapse,
      narrowWideCountInitial, narrowWideCountBase, narrowWideCountClick,
      wrapped,
    } = JSON.parse(payload)

    // No list for the newest task means no block at all: there is no
    // standalone control to open another view.
    for (const name of ["noSnapshot", "empty", "oldTask", "newPromptNoTodo", "idle", "missingIndex"]) {
      assert.deepEqual(visibilityStates[name].filter(Boolean), [], `${name}: no sidebar block`)
    }
    assert.deepEqual(visibilityStates.noSession.filter(Boolean), [])
    for (const name of ["completed", "running", "resumed", "noPrompt"]) {
      assert.match(visibilityStates[name][0], /Todo.*\d+\/\d+/, `${name}: list header`)
      assert.ok(visibilityStates[name].slice(1).some(Boolean), `${name}: todo rows`)
    }
    assert.ok(visibilityStates.completed.some((line) => line.includes("[-]")))

    // A completed list stays visible while it is still the newest task.
    assert.match(visibilityStates.completed[0], /Todo.*2\/3/)

    // Nothing renders for an empty list, even at a tiny width.
    assert.equal(tinyLine, "")
    assert.equal(tinyWidth, 0)

    assert.equal(dragResults.length, 3)
    for (const result of dragResults) {
      assert.ok(result.selected, `${result.name}: actual text selection`)
      assert.equal(result.writes, 0, `${result.name}: no preference write`)
      assert.equal(result.collapsed, false)
      // Selection and hover may colour or alter the gutter, not the item content.
      assert.deepEqual(result.lines.map((line) => line.slice(1)), guardInitial.map((line) => line.slice(1)))
    }
    assert.equal(guardedNonClicks.writes, 0)
    assert.deepEqual(guardedNonClicks.lines.map((line) => line.slice(1)), guardInitial.map((line) => line.slice(1)))

    // Wide layout: one header line carries the arrow, title and count.
    assert.match(wideInitial.header, /1\/5/, "the wide header keeps the count")
    assert.ok(wideInitial.header.startsWith("\u25be Todo"), "the expanded header keeps its arrow and title")
    assert.ok(wideInitial.firstRow.includes(markers.inProgress), "the first in-progress row is visible")
    assert.ok(wideInitial.secondRow.includes(markers.pending), "the next pending row is visible")
    assert.ok(wideInitial.thirdRow.includes(markers.pending), "the third row is visible")
    assert.ok(wideInitial.overflow.includes("+2 more"), "the overflow row is informational")

    // The title and count still toggle collapse; nothing else is opened.
    assert.equal(wideTitleCollapse.prefsWrites, wideBase + 1, "the title click toggles collapse once")
    assert.equal(wideTitleCollapse.collapsed, true, "the title click collapses the list")
    assert.ok(wideTitleCollapse.header.startsWith("\u25b8 Todo"), "the collapsed arrow is shown")
    assert.equal(wideCountExpand.prefsWrites, wideBase + 2, "the count click toggles collapse once")
    assert.equal(wideCountExpand.collapsed, false, "the count click expands the list")

    // The overflow row is not a control.
    assert.equal(wideOverflowClick.prefsWrites, wideBase + 2, "the overflow row does not toggle collapse")
    assert.equal(wideOverflowClick.collapsed, false)

    // An item click does not affect the header.
    assert.equal(wideRowClick.prefsWrites, wideBase + 2, "a row click does not toggle collapse")
    assert.equal(wideRowClick.collapsed, false, "a row click leaves the list expanded")
    assert.match(wideRowClick.header, /1\/5/, "a row click does not disturb the header")
    assert.match(wideRowClick.row, /…/)
    assert.ok(reordered.some((line) => line.includes("Check hover") && line.includes("…")))
    assert.ok(reexpanded.some((line) => line.includes("rendering")))
    assert.ok(otherSession.some((line) => line.includes("rendering")))
    assert.ok(returned.some((line) => line.includes("Check hover") && line.includes("…")))
    assert.ok(bothCollapsed.some((line) => line.includes("Check hover") && line.includes("…")))
    assert.ok(bothCollapsed.some((line) => line.includes("Verify narrow") && line.includes("…")))
    assert.ok(firstExpanded.some((line) => line.includes("rendering")))
    assert.ok(firstExpanded.some((line) => line.includes("Verify narrow") && line.includes("…")))

    // Narrow layout keeps the complete header inside 18 cells.
    assert.match(narrowInitial.header, /1\/5/, "the narrow header keeps the count")
    assert.ok(
      cellWidth(narrowInitial.header.trimEnd()) <= 18,
      `the narrow header stays inside 18 cells: ${JSON.stringify(narrowInitial.header)}`,
    )
    assert.equal(narrowInitial.width, cellWidth(narrowInitial.header.trimEnd()))
    assert.ok(narrowInitial.firstRow.includes(markers.inProgress), "the narrow layout still shows a row")
    assert.equal(narrowTitleCollapse.prefsWrites, narrowBase + 1, "the narrow title click collapses once")
    assert.equal(narrowTitleCollapse.collapsed, true)
    assert.ok(narrowTitleCollapse.header.startsWith("\u25b8 Todo"), "the narrow collapsed arrow is shown")

    // A two-digit count at 18 cells still fits on the header row.
    assert.match(narrowWideCountInitial.header, /10\/10/, "the wide count stays on the header row")
    assert.ok(
      narrowWideCountInitial.width <= 18,
      `the wide-count header stays inside 18 cells: ${JSON.stringify(narrowWideCountInitial)}`,
    )
    assert.equal(narrowWideCountClick.prefsWrites, narrowWideCountBase + 1, "the wide-count header toggles collapse")
    assert.equal(narrowWideCountClick.collapsed, false)

    assert.equal(wrapped.length, 4)
    for (const scenario of wrapped) {
      const { width, count, countRow, initial, arrow, countClick, title } = scenario
      const label = `${count}/${count}`
      for (const state of [initial, arrow, countClick, title]) {
        assert.ok(state.lines[countRow].includes(label), `${width}: full count ${label} visible`)
        for (const line of state.lines) assert.ok(cellWidth(line.trimEnd()) <= width)
      }
      assert.equal(arrow.prefsWrites, 1)
      assert.equal(arrow.collapsed, true)
      assert.ok(arrow.lines[0].startsWith("▸ Todo"))
      assert.equal(countClick.prefsWrites, 2)
      assert.equal(countClick.collapsed, false)
      assert.equal(title.prefsWrites, 3)
      assert.equal(title.collapsed, true)
    }
  },
)
