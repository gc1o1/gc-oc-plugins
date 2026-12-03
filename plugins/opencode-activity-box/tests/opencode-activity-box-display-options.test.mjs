import test from "node:test"
import assert from "node:assert/strict"
import { lstatSync, mkdirSync, mkdtempSync, readlinkSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  BACKGROUND_MODES,
  COLOR_NAMES,
  DEFAULT_BACKGROUND,
  DEFAULT_GLYPHS,
  DEFAULT_RAMP,
  DEFAULT_ACTION_COLOR,
  DEFAULT_ACTION_COLORS,
  GLYPH_ACTIONS,
  GLYPH_RAMPS,
  NAMED_COLORS,
  RAMP_NAMES,
  colorInput,
  defaultColorFor,
  effectiveBackground,
  effectiveGlyphColors,
  effectiveGlyphs,
  effectiveRamp,
  glyphActionKey,
  glyphCharInput,
  glyphPaint,
  glyphStatusKey,
  paintColor,
  readDisplayOptions,
  readOptionsFile,
  remapGlyph,
  resolveDisplayOptions,
  sanitizeDisplayOptions,
  sanitizeGlyphColors,
  sanitizeGlyphOverrides,
  saveDisplayOptions,
  userOptionsPath,
  legacyOptionsPath,
} from "../src/display-options.mjs"
import { ACTION_TONES, DEFAULT_TONE, toneForAction } from "../src/display-options.mjs"
import {
  COLOR_PALETTE,
  applyMenuSwatch,
  colorSwatches,
  createMenuState,
  firstSelectable,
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
import {
  contrastRatio,
  glyphChar,
  glyphCost,
  glyphHeat,
  glyphTiles,
  glyphTone,
  rampColor,
  rampTile,
  stripRun,
  toolIcon,
} from "../src/activity-items.mjs"

const tempEnv = () => {
  const root = mkdtempSync(join(tmpdir(), "activity-box-options-"))
  return { root, env: { XDG_CONFIG_HOME: join(root, "xdg") } }
}

const writeJson = (path, value) => {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

test("display defaults reproduce today's time heat and default glyphs", () => {
  assert.equal(DEFAULT_BACKGROUND, "time")
  assert.deepEqual(BACKGROUND_MODES, ["off", "time", "cost"])
  assert.deepEqual(sanitizeDisplayOptions({}), {
    glyphBackground: "time",
    glyphRamp: "black-red",
    glyphs: {},
    glyphColors: {},
  })
  assert.equal(DEFAULT_RAMP, "black-red")
  assert.equal(effectiveRamp({}), "black-red")
  assert.deepEqual(effectiveGlyphColors({}), {})
  assert.deepEqual(effectiveGlyphs({}), { ...DEFAULT_GLYPHS })
  assert.equal(effectiveGlyphs({}).shell, ">")
  assert.equal(effectiveGlyphs({}).thought, "@")
  assert.equal(effectiveGlyphs({}).reply, "\u00bb")
  assert.equal(effectiveGlyphs({}).edit, "\u0394")
  assert.equal(effectiveGlyphs({}).request, ":")
  assert.equal(effectiveGlyphs({}).todo, "*")
  assert.equal(effectiveGlyphs({}).failure, "X")
  assert.equal(effectiveGlyphs({}).running, "\u2026")
  assert.equal(toolIcon("todowrite", "completed"), "*")
  assert.equal(GLYPH_ACTIONS.length, 18)
  assert.deepEqual(
    GLYPH_ACTIONS.filter((action) => action.status).map((action) => action.key),
    ["failure", "running"],
  )
})

test("invalid display values fall back to defaults, never to a wrong mode or glyph", () => {
  const clean = sanitizeDisplayOptions({
    glyphBackground: "neon",
    glyphs: {
      shell: "\u4f60", // wide CJK: rejected
      thought: "ab", // multi-character: first cell wins
      glob: "o", // same as default: not an override
      edit: "\ud83d\ude00", // astral emoji: rejected
      request: " ", // blank: rejected
      nope: "#", // unknown action key: dropped
    },
  })
  assert.equal(clean.glyphBackground, "time")
  assert.deepEqual(clean.glyphs, { thought: "a" })
  assert.equal(glyphCharInput(" \u0394 "), "\u0394")
  assert.equal(glyphCharInput("ab"), "a")
  assert.equal(glyphCharInput("\u4f60"), null)
  assert.equal(glyphCharInput("\ud83d\ude00"), null)
  assert.equal(glyphCharInput("\u0301"), null)
  assert.equal(glyphCharInput(""), null)
  // Validation is by terminal cell width, not code point: BMP wide and
  // emoji-presentation characters (invisible to a CJK-only range check) are
  // rejected just like CJK and astral input.
  assert.equal(glyphCharInput("\u231a"), null) // ⌚ watch: East-Asian wide
  assert.equal(glyphCharInput("\u23f0"), null) // ⏰ alarm clock
  assert.equal(glyphCharInput("\ua960"), null) // Hangul Jamo Extended-A
  assert.equal(glyphCharInput("\ufe10"), null) // vertical form
  // Ambiguous-width characters render in one cell in the default non-CJK
  // locale and include the stock reply/edit glyphs and README examples.
  assert.equal(glyphCharInput("\u00bb"), "\u00bb")
  assert.equal(glyphCharInput("\u2192"), "\u2192")
  assert.deepEqual(sanitizeDisplayOptions({ glyphs: { shell: "\u231a" } }).glyphs, {})
  assert.equal(setMenuGlyph({}, "shell", "\u231a").rejected, true)
  assert.equal(remapGlyph(">", effectiveGlyphs({ glyphs: { shell: "$" } })), "$")
  assert.equal(remapGlyph(">", effectiveGlyphs({})), ">")
  // Todo writes (`*`) are a configurable action like any other.
  assert.equal(remapGlyph("*", effectiveGlyphs({})), "*")
  assert.equal(remapGlyph("*", effectiveGlyphs({ glyphs: { todo: "#" } })), "#")
  assert.equal(remapGlyph("*", effectiveGlyphs({ glyphs: { shell: "$" } })), "*")
})

test("registration options win per field over the user file, which wins over defaults", () => {
  const file = {
    glyphBackground: "cost",
    glyphs: { shell: "$", read: "?" },
  }
  const merged = resolveDisplayOptions(
    { glyphBackground: "off", glyphs: { read: "R", thought: "*" } },
    file,
  )
  assert.equal(merged.glyphBackground, "off")
  assert.deepEqual(merged.glyphs, { shell: "$", read: "R", thought: "*" })
  assert.equal(effectiveGlyphs(merged).read, "R")
  // An invalid registration value does not mask the valid file value.
  assert.equal(resolveDisplayOptions({ glyphBackground: "neon" }, file).glyphBackground, "cost")
})

test("an explicitly registered default glyph still beats the file", () => {
  const file = { glyphs: { shell: "$", todo: "#", read: "R" } }
  const merged = resolveDisplayOptions({ glyphs: { shell: ">", todo: "*" } }, file)
  // The registration names the default on purpose, so it masks the file's
  // override for that action while unrelated file overrides survive.
  assert.equal(effectiveGlyphs(merged).shell, ">")
  assert.equal(effectiveGlyphs(merged).todo, "*")
  assert.equal(effectiveGlyphs(merged).read, "R")
  assert.deepEqual(merged.glyphs, { shell: ">", todo: "*", read: "R" })
  // Invalid registrations still fall through to the file value.
  assert.equal(effectiveGlyphs(resolveDisplayOptions({ glyphs: { shell: "\u4f60" } }, file)).shell, "$")
  // Only the registration layer keeps default-valued entries: a stored file
  // bag remains overrides-only.
  assert.deepEqual(sanitizeDisplayOptions({ glyphs: { shell: ">" } }).glyphs, {})
})

test("the options file chain is XDG > ~/.config fallback > adjacent options.json", () => {
  const { root, env } = tempEnv()
  const home = join(root, "home")
  const primary = userOptionsPath(env, home)
  writeJson(legacyOptionsPath(home), { glyphBackground: "cost" })
  assert.equal(readOptionsFile(env, home).glyphBackground, "cost")
  writeJson(primary, { glyphBackground: "off" })
  assert.equal(readOptionsFile(env, home).glyphBackground, "off")
  // Registration options beat both.
  assert.equal(readDisplayOptions({ glyphBackground: "time" }, env, home).glyphBackground, "time")
  // An invalid user file value degrades to the default, not to the fallback.
  writeJson(primary, { glyphBackground: "neon" })
  assert.equal(readDisplayOptions(undefined, env, home).glyphBackground, "time")
})

test("saving is atomic, preserves unrelated keys and removes default-valued fields", () => {
  const { root, env } = tempEnv()
  const home = join(root, "home")
  const path = userOptionsPath(env, home)
  writeJson(path, { model: "provider/model", custom: true, glyphs: { unknown: "z", shell: "%" } })
  assert.equal(
    saveDisplayOptions({ glyphBackground: "cost", glyphs: { shell: "$", read: "R" } }, env, home),
    true,
  )
  const saved = JSON.parse(readFileSync(path, "utf8"))
  assert.equal(saved.model, "provider/model")
  assert.equal(saved.custom, true)
  assert.equal(saved.glyphBackground, "cost")
  assert.deepEqual(saved.glyphs, { unknown: "z", shell: "$", read: "R" })
  // Back to defaults: default fields disappear, unknown forward-compatible
  // glyph keys survive, and an unrelated model pin is untouched.
  assert.equal(saveDisplayOptions({}, env, home), true)
  const reset = JSON.parse(readFileSync(path, "utf8"))
  assert.equal("glyphBackground" in reset, false)
  assert.deepEqual(reset.glyphs, { unknown: "z" })
  assert.equal(reset.model, "provider/model")
})

test("saving over a fallback config preserves its model pin", () => {
  const { root, env } = tempEnv()
  const home = join(root, "home")
  const primary = userOptionsPath(env, home)
  writeJson(legacyOptionsPath(home), {
    model: "provider/fallback-model",
    custom: true,
    glyphs: { read: "R" },
  })
  // No primary file yet: the active configuration (including its model pin)
  // comes from the ~/.config fallback. Saving the display options must carry
  // the fallback keys into the new primary file instead of shadowing them.
  assert.equal(readOptionsFile(env, home).model, "provider/fallback-model")
  assert.equal(
    saveDisplayOptions({ glyphBackground: "cost", glyphs: { shell: "$", read: "R" } }, env, home),
    true,
  )
  const saved = JSON.parse(readFileSync(primary, "utf8"))
  assert.equal(saved.model, "provider/fallback-model")
  assert.equal(saved.custom, true)
  assert.equal(saved.glyphBackground, "cost")
  assert.deepEqual(saved.glyphs, { shell: "$", read: "R" })
  // The new primary keeps the same effective configuration.
  const merged = readDisplayOptions(undefined, env, home)
  assert.equal(merged.glyphBackground, "cost")
  assert.equal(merged.glyphs.read, "R")
  assert.equal(merged.glyphs.shell, "$")
})

test("saving through a symlinked config updates its target and keeps the link", () => {
  const { root, env } = tempEnv()
  const home = join(root, "home")
  const link = userOptionsPath(env, home)
  const target = join(root, "dotfiles", "opencode-activity-box.json")
  writeJson(target, { model: "provider/model", custom: true, glyphs: { read: "R" } })
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(target, link)

  assert.equal(
    saveDisplayOptions({ glyphBackground: "cost", glyphs: { shell: "$", read: "R" } }, env, home),
    true,
  )
  // The settings path is still a symlink to the untouched target name...
  assert.equal(lstatSync(link).isSymbolicLink(), true)
  assert.equal(readlinkSync(link), target)
  // ...and the target, not the link, received the new content.
  const saved = JSON.parse(readFileSync(target, "utf8"))
  assert.equal(saved.model, "provider/model")
  assert.equal(saved.custom, true)
  assert.equal(saved.glyphBackground, "cost")
  assert.deepEqual(saved.glyphs, { shell: "$", read: "R" })
  assert.equal(readDisplayOptions(undefined, env, home).glyphs.shell, "$")
})

test("saving through a dangling symlink creates its target and keeps the link", () => {
  const { root, env } = tempEnv()
  const home = join(root, "home")
  const link = userOptionsPath(env, home)
  const target = join(root, "elsewhere", "opencode-activity-box.json")
  // Isolate the fallback chain from the adjacent options.json: the legacy
  // file supplies the active config while the primary path is a dangling link.
  writeJson(legacyOptionsPath(home), { model: "provider/fallback-model" })
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(target, link)

  assert.equal(saveDisplayOptions({ glyphBackground: "off", glyphs: { shell: "$" } }, env, home), true)
  assert.equal(lstatSync(link).isSymbolicLink(), true)
  assert.equal(readlinkSync(link), target)
  const saved = JSON.parse(readFileSync(target, "utf8"))
  assert.equal(saved.model, "provider/fallback-model")
  assert.equal(saved.glyphBackground, "off")
  assert.deepEqual(saved.glyphs, { shell: "$" })
})

test("time and cost tiles use the same slot alignment but different ramps", () => {
  const items = [
    { id: "a", icon: "r", turn: 1, start: 1700000000000, end: 1700000000010, requestCost: 0.01 },
    { id: "b", icon: "r", turn: 1, start: 1700000000000, end: 1700000000100, requestCost: 0.1 },
    { id: "c", icon: "r", turn: 1, start: 1700000000000, end: 1700000001000, requestCost: 0.5 },
    { id: "d", icon: "r", turn: 1, start: 1700000000000, end: 1700000000010, requestCost: 0 },
    { id: "e", icon: "r", turn: 1, start: 1700000000000, end: 1700000000010, requestCost: null },
  ]
  const time = glyphHeat(items)
  const cost = glyphCost(items)
  assert.equal(time.length, items.length)
  assert.equal(cost.length, items.length)
  assert.deepEqual(cost.slice(3), [null, null]) // zero and unknown cost: no tile
  assert.ok(cost[0] < cost[1] && cost[1] < cost[2])
  assert.equal(cost[0], 0)
  assert.equal(cost[2], 1)
  // Time is per-task duration, cost is per-request charge: here the first
  // three order the same way, while zero/unknown costs get no cost tile at
  // all (the duration ramp would still place them at the faint end).
  assert.ok(time[0] < time[1] && time[1] < time[2])
  // Off draws no tile; unknown modes behave like the default.
  assert.deepEqual(glyphTiles(items, "off"), [null, null, null, null, null])
  assert.deepEqual(glyphTiles(items, "cost"), cost)
  assert.deepEqual(glyphTiles(items, "nonsense"), time)
})

test("stripRun takes the display's tile mode and leaves separators untiled", () => {
  // Durations and charges ramp in opposite directions here, so the two tile
  // modes must produce visibly different heats on the same items.
  const items = [
    { id: "a", icon: "r", turn: 1, req: 1, start: 1700000000000, end: 1700000001000, requestCost: 0.01 },
    { id: "b", icon: "r", turn: 1, req: 1, start: 1700000000000, end: 1700000000010, requestCost: 0.5 },
  ]
  // Request markers (`:` cells carrying `req`) are not action glyphs: they
  // never take a tile, so the tile assertions skip them.
  const actionHeats = (display) =>
    stripRun(items, null, display)
      .filter((cell) => !cell.sep && cell.req == null)
      .map((cell) => cell.heat)
  const cost = actionHeats({ glyphBackground: "cost" })
  const time = actionHeats({ glyphBackground: "time" })
  assert.deepEqual(cost, glyphCost(items))
  assert.deepEqual(time, glyphHeat(items))
  assert.ok(time.every((heat) => heat != null) && cost.every((heat) => heat != null))
  assert.notDeepEqual(time, cost) // the mode actually changes the tiles
  const all = stripRun(items, null, { glyphBackground: "cost" })
  assert.ok(all.filter((cell) => cell.sep).every((cell) => cell.heat == null))
  assert.equal(all.filter((cell) => cell.req != null).length, 1)
  assert.equal(all.find((cell) => cell.req != null).heat, null)
  assert.ok(stripRun(items, null, { glyphBackground: "off" }).filter((cell) => !cell.sep).every((cell) => cell.heat == null))
})

test("cost tiles stay off for questions, failures and in-flight calls", () => {
  const items = [
    { id: "a", icon: "?", turn: 1, status: "completed", requestCost: 0.1 },
    { id: "b", icon: "X", turn: 1, status: "error", requestCost: 0.5 },
    { id: "c", icon: "\u2026", turn: 1, status: "running", requestCost: 0.2 },
    { id: "d", icon: "r", turn: 1, status: "completed", requestCost: 0.3 },
  ]
  assert.deepEqual(glyphCost(items), [null, null, null, glyphCost(items)[3]])
  assert.ok(glyphCost(items)[3] > 0 && glyphCost(items)[3] < 1)
})

test("menu rows cover the background option, every action glyph and reset", () => {
  const rows = menuRows({})
  assert.equal(rows[0].kind, "background")
  assert.equal(rows[0].label, "Glyph background")
  assert.equal(rows[1].kind, "ramp")
  assert.equal(rows[1].label, "Shading ramp")
  assert.equal(rows[1].value, "black-red")
  assert.deepEqual(rows[1].values, [...RAMP_NAMES])
  assert.equal(rows[1].disabled, false)
  assert.equal(rows[2].kind, "header")
  assert.equal(rows.filter((row) => row.kind === "glyph").length, 18)
  const todo = rows.find((row) => row.key === "todo")
  assert.equal(todo.label, "Todo")
  assert.equal(todo.value, "*")
  // The two status decorations are glyph rows in their own subgroup, and
  // they appear in both colour groups like every action category.
  const failure = rows.find((row) => row.kind === "glyph" && row.key === "failure")
  assert.equal(failure.label, "Failure")
  assert.equal(failure.def, "X")
  assert.equal(failure.value, "X")
  const running = rows.find((row) => row.kind === "glyph" && row.key === "running")
  assert.equal(running.label, "Running")
  assert.equal(running.def, "\u2026")
  assert.equal(running.value, "\u2026")
  const colorRows = rows.filter((row) => row.kind === "color")
  // 18 per-category rows plus the bulk row per channel.
  assert.equal(colorRows.length, 38)
  for (const key of ["failure", "running"]) {
    assert.ok(colorRows.some((row) => row.key === key && row.slot === "fg"), `${key} fg row`)
    assert.ok(colorRows.some((row) => row.key === key && row.slot === "bg"), `${key} bg row`)
  }
  // Foreground rows and background rows are separate, contiguous groups in
  // the action-then-status order (not adjacent fg/bg pairs). Each group opens
  // with its bulk row, immediately after the section header.
  const actionKeys = GLYPH_ACTIONS.map((action) => action.key)
  assert.equal(colorRows[0].label, "All foregrounds")
  assert.equal(colorRows[0].all, true)
  assert.equal(colorRows[0].slot, "fg")
  assert.deepEqual(colorRows.slice(1, 19).map((row) => row.key), actionKeys)
  assert.equal(colorRows[19].label, "All backgrounds")
  assert.equal(colorRows[19].all, true)
  assert.equal(colorRows[19].slot, "bg")
  assert.deepEqual(colorRows.slice(20).map((row) => row.key), actionKeys)
  assert.ok(colorRows.slice(1, 19).every((row) => row.slot === "fg"))
  assert.ok(colorRows.slice(20).every((row) => row.slot === "bg"))
  assert.equal(colorRows[1].label, "Shell fg")
  assert.equal(colorRows[1].value, "green")
  assert.equal(colorRows[20].label, "Shell bg")
  assert.equal(colorRows[20].value, "green")
  // The category defaults disagree, so both bulk rows start mixed and select
  // no stored block.
  assert.equal(colorRows[0].mixed, true)
  assert.equal(colorRows[0].value, "mixed")
  assert.equal(colorRows[0].selected, -1)
  assert.equal(colorRows[19].mixed, true)
  assert.equal(colorRows[19].value, "mixed")
  assert.equal(colorRows[19].selected, -1)
  // The headers keep the four groups apart and are non-selectable.
  const headers = rows.filter((row) => row.kind === "header").map((row) => row.label)
  assert.deepEqual(headers, ["Action glyphs", "Status glyphs", "Foreground colours", "Background colours"])
  const statusHeader = rows.findIndex((row) => row.kind === "header" && row.label === "Status glyphs")
  assert.ok(rows.findIndex((row) => row.key === "request") < statusHeader)
  assert.ok(statusHeader < rows.findIndex((row) => row.key === "failure"))
  assert.ok(rows.indexOf(rows.find((row) => row.kind === "header" && row.label === "Foreground colours")) <
    rows.findIndex((row) => row.kind === "color"))
  assert.ok(rows.lastIndexOf(rows.find((row) => row.kind === "header" && row.label === "Background colours")) <
    rows.length - 2)
  assert.equal(rows.at(-1).kind, "reset")
  assert.equal(rows.at(-1).label, "Reset all to defaults")
  assert.equal(firstSelectable({}), 0)
  // The ramp row is visible but greyed/inert while shading is off.
  assert.equal(menuRows({ glyphBackground: "off" })[1].disabled, true)
  assert.equal(menuRows({ glyphBackground: "cost" })[1].disabled, false)
  // Background colour rows are only effective with shading off: greyed and
  // inert in time/cost, enabled in off. Foreground rows stay editable.
  const fgRows = (display) => menuRows(display).filter((row) => row.kind === "color" && row.slot === "fg")
  const bgRows = (display) => menuRows(display).filter((row) => row.kind === "color" && row.slot === "bg")
  assert.ok(fgRows({}).every((row) => !row.disabled))
  assert.ok(fgRows({ glyphBackground: "time" }).every((row) => !row.disabled))
  assert.ok(fgRows({ glyphBackground: "cost" }).every((row) => !row.disabled))
  assert.ok(bgRows({}).every((row) => row.disabled))
  assert.ok(bgRows({ glyphBackground: "cost" }).every((row) => row.disabled))
  assert.ok(bgRows({ glyphBackground: "off" }).every((row) => !row.disabled))
  // A foreground pick edits the bag while shaded (the live preview paints it
  // on the tile); a background pick is inert there and works again off.
  const fgPick = setMenuColor({ glyphBackground: "cost" }, "shell", "fg", "blue")
  assert.equal(fgPick.changed, true)
  assert.equal(fgPick.display.glyphColors.shell.fg, "blue")
  assert.equal(glyphPaint(fgPick.display, "shell", "#00ff00").fg, NAMED_COLORS.blue)
  const bgPick = setMenuColor({ glyphBackground: "cost" }, "shell", "bg", "blue")
  assert.equal(bgPick.display.glyphColors.shell.bg, "blue")
  assert.equal(glyphPaint(bgPick.display, "shell", "#00ff00").bg, undefined)
  // The shaded menu note says the foreground rows are live and the
  // background rows are the only inert colour rows.
  assert.match(menuView({ cursor: 0 }, { glyphBackground: "cost" }, 20, 80).note, /per-action fg active/)
})

test("menu cursor moves over selectable rows and Enter/arrows edit the display", () => {
  let state = createMenuState({})
  let result = menuReduce(state, "down", {})
  assert.equal(result.state.cursor, 1) // the shading ramp
  result = menuReduce(result.state, "down", {})
  assert.equal(result.state.cursor, 3) // skips the "Action glyphs" header
  state = result.state
  // Background: right cycles time -> cost -> off -> time, left reverses.
  result = menuReduce(createMenuState({}), "right", {})
  assert.equal(result.display.glyphBackground, "cost")
  result = menuReduce({ cursor: 0 }, "right", result.display)
  assert.equal(result.display.glyphBackground, "off")
  result = menuReduce({ cursor: 0 }, "left", result.display)
  assert.equal(result.display.glyphBackground, "cost")
  result = menuReduce({ cursor: 0 }, "enter", result.display)
  assert.equal(result.display.glyphBackground, "off")
  // Glyph rows: right starts the palette, left wraps to its end.
  const shellRow = 3
  result = menuReduce({ cursor: shellRow }, "right", {})
  assert.equal(result.display.glyphs.shell, "#")
  result = menuReduce({ cursor: shellRow }, "left", {})
  assert.equal(result.display.glyphs.shell, "|")
  result = menuReduce({ cursor: shellRow }, "enter", {})
  assert.equal(result.prompt.kind, "glyph")
  assert.equal(result.prompt.key, "shell")
  // The todo action is on the menu and cycles like every other glyph row.
  const todoRow = menuRows({}).findIndex((row) => row.key === "todo")
  assert.ok(todoRow > 0)
  result = menuReduce({ cursor: todoRow }, "right", {})
  assert.equal(result.display.glyphs.todo, "#")
  result = menuReduce({ cursor: todoRow }, "left", {})
  assert.equal(result.display.glyphs.todo, "|")
  result = menuReduce({ cursor: todoRow }, "enter", {})
  assert.equal(result.prompt.key, "todo")
  assert.equal(result.prompt.def, "*")
  // Reset row (Enter) and the `r` key reset the WHOLE display.
  const resetRow = menuRows({}).length - 1
  result = menuReduce({ cursor: resetRow }, "enter", { glyphBackground: "cost", glyphs: { shell: "$" } })
  assert.deepEqual(result.display, sanitizeDisplayOptions({}))
  assert.match(result.notice, /reset all/)
  result = menuReduce(
    { cursor: shellRow },
    "reset",
    { glyphBackground: "cost", glyphRamp: "navy-cyan", glyphs: { read: "R" }, glyphColors: { shell: { fg: "red" } } },
  )
  assert.deepEqual(result.display, sanitizeDisplayOptions({}))
  // Esc closes the menu (the viewer then falls through to closing the panel).
  assert.equal(menuReduce({ cursor: 0 }, "back", {}).close, true)
})

test("menu glyph edits accept one cell and reject wide input", () => {
  const set = setMenuGlyph({}, "shell", "ab")
  assert.equal(set.display.glyphs.shell, "a")
  assert.equal(set.changed, true)
  assert.equal(setMenuGlyph({}, "shell", "\u4f60").rejected, true)
  assert.equal(setMenuGlyph({}, "nope", "#").rejected, true)
  const reset = setMenuGlyph({ glyphs: { shell: "$" } }, "shell", ">")
  assert.equal(reset.changed, true)
  assert.deepEqual(reset.display.glyphs, {})
  assert.equal(setMenuGlyph({}, "shell", ">").changed, false)
})

test("menu view keeps the cursor visible, clips to width and explains the ramp", () => {
  const view = menuView({ cursor: 5 }, { glyphBackground: "cost" }, 6, 30)
  assert.equal(view.title, "Activity display options")
  assert.match(view.note, /request cost/)
  assert.ok(view.lines.length <= 6)
  assert.equal(view.lines.filter((line) => line.selected).length, 1)
  assert.ok(view.lines.some((line) => line.selected))
  assert.ok(view.lines.every((line) => line.text.length <= 30))
  assert.match(view.footer, /r reset all/)
  assert.match(view.footer, /Enter apply\/hex/)
  const off = menuView({ cursor: 0 }, { glyphBackground: "off" }, 18, 80)
  assert.match(off.note, /no glyph background/)
  assert.ok(off.lines[0].text.startsWith("\u25b8"))
  // The four groups stay contiguous and ordered in the visible frame, and
  // background colour rows carry the disabled flag while shading is on.
  const full = menuView({ cursor: 0 }, { glyphColors: { shell: { bg: "blue" } } }, 60, 80)
  assert.deepEqual(
    full.lines.filter((line) => line.kind === "header").map((line) => line.label),
    ["Action glyphs", "Status glyphs", "Foreground colours", "Background colours"],
  )
  const kinds = full.lines.map((line) => line.kind)
  const fgHeader = full.lines.findIndex((line) => line.label === "Foreground colours")
  const bgHeader = full.lines.findIndex((line) => line.label === "Background colours")
  assert.ok(kinds.indexOf("glyph") < fgHeader)
  assert.ok(fgHeader < kinds.indexOf("color", fgHeader))
  assert.ok(kinds.indexOf("color", bgHeader) > bgHeader)
  const bgLine = full.lines.find((line) => line.kind === "color" && line.slot === "bg" && line.key === "shell")
  assert.equal(bgLine.disabled, true)
  assert.match(bgLine.value, /\u25a0.* blue$/)
  const enabled = menuView(
    { cursor: 0 },
    { glyphBackground: "off", glyphColors: { shell: { bg: "blue" } } },
    60,
    80,
  ).lines.find((line) => line.kind === "color" && line.slot === "bg" && line.key === "shell")
  assert.equal(enabled.disabled, false)
})

test("shading ramps expose the documented palettes and interpolate in RGB", () => {
  assert.deepEqual(RAMP_NAMES, [
    "black-red",
    "blue-red",
    "black-yellow",
    "black-white",
    "green-yellow",
    "navy-cyan",
    "purple-orange",
  ])
  assert.equal(DEFAULT_RAMP, "black-red")
  for (const ramp of GLYPH_RAMPS) {
    assert.equal(ramp.stops.length, 2)
    assert.match(ramp.label, /\u2192/)
    assert.match(rampColor(ramp.name, 0), /^#[0-9a-f]{6}$/)
    assert.match(rampColor(ramp.name, 1), /^#[0-9a-f]{6}$/)
  }
  // Endpoints and midpoint of the default ramp, interpolated in RGB.
  assert.equal(rampColor("black-red", 0), "#1a0000")
  assert.equal(rampColor("black-red", 0.5), "#8d0000")
  assert.equal(rampColor("black-red", 1), "#ff0000")
  // Out-of-range t clamps; a non-numeric t reads as the faint end.
  assert.equal(rampColor("black-red", -1), "#1a0000")
  assert.equal(rampColor("black-red", 9), "#ff0000")
  assert.equal(rampColor("black-red", undefined), "#1a0000")
  // An unknown/malformed palette falls back to the default, never throwing.
  assert.equal(rampColor("neon", 0.5), "#8d0000")
  assert.equal(rampColor({ stops: [] }, 0.5), "#8d0000")
  assert.equal(rampColor(null, 0.5), "#8d0000")
  // More than two stops interpolate segment by segment.
  assert.equal(rampColor({ stops: ["#000000", "#00ff00", "#ff0000"] }, 0.5), "#00ff00")
  assert.equal(rampColor({ stops: ["#000000", "#00ff00", "#ff0000"] }, 0.25), "#008000")
  // Distinct palettes produce distinct hot colors.
  assert.notEqual(rampColor("blue-red", 1), rampColor("black-yellow", 1))
})

const luminance = (hex) => {
  const channel = (i) => {
    const v = parseInt(hex.slice(i + 1, i + 3), 16) / 255
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4)
}

test("rampTile paints the selected ramp and keeps the glyph ink readable", () => {
  const cold = rampTile("#00ff00", "black-red", 0)
  const hot = rampTile("#00ff00", "black-red", 1)
  assert.ok(parseInt(cold.slice(1, 3), 16) < parseInt(hot.slice(1, 3), 16))
  assert.notEqual(hot, "#ff0000")
  assert.ok(contrastRatio("#00ff00", hot) >= 4.5)
  // An unparseable ink gets the raw ramp (a consistent ink beats a rescued one).
  assert.equal(rampTile("nonsense", "black-red", 1), "#ff0000")
  assert.equal(rampTile("#00ff00", "neon", 1), hot)
  // The palette actually changes the painted tile.
  assert.notEqual(rampTile("#00ff00", "navy-cyan", 1), hot)
  assert.equal(rampTile("#00ff00", "black-red", null), cold)
})

test("rampTile luminance is non-decreasing for every palette and ink", () => {
  // The reviewer's inversion: a hot black->white cell must never be darker
  // than a cooler one for light ink.
  assert.ok(
    parseInt(rampTile("#00ff00", "black-white", 1).slice(1, 3), 16) >
      parseInt(rampTile("#00ff00", "black-white", 0.4).slice(1, 3), 16),
  )
  const inks = ["#00ff00", "#ffffff", "#ff0000", "#00ffff", "#808080", "nonsense"]
  for (const ramp of GLYPH_RAMPS) {
    for (const ink of inks) {
      let previous = -1
      for (let i = 0; i <= 20; i += 1) {
        const at = i / 20
        const value = luminance(rampTile(ink, ramp.name, at))
        assert.ok(
          value + 1e-9 >= previous,
          `${ramp.name} with ink ${ink} darkened at t=${at} (${value} < ${previous})`,
        )
        previous = value
      }
      // The hot endpoint is still the ramp's readable cap for light ink.
      if (ink !== "nonsense") assert.ok(contrastRatio(ink, rampTile(ink, ramp.name, 1)) >= 4.5)
    }
  }
  // A readable hot endpoint is untouched: no cap kicks in.
  assert.equal(rampTile("#000000", "black-white", 1), rampColor("black-white", 1))
  assert.equal(rampTile("#000000", "black-white", 0.4), rampColor("black-white", 0.4))
})

test("named colors and hex normalize; invalid colors are absent", () => {
  assert.deepEqual(COLOR_NAMES, Object.keys(NAMED_COLORS))
  assert.equal(NAMED_COLORS.red, "#ff0000")
  assert.equal(colorInput("RED"), "red")
  assert.equal(colorInput(" Grey "), "grey")
  assert.equal(colorInput("#ABC"), "#aabbcc")
  assert.equal(colorInput("#112233"), "#112233")
  // Only the documented forms: no rgb()/rgba(), no alpha, no wrong-length
  // hex, no internal whitespace, no loose parsing.
  for (const bad of [
    "#11223344",
    "#abcd",
    "#ab",
    "#abcde",
    "#abcdef0",
    "#ab cdef",
    "rgb(255, 0, 0)",
    "rgba(255, 0, 0, 0.5)",
    "rgb(1garbage,2garbage,3garbage)",
    "red blue",
    "re d",
    "chartreuse",
  ]) {
    assert.equal(colorInput(bad), "", `expected ${JSON.stringify(bad)} to be rejected`)
  }
  assert.equal(colorInput("#11223344"), "") // alpha is rejected, not dropped
  assert.equal(colorInput("rgb(255, 0, 0)"), "")
  assert.equal(colorInput("chartreuse"), "")
  assert.equal(colorInput("red; rm -rf /"), "")
  assert.equal(colorInput("\u001b[31mred"), "")
  assert.equal(colorInput(123), "")
  assert.equal(colorInput(""), "")
  assert.equal(colorInput(null), "")
  assert.equal(colorInput({}), "")
  assert.equal(colorInput("none"), "")
  assert.equal(colorInput("-"), "")
  assert.equal(paintColor("red"), "#ff0000")
  assert.equal(paintColor("grey"), "#808080")
  assert.equal(paintColor("#123456"), "#123456")
  assert.equal(paintColor("chartreuse"), "")
  assert.equal(paintColor(""), "")
})

test("per-action colors keep valid slots in every mode and drop invalid input", () => {
  const clean = sanitizeDisplayOptions({
    glyphBackground: "cost",
    glyphColors: {
      shell: { fg: "red", bg: "#ABC" },
      edit: { fg: "chartreuse" },
      read: {},
      thought: "red",
      nope: { fg: "red" },
    },
  })
  assert.equal(clean.glyphBackground, "cost")
  assert.deepEqual(clean.glyphColors, { shell: { fg: "red", bg: "#aabbcc" } })
  assert.deepEqual(sanitizeGlyphColors({ shell: { fg: "RED", bg: "" } }), { shell: { fg: "red" } })
  // Persisted while shaded: the colors still resolve...
  assert.deepEqual(effectiveGlyphColors(clean), { shell: { fg: "red", bg: "#aabbcc" } })
  // ...and a foreground paints in every mode; only the background waits for
  // shading to be off, because a shaded mode reserves the tile for the ramp.
  assert.deepEqual(glyphPaint(clean, "shell", "#00ff00"), {
    mode: "cost",
    ramp: "black-red",
    fg: "#ff0000",
    bg: undefined,
  })
  assert.deepEqual(glyphPaint({ ...clean, glyphBackground: "time" }, "shell", "#00ff00"), {
    mode: "time",
    ramp: "black-red",
    fg: "#ff0000",
    bg: undefined,
  })
  // A slot left unset paints the category's concrete default (green for
  // read), in a shaded mode as well as off.
  assert.deepEqual(glyphPaint(clean, "read", "#00ff00"), {
    mode: "cost",
    ramp: "black-red",
    fg: "#00ff00",
    bg: undefined,
  })
  assert.deepEqual(glyphPaint({ ...clean, glyphBackground: "off" }, "shell", "#00ff00"), {
    mode: "off",
    ramp: "black-red",
    fg: "#ff0000",
    bg: "#aabbcc",
  })
  // Unset colors paint the category's concrete default and no background.
  const plain = glyphPaint({ glyphBackground: "off" }, "shell", "#00ff00")
  assert.equal(plain.fg, "#00ff00")
  assert.equal(plain.bg, undefined)
  assert.equal(glyphActionKey(">"), "shell")
  assert.equal(glyphActionKey("*"), "todo")
  assert.equal(glyphActionKey(":"), "request")
  assert.equal(glyphActionKey("X"), "")
  assert.equal(glyphActionKey("\u2026"), "")
  assert.equal(glyphActionKey(undefined), "")
  // Status-decorated tool icons resolve to the base action category, so
  // running/error calls keep their configured fg/bg.
  for (const [tool, key, errorIcon, runningIcon] of [
    ["read", "read", "Xr", "\u2026r"],
    ["grep", "grep", "Xg", "\u2026g"],
    ["edit", "edit", "\u0394", "\u0394"],
    ["execute", "execute", "Xx", "\u2026x"],
    ["task", "task", "Xt", "\u2026t"],
  ]) {
    const failed = toolIcon(tool, "error")
    const running = toolIcon(tool, "running")
    assert.equal(failed, errorIcon)
    assert.equal(running, runningIcon)
    assert.equal(glyphActionKey(failed), key)
    assert.equal(glyphActionKey(running), key)
    assert.equal(glyphChar(failed), toolIcon(tool, "error")[0])
  }
})

test("failure and running status glyphs are configurable and parsed by the display", () => {
  // Defaults keep the historical X/… decorations.
  assert.equal(toolIcon("grep", "error"), "Xg")
  assert.equal(toolIcon("read", "running"), "\u2026r")

  // Remapped decorations are baked into toolIcon when the display bag (or an
  // effective glyph map) is passed.
  const display = { glyphs: { failure: "!", running: "~" } }
  assert.equal(toolIcon("grep", "error", display), "!g")
  assert.equal(toolIcon("read", "running", display), "~r")
  assert.equal(toolIcon("read", "running", effectiveGlyphs(display)), "~r")

  // Parsing accepts both the stock and the configured prefix, and strips it
  // back to the base action category.
  assert.equal(glyphActionKey("!g", display), "grep")
  assert.equal(glyphStatusKey("!g", display), "failure")
  assert.equal(glyphActionKey("~r", display), "read")
  assert.equal(glyphStatusKey("~r", display), "running")
  assert.equal(glyphStatusKey("Xr"), "failure") // stock prefix still works
  assert.equal(glyphActionKey("Xr", display), "read")
  assert.equal(glyphStatusKey("g"), "")
  assert.equal(glyphStatusKey("X"), "")

  // Tone follows the configured glyph; a stock action glyph wins a collision.
  assert.equal(glyphTone({ icon: "!g" }, display), "red")
  assert.equal(glyphTone({ icon: "~r" }, display), "yellow")
  assert.equal(glyphTone({ icon: "r" }, { glyphs: { failure: "r" } }), "green")
  assert.equal(glyphTone({ icon: "Xg" }), "red")

  // A rendered decoration is remapped from the raw icon in every field.
  assert.equal(remapGlyph("X", effectiveGlyphs(display)), "!")
  assert.equal(remapGlyph("\u2026", effectiveGlyphs(display)), "~")
  // The full-screen strip classifies the raw item icon with the same display
  // bag: a remapped failure stays red (no heat tile) and a remapped in-flight
  // call stays yellow.
  const cells = stripRun(
    [
      { id: "1", icon: "Xr", turn: 1, req: null, start: 0, end: 5 },
      { id: "2", icon: "\u2026g", turn: 1, req: null, start: 6 },
    ],
    "1",
    { ...display, glyphBackground: "time" },
  )
  const failed = cells.find((cell) => cell.icon === "Xr")
  assert.equal(failed.tone, "red")
  assert.equal(failed.heat, null)
  assert.equal(remapGlyph(failed.glyph, effectiveGlyphs(display)), "!")
  const runningCell = cells.find((cell) => cell.icon === "\u2026g")
  assert.equal(runningCell.tone, "yellow")
  assert.equal(remapGlyph(runningCell.glyph, effectiveGlyphs(display)), "~")

  // Per-action colours: the status row wins where set, the base action fills
  // the other slot; the heat ramp still owns the background when shaded but
  // a configured foreground paints on the tile.
  const off = {
    glyphBackground: "off",
    glyphColors: { failure: { fg: "magenta" }, read: { bg: "#123456" } },
  }
  assert.deepEqual(glyphPaint(off, "failure", "#00ff00", "read"), {
    mode: "off",
    ramp: "black-red",
    fg: NAMED_COLORS.magenta,
    bg: "#123456",
  })
  assert.deepEqual(glyphPaint({ ...off, glyphBackground: "time" }, "failure", "#00ff00", "read"), {
    mode: "time",
    ramp: "black-red",
    fg: NAMED_COLORS.magenta,
    bg: undefined,
  })
})

test("foregrounds paint in both shaded modes, backgrounds only when off", () => {
  const display = {
    glyphColors: {
      request: { fg: "blue", bg: "green" },
      running: { fg: "magenta" },
      read: { bg: "#123456" },
      shell: { fg: "black" },
    },
  }
  // Request markers use their category row like any other action.
  for (const mode of ["time", "cost"]) {
    assert.deepEqual(glyphPaint({ ...display, glyphBackground: mode }, "request", "#ffa500"), {
      mode,
      ramp: "black-red",
      fg: NAMED_COLORS.blue,
      bg: undefined,
    })
    // A status foreground applies on the tile, with the base action as the
    // slot fallback (only the fg is set on the status here).
    assert.equal(glyphPaint({ ...display, glyphBackground: mode }, "running", "#00ff00", "read").fg, NAMED_COLORS.magenta)
    // A background stored on the base action stays off-only.
    assert.equal(glyphPaint({ ...display, glyphBackground: mode }, "read", "#00ff00").bg, undefined)
  }
  // Off: the same bag paints the background as before.
  assert.equal(glyphPaint({ ...display, glyphBackground: "off" }, "request", "#ffa500").bg, NAMED_COLORS.green)
  assert.equal(glyphPaint({ ...display, glyphBackground: "off" }, "read", "#00ff00").bg, "#123456")
})

test("an explicit foreground is never substituted for the tile contrast cap", () => {
  const display = { glyphBackground: "time", glyphColors: { shell: { fg: "black" } } }
  const paint = glyphPaint(display, "shell", "#00ff00")
  // The user's colour is the ink in every mode, even when it is too dark for
  // the ramp to rescue: preference outranks the readability cap.
  assert.equal(paint.fg, NAMED_COLORS.black)
  assert.equal(rampTile(paint.fg, paint.ramp, 1), rampColor(paint.ramp, 1))
  // A readable custom ink caps the tile, but the glyph colour never changes.
  const bright = glyphPaint({ ...display, glyphColors: { shell: { fg: "white" } } }, "shell", "#00ff00")
  assert.equal(bright.fg, NAMED_COLORS.white)
  assert.notEqual(rampTile(bright.fg, bright.ramp, 1), rampColor(bright.ramp, 1))
  assert.ok(contrastRatio(bright.fg, rampTile(bright.fg, bright.ramp, 1)) >= 4.5)
})

test("status glyph values fall back on wide input and action-glyph collisions", () => {
  assert.deepEqual(sanitizeDisplayOptions({ glyphs: { failure: "\u4f60" } }).glyphs, {})
  assert.deepEqual(sanitizeDisplayOptions({ glyphs: { running: "ab" } }).glyphs, { running: "a" })
  // An action glyph cannot be a status decoration: the action wins.
  assert.deepEqual(sanitizeDisplayOptions({ glyphs: { failure: "r", running: ">" } }).glyphs, {})
  assert.equal(effectiveGlyphs({ glyphs: { failure: "r" } }).failure, "X")
  assert.equal(setMenuGlyph({}, "failure", "\u4f60").rejected, true)
  const remapped = setMenuGlyph({}, "failure", "!")
  assert.equal(remapped.display.glyphs.failure, "!")
  assert.equal(remapped.changed, true)
  // The collision is a no-op, not a phantom edit.
  assert.equal(setMenuGlyph({}, "failure", "r").changed, false)
  // `r` resets the whole display back to the stock decorations.
  const reset = menuReduce({ cursor: 0 }, "reset", {
    glyphBackground: "cost",
    glyphs: { failure: "!", running: "~" },
  })
  assert.equal(effectiveGlyphs(reset.display).failure, "X")
  assert.equal(effectiveGlyphs(reset.display).running, "\u2026")
})

test("registration options win per field for the ramp and per color slot", () => {
  const file = {
    glyphBackground: "cost",
    glyphRamp: "navy-cyan",
    glyphColors: { shell: { fg: "red", bg: "#111111" }, read: { fg: "green" } },
  }
  const merged = resolveDisplayOptions(
    { glyphRamp: "purple-orange", glyphColors: { shell: { fg: "blue" }, edit: { bg: "yellow" } } },
    file,
  )
  assert.equal(merged.glyphRamp, "purple-orange")
  assert.deepEqual(merged.glyphColors, {
    shell: { fg: "blue", bg: "#111111" },
    read: { fg: "green" },
    edit: { bg: "yellow" },
  })
  // An invalid registered ramp/color does not mask the valid file value.
  assert.equal(resolveDisplayOptions({ glyphRamp: "neon" }, file).glyphRamp, "navy-cyan")
  assert.equal(resolveDisplayOptions({ glyphColors: { shell: { fg: "chartreuse" } } }, file).glyphColors.shell.fg, "red")
})

test("saving persists the ramp and colors, clears defaults and preserves unrelated keys", () => {
  const { root, env } = tempEnv()
  const home = join(root, "home")
  const path = userOptionsPath(env, home)
  writeJson(path, { model: "provider/model", glyphColors: { alien: { fg: "blue" }, shell: { bg: "#000000" } } })
  assert.equal(
    saveDisplayOptions(
      {
        glyphBackground: "off",
        glyphRamp: "black-white",
        glyphs: { shell: "$" },
        glyphColors: { shell: { fg: "red", bg: "#ABC" }, read: { bg: "green" } },
      },
      env,
      home,
    ),
    true,
  )
  const saved = JSON.parse(readFileSync(path, "utf8"))
  assert.equal(saved.model, "provider/model")
  assert.equal(saved.glyphBackground, "off")
  assert.equal(saved.glyphRamp, "black-white")
  assert.deepEqual(saved.glyphColors, {
    alien: { fg: "blue" },
    shell: { fg: "red", bg: "#aabbcc" },
    read: { bg: "green" },
  })
  // Defaults vanish, known colors clear, forward-compatible unknown color
  // keys and the model pin survive.
  assert.equal(saveDisplayOptions({ glyphBackground: "off" }, env, home), true)
  const reset = JSON.parse(readFileSync(path, "utf8"))
  assert.equal("glyphRamp" in reset, false)
  assert.deepEqual(reset.glyphColors, { alien: { fg: "blue" } })
  assert.equal(reset.model, "provider/model")
  // Round trip through the reader: the default ramp is not a stored value.
  assert.equal(readDisplayOptions(undefined, env, home).glyphRamp, "black-red")
})

test("stripRun exposes the selected ramp and original icon per action cell", () => {
  const items = [
    { id: "a", icon: "r", turn: 1, req: 1, start: 1700000000000, end: 1700000000100 },
    { id: "b", icon: "*", turn: 1, req: 1, start: 1700000000000, end: 1700000001000 },
  ]
  const cells = stripRun(items, null, { glyphBackground: "time", glyphRamp: "navy-cyan" })
  const actions = cells.filter((cell) => !cell.sep && cell.req == null)
  assert.deepEqual(actions.map((cell) => cell.icon), ["r", "*"])
  assert.ok(actions.every((cell) => cell.ramp === "navy-cyan"))
  assert.deepEqual(actions.map((cell) => cell.heat), glyphHeat(items))
  assert.ok(cells.filter((cell) => cell.sep).every((cell) => cell.ramp == null))
  assert.equal(cells.find((cell) => cell.req != null).ramp, null)
  // Invalid/absent ramps fall back to the default.
  const fallback = stripRun(items, null, { glyphBackground: "time", glyphRamp: "neon" })
  assert.ok(fallback.filter((cell) => !cell.sep && cell.req == null).every((cell) => cell.ramp === "black-red"))
  assert.ok(stripRun(items, null, "cost").every((cell) => cell.ramp === "black-red" || cell.ramp == null))
})

test("menu cycles the shading ramp only while shaded and previews it", () => {
  let result = menuReduce({ cursor: 1 }, "right", {})
  assert.equal(result.display.glyphRamp, "blue-red")
  result = menuReduce({ cursor: 1 }, "left", result.display)
  assert.equal(result.display.glyphRamp, "black-red")
  // Enter steps the same way a right arrow does.
  assert.equal(menuReduce({ cursor: 1 }, "enter", {}).display.glyphRamp, "blue-red")
  // Off: the row is inert (the saved value survives).
  result = menuReduce({ cursor: 1 }, "right", { glyphBackground: "off", glyphRamp: "blue-red" })
  assert.equal(result.display, undefined)
  assert.equal(result.state.cursor, 1)
  const view = menuView({ cursor: 1 }, { glyphRamp: "navy-cyan" }, 18, 80)
  const ramp = view.lines.find((line) => line.kind === "ramp")
  assert.match(ramp.value, /\u25a0 navy\u2192cyan/)
  assert.equal(ramp.disabled, false)
  assert.match(view.note, /ramp navy\u2192cyan/)
  const off = menuView({ cursor: 1 }, { glyphBackground: "off" }, 18, 80)
  assert.equal(off.lines.find((line) => line.kind === "ramp").disabled, true)
  assert.match(off.note, /per-action fg\/bg active/)
})

test("menu colour rows expose one swatch strip shared by paint and clicks", () => {
  assert.ok(COLOR_PALETTE.every((name) => COLOR_NAMES.includes(name)))
  const rows = menuRows({})
  const fgRow = rows.find((row) => row.kind === "color" && row.key === "shell" && row.slot === "fg")
  assert.ok(fgRow)
  // The named palette in menu order, then the custom entry. Every row names a
  // concrete colour; there is no placeholder entry.
  assert.deepEqual(fgRow.colors.map((entry) => entry.label), [...COLOR_PALETTE, "custom\u2026"])
  assert.equal(fgRow.colors.at(-1).custom, true)
  assert.equal(fgRow.selected, fgRow.colors.findIndex((entry) => entry.value === "green"))
  assert.equal(fgRow.value, "green")
  // Every block carries the paint for the name it stands for.
  for (const entry of fgRow.colors.filter((candidate) => candidate.value)) {
    assert.match(entry.hex, /^#[0-9a-f]{6}$/)
    assert.equal(entry.hex, NAMED_COLORS[entry.value])
  }
  // Invalid, duplicate and absent palette entries never become dead swatches.
  assert.deepEqual(
    colorSwatches(["red", "chartreuse", "", null, "red"]).map((entry) => entry.label),
    ["red", "custom\u2026"],
  )
  assert.deepEqual(colorSwatches([]).map((entry) => entry.label), ["custom\u2026"])
  assert.deepEqual(colorSwatches(["#ABC"]).map((entry) => entry.label), ["#aabbcc", "custom\u2026"])
  // A stored named colour selects its block; an off-palette hex selects the
  // custom entry; an absent/blank value selects the category default.
  const at = (display) =>
    menuRows(display).find((row) => row.kind === "color" && row.key === "shell" && row.slot === "fg")
  assert.equal(
    at({ glyphColors: { shell: { fg: "green" } } }).selected,
    fgRow.colors.findIndex((entry) => entry.value === "green"),
  )
  assert.equal(at({ glyphColors: { shell: { fg: "#123456" } } }).selected, fgRow.colors.length - 1)
  assert.equal(at({ glyphColors: { shell: { fg: "#123456" } } }).value, "#123456")
  assert.equal(at({}).selected, fgRow.colors.findIndex((entry) => entry.value === "green"))
  assert.equal(at({ glyphColors: { shell: { fg: "" } } }).selected, at({}).selected)
  assert.equal(swatchHighlight({}, at({ glyphColors: { shell: { fg: "blue" } } })), 3)
  assert.equal(swatchHighlight({ swatch: 99 }, at({})), fgRow.colors.length - 1)
  assert.equal(swatchHighlight({ swatch: 3 }, at({})), 3)
})

test("menu colour arrows highlight and clamp; Enter applies or prompts", () => {
  const rows = menuRows({})
  const fg = rows.findIndex((row) => row.kind === "color" && row.key === "shell" && row.slot === "fg")
  const stripCount = rows[fg].colors.length
  // ←/→ move the highlight only: no display bag, no persistence.
  let result = menuReduce({ cursor: fg }, "right", {})
  assert.equal(result.display, undefined)
  assert.equal(result.state.cursor, fg)
  assert.equal(result.state.swatch, 2)
  result = menuReduce(result.state, "right", {})
  assert.equal(result.state.swatch, 3)
  result = menuReduce(result.state, "left", {})
  assert.equal(result.state.swatch, 2)
  // Clamp at both ends (no wrap).
  assert.equal(menuReduce({ cursor: fg, swatch: 0 }, "left", {}).state.swatch, 0)
  assert.equal(menuReduce({ cursor: fg, swatch: stripCount - 1 }, "right", {}).state.swatch, stripCount - 1)
  // Enter applies the highlighted swatch as a concrete token; a pick equal to
  // the category default is still stored explicitly.
  let applied = menuReduce({ cursor: fg, swatch: 2 }, "enter", { glyphColors: { shell: { fg: "red" } } })
  assert.equal(applied.display.glyphColors.shell.fg, "yellow")
  assert.equal(applied.state.swatch, 2)
  applied = menuReduce({ cursor: fg, swatch: 0 }, "enter", { glyphColors: { shell: { fg: "blue" } } })
  assert.equal(applied.display.glyphColors.shell.fg, "red")
  // Enter on the stored swatch opens the hex prompt (the old behavior)...
  const prompt = menuReduce({ cursor: fg, swatch: 0 }, "enter", { glyphColors: { shell: { fg: "red" } } })
  assert.equal(prompt.display, undefined)
  assert.equal(prompt.prompt.kind, "color")
  assert.equal(prompt.prompt.key, "shell")
  assert.equal(prompt.prompt.slot, "fg")
  assert.equal(prompt.prompt.label, "Shell fg")
  assert.equal(prompt.prompt.value, "red")
  // ...and so does the dedicated custom entry, seeded with the current hex.
  const custom = menuReduce(
    { cursor: fg, swatch: stripCount - 1 },
    "enter",
    { glyphColors: { shell: { fg: "#123456" } } },
  )
  assert.equal(custom.prompt.kind, "color")
  assert.equal(custom.prompt.value, "#123456")
  // Moving to another row forgets the highlight, so that row starts at its
  // own stored colour.
  const down = menuReduce({ cursor: fg, swatch: 5 }, "down", {})
  assert.equal("swatch" in down.state, false)
  // Background rows are greyed and inert while shading is on; off enables
  // the same highlight/apply path and never touches the saved value before.
  const bg = rows.findIndex((row) => row.kind === "color" && row.key === "shell" && row.slot === "bg")
  assert.ok(bg > fg)
  assert.equal(menuReduce({ cursor: bg, swatch: 1 }, "right", { glyphColors: { shell: { bg: "blue" } } }).display, undefined)
  assert.equal(menuReduce({ cursor: bg, swatch: 1 }, "enter", {}).prompt, undefined)
  result = menuReduce({ cursor: bg, swatch: 0 }, "enter", { glyphBackground: "off" })
  assert.equal(result.display.glyphColors.shell.bg, "red")
})

test("swatch clicks apply by index and never move the row cursor", () => {
  const rows = menuRows({})
  const fg = rows.findIndex((row) => row.kind === "color" && row.key === "shell" && row.slot === "fg")
  const bg = rows.findIndex((row) => row.kind === "color" && row.key === "shell" && row.slot === "bg")
  const stripCount = rows[fg].colors.length
  // Index mapping: the palette in menu order, custom last.
  let click = applyMenuSwatch({ cursor: fg }, fg, 3, {})
  assert.equal(click.display.glyphColors.shell.fg, "blue")
  assert.equal(click.state.cursor, fg)
  assert.equal(click.state.swatch, 3)
  click = applyMenuSwatch({ cursor: fg }, fg, 0, { glyphColors: { shell: { fg: "yellow" } } })
  assert.equal(click.display.glyphColors.shell.fg, "red")
  assert.equal(click.changed, true)
  // Clicking a swatch on another row edits that row but never selects it.
  click = applyMenuSwatch({ cursor: fg }, bg, 1, { glyphBackground: "off" })
  assert.equal(click.display.glyphColors.shell.bg, "green")
  assert.equal(click.state.cursor, fg)
  // The custom entry opens the prompt; disabled rows and bad indices are inert.
  assert.equal(applyMenuSwatch({ cursor: fg }, fg, stripCount - 1, {}).prompt.kind, "color")
  assert.equal(applyMenuSwatch({ cursor: fg }, bg, 1, {}).display, undefined)
  assert.equal(applyMenuSwatch({ cursor: fg }, fg, undefined, {}).display, undefined)
  assert.equal(
    applyMenuSwatch({ cursor: fg }, rows.findIndex((row) => row.kind === "reset"), 1, {}).display,
    undefined,
  )
})

test("swatch layout keeps the highlight visible and never overflows", () => {
  const slots = colorSwatches()
  const wide = swatchLayout(slots, { highlight: 2, value: "yellow", width: 80 })
  assert.equal(wide.text.length <= 80, true)
  assert.equal(wide.left, false)
  assert.equal(wide.right, false)
  assert.match(wide.text, /\[■\]/)
  assert.match(wide.text, / yellow$/)
  const marked = wide.parts.filter((part) => Number.isInteger(part.index) && part.selected)
  assert.equal(marked.length, 1)
  assert.equal(marked[0].index, 2)
  assert.equal(marked[0].hex, NAMED_COLORS.yellow)
  const stored = wide.parts.filter((part) => part.stored)
  assert.equal(stored.length, 1)
  assert.equal(stored[0].index, 2)
  // The window scrolls to a highlight at either end and marks the clipped
  // side with a chevron.
  const right = swatchLayout(slots, { highlight: 0, value: "", width: 12 })
  assert.equal(right.left, false)
  assert.equal(right.right, true)
  assert.match(right.text, /^\[■\]/)
  const left = swatchLayout(slots, { highlight: slots.length - 1, value: "#123456", width: 12 })
  assert.equal(left.left, true)
  assert.equal(left.right, false)
  assert.match(left.text, /\[…\]$/)
  // Every width clips or scrolls, never overflows; the selection stays in view.
  for (const width of [0, 1, 2, 3, 5, 8, 12, 20, 40, 80]) {
    const layout = swatchLayout(slots, { highlight: 5, value: "magenta", width })
    assert.ok(layout.text.length <= width, `width ${width}: ${JSON.stringify(layout.text)}`)
    if (width >= 3) assert.ok(layout.parts.some((part) => part.index === 5), `selection at width ${width}`)
    for (const part of layout.parts) assert.ok(part.start + part.text.length <= width)
  }
  // No width or no swatch list still renders a usable empty/default strip.
  assert.equal(swatchLayout(slots, { width: 0 }).text, "")
  assert.deepEqual(swatchLayout(undefined, { width: 10 }).slots, colorSwatches())
})

test("menu colour rows render swatch spans that map back to their indices", () => {
  const stored = { glyphColors: { shell: { fg: "red", bg: "#123456" } } }
  const rows = menuRows(stored)
  const fg = rows.findIndex((row) => row.kind === "color" && row.key === "shell" && row.slot === "fg")
  const bg = rows.findIndex((row) => row.kind === "color" && row.key === "shell" && row.slot === "bg")
  for (const width of [16, 20, 30, 60, 80, 120]) {
    const view = menuView({ cursor: fg }, stored, 60, width)
    assert.ok(view.lines.every((line) => line.text.length <= width), `width ${width}`)
    const line = view.lines.find((entry) => entry.kind === "color" && entry.key === "shell" && entry.slot === "fg")
    assert.ok(line.swatch, `strip missing at width ${width}`)
    assert.equal(line.row, fg)
    // Every clickable span sits exactly on its own text, inside the row.
    for (const part of line.swatch.parts.filter((entry) => Number.isInteger(entry.index))) {
      assert.equal(line.text.slice(part.start, part.start + part.text.length), part.text)
      assert.equal(swatchIndexAt(line, part.start), part.index)
      assert.equal(swatchIndexAt(line, part.start + part.text.length - 1), part.index)
    }
    assert.equal(line.swatch.end <= width, true)
    assert.equal(swatchIndexAt(line, line.swatch.start - 1), -1)
    assert.equal(swatchIndexAt(line, line.swatch.end), -1)
  }
  const wide = menuView({ cursor: fg }, stored, 60, 120).lines.find(
    (entry) => entry.kind === "color" && entry.key === "shell" && entry.slot === "fg",
  )
  assert.match(wide.text, / red$/)
  const custom = menuView({ cursor: bg }, stored, 60, 120).lines.find(
    (entry) => entry.kind === "color" && entry.key === "shell" && entry.slot === "bg",
  )
  assert.match(custom.text, / #123456$/)
  // The custom entry carries the stored marker for an off-palette hex; the
  // palette blocks do not.
  assert.equal(custom.swatch.parts.find((part) => part.index === custom.swatch.slots.length - 1).stored, true)
  assert.equal(custom.swatch.parts.filter((part) => part.stored).length, 1)
  // The strip still renders (muted) while shading disables the row.
  assert.equal(custom.disabled, true)
  // Unset rows show their concrete category default after the blocks.
  const unset = menuView({ cursor: fg }, {}, 60, 120).lines.find(
    (entry) => entry.kind === "color" && entry.key === "shell" && entry.slot === "fg",
  )
  assert.match(unset.text, / green$/)
  assert.doesNotMatch(unset.text, /inherit/)
})

test("one action-tone map backs glyphTone", () => {
  // The single mapping: question/failure red, running yellow, reply base,
  // everything else green. toneForAction resolves it; glyphTone agrees.
  // (Ink no longer comes from these tones; it is the concrete palette
  // default the display menu shows.)
  assert.equal(ACTION_TONES.question, "red")
  assert.equal(ACTION_TONES.failure, "red")
  assert.equal(ACTION_TONES.running, "yellow")
  assert.equal(ACTION_TONES.reply, "base")
  assert.equal(DEFAULT_TONE, "green")
  for (const [key, tone] of Object.entries(ACTION_TONES)) assert.equal(toneForAction(key), tone, key)
  for (const key of ["shell", "read", "edit", "request", "todo", "", "unknown", "constructor"]) {
    assert.equal(toneForAction(key), "green", key)
  }
  assert.equal(glyphTone({ icon: "?" }), toneForAction("question"))
  assert.equal(glyphTone({ icon: "\u00bb" }), toneForAction("reply"))
  assert.equal(glyphTone({ icon: "X" }), toneForAction("failure"))
  assert.equal(glyphTone({ icon: "\u2026" }), toneForAction("running"))
  assert.equal(glyphTone({ icon: "r" }), toneForAction("read"))
})

test("per-category colour defaults are concrete palette tokens", () => {
  assert.deepEqual(DEFAULT_ACTION_COLORS, {
    question: "red",
    failure: "red",
    running: "yellow",
    reply: "white",
    request: "orange",
  })
  assert.equal(DEFAULT_ACTION_COLOR, "green")
  for (const action of GLYPH_ACTIONS) {
    const expected =
      action.key === "question" || action.key === "failure"
        ? "red"
        : action.key === "running"
          ? "yellow"
          : action.key === "reply"
            ? "white"
            : action.key === "request"
              ? "orange"
              : "green"
    const token = defaultColorFor(action.key)
    assert.equal(token, expected, action.key)
    assert.ok(COLOR_NAMES.includes(token), `${action.key} default is a palette token`)
  }
  for (const key of ["", "unknown", "constructor", "toString"]) {
    assert.equal(defaultColorFor(key), "green", key)
  }
  // Picking a block stores that literal token for that slot only.
  const rows = menuRows({})
  const shellFg = rows.findIndex((row) => row.kind === "color" && row.key === "shell" && row.slot === "fg")
  const picked = menuReduce({ cursor: shellFg, swatch: 0 }, "enter", {})
  assert.equal(picked.display.glyphColors.shell.fg, "red")
  assert.equal(picked.changed, true)
  // Reset returns every row to its per-category default (same token, same
  // selected block, same name).
  const reset = menuReduce({ cursor: shellFg }, "reset", {
    glyphColors: { question: { fg: "blue" }, shell: { bg: "magenta" } },
  })
  assert.deepEqual(effectiveGlyphColors(reset.display), {})
  const resetRows = menuRows(reset.display)
  for (const key of GLYPH_ACTIONS.map((action) => action.key)) {
    for (const slot of ["fg", "bg"]) {
      const row = resetRows.find((entry) => entry.kind === "color" && entry.key === key && entry.slot === slot)
      assert.equal(row.value, defaultColorFor(key), `${key}/${slot}`)
      assert.equal(row.selected, row.colors.findIndex((entry) => entry.value === defaultColorFor(key)))
    }
  }
  // A custom hex stays a concrete colour and selects the custom entry.
  const custom = setMenuColor({}, "read", "fg", "#ABC")
  assert.equal(custom.display.glyphColors.read.fg, "#aabbcc")
  const customRow = menuRows(custom.display).find(
    (row) => row.kind === "color" && row.key === "read" && row.slot === "fg",
  )
  assert.equal(customRow.value, "#aabbcc")
  assert.equal(customRow.selected, customRow.colors.length - 1)
})

test("an unset foreground paints the menu's concrete default, not a theme tone", () => {
  // Every category resolves to the exact palette token its `fg` row names, so
  // the menu and the glyph cannot disagree (the old semantic tones painted
  // replies in the theme's base text rather than the white the row showed).
  for (const action of GLYPH_ACTIONS) {
    const row = menuRows({}).find(
      (entry) => entry.kind === "color" && entry.key === action.key && entry.slot === "fg",
    )
    assert.ok(row, action.key)
    assert.equal(glyphPaint({}, action.key).fg, NAMED_COLORS[row.value], action.key)
    // A caller's semantic tone never overrides the concrete default; it is
    // only a last-resort ink the palette never fails to supply.
    assert.equal(glyphPaint({}, action.key, "#123456").fg, NAMED_COLORS[row.value], `${action.key} tone`)
  }
  assert.equal(glyphPaint({}, "question").fg, NAMED_COLORS.red)
  assert.equal(glyphPaint({}, "failure").fg, NAMED_COLORS.red)
  assert.equal(glyphPaint({}, "running").fg, NAMED_COLORS.yellow)
  assert.equal(glyphPaint({}, "reply").fg, NAMED_COLORS.white)
  assert.equal(glyphPaint({}, "request").fg, NAMED_COLORS.orange)
  // The request marker's row names the same palette token its glyph paints,
  // and an explicit request colour still outranks it.
  const requestRow = menuRows({}).find(
    (entry) => entry.kind === "color" && entry.key === "request" && entry.slot === "fg",
  )
  assert.equal(requestRow.value, "orange")
  assert.equal(requestRow.selected, requestRow.colors.findIndex((entry) => entry.value === "orange"))
  assert.equal(requestRow.colors[requestRow.selected].hex, NAMED_COLORS.orange)
  assert.equal(glyphPaint({ glyphColors: { request: { fg: "blue" } } }, "request").fg, NAMED_COLORS.blue)
  assert.equal(glyphPaint({ glyphColors: { request: { fg: "blue" } } }, "request", "#ffa500").fg, NAMED_COLORS.blue)
  // Genuinely "other" actions keep the green success default.
  assert.equal(glyphPaint({}, "shell").fg, NAMED_COLORS.green)
  assert.equal(glyphPaint({}, "read").fg, NAMED_COLORS.green)
  // A status cell keeps its slot fallback: the base action's foreground wins
  // while the status row itself is unset, and the status default (red/yellow)
  // applies when neither is set.
  assert.equal(glyphPaint({ glyphColors: { read: { fg: "blue" } } }, "failure", "", "read").fg, NAMED_COLORS.blue)
  assert.equal(glyphPaint({}, "failure", "", "read").fg, NAMED_COLORS.red)
  assert.equal(glyphPaint({}, "running", "", "read").fg, NAMED_COLORS.yellow)
  // A custom per-action colour still outranks the category default.
  assert.equal(glyphPaint({ glyphColors: { reply: { fg: "blue" } } }, "reply").fg, NAMED_COLORS.blue)
  // Shading still caps the ramp for that concrete ink and never changes it.
  const shaded = glyphPaint({ glyphBackground: "time" }, "reply")
  assert.equal(shaded.fg, NAMED_COLORS.white)
  assert.ok(contrastRatio(shaded.fg, rampTile(shaded.fg, shaded.ramp, 1)) >= 4.5)
})

test("colour rows name a concrete category default and select its block", () => {
  const rows = menuRows({})
  const expected = new Map([
    ["question", "red"], ["failure", "red"], ["running", "yellow"],
    ["reply", "white"], ["read", "green"], ["shell", "green"],
    ["request", "orange"],
  ])
  const view = menuView({ cursor: 0 }, {}, rows.length + 4, 120)
  for (const [key, color] of expected) {
    for (const slot of ["fg", "bg"]) {
      const line = view.lines.find(
        (entry) => entry.kind === "color" && entry.key === key && entry.slot === slot,
      )
      assert.ok(line, `${key}/${slot} line visible`)
      assert.match(line.text, new RegExp(` ${color}$`), `${key}/${slot}: ${line.text}`)
      assert.doesNotMatch(line.text, /inherit/)
      const row = rows.find((entry) => entry.kind === "color" && entry.key === key && entry.slot === slot)
      assert.equal(row.value, color, `${key}/${slot} value`)
      assert.equal(row.selected, row.colors.findIndex((entry) => entry.value === color))
      const selected = line.swatch.parts.find((part) => part.selected)
      assert.equal(selected.value, color, `${key}/${slot} selected block`)
    }
  }
  // An unset slot and an empty stored value resolve identically: same default
  // token, same selected block, same name.
  const blank = { glyphColors: { question: { fg: "" }, reply: { fg: "" } } }
  assert.deepEqual(
    menuRows(blank).filter((row) => row.kind === "color").map((row) => [row.value, row.selected]),
    rows.filter((row) => row.kind === "color").map((row) => [row.value, row.selected]),
  )
  // An explicit colour replaces the default and shows its own name.
  const stored = { glyphColors: { shell: { fg: "blue" } } }
  const explicit = menuView({ cursor: 0 }, stored, menuRows(stored).length + 4, 120)
  const shellFg = explicit.lines.find(
    (entry) => entry.kind === "color" && entry.key === "shell" && entry.slot === "fg",
  )
  assert.match(shellFg.text, / blue$/)
  assert.doesNotMatch(shellFg.text, /inherit|green/)
})

test("colour rows never overflow or show a placeholder at any width", () => {
  const rows = menuRows({})
  for (const width of [1, 2, 3, 5, 8, 12, 16, 20, 23, 25, 30, 40, 50, 60, 80, 120]) {
    const view = menuView({ cursor: 0 }, {}, rows.length + 4, width)
    for (const line of view.lines) {
      assert.ok(line.text.length <= width, `width ${width}: ${JSON.stringify(line.text)}`)
      assert.doesNotMatch(line.text, /inherit/)
      if (line.swatch) {
        assert.ok(line.swatch.text.length <= width)
        for (const part of line.swatch.parts) {
          assert.ok(part.start + part.text.length <= width, `width ${width}: ${part.text}`)
        }
      }
    }
  }
  // A strip that fits shows the selected colour's name after the blocks; a
  // narrow one scrolls around the highlight without ever clipping a name.
  const slots = colorSwatches()
  const full = swatchLayout(slots, { highlight: 2, value: "yellow", width: 80 })
  assert.match(full.text, /\[■\]/)
  assert.match(full.text, / yellow$/)
  assert.equal(full.selected, 2)
  for (const width of [0, 1, 3, 8, 12, 20, 40]) {
    const layout = swatchLayout(slots, { value: "yellow", width })
    assert.ok(layout.text.length <= width, `width ${width}: ${layout.text}`)
    assert.doesNotMatch(layout.text, /inherit/)
  }
})

test("menu color input stores literal names/hex and rejects invalid or empty input", () => {
  // Free-form colors: names and hex normalize and are stored literally.
  let set = setMenuColor({}, "shell", "fg", "#ABC")
  assert.equal(set.display.glyphColors.shell.fg, "#aabbcc")
  assert.equal(set.changed, true)
  // A pick equal to the category default is stored explicitly, not dropped.
  set = setMenuColor({}, "shell", "fg", "green")
  assert.equal(set.display.glyphColors.shell.fg, "green")
  assert.equal(set.changed, true)
  // Empty input and legacy clear words are rejected; they never clear a slot.
  for (const cleared of ["", " ", "-", "none", "default"]) {
    const rejected = setMenuColor({ glyphColors: { shell: { fg: "red" } } }, "shell", "fg", cleared)
    assert.equal(rejected.rejected, true, `expected ${JSON.stringify(cleared)} to be rejected`)
    assert.equal(rejected.display, undefined)
  }
  assert.equal(setMenuColor({}, "shell", "fg", "chartreuse").rejected, true)
  assert.equal(setMenuColor({}, "nope", "fg", "red").rejected, true)
  assert.equal(setMenuColor({}, "shell", "xx", "red").rejected, true)
  assert.equal(setMenuColor({ glyphColors: { shell: { fg: "red" } } }, "shell", "fg", "red").changed, false)
  // Every malformed form is rejected and leaves the display untouched.
  const existing = { glyphBackground: "off", glyphColors: { shell: { fg: "red" } } }
  const snapshot = JSON.parse(JSON.stringify(existing))
  for (const bad of [
    "rgb(1garbage,2garbage,3garbage)",
    "rgb(255, 0, 0)",
    "rgba(255, 0, 0, 0.5)",
    "#11223344",
    "#abcd",
    "#ab",
    "#ab cdef",
    "red blue",
    "chartreuse",
  ]) {
    const rejected = setMenuColor(existing, "shell", "fg", bad)
    assert.equal(rejected.rejected, true, `expected ${JSON.stringify(bad)} to be rejected`)
    assert.equal(rejected.display, undefined)
    assert.deepEqual(existing, snapshot)
  }
})

test("options.example.json is generic and carries the documented option names", () => {
  const example = JSON.parse(readFileSync(new URL("../options.example.json", import.meta.url), "utf8"))
  assert.equal(example.model, "provider/model-id")
  assert.ok(BACKGROUND_MODES.includes(example.glyphBackground))
  assert.ok(RAMP_NAMES.includes(example.glyphRamp))
  assert.deepEqual(sanitizeGlyphColors(example.glyphColors), {
    question: { fg: "red" },
    failure: { fg: "red" },
    running: { fg: "yellow" },
    reply: { fg: "white" },
    request: { fg: "orange" },
    shell: { fg: "green" },
    edit: { bg: "#2a1a3a" },
  })
  assert.deepEqual(sanitizeGlyphOverrides(example.glyphs), {
    shell: "$",
    thought: "*",
    todo: "#",
    failure: "!",
    running: "~",
  })
  const clean = sanitizeDisplayOptions(example)
  assert.equal(clean.glyphRamp, "black-red")
  // The example pins the documented concrete per-category defaults.
  for (const key of ["question", "failure", "running", "reply", "request", "shell"]) {
    assert.equal(clean.glyphColors[key].fg, defaultColorFor(key), key)
  }
  assert.equal(clean.glyphColors.edit.bg, "#2a1a3a")
  assert.equal(effectiveGlyphs(clean).failure, "!")
  assert.equal(effectiveGlyphs(clean).running, "~")
})

test("the bulk colour setter validates input and its picks round-trip", () => {
  const display = { glyphBackground: "off", glyphColors: { shell: { fg: "red", bg: "blue" } } }
  const snapshot = structuredClone(display)
  // Bad slots and values are rejected exactly like a per-row pick, and the
  // caller's bag is never mutated.
  for (const slot of ["fgx", "bgx", "", undefined, null, "FG"]) {
    assert.deepEqual(setMenuAllColors(display, slot, "red"), { rejected: true }, `slot ${slot}`)
  }
  for (const value of ["", "chartreuse", "#12", "#12345", "rgb(1,2,3)", "#12345678"]) {
    for (const slot of ["fg", "bg"]) {
      assert.deepEqual(setMenuAllColors(display, slot, value), { rejected: true }, `${slot} ${value}`)
    }
  }
  assert.deepEqual(display, snapshot)
  // A custom hex becomes the explicit token of every category; the other
  // channel keeps its existing value (and stays unset elsewhere).
  const picked = setMenuAllColors(display, "fg", "#123456")
  assert.equal(picked.changed, true)
  const colors = effectiveGlyphColors(picked.display)
  for (const action of GLYPH_ACTIONS) {
    assert.equal(colors[action.key].fg, "#123456", action.key)
    assert.equal(colors[action.key].bg, action.key === "shell" ? "blue" : undefined, action.key)
  }
  assert.deepEqual(display, snapshot)
  // Inputs are normalized like every other colour pick (`#ABC` -> `#aabbcc`).
  assert.equal(setMenuAllColors({}, "bg", "#ABC").display.glyphColors.shell.bg, "#aabbcc")
  // A later per-row edit changes only that key.
  const override = setMenuColor(picked.display, "shell", "fg", "green")
  assert.equal(override.display.glyphColors.shell.fg, "green")
  assert.equal(override.display.glyphColors.read.fg, "#123456")
  assert.equal(override.display.glyphColors.shell.bg, "blue")
  assert.deepEqual(display, snapshot)

  // Round trip: a uniform bulk bag reloads as a uniform bulk row, and a
  // per-row override survives the save/reload as its own row.
  const uniformEnv = tempEnv()
  const uniformHome = join(uniformEnv.root, "home")
  assert.equal(saveDisplayOptions(picked.display, uniformEnv.env, uniformHome), true)
  const uniform = readDisplayOptions(undefined, uniformEnv.env, uniformHome)
  assert.deepEqual(effectiveGlyphColors(uniform), colors)
  const uniformBulk = menuRows(uniform).find((row) => row.all && row.slot === "fg")
  assert.equal(uniformBulk.mixed, false)
  assert.equal(uniformBulk.value, "#123456")
  assert.equal(uniformBulk.selected, uniformBulk.colors.length - 1)

  const mixedEnv = tempEnv()
  const mixedHome = join(mixedEnv.root, "home")
  assert.equal(saveDisplayOptions(override.display, mixedEnv.env, mixedHome), true)
  const loaded = readDisplayOptions(undefined, mixedEnv.env, mixedHome)
  assert.deepEqual(effectiveGlyphColors(loaded), effectiveGlyphColors(override.display))
  const bulk = menuRows(loaded).find((row) => row.all && row.slot === "fg")
  assert.equal(bulk.mixed, true)
  assert.equal(bulk.value, "mixed")
  assert.equal(bulk.selected, -1)
  const shellRow = menuRows(loaded).find(
    (row) => row.kind === "color" && row.key === "shell" && row.slot === "fg",
  )
  assert.equal(shellRow.value, "green")
  const readRow = menuRows(loaded).find(
    (row) => row.kind === "color" && row.key === "read" && row.slot === "fg",
  )
  assert.equal(readRow.value, "#123456")
  assert.equal(readRow.selected, readRow.colors.length - 1)
})
