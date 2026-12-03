// sess-stats-style display menu model for the full-screen viewer, kept free
// of Solid/OpenTUI so the cursor, stepping, live-preview edits and reset
// semantics are directly testable. The viewer maps actions to this reducer
// and paints the cursor-visible window returned by menuView().
//
// Rows: one Background option (off / time / cost), one Shading ramp option
// (the palette that paints both shaded modes; greyed and inert while the
// background is off), an Action glyphs header with one row per action
// category, a Status glyphs header with the failure/running decoration rows,
// a Foreground colours header with one row per category (actions then
// statuses; usable in every mode, because a foreground paints on the ramp
// tile too), a Background colours header with one row per category (greyed
// and inert while shading is on, since a background only paints with the
// background off), and a Reset all row. Each colour section also opens with
// one bulk row (`All foregrounds`, `All backgrounds`) immediately after its
// header: a pick there writes that slot for EVERY category and status at
// once, and while the categories currently disagree the row reads `mixed`
// and selects no block. `o` closes the menu; Esc closes it
// too (the viewer's Esc only closes the panel when no menu is open). Every
// edit returns the next display bag, which the caller persists and feeds
// back into both glyph fields as the live preview.
//
// Colour rows carry a swatch strip instead of one cycling value: every named
// palette colour and a `custom…` entry, each rendered as a coloured block.
// An unset slot resolves to the category's concrete default palette token, so
// every row resolves to a real colour and selects its block. `←`/`→` move the
// row's highlight (clamped, never wrapping) and Enter applies the highlighted
// swatch; Enter on the stored swatch or on `custom…` still opens the hex
// prompt. The TUI paints the same spans this module lays out, so a mouse
// click on a block applies that exact colour without moving the row cursor.
// The stored value's name (or custom hex) always follows the strip.

import {
  BACKGROUND_MODES,
  COLOR_NAMES,
  DEFAULT_BACKGROUND,
  DEFAULT_GLYPHS,
  GLYPH_ACTIONS,
  GLYPH_RAMPS,
  RAMP_NAMES,
  colorInput,
  defaultColorFor,
  effectiveBackground,
  effectiveGlyphColors,
  effectiveGlyphs,
  effectiveRamp,
  glyphCharInput,
  paintColor,
  sanitizeDisplayOptions,
} from "./display-options.mjs"

// Small cycle palette for keyboard-only remapping (←/→). Enter opens the
// native one-line prompt for any other single-cell character.
export const GLYPH_PALETTE = Object.freeze(["#", "*", "+", "~", "!", "%", "&", "=", "^", ".", "/", "|"])

// The named colours offered by every colour row's swatch strip, in menu
// order. The strip's last entry is the `custom…` prompt, so a palette name
// here is always a coloured block; Enter accepts any other named colour or
// `#rgb`/`#rrggbb` through the prompt.
export const COLOR_PALETTE = Object.freeze([
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "black",
  "gray",
  "orange",
  "purple",
].filter((name) => COLOR_NAMES.includes(name)))

const BACKGROUND_LABELS = { off: "off", time: "time", cost: "cost" }
const BACKGROUND_NOTES = {
  off: "no glyph background",
  time: "tile = action duration (per task, log ramp)",
  cost: "tile = request cost (log ramp; unknown/zero = no tile)",
}
const RAMP_LABELS = Object.fromEntries(GLYPH_RAMPS.map((ramp) => [ramp.name, ramp.label]))

const COLOR_SLOTS = Object.freeze(["fg", "bg"])
const SWATCH = "\u25a0"
const CUSTOM_GLYPH = "\u2026"
const CLIP_LEFT = "\u2039"
const CLIP_RIGHT = "\u203a"
const CUSTOM_SWATCH = Object.freeze({ value: null, label: "custom\u2026", custom: true })

/**
 * The strip offered on every colour row: the named palette in menu order,
 * then a `custom…` entry that opens the hex prompt. Entries whose name the
 * color schema does not know (or whose paint cannot be resolved) are dropped,
 * so a malformed or absent palette can never produce a dead swatch;
 * duplicate names collapse. Pure and exported so the layout and its tests use
 * one source of truth.
 */
export function colorSwatches(palette = COLOR_PALETTE) {
  const out = []
  const seen = new Set()
  for (const name of Array.isArray(palette) ? palette : []) {
    const token = colorInput(name)
    if (!token || seen.has(token)) continue
    const hex = paintColor(token)
    if (!hex) continue
    seen.add(token)
    out.push(Object.freeze({ value: token, label: token, hex }))
  }
  out.push(CUSTOM_SWATCH)
  return Object.freeze(out)
}

