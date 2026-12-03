import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { glyphPanelReveal, glyphPanelWindow, stripRun } from "../src/activity-items.mjs"

test("glyph panel scrolls the entire run in stable rows of twenty", () => {
  const items = Array.from({ length: 103 }, (_, i) => ({ id: `${i}`, icon: "x", turn: 1, req: 1 }))
  const cells = stripRun(items, "52")
  const top = glyphPanelWindow(cells, 20, 2, 0)
  assert.equal(top.total, 6)
  assert.deepEqual(top.rows.map((row) => row.length), [20, 20])
  assert.equal(top.rows[0][0].req, 1)
  const bottom = glyphPanelWindow(cells, 20, 2, 100)
  assert.equal(bottom.start, 4)
  assert.equal(bottom.rows.at(-1).at(-1).id, "102")
  assert.equal(glyphPanelWindow(cells, 20, 2, -3).start, 0)
  assert.equal(glyphPanelReveal(cells, 20, 2, 0), 1)
  assert.equal(glyphPanelReveal(cells, 20, 2, 4), 2)
  assert.equal(glyphPanelReveal(cells, 20, 2, 1), 1)
})

test("request markers, task separators and resizing retain correct selection", () => {
  const items = [{ id: "a", icon: "@", turn: 1, req: 1 }, { id: "b", icon: ">", turn: 2, req: 2 }]
  const cells = stripRun(items, "req:2")
  assert.equal(cells.filter((cell) => cell.sep).length, 3)
  assert.equal(cells.find((cell) => cell.current).req, 2)
  assert.equal(glyphPanelReveal(cells, 2, 1, 0), 2)
  assert.equal(glyphPanelReveal(cells, 20, 1, 9), 0)
  assert.deepEqual(glyphPanelWindow([], 0, 0, 3).rows, [])
})

