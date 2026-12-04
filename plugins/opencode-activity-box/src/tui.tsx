/** @jsxImportSource @opentui/solid */

// opencode-activity-box — clickable sidebar activity list and full-screen
// command/thought viewers for the native OpenCode V2 TUI (CLI plugin).
//
// The host compiles plugin TSX with @opentui/solid as the JSX import source
// and rewrites bare specifiers (@opencode/plugin/tui, @opentui/solid,
// solid-js, ...) to host-provided modules for local plugin sources, so this
// package needs no npm install.
//
// UI contract learned from the host bundle:
//   - mouse handlers are called with `this` = the renderable and receive
//     { x, y, relativeX, relativeY, type, button, scroll: { direction, delta },
//       modifiers, stopPropagation, preventDefault }.
//   - `flexDirection`, `flexGrow`, `fg`, `bg` are plain JSX-able setters.
//   - context.ui.panel.open(name, { presentation: "fullscreen" }) opens a
//     session.panel slot; its keyboard layers are active while it owns input.

import { spawn } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { ErrorBoundary, Show, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { activityEvent, activityItems, cellWidth, editRows, fileType, glyphChar, glyphPanelReveal, glyphPanelWindow, stripRowJump, stripRun, glyphTiles, glyphTone, hexColor, itemById, latestTaskItem, messageParts, markedItems, cursorTarget, navTarget, neighbor, rampTile, requestBase, requestDigest, requestItem, requestStateKey, relativeTime, sectionLines, stripScrollbar, STRIP_BAR_THUMB, sidebarDetailText, itemCostText, itemSummary, requestHoverText, subagentCostText, taskTurns, timingText, truncateCells, wrapLines } from "./activity-items.mjs"
import { beautifyModelPin, beautifyRequest, beautifyWanted, commandText, gistBody, gistKey, gistRequest, looksLikeCode, stripCodeFences } from "./beautify.mjs"
import { editorCommand, pathSpans, splitCommand, viewText, withSuspendedRenderer } from "./editor.mjs"
import { buildProviderConfig, parseModelReference, runTextJob } from "./llm.mjs"
import { listMessages } from "./message-history.mjs"
import { readOptionsModel } from "./options.mjs"
import { activityModelRows, activityModelRowFor, activityModelVariants, composeActivityModel, effectiveGlyphs, effectiveRamp, glyphActionKey, glyphPaint, glyphStatusKey, remapGlyph, readDisplayOptions, resolveDisplayOptions, saveActivityModel, saveDisplayOptions } from "./display-options.mjs"
import { applyMenuSwatch, createMenuState, menuReduce, menuView, setMenuAllColors, setMenuColor, setMenuGlyph } from "./display-menu.mjs"
import { NAV_ANCHOR_COMMAND, NAV_NEXT_COMMAND, NAV_PREVIOUS_COMMAND, planNav, taskPosition } from "./task-nav.mjs"
import { taskCostAmountText, taskSummaries, taskSummaryLines } from "./activity-items.mjs"
import { viewerKeysEnabled } from "./viewer-keys.mjs"
import { SUMMARY_LEVELS, buildSummaryPrompt, normalizeSummaryLevel, summaryLevelMeta, viewerSummaryText } from "./summary.mjs"

const VIEWER_NAME = "activity-box.viewer"
// How long a full-screen strip walk pauses before the screen follows the
// yellow mark (←/→, Ctrl+←/→): hold a key and the mark skips several
// glyphs while the screen holds still, switching once the walk stops.
const NAV_DEBOUNCE_MS = 500
// Sidebar glyph field: earlier glyphs hide only once the field would grow
// past this many rows.
const MAX_GLYPH_ROWS = 3

// Breadcrumb trail (buttons/pinned-sessions idiom) — one TUI reload shows
// which stages ran and where they failed.
const LOG = join(tmpdir(), "opencode", "activity-box.log")
function dbg(stage, detail) {
  try {
    mkdirSync(dirname(LOG), { recursive: true })
    appendFileSync(LOG, `${new Date().toISOString()} ${stage}${detail ? " " + JSON.stringify(detail) : ""}\n`)
  } catch {}
}

// `m` opens a two-step model + effort picker for the beautify/gist aux jobs.
// Both jobs re-read the `model` pin on every request (no cached TUI value), so
// persisting the choice here applies to the NEXT job without a reload. Effort
// rides INSIDE the model string as an omp-style `provider/model:effort` suffix
// (the direct client splits it into its reasoning field); there is no
// top-level `effort`/`variant` key. Defined at plugin scope (msg-summary /
// scheduler idiom): it takes `context` explicitly, owns no panel presentation,
// and never closes the viewer. Returns the chosen row on success, or null on
// cancel/failure. `context` is the viewer's usePlugin() context.
let modelPickerRunning = false
// While the native model/effort picker's select owns the terminal, the viewer
// must consume NO key at all — including Escape — so the dialog's filter and
// its own cancel get every keystroke. Wrap each viewer keymap command centrally;
// the guard reads the live module-scope flag at dispatch time (no Solid signal
// needed) and otherwise leaves every command's own behavior untouched.
const guardViewerCommand = (command) => ({
  ...command,
  run: (...args) => {
    if (modelPickerRunning) return
    return command.run(...args)
  },
})
async function chooseActivityModel(context) {
  // One native select at a time: an impatient second `m` while the first
  // dialog owns the terminal must not stack a second select on the panel.
  if (modelPickerRunning) return null
  modelPickerRunning = true
  const toastError = (message) => {
    dbg("activityModel.err", { message })
    context.ui.toast.show({ message: `Activity: ${message}`, variant: "error" })
  }
  try {
    let rows
    try {
      const location = context.location ?? context.data.location.default()
      await context.data.location.model.sync(location)
      rows = activityModelRows(context.data.location.model.list(location) ?? [])
    } catch (error) {
      toastError(`model list failed: ${String(error?.message ?? error).slice(0, 160)}`)
      return null
    }
    if (!rows.length) {
      toastError("no models available for beautify/gist jobs")
      return null
    }
    // Fresh read right before highlighting and writing so a concurrent edit
    // survives; the same read path the jobs use (readOptionsModel). A
    // registration `model` pin is the fallback when the file has none.
    const current = parseModelReference(readOptionsModel() || context.options?.model)
    const currentRow = activityModelRowFor(rows, current)
    const picked = await context.ui.dialog.select({
      title: "Activity model",
      placeholder: "Filter models…",
      options: rows,
      current: currentRow?.value,
    })
    if (picked == null) return null
    // dialog.select resolves the option's `value` — or the option object
    // itself on some wrapper versions (msg-summary finding).
    const value = picked?.value ?? picked
    const row = rows.find((r) => r.value === String(value))
    if (!row) {
      toastError("could not map that pick to a model")
      return null
    }
    const effortPick = await context.ui.dialog.select({
      title: `Effort for ${row.title}`,
      options: [{ value: "", title: "default (no effort)" }, ...activityModelVariants(row.model)],
      current: row === currentRow ? (current?.effort ?? "") : "",
    })
    if (effortPick == null) return null
    const variant = String(effortPick?.value ?? effortPick)
    const composed = composeActivityModel(
      row.model.providerID,
      row.model.modelID || row.model.id,
      variant,
    )
    if (!saveActivityModel(composed)) {
      toastError("could not save the activity model")
      return null
    }
    dbg("activityModel.set", { model: composed })
    context.ui.toast.show({
      message: `Activity model: ${row.title}${variant ? `@${variant}` : ""}`,
      variant: "success",
    })
    return row
  } catch (error) {
    toastError(`could not set the activity model: ${String(error?.message ?? error).slice(0, 160)}`)
    return null
  } finally {
    modelPickerRunning = false
  }
}

// Full-history request numbering: the host seeds its message cache with only
// the newest page of a long session, so counting assistant messages from the
// window would restart `req N` at the window's start. src/message-history.mjs
// reads that window and, once per session, pages the whole history in to
// index it here (sessionID -> requestBaseIndex + window anchor). The strip
// still draws only the newest window; the index only supplies the base.
const historyIndex = new Map()

// Prompt-gist cache (on disk): a request card's gist is a pure function of
// the prompt, so it is distilled ONCE per prompt — shared by every request
// card of the same turn and reused across TUI reloads. Plain JSON map of
// gistKey(prompt) -> gist text under ~/.cache; best effort throughout: a
// missing or corrupt cache only costs one extra aux-model call.
const GIST_CACHE_FILE = resolve(homedir(), ".cache", "opencode-activity-box", "gists.json")
const GIST_CACHE_MAX = 128
let gistCache = {}
try {
  const cached = existsSync(GIST_CACHE_FILE) ? readFileSync(GIST_CACHE_FILE, "utf8") : ""
  gistCache = cached ? JSON.parse(cached) : {}
  if (!gistCache || typeof gistCache !== "object" || Array.isArray(gistCache)) gistCache = {}
} catch {
  gistCache = {}
}
const gistCachePut = (key, text) => {
  const next = {}
  for (const [k, v] of Object.entries(gistCache)) if (k !== key) next[k] = v
  next[key] = text
  const keys = Object.keys(next)
  for (const k of keys.slice(0, Math.max(0, keys.length - GIST_CACHE_MAX))) delete next[k]
  gistCache = next
  try {
    mkdirSync(dirname(GIST_CACHE_FILE), { recursive: true })
    writeFileSync(GIST_CACHE_FILE, JSON.stringify(gistCache))
  } catch {
    // best effort — an unwritable cache only costs a re-distill later
  }
}

// One glyph cell in the packed sidebar field. Hover highlights the cell
// (fixed-width, so the field never shifts) and reports the item for the
// detail row; a press+release on the same cell fires onClick so a drag-select
// never opens a viewer.
function Glyph(props) {
  const [hover, setHover] = createSignal(false)
  let downX = null
  let downY = null
  return (
    <text
      fg={props.fg}
      width={1}
      wrapMode="none"
      bg={hover() ? "#5a5a5a" : props.bg}
      onMouseOver={() => {
        setHover(true)
        props.onHover?.(props.item)
      }}
      onMouseOut={() => {
        setHover(false)
        props.onHover?.(null)
      }}
      onMouseDown={(e) => {
        downX = e.x
        downY = e.y
      }}
      onMouseUp={(e) => {
        const click = downX === e.x && downY === e.y
        downX = null
        downY = null
        if (click) props.onClick()
      }}
    >
      {props.glyph ?? glyphChar(props.item.icon)}
    </text>
  )
}

// One fixed-width clickable icon cell for the sidebar title row (hover wash,
// no width shift — the glyph string is constant); a press+release on the same
// cell fires onClick so a drag-select never triggers navigation.
function Chip(props) {
  const [hover, setHover] = createSignal(false)
  let downX = null
  let downY = null
  return (
    <text
      fg={props.fg}
      bg={hover() ? "#5a5a5a" : undefined}
      onMouseOver={() => setHover(true)}
      onMouseOut={() => setHover(false)}
      onMouseDown={(e) => {
        downX = e.x
        downY = e.y
      }}
      onMouseUp={(e) => {
        const click = downX === e.x && downY === e.y
        downX = null
        downY = null
        if (click) props.onClick()
      }}
    >
      {props.text}
    </text>
  )
}

// One hoverable list row. Hover washes the background; a press and release on the
// same row within 2 cells counts as a click, so a drag-select of the label
// never opens a viewer. The label starts at the left edge and is always
// truncated to the measured sidebar width so it can never wrap.
function Row(props) {
  const [hover, setHover] = createSignal(false)
  let downX = null
  let downY = null
  return (
    <text
      fg={props.fg}
      bg={hover() ? "#5a5a5a" : undefined}
      width={props.width}
      onMouseOver={() => setHover(true)}
      onMouseOut={() => setHover(false)}
      onMouseDown={(e) => {
        downX = e.x
        downY = e.y
      }}
      onMouseUp={(e) => {
        const click = downY === e.y && downX !== null && Math.abs(e.x - downX) <= 2
        downX = null
        downY = null
        if (click) props.onClick()
      }}
    >
      {truncateCells(props.label, props.width)}
    </text>
  )
}

// Non-clickable sidebar line (task header, "earlier" note).
function Note(props) {
  return <text fg={props.fg}>{truncateCells(props.text, props.width)}</text>
}

// Theme colors (msg-summary/sess-stats idiom): semantic tokens first, hue
// scales for accents and statuses, flat TuiThemeCurrent fields as a second
// chance, plain hex only as last-resort fallback. The theme hands colors
// over as RGBA objects or strings depending on the theme file, so each
// value is normalized to `#rrggbb` here (the color math and the <text fg>
// props both want plain hex).
function themeColors(theme) {
  const hue = (name, step) => theme?.hue?.[name]?.[step] ?? theme?.hue?.[name]?.[String(step)]
  const paint = (value) => hexColor(value) || (typeof value === "string" ? value : undefined)
  return {
    base: paint(theme?.text?.base ?? theme?.current?.text),
    muted: paint(theme?.text?.muted ?? theme?.current?.textMuted),
    accent: paint(hue("accent", 200) ?? theme?.current?.accent),
    red: paint(theme?.text?.feedback?.error?.base ?? hue("red", 300) ?? theme?.current?.error ?? "#ff5f5f"),
    green: paint(theme?.text?.feedback?.success?.base ?? hue("green", 300) ?? theme?.current?.success ?? "#5fff87"),
    yellow: paint(theme?.text?.feedback?.warning?.base ?? hue("yellow", 300) ?? theme?.current?.warning ?? "#ffff5f"),
    // Request markers (`:`): follows a theme orange when the theme has one.
    orange: paint(hue("orange", 300) ?? "#ffa500"),
    cyan: paint(hue("cyan", 300) ?? "#5fd7ff"),
    blue: paint(hue("blue", 300) ?? theme?.current?.info ?? "#5fafff"),
    purple: paint(hue("purple", 300) ?? "#af87ff"),
    // Diff widget palette (native edit blocks): theme diff tokens with the
    // host's default dark-theme values as fallbacks.
    diffNum: paint(theme?.diff?.lineNumber?.text ?? theme?.current?.diffLineNumber ?? "#888888"),
    diffAddSign: paint(theme?.diff?.highlight?.added ?? theme?.current?.diffHighlightAdded ?? "#22c55e"),
    diffDelSign: paint(theme?.diff?.highlight?.removed ?? theme?.current?.diffHighlightRemoved ?? "#ef4444"),
    diffAddBg: paint(theme?.diff?.background?.added ?? theme?.current?.diffAddedBg ?? "#354933"),
    diffDelBg: paint(theme?.diff?.background?.removed ?? theme?.current?.diffRemovedBg ?? "#3f191a"),
    diffContextBg: paint(theme?.diff?.background?.context ?? theme?.current?.diffContextBg),
    diffHunkFg: paint(theme?.diff?.text?.hunkHeader ?? theme?.current?.diffHunkHeader),
    diffAddNumBg: paint(theme?.diff?.lineNumber?.background?.added ?? theme?.current?.diffAddedLineNumberBg),
    diffDelNumBg: paint(theme?.diff?.lineNumber?.background?.removed ?? theme?.current?.diffRemovedLineNumberBg),
  }
}

const statusColor = (c, status) => (status === "error" ? c.red : status === "completed" ? c.green : c.yellow)

// Sidebar glyph tone (glyphTone) -> theme color.
const toneColor = (c, tone) =>
  ({ base: c.base, cyan: c.cyan, green: c.green, yellow: c.yellow, blue: c.blue, purple: c.purple, red: c.red, orange: c.orange })[tone] ?? c.base

const labelColor = (c, label) =>
  label === "thinking" || label === "diff"
    ? c.cyan
    : label === "command"
      ? c.green
      : label === "input"
        ? c.purple
        : label === "error"
          ? c.red
          : label === "output"
            ? c.blue
            : c.muted

// Code-token colors (the companion TUI's bash highlight table adapted to theme
// hues): keyword purple, command accent (bold there), string green, comment
// muted, variable cyan, operator yellow, plain base. `ansi-*` classes come
// from ansiSegments (terminal output) and map straight onto theme hues.
const codeColor = (c, cls) =>
  typeof cls === "string" && cls.startsWith("ansi-")
    ? (c[cls.slice(5)] ?? c.base)
    : cls === "keyword"
    ? c.purple
    : cls === "command"
      ? c.accent
      : cls === "string"
        ? c.green
        : cls === "comment"
          ? c.muted
          : cls === "variable"
            ? c.cyan
            : cls === "operator"
              ? c.yellow
              : cls === "lineno"
                ? c.diffNum
                : cls === "sign-add"
                  ? c.diffAddSign
                  : cls === "sign-del"
                    ? c.diffDelSign
                    : c.base

// Viewer line colors: section labels per section, rule rows in their
// section's label color, edit blocks muted-headed with hunk separators in
// the theme's hunk color, diff notes yellow, error text red, everything
// else base.
const lineColor = (c, line) =>
  line.role === "rule" || line.role === "label"
    ? labelColor(c, line.label)
    : line.role === "edit-head"
      ? c.muted
      : line.role === "diff-add"
        ? c.green
        : line.role === "diff-del"
          ? c.red
          : line.role === "diff-hunk"
            ? c.diffHunkFg ?? c.purple
            : line.role === "diff-meta"
              ? c.cyan
              : line.role === "diff-context"
                ? c.muted
                : line.role === "diff-note"
                  ? c.yellow
                  : line.role === "table-head"
                    ? c.accent
                    : line.role === "table-sep"
                      ? c.muted
                      : line.role === "table-btn"
                        ? c.cyan
                        : line.label === "error"
                          ? c.red
                          : line.label === "metadata"
                            ? c.muted
                            : c.base

// Row background tint for edit diffs (native edit blocks tint added rows
// green, removed rows red, and hunk separators the context gray).
const rowBg = (c, line) =>
  line.bg === "add" ? c.diffAddBg : line.bg === "del" ? c.diffDelBg : line.bg === "context" ? c.diffContextBg : undefined

// Sidebar activity list: a title row on top — `< > >>` task navigation plus
// the `Activity (n/m)` latest-action viewer — then the SHOWN task only: a prompt header
// and a packed field of single-cell color-coded glyphs (one per item, execution
// order, oldest first, folding across lines). `<`/`>` pin the sidebar to the
// previous/next user prompt and scroll the main conversation there; `>>`
// unpins, jumping to and sticking with the latest prompt (the default).
// Hovering a glyph previews its label in the bottom detail row. Every text
// line truncates to the sidebar width measured via onSizeChange (no wrapping).
function ActivityList(props) {
  const context = usePlugin()
  dbg("list-mount", { sessionID: props.sessionID ?? null })
  const [width, setWidth] = createSignal(16)
  const colors = themeColors(context.theme)

  // Shown-task state (pinned turn / follow-latest) and the nav actions live
  // in setup — shared with the ctrl+pageup/ctrl+pagedown key commands — and
  // arrive as props. Turn numbers match taskTurns()/activityItems.
  const turnItems = () => props.items().filter((item) => item.turn === props.currentTurn())
  // Title count: the SHOWN task's number out of the session's tasks — it
  // used to be the total item count over all tasks, which never changed
  // while paging and said nothing about where in the session you are.
  const pos = () => taskPosition(props.turns(), props.currentTurn())
  // Packed glyph field: the turn's items, one 1-cell glyph each, folding
  // across lines. Nothing hides until the field would grow past
  // MAX_GLYPH_ROWS rows; beyond that the `…` marker takes one glyph cell,
  // so one fewer glyph is shown and the field never spills into an extra
  // row.
  const slots = () => Math.max(1, width()) * MAX_GLYPH_ROWS
  // The field's entries: the turn's items with a `:` request-start marker
  // before each model request's batch (markedItems) — markers take glyph
  // slots like the actions do.
  const entries = () => markedItems(turnItems())
  const hidden = () => Math.max(0, entries().length - slots())
  const glyphs = () => entries().slice(-(hidden() > 0 ? slots() - 1 : slots()))
  // Duration heat over the glyphs shown: every finished action (agent
  // replies included) paints its glyph's BACKGROUND tile with the display
  // menu's selected ramp, shaded by how long it ran — the longer it runs the
  // hotter its tile, since slow is the badness — so the field reads as a
  // per-task "where did the time go" map. A configured per-action (or
  // failure/running status) foreground paints in EVERY mode; on a ramp tile
  // it becomes the tile's ink, so the ramp is capped for that ink and yields
  // when they compete instead of washing the glyph out. An explicit
  // foreground is never substituted: if no shade of the ramp can make it
  // readable, the user's colour still wins. Unset glyphs paint their
  // category's concrete palette default — green for successes and every other
  // action, `white` for replies, `red` for questions and failures, `yellow`
  // for in-flight calls (the same token the display menu shows) — and untimed
  // items stay on the plain background. The ramp itself lives in
  // glyphHeat/glyphTiles (heat values) and rampTile (color), shared with the
  // full-screen action strip, so the same action wears the same tile in
  // both. With the background off, each action's configured bg applies as
  // well; unset actions paint no background.
  const tiles = createMemo(() => {
    const list = glyphs()
    const mode = props.display?.glyphBackground ?? "time"
    const heats = glyphTiles(list.filter((entry) => !entry.mark), mode, props.display)
    const glyphMap = effectiveGlyphs(props.display)
    const ramp = effectiveRamp(props.display)
    let at = 0
    return list.map((entry) => {
      if (entry.mark) return { mark: entry }
      const item = entry
      const tone = toneColor(colors, glyphTone(item, props.display))
      // A status-decorated tool icon paints through its failure/running row;
      // the base action is the per-slot fallback, so an untouched status row
      // keeps the action's colors exactly as before.
      const actionKey = glyphActionKey(item.icon, props.display)
      const statusKey = glyphStatusKey(item.icon, props.display)
      const paint = glyphPaint(props.display, statusKey || actionKey, tone, actionKey)
      const heat = heats[at++]
      return {
        item,
        fg: paint.fg,
        bg: paint.bg,
        glyph: remapGlyph(glyphChar(item.icon), glyphMap),
        tile: mode === "off" || heat == null ? null : rampTile(paint.fg, ramp, heat),
      }
    })
  })
  const [hovered, setHovered] = createSignal(null)
  const [now, setNow] = createSignal(Date.now())
  const clock = setInterval(() => setNow(Date.now()), 1000)
  onCleanup(() => clearInterval(clock))
  createEffect(on(() => [props.sessionID, props.currentTurn()], () => setHovered(null)))
  const detail = (item) =>
    [itemSummary(item), item.time ? `${relativeTime(item.time)} ago` : ""].filter(Boolean).join(" \u00b7 ")
  // The hover row's leading glyph wears the same paint as the field: the
  // configured per-action (or failure/running status) foreground in every
  // mode, with the category's concrete palette default as the fallback. Only
  // the glyph is coloured; the description stays muted.
  const hoverPaint = () => {
    const item = hovered()
    if (!item) return null
    const tone = toneColor(colors, glyphTone(item, props.display))
    const actionKey = glyphActionKey(item.icon, props.display)
    const statusKey = glyphStatusKey(item.icon, props.display)
    return glyphPaint(props.display, statusKey || actionKey, tone, actionKey)
  }
  // Refresh on mount and whenever the sidebar's session changes. The live
  // event feed is deliberately NOT here: the host unmounts this widget while
  // a full-screen panel owns the screen, so a listener registered in this
  // component goes silent exactly while the full-screen viewer is open (new
  // activities stopped registering; the viewer footer's `N/M` counter froze
  // and ←/→ could not reach the new items). The event subscription lives in
  // setup for the whole TUI run and feeds the same signals.
  createEffect(on(() => props.sessionID, () => void props.refresh(props.sessionID)))

  return (
    <Show when={props.sessionID}>
      <box
        flexDirection="column"
        onSizeChange={function () {
          const w = typeof this?.width === "number" ? this.width : 0
          if (w > 0) {
            setWidth(Math.floor(w))
            // Report the measured width to setup: the full-screen viewer's
            // glyph panel packs exactly this many glyphs per row, so one
            // panel row mirrors one sidebar field row.
            props.onWidth?.(Math.floor(w))
          }
        }}
      >
        <box flexDirection="row" width={width()}>
          <box width={Math.max(0, width() - 6)} flexShrink={0}>
            {width() > 6 && <Row
              width={width() - 6}
              fg={colors.base}
              label={`Activity (${pos().task}/${pos().total})`}
              onClick={() => props.onLatest()}
            />}
          </box>
          <Chip text={"< "} fg={colors.muted} onClick={() => props.onTaskNav(-1)} />
          <Chip text={"> "} fg={colors.muted} onClick={() => props.onTaskNav(1)} />
          <Chip text={">>"} fg={props.pinned() > 0 ? colors.accent : colors.muted} onClick={() => props.onJumpLatest()} />
        </box>
        {(props.currentTask() || turnItems().length > 0) && (
          <Note
            width={width()}
            fg={colors.purple}
            text={props.currentTask()?.prompt ?? turnItems()[0].prompt}
          />
        )}
        {turnItems().length === 0 && (
          <Note
            width={width()}
            fg={colors.muted}
            text={props.turns().length > 0 ? "no activity for this task" : "no activity yet"}
          />
        )}
        {turnItems().length > 0 && (
          <box flexDirection="row" flexWrap="wrap" width={width()}>
            {hidden() > 0 && (
              <text width={1} wrapMode="none" fg={colors.muted}>
                {"\u2026"}
              </text>
            )}
            {tiles().map((entry) => {
              if (entry.mark) {
                // Request-start marker: hover exposes the card's total/timing;
                // a press opens its prompt, metadata and action list. Its
                // `request` color pair applies like any other action.
                const card = requestItem(props.items(), entry.mark.req)
                const paint = glyphPaint(props.display, "request", colors.orange)
                return (
                  <Glyph
                    item={card ? { ...card, label: `req ${entry.mark.req}` } : { icon: ":", label: `req ${entry.mark.req}` }}
                    glyph={remapGlyph(":", effectiveGlyphs(props.display))}
                    fg={paint.fg}
                    bg={paint.bg}
                    onHover={setHovered}
                    onClick={() => card && props.onOpen(card)}
                  />
                )
              }
              const { item, fg, bg, tile, glyph } = entry
              return (
                <Glyph
                  item={item}
                  glyph={glyph}
                  fg={fg}
                  bg={bg ?? tile ?? undefined}
                  onHover={setHovered}
                  onClick={() => props.onOpen(item)}
                />
              )
            })}
          </box>
        )}
        {hovered() && (
          <>
            <box flexDirection="row" width={width()}>
              <text width={1} wrapMode="none" fg={hoverPaint()?.fg}>
                {remapGlyph(glyphChar(hovered().icon), effectiveGlyphs(props.display))}
              </text>
              <text fg={colors.muted}>
                {truncateCells(` ${detail(hovered())}`, Math.max(0, width() - 1))}
              </text>
            </box>
            {/* Detail row: completion time + duration (not start time) and,
                for a request marker, the recorded cost — one row, so the
                label's truncation can never eat the timing. */}
            {sidebarDetailText(hovered()) && (
              <Note width={width()} fg={colors.muted} text={`  ${sidebarDetailText(hovered())}`} />
            )}
          </>
        )}
        {!hovered() && (
          <>
            {taskSummaryLines(
              props.summaries()[props.currentTurn() - 1],
              props.currentTurn() === props.turns().length && ["busy", "running", "retry"].includes(context.data.session.status(props.sessionID)),
              now(),
              turnItems(),
              width(),
            ).map((line) => (
              <Note width={width()} fg={colors.muted} text={line} />
            ))}
          </>
        )}
      </box>
    </Show>
  )
}

// Full-screen viewer for one activity item: colored header, the item's
// complete text (windowed + wrapped, colored per section, shell commands
// syntax-colored, result sections after a full-width rule; file edits lead
// with the native-style `← Edit` block — line-number gutter, tinted rows),
// and a keyboard-only status row pinned to the bottom
// (fixed-height header/footer rows + flexGrow body). Wheel and the keyboard
// scroll the text; `<`/`>` (or ←/→, p/n) switch to the previous (older) /
// next (newer) stop — actions and `:` request cards alike — while
// Ctrl+←/→ and Ctrl+↑/↓ hop one panel row of the right-side glyph strip;
// d (or ◫ /diff) opens OpenCode's built-in diff
// viewer; b (or the ✦ control) toggles the LLM-beautified command view for
// shell commands; Esc closes. Keyboard only — the status row carries no
// clickable buttons.
// Module state shared by the viewer instances: the parent's keyed <Show>
// rebuilds ActivityViewer on every selection change, so click pairing
// cannot live in component state — it would reset (and mis-fire) at every
// rebuild. One full-screen viewer at a time.
// The last strip press: its paired mouse-release must not re-derive a pick.
let stripPress = null
// The summary card's level survives the viewer's keyed rebuilds (p/n would
// otherwise drop the reader back to Brief on every item switch).
let lastSummaryLevel = "brief"
// Vertical scrollbar drag latch; an old latch expires if release is lost.
let barDrag = null
function ActivityViewer(props) {
  const context = usePlugin()
  const colors = themeColors(context.theme)
  // Live view of the opened item: the keyed <Show> rebuilds this viewer only
  // when the selection changes, but items() is rebuilt on every refresh —
  // re-look-up the item so streaming updates (growing tool output, status
  // flips) render in place with the scroll position preserved. The captured
  // props.item is the fallback while the item is absent from the list.
  const item = () => itemById(props.items(), props.item.id) ?? props.item
  // The strip walk's yellow mark (setup's deferred cursor): where the
  // arrows are heading while the screen still shows `item()`. Falls back
  // to the shown item while no walk is pending.
  const mark = () => props.cursor?.() ?? item()
  const [scroll, setScroll] = createSignal(0)
  const [rows, setRows] = createSignal(24)
  const [cols, setCols] = createSignal(Math.max(1, (props.panel.width ?? 80) - 24))
  const [panelWidth, setPanelWidth] = createSignal(props.panel.width ?? 80)
  // Glyph panel width: exactly the sidebar field's measured row width —
  // one glyph per cell, so one panel row mirrors one sidebar row — capped
  // so the body keeps a usable width on a narrow terminal (one separator
  // cell, one scrollbar cell, at least twenty body cells). Before the
  // sidebar has ever been measured (no sidebar slot on this build) it
  // falls back to twenty columns.
  const glyphWidth = () => {
    const side = Math.floor(Number(props.sidebarWidth?.()) || 0)
    return Math.max(1, Math.min(side > 0 ? side : 20, panelWidth() - 22))
  }
  const [glyphHeight, setGlyphHeight] = createSignal(20)
  const [glyphTop, setGlyphTop] = createSignal(0)

  // [cp] copy (tables and fenced code blocks): the row's `copy` payload goes
  // to the clipboard via OSC 52 and the outcome shows in the status row for a
  // few seconds.
  const [notice, setNotice] = createSignal("")
  let noticeTimer = null
  const flashNotice = (text) => {
    setNotice(text)
    if (noticeTimer) clearTimeout(noticeTimer)
    noticeTimer = setTimeout(() => setNotice(""), 4000)
  }
  const copyTable = (text) => {
    const ok = text && writeOsc52(text)
    flashNotice(
      ok
        ? "\u2713 copied to clipboard"
        : text
          ? "copy unavailable (OSC 52 needs a terminal)"
          : "nothing to copy",
    )
  }
  // One activation path for both copy controls (table buttons and inline
  // code-block chips), shared by mouse clicks and the viewer's keyboard walk.
  const activateCopy = (line) => {
    if (!line) return
    copyTable(line.copyChip ? (line.copyChip.copy ?? "") : (line.copy ?? ""))
  }

  // LLM-beautified command view (the companion TUI's bash view behavior):
  // beautifiable shell commands show the re-formatted text instead of the raw
  // command once it lands (raw first); b / the ✦ control toggles.
  const [beautifyMode, setBeautifyMode] = createSignal("pretty")
  // Beautify entries key by item id; a request card keys by its request
  // number — requestGist keeps the gist itself under the content key it
  // distilled (state: { attempted, pending, key, text, error }).
  const beautified = () =>
    props.beautify()[item().kind === "request" ? requestStateKey(item().req) : item().id] ?? {}
  const wanted = () => item().kind === "command" && beautifyWanted(commandText(item()))
  const toggleBeautify = () => {
    const next = beautifyMode() === "pretty" ? "raw" : "pretty"
    setBeautifyMode(next)
    if (next === "pretty") props.onBeautify(item())
  }
  // Auto-beautify on open when the command is worth it (at most once per item).
  // A request card also re-fires when its own status flips (running →
  // completed) so a gist distilled against a partial batch gets refreshed
  // against the final one (requestGist's content keys dedupe the rest).
  createEffect(
    on(
      () => `${item().id}:${item().status}`,
      () => {
        if (wanted()) props.onBeautify(item())
        if (item().kind === "request") props.onGist(item())
      },
    ),
  )

  // Edit items render the native OpenTUI `<diff>` widget — the exact renderable
  // the main window's edit blocks use (tree-sitter syntax colors, numbered
  // gutter, tinted rows) — inside a scrollbox; the hand-rolled colored row
  // model remains for all other content and as the widget's error fallback.
  // Beautifiable commands swap the raw command section for the LLM-beautified
  // text (pretty mode) and lead with a yellow status note row.
  // Cap the patch handed to the native `<diff>` widget: it builds native
  // text buffers for the whole payload, and a huge (or binary-ish) patch is
  // exactly what exhausted opentui's `createTextBuffer` in the 2026-10-20
  // freeze.  Over the cap the hand-rolled edit rows take over — they wrap
  // and clamp per section like every other body.
  const WIDGET_PATCH_MAX = 200000
  const widget = () =>
    Boolean(
      item().diff?.available &&
        item().diff?.patch &&
        item().diff.patch.length <= WIDGET_PATCH_MAX,
    )
  // Memoized: the row model is rebuilt only when the item, the column width,
  // or the beautify state changes — never per scroll tick or render. (Plain
  // closures re-wrapped the whole document on every keypress, which froze for
  // seconds on huge texts; row building is also capped in sectionLines.)
  const contentRows = createMemo(() => {
    const base = item().diff?.available
      ? (item().sections ?? []).filter((s) => s?.label !== "input")
      : item().sections ?? []
    const state = beautified()
    const pretty = beautifyMode() === "pretty" && Boolean(state.text)
    let sections = wanted() && pretty
      ? base.map((s) => (s?.label === "command" ? { ...s, text: state.text } : s))
      : base
    // Request card: the LLM gist of the request — what was asked, what it
    // did, and what came out of its actions (requestGist — async, stored in
    // the beautify store under `req:N`) slots in right after the prompt
    // section once it lands.
    const card = item().kind === "request"
    if (card && state.text) {
      const at = sections.findIndex((s) => s?.label === "prompt") + 1
      sections = [
        ...sections.slice(0, at < 1 ? sections.length : at),
        { label: "gist", text: state.text },
        ...(at < 1 ? [] : sections.slice(at)),
      ]
    }
    const notes = []
    if (wanted()) {
      const note = pretty
        ? "\u2726 beautified command \u00b7 b shows raw"
        : state.pending
          ? "\u2726 beautifying\u2026 (raw shown)"
          : state.error
            ? `\u2726 beautify failed: ${state.error}`
            : ""
      if (note) {
        notes.push({ text: truncateCells(note, cols()), role: "diff-note", label: "" })
        notes.push({ text: "", role: "body", label: "" })
      }
    }
    if (card) {
      const note = state.text
        ? ""
        : state.pending
          ? "\u2726 distilling the request gist\u2026"
          : state.error
            ? `\u2726 request gist failed: ${state.error}`
            : ""
      if (note) {
        notes.push({ text: truncateCells(note, cols()), role: "diff-note", label: "" })
        notes.push({ text: "", role: "body", label: "" })
      }
    }
    const body = sectionLines(sections, cols())
    return [...notes, ...body]
  })
  // Full document (diff head + content rows) as a memo too. In widget mode
  // the native <diff> renders the edit and contentRows carries the sections,
  // so none of these rows are shown — skip building them at all.
  const doc = createMemo(() => {
    if (widget()) return []
    const merged = contentRows()
    if (!item().diff) return merged
    const head = editRows(item().diff, cols())
    return merged.length > 0 ? [...head, { text: "", role: "body", label: "" }, ...merged] : head
  })
  // Copy controls in the document: table [cp] rows and inline code-block
  // chips. The viewer's keymap walks this list with Tab / Shift+Tab and
  // activates the marked control with Enter / Space (OpenTUI exposes no Tab
  // traversal of its own, and `table-btn` rows were mouse-only before this,
  // so both controls share this one keyboard path).
  const [copyFocus, setCopyFocus] = createSignal(null)
  const isCopyLine = (line) => line?.role === "table-btn" || Boolean(line?.copyChip)
  const copyLines = () => doc().filter(isCopyLine)
  // The copy walk only sees document rows. The native diff widget replaces
  // those rows with its own view, so no Tab reachability and no footer hint
  // there even when contentRows still carries copy controls.
  const copyReachable = () => !widget() && copyLines().length > 0
  const focusedCopy = () => copyFocus()
  // A mouse click also marks the control, so Enter / Space can repeat it.
  const focusCopy = (line) => {
    if (!line) return
    setCopyFocus(line)
    activateCopy(line)
  }
  // Enter / Space without a marked control used to do nothing; point at the
  // walk (Tab focuses the first [cp] control) when there is something to
  // copy. The footer only advertises these keys when the walk is reachable.
  const activateFocusedCopy = () => {
    const focused = focusedCopy()
    if (focused) activateCopy(focused)
    else if (copyReachable()) flashNotice("Tab focuses a [cp] button")
  }
  // Props for the native diff widget (host edit-row parity: unified below
  // 120 columns, split above — the main window's own rule). Theme overrides
  // are passed only when defined so the widget's defaults survive.
  const diffWidgetProps = () => {
    const p = {
      diff: item().diff?.patch ?? "",
      view: cols() > 120 ? "split" : "unified",
      filetype: fileType(item().diff?.path ?? ""),
      wrapMode: "word",
      showLineNumbers: true,
      width: "100%",
    }
    const add = (key, value) => {
      if (value !== undefined && value !== null) p[key] = value
    }
    add("fg", colors.base)
    add("hunkFg", colors.diffHunkFg)
    add("addedBg", colors.diffAddBg)
    add("removedBg", colors.diffDelBg)
    add("contextBg", colors.diffContextBg)
    add("addedSignColor", colors.diffAddSign)
    add("removedSignColor", colors.diffDelSign)
    add("lineNumberFg", colors.diffNum)
    add("lineNumberBg", colors.diffContextBg)
    add("addedLineNumberBg", colors.diffAddNumBg)
    add("removedLineNumberBg", colors.diffDelNumBg)
    return p
  }
  // OSC 52 clipboard write (the companion TUI's copyToClipboard/writeOsc52
// dependency-free idiom): understood by local terminals and survives SSH/tmux
// when the multiplexer passthrough wrapper is used. Returns false when there
// is no terminal to carry the sequence.
function writeOsc52(text) {
  if (!process.stdout.isTTY) return false
  const sequence = `\x1b]52;c;${Buffer.from(String(text), "utf8").toString("base64")}\x07`
  const passthrough = `\x1bPtmux;\x1b${sequence}\x1b\\`
  try {
    process.stdout.write(process.env.TMUX ? sequence + passthrough : process.env.STY ? passthrough : sequence)
    return true
  } catch {
    return false
  }
}

// One clickable file path inside a viewer row (hover — or the keyboard copy
// walk's mark — highlights it at constant width; press+release on the row
// within 2 cells opens it).
  const PathLink = (link) => {
    const [hover, setHover] = createSignal(false)
    let downX = null
    let downY = null
    return (
      <text
        fg={link.fg}
        bg={hover() || link.focus ? "#5a5a5a" : undefined}
        onMouseOver={() => setHover(true)}
        onMouseOut={() => setHover(false)}
        onMouseDown={(e) => {
          downX = e.x
          downY = e.y
        }}
        onMouseUp={(e) => {
          const click = downY === e.y && downX !== null && Math.abs(e.x - downX) <= 2
          downX = null
          downY = null
          if (click) link.onClick()
        }}
      >
        {link.text}
      </text>
    )
  }
  // One rendered content row (plain colored text, or a segment row for code).
  // Plain rows containing file paths render them as clickable PathLinks;
  // `table-btn` rows render the clickable [cp] copy button (table payload in
  // `line.copy`); a body row with a `copyChip` (a closed fenced code block)
  // renders the fence text followed by a clickable inline [cp] chip whose
  // payload is the block content without the fences.
  const renderRow = (line) => {
    if (line.segments?.length) {
      return (
        <box flexDirection="row" height={1} width="100%" bg={rowBg(colors, line)}>
          {line.segments.map((seg) => (
            <text fg={codeColor(colors, seg.cls)}>{seg.text}</text>
          ))}
        </box>
      )
    }
    if (line.copyChip) {
      const chip = line.copyChip
      const chipText = chip.text || "[cp]"
      const at = line.text.endsWith(chipText) ? line.text.length - chipText.length : -1
      const head = at >= 0 ? line.text.slice(0, at) : line.text
      return (
        <box flexDirection="row" height={1} width="100%" bg={rowBg(colors, line)}>
          <text fg={lineColor(colors, line)}>{head || " "}</text>
          <PathLink
            text={chipText}
            fg={colors.cyan}
            focus={line === focusedCopy()}
            onClick={() => focusCopy(line)}
          />
        </box>
      )
    }
    if (line.role === "table-btn") {
      return (
        <box flexDirection="row" height={1} width="100%" bg={rowBg(colors, line)}>
          <PathLink
            text={line.text}
            fg={colors.cyan}
            focus={line === focusedCopy()}
            onClick={() => focusCopy(line)}
          />
        </box>
      )
    }
    const spans = pathSpans(line.text)
    const base = lineColor(colors, line)
    if (spans.some((span) => span.path)) {
      return (
        <box flexDirection="row" height={1} width="100%" bg={rowBg(colors, line)}>
          {spans.map((span) =>
            span.path ? (
              <PathLink
                text={span.text}
                fg={colors.accent}
                onClick={() => void openFileInEditor(span.path)}
              />
            ) : (
              <text fg={base}>{span.text || " "}</text>
            ),
          )}
        </box>
      )
    }
    return (
      <text height={1} fg={base} bg={rowBg(colors, line)}>
        {line.text || " "}
      </text>
    )
  }
  // Scrollbox instance in widget mode (driven by the keymap handlers).
  let scroller = null
  const maxScroll = () => Math.max(0, doc().length - rows())
  const clamp = (n) => Math.max(0, Math.min(n, maxScroll()))
  // First visible line, always in range even while the document changes.
  const top = () => clamp(scroll())
  // Tab / Shift+Tab over the copy controls; the marked row scrolls into view
  // when it sits outside the viewport. Enter / Space then activate it.
  const walkCopy = (step) => {
    const list = copyLines()
    if (list.length === 0) return
    const at = list.indexOf(copyFocus())
    const next = at < 0 ? (step > 0 ? 0 : list.length - 1) : (at + step + list.length) % list.length
    setCopyFocus(list[next])
    const row = doc().indexOf(list[next])
    if (row >= 0 && (row < top() || row >= top() + rows())) {
      setScroll(clamp(row - Math.floor(rows() / 2)))
    }
  }
  const by = (delta) => {
    if (widget()) {
      scroller?.scrollBy?.(delta)
      return
    }
    setScroll((s) => clamp(s + delta))
  }
  const toTop = () => {
    if (widget()) {
      scroller?.scrollTo?.(0)
      return
    }
    setScroll(0)
  }
  const toBottom = () => {
    if (widget()) {
      scroller?.scrollTo?.(scroller.scrollHeight ?? 0)
      return
    }
    setScroll(maxScroll())
  }

  // Live document updates (item() tracks the refreshed items list): keep the
  // tail pinned while a watched item streams — when the document grows and the
  // reader was already at the bottom, stay at the new bottom; when it shrinks,
  // pull the view back in range. Otherwise the scroll position is untouched.
  createEffect(
    on(
      () => doc().length,
      (len, prev) => {
        if (widget()) return
        if (prev !== undefined && len > prev && top() + rows() >= prev) setScroll(maxScroll())
        else if (scroll() > maxScroll()) setScroll(maxScroll())
      },
    ),
  )

  // ---- display options menu (`o`) ----------------------------------------
  // sess-stats' display-menu UX: the glyph background mode, the shading ramp
  // shared by the time/cost modes, the per-action glyphs and the per-action
  // fg/bg colors (active when the background is off). Pure row/reducer/view
  // logic lives in src/display-menu.mjs; this half maps keys, persists every
  // change through setup (props.onDisplay) and keeps the glyph column visible
  // as the live preview. Reopening resets the cursor to the first row.
  const [menu, setMenu] = createSignal(false)
  const [menuState, setMenuState] = createSignal(createMenuState(props.display))
  const [menuNote, setMenuNote] = createSignal("")
  const openMenu = () => {
    setMenuState(createMenuState(props.display))
    setMenuNote("")
    setMenu(true)
  }
  const closeMenu = () => {
    setMenu(false)
    setMenuState(createMenuState(props.display))
    setMenuNote("")
  }
  const saveDisplay = (next, notice = "") => {
    const ok = props.onDisplay?.(next)
    setMenuNote([notice, ok ? "" : "options applied in memory (write failed)"].filter(Boolean).join(" \u00b7 "))
    return ok
  }
  // Enter on a glyph row opens the host's one-line prompt (the keymap layer
  // binds keys, it cannot capture arbitrary text). The answer is normalized
  // to one cell: multi-character input keeps its first cell, while a wide or
  // empty answer is rejected and the current glyph stays.
  const promptGlyph = async (row) => {
    if (typeof context.ui.dialog?.prompt !== "function") {
      setMenuNote("glyph input unavailable on this host")
      return
    }
    try {
      const answer = await context.ui.dialog.prompt({
        title: `Glyph for ${row.label}`,
        description: "One terminal cell. Wide characters are rejected; longer text keeps its first cell.",
        value: row.value,
      })
      if (answer === undefined) return
      const result = setMenuGlyph(props.display, row.key, answer)
      if (result.rejected) {
        setMenuNote("glyph must be one cell wide")
        return
      }
      if (result.changed) saveDisplay(result.display)
    } catch (error) {
      dbg("glyph-prompt-error", { message: String(error?.message ?? error).slice(0, 120) })
      setMenuNote("glyph input failed")
    }
  }
  // Enter on a color row prompts for a named palette color or a hex value.
  // Empty or unparseable input is rejected and keeps the current color.
  const promptColor = async (row) => {
    if (typeof context.ui.dialog?.prompt !== "function") {
      setMenuNote("color input unavailable on this host")
      return
    }
    try {
      const answer = await context.ui.dialog.prompt({
        title: `Color for ${row.label}`,
        description: "A palette name (red, green, yellow, blue, magenta, cyan, white, black, gray, orange, purple) or #rgb/#rrggbb.",
        value: row.value,
      })
      if (answer === undefined) return
      // A bulk row (`All foregrounds` / `All backgrounds`) applies the answer
      // to every category through the bulk setter; a normal row keeps its
      // per-action write.
      const result = row.all
        ? setMenuAllColors(props.display, row.slot, answer)
        : setMenuColor(props.display, row.key, row.slot, answer)
      if (result.rejected) {
        setMenuNote("color must be a palette name or #rgb/#rrggbb")
        return
      }
      if (result.changed) saveDisplay(result.display)
    } catch (error) {
      dbg("color-prompt-error", { message: String(error?.message ?? error).slice(0, 120) })
      setMenuNote("color input failed")
    }
  }
  const applyMenuResult = (result) => {
    setMenuState(result.state)
    if (result.display) saveDisplay(result.display, result.notice ?? "")
    else if (result.notice) setMenuNote(result.notice)
    else if (!result.prompt) setMenuNote("")
    if (result.close) closeMenu()
    if (result.prompt?.kind === "color") void promptColor(result.prompt)
    else if (result.prompt) void promptGlyph(result.prompt)
  }
  const menuAction = (action) => {
    applyMenuResult(menuReduce(menuState(), action, props.display))
  }
  // A click on one swatch applies that colour to its row's parameter through
  // the same save path as the keyboard (live preview + persistence). It never
  // moves the row cursor: the click is a colour pick, not a row selection.
  const swatchClick = (line, index) => {
    if (!menu()) return
    applyMenuResult(applyMenuSwatch(menuState(), line.row, index, props.display))
  }
  const menuFrame = () => menuView(menuState(), props.display, Math.max(3, rows() - 2), Math.max(20, cols()))

  // ---- summary card (`s`, `1`/`2`/`3`, `r`) -------------------------------
  // A read-only card INSIDE the body box: the aux model's digest of the
  // item's content, chrome-free by construction (viewerSummaryText). State
  // lives in setup (props.summary), keyed per item and level, so a keyed
  // viewer rebuild keeps finished replies. `lastSummaryLevel` is module
  // scope for the same reason.
  const [summaryOpen, setSummaryOpen] = createSignal(false)
  const [summaryLevel, setSummaryLevel] = createSignal(lastSummaryLevel)
  const [summaryScroll, setSummaryScroll] = createSignal(0)
  const summaryState = (level = summaryLevel()) =>
    props.summary?.()[`${item().id}:${normalizeSummaryLevel(level)}`] ?? {}
  const summaryInfo = () => summaryLevelMeta(summaryLevel())
  // The card's rows: the model reply once it lands; while the FIRST request
  // is still running, the chrome-free item text it is summarizing (the same
  // viewerSummaryText input), so the card shows what the digest will cover
  // instead of a blank body. Memoized: identical text across refreshes keeps
  // the same string, so the wrap memo below does not rebuild on every tick.
  const summaryText = createMemo(() => {
    const state = summaryState()
    if (state.text) return state.text
    return state.pending ? viewerSummaryText(item()) : ""
  })
  const summaryLines = createMemo(() => {
    const text = summaryText()
    return text.trim() === "" ? [] : wrapLines(text, Math.max(8, cols()))
  })
  // The card occupies the body box with its own header and an optional
  // status row; the remaining rows scroll.
  const summaryStatus = () => {
    const state = summaryState()
    if (state.pending) return state.text ? "re-summarizing\u2026" : "summarizing\u2026"
    if (state.error) return state.text ? `summary failed: ${state.error}` : `summary unavailable: ${state.error}`
    return state.text ? "" : "no summary yet \u2014 press 1, 2, or 3"
  }
  const summaryViewport = () => Math.max(1, rows() - 1 - (summaryStatus() ? 1 : 0))
  const summaryMaxScroll = () => Math.max(0, summaryLines().length - summaryViewport())
  const summaryTop = () => Math.max(0, Math.min(summaryScroll(), summaryMaxScroll()))
  const summaryBy = (delta) => setSummaryScroll((s) => Math.max(0, Math.min(s + delta, summaryMaxScroll())))
  const summaryToTop = () => setSummaryScroll(0)
  const summaryToBottom = () => setSummaryScroll(summaryMaxScroll())
  // Request on open (or on a level switch) only when there is nothing to
  // show: a cached reply and an in-flight job are left alone. An error state
  // always carries `attempted: true`, so it must pass force — otherwise the
  // setup job's `attempted && !force` guard swallows the retry and only `r`
  // works. `r` still forces a re-run of a successful reply.
  const requestIfMissing = (level) => {
    const state = summaryState(level)
    if (!state.pending && (!state.attempted || state.error)) {
      props.onSummary?.(item(), level, Boolean(state.error))
    }
  }
  const openSummary = () => {
    const level = normalizeSummaryLevel(lastSummaryLevel)
    setSummaryLevel(level)
    setSummaryScroll(0)
    setSummaryOpen(true)
    requestIfMissing(level)
  }
  const closeSummary = () => {
    setSummaryOpen(false)
    setSummaryScroll(0)
  }
  const toggleSummary = () => {
    if (summaryOpen()) closeSummary()
    else openSummary()
  }
  const chooseSummaryLevel = (level) => {
    const next = normalizeSummaryLevel(level)
    lastSummaryLevel = next
    setSummaryLevel(next)
    setSummaryScroll(0)
    setSummaryOpen(true)
    requestIfMissing(next)
  }
  const rerunSummary = () => {
    if (!summaryOpen()) return
    setSummaryScroll(0)
    props.onSummary?.(item(), summaryLevel(), true)
  }
  // While the card owns the body, keys that would change the view, copy or
  // open a dialog underneath it are no-ops; a few keep working with the
  // card's meaning (Esc closes it first, the scroll keys drive its reply,
  // `r` re-runs it). The big keymap keeps its exact base behavior; this
  // wrapper reads the live card state at dispatch time, like
  // guardViewerCommand does for the model picker.
  const SUMMARY_OPEN_RUNS = {
    "activity-box.viewer.close": () => closeSummary(),
    "activity-box.viewer.line-up": () => summaryBy(-1),
    "activity-box.viewer.line-down": () => summaryBy(1),
    "activity-box.viewer.page-up": () => summaryBy(-summaryViewport()),
    "activity-box.viewer.page-down": () => summaryBy(summaryViewport()),
    "activity-box.viewer.top": () => summaryToTop(),
    "activity-box.viewer.bottom": () => summaryToBottom(),
    "activity-box.viewer.options-reset": () => rerunSummary(),
  }
  const SUMMARY_BLOCKED = new Set([
    "activity-box.viewer.copy-next",
    "activity-box.viewer.copy-prev",
    "activity-box.viewer.copy-activate",
    "activity-box.viewer.copy-space",
    "activity-box.viewer.prev",
    "activity-box.viewer.next",
    "activity-box.viewer.prev-arrow",
    "activity-box.viewer.next-arrow",
    "activity-box.viewer.row-back",
    "activity-box.viewer.row-forward",
    "activity-box.viewer.host-diff",
    "activity-box.viewer.beautify",
    "activity-box.viewer.edit",
    "activity-box.viewer.model",
    "activity-box.viewer.options",
  ])
  const summaryKey = (command) => ({
    ...command,
    run: (...args) => {
      if (!summaryOpen()) return command.run(...args)
      const openRun = SUMMARY_OPEN_RUNS[command.id]
      if (openRun) return openRun(...args)
      if (SUMMARY_BLOCKED.has(command.id)) return
      return command.run(...args)
    },
  })
  // Keep the stored offset in range when the reply, the width or the view
  // height changes (the render slice clamps too).
  createEffect(
    on(
      () => `${summaryLines().length}:${summaryViewport()}`,
      () => {
        if (summaryOpen() && summaryScroll() > summaryMaxScroll()) setSummaryScroll(summaryMaxScroll())
      },
    ),
  )

  // Active only while the panel owns input (host keymap-layer semantics).
  // Priority 100, like the sidebar's task keys: the copy walk owns Tab while
  // the viewer is open, ahead of the host's default Tab binding.
  context.keymap.layer(() => ({
    mode: "global",
    priority: 100,
    // Host dialogs (the native select's filter, prompts, confirms) push the
    // keymap mode "modal" while their stack is non-empty. A global layer that
    // stays enabled in that mode is consulted first and eats the dialog's
    // single-letter input ("n"/"m" typed into a model filter). Disable the
    // whole viewer layer then; `modelPickerRunning` above remains the belt
    // for the tick before the host pushes the mode.
    enabled: () => {
      try {
        return viewerKeysEnabled(context.keymap?.mode?.current?.())
      } catch {
        return true
      }
    },
    commands: [
      {
        id: "activity-box.viewer.close",
        title: "Close activity viewer",
        bind: "escape",
        run: () => (menu() ? menuAction("back") : props.panel.close()),
      },
      {
        id: "activity-box.viewer.copy-next",
        title: "Focus the next [cp] copy button",
        bind: "tab",
        run: () => {
          if (!menu()) walkCopy(1)
        },
      },
      {
        id: "activity-box.viewer.copy-prev",
        title: "Focus the previous [cp] copy button",
        bind: "shift+tab",
        run: () => {
          if (!menu()) walkCopy(-1)
        },
      },
      {
        id: "activity-box.viewer.copy-activate",
        title: "Copy the focused [cp] payload",
        bind: "return,enter",
        run: () => {
          if (menu()) menuAction("enter")
          else activateFocusedCopy()
        },
      },
      {
        id: "activity-box.viewer.copy-space",
        title: "Copy the focused [cp] payload",
        bind: "space",
        run: () => {
          if (!menu()) activateFocusedCopy()
        },
      },
      {
        id: "activity-box.viewer.line-up",
        title: "Activity viewer up",
        bind: "up",
        run: () => (menu() ? menuAction("up") : by(-1)),
      },
      {
        id: "activity-box.viewer.line-down",
        title: "Activity viewer down",
        bind: "down",
        run: () => (menu() ? menuAction("down") : by(1)),
      },
      {
        id: "activity-box.viewer.page-up",
        title: "Activity viewer page up",
        bind: "pageup",
        run: () => (menu() ? menuAction("up") : by(-rows())),
      },
      {
        id: "activity-box.viewer.page-down",
        title: "Activity viewer page down",
        bind: "pagedown",
        run: () => (menu() ? menuAction("down") : by(rows())),
      },
      { id: "activity-box.viewer.top", title: "Activity viewer top", bind: "home", run: () => menu() || toTop() },
      {
        id: "activity-box.viewer.bottom",
        title: "Activity viewer bottom",
        bind: "end",
        run: () => menu() || toBottom(),
      },
      {
        id: "activity-box.viewer.prev",
        title: "Activity viewer previous item",
        bind: "p",
        run: () => {
          if (!menu()) props.onNav(-1)
        },
      },
      {
        id: "activity-box.viewer.next",
        title: "Activity viewer next item",
        bind: "n",
        run: () => {
          if (!menu()) props.onNav(1)
        },
      },
      {
        // ←/→ walk the strip: the same stops as p/n, but deferred — each
        // press moves the yellow mark at once and the screen follows once
        // the walk pauses (setup's walkMark). Ctrl+←/→ and Ctrl+↑/↓ hop one
        // panel row (jumpRow). While the display menu is open they step the
        // selected option instead.
        id: "activity-box.viewer.prev-arrow",
        title: "Activity viewer previous item (left arrow)",
        bind: "left",
        run: () => (menu() ? menuAction("left") : props.onWalk(-1)),
      },
      {
        id: "activity-box.viewer.next-arrow",
        title: "Activity viewer next item (right arrow)",
        bind: "right",
        run: () => (menu() ? menuAction("right") : props.onWalk(1)),
      },
      {
        id: "activity-box.viewer.row-back",
        title: "Activity viewer up a strip row (ctrl+left / ctrl+up)",
        bind: "ctrl+left,ctrl+up",
        run: () => {
          if (!menu()) jumpRow(-1)
        },
      },
      {
        id: "activity-box.viewer.row-forward",
        title: "Activity viewer down a strip row (ctrl+right / ctrl+down)",
        bind: "ctrl+right,ctrl+down",
        run: () => {
          if (!menu()) jumpRow(1)
        },
      },
      {
        id: "activity-box.viewer.host-diff",
        title: "Open the built-in diff viewer (/diff)",
        bind: "d",
        run: () => {
          if (!menu()) openHostDiff()
        },
      },
      {
        id: "activity-box.viewer.beautify",
        title: "Toggle the beautified command view",
        bind: "b",
        run: () => {
          if (!menu()) toggleBeautify()
        },
      },
      {
        id: "activity-box.viewer.edit",
        title: "Open the activity view in $EDITOR",
        bind: "e",
        run: () => {
          if (!menu()) void openInEditor()
        },
      },
      {
        // Choose the model + effort for the beautify/gist aux jobs. `!menu()`
        // keeps it from firing while the display options menu is open; the
        // picker itself guards against a second simultaneous select.
        id: "activity-box.viewer.model",
        title: "Activity beautify model",
        bind: "m",
        run: () => {
          if (!menu()) void chooseActivityModel(context)
        },
      },
      {
        // Display options (background mode + action glyphs), persisted to the
        // plugin's user options file. `o` toggles; Esc backs out at any depth.
        id: "activity-box.viewer.options",
        title: "Activity display options",
        bind: "o",
        run: () => (menu() ? closeMenu() : openMenu()),
      },
      {
        id: "activity-box.viewer.options-reset",
        title: "Activity display options: reset all to defaults",
        bind: "r",
        run: () => {
          if (menu()) menuAction("reset")
        },
      },
      {
        // The summary card's own keys: `s` toggles it, `1`/`2`/`3` open it
        // at a level (the setup job keys its cache by item + level).
        id: "activity-box.viewer.summary",
        title: "Activity summary card",
        bind: "s",
        run: () => {
          if (!menu()) toggleSummary()
        },
      },
      ...SUMMARY_LEVELS.map((level) => ({
        id: `activity-box.viewer.summary-${level.id}`,
        title: `Activity summary: ${level.title}`,
        bind: level.key,
        run: () => {
          if (!menu()) chooseSummaryLevel(level.id)
        },
      })),
    ].map(summaryKey).map(guardViewerCommand),
  }))

  const last = () => Math.min(top() + rows(), doc().length)
  // Position of the walk's mark (the shown stop while no walk is pending)
  // in the chronological list (1-based, for the footer) — so the counter
  // runs ahead with the mark while a held ←/→ walks.
  const index = () => {
    const i = props.items().findIndex((x) => x?.id === mark().id)
    return i < 0 ? 0 : i
  }
  const status = () => ` [${item().status}]`
  // The owning task's recorded total, appended after the action's timing so
  // the identity row answers "what did this task cost?" as well as when it
  // ran. A task/subagent action carrying a recorded child session answers
  // "what did that sub-agent cost?" instead: the child session's recorded
  // total as `subagent cost`, otherwise the owning task total. Request cards
  // keep their own `request cost` label and never show the task total too;
  // an action without a known total shows nothing.
  const subagentCostCell = () => {
    const child = item().childSessionID
    if (!child) return ""
    return subagentCostText(item(), context.data.session.get?.(child)?.cost)
  }
  const taskCostCell = () => {
    if (item().kind === "request") return ""
    const sub = subagentCostCell()
    if (sub) return sub
    const turn = Number(item().turn)
    if (!Number.isFinite(turn) || turn <= 0) return ""
    const amount = taskCostAmountText(props.summaries?.()?.[turn - 1])
    return amount ? `task cost ${amount}` : ""
  }
  // Relative age + start → end (duration) for the header's second row — the
  // row that names the action this timing belongs to — followed by the
  // owned cost (request card total or task total) and gray at the row's end
  // ("" when the item carries no time and no cost).
  const timingCell = () => {
    const parts = [
      item().time ? `${relativeTime(item().time)} ago` : "",
      timingText(item()),
      itemCostText(item()),
      taskCostCell(),
    ].filter(Boolean)
    return parts.length > 0 ? ` ${parts.join(" ")}` : ""
  }
  // The identity row's leading glyph wears the same paint as the glyph
  // column (configured foreground in every mode, status row first with the
  // base action as fallback); only the glyph is coloured, the summary text
  // stays the theme's base color.
  const headerGlyph = () => remapGlyph(glyphChar(item().icon), effectiveGlyphs(props.display))
  const headerPaint = () => {
    const tone = toneColor(colors, glyphTone(item(), props.display))
    const actionKey = glyphActionKey(item().icon, props.display)
    const statusKey = glyphStatusKey(item().icon, props.display)
    return glyphPaint(props.display, statusKey || actionKey, tone, actionKey)
  }
  // OpenCode's own diff viewer (the `opencode.diffs` plugin behind /diff):
  // session scope with its branch/committed/working/turn picker — the host
  // viewer has no deep link to a single tool call.
  //
  // The hand-off RELEASES this panel first and dispatches a tick later.
  // Dispatching `diff.open` while this full-screen panel is mounted stacks
  // the host viewer's mount burst (tree rows + `<diff>` buffers) on top of
  // this viewer's row buffers, and a 2026-10-20 incident showed exactly
  // that hand-off wedging the TUI: 34 uncaught "Failed to create
  // TextBuffer" (opentui's native buffer constructor returned null) inside
  // 7ms at 18:39:49Z, after which every frame died — the screen stayed
  // empty except a half-painted toast box top-right and only a process
  // kill brought the UI back (opencode.log, run 4a9cc8e2).  Closing first
  // frees this viewer's row buffers before the host viewer allocates
  // theirs, and the deferred dispatch lets the keymap stack unwind before
  // the route navigates.  Breadcrumbs land in activity-box.log either way
  // (the old handler swallowed everything silently).
  let hostDiffPending = false
  // One external-editor session at a time: an impatient second click while the
  // first editor owns the terminal must not spawn another one.
  let editorRunning = false
  const openHostDiff = () => {
    if (hostDiffPending) return
    hostDiffPending = true
    dbg("host-diff", { item: item().id, widget: widget() })
    try {
      props.panel.close()
    } catch (error) {
      dbg("host-diff-close", { error: String(error?.message ?? error) })
    }
    setTimeout(() => {
      try {
        context.keymap.dispatch("diff.open")
        dbg("host-diff-dispatched", {})
      } catch (error) {
        dbg("host-diff-error", { error: String(error?.message ?? error) })
        context.ui.toast.show({
          message: `Activity: cannot open the diff viewer: ${error?.message ?? error}`,
          variant: "error",
        })
      } finally {
        hostDiffPending = false
      }
    }, 0)
  }
  // Shared external-editor session (host pK() flow): suspend the renderer, run
  // the editor on `file` with inherited stdio, then resume + request a render.
  // The suspend/resume handshake lives in editor.mjs (and touches no render
  // buffers: clearing one outside an active frame throws, which is what used
  // to wedge the terminal). Throws when the editor fails.
  const runEditor = async (parts, file) => {
    if (editorRunning) {
      dbg("editor-busy", { file })
      return
    }
    editorRunning = true
    try {
      await withSuspendedRenderer(
        context.renderer,
        () =>
          new Promise((resolve, reject) => {
            const child = spawn(parts[0], [...parts.slice(1), file], { stdio: "inherit", shell: false })
            child.on("error", reject)
            child.on("exit", (code, signal) =>
              code === 0
                ? resolve()
                : reject(new Error(`editor exited with ${signal ? `signal ${signal}` : `code ${code}`}`)),
            )
          }),
        (stage, error) => dbg(stage, { message: String(error?.message ?? error) }),
      )
    } finally {
      editorRunning = false
    }
  }
  // Open this view in $VISUAL/$EDITOR: temp file (removed afterwards), then
  // the shared editor session.
  const openInEditor = async () => {
    const parts = splitCommand(editorCommand(process.env))
    if (parts.length === 0) {
      context.ui.toast.show({ message: "Activity: set $VISUAL or $EDITOR first", variant: "error" })
      return
    }
    const file = join(tmpdir(), "opencode", `${Date.now()}-activity-view.md`)
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, viewText(item()))
    } catch (error) {
      context.ui.toast.show({ message: `Activity: cannot write ${file}: ${error?.message ?? error}`, variant: "error" })
      return
    }
    dbg("editor-open", { command: parts[0], file })
    try {
      await runEditor(parts, file)
    } catch (error) {
      dbg("editor-error", { message: String(error?.message ?? error) })
      context.ui.toast.show({ message: `Activity: ${error?.message ?? error}`, variant: "error" })
    } finally {
      try {
        unlinkSync(file)
      } catch {}
    }
  }
  // Open a file path referenced in the view (clickable paths) in $EDITOR.
  const openFileInEditor = async (path) => {
    const parts = splitCommand(editorCommand(process.env))
    if (parts.length === 0) {
      context.ui.toast.show({ message: "Activity: set $VISUAL or $EDITOR first", variant: "error" })
      return
    }
    // Relative paths resolve against the session's directory (the tool
    // output shows cwd-relative names like `agent/x/y.test.mjs`).
    const file = path.startsWith("~/")
      ? join(homedir(), path.slice(2))
      : resolve(context.location?.directory || process.cwd(), path)
    if (!existsSync(file)) {
      context.ui.toast.show({ message: `Activity: no such file: ${path}`, variant: "error" })
      return
    }
    dbg("editor-open", { command: parts[0], file })
    try {
      await runEditor(parts, file)
    } catch (error) {
      dbg("editor-error", { message: String(error?.message ?? error) })
      context.ui.toast.show({ message: `Activity: ${error?.message ?? error}`, variant: "error" })
    }
  }

  // The complete run remains row-aligned in a virtualized right-side panel.
  // The yellow deferred keyboard mark is revealed on navigation or resize;
  // manual wheel/bar scrolling does not change the selected action.
  const glyphRun = createMemo(() => {
    const glyphMap = effectiveGlyphs(props.display)
    return stripRun(props.items(), mark().id, props.display).map((cell) =>
      cell.sep ? cell : { ...cell, glyph: remapGlyph(cell.glyph, glyphMap) },
    )
  })
  const glyphView = createMemo(() => glyphPanelWindow(glyphRun(), glyphWidth(), glyphHeight(), glyphTop()))
  createEffect(on(() => [mark().id, glyphWidth(), glyphHeight()], () => {
    setGlyphTop((top) => glyphPanelReveal(glyphRun(), glyphWidth(), glyphHeight(), top))
  }))
  const scrollGlyphs = (delta) => setGlyphTop((top) => glyphPanelWindow(glyphRun(), glyphWidth(), glyphHeight(), top + delta).start)
  const glyphBar = () => stripScrollbar(glyphView().start, glyphHeight(), glyphView().total, glyphHeight())
  const dragGlyphBar = (e) => {
    const origin = e?.currentTarget?.y
    if (typeof e?.y !== "number" || typeof origin !== "number") return
    const height = glyphHeight()
    const max = Math.max(0, glyphView().total - height)
    const at = Math.max(0, Math.min(height - 1, e.y - origin))
    setGlyphTop(height <= 1 ? 0 : Math.round(at * max / (height - 1)))
  }
  // Strip click: jump the full-screen viewer to that action. The parent's
  // keyed <Show> rebuilds this component on the selection change (like
  // onNav), so the scroll position resets per item.
  const pickCell = (id, via = "cell", req = null) => {
    dbg("strip-pick", { via, id: id ?? null, req: req ?? null })
    if (stripPress) stripPress.picked = true
    props.panel.focus()
    // A `:` request marker (the only cells carrying `req`) opens its request
    // card; every other cell opens its action.
    const target =
      req != null ? requestItem(props.items(), req) : itemById(props.items(), id)
    // A click shows its stop at once — no deferred mark (re-picking the
    // shown stop is harmless: same selection, no rebuild).
    if (target) props.onSelect(target)
  }
  // Ctrl+←/→ and Ctrl+↑/↓: hop one panel row — exactly glyphWidth() cells
  // of the packed strip, so the mark keeps its column and lands in the row
  // above (older) or below (newer) the one it sits in. A `:` request marker
  // is a cell like any other, so a hop that lands on one lands on its
  // request card; separator cells snap forward/back to the nearest action
  // and a hop past either end clamps to the strip's first/last action
  // (stripRowJump). Deferred like ←/→: the hop moves the mark (onMark =
  // setup's walkMark) and the screen settles once the hopping stops.
  const jumpRow = (dir) => {
    dbg("strip-jump", { dir, width: glyphWidth() })
    const target = stripRowJump(props.items(), mark().id, glyphWidth(), dir)
    const item =
      target?.req != null ? requestItem(props.items(), target.req) : itemById(props.items(), target?.id)
    if (item && item.id !== mark().id) props.onMark(item)
  }
  // Row-level pick (the reliable path): the host's dispatch bubbles every
  // mouse event up through the ancestors (opentui Renderable.processMouseEvent)
  // and the event carries absolute screen columns while `currentTarget.x`
  // is the row's screenX — so the clicked column maps straight onto the
  // cell index. A cell whose own hit region misses still lands on its
  // action this way. The press is authoritative (it picks at once — a
  // press+release pair can drop an edge-cell click when the release lands
  // one cell off); the release only completes a pick the press missed (a
  // bare press is not enough on every build), and never one of its own
  // after a press already picked — see stripPress above.
  const pickAt = (e, line) => {
    const row = e?.currentTarget
    const x = typeof e?.x === "number" ? e.x : null
    const origin = row && typeof row.x === "number" ? row.x : null
    if (x == null || origin == null) return
    const at = x - origin
    const cell = line[at]
    if (!cell) return
    pickCell(cell.id ?? cell.jump, `row:${at}`, cell.req)
  }
  // One clickable panel glyph: a strict 1-cell tile (width 1, no wrap, no
  // flex shrink — the sidebar Glyph's idiom, so every cell including the
  // first column has a real hit box). Its background carries the display
  // menu's selected ramp tile for the item's duration/cost heat, capped to
  // the glyph's ink exactly like the sidebar glyph; the ink is the action's
  // configured foreground in every mode (or its plain semantic hue when
  // unset) and the tile yields to it. With the background off, the action's
  // configured bg applies instead. The currently viewed action is
  // unmistakable — bright yellow tile, black ink — outranking every other
  // paint. A hover washes any other cell in the plugin's selection gray,
  // knocking its tile out like the sidebar's hover does. The press alone
  // activates (a press+release pair can drop an edge-cell click when the
  // release lands one cell off) — and the row behind it re-derives the pick
  // from the click's column, so a cell whose own hit region misses still
  // lands on its action.
  const GlyphCell = (p) => {
    const [hover, setHover] = createSignal(false)
    let hoverNotice = ""
    return (
      // The host's mouse text selection only walks selectable renderables, so
      // the glyph column (this cell, the ` | ` separator cells below, the `│`
      // body separator and the scrollbar) is marked non-selectable: dragging
      // across the body never copies glyphs or panel chrome.
      <text
        width={1}
        wrapMode="none"
        flexShrink={0}
        selectable={false}
        fg={p.current ? "#000000" : p.fg}
        bg={p.current ? "#ffff00" : hover() ? "#5a5a5a" : (p.bg ?? p.tile)}
        onMouseOver={() => {
          setHover(true)
          // A request marker reports "req N" in the status row's notice.
          if (p.req != null) {
            hoverNotice = requestHoverText(props.items(), p.req)
            setNotice(hoverNotice)
          }
        }}
        onMouseOut={() => {
          setHover(false)
          if (p.req != null) setNotice((s) => (s === hoverNotice ? "" : s))
        }}
        onMouseDown={() => pickCell(p.id, "cell", p.req)}
      >
        {p.glyph}
      </text>
    )
  }
  // The display menu replaces the body while the glyph column stays visible
  // beside it, so every change previews live. Header rows and the ramp row
  // while shading is off are muted; the cursor row is accent-colored; the
  // note explains the selected background ramp or the active per-action
  // colors. All rows clip to the body width (never wrap). Colour rows carry a
  // swatch strip laid out by display-menu.mjs: each `■` is painted with the
  // colour it stands for, the highlighted one is bracketed and washed in the
  // selection gray, and a click applies that colour (a `‹`/`›` marks a side
  // where the strip continues). The frame is an accessor, not a captured
  // object: MenuBox is built once when the menu opens, so reading menuView()
  // into a local const would freeze the first cursor row and values
  // (Down/Right would not redraw).
  const menuLineFg = (line) =>
    line.selected ? colors.accent : line.disabled || line.kind === "header" ? colors.muted : colors.base
  // One composed menu line, clipped to the body width. Plain rows are one
  // string; a colour row is split at the layout's spans so each swatch block
  // carries its own paint and hit box. A block cut by the right edge is
  // painted but stays inert (its `part` is dropped), so a click can only land
  // on a whole swatch.
  const menuRowParts = (line) => {
    const text = truncateCells(line.text, cols())
    const fg = menuLineFg(line)
    const swatch = line.swatch
    if (!swatch) return [{ text, fg }]
    const out = []
    let col = 0
    const push = (from, to, partFg, part) => {
      if (to <= from) return
      out.push({ text: text.slice(from, to), fg: partFg, part })
      col = to
    }
    push(0, Math.min(swatch.start, text.length), fg)
    for (const part of swatch.parts) {
      if (part.start >= text.length) break
      if (part.start < col) continue
      push(col, part.start, fg)
      const whole = part.start + part.text.length <= text.length
      push(
        part.start,
        whole ? part.start + part.text.length : text.length,
        line.disabled ? colors.muted : part.hex || fg,
        whole ? part : undefined,
      )
    }
    push(col, text.length, fg)
    return out
  }
  // PathLink's press/release idiom per swatch: a press that leaves the block
  // (or drags more than two columns) is not a pick, so a stray drag across
  // the menu never applies a colour. The block keeps its own colour; the
  // highlighted one gets the plugin's selection gray behind it.
  const SwatchCell = (p) => {
    const [hover, setHover] = createSignal(false)
    let downX = null
    let downY = null
    return (
      <text
        fg={p.line.disabled ? colors.muted : p.part.hex || menuLineFg(p.line)}
        bg={!p.line.disabled && (p.part.selected || hover()) ? "#5a5a5a" : undefined}
        onMouseOver={() => setHover(true)}
        onMouseOut={() => setHover(false)}
        onMouseDown={(e) => {
          downX = e?.x
          downY = e?.y
        }}
        onMouseUp={(e) => {
          const click = downY === e?.y && downX !== null && Math.abs(e.x - downX) <= 2
          downX = null
          downY = null
          if (click) swatchClick(p.line, p.part.index)
        }}
      >
        {p.text}
      </text>
    )
  }
  const MenuRow = (p) => (
    <box flexDirection="row" height={1} flexShrink={0}>
      {menuRowParts(p.line).map((part) =>
        part.part && Number.isInteger(part.part.index) ? (
          <SwatchCell line={p.line} part={part.part} text={part.text} />
        ) : (
          <text fg={part.part?.clip ? colors.muted : part.fg}>{part.text}</text>
        ),
      )}
    </box>
  )
  const MenuBox = () => {
    const frame = () => menuFrame()
    return (
      <box flexDirection="column" flexGrow={1}>
        <text height={1} fg={colors.accent}>{truncateCells(` ${frame().title}`, cols())}</text>
        <text height={1} fg={colors.muted}>{truncateCells(` ${frame().note}`, cols())}</text>
        {frame().lines.map((line) => <MenuRow line={line} />)}
      </box>
    )
  }
  return (
    <box flexDirection="row" flexGrow={1} onSizeChange={function () {
      if (typeof this?.width === "number" && this.width > 0) setPanelWidth(Math.floor(this.width))
    }}>
      <box flexDirection="column" width={Math.max(1, panelWidth() - glyphWidth() - 2)} flexShrink={0}>
      <box flexDirection="row" height={1} flexShrink={0}>
        <text fg={colors.accent}>
          {truncateCells(`#${item().turn} \u00b7 ${item().prompt}`, cols())}
        </text>
      </box>
      <box flexDirection="row" height={1} flexShrink={0}>
        <text width={1} wrapMode="none" fg={headerPaint().fg}>{headerGlyph()}</text>
        <text fg={colors.base}>
          {truncateCells(
            ` ${itemSummary(item())}`,
            Math.max(2, cols() - 1 - cellWidth(status()) - cellWidth(timingCell())),
          )}
        </text>
        <text fg={statusColor(colors, item().status)}>{status()}</text>
        <text fg={colors.muted}>{timingCell()}</text>
      </box>
      {/* Fixed separator between the header and the content. */}
      <text height={1} flexShrink={0} fg={colors.muted}>
        {"\u2500".repeat(cols())}
      </text>
      <box
        flexDirection="column"
        flexGrow={1}
        onSizeChange={function () {
          // Fired as a renderable method: `this` is the body box renderable.
          const height = typeof this?.height === "number" ? this.height : 0
          if (height > 0) setRows(Math.floor(height))
          const width = typeof this?.width === "number" ? this.width : 0
          if (width > 2) setCols(Math.floor(width))
        }}
        onMouseDown={() => props.panel.focus()}
        onMouseScroll={(e) => {
          if (summaryOpen()) {
            if (e?.scroll?.direction === "up") summaryBy(-3)
            else if (e?.scroll?.direction === "down") summaryBy(3)
            return
          }
          if (widget()) return // the scrollbox scrolls natively
          const direction = e?.scroll?.direction
          if (direction === "up") by(-3)
          else if (direction === "down") by(3)
        }}
      >
        {summaryOpen() ? (
          <box flexDirection="column">
            <box flexDirection="row" height={1} flexShrink={0}>
              <text fg={colors.accent}>
                {truncateCells(
                  ` activity summary \u00b7 ${summaryInfo().title} \u00b7 ${itemSummary(item())}`,
                  cols(),
                )}
              </text>
            </box>
            <Show when={summaryStatus()}>
              <text height={1} flexShrink={0} fg={colors.muted}>
                {truncateCells(` ${summaryStatus()}`, cols())}
              </text>
            </Show>
            {summaryLines()
              .slice(summaryTop(), summaryTop() + summaryViewport())
              .map((line) => renderRow({ text: line, role: "body" }))}
          </box>
        ) : menu() ? (
          <MenuBox />
        ) : widget() ? (
          <ErrorBoundary
            fallback={() => (
              <box flexDirection="column">
                {editRows(item().diff, cols()).map((line) => renderRow(line))}
              </box>
            )}
          >
            <scrollbox
              flexGrow={1}
              onSizeChange={function () {
                // Fired as a renderable method: `this` is the scrollbox.
                scroller = this
              }}
            >
              <box flexDirection="column">
                {item().diff?.note && (
                  <text height={1} fg={colors.yellow}>
                    {truncateCells(`note: ${item().diff.note}`, cols())}
                  </text>
                )}
                <diff {...diffWidgetProps()} />
                {contentRows().map((line) => renderRow(line))}
              </box>
            </scrollbox>
          </ErrorBoundary>
        ) : (
          doc()
            .slice(top(), top() + rows())
            .map((line) => renderRow(line))
        )}
      </box>
      {/* Keyboard-only status row (no clickable buttons): counters + key hints. */}
      <text height={1} flexShrink={0} fg={colors.muted}>
        {truncateCells(
          summaryOpen()
            ? `  ${SUMMARY_LEVELS.map((level) => `${level.key} ${level.title}`).join(" \u00b7 ")} \u00b7 r re-run \u00b7 Esc closes \u00b7 \u2191\u2193 PgUp PgDn Home End scroll`
            : menu()
              ? `  ${menuFrame().footer}${menuNote() ? ` \u00b7 ${menuNote()}` : ""}`
              : (notice() ? `  ${notice()} \u00b7` : "") +
                (widget()
                  ? `  ${index() + 1}/${props.items().length} \u00b7 native diff view   Esc closes \u00b7 o options \u00b7 wheel/keys scroll \u00b7 \u2190/\u2192 prev/next \u00b7 ctrl+\u2190/\u2192 row \u00b7 d /diff \u00b7 e editor · m model · s summary`
                  : `  ${index() + 1}/${props.items().length} \u00b7 ${top() + 1}-${last()}/${doc().length} lines   Esc closes \u00b7 o options \u00b7 wheel/\u2191\u2193 PgUp/PgDn Home/End scroll \u00b7 \u2190/\u2192 prev/next \u00b7 ctrl+\u2190/\u2192 row${item().diff ? " \u00b7 d /diff" : ""}${wanted() ? " \u00b7 b raw/pretty" : ""}${copyReachable() ? " \u00b7 Tab/Enter copy" : ""} \u00b7 e editor · m model · s summary`),
          Math.max(4, cols()),
        )}
      </text>
      </box>
      {/* Non-selectable chrome, like the glyph column: see GlyphCell. */}
      <text width={1} flexShrink={0} selectable={false} fg={colors.muted}>{"│"}</text>
      <box flexDirection="row" width={glyphWidth() + 1} flexShrink={0}
        onSizeChange={function () {
          if (typeof this?.height === "number" && this.height > 0) setGlyphHeight(Math.floor(this.height))
        }}
        onMouseScroll={(e) => {
          if (e?.scroll?.direction === "up") scrollGlyphs(-3)
          else if (e?.scroll?.direction === "down") scrollGlyphs(3)
          e?.stopPropagation?.()
        }}
      >
        <box flexDirection="column" width={glyphWidth()} flexShrink={0}>
          {glyphView().rows.map((line) => (
            <box flexDirection="row" height={1} flexShrink={0}
              onMouseDown={(e) => {
                stripPress = { x: e.x, y: e.y, at: Date.now(), picked: false }
                pickAt(e, line)
              }}
              onMouseUp={(e) => {
                const press = stripPress
                stripPress = null
                const pair = press != null && e.y === press.y && Math.abs(e.x - press.x) <= 2 && Date.now() - press.at <= 400
                if (pair && press.picked) return
                if (!press || pair) pickAt(e, line)
              }}
            >
              {line.map((cell) => {
                const tone = cell.tone === "muted" ? colors.muted : toneColor(colors, cell.tone)
                const actionKey = glyphActionKey(cell.icon, props.display)
                const statusKey = glyphStatusKey(cell.icon, props.display)
                const paint = glyphPaint(
                  props.display,
                  cell.req != null ? "request" : statusKey || actionKey,
                  tone,
                  actionKey,
                )
                const tile =
                  cell.heat == null ? undefined : rampTile(paint.fg, cell.ramp ?? effectiveRamp(props.display), cell.heat)
                return cell.sep ? (
                  // Panel chrome stays out of mouse text selections.
                  <text width={1} wrapMode="none" flexShrink={0} selectable={false} fg={colors.muted}>{cell.glyph}</text>
                ) : (
                  <GlyphCell id={cell.id} glyph={cell.glyph} fg={paint.fg} bg={paint.bg} tile={tile} current={cell.current} req={cell.req} />
                )
              })}
            </box>
          ))}
        </box>
        <box flexDirection="column" width={1} flexShrink={0}
          onMouseDown={(e) => { barDrag = Date.now(); dragGlyphBar(e) }}
          onMouseMove={(e) => {
            if (!barDrag) return
            if (Date.now() - barDrag > 3000) { barDrag = null; return }
            dragGlyphBar(e)
          }}
          onMouseUp={() => { barDrag = null }}
        >
          {glyphView().total > glyphHeight() && [...glyphBar()].map((ch) => (
            <text width={1} height={1} flexShrink={0} selectable={false} fg={ch === STRIP_BAR_THUMB ? colors.accent : colors.muted}>{ch}</text>
          ))}
        </box>
      </box>
    </box>
  )
}

