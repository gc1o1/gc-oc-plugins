// sess-stats/settings-menu.js — dependency-free model for the display menu.
//
// The menu is a small page tree over shared.js's option bag:
//
//   root ─┬─ Shared   every "both" MINI_OPTIONS row (layout/history/color/…)
//         ├─ Sidebar  every "sidebar" row except the per-plot style enums
//         ├─ Plots ── one detail page per plot: Style, Height, Glyphs, Shade
//         └─ Reset all ── explicit confirmation (Cancel first)
//
// Keeping the pages, value stepping, override edits, reset semantics and
// cursor-visible windowing here — away from Solid/OpenTUI — makes them
// directly testable; tui.js only maps rows to text spans and keys to actions.
// The stored JSON schema is unchanged: ordinary knobs live at the top level
// and fine per-plot edits live in `plotOverrides` (shared.js sanitizes both).
import {
  MINI_OPTIONS,
  miniOptionDefaults,
  miniOptions,
  plotSettings,
} from "./shared.js"

// The five plots with a style knob of their own, in display order, plus the
// separate subagent-cost plot.  The subagent plot has no style knob: it is
// drawn with the cost plot's style and only exists while the shared
// "subagent cost" option is "separate".
export const PLOT_ROWS = [
  { key: "cost", option: "plotCost", label: "Cost" },
  { key: "subagent", label: "Subagent cost", note: "shown when separate" },
  { key: "context", option: "plotContext", label: "Context" },
  { key: "tps", option: "plotTps", label: "Tokens/sec" },
  { key: "hit", option: "plotHit", label: "Cache rate" },
  { key: "duration", option: "plotDuration", label: "Duration" },
]

const PLOT_BY_KEY = new Map(PLOT_ROWS.map((plot) => [plot.key, plot]))
const STYLE_VALUES = ["bar", "heat", "off"]
const STYLE_LABELS = { bar: "bar", heat: "heat row", off: "hidden" }
// "Inherit" is the absent override field; null stands for it so a stepped
// list is easy to index.  1..5 are the stored row counts, and the glyph /
// shade lists mirror shared.js plotOverrides().
const HEIGHT_VALUES = [null, 1, 2, 3, 4, 5]
const GLYPH_VALUES = [null, "braille", "blocks"]
const SHADE_VALUES = [null, true, false]
const OVERRIDE_FIELDS = {
  rows: { values: HEIGHT_VALUES, label: (v) => (v == null ? "Inherit" : String(v)) },
  glyphs: { values: GLYPH_VALUES, label: (v) => (v == null ? "Inherit" : v) },
  shade: { values: SHADE_VALUES, label: (v) => (v == null ? "Inherit" : v ? "On" : "Off") },
}

// Rows the menu UI draws around the scrollable page lines: the breadcrumb
// header, the page description and the shortcut footer.  Only these are
// subtracted from a real host panel; the chart canvas has its own chrome.
export const MENU_CHROME_ROWS = 3
// Until the host reports a size, fall back to the measured chart geometry
// (whose floor was the old 36x16).  The height budget there is body-only:
// the chart height already excludes the panel footer, so subtract the two
// menu lines above the page (header + description).
const MENU_FALLBACK_WIDTH = 80
const MENU_FALLBACK_HEIGHT = 16

const cloneOverrides = (overrides) => {
  const out = {}
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) return out
  for (const [key, entry] of Object.entries(overrides)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    out[key] = { ...entry }
  }
  return out
}

const clampIndex = (i, length) => Math.max(0, Math.min(length - 1, Number.isFinite(i) ? Math.floor(i) : 0))

const valueLabel = (opt, value) => {
  if (opt.kind === "bool") return value ? "on" : "off"
  if (opt.kind === "range") return String(value)
  const i = opt.values.findIndex((x) => x === value)
  return opt.labels?.[i] ?? String(value)
}

const overrideValueLabel = (field, value) => OVERRIDE_FIELDS[field].label(value)
const styleLabel = (style) => STYLE_LABELS[style] ?? String(style)
const ownOverride = (options, key) => {
  const entry = options.plotOverrides?.[key]
  return entry && typeof entry === "object" && !Array.isArray(entry) ? entry : {}
}

