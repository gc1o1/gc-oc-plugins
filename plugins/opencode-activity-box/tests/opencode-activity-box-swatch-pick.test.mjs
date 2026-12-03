// Regression for the `o` menu's swatch colour picker: picking a block on one
// row must edit only that row's parameter. The strip window scrolls around the
// row's *highlight*, and the menu state stores one highlight for the focused
// row; when every row read that shared highlight, a single pick scrolled and
// bracketed every other strip onto the picked colour — the whole menu looked
// recoloured. These tests pin the pure model (per-action writes, per-block
// paint, row-scoped highlight, narrow clipping) and the viewer's paint split.
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { GLYPH_ACTIONS, NAMED_COLORS, defaultColorFor, effectiveGlyphColors, paintColor } from "../src/display-options.mjs"
import {
  applyMenuSwatch,
  colorSwatches,
  menuReduce,
  menuRows,
  menuView,
  setMenuAllColors,
  setMenuColor,
  setMenuGlyph,
  swatchHighlight,
  swatchIndexAt,
  swatchLayout,
} from "../src/display-menu.mjs"

const rowAt = (rows, key, slot) =>
  rows.findIndex((row) => row.kind === "color" && row.key === key && row.slot === slot)
const stripAt = (rows, index, name) => rows[index].colors.findIndex((entry) => entry.value === name)
const colorLines = (view) => view.lines.filter((line) => line.kind === "color")
const blocks = (line) => line.swatch.parts.filter((part) => Number.isInteger(part.index))
const allRowAt = (rows, slot) =>
  rows.findIndex((row) => row.kind === "color" && row.all && row.slot === slot)
const KEYS = GLYPH_ACTIONS.map((action) => action.key)

test("one swatch pick edits exactly one action slot and never mutates its input", () => {
  const display = { glyphBackground: "off", glyphColors: { edit: { fg: "green", bg: "#112233" } } }
  const snapshot = structuredClone(display)
  const rows = menuRows(display)
  const shell = rowAt(rows, "shell", "fg")
  const pick = applyMenuSwatch({ cursor: shell }, shell, stripAt(rows, shell, "red"), display)
  assert.equal(pick.changed, true)
  assert.deepEqual(effectiveGlyphColors(pick.display), {
    edit: { fg: "green", bg: "#112233" },
    shell: { fg: "red" },
  })
  // The other channel of the edited action stays unset, and the bag the render
  // path handed in is untouched (no shared mutable object between rows).
  assert.equal(effectiveGlyphColors(pick.display).shell.bg, undefined)
  assert.deepEqual(display, snapshot)
  // Every row still reads its own value out of that bag.
  const after = menuRows(pick.display)
  assert.equal(after[shell].value, "red")
  assert.equal(after[rowAt(after, "edit", "fg")].value, "green")
  assert.equal(after[rowAt(after, "edit", "bg")].value, "#112233")
  assert.equal(after[rowAt(after, "todo", "fg")].value, "green")
})

test("successive picks on different rows accumulate per action and slot", () => {
  let display = { glyphBackground: "off" }
  let state = { cursor: rowAt(menuRows(display), "shell", "fg") }
  const pick = (key, slot, name) => {
    const rows = menuRows(display)
    const index = rowAt(rows, key, slot)
    const result = applyMenuSwatch(state, index, stripAt(rows, index, name), display)
    assert.equal(result.changed, true, `${key}/${slot} ${name} applied`)
    // Only the focused row may carry the pick's highlight; other rows keep
    // theirs from their own stored value.
    const after = menuRows(result.display)
    const view = menuView(result.state, result.display, after.length + 4, 120)
    for (const line of colorLines(view)) {
      const row = after[line.row]
      assert.equal(
        line.swatch.highlight,
        swatchHighlight(result.state, row, line.row === result.state.cursor),
        `${key}/${slot} after ${name}`,
      )
    }
    display = result.display
    state = result.state
  }
  pick("shell", "fg", "red")
  pick("todo", "fg", "green")
  pick("todo", "bg", "blue")
  pick("shell", "fg", "yellow") // same row, second pick replaces the first
  assert.deepEqual(effectiveGlyphColors(display), {
    shell: { fg: "yellow" },
    todo: { fg: "green", bg: "blue" },
  })
  // A later pick on the same slot replaces only that slot; the action's other
  // channel stays untouched.
  const rows = menuRows(display)
  const shell = rowAt(rows, "shell", "fg")
  const repainted = applyMenuSwatch(state, shell, stripAt(rows, shell, "red"), display)
  assert.equal(repainted.changed, true)
  assert.deepEqual(effectiveGlyphColors(repainted.display), {
    shell: { fg: "red" },
    todo: { fg: "green", bg: "blue" },
  })
})