const COLOR_SWATCHES = colorSwatches()

/** Index of the stored value in a swatch list: the matching palette block or
 * the `custom…` entry for an off-palette hex. An absent/invalid value selects
 * the first block; menu rows resolve their category default before calling
 * this, so the picker never has an unset state. */
export function selectedSwatch(swatches, value) {
  const list = Array.isArray(swatches) && swatches.length ? swatches : COLOR_SWATCHES
  const token = colorInput(value)
  if (!token) return 0
  const at = list.findIndex((entry) => !entry.custom && entry.value === token)
  return at >= 0 ? at : list.length - 1
}

/** The keyboard highlight of a colour row: the explicit `state.swatch` when
 * `focused` (the cursor is on that row), otherwise the row's own stored
 * value's swatch. The menu state holds ONE highlight for the focused row, so
 * an unfocused row must never read it: doing so would scroll every other
 * strip to the picked colour and make unrelated rows look edited. Clamped so
 * a stale index from a shorter row can never point past the strip. A bulk row
 * whose categories disagree (`row.mixed`) has no stored block: while
 * unfocused it returns -1 (no bracket), while focused it still brackets the
 * menu highlight (or the first block when unset) so `←`/`→` show a cursor. */
export function swatchHighlight(state, row, focused = true) {
  const length = row?.colors?.length ?? 0
  if (length <= 0) return 0
  if (row?.mixed && !focused) return -1
  if (focused && Number.isInteger(state?.swatch)) return clampIndex(state.swatch, length)
  return clampIndex(Number.isInteger(row?.selected) ? row.selected : 0, length)
}

// The readable name of the stored value at the end of a strip.
const currentSwatchLabel = (swatches, value) => {
  const token = colorInput(value)
  if (!token) return ""
  const at = swatches.findIndex((entry) => !entry.custom && entry.value === token)
  return at >= 0 ? swatches[at].label : token
}

/**
 * Lay one colour row's strip out in `width` terminal cells. The visible
 * window keeps the highlighted swatch in view: it grows right then left while
 * the neighbours and one clip marker per clipped side still fit. `‹`/`›` mark
 * a clipped side, so the keyboard highlight can be scrolled the rest of the
 * way with `←`/`→`; the stored value's name (or hex) follows the strip only
 * when the whole strip fits. An absent value falls back to the strip's first
 * palette block; the menu always resolves the row's category default first,
 * so no row is ever blank. Returns parts with their column spans (`start`,
 * `text.length`) so the TUI paints exactly the cells it hit-tests; `width <= 0`
 * yields an empty strip. `mixed` lays out a bulk row whose categories
 * currently disagree: it selects no stored block, names `mixed`, and
 * `highlight = -1` means "no bracket" with the window starting at the first
 * block (an unfocused mixed row). Pure.
 */
