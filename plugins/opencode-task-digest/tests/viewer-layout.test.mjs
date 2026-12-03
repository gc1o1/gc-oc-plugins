import assert from "node:assert/strict"
import test from "node:test"

import { digestFooter, paneWindow, scrollbarCells, shouldAutoRefresh, stepDepth } from "../src/viewer-layout.mjs"
import { cellWidth, truncateCells } from "../src/text-cells.mjs"

test("footer survives actual cell truncation at common terminal widths", () => {
  for (const width of [78, 80]) {
    const visible = truncateCells(digestFooter(width, 0, 2), width)
    assert.ok(cellWidth(visible) <= width)
    for (const key of ["g rebuild", "r retry", "p/n task", "l latest", "esc close", "L2", "1-9 lvl", "m model"]) {
      assert.ok(visible.includes(key), `${key} visible at width ${width}: ${visible}`)
    }
  }
  const wide = truncateCells(digestFooter(180), 180)
  assert.ok(wide.includes("g rebuild all"))
  assert.ok(wide.includes("r retry"))
  assert.ok(wide.includes("1-9 levels"))
  assert.ok(wide.includes("esc close"))
  assert.ok(wide.includes("m model"))
  assert.ok(!wide.includes("pane"), "the digest is not a split view")
})

test("the footer never loses the close and action keys when narrow", () => {
  for (const width of [40, 50, 60, 70]) {
    const visible = truncateCells(digestFooter(width), width)
    assert.ok(cellWidth(visible) <= width)
    for (const key of ["g", "r", "p/n", "l", "esc", "m"]) {
      assert.ok(visible.includes(key), `${key} visible at width ${width}: ${visible}`)
    }
  }
})

test("the footer does not repeat scroll position as text", () => {
  for (const width of [40, 80, 180]) {
    const footer = digestFooter(width, 3, 2)
    assert.doesNotMatch(footer, /\d+\/\d+/, "no N/M text")
    assert.doesNotMatch(footer, /↑ \d/, "no textual position marker")
  }
})


test("footer never overflows its requested width", () => {
  const widths = [18, 26, 29, 30, 40, 50, 76, 78, 80, 120, 180]
  const states = [[0, 1], [4, 3], [12, 6]]
  for (const width of widths) {
    for (const [pending, depth] of states) {
      const level = Math.max(1, Math.min(6, Math.floor(depth)))
      const status = `${pending > 0 ? `${pending} queued · ` : ""}L${level}`
      const result = digestFooter(width, pending, depth)
      assert.ok(cellWidth(result) <= width, `width ${width} at ${pending} events depth ${depth}: ${result} (${cellWidth(result)} cells)`)
      assert.ok(result.startsWith(status), `status prefix at width ${width}: ${result}`)
      if (width >= 26 && pending === 0 && level === 1) {
        assert.ok(/(^|\s|·)m(\s|·| model)/.test(result), `standalone m hint at width ${width}: ${result}`)
      }
      if (width === 40 && pending === 4 && level === 3) {
        assert.ok(result.includes("m"), `m at width 40: ${result}`)
        assert.ok(result.includes("esc"), `esc at width 40: ${result}`)
      }
    }
  }
})

test("footer regression: narrow queued state does not return the overflowing tiny string", () => {
  const footer = digestFooter(40, 4, 3)
  assert.ok(cellWidth(footer) <= 40, `40 cells max: ${footer} (${cellWidth(footer)})`)
  assert.ok(footer.includes(" · m · "), `m hint survives: ${footer}`)
  assert.notEqual(footer, "4 queued · L3 · m · g · r · p/n · l · esc", `not the overflowing tiny string: ${footer}`)
})

test("footer regression: 26-cell L1 footer fits and keeps m/esc", () => {
  const footer = digestFooter(26, 0, 1)
  assert.ok(cellWidth(footer) <= 26, `26 cells max: ${footer} (${cellWidth(footer)})`)
  assert.ok(footer.includes("m"), `m survives: ${footer}`)
  assert.ok(footer.includes("esc"), `esc survives: ${footer}`)
})