test("invalid, disabled and stale picks leave the whole display untouched", () => {
  const display = { glyphBackground: "time", glyphColors: { task: { fg: "red" } } }
  const rows = menuRows(display)
  const fg = rowAt(rows, "shell", "fg")
  const bg = rowAt(rows, "shell", "bg")
  const inert = (rowIndex, index) => {
    const result = applyMenuSwatch({ cursor: fg }, rowIndex, index, display)
    assert.deepEqual(result.display, undefined, `row ${rowIndex} index ${index} is inert`)
    return result
  }
  // Background rows are disabled while shading is on.
  inert(bg, stripAt(rows, bg, "green"))
  // Out-of-range, fractional and missing row indices are inert: never a
  // fallback to the cursor row, never a clamp onto the last row.
  for (const rowIndex of [-1, rows.length, rows.length + 5, 999, 1.5, undefined, null, "fg", NaN]) {
    inert(rowIndex, stripAt(rows, fg, "green"))
  }
  // Out-of-range swatch indices are inert too: no clamp to the first block or
  // onto the trailing `custom…` prompt.
  for (const index of [-1, -5, rows[fg].colors.length, 999, 1.5, "red", null, NaN]) {
    inert(fg, index)
  }
  // Non-colour rows (headers, background/ramp/glyph/reset) never take a pick.
  const fgHeader = rows.findIndex((row) => row.kind === "header" && row.label === "Foreground colours")
  for (const rowIndex of [0, 1, 2, fgHeader, rows.length - 1]) {
    inert(rowIndex, 1)
  }
  assert.deepEqual(effectiveGlyphColors(display), { task: { fg: "red" } })
})

test("setMenuColor validates the action key, slot and value without touching rows", () => {
  const display = { glyphColors: { shell: { fg: "red", bg: "blue" } } }
  const snapshot = structuredClone(display)
  // Prototype keys are not actions: `in` would accept `constructor`/`toString`.
  for (const key of ["constructor", "toString", "__proto__", "", "nope", "Shell"]) {
    assert.deepEqual(setMenuColor(display, key, "fg", "green"), { rejected: true }, `key ${key}`)
    assert.deepEqual(setMenuGlyph(display, key, "#"), { rejected: true }, `glyph key ${key}`)
  }
  for (const slot of ["fgx", "bgx", "", undefined, null, "FG"]) {
    assert.deepEqual(setMenuColor(display, "shell", slot, "green"), { rejected: true }, `slot ${slot}`)
  }
  for (const value of ["chartreuse", "#12", "#12345", "rgb(1,2,3)", "#12345678"]) {
    assert.deepEqual(setMenuColor(display, "shell", "fg", value), { rejected: true }, `value ${value}`)
  }
  // A rejected edit and an empty answer both leave the bag unchanged; an
  // empty value is no longer a clear.
  assert.deepEqual(display, snapshot)
  assert.deepEqual(setMenuColor({}, "shell", "fg", ""), { rejected: true })
})

test("swatchLayout paints each block from its own palette slot, not the row value", () => {
  const slots = colorSwatches()
  for (const value of ["red", "blue", "#123456", ""]) {
    const layout = swatchLayout(slots, { highlight: 1, value, width: 200 })
    for (const part of layout.parts.filter((entry) => Number.isInteger(entry.index) && entry.value)) {
      assert.equal(part.hex, NAMED_COLORS[part.value], `${part.value} block of a ${value || "unset"} row`)
    }
    // A red row does not repaint the blue block (or any other one) red.
    assert.equal(layout.parts.find((part) => part.value === "blue").hex, NAMED_COLORS.blue)
    assert.notEqual(layout.parts.find((part) => part.value === "blue").hex, NAMED_COLORS.red)
  }
  const hexes = swatchLayout(slots, { value: "red", width: 200 })
    .parts.filter((part) => part.value)
    .map((part) => part.hex)
  assert.equal(new Set(hexes).size, slots.filter((entry) => entry.value).length)
})