export function swatchLayout(swatches, { highlight = 0, value = "", width = 0, mixed = false } = {}) {
  const list = Array.isArray(swatches) && swatches.length ? swatches : COLOR_SWATCHES
  // A bulk row that is mixed stores no block, so it has nothing to mark; -1
  // is the unfocused form (no bracket), while a focused row still brackets
  // the menu highlight so the arrow keys have a visible cursor.
  const noBracket = Boolean(mixed) && Number(highlight) < 0
  const hl = noBracket ? -1 : clampIndex(highlight, list.length)
  const budget = Math.max(0, Math.floor(Number(width) || 0))
  const first = list[0] && !list[0].custom ? list[0].value : ""
  const stored = mixed ? "" : colorInput(value) || first
  const selected = mixed ? -1 : selectedSwatch(list, stored)
  const current = mixed ? "mixed" : currentSwatchLabel(list, stored)
  const empty = {
    slots: list,
    highlight: hl,
    mixed: Boolean(mixed),
    selected,
    current,
    start: noBracket ? 0 : hl,
    end: noBracket ? 0 : hl + 1,
    left: false,
    right: false,
    parts: [],
    text: "",
    width: 0,
  }
  if (budget <= 0) return empty

  const cell = (i) => (i === hl ? 3 : 1)
  const span = (from, to) => {
    let sum = 0
    for (let i = from; i < to; i += 1) sum += cell(i)
    return sum
  }
  const markers = (from, to) => (from > 0 ? 1 : 0) + (to < list.length ? 1 : 0)
  let start = 0
  let end = list.length
  if (span(0, list.length) > budget) {
    if (noBracket) {
      // No selection to scroll to: fill from the first block rightwards.
      start = 0
      end = 0
      while (end < list.length && span(0, end + 1) + markers(0, end + 1) <= budget) end += 1
      end = Math.max(1, end)
    } else {
      start = hl
      end = hl + 1
      if (span(start, end) + markers(start, end) <= budget) {
        let grew = true
        while (grew) {
          grew = false
          if (end < list.length && span(start, end + 1) + markers(start, end + 1) <= budget) {
            end += 1
            grew = true
            continue
          }
          if (start > 0 && span(start - 1, end) + markers(start - 1, end) <= budget) {
            start -= 1
            grew = true
          }
        }
      }
    }
  }
  const left = start > 0
  const right = end < list.length
  const parts = []
  let col = 0
  const push = (part) => {
    parts.push({ ...part, start: col, width: part.text.length })
    col += part.text.length
  }
  if (left) push({ text: CLIP_LEFT, clip: -1 })
  for (let i = start; i < end; i += 1) {
    const slot = list[i]
    const marked = i === hl
    if (marked) push({ text: "[", marker: "open" })
    push({
      text: slot.custom ? CUSTOM_GLYPH : SWATCH,
      index: i,
      value: slot.value,
      label: slot.label,
      hex: slot.hex ?? "",
      custom: Boolean(slot.custom),
      selected: marked,
      stored: selected >= 0 && i === selected,
    })
    if (marked) push({ text: "]", marker: "close" })
  }
  if (right) push({ text: CLIP_RIGHT, clip: 1 })
  const suffix = ` ${current}`
  if (!left && !right && col + suffix.length <= budget) push({ text: suffix, suffix: true })

  // Degenerate frames (a strip narrower than the selected marker) keep only
  // the leading fragment: a row must never overflow its width.
  if (col <= budget) {
    return {
      slots: list,
      highlight: hl,
      mixed: Boolean(mixed),
      selected,
      current,
      start,
      end,
      left,
      right,
      parts,
      text: parts.map((part) => part.text).join(""),
      width: col,
    }
  }
  const clipped = []
  for (const part of parts) {
    if (part.start >= budget) break
    const keep = Math.min(part.text.length, budget - part.start)
    clipped.push({ ...part, text: part.text.slice(0, keep), width: keep })
  }
  return {
    slots: list,
    highlight: hl,
    mixed: Boolean(mixed),
    selected,
    current,
    start,
    end,
    left,
    right,
    parts: clipped,
    text: clipped.map((part) => part.text).join(""),
    width: Math.min(col, budget),
  }
}

/**
 * Map a screen column in a rendered colour row back to its swatch index.
 * `line` is a `menuView()` line carrying a `swatch` block; `column` is
 * 0-based from the row's first cell. Chrome (label, clip markers, suffix)
 * maps to -1. The TUI attaches handlers per part; this pure mapping covers
 * clicks that land on the row renderable and is what the tests exercise.
 */
export function swatchIndexAt(line, column) {
  const parts = line?.swatch?.parts
  if (!parts) return -1
  const x = Math.floor(Number(column))
  if (!Number.isFinite(x)) return -1
  const part = parts.find(
    (entry) => Number.isInteger(entry.index) && x >= entry.start && x < entry.start + entry.text.length,
  )
  return part ? part.index : -1
}

const clampIndex = (i, length) =>
  Math.max(0, Math.min(length - 1, Number.isFinite(i) ? Math.floor(i) : 0))

const rampDisabled = (display) => effectiveBackground(display) === "off"

/**
 * One bulk colour row (`All foregrounds` / `All backgrounds`). Foregrounds
 * always paint: an unset slot resolves to the category default, and the row
 * is uniform only when every category paints the same colour (comparing
 * `paintColor`, so `gray` and `grey` count as one). Backgrounds paint only
 * when explicitly stored, so for `bg` an unset key is "nothing set" — never
 * the category default the per-category row displays — and a row is uniform
 * only when every key has a real background and all of them paint the same
 * hex. A uniform row names the strip block with the same PAINT (so `grey`
 * selects `gray`); an off-palette hex keeps its raw token and selects
 * `custom…`. A mixed row names `mixed` and selects nothing, but stays
 * pickable: applying a bulk colour writes it over every category. Background
 * rows are inert while shading owns the tile, like every other `bg` row.
 */