// Effective style and settings for one plot, using exactly shared.js's
// rules: style from the option bag (subagent shares the cost style) and the
// override entry with the subagent's WHOLE-entry fallback to cost.
export function effectivePlot(options, key) {
  const o = miniOptions(options)
  const plot = PLOT_BY_KEY.get(key)
  if (!plot) return null
  const style = key === "subagent" ? o.plotCost : o[plot.option]
  const settings = plotSettings(o, key, style)
  const own = ownOverride(o, key)
  const costEntry = ownOverride(o, "cost")
  const fallback = key === "subagent" && Object.keys(own).length === 0 && Object.keys(costEntry).length > 0
  return { key, style, ...settings, own, fallback }
}

// A compact one-line scan value for the Plots page: style and effective
// height (heat is a single row), then an optional marker when the plot
// carries an override of its own.
export function plotSummary(options, key) {
  const eff = effectivePlot(options, key)
  if (!eff) return ""
  if (eff.style === "off") return "hidden"
  const height = eff.style === "heat" ? "1 row" : `${eff.rows} row${eff.rows === 1 ? "" : "s"}`
  const custom = Object.keys(eff.own).length ? " \u00b7 custom" : ""
  return `${styleLabel(eff.style)} \u00b7 ${height}${custom}`
}

function styleOption(key) {
  return MINI_OPTIONS.find((opt) => opt.id === PLOT_BY_KEY.get(key)?.option)
}

// One adjustable row; every row with `act` is selectable and steppable.
function optionRow(opt, options) {
  return {
    act: true,
    kind: "option",
    opt,
    label: opt.label,
    value: valueLabel(opt, options[opt.id]),
  }
}

function pageRow(page, label, value, extra = {}) {
  return { act: true, kind: "page", page, label, value, ...extra }
}

function plotRow(key, options) {
  const plot = PLOT_BY_KEY.get(key)
  return {
    act: true,
    kind: "plot",
    key,
    label: plot.label,
    value: plotSummary(options, key),
  }
}

function detailRows(key, options) {
  const eff = effectivePlot(options, key)
  const own = ownOverride(options, key)
  const rows = []
  if (key === "subagent") {
    // Read-only: the subagent plot deliberately has no style of its own.
    rows.push({
      act: true,
      kind: "info",
      key,
      target: "plot:cost",
      label: "Style",
      value: `inherits Cost (${styleLabel(eff.style)})`,
    })
  } else {
    rows.push({
      act: true,
      kind: "style",
      key,
      option: PLOT_BY_KEY.get(key).option,
      label: "Style",
      value: styleLabel(eff.style),
    })
  }
  const fieldValue = (field) => {
    const selected = own[field] ?? null
    const label = field === "rows" && selected != null
      ? `${selected} row${selected === 1 ? "" : "s"}`
      : overrideValueLabel(field, selected)
    let effective
    if (field === "rows") {
      effective = eff.style === "heat" ? "1 row (heat)"
        : eff.style === "off" ? "not rendered"
          : `${eff.rows} row${eff.rows === 1 ? "" : "s"}`
    } else if (field === "glyphs") {
      effective = eff.glyphs
    } else {
      effective = eff.style === "heat" ? "ignored (heat)" : eff.shade ? "on" : "off"
    }
    // Only repeat the effective value when it is not the selected value —
    // "Inherit -> 2 rows" answers the question; an explicit "2 rows" is
    // already the answer.
    const same = field === "rows"
      ? selected === eff.rows && eff.style === "bar"
      : field === "glyphs"
        ? selected === eff.glyphs
        : selected === eff.shade && eff.style !== "heat"
    return same ? label : `${label} \u2192 ${effective}`
  }
  rows.push(
    { act: true, kind: "height", key, field: "rows", label: "Height", value: fieldValue("rows") },
    { act: true, kind: "glyphs", key, field: "glyphs", label: "Glyphs", value: fieldValue("glyphs") },
    { act: true, kind: "shade", key, field: "shade", label: "Value shading", value: fieldValue("shade") },
  )
  return rows
}

