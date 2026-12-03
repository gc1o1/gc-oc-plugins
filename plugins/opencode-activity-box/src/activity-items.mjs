// Pure helpers: flatten session messages into clickable activity items and
// build the full-screen viewer text. The only imports are the pure shell
// tokenizer (shell-color.mjs) and the pure markdown-table layout
// (md-table.mjs). Unit tested directly by
// tests/opencode-activity-box-items.test.mjs.

import { ansiSegments, shellSegments } from "./shell-color.mjs"
import { alignTable, fitTableLines, isTableSeparator, splitTableRuns, tableCopyText } from "./md-table.mjs"
import { codeBlockCopyText, splitCodeRuns } from "./md-code.mjs"

const EDIT_TOOLS = new Set([
  "edit",
  "multiedit",
  "patch",
  "write",
  "apply_patch",
  "create",
  "insert",
])

// Stock status decorations for a tool call: a failure wears `X`, an in-flight
// call `…`. They are decoration PREFIXES, not action glyphs: toolIcon puts one
// in front of the action glyph (`Xr`, `…g`) so the display still shows one
// cell while the icon keeps the base action. The display options can remap
// both (see display-options.mjs); these are the defaults and the only source
// of truth for them.
export const DEFAULT_STATUS_GLYPHS = Object.freeze({ failure: "X", running: "\u2026" })

const WIDE =
  /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/

/** First non-empty line of `text`, trimmed and capped at `max` cells.
 * Scans lazily (no full split) so MB-sized payloads cost nothing. */
export function firstLine(text, max = 60) {
  const s = String(text ?? "")
  let start = 0
  while (start < s.length) {
    let end = s.indexOf("\n", start)
    if (end === -1) end = s.length
    const line = s.slice(start, end).trim()
    if (line !== "") return line.length > max ? line.slice(0, max - 1) + "\u2026" : line
    start = end + 1
  }
  return ""
}

/** Format an arbitrary inspector value as readable text. */
export function formatValue(value) {
  if (value == null) return ""
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * Unwrap a tool output/error payload to the text a terminal would show.
 * Server payloads are often content parts (`{type:"text", text}` or arrays
 * of them) or `{stdout, stderr}`-style objects; JSON-quoting those shows
 * escape noise instead of the actual output. Unrecognized shapes fall back
 * to formatValue (JSON).
 */
export function outputText(value) {
  if (value == null) return ""
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    return value
      .map((entry) => outputText(entry))
      .filter((text) => text !== "")
      .join("\n")
  }
  if (typeof value === "object") {
    if (typeof value.text === "string") return value.text
    const streams = [value.stdout, value.stderr, value.output, value.message].filter(
      (entry) => typeof entry === "string" && entry !== "",
    )
    if (streams.length > 0) return streams.join("\n")
  }
  return formatValue(value)
}

/**
 * Compact icon for a tool part: `>` shell calls, `*` todo writes, `Δ` file
 * edits, `X`/`…` failed and in-flight calls, otherwise the tool's own symbol
 * (first letter: `r` read, `g` grep, ...). First-character collisions
 * resolve to a distinctive letter of the name — grep `g`/glob `o`, webfetch
 * `f`/websearch `s`, skill `k`, task `t`, compress `c`/create is `Δ` as an
 * edit.
 */
// One-cell glyph for the packed sidebar icon field: the first character of
// the item's icon. Every icon is one cell by design (shell shows `>`
// everywhere), but any wide icon that slips in still collapses to its
// first cell here.
export function glyphChar(icon) {
  const s = String(icon ?? "").trim()
  const ch = s.charAt(0)
  return ch && cellWidth(ch) === 1 ? ch : "\u00b7"
}

// The tone a glyph category falls back to for heat/tile classification.
// Question prompts and failures draw the eye in the theme's alert red,
// in-flight calls use its warning yellow, agent replies read as the base text
// color, and every other action uses the success green. This is the single
// source of truth for those semantics: glyphTone() resolves a glyph/status to
// one of these keys (which decide the tile and the plain-background rule),
// while the glyph's ink is the display menu's concrete palette default
// (red/yellow/white/green) from display-options.mjs. Keys are the
// GLYPH_ACTIONS keys (see display-options.mjs) whose tone is not the default;
// anything else is green.
export const ACTION_TONES = Object.freeze({
  question: "red",
  failure: "red",
  running: "yellow",
  reply: "base",
})
export const DEFAULT_TONE = "green"

/** The tone for one action/status key (question, reply, failure, running, ...),
 * or the green success tone for every other action. */
export function toneForAction(key) {
  return Object.hasOwn(ACTION_TONES, key) ? ACTION_TONES[key] : DEFAULT_TONE
}

// Semantic color tone for one sidebar glyph. It decides tile eligibility (see
// glyphHeat/glyphCost) and the strip cell's label; the glyph's ink is the
// display menu's concrete palette default (see glyphPaint in
// display-options.mjs). All glyphs share the success tone except agent replies
// (the main text tone — reply prose should read as text), question prompts and
// failures (the alert tone), and in-flight calls (the warning tone). `display`
// is the display-options bag (or an effective glyph map): failures and
// in-flight calls are recognized by the CONFIGURED decoration glyphs as well
// as the stock `X`/`…`, so a remapped failure still classifies as a failure.
// A configured decoration that collides with a real action glyph is ignored
// here too — the action interpretation wins.
export function glyphTone(item, display) {
  const ch = glyphChar(item?.icon)
  if (ch === "?") return toneForAction("question") // question prompts draw the eye
  if (ch === "\u00bb") return toneForAction("reply") // agent replies read as plain text
  const status = statusKeyForGlyph(ch, display) // "" / "failure" / "running"
  return toneForAction(status) // failures red, in-flight yellow, else green
}

// Length of `text` after trimming surrounding whitespace, without copying a
// possibly MB-sized string just to count its content.
function trimmedLength(value) {
  const text = String(value ?? "")
  let start = 0
  let end = text.length
  while (start < end && text.charCodeAt(start) <= 32) start++
  while (end > start && text.charCodeAt(end - 1) <= 32) end--
  return end - start
}

// Basename of a path, accepting both separators; "" for empty input.
function fileBase(value) {
  const text = String(value ?? "").trim()
  const cut = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"))
  return cut >= 0 ? text.slice(cut + 1) : text
}

// First tool path a code snippet calls (`tools.grep`, `tools.a.b`,
// `tools["name"]`), without the leading `tools.` — the salient "what did
// this execute do" for the code-runner tool. "" when the snippet calls none.
function calledToolName(input) {
  const code = input?.code ?? input?.script
  if (typeof code !== "string") return ""
  const match = code.match(/\btools(?:\s*\.\s*[A-Za-z_$][\w$]*|\s*\[\s*['"][^'"]+['"]\s*\])+/)
  if (!match) return ""
  return match[0]
    .replace(/^tools\s*/, "")
    .replace(/\[\s*['"]([^'"]+)['"]\s*\]/g, ".$1")
    .replace(/\s+/g, "")
    .replace(/^\./, "")
}

// Tools that hand a task to a subagent. Their salient object is the agent
// that ran it, not the prompt or description it was given.
const TASK_TOOLS = new Set(["task", "subagent"])

// The child session a task/subagent tool result recorded. The host returns
// that session's id in the tool result metadata, so the viewer can show the
// particular sub-agent's recorded total instead of the owning task's. This is
// a recorded reference, not an allocation: a missing or unusable id yields
// null and the viewer keeps the task total.
function subagentSessionID(tool, state, part) {
  if (!TASK_TOOLS.has(tool)) return null
  const metadata = state?.metadata ?? part?.metadata
  if (metadata == null || typeof metadata !== "object" || Array.isArray(metadata)) return null
  for (const key of ["sessionID", "sessionId", "childSessionID", "childSessionId", "childID", "childId"]) {
    const value = metadata[key]
    if (typeof value !== "string" || value.trim() === "") continue
    return value.trim()
  }
  return null
}

// The subagent a task/subagent call names (`input.agent`, `input.agent_type`,
// `input.subagent_type` or `input.subagent`), trimmed to one short line; ""
// when the call names none.
function taskAgentName(input) {
  for (const key of ["agent", "agent_type", "subagent_type", "subagent"]) {
    const value = input?.[key]
    if (typeof value !== "string" || value.trim() === "") continue
    const text = firstLine(value, 40)
    if (text !== "") return text
  }
  return ""
}

// One short task-input field: strings trimmed, scalars stringified, and
// objects/arrays as compact JSON capped at 160 chars so a stray nested value
// cannot flood the input section. "" when there is nothing to show.
function shortFieldText(value) {
  if (typeof value === "string") return value.trim()
  if (typeof value === "object" && value !== null) {
    let text
    try {
      text = JSON.stringify(value)
    } catch {
      text = String(value)
    }
    if (typeof text !== "string") return ""
    return text.length > 160 ? text.slice(0, 159) + "\u2026" : text
  }
  return String(value)
}

// Input sections for one tool call. Task/subagent inputs carry a long prompt
// beside short routing fields, so they render as `key: value` lines with each
// long-form value (always the prompt, plus multi-line or >100-char strings) in
// its own section, newlines intact. Every other tool keeps the JSON view.
export function toolInputSections(tool, input) {
  const name = String(tool ?? "").toLowerCase()
  if (!TASK_TOOLS.has(name) || input == null || typeof input !== "object" || Array.isArray(input)) {
    return [{ label: "input", text: formatValue(input) }]
  }
  const fields = []
  const longForm = []
  for (const [key, value] of Object.entries(input)) {
    if (value == null) continue
    const long =
      key === "prompt" ||
      (typeof value === "string" && (value.includes("\n") || value.trim().length > 100))
    if (long) {
      if (typeof value === "string" && value.trim() === "") continue
      longForm.push({ label: key, text: typeof value === "string" ? value : formatValue(value) })
      continue
    }
    if (typeof value === "string" && value.trim() === "") continue
    const text = shortFieldText(value)
    if (text !== "") fields.push(`${key}: ${text}`)
  }
  const sections = fields.length > 0 ? [{ label: "input", text: fields.join("\n") }] : []
  return sections.length > 0 || longForm.length > 0
    ? sections.concat(longForm)
    : [{ label: "input", text: formatValue(input) }]
}

// The salient object of a tool call, kept short: a file's basename for file
// tools, the loaded skill's id for skill loads, the subagent's name for
// task/subagent calls, the pattern/query/URL/name the tool acts on for the
// rest, and for the code runner the first tool its snippet calls. Falls back
// to the label only when that adds something beyond the tool name.
function toolDetail(tool, input, state, diff, label) {
  const name = String(tool ?? "").toLowerCase()
  if (TASK_TOOLS.has(name)) return taskAgentName(input)
  if (name === "skill") {
    const skill = [input?.id, input?.name, input?.skill].find(
      (value) => typeof value === "string" && value.trim() !== "",
    )
    if (skill) return firstLine(skill, 60)
  }
  if (name === "execute") {
    const called = calledToolName(input)
    if (called) return called
  }
  if (EDIT_TOOLS.has(name) || name === "read" || diff?.path) {
    const file =
      input?.filePath ??
      input?.path ??
      input?.file_path ??
      diff?.path ??
      (typeof state?.title === "string" ? state.title : "")
    if (file) return fileBase(file)
  }
  const question = Array.isArray(input?.questions) ? input.questions[0] : null
  const asked = typeof question?.header === "string" ? question.header : question?.question
  const candidates = [
    input?.pattern,
    input?.query,
    input?.url,
    input?.name,
    input?.description,
    input?.prompt,
    input?.command,
    asked,
    typeof state?.title === "string" ? state.title : "",
    input?.path,
  ]
  for (const value of candidates) {
    if (typeof value !== "string") continue
    const text = firstLine(value, 60)
    if (text !== "") return text
  }
  const fallback = firstLine(label, 60)
  return fallback !== "" && fallback !== tool ? fallback : ""
}

/**
 * One-line identity for an activity item, shared by the sidebar's glyph hover
 * row and the full-screen viewer's header. It names the action rather than
 * repeating the item's content: thoughts report their size
 * (`thought: 123 char`), replies and commands keep a one-line preview, tools
 * name their salient object (`read foo.mjs`, `grep pattern`,
 * `execute canvas_draw`), a task/subagent call is just the agent it ran
 * (`doer`), and a request card is just `req N`.
 */
export function itemSummary(item) {
  if (!item || typeof item !== "object") return ""
  if (item.kind === "request") return item.req != null ? `req ${item.req}` : "request"
  if (item.kind === "thought") {
    const section = (item.sections ?? []).find((entry) => entry?.label === "thinking")
    return `thought: ${trimmedLength(section?.text ?? item.label ?? "")} char`
  }
  if (item.kind === "output") {
    const preview = firstLine(item.label, 60)
    return preview ? `reply: ${preview}` : "reply"
  }
  if (item.kind === "command") {
    const command = firstLine(item.label, 80)
    return command ? `command: ${command}` : "command"
  }
  if (item.tool) {
    const detail = typeof item.detail === "string" ? firstLine(item.detail, 60) : ""
    if (TASK_TOOLS.has(String(item.tool).toLowerCase())) return detail || String(item.tool)
    return detail ? `${item.tool} ${detail}` : String(item.tool)
  }
  return firstLine(item.label, 80) || item.kind || "item"
}

// Per-tool symbols (letter preferred; collisions use a distinctive letter of
// the name — see the toolIcon docstring). Edit-family tools get `Δ` instead.
const TOOL_GLYPHS = new Map([
  ["read", "r"],
  ["compress", "c"],
  ["grep", "g"],
  ["glob", "o"],
  ["webfetch", "f"],
  ["websearch", "s"],
  ["skill", "k"],
  ["task", "t"],
  ["subagent", "t"],
  ["question", "?"],
  ["execute", "x"],
])

// Every stock ACTION glyph (the tool symbols above plus the shell, todo, edit,
// thought, reply and request markers). A status decoration remapped onto one
// of these is ambiguous, so the action interpretation wins deterministically;
// display-options rejects such an override at the schema boundary too.
const ACTION_GLYPH_SET = new Set([">", "*", "\u0394", "@", "\u00bb", ":", ...TOOL_GLYPHS.values()])