function bulkColorRow(colors, display, slot, label) {
  const stored = GLYPH_ACTIONS.map((action) => colors[action.key]?.[slot] ?? "")
  const resolved =
    slot === "bg"
      ? stored
      : stored.map((token, index) => token || defaultColorFor(GLYPH_ACTIONS[index].key))
  const painted = resolved.map((token) => paintColor(token))
  const uniform = painted.every((hex) => hex !== "" && hex === painted[0])
  // Resolve the displayed token by painted hex, not by spelling: every
  // palette block that paints this colour names it, so a stored `grey` shows
  // the `gray` block instead of falling through to `custom…`.
  const block = uniform
    ? COLOR_SWATCHES.find((entry) => !entry.custom && paintColor(entry.value) === painted[0])
    : undefined
  const value = uniform ? block?.value ?? resolved[0] : "mixed"
  return {
    kind: "color",
    all: true,
    slot,
    label,
    value,
    mixed: !uniform,
    colors: COLOR_SWATCHES,
    selected: uniform ? selectedSwatch(COLOR_SWATCHES, value) : -1,
    disabled: slot === "bg" && effectiveBackground(display) !== "off",
  }
}

/** The flat row list the menu draws. Headers are not selectable. */
export function menuRows(display) {
  const glyphs = effectiveGlyphs(display)
  const colors = effectiveGlyphColors(display)
  const rows = [
    {
      kind: "background",
      label: "Glyph background",
      value: effectiveBackground(display),
      values: BACKGROUND_MODES,
    },
    {
      kind: "ramp",
      label: "Shading ramp",
      value: effectiveRamp(display),
      values: RAMP_NAMES,
      disabled: rampDisabled(display),
    },
    { kind: "header", label: "Action glyphs" },
  ]
  for (const action of GLYPH_ACTIONS.filter((entry) => !entry.status)) {
    rows.push({
      kind: "glyph",
      key: action.key,
      label: action.label,
      value: glyphs[action.key],
      def: action.glyph,
    })
  }
  rows.push({ kind: "header", label: "Status glyphs" })
  for (const action of GLYPH_ACTIONS.filter((entry) => entry.status)) {
    rows.push({
      kind: "glyph",
      key: action.key,
      label: action.label,
      value: glyphs[action.key],
      def: action.glyph,
    })
  }
  // Foreground colors paint in every mode (on a shaded tile they are the
  // glyph's ink), so these rows stay enabled whatever the background is.
  // A row always resolves to one concrete palette token: the stored value
  // when set, otherwise the category's default (defaultColorFor), so no row
  // has an unset/placeholder state and its swatch is selected from the strip.
  rows.push({ kind: "header", label: "Foreground colours" })
  rows.push(bulkColorRow(colors, display, "fg", "All foregrounds"))
  for (const action of GLYPH_ACTIONS) {
    const value = colors[action.key]?.fg || defaultColorFor(action.key)
    rows.push({
      kind: "color",
      key: action.key,
      slot: "fg",
      label: `${action.label} fg`,
      value,
      colors: COLOR_SWATCHES,
      selected: selectedSwatch(COLOR_SWATCHES, value),
    })
  }
  // Background colors only paint when explicitly set and the tile shading is
  // off, so their rows are greyed and inert otherwise — the same treatment as
  // the ramp row when it is the one that cannot apply. An unset row still
  // names the category default (the picker has no empty state); the stored
  // values stay visible/kept.
  rows.push({ kind: "header", label: "Background colours" })
  rows.push(bulkColorRow(colors, display, "bg", "All backgrounds"))
  for (const action of GLYPH_ACTIONS) {
    const value = colors[action.key]?.bg || defaultColorFor(action.key)
    rows.push({
      kind: "color",
      key: action.key,
      slot: "bg",
      label: `${action.label} bg`,
      value,
      colors: COLOR_SWATCHES,
      selected: selectedSwatch(COLOR_SWATCHES, value),
      disabled: effectiveBackground(display) !== "off",
    })
  }
  rows.push({ kind: "reset", label: "Reset all to defaults" })
  return rows
}

/** Index of the first selectable row (skips the section header). */
export function firstSelectable(display) {
  return menuRows(display).findIndex((row) => row.kind !== "header")
}

export function createMenuState(display) {
  return { cursor: firstSelectable(display) }
}

const isSelectable = (row) => Boolean(row) && row.kind !== "header"

// Next/previous selectable row, clamping at both ends (sess-stats' menu
// convention). Headers are skipped.
function moveCursor(rows, cursor, dir) {
  let at = clampIndex(cursor, rows.length)
  for (let step = 0; step < rows.length; step += 1) {
    at += dir
    if (at < 0 || at >= rows.length) return clampIndex(cursor, rows.length)
    if (isSelectable(rows[at])) return at
  }
  return clampIndex(cursor, rows.length)
}

function glyphCycle(key, current, dir) {
  const def = DEFAULT_GLYPHS[key]
  const list = [def, ...GLYPH_PALETTE.filter((ch) => ch !== def)]
  const at = Math.max(0, list.indexOf(current))
  return list[(at + dir + list.length) % list.length]
}