test("menuRows reads every colour row's value from its own action slot", () => {
  const display = {
    glyphBackground: "off",
    glyphColors: { shell: { fg: "red" }, todo: { fg: "blue", bg: "green" }, edit: { bg: "#123456" } },
  }
  const rows = menuRows(display)
  const expected = new Map([
    ["shell/fg", "red"],
    ["todo/fg", "blue"],
    ["todo/bg", "green"],
    ["edit/bg", "#123456"],
  ])
  // The bulk rows are covered separately: they resolve the whole channel, so
  // they read `mixed` here rather than one category's token.
  const mixed = rows.filter((entry) => entry.kind === "color" && entry.all)
  assert.equal(mixed.length, 2)
  assert.ok(mixed.every((row) => row.mixed && row.value === "mixed" && row.selected === -1))
  for (const row of rows.filter((entry) => entry.kind === "color" && !entry.all)) {
    const value = expected.get(`${row.key}/${row.slot}`) ?? defaultColorFor(row.key)
    assert.equal(row.value, value, `${row.key} ${row.slot}`)
    // The marker follows this row's concrete value: its palette block, or the
    // `custom…` entry for an off-palette hex. A row is never unset.
    const stored = row.colors.findIndex((entry) => !entry.custom && entry.value === value)
    const selected = stored >= 0 ? stored : row.colors.length - 1
    assert.equal(row.selected, selected, `${row.key} ${row.slot} marker`)
  }
})

test("only the focused row carries the shared pick highlight", () => {
  const display = { glyphBackground: "off", glyphColors: { task: { fg: "red" } } }
  const rows = menuRows(display)
  const task = rowAt(rows, "task", "fg")
  const shell = rowAt(rows, "shell", "fg")
  const red = stripAt(rows, task, "red")
  const state = { cursor: task, swatch: red }
  // The helper itself is row-scoped: an unfocused row ignores the shared index.
  assert.equal(swatchHighlight(state, rows[task], true), red)
  assert.equal(swatchHighlight(state, rows[shell], false), rows[shell].selected)
  assert.equal(swatchHighlight(state, rows[shell]), red, "the cursor row's call keeps its default")
  // The view brackets/scrolled only the focused strip: one pick cannot move
  // every other row's marker onto the picked colour.
  for (const width of [20, 26, 34, 60, 120]) {
    const view = menuView(state, display, rows.length + 4, width)
    for (const line of colorLines(view)) {
      const row = rows[line.row]
      if (line.row === task) {
        assert.equal(line.swatch.highlight, red)
        assert.deepEqual(
          blocks(line).filter((part) => part.selected).map((part) => part.value),
          ["red"],
        )
      } else {
        assert.equal(line.swatch.highlight, row.selected, `${line.label} at width ${width}`)
        if (line.mixed) {
          // A bulk row whose categories disagree selects no block and, while
          // unfocused, shows no bracket either.
          assert.equal(row.selected, -1)
          assert.equal(line.swatch.highlight, -1)
          assert.equal(blocks(line).filter((part) => part.selected).length, 0)
          assert.equal(blocks(line).some((part) => part.stored), false)
        } else {
          assert.equal(blocks(line).filter((part) => part.selected).length, 1)
          assert.equal(blocks(line).find((part) => part.selected).value, row.value)
        }
      }
    }
    // Narrow frames window each strip around its own highlight: the marked
    // block is the focused row's pick and each neighbour's own stored colour
    // at every width, so no strip is dragged onto the picked colour.
  }
})

test("narrow clipping keeps every visible block its own colour", () => {
  const slots = colorSwatches()
  const palette = slots.filter((entry) => entry.value)
  for (const width of [3, 4, 5, 6, 8, 10, 12, 16, 20, 30, 40]) {
    for (const highlight of [0, 1, 5, slots.length - 1]) {
      const layout = swatchLayout(slots, { highlight, value: "red", width })
      const visible = layout.parts.filter((part) => Number.isInteger(part.index))
      assert.ok(visible.length >= 1, `width ${width} keeps the selection block`)
      for (const part of visible) {
        if (!part.value) continue
        assert.equal(part.hex, NAMED_COLORS[part.value], `width ${width} highlight ${highlight}`)
      }
      if (width >= 8) {
        const hexes = visible.filter((part) => part.value).map((part) => part.hex)
        assert.ok(new Set(hexes).size > 1, `width ${width}: clipped blocks stay distinct (${hexes.join(",")})`)
      }
      // A block cut by the edge keeps its paint and its text is a prefix.
      for (const part of visible) assert.ok(part.start + part.text.length <= width)
      const paletteHexes = new Set(palette.map((entry) => entry.hex))
      for (const part of visible) if (part.value) assert.ok(paletteHexes.has(part.hex))
    }
  }
})