// Right-aligned fixed-width text cell: the text is truncated to w cells,
// then padded on the LEFT so it hugs the cell's right edge.  The result is
// exactly w cells wide (cellWidth covers glyphs wider than one column).
export function rightCell(text, w) {
  const s = truncateCells(String(text ?? ""), w)
  return " ".repeat(Math.max(0, w - cellWidth(s))) + s
}

// Row cap for the full-screen action strip: one row, ever. A run that
// outgrows the row windows and elides (`…` corners) instead of wrapping —
// the rest of the viewer is content. The caller passes it as glyphStrip's
// `maxRows`, so the window math keeps the block exactly this tall at most.
export const STRIP_ROWS = 1

/**
 * Entries for a packed glyph field (the sidebar field and the full-screen
 * strip both build from this): the items in order, with a request-start
 * marker entry `{ mark: true, req, id }` before the first item of every
 * model request — `req` is that request's number since the session start
 * ("req N") and `id` its first action, so a caller can make the marker
 * clickable to that action. Items that carry no numeric `req` pass through
 * unmarked.
 */
export function markedItems(items) {
  const out = []
  let prevReq = null
  for (const item of Array.isArray(items) ? items : []) {
    const req = typeof item?.req === "number" ? item.req : null
    if (req != null && req !== prevReq) out.push({ mark: true, req, id: item?.id ?? null })
    if (req != null) prevReq = req
    out.push(item)
  }
  return out
}

// Action-sequence strip for the full-screen viewer's top rows: one packed
// sidebar glyph per item (glyphChar, 1 cell — the caller colors it with the
// item's glyphTone and tiles it with the item's glyphHeat value, exactly
// like the sidebar field), oldest first, with the
// currently viewed item flagged `current`, and a muted ` | ` separator
// (three sep: true, id: undefined cells — space, bar, space) wherever one
// task ends and the next prompt begins — pushed BEFORE the new task's
// initiating request marker, so a task boundary reads `… | : …`. A model
// request's first action is preceded by that request's marker cell
// (`:`, tone "orange" — carrying
// `req` for its "req N" hover label and `id` for clicking through to the
// request's first action; see markedItems) and flagged `current` like any
// glyph when its request card (`req:N`) is the current stop. The glyphs
// wrap over rows of
// `width` cells (at most `maxRows` of them). When everything fits, all
// rows come back whole; otherwise a window around the current glyph comes
// back and the clipped ends show up as `…` marker cells (marker: true,
// id: undefined) at the strip block's corners — each marker costs 1 cell
// of the `width * maxRows` budget and carries `jump`: the id of the action
// at that end (the sequence's first / last), so the caller can make the
// marker clickable. The window centers on the current glyph
// and then grows into the room a free (uncut) end leaves over. A window
// edge that lands inside a ` | ` run snaps back to the whole run, so a
// clipped end never shows the separator half-cut. The return also carries
// `start`/`end` (the window's half-open bounds within the full `total`-
// cell sequence) so a caller can place the window along the whole run —
// stripScrollbar draws that as a position bar over the strip. An unknown
// `currentID` anchors at the newest end; empty input yields no rows.
/**
 * The full glyph-strip run, un-windowed: one 1-cell cell per item plus
 * the request-start `:` markers and the ` | ` separator runs (three
 * 1-cell sep cells each), oldest first — exactly the cell sequence
 * glyphStrip windows over. `currentID` flags the current glyph or
 * request marker when given. Empty input yields an empty run.
 */
/**
 * The full glyph-strip run, un-windowed: one 1-cell cell per item plus
 * the request-start `:` markers and the ` | ` separator runs (three
 * 1-cell sep cells each), oldest first — exactly the cell sequence
 * glyphStrip windows over. `currentID` flags the current glyph or
 * request marker when given. `display` is the display-options bag (or just
 * the background-mode string): `time` (default) or `cost` picks the tile
 * ramp via glyphTiles(), `off` leaves every heat null. Empty input yields
 * an empty run.
 */
export function stripRun(items, currentID, display = "time") {
  const list = Array.isArray(items) ? items : []
  const mode = typeof display === "string" ? display : display?.glyphBackground
  const heats = glyphTiles(list, mode, display)
  // One ramp setting paints both the duration and the cost heat. Each action
  // cell carries the resolved ramp name beside its heat and original icon, so
  // the renderer can derive the tile for its own ink without re-reading (or
  // re-validating) the display bag.
  const ramp =
    typeof display === "string" || !display
      ? DEFAULT_RAMP
      : RAMP_NAMES.includes(display.glyphRamp)
        ? display.glyphRamp
        : DEFAULT_RAMP
  const all = []
  let prevTurn = null
  let index = 0
  // The ` | ` separator is three 1-cell cells (space, bar, space) so the
  // row and window math (1 cell per glyph) keeps counting screen columns
  // exactly. `separate` runs for a request marker first and its action
  // afterwards, so a task boundary reads `… | : …` (the separator, then
  // the `:` that initiates the task) and never `: | …`.
  const separate = (turn) => {
    const changed = index > 0 && turn !== prevTurn
    prevTurn = turn
    if (changed) {
      for (const glyph of [" ", "|", " "]) {
        all.push({ id: undefined, icon: null, glyph, tone: "muted", heat: null, ramp: null, current: false, marker: false, sep: true })
      }
    }
  }
  for (const entry of markedItems(list)) {
    if (entry.mark) {
      // A task boundary lands BEFORE the request marker that initiates
      // the task: when this request's first action opens a new task, the
      // ` | ` run goes in first and the item entry below finds its turn
      // already current, so it never pushes a second run.
      separate(list.find((it) => it?.id === entry.id)?.turn ?? prevTurn)
      // A model request's start marker: `:` in the request orange, one
      // cell like every glyph. `req` is the request's number (its "req N"
      // hover label) and `id` its first action (the click target). While
      // the request card is the current stop (`req:N` is the currentID)
      // its marker carries `current`, so the strip's yellow highlight
      // lands on the `:` too instead of lighting nothing up.
      all.push({ id: entry.id, icon: ":", glyph: ":", tone: "orange", heat: null, ramp: null, current: currentID === `req:${entry.req}`, sep: false, req: entry.req })
      continue
    }
    const item = entry
    separate(item?.turn ?? 0)
    all.push({
      id: item?.id,
      icon: item?.icon,
      glyph: glyphChar(item?.icon),
      tone: glyphTone(item, display),
      heat: heats[index],
      ramp,
      current: item?.id === currentID,
      sep: false,
    })
    index += 1
  }
  return all
}

// Virtualized, row-aligned viewport of the complete glyph run. The offset is
// a row number, so scrolling never cuts a row or inserts synthetic glyphs.
export function glyphPanelWindow(cells, width, height, offset = 0) {
  const list = Array.isArray(cells) ? cells : []
  const w = Math.max(1, Math.floor(Number(width) || 0))
  const h = Math.max(1, Math.floor(Number(height) || 0))
  const total = Math.ceil(list.length / w)
  const start = Math.min(Math.max(0, total - h), Math.max(0, Math.floor(Number(offset) || 0)))
  const rows = []
  for (let row = start; row < Math.min(total, start + h); row++) rows.push(list.slice(row * w, (row + 1) * w))
  return { rows, start, total, height: h }
}

export function glyphPanelReveal(cells, width, height, offset = 0) {
  const view = glyphPanelWindow(cells, width, height, offset)
  const at = cells.findIndex((cell) => cell.current)
  if (at < 0) return view.start
  const row = Math.floor(at / Math.max(1, Math.floor(Number(width) || 0)))
  return row < view.start ? row : row >= view.start + view.height ? row - view.height + 1 : view.start
}

/**
 * The item a position-bar click or drag rolls to: the cell of the full
 * strip run at index `at` (clamped into the run), with separator cells
 * snapped to the nearest non-separator cell (right first). Returns
 * `{ id, req }`: `req` is the request number when the cell is a
 * request-start marker, else null; `id` is the action the click opens
 * (a marker's first action). An empty run returns null.
 */
export function stripRollTarget(items, at) {
  const cells = stripRun(items, null)
  if (cells.length === 0) return null
  let i = Math.min(cells.length - 1, Math.max(0, Math.floor(Number(at) || 0)))
  while (i < cells.length && cells[i].sep) i += 1
  if (i >= cells.length) i -= 1
  while (i > 0 && cells[i].sep) i -= 1
  const cell = cells[i]
  return { id: cell?.id ?? null, req: cell?.req != null ? cell.req : null }
}

export function glyphStrip(items, currentID, width, maxRows = 1) {
  const all = stripRun(items, currentID)
  const w = Math.max(1, Math.floor(Number(width) || 0))
  const r = Math.max(1, Math.floor(Number(maxRows) || 0))
  const budget = w * r
  const n = all.length
  const rowsOf = (cells) => {
    const rows = []
    for (let i = 0; i < cells.length; i += w) rows.push(cells.slice(i, i + w))
    return rows
  }
  if (n === 0) return { rows: [], cutLeft: false, cutRight: false, start: 0, end: 0, total: 0 }
  if (n <= budget) return { rows: rowsOf(all), cutLeft: false, cutRight: false, start: 0, end: n, total: n }
  let at = all.findIndex((cell) => cell.current)
  if (at < 0) at = n - 1
  // Both elision markers reserved first (when the budget can hold them at
  // all), the window centered on the current glyph; then widen into
  // whichever end stays uncut (right first).
  const mark = budget >= 3 ? 1 : 0
  let k = Math.max(1, budget - 2 * mark)
  let start = Math.min(Math.max(0, at - Math.floor((k - 1) / 2)), n - k)
  for (;;) {
    const cutLeft = start > 0
    const cutRight = start + k < n
    const slack = budget - k - (cutLeft ? mark : 0) - (cutRight ? mark : 0)
    if (slack <= 0) break
    if (cutRight) k += Math.min(slack, n - (start + k))
    else if (cutLeft) {
      const add = Math.min(slack, start)
      start -= add
      k += add
    } else break
  }
  // Never begin or end the window inside a separator run: snap the edges
  // back to whole runs (the current item is never a separator, so the
  // window can never empty out).
  while (k > 1 && all[start]?.sep) {
    start += 1
    k -= 1
  }
  while (k > 1 && all[start + k - 1]?.sep) k -= 1
  const cutLeft = start > 0
  const cutRight = start + k < n
  const dots = (jump) => ({ id: undefined, glyph: "\u2026", tone: "muted", heat: null, current: false, marker: true, sep: false, jump })
  const cells = [
    ...(mark && cutLeft ? [dots(all[0]?.id)] : []),
    ...all.slice(start, start + k),
    ...(mark && cutRight ? [dots(all[n - 1]?.id)] : []),
  ]
  return { rows: rowsOf(cells), cutLeft, cutRight, start, end: start + k, total: n }
}

// Position-bar characters for stripScrollbar: the track (light shade) and
// the thumb (full block) — both 1 cell wide, so a bar's string length is
// its cell width exactly.
export const STRIP_BAR_TRACK = "░"
export const STRIP_BAR_THUMB = "█"

/**
 * The scrollbar-style position bar drawn OVER the full-screen glyph strip,
 * in sessions whose glyphs don't all fit the row: `width` cells of track
 * with the thumb covering the visible window's place along the whole run
 * — how far along the history the shown glyphs sit, at a glance.
 * `start`/`visible` are the window's bounds (glyphStrip's `start` and
 * `end - start`); `total` is the run's full length (its `total`). The
 * thumb is proportional to the visible fraction and never thins below one
 * cell; a degenerate zero width draws nothing and an empty run draws a
 * bare track. The string is exactly `width` cells — split it on the thumb
 * to color the runs apart.
 */
export function stripScrollbar(start, visible, total, width) {
  const w = Math.max(0, Math.floor(Number(width) || 0))
  const t = Math.max(0, Math.floor(Number(total) || 0))
  const v = Math.min(t, Math.max(0, Math.floor(Number(visible) || 0)))
  const s = Math.min(Math.max(0, t - v), Math.max(0, Math.floor(Number(start) || 0)))
  if (w === 0) return ""
  if (t === 0) return STRIP_BAR_TRACK.repeat(w)
  const thumb = Math.min(w, Math.max(1, Math.round((w * v) / t)))
  const at = t - v === 0 ? 0 : Math.round(((w - thumb) * s) / (t - v))
  return STRIP_BAR_TRACK.repeat(at) + STRIP_BAR_THUMB.repeat(thumb) + STRIP_BAR_TRACK.repeat(w - at - thumb)
}

// The single-cell glyph a completed tool wears: its mapped action glyph, or
// the tool name's initial for an unknown tool. Kept separate from toolIcon so
// a status decoration can carry the same base action.
function toolBaseGlyph(tool) {
  const name = String(tool ?? "").trim().toLowerCase()
  const mapped = TOOL_GLYPHS.get(name)
  if (mapped) return mapped
  const ch = name.charAt(0)
  return ch && cellWidth(ch) === 1 ? ch : "\u00b7"
}

// One configured single-cell glyph, or `fallback`. `source` is a display bag
// (`{ glyphs: { failure, running } }`) or an already-effective glyph map
// (`effectiveGlyphs(display)`); invalid, wide, empty and multi-cell values
// keep the stock default. The display schema validates and sanitizes these,
// but toolIcon also accepts a raw bag, so this stays defensive.
function statusGlyphConfig(source, key) {
  const fallback = DEFAULT_STATUS_GLYPHS[key]
  const bag =
    source && typeof source === "object" && !Array.isArray(source)
      ? source.glyphs && typeof source.glyphs === "object" && !Array.isArray(source.glyphs)
        ? source.glyphs
        : source
      : null
  const text = String(bag?.[key] ?? "").trim()
  const ch = [...text][0]
  if (!ch || cellWidth(ch) !== 1 || /[\p{C}\p{M}]/u.test(ch)) return fallback
  return ch
}