const keepState = (base, state) =>
  Number.isInteger(state?.swatch) ? { cursor: base, swatch: state.swatch } : { cursor: base }

function withBackground(display, mode) {
  return sanitizeDisplayOptions({ ...display, glyphBackground: mode })
}

function withRamp(display, ramp) {
  return sanitizeDisplayOptions({ ...display, glyphRamp: ramp })
}

function withGlyph(display, key, value) {
  const clean = sanitizeDisplayOptions(display)
  return sanitizeDisplayOptions({ ...clean, glyphs: { ...clean.glyphs, [key]: value } })
}

function withColor(display, key, slot, value) {
  const clean = sanitizeDisplayOptions(display)
  const colors = { ...clean.glyphColors }
  const entry = { ...(colors[key] ?? {}) }
  entry[slot] = colorInput(value)
  colors[key] = entry
  return sanitizeDisplayOptions({ ...clean, glyphColors: colors })
}

// Write one slot for every category and status in one immutable copy: the
// other slot of each entry and any unknown key's data stay as they were.
function withAllColors(display, slot, token) {
  const clean = sanitizeDisplayOptions(display)
  const colors = {}
  for (const action of GLYPH_ACTIONS) {
    colors[action.key] = { ...(clean.glyphColors[action.key] ?? {}), [slot]: token }
  }
  return sanitizeDisplayOptions({ ...clean, glyphColors: colors })
}

/**
 * Set one action glyph from free-form input. Returns `{ display, changed }`
 * or `{ rejected: true }` when the input is not one terminal cell wide
 * (multi-character input falls back to its first cell, wide glyphs are
 * rejected). `value` equal to the default removes the override. A status
 * decoration that collides with a stock action glyph is dropped by the
 * schema, so it yields an unchanged display rather than an ambiguous remap.
 */
export function setMenuGlyph(display, key, value) {
  if (!Object.hasOwn(DEFAULT_GLYPHS, key)) return { rejected: true }
  const char = glyphCharInput(value)
  if (!char) return { rejected: true }
  const before = sanitizeDisplayOptions(display)
  const next = withGlyph(before, key, char)
  const changed = effectiveGlyphs(before)[key] !== effectiveGlyphs(next)[key]
  return { display: next, changed }
}

/**
 * Set one per-action color from free-form input. `slot` is "fg" or "bg".
 * Accepted values are the named palette (`red`, `grey`, ...) or `#rgb` /
 * `#rrggbb`, normalized by colorInput; the concrete token is stored as given
 * (a pick equal to the category default is still an explicit choice).
 * Anything else, including empty input, is rejected. Colors are kept while
 * the background is shaded (a foreground still paints on the ramp tile; a
 * background simply does not paint) so switching back to `off` restores them.
 */
export function setMenuColor(display, key, slot, value) {
  if (!Object.hasOwn(DEFAULT_GLYPHS, key) || !COLOR_SLOTS.includes(slot)) return { rejected: true }
  const color = colorInput(value)
  if (!color) return { rejected: true }
  const before = effectiveGlyphColors(display)
  const next = withColor(display, key, slot, color)
  const after = effectiveGlyphColors(next)
  const changed = (before[key]?.[slot] ?? "") !== (after[key]?.[slot] ?? "")
  return { display: next, changed }
}

/**
 * Set one colour slot for EVERY category at once (the bulk `All foregrounds`
 * / `All backgrounds` rows). `slot` is "fg" or "bg"; the value is validated
 * exactly like a per-row pick (named palette or `#rgb`/`#rrggbb`, normalized
 * by colorInput) and rejected when empty or invalid. One immutable copy
 * receives the explicit token for every GLYPH_ACTIONS key, statuses
 * included, so the persisted bag round-trips through the normal sanitize and
 * save path; later per-row picks still override individual categories.
 * `changed` is true when any key's stored token for that slot moved.
 */
export function setMenuAllColors(display, slot, value) {
  if (!COLOR_SLOTS.includes(slot)) return { rejected: true }
  const color = colorInput(value)
  if (!color) return { rejected: true }
  const before = effectiveGlyphColors(display)
  const next = withAllColors(display, slot, color)
  const after = effectiveGlyphColors(next)
  const changed = GLYPH_ACTIONS.some(
    (action) => (before[action.key]?.[slot] ?? "") !== (after[action.key]?.[slot] ?? ""),
  )
  return { display: next, changed }
}