function detailNotes(key, options) {
  const eff = effectivePlot(options, key)
  const o = miniOptions(options)
  const notes = []
  if (key === "subagent") {
    notes.push("Style follows the Cost plot; shown only when Shared > subagent cost is \u201cseparate\u201d.")
    if (eff.fallback) notes.push("Inherits Cost when no Subagent overrides.")
    else if (Object.keys(eff.own).length) {
      notes.push("Own overrides replace Cost's whole entry; unset fields use the Shared defaults.")
    }
  } else if (key === "cost") {
    notes.push("Shared > subagent cost shows or hides the separate Subagent cost plot.")
  }
  notes.push("Value shading follows the common cell background; Shared > cell background \u201cnone\u201d disables it.")
  if (eff.style === "heat") notes.push("A one-row heat plot ignores Height and Value shading; its block color is the value.")
  if (eff.style === "off") notes.push("A hidden plot is not rendered; its stored overrides are kept.")
  if (o.background === "none") notes.push("Cell background is \u201cnone\u201d, so bar shading is not painted right now.")
  return notes
}

function optionPages(options, scope, exclude) {
  // MINI_OPTIONS order is the display order.  A group heading appears only
  // where its section holds several rows of that group — the same rule the
  // old flat menu used, so nothing gained a redundant caption.
  const lines = []
  let group = null
  for (const opt of MINI_OPTIONS) {
    if (opt.scope !== scope || exclude?.has(opt.id)) continue
    if (opt.group !== group) {
      group = opt.group
      const members = MINI_OPTIONS.filter((x) => x.scope === scope && !exclude?.has(x.id) && x.group === group).length
      if (members > 1) lines.push({ type: "header", text: group })
    }
    lines.push({ type: "row", row: optionRow(opt, options) })
  }
  return lines
}

function rootPage() {
  return {
    id: "root",
    title: "Display options",
    breadcrumb: ["Display options"],
    description: ["Choose a page; changes save immediately."],
    rows: [
      pageRow("shared", "Shared", "layout \u00b7 history \u00b7 color \u00b7 interaction"),
      pageRow("sidebar", "Sidebar", "layout \u00b7 history \u00b7 interaction"),
      pageRow("plots", "Plots", "style \u00b7 height \u00b7 glyphs \u00b7 shade"),
      {
        act: true,
        kind: "action",
        action: "reset",
        label: "Reset all",
        value: "settings + overrides",
      },
    ],
    notes: [],
  }
}

function sharedPage(options) {
  const lines = optionPages(options, "both")
  return {
    id: "shared",
    title: "Shared",
    breadcrumb: ["Display options", "Shared"],
    description: ["Applied to both the sidebar mini and the full screen."],
    rows: lines.filter((line) => line.type === "row").map((line) => line.row),
    lines,
    notes: [],
  }
}

// The sidebar page keeps every sidebar knob EXCEPT the five style enums,
// which belong to the per-plot detail pages now (kept as top-level JSON
// settings exactly as before).
const STYLE_OPTION_IDS = new Set(PLOT_ROWS.filter((plot) => plot.option).map((plot) => plot.option))

function sidebarPage(options) {
  const lines = optionPages(options, "sidebar", STYLE_OPTION_IDS)
  return {
    id: "sidebar",
    title: "Sidebar",
    breadcrumb: ["Display options", "Sidebar"],
    description: ["Sidebar-only layout and interaction. Per-plot style: Plots."],
    rows: lines.filter((line) => line.type === "row").map((line) => line.row),
    lines,
    notes: [],
  }
}

function plotsPage(options) {
  return {
    id: "plots",
    title: "Plots",
    breadcrumb: ["Display options", "Plots"],
    description: ["Style, height, glyphs and shading per plot."],
    rows: PLOT_ROWS.map((plot) => plotRow(plot.key, options)),
    notes: ["Subagent cost is shown only when Shared > subagent cost is \u201cseparate\u201d."],
  }
}