test("viewer paints each swatch block from its own hex, not the row or menu highlight", () => {
  const source = readFileSync(new URL("../src/tui.tsx", import.meta.url), "utf8")
  const start = source.indexOf("const menuRowParts = (line) => {")
  const end = source.indexOf("// PathLink's press/release idiom per swatch", start)
  assert.ok(start > 0 && end > start, "menuRowParts is present")
  const split = source.slice(start, end)
  // The block cells take the part's own paint; the row fallback only fills
  // chrome (label, brackets, suffix), never a palette block.
  assert.match(split, /part\.hex \|\| fg/)
  assert.doesNotMatch(split, /part\.hex \|\| (?:line|swatch)\.value/)
  assert.doesNotMatch(split, /hex:\s*(?:line|swatch)\.value/)
  // Disabled rows are the documented greyed/inert exception; the enabled path
  // is decided per part, so no single colour is forced over the strip.
  assert.match(split, /line\.disabled \? colors\.muted : part\.hex \|\| fg/)
  const cellStart = source.indexOf("const SwatchCell = (p)")
  const cellEnd = source.indexOf("const MenuRow = (p)", cellStart)
  assert.ok(cellStart > 0 && cellEnd > cellStart, "SwatchCell is present")
  const cell = source.slice(cellStart, cellEnd)
  assert.match(cell, /fg=\{p\.line\.disabled \? colors\.muted : p\.part\.hex \|\| menuLineFg\(p\.line\)\}/)
  // The selection wash is a background behind the block, never its fg.
  assert.match(cell, /bg=\{!p\.line\.disabled && \(p\.part\.selected \|\| hover\(\)\) \? "#5a5a5a" : undefined\}/)
  assert.doesNotMatch(cell, /fg=\{[^}]*selected/)
  // The view passes the row's focus to the highlight resolver: that gate is
  // what keeps a pick from scrolling every other strip.
  const menu = readFileSync(new URL("../src/display-menu.mjs", import.meta.url), "utf8")
  assert.match(menu, /swatchHighlight\(state, row, index === cursor\)/)
  assert.match(menu, /if \(focused && Number\.isInteger\(state\?\.swatch\)\)/)
})

test("a bulk foreground pick writes every category and leaves backgrounds alone", () => {
  const display = {
    glyphBackground: "off",
    glyphColors: { shell: { fg: "blue", bg: "#112233" }, edit: { fg: "yellow" } },
  }
  const snapshot = structuredClone(display)
  const rows = menuRows(display)
  const all = allRowAt(rows, "fg")
  const pick = applyMenuSwatch({ cursor: all }, all, stripAt(rows, all, "red"), display)
  assert.equal(pick.changed, true)
  const colors = effectiveGlyphColors(pick.display)
  assert.deepEqual(Object.keys(colors).sort(), [...KEYS].sort())
  for (const action of GLYPH_ACTIONS) {
    assert.equal(colors[action.key].fg, "red", action.key)
    // The other channel is untouched: only the pre-existing shell bg stays.
    assert.equal(colors[action.key].bg, action.key === "shell" ? "#112233" : undefined, action.key)
  }
  // The bag the caller handed in is untouched, and re-applying the same bulk
  // colour reports no stored-token change.
  assert.deepEqual(display, snapshot)
  const again = applyMenuSwatch({ cursor: all }, all, stripAt(rows, all, "red"), pick.display)
  assert.equal(again.changed, false)
  assert.deepEqual(effectiveGlyphColors(again.display), colors)
})