// `failure`/`running` for a single decoration cell, or "" for anything else.
// A stock action glyph always wins over a colliding configured decoration,
// so parsing stays deterministic.
function statusKeyForGlyph(ch, source) {
  if (!ch || ACTION_GLYPH_SET.has(ch)) return ""
  const glyphs = {
    failure: statusGlyphConfig(source, "failure"),
    running: statusGlyphConfig(source, "running"),
  }
  // Stock prefixes keep working next to a remap: items are built before the
  // display is known, so raw `X`/`…` icons still classify correctly.
  if (ch === DEFAULT_STATUS_GLYPHS.failure || ch === glyphs.failure) return "failure"
  if (ch === DEFAULT_STATUS_GLYPHS.running || ch === glyphs.running) return "running"
  return ""
}

// Sidebar icon for a tool call. The first cell is what every renderer
// draws (via glyphChar): a completed call shows the action glyph, a failure
// the configured failure decoration (`X` by default), an in-flight call the
// configured running decoration (`…` by default). Error and in-flight icons
// carry the base action glyph as a decoration AFTER that first cell (`Xr`,
// `…r`, `Xg`, `…x`, ...): the display still shows one cell, while
// glyphActionKey() can resolve the status-decorated icon back to its action
// category. The optional third argument is the display-options bag (or the
// effective glyph map from effectiveGlyphs()), so a remapped failure/running
// glyph is baked in here too; callers that render from an already-built item
// use remapGlyph() with the same map instead.
export function toolIcon(tool, status, display) {
  if (tool === "bash" || tool === "shell") return ">"
  if (tool === "todowrite" || tool === "todo") return "*"
  if (EDIT_TOOLS.has(tool)) return "\u0394"
  const base = toolBaseGlyph(tool)
  if (status === "completed") return base
  if (status === "error") return `${statusGlyphConfig(display, "failure")}${base}`
  return `${statusGlyphConfig(display, "running")}${base}`
}

// ---- Diff presentation for file-edit tools (edit/multiedit/write/...) ----
// Mirrors the companion TUI's toolDiffInfo: prefer a ready-made patch from
// the tool state, else rebuild a unified-style diff from the edit's
// before/after strings with an LCS line diff.

const DIFF_MAX_CELLS = 4000000

function firstString(objects, keys) {
  for (const object of objects) {
    if (!object || typeof object !== "object") continue
    for (const key of keys) if (typeof object[key] === "string") return object[key]
  }
  return undefined
}

function diffLineStats(lines) {
  let additions = 0
  let deletions = 0
  for (const line of lines ?? []) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1
  }
  return { additions, deletions }
}

function diffPatchLines(patch) {
  return String(patch ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => line !== "")
}

/**
 * Unified-style line diff of `before` -> `after` (LCS; falls back to
 * delete-all/insert-all when the texts are huge). Lines carry the unified
 * diff prefixes ` `, `-`, `+`. An empty string means zero lines.
 */