function plotDetailPage(id, options) {
  const key = id.slice("plot:".length)
  const plot = PLOT_BY_KEY.get(key)
  if (!plot) return null
  return {
    id,
    title: plot.label,
    breadcrumb: ["Display options", "Plots", plot.label],
    description: [plot.note ? `${plot.label}: ${plot.note}.` : `${plot.label} plot.`],
    rows: detailRows(key, options),
    notes: detailNotes(key, options),
  }
}

function confirmPage() {
  return {
    id: "confirm",
    title: "Reset all settings?",
    breadcrumb: ["Display options", "Reset all"],
    description: [
      "Restores every option and each plot's style to its default and clears all per-plot overrides.",
    ],
    rows: [
      { act: true, kind: "confirm", action: "cancel", label: "Cancel", value: "keep current settings" },
      { act: true, kind: "confirm", action: "reset", label: "Reset all", value: "defaults + clear overrides" },
    ],
    notes: ["Escape or Cancel leaves everything untouched."],
  }
}

// The page tree is data; this resolves one page (and its selectable rows).
export function menuPage(state, options) {
  const page = state?.page ?? "root"
  const o = miniOptions(options)
  if (page === "shared") return sharedPage(o)
  if (page === "sidebar") return sidebarPage(o)
  if (page === "plots") return plotsPage(o)
  if (page === "confirm") return confirmPage()
  if (page.startsWith("plot:")) {
    const detail = plotDetailPage(page, o)
    if (detail) return detail
  }
  return rootPage()
}

// Root state: no page history, cursor on the first row.  The TUI creates a
// fresh one every time the menu opens, so `o` always reopens at the root.
export function createMenuState() {
  return { page: "root", cursor: 0, stack: [] }
}

const pushPage = (state, page, cursor = 0) => ({
  page,
  cursor,
  stack: [...(state.stack ?? []), { page: state.page, cursor: state.cursor }],
})

const popPage = (state) => {
  const stack = Array.isArray(state.stack) ? state.stack : []
  if (!stack.length) return null
  const previous = stack[stack.length - 1]
  return { page: previous.page, cursor: previous.cursor, stack: stack.slice(0, -1) }
}

// Edit helpers.  All return a fresh normalized option bag (or the original
// bag when the value did not move), never touching unrelated entries.
function withOption(options, id, value) {
  return miniOptions({ ...options, [id]: value })
}

function removeOverride(options, key, field) {
  const overrides = cloneOverrides(options.plotOverrides)
  const entry = overrides[key]
  if (!entry || !(field in entry)) return options
  delete entry[field]
  if (Object.keys(entry).length) overrides[key] = entry
  else delete overrides[key]
  return miniOptions({ ...options, plotOverrides: overrides })
}

function setOverride(options, key, field, value) {
  const overrides = cloneOverrides(options.plotOverrides)
  const entry = overrides[key] ?? {}
  if (value == null) delete entry[field]
  else entry[field] = value
  if (Object.keys(entry).length) overrides[key] = entry
  else delete overrides[key]
  return miniOptions({ ...options, plotOverrides: overrides })
}

// Enum values (including Inherit) wrap; numeric ranges clamp at their ends
// and stay put when already there.
function stepOptionValue(opt, current, dir) {
  if (opt.kind === "bool") return !current
  if (opt.kind === "range") {
    const next = Math.min(opt.max, Math.max(opt.min, Math.round((Number(current) + dir * opt.step) * 100) / 100))
    return next === current ? current : next
  }
  const n = opt.values.length
  const i = Math.max(0, opt.values.findIndex((x) => x === current))
  return opt.values[(i + dir + n) % n]
}

function stepStyle(current, dir) {
  const n = STYLE_VALUES.length
  const i = Math.max(0, STYLE_VALUES.indexOf(current))
  return STYLE_VALUES[(i + dir + n) % n]
}

function stepOverride(field, current, dir) {
  const values = OVERRIDE_FIELDS[field].values
  const i = Math.max(0, values.findIndex((x) => x === current))
  return values[(i + dir + values.length) % values.length]
}

