import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  MINI_OPTIONS,
  loadOptions,
  miniOptionDefaults,
  miniOptions,
  miniRowCount,
  plotSettings,
  saveOptions,
} from "../shared.js"
import {
  PLOT_ROWS,
  createMenuState,
  effectivePlot,
  menuFrame,
  menuGeometry,
  menuHints,
  menuPage,
  menuReduce,
  menuRowSpans,
  menuSpansText,
  menuView,
  plotSummary,
} from "../settings-menu.js"

const def = () => miniOptions()

// Open one of the root pages (or a plot detail / the reset confirmation) by
// walking the real reducer, so the tests exercise the same navigation the
// TUI keys do.
function openPage(page, options = def()) {
  let state = createMenuState()
  if (page === "root") return state
  const rootRows = menuPage(state, options).rows
  if (page === "shared" || page === "sidebar" || page === "plots") {
    const i = rootRows.findIndex((row) => row.page === page)
    assert.ok(i >= 0, `root page ${page}`)
    return menuReduce({ ...state, cursor: i }, "enter", options).state
  }
  if (page === "confirm") {
    const i = rootRows.findIndex((row) => row.action === "reset")
    assert.ok(i >= 0, "reset all action")
    return menuReduce({ ...state, cursor: i }, "enter", options).state
  }
  if (page.startsWith("plot:")) {
    const key = page.slice("plot:".length)
    state = openPage("plots", options)
    const i = menuPage(state, options).rows.findIndex((row) => row.key === key)
    assert.ok(i >= 0, `plot ${key}`)
    return menuReduce({ ...state, cursor: i }, "enter", options).state
  }
  throw new Error(`unknown page ${page}`)
}

// Put the cursor on a row matching `pick` (by kind, id, field or label).
function select(state, options, pick) {
  const rows = menuPage(state, options).rows
  const i = rows.findIndex((row) =>
    typeof pick === "string"
      ? row.kind === pick || row.label === pick || row.opt?.id === pick || row.field === pick
      : pick(row))
  assert.ok(i >= 0, `row ${String(pick)} on ${state.page}`)
  return { ...state, cursor: i }
}

// Apply one key action, keeping the latest option bag; returns both.
function key(state, action, options) {
  const result = menuReduce(state, action, options)
  return { state: result.state, options: result.options ?? options, result }
}

function pageIds(page, options) {
  return menuPage(page, options).rows.filter((row) => row.kind === "option").map((row) => row.opt.id)
}

test("settings menu: root pages expose every existing knob exactly once", () => {
  const options = def()
  const rootRows = menuPage(createMenuState(), options).rows
  assert.deepEqual(rootRows.map((row) => row.page ?? row.action), ["shared", "sidebar", "plots", "reset"])
  assert.deepEqual(rootRows.map((row) => row.label), ["Shared", "Sidebar", "Plots", "Reset all"])

  const sharedIds = pageIds(openPage("shared", options), options)
  assert.deepEqual(sharedIds, MINI_OPTIONS.filter((opt) => opt.scope === "both").map((opt) => opt.id))

  const styleIds = new Set(PLOT_ROWS.filter((plot) => plot.option).map((plot) => plot.option))
  const sidebarIds = pageIds(openPage("sidebar", options), options)
  assert.deepEqual(sidebarIds, MINI_OPTIONS.filter((opt) => opt.scope === "sidebar" && !styleIds.has(opt.id)).map((opt) => opt.id))

  // Style is now edited on each plot's detail page, once per metric; every
  // MINI_OPTIONS row is reachable somewhere in Shared/Sidebar/Plots.
  const detailStyleIds = PLOT_ROWS.map((plot) =>
    menuPage(openPage(`plot:${plot.key}`, options), options).rows.find((row) => row.kind === "style" || row.kind === "info"))
  assert.equal(detailStyleIds.filter(Boolean).length, 6)

  const reachable = new Set([...sharedIds, ...sidebarIds, ...styleIds])
  assert.deepEqual([...reachable].sort(), MINI_OPTIONS.map((opt) => opt.id).sort())
  assert.equal(new Set(MINI_OPTIONS.map((opt) => opt.id)).size, MINI_OPTIONS.length)
})