export default Plugin.define({
  id: "activity-box",
  setup(context) {
    dbg("setup")
    // Shared activity items (chronological, oldest first) and viewer
    // selection; the keyed <Show> below rebuilds the viewer (resetting
    // scroll) whenever a different item is opened.
    const [items, setItems] = createSignal([])
    // Display options (glyph background mode + action glyph remaps): loaded
    // once at setup with the plugin's usual precedence (registration options
    // first, then the user options file chain, then the adjacent options.json
    // and defaults). The display menu writes through applyDisplay, which
    // updates this signal — the sidebar and the viewer both read it — and
    // atomically persists the user file. A failed write keeps the change in
    // memory for the run and reports back to the menu.
    const [display, setDisplay] = createSignal(readDisplayOptions(context.options))
    const applyDisplay = (next) => {
      const clean = resolveDisplayOptions({}, next)
      setDisplay(clean)
      const ok = saveDisplayOptions(clean)
      dbg("display-options", {
        ok,
        background: clean.glyphBackground,
        ramp: clean.glyphRamp,
        glyphs: Object.keys(clean.glyphs).length,
        colors: Object.keys(clean.glyphColors).length,
      })
      return ok
    }
    // The sidebar field's measured row width (cells): the full-screen
    // viewer's glyph panel packs exactly this many glyphs per row, so a
    // panel row matches a sidebar field row column for column. Kept in
    // setup (not the sidebar widget) because the host unmounts the slot
    // content while the full-screen panel owns the screen.
    const [sidebarWidth, setSidebarWidth] = createSignal(0)
    // Task turns (one per user message) for sidebar task paging.
    const [turns, setTurns] = createSignal([])
    const [summaries, setSummaries] = createSignal([])
    const [selected, setSelected] = createSignal(null)
    // The strip walk's deferred yellow mark (full-screen viewer): the stop
    // the arrows are heading to, shown NAV_DEBOUNCE_MS after the last step
    // so a held key skips several glyphs without the screen flickering
    // through every stop on the way. Null while no walk is pending.
    const [cursor, setCursor] = createSignal(null)
    let cursorTimer = null
    // Show a stop at once, dropping any pending walk (clicks, p/n, opens).
    const selectItem = (item) => {
      if (cursorTimer !== null) {
        clearTimeout(cursorTimer)
        cursorTimer = null
      }
      setCursor(null)
      if (item) setSelected(item)
    }
    // Move the mark to `target` and put the screen on it once the walk
    // pauses for NAV_DEBOUNCE_MS.
    const walkMark = (target) => {
      if (!target) return
      setCursor(target)
      if (cursorTimer !== null) clearTimeout(cursorTimer)
      cursorTimer = setTimeout(() => {
        cursorTimer = null
        const pending = cursor()
        setCursor(null)
        if (pending) setSelected(pending)
      }, NAV_DEBOUNCE_MS)
    }

    // LLM command beautifier state: itemID -> { attempted, pending, text,
    // error }. Hoisted here so it survives the viewer's per-item rebuilds.
    const [beautify, setBeautify] = createSignal({})

    // Full-screen viewer summary state: `<itemID>:<level>` ->
    // { attempted, pending, text, error }. Hoisted beside the beautify store
    // for the same reason: switching levels or letting the keyed viewer
    // rebuild must find the finished reply, not restart the job. The level is
    // part of the key because each length is a separate model request.
    const [viewSummary, setViewSummary] = createSignal({})
    // Per-key generation token: a force re-run (`r`) or a reply landing after
    // a newer request must not overwrite that newer request's state.
    const summaryRuns = new Map()

    // Provider catalogs for one direct (non-server) completion, built
    // through the plugin's own direct-model client (src/llm.mjs — a
    // self-contained port of the companion TUI's direct stack; house rule: no
    // cross-plugin imports). Cached per TUI run; provider settings (incl.
    // credentials) come from the server and are never logged.
    let pcCache = null
    const providerConfig = async () => {
      if (pcCache) return pcCache
      const location = context.location ?? context.data?.location?.default?.()
      const unwrap = (r) => (r && typeof r === "object" && "data" in r ? r.data : r)
      const asArray = (x) => (Array.isArray(x) ? x : Array.isArray(x?.data) ? x.data : x ? [x] : [])
      const withTimeout = (promise, ms, label) => {
        let timer
        return Promise.race([
          Promise.resolve(promise),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms) }),
        ]).finally(() => clearTimeout(timer))
      }
      const attempt = async (paths) => {
        for (const path of paths) {
          try {
            let fn = context.client
            for (const key of path) fn = fn?.[key]
            if (typeof fn !== "function") continue
            return unwrap(await withTimeout(fn.call(context.client, { location }), 5000, path.join(".")))
          } catch (error) {
            dbg("catalog-call", {
              path: path.join("."),
              error: String(error?.message ?? error).slice(0, 160),
            })
          }
        }
        return null
      }
      const configDocuments = asArray(await attempt([["config", "get"]]))
      const providers = asArray(await attempt([["provider", "list"], ["providers"]]))
      const models = asArray(await attempt([["model", "list"], ["models"]]))
      const defaultModel = await attempt([["model", "default"], ["defaultModel"]])
      dbg("catalogs", {
        configDocuments: configDocuments.length,
        providers: providers.length,
        models: models.length,
        defaultModel: Boolean(defaultModel),
        client: Object.keys(context.client ?? {}).slice(0, 40).join(","),
      })
      pcCache = buildProviderConfig({ configDocuments, providers, models, defaultModel })
      return pcCache
    }

    // Resolve model jobs through the plugin's own direct client first.
    // Pull the assistant text out of any documented generation envelope.
    const readJobText = (value) => {
      if (typeof value === "string") return value
      const data = value?.data ?? value
      if (typeof data === "string") return data
      if (typeof data?.text === "string") return data.text
      if (data && typeof data.data?.text === "string") return data.data.text
      const parts = Array.isArray(data?.parts) ? data.parts : Array.isArray(data?.data?.parts) ? data.data.parts : null
      if (parts) {
        const text = parts
          .filter((p) => p && (p.type === "text" || typeof p.text === "string"))
          .map((p) => (typeof p.text === "string" ? p.text : ""))
          .join("")
        if (text) return text
      }
      return ""
    }
    const hostGenerateText = () => {
      const experimental = context.client?.experimental?.generate?.text
      if (typeof experimental === "function") return experimental.bind(context.client.experimental.generate)
      const direct = context.client?.generate?.text
      if (typeof direct === "function") return direct.bind(context.client.generate)
      return null
    }
    // Route through the host's stateless generation gateway. This is the same
    // path the TUI's own "generate text" uses, so it honours OpenCode's
    // provider auth AND free-model entitlement (a direct provider call 429s
    // with FreeUsageLimitError). With no pin the gateway uses the server's
    // default model; with a pin it uses that model ref.
    const textJob = async (pin, messages) => {
      const prompt = messages.map((message) => message.content).join("\n\n")
      const ref = pin ? parseModelReference(pin) : null
      const model = ref
        ? { providerID: ref.providerID, id: ref.modelID, ...(ref.effort ? { variant: ref.effort } : {}) }
        : undefined
      const generate = hostGenerateText()
      if (generate) {
        const controller = new AbortController()
        let timer
        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => {
            try { controller.abort() } catch {}
            reject(new Error("Model request timed out"))
          }, 60000)
        })
        try {
          const result = await Promise.race([
            generate({ prompt, model }, { signal: controller.signal }),
            deadline,
          ])
          return { text: readJobText(result), source: "gateway" }
        } finally {
          clearTimeout(timer)
        }
      }
      // Older hosts without the gateway: fall back to the plugin's own direct
      // provider client. Free models will 429 here, but paid providers work.
      const pc = await providerConfig()
      return runTextJob({ pc, ref: pin || "", messages, maxTokens: undefined, timeoutMs: 60000 })
    }

    // Beautify one shell command through the aux small model (at most once
    // per item). Failures degrade to the raw view with a yellow note row.
    const requestBeautify = async (item) => {
      const id = item?.id
      const raw = commandText(item)
      if (!id || !beautifyWanted(raw)) return
      const prior = beautify()[id]
      if (prior?.attempted || prior?.pending) return
      setBeautify((m) => ({ ...m, [id]: { ...m[id], attempted: true, pending: true } }))
      // Model pin: explicit registration options win, then the user config
      // (or an adjacent options.json fallback), then the
      // ACTIVITY_BEAUTIFY_MODEL debug fallback. Unpinned: the server default
      // model (opencode.json root `model`).
      const pin = beautifyModelPin({
        registered: context.options?.model,
        file: readOptionsModel(),
        env: process.env.ACTIVITY_BEAUTIFY_MODEL,
      })
      dbg("beautify-start", { id, chars: raw.length, pin: pin || null })
      try {
        const job = await textJob(pin, beautifyRequest(raw))
        const text = stripCodeFences(job?.text ?? "")
        // A prose reply (a clarifying question) is a failed beautify: it must
        // degrade to the raw view, never be shown as a "command".
        if (text && looksLikeCode(text)) {
          setBeautify((m) => ({ ...m, [id]: { attempted: true, pending: false, text } }))
          dbg("beautify-ok", { id, chars: text.length, model: job?.model ?? null, source: job?.source ?? null })
        } else {
          const reason = job?.disabled
            ? "no aux model resolved"
            : job?.truncated
              ? "model output truncated to nothing"
              : text
                ? "model replied with prose, not code"
                : "model returned empty text"
          setBeautify((m) => ({
            ...m,
            [id]: { attempted: true, pending: false, error: reason },
          }))
          dbg("beautify-empty", {
            id,
            disabled: Boolean(job?.disabled),
            truncated: Boolean(job?.truncated),
            prose: Boolean(text),
            source: job?.source ?? null,
          })
        }
      } catch (error) {
        setBeautify((m) => ({
          ...m,
          [id]: { attempted: true, pending: false, error: String(error?.message ?? error).slice(0, 120) },
        }))
        dbg("beautify-error", { id, error: String(error?.message ?? error).slice(0, 200) })
      }
    }

    // Distill a request card's gist — what was asked, what this request did,
    // and what came out of its actions — through the same aux model (at most
    // once per REQUEST BATCH): the request view's "gist" section. State lives
    // under the card's requestStateKey (req:N) — the exact key the viewer's
    // beautified() reads back (mismatch = the gist silently never shows) —
    // while the distill itself is content-keyed by gistKey(gistBody(prompt,
    // batch digest)): one distill per (prompt, batch), cached on disk across
    // TUI reloads. A card opened mid-run gists what happened so far and
    // re-distills once when its batch completes (the status flip re-fires);
    // failures degrade to a yellow note row, never block the request card.
    const requestGist = async (item) => {
      const stateKey = requestStateKey(item?.req)
      const raw = gistBody(item?.promptText ?? item?.prompt ?? "", requestDigest(items().filter((it) => it && it.req === item?.req)))
      const id = raw ? gistKey(raw) : null
      if (!id) return
      const prior = beautify()[stateKey]
      if (prior?.pending) return
      if (prior?.attempted && prior?.key === id) return
      const cached = gistCache[id]
      if (typeof cached === "string" && cached) {
        setBeautify((m) => ({ ...m, [stateKey]: { attempted: true, pending: false, key: id, text: cached } }))
        dbg("gist-cache", { id, chars: cached.length })
        return
      }
      if (prior?.attempted && item?.status === "running") return
      setBeautify((m) => ({ ...m, [stateKey]: { ...m[stateKey], attempted: true, pending: true, key: id } }))
      const pin = beautifyModelPin({
        registered: context.options?.model,
        file: readOptionsModel(),
        env: process.env.ACTIVITY_BEAUTIFY_MODEL,
      })
      dbg("gist-start", { id, stateKey, chars: raw.length, pin: pin || null })
      try {
        const job = await textJob(pin, gistRequest(raw))
        const text = String(job?.text ?? "").trim()
        if (text) {
          setBeautify((m) => ({ ...m, [stateKey]: { attempted: true, pending: false, key: id, text } }))
          gistCachePut(id, text)
          dbg("gist-ok", { id, chars: text.length, model: job?.model ?? null, source: job?.source ?? null })
        } else {
          const reason = job?.disabled
            ? "no aux model resolved"
            : job?.truncated
              ? "model output truncated to nothing"
              : "model returned empty text"
          setBeautify((m) => ({ ...m, [stateKey]: { attempted: true, pending: false, key: id, error: reason } }))
          dbg("gist-empty", {
            id,
            disabled: Boolean(job?.disabled),
            truncated: Boolean(job?.truncated),
            source: job?.source ?? null,
          })
        }
      } catch (error) {
        setBeautify((m) => ({
          ...m,
          [stateKey]: { attempted: true, pending: false, key: id, error: String(error?.message ?? error).slice(0, 120) },
        }))
        dbg("gist-error", { id, error: String(error?.message ?? error).slice(0, 200) })
      }
    }

    // Summarize one viewer item at one level through the SAME aux model as
    // beautify/gist (the `m` picker's pin), cached per `<itemID>:<level>` for
    // the TUI run. The input is viewerSummaryText (src/summary.mjs) — the
    // item's prompt/sections/diff only, never the viewer's glyph column,
    // header, footer or status chrome. Failures store a short reason for the
    // card's status row; they never block the viewer.
    const requestSummary = async (item, level, force = false) => {
      const id = item?.id
      const keyLevel = normalizeSummaryLevel(level)
      if (!id) return
      const key = `${id}:${keyLevel}`
      const prior = viewSummary()[key]
      if (prior?.pending) return
      if (prior?.attempted && !force) return
      const text = viewerSummaryText(item)
      if (text.trim() === "") {
        setViewSummary((m) => ({
          ...m,
          [key]: { attempted: true, pending: false, error: "no content to summarize" },
        }))
        dbg("summary-empty-item", { id, key, level: keyLevel })
        return
      }
      const run = (summaryRuns.get(key) ?? 0) + 1
      summaryRuns.set(key, run)
      // Keep any earlier text on screen while a force re-run is in flight.
      setViewSummary((m) => ({ ...m, [key]: { ...m[key], attempted: true, pending: true } }))
      const pin = beautifyModelPin({
        registered: context.options?.model,
        file: readOptionsModel(),
        env: process.env.ACTIVITY_BEAUTIFY_MODEL,
      })
      dbg("summary-start", { id, key, level: keyLevel, chars: text.length, pin: pin || null })
      try {
        const job = await textJob(pin, [{ role: "user", content: buildSummaryPrompt({ text, level: keyLevel }) }])
        if (summaryRuns.get(key) !== run) return
        const reply = String(job?.text ?? "").trim()
        if (reply) {
          setViewSummary((m) => ({ ...m, [key]: { attempted: true, pending: false, text: reply } }))
          dbg("summary-ok", { id, key, chars: reply.length, model: job?.model ?? null, source: job?.source ?? null })
        } else {
          const reason = job?.disabled
            ? "no aux model resolved"
            : job?.truncated
              ? "model output truncated to nothing"
              : "model returned empty text"
          setViewSummary((m) => ({ ...m, [key]: { attempted: true, pending: false, error: reason } }))
          dbg("summary-empty", {
            id,
            key,
            disabled: Boolean(job?.disabled),
            truncated: Boolean(job?.truncated),
            source: job?.source ?? null,
          })
        }
      } catch (error) {
        if (summaryRuns.get(key) !== run) return
        setViewSummary((m) => ({
          ...m,
          [key]: { attempted: true, pending: false, error: String(error?.message ?? error).slice(0, 120) },
        }))
        dbg("summary-error", { id, key, error: String(error?.message ?? error).slice(0, 200) })
      }
    }

    // Sidebar task pin: { sessionID, turn }, turn 0 = follow the latest task
    // (the default). Session-scoped because turn numbers are per-session —
    // a pin left over from another session must not steer this one (it falls
    // back to follow-latest in planNav/refresh). Planning + healing live in
    // src/task-nav.mjs (pure, tested).
    const [pin, setPin] = createSignal({ sessionID: null, turn: 0 })
    const pinned = () => pin().turn

    const refresh = async (sessionID) => {
      if (!sessionID) {
        setItems([])
        setTurns([])
        setSummaries([])
        return
      }
      try {
        const messages = await listMessages(context, sessionID, historyIndex)
        // Requests before the newest window (0 when the window is the whole
        // session, or when paging failed): keeps `req N` session-relative.
        const base = requestBase(historyIndex.get(sessionID) ?? null, messages[0]?.id ?? messages[0]?.info?.id)
        const found = activityItems(messages, { reqBase: base })
        const foundTurns = taskTurns(messages)
        dbg("refresh", {
          sessionID,
          messages: messages.length,
          base,
          parts: messages.reduce((n, m) => n + messageParts(m).length, 0),
          items: found.length,
          turns: foundTurns.length,
          keys: messages[0] ? Object.keys(messages[0]).join(",") : null,
        })
        setItems(found)
        setTurns(foundTurns)
        setSummaries(taskSummaries(messages))
        // Pin healing on session change (turn numbers are per-session).
        setPin((p) => (p.sessionID === sessionID ? p : { sessionID, turn: 0 }))
      } catch (error) {
        // session gone or sync failed — keep the last snapshot
        dbg("refresh-error", { error: String(error?.message ?? error) })
      }
    }

    // Live item refresh, owned by setup — NOT the sidebar widget. The host
    // unmounts the sidebar's slot content while a full-screen panel owns the
    // screen, so a listener registered there goes silent exactly while the
    // full-screen viewer is open: new activities stopped registering, the
    // viewer footer's `N/M` counter froze, and ←/→ (neighbor) could not reach
    // the new items — they appeared only once closing the panel remounted the
    // list. This subscription lives for the whole TUI run and feeds the same
    // items/turns signals everywhere (sidebar, viewer).
    //
    // Session to refresh: the one the sidebar slot rendered (kept across the
    // widget's unmounts), else the router's current session (e.g. no sidebar
    // on a narrow terminal).
    let slotSession = null
    const activeSession = () => slotSession ?? context.ui.router.current?.()?.sessionID ?? null
    let timer = null
    const schedule = () => {
      if (timer !== null) return
      timer = setTimeout(() => {
        timer = null
        const sessionID = activeSession()
        if (sessionID) void refresh(sessionID)
      }, 250)
    }
    let stopData = null
    try {
      stopData = context.data.listen((event) => {
        if (activityEvent(event)) schedule()
      })
    } catch (error) {
      dbg("listen-error", { error: String(error?.message ?? error) })
    }

    const openItem = (item) => {
      selectItem(item)
      return context.ui.panel.open(VIEWER_NAME, { presentation: "fullscreen" })
    }

    // p/n in the viewer: switch to the previous (older) or next (newer)
    // stop at once without reopening the panel. The keyed <Show> rebuilds
    // the viewer, so scroll resets per item.
    const showNeighbor = (step) => {
      const target = cursorTarget(items(), cursor(), selected(), step)
      if (target) selectItem(target)
    }
    // The ←/→ strip walk (and Ctrl+←/→ through walkMark): the same stops
    // as p/n, but deferred — the yellow mark moves at once and the screen
    // follows once the walk pauses. cursorTarget chains each step off the
    // mark, so a held key runs ahead of the shown stop.
    const showWalk = (step) => walkMark(cursorTarget(items(), cursor(), selected(), step))

    // `<leader>v`: refresh, then open the full-screen viewer straight on
    // the most recent activity of the most recent task (latestTaskItem) —
    // the "what just happened" key.
    const openLatest = async () => {
      const route = context.ui.router.current?.() ?? null
      const sessionID = route?.sessionID
      if (!sessionID) {
        context.ui.toast.show({ message: "Activity: no active session", variant: "error" })
        return
      }
      await refresh(sessionID)
      const item = latestTaskItem(items())
      dbg("latest", { sessionID, id: item?.id ?? null, turn: item?.turn ?? null })
      if (!item) {
        context.ui.toast.show({ message: "Activity: nothing recorded yet", variant: "info" })
        return
      }
      openItem(item)
    }

    // Task navigation shared by the sidebar's `< > >>` buttons and the
    // ctrl+pageup/ctrl+pagedown keys. planNav (src/task-nav.mjs) picks the
    // task and the walk that lands the conversation on its prompt; the move
    // is ABSOLUTE — anchor the host at its last user prompt
    // (session.messages_last_user) and step back one prompt per gap — so the
    // sidebar and the conversation land on the same task by construction and
    // any earlier drift (scrolling, >>, alt+end, /timeline jumps, a native
    // keybind racing ours) snaps back on the next press instead of
    // compounding. The host defers the actual scroll but sets its anchor
    // synchronously and drops superseded scrolls, so the dispatch burst is
    // visible as exactly one jump: to the target. A press off either bound
    // resyncs onto the current task (it used to be swallowed entirely — the
    // "Ctrl+PgUp doesn't do anything" report).
    // `pinned()` 0 = follow the latest task (the default).
    // The session being moved is the router's current one — the
    // conversation the dispatches act on — and refresh() first so the turn
    // list is that session's, not a stale snapshot.
    const navSession = () => context.ui.router.current?.()?.sessionID ?? activeSession()
    const latestTurn = () => {
      const list = turns()
      if (list.length) return list[list.length - 1].turn
      const all = items()
      return all.length ? all[all.length - 1].turn : 0
    }
    const currentTurn = () => (pinned() > 0 ? pinned() : latestTurn())
    const currentTask = () => turns().find((t) => t.turn === currentTurn()) ?? null
    const dispatch = (id) => {
      try {
        context.keymap.dispatch(id)
      } catch (error) {
        dbg("nav-dispatch", { id, error: String(error?.message ?? error).slice(0, 120) })
      }
    }
    const navTask = async (step) => {
      const sessionID = navSession()
      if (sessionID) await refresh(sessionID)
      const plan = planNav(turns(), sessionID, pin(), step)
      dbg("nav-plan", {
        step,
        sessionID,
        pinned: pin().turn,
        target: plan.target?.turn ?? null,
        back: plan.back ?? null,
        resync: plan.resync ?? false,
        fallback: Boolean(plan.fallback),
      })
      if (plan.fallback) {
        // No plugin data (or not active): keep the plain native jump.
        dispatch(step < 0 ? NAV_PREVIOUS_COMMAND : NAV_NEXT_COMMAND)
        return
      }
      setPin(plan.state)
      if (plan.back == null) {
        // Degenerate session: no prompt with text the host could anchor on.
        // Best-effort relative jump (pre-2026-10-15 behavior).
        dispatch(step < 0 ? NAV_PREVIOUS_COMMAND : NAV_NEXT_COMMAND)
        return
      }
      dispatch(NAV_ANCHOR_COMMAND)
      for (let i = 0; i < plan.back; i++) dispatch(NAV_PREVIOUS_COMMAND)
    }
    const jumpLatest = () => {
      setPin({ sessionID: navSession(), turn: 0 })
      dispatch("session.last")
    }

    // Keyboard access: `<leader>v` opens the full-screen viewer, plus
    // ctrl+pageup/ctrl+pagedown hooked into the task navigation so the native
    // user-prompt jump and the sidebar's task switch move together (navTask
    // dispatches the native jump itself) and ctrl+end as the keyboard twin
    // of the sidebar's `>>` chip.
    //
    // priority: 100 — ctrl+pageup/ctrl+pagedown are ALSO bound natively
    // (cli.json: session.message.user.previous/next = ctrl+pageup/
    // ctrl+pagedown). Equal-priority layers resolve by registration order,
    // which flips on a plugin hot-reload (the session view's layers then
    // predate ours), so without an explicit priority the native jump
    // sometimes handled the key directly: the conversation moved but the
    // sidebar never learned about it. Outranking it makes our wrapper the
    // only handler, and it dispatches the native jump itself.
    context.keymap.layer(() => ({
      mode: "global",
      priority: 100,
      commands: [
        {
          // `<leader>v` (viewer): the full-screen viewer on the most recent
          // activity of the most recent task. Native `<leader>a` opens the
          // agent picker, so the activity bind uses the free `v` slot.
          id: "activity-box.latest",
          title: "Activity: latest item of the latest task",
          group: "Activity",
          palette: true,
          bind: "<leader>v",
          run: () => void openLatest(),
        },
        {
          id: "activity-box.task.previous",
          title: "Activity: previous user prompt + task",
          group: "Activity",
          bind: "ctrl+pageup,alt+pageup",
          run: () => void navTask(-1),
        },
        {
          id: "activity-box.task.next",
          title: "Activity: next user prompt + task",
          group: "Activity",
          bind: "ctrl+pagedown,alt+pagedown",
          run: () => void navTask(1),
        },
        {
          // Keyboard twin of the sidebar's `>>` chip: unpin, jump the
          // conversation to the very end, follow the latest task again.
          id: "activity-box.task.latest",
          title: "Activity: jump to latest task (follow mode)",
          group: "Activity",
          bind: "ctrl+end",
          run: () => jumpLatest(),
        },
      ],
      bindings: [
        "activity-box.latest",
        "activity-box.task.previous",
        "activity-box.task.next",
        "activity-box.task.latest",
      ],
    }))

    // Introspection crumb: what the keymap resolved our binds (and the native
    // user-prompt jump binds) to. Decides "dead bind" vs "out-prioritized".
    try {
      dbg("keymap", {
        ownPrev: context.keymap.shortcuts("activity-box.task.previous"),
        ownNext: context.keymap.shortcuts("activity-box.task.next"),
        ownLatest: context.keymap.shortcuts("activity-box.task.latest"),
        nativePrev: context.keymap.shortcuts("session.message.user.previous"),
        nativeNext: context.keymap.shortcuts("session.message.user.next"),
      })
    } catch (error) {
      dbg("keymap-error", { error: String(error?.message ?? error) })
    }

    // "after" the sidebar.content slot: the slot machinery renders each slot's
    // claims as before -> prepend -> content -> append -> after, so this lands
    // the activity list below every other sidebar plugin widget (plugin load
    // order is alphabetical, so "append" could have landed above some of them),
    // while keeping it out of sidebar.footer ("the very bottom").
    const stopList = context.ui.slot({
      after: "sidebar.content",
      // The block body remembers the sidebar's session for the setup-level
      // event feed; the slot spellings differ per build (mcp-toggle's
      // slotSessionID idiom).
      render: (slot) => {
        slotSession = slot.sessionID ?? slot.session_id ?? slot.sessionId ?? slotSession
        return (
          <ActivityList
            sessionID={slotSession}
            items={items}
            turns={turns}
            summaries={summaries}
            refresh={refresh}
            pinned={pinned}
            currentTurn={currentTurn}
            currentTask={currentTask}
            display={display()}
            onTaskNav={navTask}
            onJumpLatest={jumpLatest}
            onOpen={openItem}
            onLatest={openLatest}
            onWidth={setSidebarWidth}
          />
        )
      },
    })

    const stopPanel = context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === VIEWER_NAME ? selected() : null} keyed>
          {(item) => (
            <ActivityViewer
              panel={panel}
              item={item}
              items={items}
              summaries={summaries}
              sidebarWidth={sidebarWidth}
              display={display()}
              onDisplay={applyDisplay}
              beautify={beautify}
              onBeautify={requestBeautify}
              onGist={requestGist}
              summary={viewSummary}
              onSummary={requestSummary}
              cursor={cursor}
              onNav={showNeighbor}
              onWalk={showWalk}
              onMark={walkMark}
              onSelect={selectItem}
            />
          )}
        </Show>
      ),
    })

    // Slash/palette commands resolve the Keymap through Solid context
    // (Keymap.Provider), so registration must happen from a MOUNTED component,
    // not from setup() directly (mcp-toggle's HomeOverlay idiom). The sidebar
    // slot is unmounted while a full-screen panel owns the screen and is absent
    // on narrow terminals, so this rides the always-present "app" slot: /activity
    // works from any session without opening the viewer first. openLatest already
    // toasts on a missing session/item instead of throwing.
    function ActivityCommands() {
      context.keymap.layer(() => ({
        mode: "global",
        commands: [
          {
            id: "activity-box.activity",
            title: "Activity: open the activity viewer",
            group: "Activity",
            bind: false,
            palette: true,
            slash: { name: "activity" },
            run: () => void openLatest(),
          },
        ],
      }))
      return null
    }

    const stopCommands = context.ui.slot({
      append: "app",
      render: () => <ActivityCommands />,
    })

    return () => {
      stopCommands()
      stopList()
      stopPanel()
      if (typeof stopData === "function") stopData()
      if (timer !== null) clearTimeout(timer)
    }
  },
})