test("left/right depth stepping is relative, clamped and override-free", () => {
  const table = [
    [1, 1, 2],
    [5, 1, 6],
    [9, 1, 9],
    [1, -1, 1],
    [3, -2, 1],
    [7, -1, 6],
    [0, 1, 2],
    [Number.NaN, 1, 2],
    ["4", 1, 5],
    [2, "x", 2],
  ]
  for (const [depth, delta, expected] of table) {
    assert.equal(stepDepth(depth, delta), expected, `stepDepth(${String(depth)}, ${String(delta)})`)
  }
})

test("auto-refreshes only for the latest task while the agent is running", () => {
  assert.equal(shouldAutoRefresh({ running: true, followingLatest: true }), true)
  assert.equal(shouldAutoRefresh({ running: false, followingLatest: true }), false)
  assert.equal(shouldAutoRefresh({ running: true, followingLatest: false }), false)
  assert.equal(shouldAutoRefresh(null), false)
})

test("one footer owns every hint, the depth and the queued count", () => {
  const footer = digestFooter(200, 4, 3)
  for (const hint of ["↑↓ scroll", "1-9 levels", "g rebuild all", "r retry", "esc close", "4 queued", "L3"]) {
    assert.ok(footer.includes(hint), `${hint} in the single footer: ${footer}`)
  }
  const plain = digestFooter(200)
  assert.ok(!plain.includes("queued"), "no queued count without pending events")
  assert.ok(plain.includes("L1"), "the default nesting depth is shown")
  assert.equal(footer.startsWith("4 queued · L3"), true)
})

test("the scrollbar shows the page position and hides when the outline fits", () => {
  const colors = { muted: "muted", accent: "accent" }
  const blank = scrollbarCells(0, 10, 10, colors)
  assert.equal(blank.length, 10)
  assert.ok(blank.every((cell) => cell.text === " "))

  const top = scrollbarCells(0, 10, 100, colors)
  assert.equal(top.length, 10)
  assert.equal(top[0].text, "\u2588", "thumb at the top")
  assert.equal(top[0].fg, "accent")
  assert.equal(top[5].text, "\u2502", "track below the thumb")
  assert.equal(top.filter((cell) => cell.text === "\u2588").length, 1)

  const middle = scrollbarCells(45, 10, 100, colors)
  const thumb = middle.findIndex((cell) => cell.text === "\u2588")
  assert.ok(thumb > 0 && thumb < 9, `middle thumb offset: ${thumb}`)

  const end = scrollbarCells(90, 10, 100, colors)
  assert.equal(end[9].text, "\u2588", "thumb at the bottom")
  assert.equal(end.filter((cell) => cell.text === "\u2588").length, 1)

  const bigPage = scrollbarCells(10, 10, 20, colors)
  assert.equal(bigPage.filter((cell) => cell.text === "\u2588").length, 5)
  assert.equal(bigPage[5].text, "\u2588", "the second page starts halfway down")
  assert.equal(scrollbarCells(9, 1, 100, colors).length, 1, "a one-row view still has one cell")
})

test("a pane window uses the full reclaimed height and reaches the last row", () => {
  const rows = Array.from({ length: 11 }, (_, index) => `row-${index}`)
  for (const page of [1, 6, 9]) {
    const top = paneWindow(rows, page, 0)
    assert.equal(top.page, page)
    assert.equal(top.start, 0)
    assert.equal(top.maxOffset, Math.max(0, rows.length - page))
    assert.equal(top.rows.length, Math.min(page, rows.length))

    const end = paneWindow(rows, page, Number.MAX_SAFE_INTEGER)
    assert.equal(end.start, Math.max(0, rows.length - page))
    assert.equal(end.rows.length, Math.min(page, rows.length))
    assert.equal(end.rows.at(-1), "row-10", `last row must stay reachable at page ${page}`)
  }
})

test("a pane window clamps nonsense offsets and keeps an empty list quiet", () => {
  assert.deepEqual(paneWindow(["a", "b"], 1, -5), { page: 1, maxOffset: 1, start: 0, rows: ["a"] })
  assert.deepEqual(paneWindow(["a", "b"], 0, Number.NaN), { page: 1, maxOffset: 1, start: 0, rows: ["a"] })
  assert.deepEqual(paneWindow(null, 6, 3), { page: 6, maxOffset: 0, start: 0, rows: [] })
})