export function textDiffLines(before, after) {
  const oldLines = before ? String(before).replace(/\r\n?/g, "\n").split("\n") : []
  const newLines = after ? String(after).replace(/\r\n?/g, "\n").split("\n") : []
  const ops = []
  if (oldLines.length * newLines.length > DIFF_MAX_CELLS) {
    for (const line of oldLines) ops.push(`-${line}`)
    for (const line of newLines) ops.push(`+${line}`)
  } else {
    const lcs = Array.from({ length: oldLines.length + 1 }, () => new Uint32Array(newLines.length + 1))
    for (let i = oldLines.length - 1; i >= 0; i--) {
      for (let j = newLines.length - 1; j >= 0; j--) {
        lcs[i][j] = oldLines[i] === newLines[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
      }
    }
    let i = 0
    let j = 0
    while (i < oldLines.length || j < newLines.length) {
      if (i < oldLines.length && j < newLines.length && oldLines[i] === newLines[j]) {
        ops.push(` ${oldLines[i]}`)
        i++
        j++
      } else if (j >= newLines.length || (i < oldLines.length && lcs[i + 1][j] >= lcs[i][j + 1])) {
        ops.push(`-${oldLines[i++]}`)
      } else {
        ops.push(`+${newLines[j++]}`)
      }
    }
  }
  return { lines: ops, ...diffLineStats(ops) }
}

/**
 * Diff data for a file-edit tool part, or null for other tools:
 * { path, lines, additions, deletions, available, note? }. Prefers a patch
 * recorded in the tool state; falls back to the edit's before/after strings
 * (multiedit entries become `@@ edit N` hunks; write/create contents become
 * pure additions with a note that the previous file was not provided).
 */
/**
 * Tree-sitter filetype for the native diff widget, mirroring the host's `yE`
 * map: the JS/TS family all resolve to "typescript", unknown extensions to
 * "none" (no highlighting).
 */
export function fileType(path) {
  const ext = String(path ?? "").toLowerCase().match(/\.[^.]+$/)?.[0] ?? ""
  const map = {
    ".ts": "typescript", ".tsx": "typescript", ".js": "typescript", ".jsx": "typescript",
    ".mjs": "typescript", ".cjs": "typescript", ".mts": "typescript", ".cts": "typescript",
    ".vue": "vue", ".zig": "zig", ".zon": "zig", ".astro": "astro",
    ".ml": "ocaml", ".mli": "ocaml", ".tf": "terraform", ".tfvars": "terraform-vars",
    ".hcl": "hcl", ".nix": "nix", ".typ": "typst", ".typc": "typst",
    ".py": "python", ".rb": "ruby", ".rs": "rust", ".go": "go", ".java": "java",
    ".c": "c", ".h": "c", ".cpp": "cpp", ".hpp": "cpp", ".cc": "cpp",
    ".sh": "bash", ".bash": "bash", ".zsh": "bash", ".ksh": "bash",
    ".md": "markdown", ".markdown": "markdown", ".json": "json",
    ".yaml": "yaml", ".yml": "yaml", ".toml": "toml", ".css": "css", ".html": "html",
    ".lua": "lua", ".sql": "sql", ".vim": "vim",
  }
  return map[ext] ?? "none"
}

/**
 * Assemble a parseable unified diff for the native `<diff>` widget from
 * prefixed lines (`-`/`+`/` ` and synthetic `@@ …` separators). Real `@@
 * -a,b +c,d @@` headers are generated per separator-delimited group with
 * running line numbers; `---`/`+++` headers are what the widget parses to
 * find the file and hunks.
 */
export function unifiedPatch(path, lines) {
  const out = [`--- a/${path ?? "changed file"}`, `+++ b/${path ?? "changed file"}`]
  let oldNo = 1
  let newNo = 1
  let group = []
  const flush = () => {
    if (group.length === 0) return
    const oldCount = group.filter((l) => !l.startsWith("+")).length
    const newCount = group.filter((l) => !l.startsWith("-")).length
    out.push(`@@ -${oldNo},${oldCount} +${newNo},${newCount} @@`)
    for (const l of group) out.push(l)
    oldNo += oldCount
    newNo += newCount
    group = []
  }
  for (const line of Array.isArray(lines) ? lines : []) {
    if (/^@@/.test(line)) {
      flush()
      continue
    }
    group.push(line)
  }
  flush()
  return out.join("\n")
}

export function diffInfo(part) {
  const tool = String(part?.tool ?? part?.name ?? "").toLowerCase()
  if (!EDIT_TOOLS.has(tool)) return null
  const state = part?.state && typeof part.state === "object" ? part.state : {}
  const input = state.input ?? part?.input ?? {}
  const metadata = state.metadata ?? part?.metadata ?? {}
  // Native edit tools record the computed diff as metadata.files[] =
  // FileDiff.Info { file, patch, additions, deletions, status }.
  const rawFileDiff =
    metadata.filediff ??
    metadata.fileDiff ??
    (Array.isArray(metadata.files) ? metadata.files[0] : metadata.files)
  const filediff = Array.isArray(rawFileDiff) ? rawFileDiff[0] : rawFileDiff
  const path =
    (filediff && (filediff.file || filediff.path)) ||
    metadata.filepath ||
    input.filePath ||
    input.path ||
    input.file_path ||
    state.title ||
    part?.title ||
    "changed file"

  const patch = [
    filediff?.patch,
    filediff?.diff,
    typeof metadata.diff === "string" ? metadata.diff : metadata.diff?.patch,
    typeof metadata.patch === "string" ? metadata.patch : metadata.patch?.patch,
    state.diff,
    part?.diff,
    input.patch,
    input.diff,
  ].find((value) => typeof value === "string" && value.trim())
  if (patch) {
    const lines = diffPatchLines(patch)
    return { path, patch, lines, ...diffLineStats(lines), available: true }
  }

  // multiedit: each entry replaces one before/after span; keep them as
  // separate `@@ edit N` hunks in one diff.
  const edits = Array.isArray(input.edits) ? input.edits.filter((e) => e && typeof e === "object") : []
  if (edits.length > 0) {
    const lines = []
    edits.forEach((edit, index) => {
      lines.push(`@@ edit ${index + 1}`)
      for (const line of textDiffLines(edit.oldString ?? "", edit.newString ?? "").lines) lines.push(line)
    })
    return { path, patch: unifiedPatch(path, lines), lines, ...diffLineStats(lines), available: true }
  }

  const oldText = firstString([input, metadata, filediff], ["oldString", "oldText", "before", "old", "contentOld"])
  const newText = firstString([input, metadata, filediff], ["newString", "newText", "after", "new", "contentNew"])
  if (oldText !== undefined || newText !== undefined) {
    const { lines, additions, deletions } = textDiffLines(oldText ?? "", newText ?? "")
    return { path, patch: unifiedPatch(path, lines), lines, additions, deletions, available: true }
  }
  if (typeof input.content === "string" && (tool === "write" || tool === "create")) {
    const { lines, additions, deletions } = textDiffLines("", input.content)
    return {
      path,
      patch: unifiedPatch(path, lines),
      lines,
      additions,
      deletions,
      available: true,
      note: "previous file contents were not provided by the tool",
    }
  }
  return { path, patch: "", lines: [], additions: 0, deletions: 0, available: false }
}

/**
 * Event type name for a data event envelope (mcp-toggle's eventNameFromEvent
 * idiom — builds disagree on the shape): the plain families carry `type`
 * ("message.updated"), the sync layer tags the envelope `type: "sync"` and
 * nests the real name as syncEvent.type ("part.updated.1"), and data.listen
 * callbacks hand over {details: <any of the above>}. "" when unknown.
 */
export function eventTypeName(event) {
  const payload = event?.details ?? event
  const name = payload?.syncEvent?.type ?? payload?.type ?? event?.syncEvent?.type ?? event?.data?.syncEvent?.type ?? event?.type
  return typeof name === "string" ? name : ""
}

/**
 * Whether a data event can change the activity item list: the message, part,
 * and session families (versioned names like "part.updated.1" included).
 */
export function activityEvent(event) {
  const type = eventTypeName(event)
  return type.startsWith("message") || type.startsWith("part") || type.startsWith("session")
}

/**
 * Normalized part list across OpenCode message shapes (house convention —
 * see msg-summary/timeline shared helpers): the flattened v2 wire shape
 * keeps assistant parts in `content` ({type:"assistant", content:[...]}) and
 * user messages carry just `text`; older shapes wrap as {info:{role},
 * parts:[...]}. Strings and junk entries are dropped.
 */
export function messageParts(message) {
  const list = message?.parts ?? message?.info?.parts ?? message?.content ?? []
  return Array.isArray(list) ? list.filter((part) => part && typeof part === "object") : []
}

/** Message id across shapes: flat {id, ...} or the {info: {...}} wrapper. */
export function messageID(message) {
  return message?.id ?? message?.info?.id ?? "msg"
}

/** Part text across shapes: first string among text/thinking/reasoning/content. */
export function partText(part) {
  for (const value of [part?.text, part?.thinking, part?.reasoning, part?.content]) {
    if (typeof value === "string") return value
  }
  return ""
}

/** Message role across shapes: flat {type} / {role} or the {info: {...}} wrapper. */
export function messageRole(message) {
  const role = message?.type ?? message?.role ?? message?.info?.role ?? ""
  return typeof role === "string" ? role : ""
}

/**
 * The model that served one assistant message, normalized to {providerID, id,
 * variant}. The flattened v2 wire shape carries a top-level `model` object
 * ({id, providerID, variant}); older/wrapped shapes carry `info.modelID` +
 * `info.providerID` (or `info.model`). Returns null when no model is recorded.
 */
export function messageModel(message) {
  const m = message?.model ?? message?.info?.model
  if (m && typeof m === "object") {
    const id = m.id ?? m.modelID ?? m.model_id
    const providerID = m.providerID ?? m.provider_id ?? m.provider
    if (id != null || providerID != null) {
      return { providerID: providerID ?? "", id: id ?? "", variant: m.variant ?? "" }
    }
  }
  const flatId = message?.modelID ?? message?.info?.modelID
  const flatProv = message?.providerID ?? message?.info?.providerID
  if (flatId != null || flatProv != null) {
    return { providerID: flatProv ?? "", id: flatId ?? "", variant: message?.info?.variant ?? "" }
  }
  return null
}

/**
 * A compact "provider/model" label for a normalized model record (see
 * messageModel). Falls back to whichever part is present; "" when empty.
 */
export function modelLabel(model) {
  if (!model) return ""
  const prov = typeof model === "string" ? "" : model.providerID ?? ""
  const id = typeof model === "string" ? model : model.id ?? ""
  if (prov && id) return `${prov}/${id}`
  return id || prov || ""
}

/**
 * Message text across shapes: the joined part texts (flattened user messages
 * carry just a top-level `text`, assistant parts live in `content`), falling
 * back to top-level/wrapper text keys.
 */
export function messageText(message) {
  const fromParts = messageParts(message)
    .map(partText)
    .filter((s) => s.trim() !== "")
    .join("\n")
  if (fromParts !== "") return fromParts
  for (const value of [message?.text, message?.info?.text]) {
    if (typeof value === "string") return value
  }
  return ""
}

/**
 * Normalize a timestamp (epoch seconds, epoch ms, or ISO string) to epoch
 * milliseconds, or null when absent/unparseable.
 */
export function timeStamp(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value)
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

/**
 * Start/end window (epoch ms, end null while still running) from the wire
 * time records of one action. House convention (matches the timeline
 * plugin): each record may carry the normalized {start, end} keys or the
 * live {created, ran, completed} keys, e.g. `{created, ran, completed}` for
 * tool calls, `{created, completed}` for thoughts, `{created, streamed,
 * completed}` for messages. Within one slot the most precise key wins
 * across every record (`start` before `ran` before `created`); records are
 * tried in order (part time before message time).
 */
export function timeSpan(...records) {
  // Within one slot the most precise key wins across every record: `start`
  // before `ran` before `created`, `end` before `completed`. Records are
  // then tried in order (part time before message time).
  const pick = (...keys) => {
    for (const key of keys) {
      for (const record of records) {
        const value = timeStamp(record?.[key])
        if (value != null) return value
      }
    }
    return null
  }
  return { start: pick("start", "ran", "created"), end: pick("end", "completed") }
}

// ---- Per-part timing within one message ------------------------------------
// The wire stamps a message's model phase as a whole (`created` → `streamed`)
// and a tool call's execution (`ran` → `completed`), but not when each part
// the model generated was decoded: reply text is never stamped at all, and
// some models commit their thinking part at end-of-stream (a few dozen
// milliseconds recorded against multi-kilobyte thinking). Falling back to
// the message window therefore painted a short reply with the whole turn's
// wall time while a long thought showed as instant — exactly backwards.
// `partWindows()` reconstructs where the generation time went: the model
// phase is split between the parts' generated content proportional to its
// size (decode runs at a roughly constant token rate), a part's own stamps
// win where they could really cover generating that much text, and a tool
// call's window merges its argument share with its measured execution.

// A decoder generates text at a bounded rate: a fast one tops out around 2
// characters per millisecond (~500-650 tokens/s), and honest streaming
// stamps sit near 0.6-0.9 chars/ms. A stamp claiming more cannot be a
// generation window (end-of-stream commit stamps claim 8-235 chars/ms).
const MAX_DECODE_CHARS_PER_MS = 2

// ...and a generation window is never a blink: end-of-stream commit stamps
// record the persistence of the part record (30-420ms in real session
// data), while real thinking windows run from hundreds of ms up. Below
// this floor a stamp cannot be trusted even at a plausible rate.
const MIN_TRUSTED_WINDOW_MS = 250

/** The message's stream-end stamp (`streamed`), or null when absent. */
function streamStamp(message) {
  for (const record of [message?.time, message?.info?.time]) {
    const value = timeStamp(record?.streamed)
    if (value != null) return value
  }
  return null
}

/**
 * How much content the model had to decode for one part: the length of its
 * thinking/reply text, or of a tool call's argument JSON (the call's
 * arguments are generated, its output is not).
 */
function generatedChars(part) {
  if (part?.type === "tool") {
    const state = part?.state && typeof part.state === "object" ? part.state : {}
    const input = state.input ?? part?.input ?? {}
    try {
      return JSON.stringify(input)?.length ?? 0
    } catch {
      return 0
    }
  }
  return partText(part).length
}

/**
 * Whether a part becomes an activity item at all (the single filter shared
 * by partWindows() and activityItems()): a tool call, non-empty thinking,
 * or non-empty non-synthetic assistant reply text (user text is the turn
 * prompt, synthetic text is internal noise).
 */
function isItemPart(part, role) {
  if (part?.type === "tool") return true
  if (part?.type === "reasoning") return partText(part).trim() !== ""
  if (part?.type === "text") {
    return role === "assistant" && part.synthetic !== true && partText(part).trim() !== ""
  }
  return false
}

/**
 * Reconstructed per-part timing windows for one message — the "where did
 * the time go" split of the model phase across what the model generated.
 * Returns an array parallel to `parts` (messageParts order): each entry is
 * `{ start, end, estimated }` in epoch ms, or null when there is nothing to
 * reconstruct (no message window to split — the caller falls back to the
 * part's own stamps).
 *
 * The model phase [message start → `streamed`] is divided between the
 * message's item parts in stream order, each taking a share proportional to
 * its generated content (thinking text, reply text, tool-call argument
 * JSON). A part keeps its own stamps verbatim (`estimated: false`) only
 * when they are consistent with real generation: slow enough to cover that
 * much text and long enough not to be a persistence blink
 * (MAX_DECODE_CHARS_PER_MS, MIN_TRUSTED_WINDOW_MS) — end-of-stream commit
 * stamps fail both and are rebuilt like unstamped parts. A tool call's
 * window unions its argument share with its measured execution (`ran` →
 * `completed`), so a `write` whose arguments took a minute to generate
 * shows that minute instead of just its 90ms file write. Reconstructed
 * bounds are `estimated: true` and timingText() marks them `≈`.
 */
export function partWindows(message, parts) {
  const list = Array.isArray(parts) ? parts : []
  const out = list.map(() => null)
  const msgSpan = timeSpan(message?.time, message?.info?.time)
  const start = msgSpan.start
  const end = streamStamp(message) ?? msgSpan.end
  if (start == null || end == null || end <= start) return out

  const role = messageRole(message).toLowerCase()
  const entries = []
  list.forEach((part, index) => {
    if (!part || typeof part !== "object") return
    if (!isItemPart(part, role)) return
    entries.push({ index, part, chars: generatedChars(part), own: timeSpan(part?.time, part?.state?.time), measured: false })
  })
  if (entries.length === 0) return out

  // Trust a part's own window only when it is consistent with real
  // generation. Tool stamps measure execution, not generation — their
  // argument share is always reconstructed. For everything else the stamp
  // must be slow enough to cover its text and long enough not to be an
  // end-of-stream persistence blink (see the two constants above); those
  // stamps are exactly what made long thoughts show as instant and squeezed
  // the reply into the tail. (A strict position check against the
  // neighbouring parts is deliberately not applied: part records interleave
  // in real data — a tool's `created` can land inside the thinking window —
  // so consistency checks reject honest windows too.)
  for (const entry of entries) {
    const { chars, own, part } = entry
    const window = own.start != null && own.end != null && own.end > own.start ? own.end - own.start : 0
    entry.measured =
      part.type !== "tool" &&
      window >= MIN_TRUSTED_WINDOW_MS &&
      own.start < end &&
      own.end > start &&
      chars <= window * MAX_DECODE_CHARS_PER_MS
  }

  let measuredMs = 0
  let openChars = 0
  for (const entry of entries) {
    if (entry.measured) measuredMs += entry.own.end - entry.own.start
    else openChars += entry.chars
  }
  const free = Math.max(0, end - start - measuredMs)

  let cursor = start
  for (let i = 0; i < entries.length; i++) {
    const { index, part, chars, own, measured } = entries[i]
    if (measured) {
      out[index] = {
        start: Math.round(Math.max(start, own.start)),
        end: Math.round(Math.min(end, own.end)),
        estimated: false,
      }
      cursor = Math.max(cursor, Math.min(end, own.end))
      continue
    }
    const share = openChars > 0 ? (free * chars) / openChars : 0
    const from = Math.min(Math.max(cursor, start), end)
    let to = Math.min(from + share, end)
    // Never run into the next measured window (a reply decoded before a
    // later thought stops at that thought's real start).
    for (let j = i + 1; j < entries.length; j++) {
      const next = entries[j]
      if (next.measured && next.own.start > from) {
        to = Math.min(to, next.own.start)
        break
      }
    }
    cursor = to
    if (part.type !== "tool") {
      out[index] = { start: Math.round(from), end: Math.round(to), estimated: true }
      continue
    }
    // Tool call: its argument generation (the share above) plus its
    // measured execution — a running call keeps its end open.
    const from0 = own.start != null ? Math.min(from, own.start) : from
    const to0 = own.end != null ? Math.max(to, own.end) : own.start != null ? null : to
    out[index] = { start: Math.round(from0), end: to0 == null ? null : Math.round(to0), estimated: true }
  }
  return out
}

/** Compact relative age ("30s", "5m", "2h", "3d") for a timestamp in ms. */
export function relativeTime(start, now = Date.now()) {
  const ms = timeStamp(start)
  if (ms == null) return ""
  const seconds = Math.max(0, Math.round((now - ms) / 1000))
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h`
  return `${Math.round(seconds / 86400)}d`
}

/** Local calendar day ("2026-11-05") of a Date, used for same-day checks. */
function dayText(date) {
  const pad = (n) => String(n).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * Wall-clock time of day ("14:02:31", local time) for a timestamp in ms.
 * A timestamp that falls on a different local calendar day than `now`
 * carries its date too ("2026-11-05 14:02:31"), so an action from an
 * earlier day stays unambiguous next to its relative age. "" for an
 * invalid timestamp.
 */
export function clockTime(value, now = Date.now()) {
  const ms = timeStamp(value)
  if (ms == null) return ""
  const date = new Date(ms)
  const pad = (n) => String(n).padStart(2, "0")
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  const ref = timeStamp(now)
  const sameDay = ref != null && dayText(date) === dayText(new Date(ref))
  return sameDay ? clock : `${dayText(date)} ${clock}`
}

/** Compact duration ("320ms", "4.2s", "42s", "3m 05s", "2h 11m") for a span in ms. */
export function durationText(span) {
  const ms = Math.max(0, Math.round(Number(span) || 0))
  if (ms < 1000) return `${ms}ms`
  if (ms < 10000) return `${(ms / 1000).toFixed(1)}s`
  const totalSeconds = Math.round(ms / 1000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, "0")}s`
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`
}

/**
 * How long one item ran in ms — `end - start` once both bounds exist
 * (clamped at 0), null while it is still running or carries no timing.
 * This is the number the sidebar's glyph heat ramp shades by.
 */
export function durationMs(item) {
  const start = timeStamp(item?.start)
  const end = timeStamp(item?.end)
  if (start == null || end == null) return null
  return Math.max(0, end - start)
}

/**
 * Normalize any host color to a lowercase `#rrggbb` string: hex strings
 * (`#rgb`, `#rrggbb`, `#rrggbbaa` — the alpha drops), `rgb()`/`rgba()`
 * strings, or RGBA-like values (an object with r/g/b numbers — 0..255 or
 * 0..1 — or anything exposing `toInts()`). "" for anything unparseable,
 * including the RGBA "default"/"indexed" sentinels (those are not paint
 * colors). The theme hands colors over as RGBA objects, so every piece of
 * color math runs its inputs through this first.
 */
export function hexColor(value) {
  if (value == null) return ""
  if (typeof value === "object") {
    const intent = typeof value.intent === "function" ? value.intent() : value.intent
    if (intent != null && intent !== "rgb") return ""
    let parts = null
    if (typeof value.toInts === "function") parts = value.toInts()
    else if (typeof value.r === "number" && typeof value.g === "number" && typeof value.b === "number")
      parts = [value.r, value.g, value.b]
    if (!parts) return ""
    const scale = Math.max(parts[0], parts[1], parts[2]) > 1 ? 1 : 255
    const chan = (v) => Math.min(255, Math.max(0, Math.round(Number(v) * scale))).toString(16).padStart(2, "0")
    return `#${chan(parts[0])}${chan(parts[1])}${chan(parts[2])}`
  }
  const s = String(value).trim().replace(/^#/, "")
  if (/^[0-9a-fA-F]{3}$/.test(s)) return `#${s.split("").map((c) => (c + c).toLowerCase()).join("")}`
  if (/^[0-9a-fA-F]{6}$/.test(s)) return `#${s.toLowerCase()}`
  if (/^[0-9a-fA-F]{8}$/.test(s)) return `#${s.slice(0, 6).toLowerCase()}`
  const rgb = s.match(/^rgba?\(([^)]+)\)$/i)
  if (rgb) {
    const nums = rgb[1].split(/[,/\s]+/).filter(Boolean).slice(0, 3)
    if (nums.length === 3) {
      const flat = nums.map((n) => (n.endsWith("%") ? (parseFloat(n) / 100) * 255 : parseFloat(n)))
      if (flat.every((n) => Number.isFinite(n))) return hexColor({ r: flat[0], g: flat[1], b: flat[2] })
    }
  }
  return ""
}

/**
 * Linear mix of two colors at t in 0..1 (clamped); both sides accept any
 * host color format `hexColor` understands. "" when neither side parses;
 * an unparseable side passes the other through.
 */
export function mixHex(from, to, t) {
  const parse = (value) => {
    const hex = hexColor(value)
    return hex ? hex.slice(1) : null
  }
  const a = parse(from)
  const b = parse(to)
  if (!a && !b) return ""
  if (!a) return `#${b.toLowerCase()}`
  if (!b) return `#${a.toLowerCase()}`
  const x = Math.min(1, Math.max(0, Number(t) || 0))
  const chan = (i) => {
    const lo = parseInt(a.slice(i, i + 2), 16)
    const hi = parseInt(b.slice(i, i + 2), 16)
    return Math.round(lo + (hi - lo) * x).toString(16).padStart(2, "0")
  }
  return `#${chan(0)}${chan(2)}${chan(4)}`
}

/**
 * Where `ms` sits between `min` and `max` on a log-spaced 0..1 scale (log
 * spacing keeps a 10ms-vs-10s mix spread over the ramp instead of
 * clumping at one end). Sub-millisecond spans read as 1ms, out-of-window
 * values clamp, and a degenerate window (one timed action, or all equal)
 * maps to 1 — the bright end, i.e. the plain success color everything
 * showed before the heat ramp existed.
 */
export function heatT(ms, min, max) {
  const log = (v) => Math.log(Math.max(1, Number(v) || 0))
  const lo = log(Math.min(min, max))
  const hi = log(Math.max(min, max))
  if (!(hi > lo)) return 1
  return Math.min(1, Math.max(0, (log(ms) - lo) / (hi - lo)))
}

// ---- glyph shading ramps --------------------------------------------------

/**
 * Named background-tile ramps for the shaded glyph modes (`time` and `cost`
 * both use the one selected ramp). `stops` interpolate in RGB from the faint
 * end to the hot end; every palette starts at a near-black tint of its hue,
 * so the cheapest/fastest action still shows a faint tile instead of a solid
 * block, and the slowest/costliest reaches the full hot color. `off` paints
 * no tile at all. Add a palette here and the display menu, validation and
 * rendering all pick it up.
 */
export const GLYPH_RAMPS = Object.freeze([
  { name: "black-red", label: "black\u2192red", stops: Object.freeze(["#1a0000", "#ff0000"]) },
  { name: "blue-red", label: "blue\u2192red", stops: Object.freeze(["#000033", "#ff0000"]) },
  { name: "black-yellow", label: "black\u2192yellow", stops: Object.freeze(["#1a1a00", "#ffff00"]) },
  { name: "black-white", label: "black\u2192white", stops: Object.freeze(["#1a1a1a", "#ffffff"]) },
  { name: "green-yellow", label: "green\u2192yellow", stops: Object.freeze(["#003300", "#ffff00"]) },
  { name: "navy-cyan", label: "navy\u2192cyan", stops: Object.freeze(["#001a33", "#00ffff"]) },
  { name: "purple-orange", label: "purple\u2192orange", stops: Object.freeze(["#330033", "#ff8c00"]) },
])

export const RAMP_NAMES = Object.freeze(GLYPH_RAMPS.map((ramp) => ramp.name))

export const DEFAULT_RAMP = "black-red"

/**
 * The color of a shading ramp at `t` in 0..1, interpolated in RGB between the
 * palette's stops (2 or more, evenly spaced). `palette` is a ramp name or a
 * `{ stops: [...] }` object; an unknown/malformed palette falls back to the
 * default ramp rather than throwing, and every stop runs through `hexColor`.
 * Out-of-range `t` clamps, a non-numeric `t` reads as 0, and "" means no
 * usable stop.
 */
export function rampColor(palette, t) {
  const entry =
    typeof palette === "string"
      ? GLYPH_RAMPS.find((ramp) => ramp.name === palette) ?? GLYPH_RAMPS[0]
      : palette && Array.isArray(palette.stops) && palette.stops.length
        ? palette
        : GLYPH_RAMPS[0]
  const stops = entry.stops.map((stop) => hexColor(stop)).filter(Boolean)
  if (!stops.length) return ""
  const raw = Number(t)
  const x = Math.min(1, Math.max(0, Number.isFinite(raw) ? raw : 0))
  if (stops.length === 1) return stops[0]
  const scaled = x * (stops.length - 1)
  const at = Math.min(stops.length - 2, Math.floor(scaled))
  return mixHex(stops[at], stops[at + 1], scaled - at)
}

/**
 * The background tile for a glyph at ramp position `t`. The ramp's hot end
 * is capped once for the glyph's ink (WCAG 4.5:1), and the same darkening
 * factor is applied to every heat so the tile's luminance stays
 * non-decreasing: a per-heat "darkest acceptable shade" search could make a
 * hotter cell darker than a cooler one (black->white with light ink inverted
 * the ramp). The hot endpoint therefore stays the readable cap the old
 * search produced, while the cold end starts at the same faint tint the ramp
 * defines, scaled consistently. An unparseable ink, or one too dark to read
 * even on black, gets the raw ramp color (a consistent ink beats a rescued
 * one); "" when the ramp itself is unusable. The old `readableTile` is the
 * black->red palette's special case.
 */
export function rampTile(ink, palette, t) {
  const target = rampColor(palette, t)
  if (!target) return ""
  const hue = mixHex(ink, ink, 0)
  if (!hue || contrastRatio(hue, "#000000") < 4.5) return target
  const hot = rampColor(palette, 1)
  if (!hot) return target
  // The lightest fraction of the hot endpoint that keeps the ink legible.
  // i = 20 is the hot endpoint itself, so a readable ramp is untouched and
  // every endpoint keeps its ramp color; otherwise the whole ramp is dimmed
  // by this one factor, preserving the heat order.
  let factor = 1
  for (let i = 20; i >= 1; i -= 1) {
    if (contrastRatio(hue, mixHex("#000000", hot, i / 20)) >= 4.5) {
      factor = i / 20
      break
    }
  }
  return factor >= 1 ? target : mixHex("#000000", target, factor)
}

/**
 * The sidebar's duration heat tile: `base` (the theme's alert red) glowing
 * out of the black panel at t in 0..1 — the longer the action ran, the
 * stronger its glyph's background tile, from a faint tint for the quickest
 * up to the full alert red for the slowest. The UI paints the glyph's plain
 * semantic hue on top and calls `readableTile` instead, which rescales this
 * ramp to whatever brightness that ink survives — when heat and symbol
 * compete the background yields, never the symbol's color.
 */
export function heatTile(base, t) {
  const x = Math.min(1, Math.max(0, Number(t) || 0))
  return mixHex("#000000", base, 0.1 + 0.9 * x)
}

/**
 * WCAG text-contrast ratio between two colors (0 when either side is
 * unparseable): 21 for white on black, 1 for a color on itself. Both sides
 * accept any host color format `hexColor` understands.
 */
export function contrastRatio(a, b) {
  const one = mixHex(a, a, 0) // normalized #rrggbb, "" when unparseable
  const two = mixHex(b, b, 0)
  if (!one || !two) return 0
  const lum = (hex) => {
    const chan = (i) => {
      const c = parseInt(hex.slice(i + 1, i + 3), 16) / 255
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    }
    return 0.2126 * chan(0) + 0.7152 * chan(2) + 0.0722 * chan(4)
  }
  const hi = Math.max(lum(one), lum(two))
  const lo = Math.min(lum(one), lum(two))
  return (hi + 0.05) / (lo + 0.05)
}

/**
 * The duration heat tile for a glyph, rescaled to top out at the hottest
 * red the glyph's own ink survives (WCAG 4.5:1). The ink never flips:
 * every glyph keeps its plain semantic hue (success green, reply prose) on
 * every tile, so when the heat and the symbol compete the BACKGROUND
 * yields — the ramp still runs from a faint tint up to its hottest point,
 * just never hot enough to swallow the glyph on top. An unparseable ink,
 * or one too dark to read even on black (a light theme's mid-green), gets
 * the plain `heatTile` ramp: a consistent ink beats a rescued one.
 */
export function readableTile(ink, base, t) {
  const hue = mixHex(ink, ink, 0)
  const x = Math.min(1, Math.max(0, Number(t) || 0))
  if (!hue || contrastRatio(hue, "#000000") < 4.5) return heatTile(base, x)
  for (let i = 20; i >= 1; i -= 1) {
    const cap = mixHex("#000000", base, i / 20)
    if (contrastRatio(hue, cap) >= 4.5) return mixHex("#000000", cap, 0.1 + 0.9 * x)
  }
  return heatTile(base, x)
}

/**
 * Duration heat per item — the glyph tile ramp shared by the sidebar field
 * and the full-screen action strip, so the same action wears the same red
 * tile in both. Every finished action whose glyph is a success or a reply
 * (green/cyan or main-text tones — questions, failures and in-flight calls
 * keep the plain background) gets a `t` in 0..1 for `heatTile(colors.red, t)`,
 * placed by where its own duration sits among its task's runs — each task
 * ramps on its own scale, the sidebar's per-task "where did the time go"
 * map. The window's bounds count every timed action (any tone), matching
 * the sidebar. Untimed items, tasks with nothing timed, and odd input give
 * null (no tile); the array aligns with `items`. `display` is the
 * display-options bag (or effective glyph map): it lets glyphTone recognize a
 * REMAPPED failure/running decoration, so those keep the plain background too.
 */
export function glyphHeat(items, display) {
  const list = Array.isArray(items) ? items : []
  const spans = new Map()
  for (const item of list) {
    const ms = durationMs(item)
    if (ms == null) continue
    const turn = item?.turn ?? 0
    const span = spans.get(turn)
    if (!span) spans.set(turn, [ms, ms])
    else {
      span[0] = Math.min(span[0], ms)
      span[1] = Math.max(span[1], ms)
    }
  }
  return list.map((item) => {
    const tone = glyphTone(item, display)
    const ms = durationMs(item)
    const span = spans.get(item?.turn ?? 0)
    if (span == null || ms == null || (tone !== "green" && tone !== "cyan" && tone !== "base")) return null
    return heatT(ms, span[0], span[1])
  })
}

// A request's charged cost, when it is a known positive number. Zero (a free
// request) and null (not reported) both mean "no tile": a full-strength tile
// for a free request would read as expensive.
function requestCostValue(item) {
  const cost = Number(item?.requestCost)
  return Number.isFinite(cost) && cost > 0 ? cost : null
}

// Log position of a positive cost between min and max. The duration heat's
// heatT() floors at 1ms (Math.max(1, v)); money is routinely below $1, so the
// cost ramp needs its own log that keeps sub-dollar values distinct.
function costT(cost, min, max) {
  const log = (v) => Math.log(Math.max(1e-9, Number(v) || 1e-9))
  const lo = log(Math.min(min, max))
  const hi = log(Math.max(min, max))
  if (!(hi > lo)) return 1
  return Math.min(1, Math.max(0, (log(cost) - lo) / (hi - lo)))
}

/**
 * Request-cost heat per item for the same glyph tile as glyphHeat, used when
 * the display menu's background mode is "cost": every action inherits its
 * request's charge (items carry requestCost), so a costly request lights all
 * of its actions together. The ramp is log-spaced between the cheapest and
 * costliest known positive request costs in the visible list (the same
 * convention as the duration heat, which keeps a $0.01-vs-$3 mix readable),
 * and maps a degenerate spread (one distinct cost) to the bright end. Items
 * whose charge is unknown or zero, and the tones that stay untiled for the
 * duration ramp (questions, failures, in-flight calls), return null: no tile
 * rather than a misleading one. `display` is passed through to glyphTone for
 * remapped failure/running decorations, like glyphHeat.
 */
export function glyphCost(items, display) {
  const list = Array.isArray(items) ? items : []
  const known = []
  for (const item of list) {
    const cost = requestCostValue(item)
    if (cost != null) known.push(cost)
  }
  const min = known.length ? Math.min(...known) : null
  const max = known.length ? Math.max(...known) : null
  return list.map((item) => {
    const tone = glyphTone(item, display)
    if (tone !== "green" && tone !== "cyan" && tone !== "base") return null
    const cost = requestCostValue(item)
    if (cost == null || min == null) return null
    return costT(cost, min, max)
  })
}

/**
 * Glyph background values for one visible list, selected by the display
 * menu's `glyphBackground` mode: "time" (the default duration ramp), "cost"
 * (the request-cost ramp above), or "off" (a null per item, i.e. no tile).
 * Unknown modes behave like the default. The array always aligns with
 * `items`. `display` is forwarded to the heat functions so remapped
 * failure/running glyphs are classified correctly.
 */
export function glyphTiles(items, mode = "time", display) {
  const list = Array.isArray(items) ? items : []
  if (mode === "cost") return glyphCost(list, display)
  if (mode === "off") return list.map(() => null)
  return glyphHeat(list, display)
}

/**
 * `14:02:31 → 14:02:35 (4.2s)` — when one activity item started, when it
 * completed, and how long it took (the sidebar hover detail row and the
 * full-screen viewer's top row). Reconstructed windows (item.estimated —
 * partWindows()) carry a `≈` on the duration: `14:02:31 → 14:02:35 (≈
 * 4.2s)`. An action from a different local day than `now` carries its date
 * on the start time (`2026-11-05 14:02:31 → 14:02:35`); a span that crosses
 * midnight dates the end too. In-flight items show `→ …` with the elapsed
 * time so far; an item with a single recorded time keeps just that end.
 * "" when the item carries no timing at all.
 */
export function timingText(item, now = Date.now()) {
  const start = timeStamp(item?.start)
  const end = timeStamp(item?.end)
  if (start == null && end == null) return ""
  const approx = item?.estimated ? "\u2248 " : ""
  const from = start != null ? clockTime(start, now) : "\u2026"
  // Date the end only when its day differs from the start's, so one old
  // action does not repeat the same date on both clock times.
  const to = end != null ? clockTime(end, start ?? now) : "\u2026"
  if (start != null && end != null) return `${from} \u2192 ${to} (${approx}${durationText(end - start)})`
  if (start != null) return `${from} \u2192 ${to} (${approx}${durationText(now - start)} so far)`
  return `${from} \u2192 ${to}`
}

/**
 * Compact timing for the sidebar hover detail row: the completion time and
 * the duration, without the start time — e.g. `14:02:35 (4.2s)`. A
 * completion from a different local day than `now` carries its date too
 * (`2026-11-05 14:02:35 (4.2s)`). Reconstructed windows (item.estimated)
 * carry a `≈` on the duration. In-flight items (start but no end) show
 * `… (4.2s so far)` since nothing has completed; an item with a single
 * recorded end keeps just that time. "" when the item carries no timing at
 * all. The full-screen viewer keeps timingText() with both bounds.
 */
export function sidebarTimingText(item, now = Date.now()) {
  const start = timeStamp(item?.start)
  const end = timeStamp(item?.end)
  if (start == null && end == null) return ""
  const approx = item?.estimated ? "\u2248 " : ""
  if (end != null) {
    if (start != null) return `${clockTime(end, now)} (${approx}${durationText(end - start)})`
    return clockTime(end, now)
  }
  return `\u2026 (${approx}${durationText(now - start)} so far)`
}

/**
 * The session's task turns in chronological order — one entry per user
 * message (1-based), using the same turn numbering `activityItems` stamps
 * on its items, so both stay in lockstep. Turns with no recorded activity
 * are included so callers can page across every prompt.
 *
 * Turn shape: { turn, prompt, time, hasText }. `hasText` mirrors the host's
 * user-message navigation candidate filter (its ya() stops only at prompts
 * with non-empty text), so task-nav's walk counts the same stops the host
 * does.
 */
export function taskTurns(messages) {
  const turns = []
  let turn = 0
  for (const message of messages ?? []) {
    if (messageRole(message).toLowerCase() !== "user") continue
    turn += 1
    const text = messageText(message)
    const span = timeSpan(message?.time, message?.info?.time)
    turns.push({
      turn,
      prompt: firstLine(text, 60) || "(no prompt)",
      time: span.start ?? span.end ?? null,
      hasText: text.trim() !== "",
    })
  }
  return turns
}

/**
 * Index a message list for request numbering across a cached window (see
 * activityItems' `reqBase`). `ids[i]` is the i-th identified message's id and
 * `before[i]` the number of assistant messages strictly earlier in the list
 * (roles are compared case-insensitively, exactly as activityItems() counts
 * them). Messages without an id (neither `id` nor `info.id`) are skipped: a
 * request marker needs a stable anchor to be numbered from. Non-array or
 * empty input yields empty arrays.
 */
export function requestBaseIndex(messages) {
  const ids = []
  const before = []
  if (!Array.isArray(messages)) return { ids, before }
  let assistantCount = 0
  for (const message of messages) {
    const id = message?.id ?? message?.info?.id
    if (id == null || id === "") continue
    ids.push(String(id))
    before.push(assistantCount)
    if (String(messageRole(message) ?? "").toLowerCase() === "assistant") assistantCount += 1
  }
  return { ids, before }
}

/**
 * The request base for one message in an index from requestBaseIndex(): the
 * number of assistant messages before it, or 0 when the index is null or the
 * id is absent/unknown. The fallback keeps numbering window-relative instead
 * of throwing when full history is unavailable.
 */
export function requestBase(index, id) {
  if (index == null || id == null) return 0
  const ids = Array.isArray(index.ids) ? index.ids : []
  const before = Array.isArray(index.before) ? index.before : []
  const at = ids.indexOf(String(id))
  const value = at >= 0 ? before[at] : 0
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
}

/**
 * Flatten `messages` into activity items in chronological order. Every item
 * carries the icon shown in the strip, a one-line label, and `sections` used
 * to build the full-screen viewer text, plus the task it belongs to: each
 * user message starts a new turn, and every item records that turn's number
 * and prompt (the 60-char `prompt` line and the full `promptText`) so
 * callers can group events per task. Each assistant message
 * is one model request: every item stamps that request's 1-based number
 * since the session start (`req`, "req N"), so callers can mark where a
 * request's batch of actions starts.
 *
 * `options.reqBase` (a finite number, default 0) is how many requests came
 * before the first message of `messages` — for callers that hold only the
 * newest page of a longer session. The counter starts there, so `req` stays
 * the 1-based number since the session start (`requestBase()` computes the
 * base from a full-history index).
 *
 * Item shape:
 *   { id, kind: "thought"|"command"|"tool"|"output", icon, label, tool, detail,
 *     status, sections, turn, prompt, promptText, req, model, requestCost, time,
 *     start, end, estimated, diff }
 *
 * `tool` is the tool's name and `detail` its salient object (a file basename,
 * a pattern/query/URL, the tool a code snippet calls, …), together feeding
 * itemSummary(); both are absent on thought/output items. `label` remains the
 * fuller one-line text the body follow-ups use.
 *
 * `start`/`end` are the item's timing window in epoch ms (end null while the
 * call is still running) — the hover detail and the viewer header show them
 * via timingText(). `estimated` marks windows rebuilt by partWindows()
 * (generation time is not stamped per part on the wire — see its docstring);
 * timingText() marks their durations `≈`.
 *
 * `diff` is null except for file-edit tools, where it carries the diff data
 * ({ path, lines, additions, deletions, available, note? }) used by the
 * viewer's colored diff rendering.
 */
export function activityItems(messages, options = {}) {
  const items = []
  let turn = 0
  let prompt = ""
  let promptText = ""
  let req = Number.isFinite(options?.reqBase) ? Math.max(0, Math.floor(options.reqBase)) : 0
  for (const message of messages ?? []) {
    const role = messageRole(message).toLowerCase()
    if (role === "user") {
      turn += 1
      promptText = messageText(message)
      prompt = firstLine(promptText, 60) || "(no prompt)"
    }
    // One model request per assistant message: `request` is its number
    // since the session start ("req N") and stamps every item of this
    // batch; non-assistant messages stamp nothing.
    const request = role === "assistant" ? ++req : null
    // The model that served this assistant request, as a "provider/id" label;
    // null for non-assistant messages and when the wire carries no model.
    const model = role === "assistant" ? modelLabel(messageModel(message)) : null
    const requestCost = role === "assistant" ? messageCost(message) : null
    const parts = messageParts(message)
    const windows = partWindows(message, parts)
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index]
      if (!part || typeof part !== "object") continue
      const id = `${messageID(message)}:${index}`
      // Timing window: the part's own interval when it carries one (a
      // running part has a start but no end), else the part's reconstructed
      // share of the message's model phase (partWindows — the fix for the
      // "long thought shows instant, short reply shows the whole turn"
      // inversion), else the whole message's window. Both the {start, end}
      // wire shape and the live {created, ran, completed} shape are
      // accepted — see timeSpan(). `time` stays the start-first stamp the
      // age columns use.
      const win = windows[index]
      const partSpan = timeSpan(part?.time, part?.state?.time)
      const msgSpan = timeSpan(message?.time, message?.info?.time)
      const own = partSpan.start != null || partSpan.end != null
      const start = win ? win.start : own ? partSpan.start : msgSpan.start
      const end = win ? win.end : own ? partSpan.end : msgSpan.end
      const estimated = win ? win.estimated : !own && (msgSpan.start != null || msgSpan.end != null)
      const time = start ?? end

      if (part.type === "reasoning") {
        const text = partText(part)
        if (text.trim() === "") continue // still-empty thinking block
        items.push({
          id,
          kind: "thought",
          icon: "@",
          status: "completed",
          label: firstLine(text),
          sections: [{ label: "thinking", text }],
          turn,
          prompt,
          promptText,
          req: request,
          model,
          requestCost,
          time,
          start,
          end,
          estimated,
        })
        continue
      }

      if (part.type === "text") {
        // Agent replies only: user text is the turn prompt (shown as the
        // task header), and synthetic parts are internal noise.
        if (role !== "assistant" || part.synthetic === true) continue
        const text = partText(part)
        if (text.trim() === "") continue
        items.push({
          id,
          kind: "output",
          icon: "\u00bb",
          status: "completed",
          label: firstLine(text),
          sections: [{ label: "output", text }],
          turn,
          prompt,
          promptText,
          req: request,
          model,
          requestCost,
          time,
          start,
          end,
          estimated,
        })
        continue
      }

      if (part.type !== "tool") continue
      const state = part.state && typeof part.state === "object" ? part.state : {}
      const input = state.input ?? part.input ?? {}
      const status = typeof state.status === "string" ? state.status : "unknown"
      const tool = typeof part.tool === "string" ? part.tool : typeof part.name === "string" ? part.name : "tool"
      const shell = tool === "bash" || tool === "shell"

      const sections = []
      if (shell) {
        sections.push({
          label: "command",
          text: input && typeof input.command === "string" ? input.command : "",
        })
      } else {
        sections.push(...toolInputSections(tool, input))
      }
      if (state.error != null && state.error !== "") {
        sections.push({ label: "error", text: outputText(state.error) })
      }
      const output = state.output ?? state.content
      sections.push({
        label: "output",
        text:
          output == null || output === ""
            ? status === "running" || status === "pending"
              ? "(still running)"
              : "(none recorded)"
            : outputText(output),
      })
      if (state.metadata && typeof state.metadata === "object" && Object.keys(state.metadata).length) {
        sections.push({ label: "metadata", text: formatValue(state.metadata) })
      }

      const label = shell
        ? firstLine(input?.command, 60) || tool
        : typeof state.title === "string" && state.title.trim() !== ""
          ? firstLine(state.title, 60)
          : tool
      const diff = diffInfo(part)

      items.push({
        id,
        kind: shell ? "command" : "tool",
        icon: toolIcon(tool, status),
        label,
        tool,
        childSessionID: subagentSessionID(tool, state, part),
        detail: toolDetail(tool, input, state, diff, label),
        status,
        sections,
        turn,
        prompt,
        promptText,
        req: request,
        model,
        requestCost,
        time,
        start,
        end,
        estimated,
        diff,
      })
    }
  }
  return items
}