function stepRow(row, display, dir) {
  if (!row) return null
  if (row.kind === "background") {
    const current = effectiveBackground(display)
    const at = Math.max(0, BACKGROUND_MODES.indexOf(current))
    const mode = BACKGROUND_MODES[(at + dir + BACKGROUND_MODES.length) % BACKGROUND_MODES.length]
    return mode === current ? null : withBackground(display, mode)
  }
  if (row.kind === "ramp") {
    // The ramp only paints shaded modes: while the background is off the row
    // stays visible (with its saved value) but ←/→ and Enter do nothing.
    if (rampDisabled(display)) return null
    const current = effectiveRamp(display)
    const at = Math.max(0, RAMP_NAMES.indexOf(current))
    const ramp = RAMP_NAMES[(at + dir + RAMP_NAMES.length) % RAMP_NAMES.length]
    return ramp === current ? null : withRamp(display, ramp)
  }
  if (row.kind === "glyph") {
    const current = effectiveGlyphs(display)[row.key]
    const char = glyphCycle(row.key, current, dir)
    if (char === current) return null
    const next = withGlyph(display, row.key, char)
    // A status glyph that collides with an action glyph is dropped by the
    // schema; report no change rather than a phantom edit.
    return effectiveGlyphs(next)[row.key] === current ? null : next
  }
  return null
}

/**
 * Pure reducer. Actions: "up", "down", "left", "right", "enter", "reset"
 * (the `r` key: reset the WHOLE display), "back" (Esc / `o`: close).
 *
 * On a colour row `←`/`→` move the row's swatch highlight (clamped at both
 * ends) and Enter applies the highlighted swatch as a concrete colour. Enter
 * on the stored swatch or on `custom…` opens the hex prompt, so arbitrary
 * `#rgb`/`#rrggbb` values stay reachable. A bulk row (`row.all`) applies the
 * pick through setMenuAllColors, so one Enter paints every category; its
 * `prompt` carries `all: true` and no `key`. Every other row keeps
 * its immediate `←`/`→` stepping. Returns the next state plus, when something
 * changed, the display bag the caller persists; `prompt` asks the TUI to open
 * its one-line input for a glyph or color row; `close` tells the viewer Esc
 * left the menu.
 */
export function menuReduce(state, action, display) {
  const rows = menuRows(display)
  const base = clampIndex(state?.cursor, rows.length)
  const current = keepState(base, state)
  const row = rows[base]

  if (action === "up") return { state: { cursor: moveCursor(rows, base, -1) } }
  if (action === "down") return { state: { cursor: moveCursor(rows, base, 1) } }

  if (action === "left" || action === "right") {
    const dir = action === "right" ? 1 : -1
    if (row?.kind === "color") {
      // Highlight first, apply with Enter: a disabled row stays inert.
      if (row.disabled) return { state: current }
      const at = swatchHighlight(state, row)
      const next = clampIndex(at + dir, row.colors.length)
      return { state: { cursor: base, swatch: next } }
    }
    const next = stepRow(row, display, dir)
    return next ? { state: current, display: next, changed: true } : { state: current }
  }

  if (action === "enter") {
    if (!row) return { state: current }
    if (row.kind === "glyph") {
      return {
        state: current,
        prompt: { kind: "glyph", key: row.key, label: row.label, value: row.value, def: row.def },
      }
    }
    if (row.kind === "color") {
      if (row.disabled) return { state: current }
      const at = swatchHighlight(state, row)
      const swatch = row.colors[at]
      const prompt = {
        kind: "color",
        ...(row.all ? { all: true } : { key: row.key }),
        slot: row.slot,
        label: row.label,
        // A mixed bulk row has no colour to prefill: `mixed` is a state
        // marker, not a token the prompt could accept.
        value: row.mixed ? "" : row.value,
      }
      // The featured swatch is a picker, not an edit: re-applying the stored
      // value (or choosing `custom…`) opens the prompt instead, keeping the
      // hex entry reachable with Enter alone. A mixed bulk row stores no
      // block (`selected` is -1), so only `custom…` prompts there and Enter
      // applies the highlighted block from the strip.
      if (!swatch || swatch.custom || at === row.selected) {
        return { state: { cursor: base, swatch: at }, prompt }
      }
      const before = effectiveGlyphColors(display)
      const next = row.all
        ? withAllColors(display, row.slot, swatch.value)
        : withColor(display, row.key, row.slot, swatch.value)
      const after = effectiveGlyphColors(next)
      const changed = row.all
        ? GLYPH_ACTIONS.some(
            (action) => (before[action.key]?.[row.slot] ?? "") !== (after[action.key]?.[row.slot] ?? ""),
          )
        : (before[row.key]?.[row.slot] ?? "") !== (after[row.key]?.[row.slot] ?? "")
      return {
        state: { cursor: base, swatch: at },
        display: next,
        changed,
      }
    }
    if (row.kind === "reset") {
      return {
        state: createMenuState(display),
        display: sanitizeDisplayOptions({}),
        changed: true,
        notice: "reset all to defaults",
      }
    }
    const next = stepRow(row, display, 1)
    return next ? { state: current, display: next, changed: true } : { state: current }
  }

  if (action === "reset") {
    return {
      state: createMenuState(display),
      display: sanitizeDisplayOptions({}),
      changed: true,
      notice: "reset all to defaults",
    }
  }

  if (action === "back") return { state: current, close: true }

  return { state: current }
}