test("a bulk background pick writes every category and leaves foregrounds alone", () => {
  const display = { glyphBackground: "off", glyphColors: { shell: { fg: "blue", bg: "yellow" } } }
  const snapshot = structuredClone(display)
  const rows = menuRows(display)
  const all = allRowAt(rows, "bg")
  assert.equal(rows[all].disabled, false)
  const pick = applyMenuSwatch({ cursor: all }, all, stripAt(rows, all, "green"), display)
  assert.equal(pick.changed, true)
  const colors = effectiveGlyphColors(pick.display)
  for (const action of GLYPH_ACTIONS) {
    assert.equal(colors[action.key].bg, "green", action.key)
    assert.equal(colors[action.key].fg, action.key === "shell" ? "blue" : undefined, action.key)
  }
  assert.deepEqual(display, snapshot)
})

test("a per-row pick after a bulk pick overrides only that category", () => {
  const seeded = setMenuAllColors({ glyphBackground: "off" }, "fg", "red")
  assert.equal(seeded.changed, true)
  const rows = menuRows(seeded.display)
  const shell = rowAt(rows, "shell", "fg")
  const pick = applyMenuSwatch({ cursor: shell }, shell, stripAt(rows, shell, "blue"), seeded.display)
  assert.equal(pick.changed, true)
  const colors = effectiveGlyphColors(pick.display)
  for (const action of GLYPH_ACTIONS) {
    assert.equal(colors[action.key].fg, action.key === "shell" ? "blue" : "red", action.key)
  }
  // The bulk row now disagrees again, names `mixed` and selects no block.
  const after = menuRows(pick.display)
  const bulk = after[allRowAt(after, "fg")]
  assert.equal(bulk.mixed, true)
  assert.equal(bulk.value, "mixed")
  assert.equal(bulk.selected, -1)
})

test("bulk rows open their sections and start mixed", () => {
  const rows = menuRows({})
  const fgHeader = rows.findIndex((row) => row.kind === "header" && row.label === "Foreground colours")
  const bgHeader = rows.findIndex((row) => row.kind === "header" && row.label === "Background colours")
  assert.equal(rows[fgHeader + 1].label, "All foregrounds")
  assert.equal(rows[fgHeader + 1].all, true)
  assert.equal(rows[fgHeader + 1].slot, "fg")
  assert.equal(rows[fgHeader + 2].label, "Shell fg")
  assert.equal(rows[bgHeader + 1].label, "All backgrounds")
  assert.equal(rows[bgHeader + 1].all, true)
  assert.equal(rows[bgHeader + 1].slot, "bg")
  assert.equal(rows[bgHeader + 2].label, "Shell bg")
  for (const index of [fgHeader + 1, bgHeader + 1]) {
    assert.equal(rows[index].mixed, true, rows[index].label)
    assert.equal(rows[index].value, "mixed")
    assert.equal(rows[index].selected, -1)
  }
  // Foregrounds stay editable in every mode; backgrounds are inert while
  // shading is on, exactly like the per-category bg rows.
  assert.equal(rows[fgHeader + 1].disabled, false)
  assert.equal(rows[bgHeader + 1].disabled, true)
  assert.equal(menuRows({ glyphBackground: "off" })[bgHeader + 1].disabled, false)
})

test("a uniform bulk row names its colour and selects its block", () => {
  const uniform = setMenuAllColors({}, "fg", "red").display
  const fgHeader = menuRows(uniform).findIndex(
    (row) => row.kind === "header" && row.label === "Foreground colours",
  )
  const row = menuRows(uniform)[fgHeader + 1]
  assert.equal(row.mixed, false)
  assert.equal(row.value, "red")
  assert.equal(row.selected, row.colors.findIndex((entry) => entry.value === "red"))
  // `gray` and `grey` paint the same colour, so they count as uniform and the
  // row names the strip's own token.
  const grey = {
    glyphBackground: "off",
    glyphColors: Object.fromEntries(
      GLYPH_ACTIONS.map((action, index) => [action.key, { fg: index % 2 ? "grey" : "gray" }]),
    ),
  }
  const greyRow = menuRows(grey)[fgHeader + 1]
  assert.equal(greyRow.mixed, false)
  assert.equal(greyRow.value, "gray")
  assert.equal(greyRow.selected, greyRow.colors.findIndex((entry) => entry.value === "gray"))
})