/** Join labeled sections into the full-screen viewer text. */
export function formatSections(sections) {
  return (sections ?? [])
    .map((section) => `${section.label}:\n${section.text ?? ""}`)
    .join("\n\n")
}

// Flat, pre-wrapped line model for the full-screen viewer: one entry per
// rendered row, tagged with the section it came from so the viewer can color
// section labels and bodies differently. Sections are separated by a blank
// line; result sections (output/error) and metadata additionally lead with a
// full-width `rule` row separating them from the section above. `command` bodies become
// syntax-colored `code` rows (segment lists from shell-color.mjs); markdown
// tables become `table-*` rows (columns aligned, cells wrapped to the width
// by md-table.mjs's fit-width rendering) followed by a `table-btn` row whose
// `copy` carries the full aligned table for the [cp] button; fenced code
// blocks (md-code.mjs) keep their verbatim source — fence lines included —
// and a closed block carries an inline `copyChip` on its closing fence row
// (the row text reads ` ``` [cp]`) with the block's content without the
// fences when the fence row fits the width and the row cap; otherwise — and
// for an unterminated block — a `table-btn` [cp] row follows the content;
// other bodies stay plain text. Body text is clamped per section
// (clampText) and capped at SECTION_MAX_ROWS rows — beyond that the tail is
// dropped with a note row so enormous payloads (MBs of base64 image data)
// can never build
// (or, in the diff-widget path, render) an unbounded row list.
export const SECTION_MAX_ROWS = 5000