/**
 * Apply one swatch on one colour row, the mouse path. `rowIndex` is the
 * menuView line's global `row`; `index` is the swatch index inside that row's
 * strip. Returns the same shape as the reducer: the next state (the highlight
 * follows the click only when the row is already focused), the display bag
 * the caller persists (live preview + save), and a `prompt` for `custom…`.
 * The row cursor never moves, so a swatch click cannot be mistaken for
 * selecting a different row; a disabled row or a missing/out-of-range row or
 * index is inert (it never falls back to the cursor row or clamps onto a
 * neighbour). A bulk row (`row.all`) routes the pick through the bulk setter,
 * so one click paints every category of that channel. Pure.
 */
export function applyMenuSwatch(state, rowIndex, index, display) {
  const rows = menuRows(display)
  const base = clampIndex(state?.cursor, rows.length)
  const current = keepState(base, state)
  // A pick must name its row and its block exactly: a missing or out-of-range
  // row or index is inert instead of falling back to the cursor row or
  // clamping onto a neighbour, so a stale click can never edit another
  // parameter (the source of the "one pick recoloured every row" bug).
  if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= rows.length) return { state: current }
  const row = rows[rowIndex]
  if (!row || row.kind !== "color" || row.disabled) return { state: current }
  if (!Number.isInteger(index) || index < 0 || index >= row.colors.length) return { state: current }
  const slot = row.colors[index]
  if (!slot) return { state: current }
  const nextState = rowIndex === base ? { cursor: base, swatch: index } : current
  const prompt = {
    kind: "color",
    ...(row.all ? { all: true } : { key: row.key }),
    slot: row.slot,
    label: row.label,
    // Same empty prefill for a mixed bulk row: `mixed` is a state marker,
    // not a valid colour token.
    value: row.mixed ? "" : row.value,
  }
  if (slot.custom) return { state: nextState, prompt }
  const before = effectiveGlyphColors(display)
  const next = row.all
    ? withAllColors(display, row.slot, slot.value)
    : withColor(display, row.key, row.slot, slot.value)
  const after = effectiveGlyphColors(next)
  const changed = row.all
    ? GLYPH_ACTIONS.some(
        (action) => (before[action.key]?.[row.slot] ?? "") !== (after[action.key]?.[row.slot] ?? ""),
      )
    : (before[row.key]?.[row.slot] ?? "") !== (after[row.key]?.[row.slot] ?? "")
  return { state: nextState, display: next, changed }
}

const clip = (text, width) => {
  const s = String(text ?? "")
  const n = Math.max(0, Math.floor(Number(width) || 0))
  if (n <= 0) return ""
  if (s.length <= n) return s
  return n === 1 ? "\u2026" : `${s.slice(0, n - 1)}\u2026`
}

// Keep only the swatch spans that survive a text prefix of `length` cells. A
// block cut by the edge keeps its paint cells but loses its `index`, so a
// click on a blank, an ellipsis or the up/down marker can never apply a
// colour it no longer shows.
const trimSwatch = (swatch, length) => {
  const parts = []
  for (const part of swatch.parts) {
    if (part.start >= length) break
    const keep = Math.min(part.text.length, length - part.start)
    if (keep <= 0) break
    if (keep === part.text.length) {
      parts.push(part)
      continue
    }
    const cut = { ...part, text: part.text.slice(0, keep), width: keep }
    delete cut.index
    parts.push(cut)
  }
  return { ...swatch, end: Math.min(swatch.end, length), parts }
}

/**
 * Render-ready view: a title, a note explaining the selected background mode
 * and ramp (or the active per-action colors when shading is off), a
 * cursor-visible window of rows (`capacity` includes the section headers),
 * and a footer with the key map. `lines` carry `selected`, `disabled` (the
 * ramp row while shading is off), the global `row` index (for click routing)
 * and the value column so the TUI can paint the cursor, muted rows and values
 * apart. Colour lines additionally carry `swatch`, the laid-out strip with
 * column spans the TUI paints and hit-tests, plus `all`/`mixed` for the bulk
 * rows (a mixed bulk strip has no bracket and no selected block); `text` is
 * always the plain fallback row and never exceeds `width`.
 */