test("bulk picks land from the rendered strip at wide and narrow widths", () => {
  for (const width of [120, 30, 20]) {
    const display = { glyphBackground: "off" }
    const rows = menuRows(display)
    const all = allRowAt(rows, "fg")
    const view = menuView({ cursor: 0 }, display, rows.length + 4, width)
    const line = view.lines.find((entry) => entry.row === all)
    assert.ok(line && line.all && line.mixed, `width ${width}`)
    // Unfocused and mixed: no bracket, no stored block, window from the start.
    assert.equal(line.swatch.highlight, -1)
    assert.equal(line.swatch.selected, -1)
    assert.equal(blocks(line)[0].index, 0, `width ${width} starts at block 0`)
    assert.equal(/[\[\]]/.test(line.swatch.text), false, `width ${width}: ${line.swatch.text}`)
    const visible = blocks(line).filter((part) => part.value)
    assert.ok(visible.length >= 1, `width ${width} shows a pickable block`)
    const block = visible[visible.length - 1]
    const pick = applyMenuSwatch({ cursor: 0 }, all, block.index, display)
    assert.equal(pick.changed, true, `width ${width}`)
    for (const action of GLYPH_ACTIONS) {
      assert.equal(effectiveGlyphColors(pick.display)[action.key].fg, block.value, `${width} ${action.key}`)
    }
  }
})

test("the backgrounds bulk row is inert while shaded and prompts on custom", () => {
  const rows = menuRows({})
  const bgAll = allRowAt(rows, "bg")
  assert.equal(rows[bgAll].disabled, true)
  for (const action of ["left", "right"]) {
    const result = menuReduce({ cursor: bgAll, swatch: 1 }, action, {})
    assert.equal(result.display, undefined)
    assert.equal(result.state.swatch, 1)
  }
  assert.equal(menuReduce({ cursor: bgAll, swatch: 1 }, "enter", {}).prompt, undefined)
  assert.equal(applyMenuSwatch({ cursor: bgAll }, bgAll, 1, {}).display, undefined)
  // Shading off enables the same path and paints every background.
  const off = { glyphBackground: "off" }
  const offRows = menuRows(off)
  const bgOff = allRowAt(offRows, "bg")
  const applied = menuReduce({ cursor: bgOff, swatch: 1 }, "enter", off)
  assert.equal(applied.changed, true)
  assert.equal(applied.display.glyphColors.failure.bg, "green")
  assert.equal(applied.display.glyphColors.running.bg, "green")
})

test("Enter on a bulk row applies the block or opens a bulk prompt", () => {
  const display = { glyphBackground: "off" }
  const rows = menuRows(display)
  const fgAll = allRowAt(rows, "fg")
  const custom = rows[fgAll].colors.length - 1
  // Mixed row: the highlighted block applies to every category (no prompt,
  // because there is no stored block to re-apply).
  const applied = menuReduce({ cursor: fgAll, swatch: 0 }, "enter", display)
  assert.equal(applied.prompt, undefined)
  assert.equal(applied.changed, true)
  for (const action of GLYPH_ACTIONS) {
    assert.equal(applied.display.glyphColors[action.key].fg, "red")
  }
  // `custom…` opens a prompt that names the bulk target and carries no key.
  const prompted = menuReduce({ cursor: fgAll, swatch: custom }, "enter", display)
  assert.equal(prompted.display, undefined)
  assert.equal(prompted.prompt.kind, "color")
  assert.equal(prompted.prompt.all, true)
  assert.equal("key" in prompted.prompt, false)
  assert.equal(prompted.prompt.slot, "fg")
  assert.equal(prompted.prompt.label, "All foregrounds")
  assert.equal(prompted.prompt.value, "", "mixed bulk prompt has no colour to prefill")
  // A uniform row re-applying its stored block prompts too (the existing
  // `at === row.selected` rule), through Enter and through a custom click.
  const uniform = applied.display
  const urows = menuRows(uniform)
  const uall = allRowAt(urows, "fg")
  assert.equal(urows[uall].mixed, false)
  assert.equal(urows[uall].selected, 0)
  const reenter = menuReduce({ cursor: uall, swatch: 0 }, "enter", uniform)
  assert.equal(reenter.display, undefined)
  assert.equal(reenter.prompt.all, true)
  assert.equal(reenter.prompt.value, "red")
  const click = applyMenuSwatch({ cursor: uall }, uall, custom, uniform)
  assert.equal(click.prompt.all, true)
  assert.equal(click.prompt.slot, "fg")
  assert.equal(click.prompt.label, "All foregrounds")
})