test("settings menu: Shared edits one history channel and one style, not the legacy rows", () => {
  let options = def()
  let state = openPage("shared", options)
  const ids = pageIds(state, options)
  assert.ok(ids.includes("historyBy"), "Shared shows the history-by row")
  assert.ok(ids.includes("historyStyle"), "Shared shows the history-style row")
  assert.ok(!ids.includes("modelColor"), "the legacy model row is gone")
  assert.ok(!ids.includes("agentColor"), "the legacy agent row is gone")
  const by = menuPage(state, options).rows.find((r) => r.opt?.id === "historyBy")
  assert.equal(by.label, "history by")
  assert.deepEqual(by.opt.values, ["model", "agent"])
  assert.deepEqual(by.opt.labels, ["model", "agent"])
  assert.equal(by.value, "model")
  const style = menuPage(state, options).rows.find((r) => r.opt?.id === "historyStyle")
  assert.equal(style.label, "history style")
  assert.deepEqual(style.opt.values, ["bar", "strip", "off"])
  assert.deepEqual(style.opt.labels, ["bar foreground", "strip row", "off"])
  assert.equal(style.value, "bar foreground")
  assert.equal(options.historyBy, "model")
  assert.equal(options.historyStyle, "bar")
  // The palette/bar-tint rows still speak about the active history channel.
  const labels = Object.fromEntries(MINI_OPTIONS.map((opt) => [opt.id, opt.label]))
  assert.equal(labels.modelPalette, "history palette")
  assert.equal(labels.barTint, "bar color (no history)")

  // Right cycles the channel model -> agent -> model and saves each state.
  state = select(state, options, "historyBy")
  const seenBy = []
  for (let i = 0; i < 3; i++) {
    ;({ state, options } = key(state, "right", options))
    seenBy.push(options.historyBy)
    assert.equal(options.historyStyle, "bar", "the style is independent")
  }
  assert.deepEqual(seenBy, ["agent", "model", "agent"])
  state = select(state, options, "historyBy")
  ;({ state, options } = key(state, "reset", options))
  assert.equal(options.historyBy, "model")

  // Right cycles the style bar -> strip -> off -> bar; the channel stays put.
  state = select(state, options, "historyStyle")
  const seenStyle = []
  for (let i = 0; i < 4; i++) {
    ;({ state, options } = key(state, "right", options))
    seenStyle.push(options.historyStyle)
    assert.equal(options.historyBy, "model", "the channel is independent")
  }
  assert.deepEqual(seenStyle, ["strip", "off", "bar", "strip"])
  state = select(state, options, "historyStyle")
  ;({ state, options } = key(state, "reset", options))
  assert.equal(options.historyStyle, "bar")

  // Both rows are shared, never copied into the per-plot detail pages.
  for (const id of ["historyBy", "historyStyle", "modelColor", "agentColor"])
    assert.ok(!pageIds(openPage("plot:cost", options), options).includes(id), id)

  const dir = mkdtempSync(join(tmpdir(), "sess-stats-history-"))
  try {
    const path = join(dir, "sess-stats.json")
    saveOptions({ ...options, historyBy: "agent", historyStyle: "strip" }, path)
    const loaded = loadOptions(path)
    assert.equal(loaded.historyBy, "agent")
    assert.equal(loaded.historyStyle, "strip")
    assert.equal("modelColor" in loaded, false)
    assert.equal("agentColor" in loaded, false)
    // An old config still loads into the new pair.
    saveOptions({ modelColor: "bar", agentColor: "bar" }, path)
    const migrated = loadOptions(path)
    assert.equal(migrated.historyBy, "agent")
    assert.equal(migrated.historyStyle, "bar")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("settings menu: navigation opens pages, backs to the parent and closes only at root", () => {
  const options = def()
  let state = openPage("plots", options)
  assert.equal(state.page, "plots")
  assert.equal(menuPage(state, options).title, "Plots")

  const before = { ...state }
  state = key(state, "down", options).state
  assert.equal(state.cursor, before.cursor + 1)

  state = key(state, "enter", options).state
  assert.equal(state.page, "plot:subagent")
  assert.deepEqual(menuPage(state, options).breadcrumb, ["Display options", "Plots", "Subagent cost"])

  state = key(state, "back", options).state
  assert.equal(state.page, "plots")
  assert.equal(state.cursor, before.cursor + 1, "back restores the parent cursor")

  state = key(state, "back", options).state
  assert.equal(state.page, "root")
  assert.equal(state.cursor, 2, "root remembers the Plots row")
  assert.equal(key(state, "back", options).result.close, true)

  assert.equal(createMenuState().page, "root")
  assert.equal(menuPage(createMenuState(), options).title, "Display options")
  assert.match(menuHints(createMenuState()).hints, /enter open/)
  assert.match(menuHints(openPage("plots", options)).hints, /enter open/)
  assert.match(menuHints(openPage("plot:hit", options)).hints, /r reset/)
  assert.match(menuHints(openPage("confirm", options)).hints, /esc cancel/)
})

test("settings menu: plots page lists all six plots with compact style/height summaries", () => {
  const options = miniOptions({ plotHit: "heat", plotOverrides: { cost: { rows: 4 } } })
  const page = menuPage(openPage("plots", options), options)
  assert.deepEqual(page.rows.map((row) => row.kind), PLOT_ROWS.map(() => "plot"))
  assert.deepEqual(page.rows.map((row) => row.label),
    ["Cost", "Subagent cost", "Context", "Tokens/sec", "Cache rate", "Duration"])
  assert.equal(page.rows[0].value, "bar \u00b7 4 rows \u00b7 custom")
  assert.equal(page.rows[2].value, "bar \u00b7 2 rows")
  assert.equal(page.rows[4].value, "heat row \u00b7 1 row")
  assert.ok(page.notes.some((note) => /shown only when Shared > subagent cost/.test(note)))

  const cost = menuPage(openPage("plot:cost", options), options)
  assert.deepEqual(cost.rows.map((row) => row.kind), ["style", "height", "glyphs", "shade"])
  assert.equal(cost.rows[0].value, "bar")
  assert.equal(cost.rows[1].value, "4 rows")
  const hit = menuPage(openPage("plot:hit", options), options)
  assert.equal(hit.rows[0].value, "heat row")
  assert.equal(hit.rows[1].value, "Inherit \u2192 1 row (heat)")
  assert.ok(hit.notes.some((note) => /ignores Height and Value shading/.test(note)))

  const sub = menuPage(openPage("plot:subagent", options), options)
  assert.deepEqual(sub.rows.map((row) => row.kind), ["info", "height", "glyphs", "shade"])
  assert.match(sub.rows[0].value, /inherits Cost \(bar\)/)
})

test("settings menu: cache-rate height/glyph/shade edits affect only that plot and reset field by field", () => {
  let options = def()
  assert.equal(miniRowCount(options), 10)
  let state = openPage("plot:hit", options)

  state = select(state, options, "height")
  ;({ state, options } = key(state, "right", options))
  assert.equal(options.plotOverrides.hit.rows, 1)

  state = select(state, options, "glyphs")
  ;({ state, options } = key(state, "right", options))
  assert.equal(options.plotOverrides.hit.glyphs, "braille")
  ;({ state, options } = key(state, "right", options))
  assert.equal(options.plotOverrides.hit.glyphs, "blocks")

  state = select(state, options, "shade")
  ;({ state, options } = key(state, "right", options))
  assert.equal(options.plotOverrides.hit.shade, true)
  ;({ state, options } = key(state, "right", options))
  assert.equal(options.plotOverrides.hit.shade, false)

  assert.deepEqual(options.plotOverrides,
    { hit: { rows: 1, glyphs: "blocks", shade: false } })
  assert.equal(effectivePlot(options, "hit").rows, 1)
  assert.equal(miniRowCount(options), 9, "one row less: only the cache plot changed")
  for (const key of ["cost", "context", "tps", "duration"]) {
    assert.equal(plotSettings(options, key, options[`plot${key[0].toUpperCase()}${key.slice(1)}`]).rows, 2)
  }

  state = select(state, options, "height")
  ;({ state, options } = key(state, "reset", options))
  assert.deepEqual(options.plotOverrides, { hit: { glyphs: "blocks", shade: false } })
  assert.equal(effectivePlot(options, "hit").rows, 2)

  state = select(state, options, "glyphs")
  ;({ state, options } = key(state, "reset", options))
  assert.deepEqual(options.plotOverrides, { hit: { shade: false } })

  state = select(state, options, "shade")
  ;({ state, options } = key(state, "reset", options))
  assert.deepEqual(options.plotOverrides, {}, "empty entry is removed")
  assert.equal(miniRowCount(options), 10)
})

test("settings menu: resetting one plot keeps other plots' override entries", () => {
  let options = miniOptions({ plotOverrides: { cost: { rows: 3 }, hit: { glyphs: "blocks", shade: false } } })
  let state = openPage("plot:hit", options)
  state = select(state, options, "shade")
  ;({ state, options } = key(state, "reset", options))
  assert.deepEqual(options.plotOverrides, { cost: { rows: 3 }, hit: { glyphs: "blocks" } })
  state = select(state, options, "glyphs")
  ;({ state, options } = key(state, "reset", options))
  assert.deepEqual(options.plotOverrides, { cost: { rows: 3 } })
})

test("settings menu: style changes keep every stored override", () => {
  let options = miniOptions({ plotHit: "bar", plotOverrides: { hit: { rows: 1, glyphs: "blocks", shade: false } } })
  let state = select(openPage("plot:hit", options), options, "style")
  for (const expected of ["heat", "off", "bar"]) {
    ;({ state, options } = key(state, "right", options))
    assert.equal(options.plotHit, expected)
    assert.deepEqual(options.plotOverrides, { hit: { rows: 1, glyphs: "blocks", shade: false } })
  }
  // A style reset restores the enum default without touching overrides.
  options = miniOptions({ ...options, plotHit: "heat" })
  state = select(state, options, "style")
  ;({ state, options } = key(state, "reset", options))
  assert.equal(options.plotHit, "bar")
  assert.deepEqual(options.plotOverrides, { hit: { rows: 1, glyphs: "blocks", shade: false } })
})

test("settings menu: ordinary settings reset to their defaults", () => {
  let options = miniOptions({ background: "gray", luma: 0.8 })
  let state = select(openPage("shared", options), options, "background")
  assert.equal(menuPage(state, options).rows.find((row) => row.opt?.id === "background").value, "grayscale")
  ;({ state, options } = key(state, "reset", options))
  assert.equal(options.background, "none")
  assert.equal(options.luma, 0.8, "other settings survive")

  state = select(openPage("shared", options), options, "luma")
  ;({ state, options } = key(state, "left", options))
  assert.equal(options.luma, 0.75)
  ;({ state, options } = key(state, "reset", options))
  assert.equal(options.luma, 0.5)
})

test("settings menu: reset-all requires confirmation, Cancel first and Escape cancels", () => {
  const start = miniOptions({ plotHit: "heat", plotOverrides: { hit: { rows: 2 }, cost: { rows: 4 } } })
  let state = openPage("confirm", start)
  const page = menuPage(state, start)
  assert.deepEqual(page.rows.map((row) => row.label), ["Cancel", "Reset all"])
  assert.equal(state.cursor, 0, "Cancel is the initial/default choice")
  assert.match(page.description.join(" "), /clears all per-plot overrides/)

  let out = menuReduce(state, "enter", start)
  assert.equal(out.state.page, "root")
  assert.equal(out.options, undefined, "Cancel changes nothing")
  assert.equal(out.changed, undefined)

  out = menuReduce(state, "back", start)
  assert.equal(out.state.page, "root")
  assert.equal(out.options, undefined)

  state = select(state, start, "Reset all")
  out = menuReduce(state, "enter", start)
  assert.equal(out.changed, true)
  assert.equal(out.options.plotOverrides && Object.keys(out.options.plotOverrides).length, 0)
  assert.deepEqual(out.options, miniOptionDefaults())
  assert.equal(out.options.plotHit, "bar")
  assert.equal(out.state.page, "root")
  assert.deepEqual(out.state.stack, [])
  assert.match(out.notice, /reset all/)
})

test("settings menu: subagent uses the whole-entry Cost fallback and never fakes per-field inheritance", () => {
  const costOverride = { rows: 4, glyphs: "blocks", shade: false }
  let options = miniOptions({ plotOverrides: { cost: costOverride } })
  let sub = effectivePlot(options, "subagent")
  assert.equal(sub.style, "bar")
  assert.equal(sub.rows, 4)
  assert.equal(sub.glyphs, "blocks")
  assert.equal(sub.shade, false)
  assert.equal(sub.fallback, true)
  assert.match(plotSummary(options, "subagent"), /bar \u00b7 4 rows/)

  let state = openPage("plot:subagent", options)
  let page = menuPage(state, options)
  assert.ok(page.notes.some((note) => /Inherits Cost when no Subagent overrides/.test(note)))
  // The read-only style row opens the Cost detail rather than editing.
  state = select(state, options, "info")
  const opened = menuReduce(state, "enter", options)
  assert.equal(opened.state.page, "plot:cost")
  assert.equal(opened.options, undefined)

  // A partial SUBAGENT entry replaces the whole Cost entry, exactly like
  // shared.js plotSettings: unset rows fall back to Shared, not to Cost.
  options = miniOptions({ ...options, plotOverrides: { cost: costOverride, subagent: { glyphs: "braille" } } })
  sub = effectivePlot(options, "subagent")
  assert.equal(sub.fallback, false)
  assert.equal(sub.rows, options.rowsPerPlot)
  assert.equal(sub.glyphs, "braille")
  assert.equal(sub.shade, true)
  page = menuPage(openPage("plot:subagent", options), options)
  assert.equal(page.rows.find((row) => row.field === "rows").value, "Inherit \u2192 2 rows")
  assert.ok(page.notes.some((note) => /Own overrides replace Cost's whole entry/.test(note)))
  assert.ok(!page.notes.some((note) => /Inherits Cost when no Subagent overrides/.test(note)))

  // Clearing the last own field drops the entry and restores the fallback.
  state = select(openPage("plot:subagent", options), options, "glyphs")
  ;({ state, options } = key(state, "reset", options))
  assert.deepEqual(options.plotOverrides, { cost: costOverride })
  assert.equal(effectivePlot(options, "subagent").rows, 4)
  assert.equal(effectivePlot(options, "subagent").fallback, true)

  // Setting a subagent height creates its own entry (and stops fallback);
  // resetting that field restores the Cost fallback.
  state = select(openPage("plot:subagent", options), options, "height")
  ;({ state, options } = key(state, "right", options))
  assert.equal(options.plotOverrides.subagent.rows, 1)
  assert.equal(effectivePlot(options, "subagent").rows, 1)
  ;({ state, options } = key(state, "reset", options))
  assert.deepEqual(options.plotOverrides, { cost: costOverride })
})

test("settings menu: short panels keep the selected row visible and rows stay width-safe", () => {
  let options = def()
  let state = openPage("shared", options)
  state = select(state, options, "glyphs") // last Shared row
  const view = menuView(state, options, 3)
  const selected = view.lines.find((line) => line.type === "row" && line.actionIndex === state.cursor)
  assert.ok(selected, "selected row is inside a three-line window")
  assert.equal(view.before, true, "earlier rows are indicated")
  assert.ok(view.lines.length <= 3)

  state = openPage("plot:hit", options)
  state = select(state, options, "shade")
  const tight = menuView(state, options, 2)
  assert.ok(tight.lines.some((line) => line.type === "row" && line.actionIndex === state.cursor))
  assert.equal(tight.before, true)

  // A narrow panel truncates instead of wrapping; values align in a wide one.
  const plotsView = menuView(openPage("plots", options), options, 20)
  for (const row of plotsView.page.rows) {
    const text = menuSpansText(menuRowSpans(row, 14, plotsView.labelWidth, true, plotsView.valueWidth))
    assert.ok(text.length <= 14, `row fits 14 columns: ${JSON.stringify(text)}`)
    assert.ok(text.includes("\u2026"), "a clipped row carries the ellipsis")
  }
  const sharedView = menuView(openPage("shared", options), options, 20)
  const valueColumn = (spans) => spans.slice(0, -1).reduce((n, span) => n + span.text.length, 0)
  const columns = new Set(sharedView.page.rows.map((row) =>
    valueColumn(menuRowSpans(row, 60, sharedView.labelWidth, false, sharedView.valueWidth))))
  assert.equal(columns.size, 1, "every value starts in the same column despite different value lengths")
  assert.ok(menuSpansText(menuRowSpans(plotsView.page.rows[0], 60, plotsView.labelWidth, true, plotsView.valueWidth)).startsWith("\u25b8 "))
})

// The exact lines the TUI mounts for a menuFrame (row spans flatten to the
// same text the spans paint).
function frameLines(frame) {
  return [
    frame.header,
    frame.description,
    ...frame.lines.map((line) => line.type === "row" ? menuSpansText(line.spans) : line.text),
    frame.footer,
  ]
}

test("settings menu: a 30x12 host panel keeps the last Shared row visible with width-safe lines", () => {
  const options = def()
  let state = openPage("shared", options)
  state = select(state, options, "glyphs") // last Shared row
  // The chart canvas is clamped to 36x16.  Passing that as the fallback proves
  // the frame prefers the RAW host panel, not the chart signals that caused
  // the selected row to sit below a 12-row viewport.
  const frame = menuFrame(state, options,
    { width: 30, height: 12 }, { width: 36, height: 16 })
  assert.deepEqual(frame.geometry, { width: 30, capacity: 9 })
  assert.equal(frame.view.capacity, 9, "host height minus header/description/footer")

  const selected = frame.lines.find((line) => line.type === "row" && line.actionIndex === state.cursor)
  assert.ok(selected, "selected row is inside the visible page window")
  assert.ok(frame.view.before, "earlier rows carry the up indicator")
  assert.ok(menuSpansText(selected.spans).startsWith("\u25b8 "), "selected marker on that row")

  // header + description + nine page lines + footer exactly fill 12 rows.
  const rendered = frameLines(frame)
  assert.equal(rendered.length, 12)
  for (const line of rendered)
    assert.ok(line.length <= 30, `line fits 30 columns: ${JSON.stringify(line)}`)
  assert.ok(rendered.includes(menuSpansText(selected.spans)))
  assert.ok(frame.footer.endsWith("\u2026"), "the long hint line is clipped, not wrapped")

  // A transient notice shares the footer's one row instead of adding another.
  const noticed = menuFrame(state, options, { width: 30, height: 12 }, {}, "saved")
  assert.equal(frameLines(noticed).length, 12)
  assert.ok(noticed.footer.startsWith("saved \u00b7 "))
  assert.ok(noticed.footer.length <= 30)
})

test("settings menu: menu geometry follows host resizes and falls back to the chart budget", () => {
  const options = def()
  let state = select(openPage("shared", options), options, "glyphs")
  for (const [w, h] of [[30, 12], [80, 24], [20, 6]]) {
    const frame = menuFrame(state, options,
      { width: w, height: h }, { width: 36, height: 16 })
    assert.deepEqual(frame.geometry, { width: w, capacity: Math.max(1, h - 3) },
      `raw host ${w}x${h} wins over the chart floor`)
    assert.ok(frame.lines.some((line) => line.type === "row" && line.actionIndex === state.cursor),
      `selected row visible after resize to ${w}x${h}`)
    const rendered = frameLines(frame)
    assert.ok(rendered.length <= h, `frame fits ${h} rows, got ${rendered.length}`)
    for (const line of rendered)
      assert.ok(line.length <= w, `line fits ${w} columns: ${JSON.stringify(line)}`)
  }

  // No measured host panel yet: the old measured-chart budget (height - the
  // two menu lines above the page) keeps the first paint unchanged.
  assert.deepEqual(menuGeometry({}, { width: 36, height: 16 }), { width: 36, capacity: 14 })
  assert.deepEqual(menuGeometry({ width: 30, height: 12 }), { width: 30, capacity: 9 })
  assert.deepEqual(menuGeometry({ width: NaN, height: 0 }, { width: 50, height: 12 }),
    { width: 50, capacity: 10 })
  assert.deepEqual(menuGeometry({ width: 1, height: 1 }), { width: 1, capacity: 1 })
})

test("settings menu: the TUI paints menuFrame from the raw host panel geometry", () => {
  const source = readFileSync(new URL("../tui.js", import.meta.url), "utf8")
  assert.match(source, /import \{[^}]*menuFrame[^}]*\} from "\.\/settings-menu\.js"/)
  assert.match(source, /const menuFrameNow = \(\) => menuFrame\(/)
  assert.match(source, /width: panel\.width, height: panel\.height/)
  assert.match(source, /menuFrameNow\(\)\.footer/)
  assert.doesNotMatch(source, /menuView\(menuState\(\)/,
    "the menu must not be sized from the chart height signal")
})

test("settings menu: isolated config round-trip preserves knobs and overrides", () => {
  const dir = mkdtempSync(join(tmpdir(), "sess-stats-settings-"))
  try {
    const path = join(dir, "sess-stats.json")
    const saved = saveOptions({
      background: "gray",
      rowsPerPlot: 3,
      plotHit: "bar",
      plotOverrides: { hit: { rows: 1, glyphs: "blocks", shade: false }, cost: { rows: 4 } },
    }, path)
    const loaded = loadOptions(path)
    assert.deepEqual(loaded, miniOptions(saved))
    assert.equal(loaded.background, "gray")
    assert.equal(loaded.plotHit, "bar")
    assert.deepEqual(loaded.plotOverrides, {
      hit: { rows: 1, glyphs: "blocks", shade: false },
      cost: { rows: 4 },
    })
    // A reset-all bag written through the same file path clears overrides.
    saveOptions(miniOptionDefaults(), path)
    assert.deepEqual(loadOptions(path), miniOptionDefaults())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
