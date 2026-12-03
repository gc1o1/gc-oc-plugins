import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  MINI_GLYPHS,
  MINI_OPTIONS,
  PAIRED_CLICK_MS,
  clickHandlers,
  fetchEpoch,
  loadOptions,
  miniOptionDefaults,
  miniOptions,
  saveOptions,
  toggleSidebarOpen,
} from "../shared.js"
import { createMenuState, menuPage, menuReduce } from "../settings-menu.js"

test("sidebarOpen: expanded by default, only an explicit false collapses", () => {
  assert.equal(miniOptionDefaults().sidebarOpen, true)
  assert.equal(miniOptions(undefined).sidebarOpen, true)
  assert.equal(miniOptions({}).sidebarOpen, true)
  for (const junk of [0, 1, "no", "false", null, [], {}, true])
    assert.equal(miniOptions({ sidebarOpen: junk }).sidebarOpen, true, JSON.stringify(junk))
  assert.equal(miniOptions({ sidebarOpen: false }).sidebarOpen, false)
  // View state, not a display-menu row.
  assert.equal(MINI_OPTIONS.some((opt) => opt.id === "sidebarOpen"), false)
})

test("toggleSidebarOpen flips and preserves every other key", () => {
  const raw = {
    sidebarOpen: false,
    xAxis: "tasks",
    luma: 0.35,
    rowsPerPlot: "3",
    plotHit: "heat",
    plotOverrides: { hit: { rows: 1, glyphs: "blocks" }, cost: { rows: 4 } },
  }
  const opened = toggleSidebarOpen(raw)
  assert.equal(opened.sidebarOpen, true)
  assert.equal(opened.xAxis, "tasks")
  assert.equal(opened.luma, 0.35)
  assert.equal(opened.rowsPerPlot, 3)
  assert.equal(opened.plotHit, "heat")
  assert.deepEqual(opened.plotOverrides, { hit: { rows: 1, glyphs: "blocks" }, cost: { rows: 4 } })
  assert.equal(raw.sidebarOpen, false, "the input bag is never mutated")
  const collapsed = toggleSidebarOpen(opened)
  assert.equal(collapsed.sidebarOpen, false)
  assert.deepEqual(collapsed.plotOverrides, opened.plotOverrides)
  // Junk flips the default (expanded) to collapsed.
  assert.equal(toggleSidebarOpen({ sidebarOpen: 0 }).sidebarOpen, false)
  assert.equal(toggleSidebarOpen(undefined).sidebarOpen, false)
})