test("viewer places the scrollable glyph panel beside the body and retains arrow bindings", () => {
  const source = readFileSync(new URL("../src/tui.tsx", import.meta.url), "utf8")
  const viewer = source.slice(source.indexOf("function ActivityViewer(props)"), source.indexOf("export default Plugin.define"))
  // The panel packs as many glyphs per row as the sidebar field measured,
  // capped so the body stays usable on a narrow terminal.
  assert.match(viewer, /Math\.min\(side > 0 \? side : 20, panelWidth\(\) - 22\)/)
  assert.match(viewer, /glyphPanelReveal\(glyphRun\(\), glyphWidth\(\), glyphHeight\(\), top\)/)
  assert.match(viewer, /onMouseScroll={[\s\S]*scrollGlyphs\(-3\)/)
  assert.match(viewer, /onMouseDown={[\s\S]*dragGlyphBar\(e\)/)
  assert.match(viewer, /bind: "left",\s*run: \(\) => \(menu\(\) \? menuAction\("left"\) : props\.onWalk\(-1\)\)/)
  assert.match(viewer, /bind: "right",\s*run: \(\) => \(menu\(\) \? menuAction\("right"\) : props\.onWalk\(1\)\)/)
  // Ctrl+arrows hop one whole panel row of strip cells, in both directions.
  assert.match(viewer, /bind: "ctrl\+left,ctrl\+up",\s*run: \(\) => \{\s*if \(!menu\(\)\) jumpRow\(-1\)/)
  assert.match(viewer, /bind: "ctrl\+right,ctrl\+down",\s*run: \(\) => \{\s*if \(!menu\(\)\) jumpRow\(1\)/)
  assert.match(viewer, /stripRowJump\(props\.items\(\), mark\(\)\.id, glyphWidth\(\), dir\)/)
})

test("viewer wires the display options menu into the keymap and the live glyph column", () => {
  const source = readFileSync(new URL("../src/tui.tsx", import.meta.url), "utf8")
  const viewer = source.slice(source.indexOf("function ActivityViewer(props)"), source.indexOf("export default Plugin.define"))
  // `o` toggles the menu; `r` resets all; Esc backs out of the menu first.
  assert.match(viewer, /bind: "o",\s*run: \(\) => \(menu\(\) \? closeMenu\(\) : openMenu\(\)\)/)
  assert.match(viewer, /bind: "r",\s*run: \(\) => \{\s*if \(menu\(\)\) menuAction\("reset"\)/)
  assert.match(viewer, /bind: "escape",\s*run: \(\) => \(menu\(\) \? menuAction\("back"\) : props\.panel\.close\(\)\)/)
  // Arrows move/step the menu while it is open, and keep their viewer
  // meaning otherwise.
  assert.match(viewer, /bind: "up",\s*run: \(\) => \(menu\(\) \? menuAction\("up"\) : by\(-1\)\)/)
  assert.match(viewer, /bind: "down",\s*run: \(\) => \(menu\(\) \? menuAction\("down"\) : by\(1\)\)/)
  // The pure reducer owns edits; the viewer persists every returned bag and
  // repaints the glyph column from it (live preview).
  assert.match(viewer, /menuReduce\(menuState\(\), action, props\.display\)/)
  assert.match(viewer, /props\.onDisplay\?\.\(next\)/)
  assert.match(viewer, /setMenuGlyph\(props\.display, row\.key, answer\)/)
  assert.match(viewer, /setMenuColor\(props\.display, row\.key, row\.slot, answer\)/)
  assert.match(viewer, /stripRun\(props\.items\(\), mark\(\)\.id, props\.display\)/)
  assert.match(viewer, /remapGlyph\(cell\.glyph, glyphMap\)/)
  // The selected ramp paints each strip cell's tile for the glyph's ink (the
  // configured foreground when set, else the semantic tone); per-action fg/bg
  // apply through the same pure paint resolver as the sidebar, with the
  // status row (failure/running) as the paint key and the base action as its
  // fallback. A foreground reaches the cell's fg prop in every mode.
  assert.match(viewer, /rampTile\(paint\.fg, cell\.ramp \?\? effectiveRamp\(props\.display\), cell\.heat\)/)
  assert.match(viewer, /glyphActionKey\(cell\.icon, props\.display\)/)
  assert.match(viewer, /glyphStatusKey\(cell\.icon, props\.display\)/)
  assert.match(viewer, /glyphPaint\([\s\S]*?cell\.req != null \? "request" : statusKey \|\| actionKey/)
  // The viewer header's leading glyph uses the same configured remap and the
  // same paint fg as the column, so a remapped failure/running glyph shows
  // there too and its configured foreground applies on the ramp.
  assert.match(viewer, /const headerGlyph = \(\) => remapGlyph\(glyphChar\(item\(\)\.icon\), effectiveGlyphs\(props\.display\)\)/)
  assert.match(viewer, /const headerPaint = \(\) => \{[\s\S]*?glyphPaint\(props\.display, statusKey \|\| actionKey, tone, actionKey\)/)
  assert.match(viewer, /fg=\{headerPaint\(\)\.fg\}>\{headerGlyph\(\)\}/)
  assert.match(viewer, /fg=\{p\.current \? "#000000" : p\.fg\}/)
  assert.match(viewer, /<GlyphCell id=\{cell\.id\} glyph=\{cell\.glyph\} fg=\{paint\.fg\} bg=\{paint\.bg\} tile=\{tile\}/)
  assert.match(viewer, /bg=\{p\.current \? "#ffff00" : hover\(\) \? "#5a5a5a" : \(p\.bg \?\? p\.tile\)\}/)
  // Disabled (ramp while shading is off) menu rows paint muted.
  assert.match(viewer, /line\.selected \? colors\.accent : line\.disabled \|\| line\.kind === "header" \? colors\.muted : colors\.base/)
  assert.match(viewer, /<MenuBox \/>/)
  assert.match(viewer, /menuFrame\(\)\.footer/)
  // Colour rows paint a swatch strip and each block is a PathLink-style
  // press/release target: the pick applies that exact index through the pure
  // reducer, on the row the block came from, without selecting that row.
  assert.match(viewer, /const swatchClick = \(line, index\) => \{\s*if \(!menu\(\)\) return\s*applyMenuResult\(applyMenuSwatch\(menuState\(\), line\.row, index, props\.display\)\)/)
  assert.match(viewer, /const SwatchCell = \(p\) => \{[\s\S]*?onMouseUp=\{\(e\) => \{[\s\S]*?swatchClick\(p\.line, p\.part\.index\)/)
  assert.match(viewer, /Math\.abs\(e\.x - downX\) <= 2/)
  assert.match(viewer, /bg=\{!p\.line\.disabled && \(p\.part\.selected \|\| hover\(\)\) \? "#5a5a5a" : undefined\}/)
  assert.match(viewer, /fg=\{p\.line\.disabled \? colors\.muted : p\.part\.hex \|\| menuLineFg\(p\.line\)\}/)
  assert.match(viewer, /<SwatchCell line=\{p\.line\} part=\{part\.part\} text=\{part\.text\} \/>/)
})

test("sidebar glyph field reads the same display options as the viewer", () => {
  const source = readFileSync(new URL("../src/tui.tsx", import.meta.url), "utf8")
  const list = source.slice(source.indexOf("function ActivityList"), source.indexOf("function ActivityViewer"))
  assert.match(list, /const mode = props\.display\?\.glyphBackground \?\? "time"/)
  assert.match(list, /glyphTiles\(list\.filter\(\(entry\) => !entry\.mark\), mode, props\.display\)/)
  assert.match(list, /const glyphMap = effectiveGlyphs\(props\.display\)/)
  assert.match(list, /const ramp = effectiveRamp\(props\.display\)/)
  assert.match(list, /glyphTone\(item, props\.display\)/)
  assert.match(list, /const actionKey = glyphActionKey\(item\.icon, props\.display\)/)
  assert.match(list, /const statusKey = glyphStatusKey\(item\.icon, props\.display\)/)
  assert.match(list, /glyphPaint\(props\.display, statusKey \|\| actionKey, tone, actionKey\)/)
  assert.match(list, /tile: mode === "off" \|\| heat == null \? null : rampTile\(paint\.fg, ramp, heat\)/)
  // The sidebar field passes the resolved paint fg to the cell itself (not
  // only to the tile), so a configured foreground shows under shading too.
  assert.match(list, /fg=\{paint\.fg\}/)
  assert.match(list, /fg=\{fg\}\s*bg=\{bg \?\? tile \?\? undefined\}/)
  // With shading off the configured per-action background wins; otherwise
  // the ramp tile does. The request marker resolves the `request` colors.
  assert.match(list, /bg=\{bg \?\? tile \?\? undefined\}/)
  assert.match(list, /glyphPaint\(props\.display, "request", colors\.orange\)/)
  // The hover row's leading glyph wears the same paint fg, not the muted
  // description colour.
  assert.match(list, /const hoverPaint = \(\) => \{[\s\S]*?glyphPaint\(props\.display, statusKey \|\| actionKey, tone, actionKey\)/)
  assert.match(list, /fg=\{hoverPaint\(\)\?\.fg\}/)
  assert.match(list, /glyph: remapGlyph\(glyphChar\(item\.icon\), glyphMap\)/)
  assert.match(list, /glyph=\{remapGlyph\(":", effectiveGlyphs\(props\.display\)\)\}/)
  // Setup loads with the documented precedence and persists atomically.
  assert.match(source, /readDisplayOptions\(context\.options\)/)
  assert.match(source, /saveDisplayOptions\(clean\)/)
  assert.match(source, /display=\{display\(\)\}/)
  assert.match(source, /onDisplay=\{applyDisplay\}/)
})

test("viewer renders a code block's [cp] chip inline on its closing fence row", () => {
  const source = readFileSync(new URL("../src/tui.tsx", import.meta.url), "utf8")
  const viewer = source.slice(source.indexOf("function ActivityViewer(props)"), source.indexOf("export default Plugin.define"))
  // A body row carrying a copyChip splits its plain text at the trailing
  // chip and renders the chip as a clickable PathLink with the block payload.
  assert.match(viewer, /if \(line\.copyChip\) \{/)
  assert.match(viewer, /const chipText = chip\.text \|\| "\[cp\]"/)
  assert.match(viewer, /line\.text\.slice\(0, at\)/)
  // Table rows keep their own [cp] button path.
  assert.match(viewer, /if \(line\.role === "table-btn"\) \{/)
})

test("viewer gives table buttons and inline chips one keyboard copy path", () => {
  const source = readFileSync(new URL("../src/tui.tsx", import.meta.url), "utf8")
  const viewer = source.slice(source.indexOf("function ActivityViewer(props)"), source.indexOf("export default Plugin.define"))
  // OpenTUI is unavailable in unit tests (no real interaction): these source
  // assertions document that both copy controls share activateCopy, that Tab
  // walks the document's copy controls, and Enter/Space activate the marked
  // one — the same copyTable path the mouse uses.
  assert.match(viewer, /const activateCopy = \(line\) => \{[\s\S]*?copyTable\(line\.copyChip \? \(line\.copyChip\.copy \?\? ""\) : \(line\.copy \?\? ""\)\)/)
  assert.match(viewer, /const focusCopy = \(line\) => \{[\s\S]*?setCopyFocus\(line\)[\s\S]*?activateCopy\(line\)/)
  assert.match(viewer, /const isCopyLine = \(line\) => line\?\.role === "table-btn" \|\| Boolean\(line\?\.copyChip\)/)
  assert.match(viewer, /const copyLines = \(\) => doc\(\)\.filter\(isCopyLine\)/)
  assert.match(viewer, /if \(line\.copyChip\)[\s\S]*?onClick=\{\(\) => focusCopy\(line\)\}/)
  assert.match(viewer, /if \(line\.role === "table-btn"\)[\s\S]*?onClick=\{\(\) => focusCopy\(line\)\}/)
  assert.match(viewer, /bind: "tab",\s*run: \(\) => \{\s*if \(!menu\(\)\) walkCopy\(1\)/)
  assert.match(viewer, /bind: "shift\+tab",\s*run: \(\) => \{\s*if \(!menu\(\)\) walkCopy\(-1\)/)
  assert.match(viewer, /bind: "return,enter",\s*run: \(\) => \{\s*if \(menu\(\)\) menuAction\("enter"\)\s*else activateFocusedCopy\(\)/)
  assert.match(viewer, /bind: "space",\s*run: \(\) => \{\s*if \(!menu\(\)\) activateFocusedCopy\(\)/)
})

test("viewer footer keeps o options early and advertises copy only when reachable", () => {
  const source = readFileSync(new URL("../src/tui.tsx", import.meta.url), "utf8")
  const viewer = source.slice(source.indexOf("function ActivityViewer(props)"), source.indexOf("export default Plugin.define"))
  // Both non-menu footers lead with Esc then the options key, so narrow
  // terminals keep both before the scrolling hints.
  assert.match(viewer, /Esc closes \\u00b7 o options \\u00b7 wheel\/keys scroll/)
  assert.match(viewer, /Esc closes \\u00b7 o options \\u00b7 wheel\/\\u2191\\u2193 PgUp\/PgDn Home\/End scroll/)
  const widgetAt = viewer.indexOf("native diff view")
  const widgetEsc = viewer.indexOf("Esc closes", widgetAt)
  const widgetOptions = viewer.indexOf("o options", widgetEsc)
  const widgetScroll = viewer.indexOf("wheel/keys scroll", widgetOptions)
  assert.ok(widgetAt >= 0 && widgetEsc > widgetAt && widgetOptions > widgetEsc && widgetScroll > widgetOptions)
  const docAt = viewer.indexOf("lines   Esc closes")
  const docOptions = viewer.indexOf("o options", docAt)
  const docScroll = viewer.indexOf("wheel/\\u2191\\u2193 PgUp/PgDn Home/End scroll", docOptions)
  assert.ok(docAt >= 0 && docOptions > docAt && docScroll > docOptions)
  // Copy walk reachability: doc rows must exist and the native diff widget
  // must not be showing (doc() is empty there, so Tab finds nothing).
  assert.match(viewer, /const copyReachable = \(\) => !widget\(\) && copyLines\(\)\.length > 0/)
  assert.match(viewer, /\$\{copyReachable\(\) \? " \\u00b7 Tab\/Enter copy" : ""\}/)
  const widgetFooter = viewer.match(/\? `[^`]*native diff view[^`]*`/)?.[0] ?? ""
  assert.ok(widgetFooter.includes("o options"))
  assert.ok(!widgetFooter.includes("Tab/Enter copy"))
})

test("viewer Enter without a focused copy control points at the Tab walk", () => {
  const source = readFileSync(new URL("../src/tui.tsx", import.meta.url), "utf8")
  const viewer = source.slice(source.indexOf("function ActivityViewer(props)"), source.indexOf("export default Plugin.define"))
  assert.match(viewer, /const activateFocusedCopy = \(\) => \{[\s\S]*?const focused = focusedCopy\(\)[\s\S]*?if \(focused\) activateCopy\(focused\)[\s\S]*?else if \(copyReachable\(\)\) flashNotice\("Tab focuses a \[cp\] button"\)/)
  // The hint uses the same transient notice channel as copy outcomes.
  assert.match(viewer, /const flashNotice = \(text\) => \{[\s\S]*?setNotice\(text\)[\s\S]*?setTimeout\(\(\) => setNotice\(""\), 4000\)/)
})

test("glyph panel chrome is excluded from mouse text selection", () => {
  const source = readFileSync(new URL("../src/tui.tsx", import.meta.url), "utf8")
  const viewer = source.slice(source.indexOf("function ActivityViewer(props)"), source.indexOf("export default Plugin.define"))
  // GlyphCell's single-cell text keeps its hover/pick handlers but is marked
  // non-selectable, so a selection dragged across the panel copies no glyphs.
  const glyphStart = viewer.indexOf("const GlyphCell = (p)")
  assert.ok(glyphStart >= 0)
  const glyphCell = viewer.slice(glyphStart, viewer.indexOf("</text>", glyphStart))
  assert.match(glyphCell, /selectable=\{false\}/)
  assert.match(glyphCell, /onMouseDown=\{\(\) => pickCell\(p\.id, "cell", p\.req\)\}/)
  // The ` | ` task separator cell and the `│` body separator text.
  assert.match(viewer, /<text[^>]*selectable=\{false\}[^>]*>\{cell\.glyph\}<\/text>/)
  assert.match(viewer, /<text[^>]*selectable=\{false\}[^>]*>\{"│"\}<\/text>/)
  // The panel scrollbar row.
  assert.match(viewer, /<text[^>]*selectable=\{false\}[^>]*fg=\{ch === STRIP_BAR_THUMB[^>]*>\{ch\}<\/text>/)
  // Exactly those four spots: body and header text stay selectable.
  assert.equal(viewer.match(/selectable=\{false\}/g)?.length, 4)
  assert.match(viewer, /<text fg=\{colors\.base\}>/)
  assert.match(viewer, /<text fg=\{colors\.accent\}>/)
})