test("a mixed bulk prompt prefills no colour, a uniform one its token", () => {
  const display = { glyphBackground: "off" }
  const rows = menuRows(display)
  const fgAll = allRowAt(rows, "fg")
  const custom = rows[fgAll].colors.length - 1
  assert.equal(rows[fgAll].mixed, true)
  // Keyboard Enter on `custom…`: a bulk prompt whose prefill is empty, never
  // the literal `mixed` state marker (which the host would reject).
  const keyed = menuReduce({ cursor: fgAll, swatch: custom }, "enter", display)
  assert.equal(keyed.display, undefined)
  assert.equal(keyed.prompt.all, true)
  assert.equal(keyed.prompt.slot, "fg")
  assert.equal(keyed.prompt.value, "")
  // The mouse path builds the same prompt.
  const clicked = applyMenuSwatch({ cursor: fgAll }, fgAll, custom, display)
  assert.equal(clicked.display, undefined)
  assert.equal(clicked.prompt.all, true)
  assert.equal(clicked.prompt.value, "")
  // A uniform bulk row still names its colour, through both creators.
  const uniform = menuReduce({ cursor: fgAll, swatch: 0 }, "enter", display).display
  const urows = menuRows(uniform)
  const uall = allRowAt(urows, "fg")
  const ucustom = urows[uall].colors.length - 1
  assert.equal(urows[uall].mixed, false)
  assert.equal(urows[uall].value, "red")
  const uniformKey = menuReduce({ cursor: uall, swatch: ucustom }, "enter", uniform)
  assert.equal(uniformKey.prompt.all, true)
  assert.equal(uniformKey.prompt.value, "red")
  const uniformClick = applyMenuSwatch({ cursor: uall }, uall, ucustom, uniform)
  assert.equal(uniformClick.prompt.all, true)
  assert.equal(uniformClick.prompt.value, "red")
  // Normal per-row prompts are unchanged.
  const shell = rowAt(urows, "shell", "fg")
  const normal = applyMenuSwatch({ cursor: shell }, shell, urows[shell].colors.length - 1, uniform)
  assert.equal(normal.prompt.all, undefined)
  assert.equal(normal.prompt.value, "red")
})

test("reset restores the initial mixed bulk rows", () => {
  const display = setMenuAllColors({ glyphBackground: "off" }, "fg", "red").display
  const rows = menuRows(display)
  const reset = menuReduce({ cursor: allRowAt(rows, "fg") }, "reset", display)
  assert.deepEqual(effectiveGlyphColors(reset.display), {})
  const after = menuRows(reset.display)
  for (const slot of ["fg", "bg"]) {
    const row = after[allRowAt(after, slot)]
    assert.equal(row.mixed, true, slot)
    assert.equal(row.value, "mixed")
    assert.equal(row.selected, -1)
  }
})

test("swatchLayout leaves an unfocused mixed row unbracketed and unselected", () => {
  const slots = colorSwatches()
  const mixedRow = { colors: slots, selected: -1, mixed: true }
  assert.equal(swatchHighlight({ swatch: 5 }, mixedRow, false), -1)
  assert.equal(swatchHighlight({}, mixedRow, true), 0)
  assert.equal(swatchHighlight({ swatch: 3 }, mixedRow, true), 3)
  for (const width of [0, 1, 2, 3, 5, 8, 12, 20, 40, 80]) {
    const layout = swatchLayout(slots, { highlight: -1, mixed: true, width })
    assert.equal(layout.highlight, -1, `width ${width}`)
    assert.equal(layout.selected, -1)
    assert.equal(layout.current, "mixed")
    assert.equal(layout.mixed, true)
    assert.equal(layout.start, 0)
    assert.equal(layout.parts.some((part) => part.stored), false)
    assert.equal(/[\[\]]/.test(layout.text), false, `width ${width}: ${JSON.stringify(layout.text)}`)
    assert.ok(layout.text.length <= width, `width ${width}: ${JSON.stringify(layout.text)}`)
    for (const part of layout.parts) assert.ok(part.start + part.text.length <= width)
    if (width >= 2) {
      assert.ok(layout.parts.some((part) => part.index === 0), `width ${width} starts at block 0`)
    }
  }
  // The whole strip fits and names the mixed state; a focused mixed row
  // still brackets its highlight so the arrows have a cursor.
  const wide = swatchLayout(slots, { highlight: -1, mixed: true, width: 80 })
  assert.match(wide.text, / mixed$/)
  const focused = swatchLayout(slots, { highlight: 2, mixed: true, width: 80 })
  assert.equal(focused.highlight, 2)
  assert.equal(focused.selected, -1)
  assert.match(focused.text, /\[■\]/)
})