export function sectionLines(sections, cols) {
  const out = []
  const width = Math.max(1, Math.floor(Number(cols) || 0))
  const list = Array.isArray(sections) ? sections.filter((s) => s && typeof s === "object") : []
  list.forEach((section, index) => {
    const label = typeof section.label === "string" ? section.label : ""
    if (index > 0) out.push({ text: "", role: "body", label })
    if (out.length > 0 && (label === "output" || label === "error" || label === "metadata")) {
      out.push({ text: "\u2500".repeat(width), role: "rule", label })
    }
    out.push({ text: label ? `${label}:` : "", role: "label", label })
    const body = clampText(typeof section.text === "string" ? section.text : "")
    // Emit wrapped rows up to SECTION_MAX_ROWS; past that, one note row.
    const emit = (rows, make) => {
      const kept = rows.length > SECTION_MAX_ROWS ? rows.slice(0, SECTION_MAX_ROWS) : rows
      for (const row of kept) out.push(make(row))
      if (rows.length > kept.length) {
        out.push({
          text: `[\u2026 truncated ${rows.length - kept.length} of ${rows.length} rows \u2026]`,
          role: "diff-note",
          label,
        })
      }
    }
    if (label === "command") {
      const rows = wrapSegmentRows(shellSegments(body), width)
      if (rows.length === 0) rows.push([])
      emit(rows, (segments) => ({
        text: segments.map((seg) => seg.text).join(""),
        role: "code",
        label,
        segments,
      }))
    } else if ((label === "output" || label === "error") && body.includes("\u001b")) {
      // Terminal-style output: keep the ANSI colors as theme hues so it
      // reads exactly as the terminal showed it.
      const rows = wrapSegmentRows(ansiSegments(body), width)
      if (rows.length === 0) rows.push([])
      emit(rows, (segments) => ({
        text: segments.map((seg) => seg.text).join(""),
        role: "code",
        label,
        segments,
      }))
    } else {
      // Plain body: fenced code blocks keep their verbatim source — the
      // fence lines render too (no beautifying) — and get a [cp] copy chip
      // (md-code.mjs — fence lookalikes inside a block stay content, so a `|`
      // table there is never table-split); markdown tables (runs of `|` lines
      // with a separator row) render as aligned, fit-width tables with a
      // [cp] button row; the text between them wraps as before.
      for (const part of splitCodeRuns(body)) {
        if (part.code !== undefined) {
          // Verbatim source rows: the opening fence, the content, and the
          // closing fence (when the block closed) — the viewer shows the
          // markdown exactly as it was written, no beautifying. A closed
          // block puts its copy chip on the closing fence row (the row text
          // reads ` ``` [cp]`; the chip is clickable and its `copy` payload
          // carries the content only) when that row stays within the body
          // width and the section cap; otherwise — and for an unterminated
          // block — the separate [cp] row follows the content.
          const source = [part.open, ...part.code]
          if (part.close !== null) source.push(part.close)
          const copy = part.code.length > 0 ? codeBlockCopyText(part.code) : null
          const rows = []
          let closer = -1
          let closerWrapped = false
          source.forEach((line, index) => {
            const wrapped = wrapLines(line, width)
            if (wrapped.length === 0) wrapped.push("")
            const closing = part.close !== null && index === source.length - 1
            if (closing) {
              closer = rows.length + wrapped.length - 1
              closerWrapped = wrapped.length > 1
            }
            for (const text of wrapped) rows.push({ text, role: "body", label })
          })
          if (rows.length === 0) rows.push({ text: "", role: "body", label })
          // The inline chip rides the closing fence row only when the whole
          // fence fits on one row, the extra " [cp]" still fits the body
          // width, and the row survives the section cap. Otherwise use the
          // separate [cp] row (the pre-chip behavior): no row ever overflows,
          // and a huge closed block never loses its copy control to the cap.
          const chipInline =
            copy !== null &&
            closer >= 0 &&
            closer < SECTION_MAX_ROWS &&
            !closerWrapped &&
            cellWidth(rows[closer].text) + 5 <= width
          if (chipInline) {
            rows[closer] = {
              text: `${rows[closer].text} [cp]`,
              role: "body",
              label,
              copyChip: { text: "[cp]", copy },
            }
          }
          emit(rows, (row) => row)
          if (copy !== null && !chipInline) {
            out.push({ text: "[cp]", role: "table-btn", label, copy })
          }
          continue
        }
        for (const tablePart of splitTableRuns(part.text)) {
          if (tablePart.text !== undefined) {
            const rows = wrapLines(tablePart.text, width)
            if (rows.length === 0) rows.push("")
            emit(rows, (text) => ({ text, role: "body", label }))
            continue
          }
          const aligned = alignTable(tablePart.table)
          if (!aligned) {
            // A `|` run that isn't a table after all: plain wrapped text.
            const rows = wrapLines(tablePart.table.join("\n"), width)
            if (rows.length === 0) rows.push("")
            emit(rows, (text) => ({ text, role: "body", label }))
            continue
          }
          // Header row = first shown row, separator rows detectable, the rest
          // body rows (fit-width wrapping flattens source rows).
          const shown = fitTableLines(aligned, width)
          const tableRows = shown.map((text, i) => ({
            text,
            role: i === 0 ? "table-head" : isTableSeparator(text) ? "table-sep" : "table-row",
            label,
          }))
          emit(tableRows, (row) => row)
          // The [cp] button row: `copy` carries the full space-aligned table
          // (what the clipboard gets) no matter how the display shrank it.
          out.push({ text: "[cp]", role: "table-btn", label, copy: tableCopyText(aligned) })
        }
      }
    }
  })
  return out
}