test("sidebarOpen round-trips through an isolated options file", () => {
  const dir = mkdtempSync(join(tmpdir(), "sess-stats-sidebar-"))
  try {
    const path = join(dir, "sess-stats.json")
    saveOptions({ sidebarOpen: false, luma: 0.35, plotOverrides: { hit: { rows: 1 } } }, path)
    const loaded = loadOptions(path)
    assert.equal(loaded.sidebarOpen, false)
    assert.equal(loaded.luma, 0.35)
    assert.deepEqual(loaded.plotOverrides, { hit: { rows: 1 } })
    // Junk in the file heals to expanded and is rewritten expanded.
    writeFileSync(path, JSON.stringify({ sidebarOpen: "no", luma: 0.35 }))
    assert.equal(loadOptions(path).sidebarOpen, true)
    saveOptions(loadOptions(path), path)
    assert.deepEqual(loadOptions(path), { ...miniOptionDefaults(), luma: 0.35 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// A click harness that mirrors the renderer: one element object per control,
// a mutable clock, and an action counter.
function clickHarness() {
  let now = 1000
  let hits = 0
  const selection = { isDragging: false }
  const el = { ctx: { getSelection: () => selection } }
  const handlers = clickHandlers(() => { hits++ }, () => now)
  const at = (over = {}) => ({
    button: 0,
    x: 4,
    y: 1,
    modifiers: {},
    target: el,
    currentTarget: el,
    ...over,
  })
  return {
    handlers,
    el,
    at,
    hits: () => hits,
    advance: (ms) => { now += ms },
  }
}

test("clickHandlers: a fresh primary press and release on the same cell opens", () => {
  const h = clickHarness()
  h.handlers.onMouseDown(h.at())
  h.handlers.onMouseUp(h.at())
  assert.equal(h.hits(), 1)

  // Synthetic events with no button count as primary; a missing modifiers
  // object does too.
  h.handlers.onMouseDown({ x: 4, y: 1, target: h.el, currentTarget: h.el })
  h.handlers.onMouseUp({ x: 4, y: 1, target: h.el, currentTarget: h.el })
  assert.equal(h.hits(), 2)
})

test("clickHandlers: drag, move, unpaired or non-primary releases are inert", () => {
  const h = clickHarness()

  // The regression: press config, a text-selection drag, then a release
  // exactly over config -- mouseout may never fire, but the drag cancels.
  h.handlers.onMouseDown(h.at())
  h.handlers.onMouseDrag(h.at({ x: 12, y: 4 }))
  h.handlers.onMouseUp(h.at())
  assert.equal(h.hits(), 0, "drag then release on the same cell must not fire")

  // A dragEnd without a drag also invalidates.
  h.handlers.onMouseDown(h.at())
  h.handlers.onMouseDragEnd(h.at())
  h.handlers.onMouseUp(h.at())
  assert.equal(h.hits(), 0)

  // Press then release on a different cell.
  h.handlers.onMouseDown(h.at({ x: 4, y: 1 }))
  h.handlers.onMouseUp(h.at({ x: 5, y: 1 }))
  assert.equal(h.hits(), 0)

  // A release without a preceding down on this control.
  h.handlers.onMouseUp(h.at())
  assert.equal(h.hits(), 0)

  // Right button and each modifier are not a primary click.
  for (const over of [{ button: 2 }, { modifiers: { ctrl: true } }, { modifiers: { shift: true } }, { modifiers: { alt: true } }]) {
    h.handlers.onMouseDown(h.at(over))
    h.handlers.onMouseUp(h.at(over))
  }
  assert.equal(h.hits(), 0)

  // Mouseout of the element cancels; a child's mouseout (target differs)
  // does not, because the pointer is still inside the control.
  h.handlers.onMouseDown(h.at())
  h.handlers.onMouseOut({ target: { child: true }, currentTarget: h.el })
  h.handlers.onMouseUp(h.at())
  assert.equal(h.hits(), 1, "a child mouseout keeps the press")
  h.handlers.onMouseDown(h.at())
  h.handlers.onMouseOut({ target: h.el, currentTarget: h.el })
  h.handlers.onMouseUp(h.at())
  assert.equal(h.hits(), 1, "the element's own mouseout cancels")

  // A fresh click still works after all the inert sequences.
  h.handlers.onMouseDown(h.at())
  h.handlers.onMouseUp(h.at())
  assert.equal(h.hits(), 2)
})

test("clickHandlers: each control only sees its own press", () => {
  const config = clickHarness()
  const full = clickHarness()
  config.handlers.onMouseDown(config.at())
  full.handlers.onMouseUp(full.at())
  assert.equal(full.hits(), 0, "a release on another control is inert there")
  config.handlers.onMouseUp(config.at())
  assert.equal(config.hits(), 1, "the original control still completes its click")
})

test("clickHandlers: a gap element with no handler can never leave a stale press", () => {
  const title = clickHarness()
  // A non-text gap control is not wired at all (there is no handler inventory
  // entry for it): its down/drag/up are unreachable, so no press is recorded
  // anywhere.  This is the layout invariant the single title text enforces.
  const gap = {}
  assert.equal(gap.onMouseDown, undefined)
  assert.equal(gap.onMouseUp, undefined)
  assert.equal(gap.onMouseDrag, undefined)
  // A later release on the title text has no press to pair with.
  title.handlers.onMouseUp(title.at())
  assert.equal(title.hits(), 0, "an unpaired release must not toggle")
  // A real text press+release still works.
  title.handlers.onMouseDown(title.at())
  title.handlers.onMouseUp(title.at())
  assert.equal(title.hits(), 1)
})

test("clickHandlers: stale or backwards-clock presses are inert", () => {
  const h = clickHarness()
  h.handlers.onMouseDown(h.at())
  h.advance(PAIRED_CLICK_MS + 1)
  h.handlers.onMouseUp(h.at())
  assert.equal(h.hits(), 0)

  h.handlers.onMouseDown(h.at())
  h.advance(-1)
  h.handlers.onMouseUp(h.at())
  assert.equal(h.hits(), 0)

  // Exactly at the window's edge is still fresh.
  h.handlers.onMouseDown(h.at())
  h.advance(PAIRED_CLICK_MS)
  h.handlers.onMouseUp(h.at())
  assert.equal(h.hits(), 1)
})

test("clickHandlers: an already-dragging selection must be the same live selection", () => {
  let selection = { isDragging: true }
  let hits = 0
  const el = { ctx: { getSelection: () => selection } }
  const handlers = clickHandlers(() => { hits++ }, () => 1000)
  const at = (over = {}) => ({ button: 0, x: 2, y: 0, modifiers: {}, target: el, currentTarget: el, ...over })

  // Same selection object, still dragging at up: a click.
  handlers.onMouseDown(at())
  handlers.onMouseUp(at())
  assert.equal(hits, 1)

  // Replaced by a different selection between down and up: inert.
  selection = { isDragging: true }
  handlers.onMouseDown(at())
  selection = { isDragging: true }
  handlers.onMouseUp(at())
  assert.equal(hits, 1)

  // Same object but the drag ended before up: inert.
  selection = { isDragging: true }
  handlers.onMouseDown(at())
  selection.isDragging = false
  handlers.onMouseUp(at())
  assert.equal(hits, 1)

  // A selection that was not dragging at down is an ordinary click.
  handlers.onMouseDown(at())
  handlers.onMouseUp(at())
  assert.equal(hits, 2)
})

test("fetchEpoch: collapse invalidates an in-flight response before re-expansion", () => {
  const gate = fetchEpoch()
  const oldEpoch = gate.begin()
  gate.cancel()                   // collapse: the open request is superseded
  const freshEpoch = gate.begin() // expand: the new request claims a new epoch
  assert.equal(gate.current(oldEpoch), false)
  assert.equal(gate.current(freshEpoch), true)
  // A newer request supersedes an older one even without a collapse.
  const a = gate.begin()
  const b = gate.begin()
  assert.equal(gate.current(a), false)
  assert.equal(gate.current(b), true)
  // Another collapse invalidates the newest too; epoch 0 is never current.
  gate.cancel()
  assert.equal(gate.current(b), false)
  assert.equal(gate.current(0), false)
})

test("fetchEpoch: an out-of-order collapse/expand response writes nothing and arms no timer", async () => {
  const gate = fetchEpoch()
  const rows = []
  let timers = 0
  // Mirrors fetchMini: an await separates begin() from the write and the
  // single poll-timer arming, both behind the current(epoch) guard.
  const fetch = async (epoch, value) => {
    await Promise.resolve()
    if (!gate.current(epoch)) return
    rows.push(value)
    timers += 1
  }
  const old = gate.begin()    // request in flight while the sidebar is open
  gate.cancel()               // collapse: cancels that request
  const fresh = gate.begin()  // re-expand: a fresh request starts
  await fetch(old, "stale")
  assert.deepEqual(rows, [])
  assert.equal(timers, 0, "no stale poll timer was armed")
  await fetch(fresh, "fresh")
  assert.deepEqual(rows, ["fresh"])
  assert.equal(timers, 1, "exactly one poll timer survives")
})

test("settings menu: reset all preserves the sidebar collapse state", () => {
  const resetAll = (options) => {
    let state = createMenuState()
    const rows = menuPage(state, options).rows
    const i = rows.findIndex((row) => row.action === "reset")
    assert.ok(i >= 0, "reset all action")
    state = menuReduce({ ...state, cursor: i }, "enter", options).state
    const confirm = menuPage(state, options).rows
    const j = confirm.findIndex((row) => row.action === "reset")
    assert.ok(j >= 0, "Reset all on the confirmation page")
    return menuReduce({ ...state, cursor: j }, "enter", options)
  }
  for (const sidebarOpen of [false, true]) {
    const start = miniOptions({ sidebarOpen, luma: 0.35, plotHit: "heat", plotOverrides: { hit: { rows: 2 } } })
    const out = resetAll(start)
    assert.equal(out.changed, true)
    assert.equal(out.options.sidebarOpen, sidebarOpen, `reset-all keeps sidebarOpen=${sidebarOpen}`)
    assert.equal(out.options.luma, miniOptionDefaults().luma)
    assert.equal(out.options.plotHit, "bar")
    assert.deepEqual(out.options.plotOverrides, {})
  }

  // An ordinary per-row reset restores only that row and leaves view state
  // untouched.
  const start = miniOptions({ sidebarOpen: false, luma: 0.35 })
  let state = createMenuState()
  const rootRows = menuPage(state, start).rows
  const shared = rootRows.findIndex((row) => row.page === "shared")
  state = menuReduce({ ...state, cursor: shared }, "enter", start).state
  const row = menuPage(state, start).rows.findIndex((r) => r.opt?.id === "luma")
  const out = menuReduce({ ...state, cursor: row }, "reset", start)
  assert.equal(out.options.luma, 0.5)
  assert.equal(out.options.sidebarOpen, false)
})

test("sidebar mini source: header controls, stale-press guards and fetch epochs", () => {
  const source = readFileSync(new URL("../tui.js", import.meta.url), "utf8")
  // Header: bold title plus the two underlined chips.
  assert.match(source, /h\("b", \{\}, "Stats"\)/)
  assert.match(source, /"config"/)
  assert.match(source, /"full"/)
  assert.match(source, /underline: true/)
  // Every target uses the shared completed-click helper (fresh primary press,
  // same cell, no drag), and the chips route to the existing panel helpers.
  assert.match(source, /\.\.\.clickHandlers\(toggleSidebar\)/)
  assert.match(source, /\.\.\.clickHandlers\(\(\) => later\(openMiniMenu\)\)/)
  assert.match(source, /\.\.\.clickHandlers\(\(\) => later\(openPanel\)\)/)
  assert.doesNotMatch(source, /pressHandlers|pairedRelease|headerPress/)
  // Collapse is persisted through the shared toggle helper and invalidates
  // the in-flight fetch epoch.
  assert.match(source, /toggleSidebarOpen\(miniOpts\(\)\)/)
  assert.match(source, /saveOptions\(next\)[\s\S]{0,200}setMiniOpts\(next\)/)
  assert.match(source, /if \(!next\.sidebarOpen\) \{[\s\S]{0,160}fetchGate\.cancel\(\)/)
  // Every fetch claims an epoch and checks it before writing or arming a
  // timer; rows/tip ride behind the expanded gate.
  assert.match(source, /const fetchGate = fetchEpoch\(\)/)
  assert.match(source, /const epoch = fetchGate\.begin\(\)/)
  assert.match(source, /!fetchGate\.current\(epoch\)/)
  assert.match(source, /when: \(\) => expanded\(\) && rows\(\)\.length > 0/)
  assert.match(source, /if \(!miniOpts\(\)\.sidebarOpen\) return/)
  assert.match(source, /void miniOpts\(\)\s*\n\s*void zoom\(\)\s*\n\s*void fetchMini\(\)/)
})

test("header layout: title and disclosure are one text node, the only click targets", () => {
  const source = readFileSync(new URL("../tui.js", import.meta.url), "utf8")
  // Exactly three handler-bearing elements: the title text and the two chips.
  const sites = [...source.matchAll(/\.\.\.clickHandlers\(/g)]
  assert.equal(sites.length, 3, "title text + config + full")
  for (const site of sites) {
    const open = source.lastIndexOf("h(", site.index)
    assert.match(source.slice(open, site.index), /^h\(\s*"text",/,
      "clickHandlers must sit on a text renderable")
  }
  // The disclosure glyph and bold title are ONE text node: a press between
  // them is a text-origin press (drag/up delivered), never a press on a
  // non-selectable title container or gap.
  const title = source.match(/h\(\s*"text",\s*\{\s*\.\.\.clickHandlers\(toggleSidebar\)[\s\S]{0,600}?h\("b", \{\}, "Stats"\)/)
  assert.ok(title, "one text node holds the disclosure and bold Stats")
  // The ASCII glyphs come from the shared table: `v` expanded, `>` collapsed.
  assert.match(title[0], /MINI_GLYPHS\.open/)
  assert.match(title[0], /MINI_GLYPHS\.closed/)
  // No box (title container, spacer or gap) is a click target.
  assert.doesNotMatch(source, /h\(\s*"box",\s*\{\s*\.\.\.clickHandlers/)
  assert.doesNotMatch(source, /flexGrow: 1, minWidth: 0, \.\.\.clickHandlers/)
})

test("mini disclosure glyphs: plain ASCII v / > for the sidebar title", () => {
  assert.deepEqual(MINI_GLYPHS, { open: "v", closed: ">" })
  for (const [name, glyph] of Object.entries(MINI_GLYPHS)) {
    assert.match(glyph, /^[\x20-\x7e]$/, `${name} must be one printable ASCII column`)
  }
})

test("settings menu source: reset-all keeps the sidebar view state", () => {
  const source = readFileSync(new URL("../settings-menu.js", import.meta.url), "utf8")
  assert.match(source, /options: \{ \.\.\.miniOptionDefaults\(\), sidebarOpen: o\.sidebarOpen !== false \}/)
})

test("sidebar mini source: plot rows are click-inert, hover and wheel stay", () => {
  const source = readFileSync(new URL("../tui.js", import.meta.url), "utf8")
  const start = source.indexOf("// ---- the sidebar mini")
  const end = source.indexOf("// The panel contribution")
  assert.ok(start >= 0 && end > start, "the mini section is delimited")
  const mini = source.slice(start, end)
  // No click or double-click behavior on the plots (or anywhere in the
  // mini): a left or right click must be inert.  The header chips are the
  // only ways in.
  assert.doesNotMatch(mini, /onMouseUp|onClick/)
  assert.doesNotMatch(mini, /\bfire\s*\(|lastFireAt|clickTimer|lastClick|axisNote/)
  // Hover tips and the wheel zoom are still wired on every plot row.
  assert.match(mini, /onMouseOver: trackHover/)
  assert.match(mini, /onMouseMove: trackHover/)
  assert.match(mini, /onMouseOut: \(\) => setHover\(null\)/)
  assert.match(mini, /onMouseScroll: \(event\) => \{/)
  assert.match(mini, /const next = Math\.max\(-8, Math\.min\(8, zoom\(\)/)
  // The header chips still open the menu and the full panel.
  assert.match(mini, /\.\.\.clickHandlers\(\(\) => later\(openMiniMenu\)\)/)
  assert.match(mini, /\.\.\.clickHandlers\(\(\) => later\(openPanel\)\)/)
  // The full-screen panel keeps its own axis flip: only the mini lost it.
  assert.match(source, /onMouseUp: \(event\) => \{[\s\S]{0,160}isDoubleClick\(row\.plot\)/)
  assert.match(source, /if \(!leftClick\(event\) \|\| !isDoubleClick\(row\.plot\)\) return/)
})