test("a bulk grey pick names the strip's gray block", () => {
  const picked = setMenuAllColors({ glyphBackground: "off" }, "fg", "grey")
  assert.equal(picked.changed, true)
  const colors = effectiveGlyphColors(picked.display)
  for (const action of GLYPH_ACTIONS) {
    // The stored token is the normalizer's `grey`, and every category paints
    // the same hex as the strip's `gray` block.
    assert.equal(colors[action.key].fg, "grey", action.key)
    assert.equal(paintColor(colors[action.key].fg), NAMED_COLORS.gray, action.key)
  }
  const rows = menuRows(picked.display)
  const bulk = rows[allRowAt(rows, "fg")]
  assert.equal(bulk.mixed, false)
  assert.equal(bulk.value, "gray")
  assert.equal(bulk.colors[bulk.selected].value, "gray")
  assert.equal(bulk.colors[bulk.selected].hex, NAMED_COLORS.gray)
})

test("the bulk background row reports only real, uniform backgrounds", () => {
  const bulkOf = (display) => menuRows(display).find((row) => row.all && row.slot === "bg")
  // Nothing stored: the per-category rows still *show* their green default,
  // but no background actually paints, so the bulk row is mixed.
  const unset = { glyphBackground: "off" }
  const noBackground = bulkOf(unset)
  assert.equal(noBackground.mixed, true)
  assert.equal(noBackground.value, "mixed")
  assert.equal(noBackground.selected, -1)
  assert.equal(
    menuRows(unset).find((row) => row.kind === "color" && row.key === "shell" && row.slot === "bg").value,
    defaultColorFor("shell"),
  )
  // One key left unset among explicit backgrounds: still mixed.
  const oneUnset = {
    glyphBackground: "off",
    glyphColors: Object.fromEntries(
      GLYPH_ACTIONS.filter((action) => action.key !== "shell").map((action) => [action.key, { bg: "green" }]),
    ),
  }
  const partial = bulkOf(oneUnset)
  assert.equal(partial.mixed, true)
  assert.equal(partial.value, "mixed")
  assert.equal(partial.selected, -1)
  // Explicit and identical: uniform, naming the strip block.
  const explicit = {
    glyphBackground: "off",
    glyphColors: Object.fromEntries(GLYPH_ACTIONS.map((action) => [action.key, { bg: "blue" }])),
  }
  const uniform = bulkOf(explicit)
  assert.equal(uniform.mixed, false)
  assert.equal(uniform.value, "blue")
  assert.equal(uniform.colors[uniform.selected].value, "blue")
})

test("a narrow window's down marker is not a clickable swatch", () => {
  const view = menuView({ cursor: 22 }, {}, 3, 20)
  const last = view.lines.at(-1)
  assert.ok(last.all && last.clipped === "down")
  assert.match(last.text, / \u2193$/)
  for (const part of last.swatch.parts) {
    assert.ok(part.start + part.text.length <= last.text.length)
    if (Number.isInteger(part.index)) {
      assert.equal(last.text.slice(part.start, part.start + part.text.length), part.text)
    }
  }
  // The marker and the blank before it route nowhere; a surviving block does.
  assert.equal(swatchIndexAt(last, last.text.length - 2), -1)
  assert.equal(swatchIndexAt(last, last.text.length - 1), -1)
  const first = last.swatch.parts.find((part) => Number.isInteger(part.index))
  assert.ok(first)
  assert.equal(swatchIndexAt(last, first.start), first.index)
  // Every line of a narrow view keeps its painted spans and text in step.
  for (const width of [12, 16, 20, 26]) {
    for (const line of menuView({ cursor: 22 }, {}, 3, width).lines) {
      if (!line.swatch) continue
      for (const part of line.swatch.parts) {
        assert.ok(part.start + part.text.length <= line.text.length, `width ${width}: ${part.text}`)
        if (Number.isInteger(part.index)) {
          assert.equal(
            line.text.slice(part.start, part.start + part.text.length),
            part.text,
            `width ${width}: ${line.label} ${JSON.stringify(part.text)}`,
          )
        }
      }
    }
  }
})