/**
 * Flat line model for a file-edit diff, mimicking the native TUI's inline
 * edit block: a muted `\u2190 Edit <path>` header, an optional note, then
 * unified-diff rows with a right-aligned line-number gutter and ` +` / ` -`
 * signs. File headers (`---`, `+++`, `diff `) and `\` marker lines are never
 * shown; a real `@@ -a,b +c,d @@` header appears only BETWEEN hunks (never
 * above the first, like the host), while synthetic `@@ edit N` pair markers
 * always appear. Rows carry per-cell `segments` (cls: lineno / sign-add /
 * sign-del / plain) and a `bg` tag ("add" | "del" | "context") for the row
 * tint; content is clipped (never wrapped) so the gutter stays aligned.
 * Line numbers come from real hunk headers; without them the number cells
 * stay blank.
 */
export function editRows(diff, cols) {
  const width = Math.max(1, Math.floor(Number(cols) || 0))
  const out = []
  out.push({ text: truncateCells(`\u2190 Edit ${diff?.path || "changed file"}`, width), role: "edit-head", label: "diff" })
  if (diff?.note) out.push({ text: truncateCells(`note: ${diff.note}`, width), role: "diff-note", label: "diff" })
  const lines = Array.isArray(diff?.lines) ? diff.lines : []
  if (lines.length === 0) {
    out.push({ text: "(no diff data recorded for this edit)", role: "diff-note", label: "diff" })
    return out
  }

  // Pass 1: classify rows, track the numbering, find the widest number.
  const rows = []
  let oldNo = null
  let newNo = null
  let seenRealHunk = false
  let maxNum = 0
  for (const raw of lines) {
    const line = String(raw ?? "")
    if (line === "") continue
    const real = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (real) {
      if (seenRealHunk) rows.push({ kind: "hunk", text: line })
      seenRealHunk = true
      oldNo = Number(real[1])
      newNo = Number(real[2])
      continue
    }
    if (line.startsWith("@@")) {
      rows.push({ kind: "hunk", text: line })
      continue
    }
    if (line.startsWith("---") || line.startsWith("+++") || line.startsWith("diff ") || line.startsWith("\\")) {
      continue
    }
    const prefix = line[0]
    if (prefix !== "+" && prefix !== "-" && prefix !== " ") continue
    const row = {
      kind: prefix === "+" ? "add" : prefix === "-" ? "del" : "context",
      content: line.slice(1),
    }
    if (prefix === "-") {
      row.num = oldNo
      if (oldNo != null) oldNo += 1
    } else {
      row.num = newNo
      if (newNo != null) newNo += 1
      if (prefix === " " && oldNo != null) oldNo += 1
    }
    if (row.num != null) maxNum = Math.max(maxNum, row.num)
    rows.push(row)
  }

  // Pass 2: emit gutter + sign + content rows (capped at SECTION_MAX_ROWS:
  // the widget error-fallback renders these wholesale, so a giant diff can
  // never build an unbounded row list — past the cap one note row).
  const numWidth = maxNum > 0 ? String(maxNum).length : 0
  let emitted = 0
  for (const row of rows) {
    if (emitted >= SECTION_MAX_ROWS) {
      out.push({
        text: `[\u2026 truncated ${rows.length - emitted} of ${rows.length} rows \u2026]`,
        role: "diff-note",
        label: "diff",
      })
      break
    }
    emitted += 1
    if (row.kind === "hunk") {
      out.push({ text: truncateCells(` ${row.text}`, width), role: "diff-hunk", label: "diff", bg: "context" })
      continue
    }
    const num = row.num != null ? String(row.num).padStart(numWidth) : " ".repeat(numWidth)
    const sign = row.kind === "add" ? " +" : row.kind === "del" ? " -" : "  "
    const signCls = row.kind === "add" ? "sign-add" : row.kind === "del" ? "sign-del" : "plain"
    const content = truncateCells(row.content, Math.max(1, width - numWidth - 2))
    const segments = []
    if (numWidth > 0) segments.push({ text: num, cls: "lineno" })
    segments.push({ text: sign, cls: signCls })
    segments.push({ text: content, cls: "plain" })
    out.push({
      text: num + sign + content,
      role: row.kind === "add" ? "diff-add" : row.kind === "del" ? "diff-del" : "diff-context",
      label: "diff",
      bg: row.kind,
      segments,
    })
  }
  return out
}

/**
 * The most recent activity of the most recent task: the NEWEST item (the
 * chronological `items` list is oldest-first) of the session's latest turn
 * — `<leader>v`'s target. Turns compare numerically and items without a
 * turn count as turn 0; when the newest task recorded nothing, the newest
 * item of the newest task that did is returned. Undefined when nothing is
 * recorded at all.
 */
export function latestTaskItem(items) {
  const list = Array.isArray(items) ? items : []
  let best
  let bestTurn = -Infinity
  for (const item of list) {
    const turn = item?.turn ?? 0
    // >= so same-turn ties resolve to the LAST item in execution order.
    if (turn >= bestTurn) {
      best = item
      bestTurn = turn
    }
  }
  return best
}

/**
 * Neighbor of `currentID` in the chronological (oldest-first) `items` list:
 * step -1 = previous (older) item, step +1 = next (newer) item. Returns null
 * when the current item is unknown or the neighbor is out of range.
 */
export function neighbor(items, currentID, step) {
  const list = Array.isArray(items) ? items : []
  const index = list.findIndex((item) => item?.id === currentID)
  if (index < 0) return null
  return list[index + (step < 0 ? -1 : 1)] ?? null
}

// The request card's id and the key its gist state lives under in the
// beautify store (requestGist writes it, the viewer's beautified() reads it
// back): one helper so the two ends cannot drift apart — a mismatch there
// silently hid the gist. Pinned to requestItem's id (`req:${req}`) by tests.
export const requestStateKey = (req) => `req:${req ?? ""}`

// Recorded USD per assistant request, never an allocation to individual parts.
// Missing/invalid values stay unknown; a recorded zero remains a real zero.
export function messageCost(message) {
  const cost = message?.cost ?? message?.info?.cost
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null
}

// The formatted charge alone (`1.2¢`, `$1`), or null when unknown. One
// formatter for both consumers: the labeled requestCostText and the sidebar's
// unlabeled one-line amount.
function costAmount(cost) {
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) return null
  const compact = (value) => value.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")
  return cost === 0 ? "$0"
    : cost < 0.0001 ? "<0.01¢"
    : cost < 1 ? `${compact(cost * 100)}¢`
    : `$${compact(cost)}`
}

// The particular sub-agent's recorded total, labelled, or "" when the action
// records no child session or the host reports no usable cost. Shared by the
// full-screen action header's `subagent cost` cell.
export function subagentCostText(item, cost) {
  if (!item?.childSessionID) return ""
  const amount = costAmount(cost)
  return amount == null ? "" : `subagent cost ${amount}`
}

// Summarize the complete messages, not glyphs: an assistant request may have
// no visible parts, and each visible part repeats its request's charge.
export function taskSummaries(messages) {
  const tasks = []
  let task = null
  for (const message of messages ?? []) {
    const role = messageRole(message).toLowerCase()
    if (role === "user") {
      task = { start: timeSpan(message?.time, message?.info?.time).start, end: null, cost: 0, requests: 0, unknown: 0 }
      tasks.push(task)
    } else if (role === "assistant" && task) {
      task.requests++
      const cost = messageCost(message)
      if (cost == null) task.unknown++
      else task.cost += cost
      const spans = [timeSpan(message?.time, message?.info?.time), ...messageParts(message).map((part) => timeSpan(part?.time, part?.state?.time))]
      for (const span of spans) if (span.end != null) task.end = Math.max(task.end ?? 0, span.end)
    }
  }
  return tasks
}

// The task's recorded total as a bare amount, or null when the task is
// missing. Partial totals keep a trailing `+`; a task whose requests all
// reported no usable charge is unknown (`?`) rather than a misleading $0.
// Shared by the sidebar's summary row and the full-screen action header.
export function taskCostAmountText(task) {
  if (!task) return null
  if (task.unknown > 0 && task.unknown === task.requests) return "?"
  if (task.unknown > 0) return `${costAmount(task.cost)}+`
  return costAmount(task.cost)
}

// Glyph counts on one row, cost and task timing on the next. Count all task
// items, not just the visible glyph window.
export function taskSummaryLines(task, running = false, now = Date.now(), items = [], width = Infinity) {
  const cost = taskCostAmountText(task) ?? "?"
  const end = running ? now : task?.end
  const duration = task?.start != null && end != null ? durationText(end - task.start).replace(/\s+/g, "") : "?"
  const pieces = running ? [] : clockTime(task?.end, now).split(" ")
  const clock = running ? "…" : pieces.at(-1) || "--:--:--"
  const counts = new Map()
  for (const item of items ?? []) {
    if (!item || item.mark || item.kind === "request") continue
    const glyph = glyphChar(item.icon)
    if (glyph === ":") continue
    counts.set(glyph, (counts.get(glyph) ?? 0) + 1)
  }
  // Stable sort preserves first-seen order when counts tie.
  const labels = [`${task?.requests ?? 0}:`, ...[...counts].sort((a, b) => b[1] - a[1]).map(([glyph, count]) => `${count}${glyph}`)]
  let first = labels.join(" ")
  if (cellWidth(first) > width) first = labels.join("")
  if (cellWidth(first) > width) {
    let cropped = ""
    for (const ch of first) {
      if (cellWidth(cropped + ch) > width) break
      cropped += ch
    }
    first = cropped
  }
  const date = pieces.length === 2 ? ` ${pieces[0]}` : ""
  return [first, `${cost} · ${duration}${running ? "*" : ""} · ${clock}${date}`]
}

export function requestCostText(item) {
  if (item?.req == null) return ""
  const amount = costAmount(item.requestCost)
  return amount == null ? "request cost unavailable" : `request cost ${amount}`
}

// Bare amount for the sidebar's one-line hover detail: the "request cost"
// label does not fit beside the timing, so only the charge shows. Request
// cards only, matching itemCostText; an unknown charge stays readable.
export function requestCostAmountText(item) {
  if (item?.kind !== "request") return ""
  return costAmount(item.requestCost) ?? "cost unavailable"
}

// Only request cards display cost. Individual actions have no itemized price.
export function itemCostText(item) {
  if (item?.kind === "request") return requestCostText(item)
  return ""
}

/**
 * Sidebar hover uses the same order as the task summary: request cost (when
 * applicable), duration, then completion time and optional date. Individual
 * actions have no itemized cost. The full-screen strip keeps its own format.
 */
export function sidebarDetailText(item, now = Date.now()) {
  const start = timeStamp(item?.start)
  const end = timeStamp(item?.end)
  const running = start != null && end == null
  const duration = start != null ? `${item?.estimated ? "≈" : ""}${durationText((end ?? now) - start).replace(/\s+/g, "")}${running ? "*" : ""}` : ""
  const pieces = end != null ? clockTime(end, now).split(" ") : []
  const clock = running ? "…" : pieces.length ? `${pieces.at(-1)}${pieces.length === 2 ? ` ${pieces[0]}` : ""}` : ""
  const cost = item?.kind === "request" ? costAmount(item.requestCost) ?? "?" : ""
  return [cost, duration, clock].filter(Boolean).join(" · ")
}

export function requestHoverText(items, req) {
  const card = requestItem(items, req)
  return [`req ${req}`, sidebarTimingText(card), requestCostText(card)].filter(Boolean).join(" · ")
}

/**
 * The full-screen "request card" item for the model request numbered `req` —
 * what the `:` request markers open: a synthetic viewer item about the
 * request itself (the turn's full prompt, a metadata line, and the request's
 * action list) instead of one of its actions. `anchor` is the request's
 * first action id, so viewer navigation can walk the batch naturally
 * (navTarget); the id (`req:N`) is NOT an activity-item id — the viewer
 * renders the returned object itself (its itemById lookup falls through to
 * the prop). `batch` is every item carrying that `req`, in order; null when
 * there is none (or the list is empty).
 */