// Apply one change to the row, returning the new bag; null means no change.
// `dir` is 1 for Enter / Right and -1 for Left.
function changeRow(row, options, dir) {
  if (row.kind === "option") {
    const cur = options[row.opt.id]
    const next = stepOptionValue(row.opt, cur, dir)
    return next === cur ? null : withOption(options, row.opt.id, next)
  }
  if (row.kind === "style") {
    const cur = options[row.option]
    const next = stepStyle(cur, dir)
    return next === cur ? null : withOption(options, row.option, next)
  }
  if (row.kind === "height" || row.kind === "glyphs" || row.kind === "shade") {
    const cur = ownOverride(options, row.key)[row.field] ?? null
    const next = stepOverride(row.field, cur, dir)
    if (next === cur) return null
    return setOverride(options, row.key, row.field, next)
  }
  return null
}

// Reset the selected row: a normal setting returns to its MINI_OPTIONS
// default; an override removes exactly that field (dropping an entry only
// when it becomes empty); a style returns to its default.  Other override
// fields and other plots' entries survive.
function resetRow(row, options) {
  if (row.kind === "option") {
    const cur = options[row.opt.id]
    return cur === row.opt.def ? null : withOption(options, row.opt.id, row.opt.def)
  }
  if (row.kind === "style") {
    const opt = styleOption(row.key)
    const cur = options[row.option]
    return opt && cur !== opt.def ? withOption(options, row.option, opt.def) : null
  }
  if (row.kind === "height" || row.kind === "glyphs" || row.kind === "shade") {
    return ownOverride(options, row.key)[row.field] === undefined
      ? null
      : removeOverride(options, row.key, row.field)
  }
  return null
}

// Pure reducer.  Actions: "up", "down", "left", "right", "enter", "reset"
// (the `r` key), "back" (Escape).  Returns the next state plus, when an
// option changed, the new bag (the TUI saves it) and, where useful, a
// transient notice.  `close` tells the TUI Escape left the root page.
export function menuReduce(state, action, options) {
  const base = {
    page: state?.page ?? "root",
    cursor: Number.isFinite(state?.cursor) ? state.cursor : 0,
    stack: Array.isArray(state?.stack) ? state.stack : [],
  }
  const o = miniOptions(options)
  const page = menuPage(base, o)
  const rows = page.rows
  const cursor = clampIndex(base.cursor, rows.length)
  const current = { ...base, cursor }
  const row = rows[cursor]

  if (action === "up") return { state: { ...current, cursor: Math.max(0, cursor - 1) } }
  if (action === "down") return { state: { ...current, cursor: Math.min(rows.length - 1, cursor + 1) } }

  if (action === "left" || action === "right") {
    const next = row ? changeRow(row, o, action === "right" ? 1 : -1) : null
    return next ? { state: current, options: next, changed: true } : { state: current }
  }

  if (action === "enter") {
    if (!row) return { state: current }
    if (row.kind === "page") return { state: pushPage(current, row.page) }
    if (row.kind === "plot") return { state: pushPage(current, `plot:${row.key}`) }
    if (row.kind === "info") return { state: pushPage(current, row.target) }
    if (row.kind === "action" && row.action === "reset") return { state: pushPage(current, "confirm") }
    if (row.kind === "confirm") {
      if (row.action === "cancel") return { state: popPage(current) ?? { ...createMenuState() } }
      if (row.action === "reset") {
        return {
          state: createMenuState(),
          // Reset-all restores display settings only: the sidebar's collapse
          // state is view state, controlled by its header, not a menu row.
          options: { ...miniOptionDefaults(), sidebarOpen: o.sidebarOpen !== false },
          changed: true,
          notice: "reset all to defaults",
        }
      }
    }
    const next = changeRow(row, o, 1)
    return next ? { state: current, options: next, changed: true } : { state: current }
  }

  if (action === "reset") {
    const next = row ? resetRow(row, o) : null
    return next ? { state: current, options: next, changed: true } : { state: current }
  }

  if (action === "back") {
    if (base.page === "root") return { state: current, close: true }
    const previous = popPage(current)
    if (previous) return { state: previous }
    return { state: createMenuState(), close: true }
  }

  return { state: current }
}