export function menuView(state, display, capacity = 18, width = 80) {
  const rows = menuRows(display)
  const cursor = clampIndex(state?.cursor, rows.length)
  const frameWidth = Math.max(1, Math.floor(Number(width) || 0))
  const maxLabel = Math.max(...rows.map((row) => String(row.label).length))
  // Keep a strip column on narrow frames: the label column shrinks before the
  // value column does, and labels clip (never overflow) beyond it.
  const labelWidth = Math.min(23, maxLabel, Math.max(6, frameWidth - 10))
  const valueWidth = Math.max(0, frameWidth - 2 - labelWidth - 2)
  const lines = rows.map((row, index) => {
    if (row.kind === "header") {
      return {
        kind: "header",
        row: index,
        text: row.label,
        selected: false,
        disabled: false,
        label: row.label,
        value: "",
      }
    }
    // Only the focused row carries the menu's keyboard highlight; every other
    // strip stays on its own stored colour, so a pick on one row cannot
    // scroll or bracket the rest.
    const swatch =
      row.kind === "color"
        ? swatchLayout(row.colors, {
            highlight: swatchHighlight(state, row, index === cursor),
            value: row.value,
            width: valueWidth,
            mixed: Boolean(row.mixed),
          })
        : null
    const value = swatch
      ? swatch.text
      : row.kind === "background"
        ? BACKGROUND_LABELS[row.value] ?? row.value
        : row.kind === "ramp"
          ? `${SWATCH} ${RAMP_LABELS[row.value] ?? row.value}`
          : row.kind === "glyph"
            ? `${row.value}${row.value === row.def ? "" : " *"}`
            : ""
    const lead =
      row.kind === "reset"
        ? String(row.label)
        : `${clip(String(row.label), labelWidth).padEnd(labelWidth)}  `
    const prefix = `${index === cursor ? "\u25b8 " : "  "}${lead}`
    const text = `${prefix}${value}`
    return {
      kind: row.kind,
      key: row.key,
      slot: row.slot,
      all: Boolean(row.all),
      mixed: Boolean(row.mixed),
      row: index,
      label: row.label,
      value,
      disabled: Boolean(row.disabled),
      swatch: swatch
        ? {
            ...swatch,
            prefix,
            start: prefix.length,
            end: prefix.length + swatch.text.length,
            parts: swatch.parts.map((part) => ({ ...part, start: prefix.length + part.start })),
          }
        : undefined,
      text,
      selected: index === cursor,
    }
  })
  const cap = Math.max(3, Math.floor(Number(capacity) || 0))
  const start = Math.max(0, Math.min(Math.max(0, lines.length - cap), cursor - Math.floor(cap / 2)))
  const end = Math.min(lines.length, start + cap)
  const windowed = lines.slice(start, end)
  if (start > 0) windowed[0] = { ...windowed[0], text: `\u2191 ${windowed[0].text.slice(2)}`, clipped: "up" }
  if (end < lines.length) {
    const last = windowed.length - 1
    const keep = Math.max(0, frameWidth - 2)
    const row = windowed[last]
    windowed[last] = {
      ...row,
      text: `${row.text.slice(0, keep)} \u2193`,
      // The two marker columns replace whatever used to be there: trim the
      // hitboxes to the kept prefix so the blank/marker cannot apply a colour.
      swatch: row.swatch ? trimSwatch(row.swatch, keep) : undefined,
      clipped: "down",
    }
  }
  // Clip the final rows (the up/down rewrite can shorten the last one) and
  // keep every swatch span aligned with the text that survived: the TUI
  // renders and hit-tests these exact columns.
  const visible = windowed.map((line) => {
    const text = clip(line.text, frameWidth)
    if (!line.swatch) return { ...line, text }
    return { ...line, text, swatch: trimSwatch(line.swatch, text.length) }
  })
  const mode = effectiveBackground(display)
  const ramp = RAMP_LABELS[effectiveRamp(display)] ?? effectiveRamp(display)
  return {
    title: "Activity display options",
    note:
      mode === "off"
        ? `${BACKGROUND_NOTES.off} \u00b7 per-action fg/bg active`
        : `${BACKGROUND_NOTES[mode] ?? ""} \u00b7 ramp ${ramp} \u00b7 per-action fg active`,
    lines: visible,
    footer:
      "\u2191/\u2193 move \u00b7 \u2190/\u2192 highlight \u00b7 Enter apply/hex \u00b7 click picks \u00b7 r reset all \u00b7 o/Esc close",
    cursor,
  }
}