export function requestItem(items, req) {
  const list = Array.isArray(items) ? items : []
  const batch = list.filter((item) => item && item.req === req)
  if (batch.length === 0) return null
  const first = batch[0]
  const counts = new Map()
  for (const item of batch) {
    const kind = item.kind ?? "item"
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  const kinds = [...counts.entries()]
    .map(([kind, n]) => `${n} ${kind}${n === 1 ? "" : "s"}`)
    .join(", ")
  const running = batch.some((item) => item.status === "running")
  const estimated = batch.some((item) => item.estimated)
  const starts = batch.map((item) => item.start).filter((v) => v != null)
  const ends = batch.map((item) => item.end)
  const start = starts.length > 0 ? Math.min(...starts) : null
  const end = ends.length > 0 && ends.every((v) => v != null) ? Math.max(...ends) : null
  const span =
    start != null && end != null
      ? ` \u00b7 ${estimated ? "\u2248 " : ""}${durationText(end - start)}`
      : ""
  const model = batch.find((item) => item.model)?.model ?? ""
  const modelSeg = model ? ` \u00b7 ${model}` : ""
  // Every action repeats the same request total: take it once, never sum it.
  const requestCost = batch.find((item) => item.requestCost != null)?.requestCost ?? null
  const meta =
    `req ${req}${modelSeg} \u00b7 turn ${first.turn ?? "?"} \u00b7 ` +
    `${batch.length} action${batch.length === 1 ? "" : "s"} (${kinds})` +
    (running ? " \u00b7 running" : span) + ` \u00b7 ${requestCostText({ req, requestCost })}`
  const actions = batch
    .map((item) => {
      const took =
        item.start != null && item.end != null
          ? ` \u00b7 ${item.estimated ? "\u2248 " : ""}${durationText(item.end - item.start)}`
          : ""
      return `${glyphChar(item.icon)} ${item.label ?? ""} \u00b7 ${item.status ?? ""}${took}`
    })
    .join("\n")
  return {
    id: `req:${req}`,
    kind: "request",
    icon: ":",
    label: `req ${req} \u00b7 ${first.prompt ?? ""}`,
    status: running ? "running" : "completed",
    sections: [
      { label: "prompt", text: first.promptText || first.prompt || "(no prompt)" },
      // Synthesized viewer chrome, not item content: the summary input skips
      // sections marked `chrome` (src/summary.mjs), while sectionLines and the
      // viewer render them exactly as before.
      { label: "meta", text: meta, chrome: true },
      { label: "actions", text: actions, chrome: true },
    ],
    turn: first.turn,
    prompt: first.prompt,
    promptText: first.promptText,
    req,
    requestCost,
    anchor: first.id,
    time: first.time ?? null,
    start,
    end,
    estimated,
    diff: null,
  }
}

// LLM-sized digest of one request's batch: per action, what ran / what was
// asked (its label and input), its status and duration, then brief excerpts
// of what came out of it (output, error, metadata) plus diff stats — the
// raw material for the request card's gist. Outputs can be megabytes (base64
// blobs and friends), so every text is excerpted to DIGEST_EXCERPT_CHARS
// with a "more chars" note and the whole digest is clamped to
// DIGEST_MAX_CHARS (drops the tail actions with a note).
export const DIGEST_EXCERPT_CHARS = 600
export const DIGEST_MAX_CHARS = 12000

function digestExcerpt(text, limit = DIGEST_EXCERPT_CHARS) {
  const s = String(text ?? "").trim()
  if (s === "") return ""
  return s.length <= limit ? s : `${s.slice(0, limit)} [\u2026 ${s.length - limit} more chars]`
}

export function requestDigest(batch) {
  const blocks = []
  let size = 0
  let dropped = 0
  for (const item of Array.isArray(batch) ? batch : []) {
    if (!item || typeof item !== "object") continue
    const took =
      item.start != null && item.end != null
        ? ` \u00b7 ${item.estimated ? "\u2248 " : ""}${durationText(item.end - item.start)}`
        : ""
    const lines = [`${glyphChar(item.icon)} ${item.label ?? ""} \u00b7 ${item.status ?? ""}${took}`]
    for (const section of item.sections ?? []) {
      if (!section || typeof section !== "object") continue
      const excerpt = digestExcerpt(section.text)
      if (excerpt === "") continue
      lines.push(`  ${section.label ?? "text"}: ${excerpt}`)
    }
    const diff = item.diff
    if (diff && typeof diff === "object") {
      lines.push(
        `  diff: ${diff.path || "changed file"} +${Number(diff.additions) || 0} -${Number(diff.deletions) || 0}` +
          (diff.note ? ` (${diff.note})` : ""),
      )
    }
    const block = lines.join("\n")
    if (size + block.length + 2 <= DIGEST_MAX_CHARS) {
      blocks.push(block)
      size += block.length + 2
    } else {
      dropped += 1
    }
  }
  if (dropped > 0) blocks.push(`[\u2026 ${dropped} more action${dropped === 1 ? "" : "s"} not shown \u2026]`)
  const text = blocks.join("\n\n")
  return text.length > DIGEST_MAX_CHARS ? `${text.slice(0, DIGEST_MAX_CHARS - 1)}\u2026` : text
}

/**
 * The full-screen viewer's walk order: the items in order, with each model
 * request's card standing exactly where its `:` marker sits — just before
 * the request's first action (see markedItems). Walking it, `←`/`→` land on
 * request cards as well as actions.
 */
export function navSequence(items) {
  const list = Array.isArray(items) ? items : []
  const out = []
  for (const entry of markedItems(list)) {
    if (entry.mark) {
      const card = requestItem(list, entry.req)
      if (card) out.push(card)
    } else {
      out.push(entry)
    }
  }
  return out
}

/**
 * The selection target of a viewer `step` (±1) from `selected`: one stop
 * along navSequence() — so stepping lands on `:` request cards as well as
 * actions. On a request card that still reads as the card navigating as its
 * `anchor` action: right/down steps INTO the request's first action and
 * left/up out to the action before the request. Returns null at either end
 * and when `selected` is unknown (a card is not in items() itself).
 */
export function navTarget(items, selected, step) {
  const list = navSequence(items)
  const at = list.findIndex((entry) => entry?.id === (selected?.id ?? null))
  if (at < 0) return null
  return list[at + (step < 0 ? -1 : 1)] ?? null
}

/**
 * The stop one viewer walk step (±1) lands on when the yellow mark may sit
 * ahead of the shown screen: `pending` (the mark — null while no walk is
 * pending) else `shown`, stepped with navTarget. Chaining off `pending` is
 * what lets a held arrow key skip several glyphs in a row — every repeat
 * continues from the mark instead of re-stepping the stop already shown.
 * Returns null at either end and when neither anchor resolves.
 */
export function cursorTarget(items, pending, shown, step) {
  return navTarget(items, pending ?? shown, step)
}

/**
 * Ctrl+←/→ and Ctrl+↑/↓ along the full-screen glyph panel: hop exactly one
 * panel row — `width` cells of the packed strip (stripRun), so the mark
 * keeps its column and lands in the row directly above (older, `dir` < 0)
 * or below (newer, `dir` > 0) the one it sits in. Request-start `:` markers
 * are cells like any other, so a hop that lands on one lands on its request
 * card; ` | ` separator cells carry no action and snap to the nearest action
 * cell in the direction of travel. A hop past either end clamps to the
 * strip's first/last cell (always an action — a run never starts or ends
 * with a separator). `currentID` may be a request card's `req:N`, which
 * flags its `:` marker (glyphStrip's rule); an unknown id anchors at the
 * newest end (glyphStrip's rule). Returns `{ id, req }` like
 * stripRollTarget — `req` is the request number when the landing cell is a
 * request marker, else null — and null for an empty run.
 */
export function stripRowJump(items, currentID, width, dir) {
  const cells = stripRun(items, currentID)
  if (cells.length === 0) return null
  const w = Math.max(1, Math.floor(Number(width) || 0))
  let at = cells.findIndex((cell) => cell.current)
  if (at < 0) at = cells.length - 1
  let to = Math.min(cells.length - 1, Math.max(0, at + (dir < 0 ? -w : w)))
  while (cells[to]?.sep) to += dir < 0 ? -1 : 1
  const cell = cells[Math.min(cells.length - 1, Math.max(0, to))] ?? null
  return { id: cell?.id ?? null, req: cell?.req != null ? cell.req : null }
}

/**
 * Fresh copy of the item with id `currentID` from the latest `items` list:
 * items are rebuilt on every refresh, so a viewer re-looks-up its item to pick
 * up streaming updates (growing tool output, status changes). Returns null
 * when the item is unknown.
 */
export function itemById(items, currentID) {
  const list = Array.isArray(items) ? items : []
  return list.find((item) => item?.id === currentID) ?? null
}

/** Clamp huge tool outputs to `limit` characters with a truncation note. */
export function clampText(text, limit = 200000) {
  const s = String(text ?? "")
  if (s.length <= limit) return s
  return s.slice(0, limit) + `\n[\u2026 truncated ${s.length - limit} characters \u2026]`
}

/**
 * Approximate terminal cell width of `text` (tabs = 4, East-Asian wide and
 * emoji-ish code points = 2, everything else = 1). Good enough for wrapping;
 * exact grapheme widths are not required for the viewer.
 */
export function cellWidth(text) {
  let width = 0
  for (const ch of String(text ?? "")) {
    if (ch === "\t") width += 4
    else width += WIDE.test(ch) ? 2 : 1
  }
  return width
}

/**
 * Truncate `text` to `width` terminal cells, appending `…` when it was cut.
 * Used for sidebar row labels. Early-exits after `width` cells so megabyte
 * one-liners (base64 blobs) cost the width of the row, not the payload.
 */
export function truncateCells(text, width) {
  const w = Math.max(1, Math.floor(Number(width) || 0))
  const s = String(text ?? "").replace(/\t/g, "    ")
  let acc = 0 // width of the kept prefix (always <= w - 1, room for the …)
  let total = 0 // width seen so far (bails once past w)
  let out = ""
  for (const ch of s) {
    const cw = cellWidth(ch)
    total += cw
    if (total > w) return out + "\u2026" // past the width: definitely cut
    if (acc + cw <= w - 1) {
      out += ch
      acc += cw
    }
  }
  return s // total <= w: fits, unchanged
}

/**
 * Wrap `text` to `width` terminal cells per line. Preserves blank lines and
 * exact spacing except at wrap points: a break is taken at the last space
 * within the width (the space is dropped), or at exactly `width` cells when a
 * single run is longer than the width.
 */
// Linear: each character is measured once and consumed once (index offsets
// plus a running remaining-width — never re-joining or re-measuring the tail,
// which was O(n²) and froze for seconds on multi-megabyte single lines such
// as base64 image blobs). Break semantics match the original exactly: the
// last space whose preceding text fits (the wrap-point space is dropped), or
// a hard split at the width; the fitting tail is pushed as one row.
export function wrapLines(text, width) {
  const w = Math.max(1, Math.floor(Number(width) || 0))
  const out = []
  for (const rawLine of String(text ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.replace(/\t/g, "    ")
    if (cellWidth(line) <= w) {
      out.push(line) // short and blank lines stay intact
      continue
    }
    const chars = [...line]
    const widths = chars.map((ch) => cellWidth(ch))
    let rest = 0 // total width of chars[start..)
    for (const cw of widths) rest += cw
    let start = 0 // first char not yet pushed
    while (rest > w) {
      let acc = 0
      let cut = -1 // last breakable space whose preceding text fits the width
      let cutAcc = 0 // width of chars[start..cut)
      let end = chars.length // first index that exceeds the width
      for (let i = start; i < chars.length; i++) {
        const cw = widths[i]
        if (chars[i] === " " && acc <= w) {
          cut = i // the space may sit at the overflow cell
          cutAcc = acc
        }
        if (acc + cw > w) {
          end = i
          break
        }
        acc += cw
      }
      if (end === start) end = start + 1 // always make progress (wide char at width 1)
      if (cut > start) {
        out.push(chars.slice(start, cut).join(""))
        rest -= cutAcc + 1 // the wrap-point space is dropped
        start = cut + 1
      } else {
        out.push(chars.slice(start, end).join(""))
        for (let i = start; i < end; i++) rest -= widths[i]
        start = end
      }
    }
    if (start < chars.length) out.push(chars.slice(start).join(""))
  }
  return out
}

/**
 * Wrap per-line { text, cls } segment rows (shell-color.mjs) to `width`
 * terminal cells per row, keeping every character's class across breaks (the
 * break algorithm matches wrapLines: the last fitting space, which is
 * dropped, else a hard split). Returns rows of coalesced segments. Linear in
 * the input size (index offsets plus a running remaining-width — the old
 * re-measure-the-tail loop was O(n²) and froze on huge single rows).
 */
export function wrapSegmentRows(rows, width) {
  const w = Math.max(1, Math.floor(Number(width) || 0))
  const out = []
  for (const segs of Array.isArray(rows) ? rows : []) {
    const chars = []
    for (const seg of Array.isArray(segs) ? segs : []) {
      const cls = seg?.cls ?? "plain"
      for (const ch of String(seg?.text ?? "")) chars.push({ ch, cls })
    }
    if (chars.length === 0) {
      out.push([])
      continue
    }
    const widths = chars.map((c) => cellWidth(c.ch))
    let rest = 0 // total width of chars[start..)
    for (const cw of widths) rest += cw
    let start = 0 // first char not yet pushed
    while (rest > w) {
      let acc = 0
      let cut = -1 // last breakable space whose preceding text fits the width
      let cutAcc = 0 // width of chars[start..cut)
      let end = chars.length // first index that exceeds the width
      for (let i = start; i < chars.length; i++) {
        const cw = widths[i]
        if (chars[i].ch === " " && acc <= w) {
          cut = i // the space may sit at the overflow cell
          cutAcc = acc
        }
        if (acc + cw > w) {
          end = i
          break
        }
        acc += cw
      }
      if (cut > start) {
        out.push(coalesceChars(chars.slice(start, cut)))
        rest -= cutAcc + 1 // the wrap-point space is dropped
        start = cut + 1
      } else {
        const take = end === start ? start + 1 : end // always make progress (wide char at width 1)
        out.push(coalesceChars(chars.slice(start, take)))
        for (let i = start; i < take; i++) rest -= widths[i]
        start = take
      }
    }
    if (start < chars.length) out.push(coalesceChars(chars.slice(start)))
  }
  return out
}

// Coalesce same-class characters into one segment (the mirror of the
// tokenizer's push()).
function coalesceChars(chars) {
  const segs = []
  for (const { ch, cls } of chars) {
    const last = segs[segs.length - 1]
    if (last && last.cls === cls) last.text += ch
    else segs.push({ text: ch, cls })
  }
  return segs
}