// Single-line clipping keeps every menu row one terminal row.  Shared by
// the header, group captions, notes, rows and footer so no line can wrap.
export function menuClip(text, width) {
  const s = String(text ?? "")
  const n = Math.max(0, Math.floor(Number(width) || 0))
  if (n <= 0) return ""
  if (s.length <= n) return s
  return n === 1 ? "\u2026" : `${s.slice(0, n - 1)}\u2026`
}

// Width-safe rendering for one selectable row.  Returns text spans tagged
// with roles (indicator / label / value) so the TUI can color them with
// theme tokens; the concatenated text is never wider than `width` columns
// (and never wraps).  The label column is aligned across the page, capped
// to leave room for the value on narrow panels.
export function menuRowSpans(row, width, labelWidth, selected = false, valueWidth = 0) {
  const w = Math.max(0, Math.floor(Number(width) || 0))
  const prefix = selected ? "\u25b8 " : "  "
  if (w <= 0) return []
  if (w <= 2) return [{ text: prefix.slice(0, w), role: "indicator" }]
  const clip = (text, room) => {
    const s = String(text ?? "")
    if (room <= 0) return ""
    if (s.length <= room) return s
    return room === 1 ? "\u2026" : `${s.slice(0, room - 1)}\u2026`
  }
  const room = w - 2
  const valueText = String(row?.value ?? "")
  const labelText = String(row?.label ?? "")
  if (!valueText) return [
    { text: prefix, role: "indicator" },
    { text: clip(labelText, room).padEnd(room), role: "label" },
  ]
  // The value column starts at the same character in every row of a page:
  // `valueWidth` is the page-wide widest value, and the label column shrinks
  // (clipping labels) only when a narrow panel cannot hold both.  A one- or
  // two-column separator keeps label and value from touching when the label
  // fills its column.
  const separator = room >= 12 ? 2 : 1
  const widestValue = Math.max(0, Math.floor(Number(valueWidth) || 0)) || valueText.length
  const valueRoom = Math.min(widestValue, Math.max(3, Math.floor((room - separator) / 2)))
  const lw = Math.min(Math.max(0, Math.floor(labelWidth) || 0), Math.max(0, room - separator - valueRoom))
  const label = clip(labelText, lw)
  const padded = label.padEnd(lw)
  const gap = " ".repeat(Math.min(separator, Math.max(0, room - lw)))
  const value = clip(valueText, Math.max(0, room - lw - gap.length))
  return [
    { text: prefix, role: "indicator" },
    { text: padded, role: "label" },
    { text: gap + value, role: "value" },
  ]
}

export function menuSpansText(spans) {
  return (spans ?? []).map((span) => span.text).join("")
}

// A height-bounded window over the page's lines.  Lines include group
// headers and muted notes (not selectable), so scrolling by line keeps a
// header visible with its rows.  The selected row is always inside the
// window, even at capacity 1; `before` / `after` tell the TUI to show
// scroll indicators.  `labelWidth` is page-wide (not window-wide) so values
// stay aligned while scrolling.
export function menuView(state, options, capacity) {
  const page = menuPage(state, options)
  const cursor = clampIndex(state?.cursor, page.rows.length)
  const lines = []
  if (Array.isArray(page.lines)) {
    for (const line of page.lines) {
      if (line.type === "row") lines.push({ type: "row", row: line.row, actionIndex: page.rows.indexOf(line.row) })
      else lines.push(line)
    }
  } else {
    for (const row of page.rows) lines.push({ type: "row", row, actionIndex: page.rows.indexOf(row) })
  }
  for (const text of page.notes ?? []) lines.push({ type: "note", text })
  const selectedLine = Math.max(0, lines.findIndex((line) => line.type === "row" && line.actionIndex === cursor))
  const cap = Math.max(1, Math.floor(Number(capacity) || 1))
  const start = Math.max(0, Math.min(selectedLine - Math.floor(cap / 2), Math.max(0, lines.length - cap)))
  const visible = lines.slice(start, start + cap)
  const labelWidth = page.rows.reduce((n, row) => Math.max(n, String(row.label ?? "").length), 0)
  const valueWidth = page.rows.reduce((n, row) => Math.max(n, String(row.value ?? "").length), 0)
  return {
    page,
    cursor,
    lines: visible,
    start,
    before: start > 0,
    after: start + cap < lines.length,
    labelWidth,
    valueWidth,
    capacity: cap,
  }
}

// Context-sensitive shortcut hint for the current page: the footer names
// only keys that do something here (and never promises a reset where `r`
// has no target).
export function menuHints(state) {
  const page = state?.page ?? "root"
  if (page === "confirm") return { back: "cancel", hints: "up/down select \u00b7 enter choose \u00b7 esc cancel" }
  if (page === "root") return { back: "done", hints: "up/down select \u00b7 enter open \u00b7 esc done" }
  if (page === "plots") return { back: "back", hints: "up/down select \u00b7 enter open \u00b7 esc back" }
  if (page.startsWith("plot:")) {
    return { back: "back", hints: "up/down select \u00b7 left/right change \u00b7 r reset \u00b7 esc back" }
  }
  return { back: "back", hints: "up/down select \u00b7 left/right or enter change \u00b7 r reset \u00b7 esc back" }
}

// Raw menu geometry.  The full-screen menu is not a chart, so it must not
// inherit the chart canvas's 36x16 floor: in a 30x12 panel those clamped
// dimensions would render fourteen page lines in a nine-row viewport (and
// clip rows to 36 columns in a 30-column panel).  Use the host panel size
// when it is usable and subtract only the three rows this menu actually
// reserves (header, description, footer); otherwise fall back to the
// measured chart budget for the first paint.
export function menuGeometry(host = {}, fallback = {}) {
  const floor = (value) => {
    const n = Number(value)
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : null
  }
  const hostHeight = floor(host?.height)
  const chartHeight = floor(fallback?.height)
  return {
    width: floor(host?.width) ?? floor(fallback?.width) ?? MENU_FALLBACK_WIDTH,
    capacity: hostHeight != null
      ? Math.max(1, hostHeight - MENU_CHROME_ROWS)
      : Math.max(1, (chartHeight ?? MENU_FALLBACK_HEIGHT) - (MENU_CHROME_ROWS - 1)),
  }
}

// The exact frame the TUI paints at a host size: header, description, the
// cursor-visible window (group captions and notes included), and the
// footer.  Every string is already clipped to the host width, so the frame
// is both the regression surface for small panels and the only routing the
// TUI uses instead of the chart `width()`/`height()` signals.
export function menuFrame(state, options, host = {}, fallback = {}, note = "") {
  const geometry = menuGeometry(host, fallback)
  const width = geometry.width
  const view = menuView(state, options, geometry.capacity)
  const crumbs = view.page.breadcrumb.join(" \u203a ")
  const beforeMark = view.before ? "\u25b2 " : ""
  const afterMark = view.after ? " \u25bc" : ""
  const crumbsRoom = Math.max(0, width - beforeMark.length - afterMark.length)
  const header = menuClip(`${beforeMark}${menuClip(crumbs, crumbsRoom)}${afterMark}`, width)
  const description = menuClip((view.page.description ?? []).join(" \u00b7 "), width)
  const lines = view.lines.map((line) => {
    if (line.type === "header")
      return { ...line, text: menuClip(`   ${String(line.text).toUpperCase()}`, width) }
    if (line.type === "note")
      return { ...line, text: menuClip(`  ${line.text}`, width) }
    const selected = line.actionIndex === view.cursor
    return {
      ...line,
      selected,
      spans: menuRowSpans(line.row, width, view.labelWidth, selected, view.valueWidth),
    }
  })
  const footer = menuClip(`${note ? `${note} \u00b7 ` : ""}${menuHints(state).hints}`, width)
  return { geometry, view, header, description, lines, footer }
}
