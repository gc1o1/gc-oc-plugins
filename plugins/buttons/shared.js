// Pure button-model and command-resolution helpers shared by the TUI entry
// (tui.js) and the unit tests.  No filesystem or host API touches here — the
// config file's read/write lives in config.js — so every rule below is a pure
// function of its arguments and directly unit-testable.
//
// A button is one clickable label in the sidebar panel.  It does one of two
// things when pressed, told apart by `kind`:
//
//   kind "command" — run a slash command exactly as typing its slash line
//     would.  Slash commands are keymap commands (keymap layer descriptors
//     with a `slash` field), and `context.keymap.dispatch` targets a keymap
//     COMMAND ID, not a slash name — so the id is resolved at press time
//     against the live `context.keymap.commands()` snapshot (a plugin may
//     rename its command id).  `slash` is the human slash name (used for the
//     label and the live lookup); `fallback` is the known command id used when
//     the live list yields no match so dispatch still targets a real command.
//     `arg` is an optional stored argument, passed verbatim on click.
//
//   kind "prompt" — send `text` to the current session as a user message,
//     exactly as typing it and pressing Enter would.  `delivery` picks the
//     inbox semantic: "queue" (a normal queued turn — the default) or "steer"
//     (delivered at a running task's next step boundary, starting no turn of
//     its own).
//
// `label` is optional: when present it is the visible chip text verbatim;
// when absent a command button shows "/<slash>" and a prompt button shows a
// clipped first line of its text.

export const CONFIG_VERSION = 1

// The default table a fresh install (or a missing/corrupt config) starts
// from.  Labels are deliberately absent so `buttonLabel` derives "/<slash>"
// from each command's own name — the chips ARE the command names — except
// where a glyph is the natural face (the gear that opens the manager).
export const DEFAULT_BUTTONS = [
  { kind: "command", slash: "sstats", fallback: "sstats.open" },
  { kind: "command", slash: "tline", fallback: "tline.open" },
  { kind: "command", slash: "cz", fallback: "cz.panel" },
  { kind: "command", slash: "sched", fallback: "sched.open" },
  { kind: "command", slash: "mcp", fallback: "mcp.toggle" },
  { kind: "command", slash: "ac", fallback: "prompt-complete.settings" },
  { label: "⚙", kind: "command", slash: "buttons", fallback: "buttons.open" },
]

// A defensive copy so callers can hand the defaults straight to a signal
// without aliasing the shared constant.
export function defaultButtons() {
  return DEFAULT_BUTTONS.map((b) => ({ ...b }))
}

function firstLine(text) {
  return String(text).split(/\r?\n/, 1)[0].replace(/\s+/g, " ").trim()
}

function clip(text, max) {
  const s = String(text ?? "")
  return s.length <= max ? s : s.slice(0, Math.max(1, max - 1)) + "…"
}

// The button's kind: anything not explicitly a prompt runs a command.
export function buttonKind(button) {
  return button?.kind === "prompt" ? "prompt" : "command"
}

// The button's visible label: an explicit `label` verbatim, else "/<slash>"
// for a command, else a clipped first line of the prompt text.
export function buttonLabel(button) {
  if (!button || typeof button !== "object") return ""
  if (typeof button.label === "string" && button.label.trim()) return button.label.trim()
  if (buttonKind(button) === "command") {
    const name = button.slash ?? button.fallback
    return name ? `/${String(name).replace(/^\//, "")}` : "?"
  }
  const text = typeof button.text === "string" ? firstLine(button.text) : ""
  return text ? clip(text, 24) : "prompt"
}

// Short right-hand column in the manager list: what the button does.
export function kindSummary(button) {
  if (buttonKind(button) === "command") {
    const name = button.slash ?? button.fallback ?? "?"
    return `/${String(name).replace(/^\//, "")}`
  }
  return button.delivery === "steer" ? "prompt·steer" : "prompt"
}

// Row handlers for list dialogs.  OpenTUI re-checks hover after layout
// changes and emits a synthetic "over" for the cell under a stationary
// pointer; binding selection to movement (not hover) keeps the highlight on
// the row the caller chose (the manager keeps it on the moved button).
// Clicks choose their own row, so hover state is not needed for clicks.
export function listRowHandlers({ position, value, select, choose }) {
  return {
    onMouseMove: () => select(position),
    onMouseUp: () => choose(value),
  }
}

// A one-line description of what a button does, for the sidebar's hover row:
// the command a click runs (with its stored argument, verbatim) or the prompt
// it sends with newlines flattened to spaces.  Unclipped — the caller crops to
// the row width.  Garbage or a button with no usable target yields "".
export function buttonSummary(button) {
  if (!button || typeof button !== "object") return ""
  if (buttonKind(button) === "command") {
    const name = typeof button.slash === "string" && button.slash ? button.slash : button.fallback
    const command = name ? `/${String(name).replace(/^\//, "")}` : ""
    if (!command) return ""
    const arg = typeof button.arg === "string" && button.arg.trim() ? button.arg : ""
    return arg ? `${command} ${arg}` : command
  }
  const text = typeof button.text === "string" ? button.text : ""
  return text.replace(/[\r\n]+/g, " ")
}

// ---- keyboard shortcuts -----------------------------------------------------
// A button shortcut is registered in a global keymap layer, so it must not
// swallow ordinary typing.  Only F-keys, modified keys and <leader> sequences
// are safe; validation is case-insensitive and tolerant of surrounding space,
// while the caller keeps the user's spelling for the keymap bind string.
const MODIFIED_KEY_RE = /^(ctrl|alt|shift|meta|super)\+.+/i
const FUNCTION_KEY_RE = /^f([1-9]|1[0-9]|2[0-4])$/i
const LEADER_KEY_RE = /^<leader>.+/i

export function isSafeShortcut(key) {
  if (typeof key !== "string") return false
  const s = key.trim()
  if (!s) return false
  // The host treats comma-separated binds as alternatives, so EVERY
  // alternative must be safe: "ctrl+o,a" would otherwise register plain "a"
  // globally.  Empty alternatives ("ctrl+o," / ",ctrl+o") are rejected too.
  const alternatives = s.split(",").map((part) => part.trim())
  if (!alternatives.length || alternatives.some((part) => !part)) return false
  return alternatives.every(
    (part) => FUNCTION_KEY_RE.test(part) || MODIFIED_KEY_RE.test(part) || LEADER_KEY_RE.test(part),
  )
}

// Buttons whose shortcut can be registered, in list order.  Unsafe keys and
// case-insensitive duplicates are skipped (the first occurrence wins); each
// entry carries the button, its list index for a stable command id, and the
// trimmed key exactly as the user wrote it.
export function keyedButtons(buttons) {
  if (!Array.isArray(buttons)) return []
  const seen = new Set()
  const out = []
  buttons.forEach((button, index) => {
    const key = typeof button?.key === "string" ? button.key.trim() : ""
    if (!isSafeShortcut(key)) return
    const lower = key.toLowerCase()
    if (seen.has(lower)) return
    seen.add(lower)
    out.push({ button, index, key })
  })
  return out
}

// ---- normalization ----------------------------------------------------------
// Tolerant, loss-free-ish cleanup of one raw button object (from a hand-edited
// config or the editor).  Returns a clean button or null when the raw value
// cannot describe a usable button (no target / no prompt text).

function cleanStr(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function cleanCommandName(value) {
  const s = cleanStr(value)
  return s ? s.replace(/^\//, "") : undefined
}

export function normalizeButton(raw) {
  if (!raw || typeof raw !== "object") return null
  const label = cleanStr(raw.label)
  const key = cleanStr(raw.key)
  const text = typeof raw.text === "string" ? raw.text : undefined
  const slash = cleanCommandName(raw.slash) ?? cleanCommandName(raw.command)
  const fallback = cleanStr(raw.fallback)

  // Kind: an explicit `kind` wins; otherwise infer a prompt button from a
  // payload that has text and no command target at all.
  const kind =
    raw.kind === "prompt"
      ? "prompt"
      : raw.kind === "command"
        ? "command"
        : text != null && slash == null && fallback == null
          ? "prompt"
          : "command"

  const out = {}
  if (label) out.label = label
  out.kind = kind
  // Optional keyboard shortcut; kept for BOTH kinds.  Hand-edited unsafe values
  // are preserved here (never silently rewritten); the keymap registration
  // filters them with `isSafeShortcut`.
  if (key) out.key = key

  if (kind === "prompt") {
    if (text == null || !text.trim()) return null
    out.text = text
    out.delivery = raw.delivery === "steer" ? "steer" : "queue"
    return out
  }

  // A command button needs a name to resolve or at least a concrete id to
  // dispatch — one of them, or both.
  if (!slash && !fallback) return null
  if (slash) out.slash = slash
  if (fallback) out.fallback = fallback
  // Optional stored argument, kept VERBATIM (leading/trailing spaces are part
  // of what the user typed); a blank/whitespace-only value is no argument at
  // all, so it is omitted and the button asks at click time instead.
  if (typeof raw.arg === "string" && raw.arg.trim()) out.arg = raw.arg
  return out
}

// Normalize a whole parsed config document into `{ buttons: [...] }`.  This is
// the pure shape check; `parseConfig` layers the default fallback on top.
export function normalizeConfig(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.buttons) ? raw.buttons : null
  if (!list) return null
  return { buttons: list.map(normalizeButton).filter(Boolean) }
}

// Parse raw config text into `{ buttons, source }`.
//   source "file"    — a valid array or `{ buttons: [...] }` document (an
//                      explicit empty list is respected: the user cleared it).
//   source "default" — missing/empty/invalid/other shape -> the default table.
export function parseConfig(text) {
  const fallback = { buttons: defaultButtons(), source: "default" }
  if (typeof text !== "string" || !text.trim()) return fallback
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    return fallback
  }
  const normalized = normalizeConfig(raw)
  if (!normalized) return fallback
  return { buttons: normalized.buttons, source: "file" }
}

// Serialize buttons to the config file body (pretty, trailing newline).
export function stringifyConfig(buttons) {
  const list = Array.isArray(buttons) ? buttons.map(normalizeButton).filter(Boolean) : []
  return JSON.stringify({ version: CONFIG_VERSION, buttons: list }, null, 2) + "\n"
}

// ---- command resolution -----------------------------------------------------

// Tolerate every commands() shape seen or plausible: a plain array, a
// {commands: [...]} wrapper, missing slash metadata (match by fallback id),
// slash as a bare string, and garbage input (no throw, fall through).
function commandList(commands) {
  if (Array.isArray(commands)) return commands
  if (Array.isArray(commands?.commands)) return commands.commands
  return []
}

function entryMatchesSlash(entry, slash) {
  if (!entry || typeof entry !== "object") return false
  if (slash == null) return false
  const spec = entry.slash
  const names =
    typeof spec === "string"
      ? [spec]
      : [spec?.name, ...(Array.isArray(spec?.aliases) ? spec.aliases : [])]
  return names.includes(slash)
}

// A picker-friendly view of the live command list: the slash commands the
// user can point a button at.  Each entry carries the primary slash `name`
// (for the label and later resolution) plus the concrete command `id` (stored
// as the button's fallback).  Entries without a slash name or a real id are
// skipped — they cannot be targeted by name and cannot be dispatched safely.
export function commandChoices(commands) {
  const out = []
  for (const entry of commandList(commands)) {
    if (!entry || typeof entry !== "object") continue
    const spec = entry.slash
    const name = typeof spec === "string" ? spec : spec?.name
    if (typeof name !== "string" || !name) continue
    if (typeof entry.id !== "string" || !entry.id) continue
    out.push({
      name,
      id: entry.id,
      title: typeof entry.title === "string" ? entry.title : "",
      // The wizard offers an argument field only for commands that declare
      // one; a bare-string slash spec has no metadata to inspect.
      arguments: Boolean(spec && typeof spec === "object" && spec.arguments === true),
    })
  }
  return out
}

// The live entry `button` resolves to, plus how it matched.  Preference order:
// a live command whose slash name or alias matches, else the live command
// whose id matches `fallback`, else nothing (the button's own fallback id is
// all that is left).  Both public helpers below read this one resolver so
// "which command runs" and "does that command take an argument" can never
// disagree.
function resolveCommandEntry(commands, button) {
  const list = commandList(commands)
  const byName = list.find((entry) => entryMatchesSlash(entry, button?.slash))
  if (typeof byName?.id === "string" && byName.id) return { entry: byName, bySlash: true }
  const byId = list.find((entry) => entry?.id === button?.fallback)
  if (typeof byId?.id === "string" && byId.id) return { entry: byId, bySlash: false }
  return { entry: undefined, bySlash: false }
}

// Resolve the keymap command id to dispatch for `button`.  Preference order:
// a live command whose slash name or alias matches, else the live command
// whose id matches `fallback`, else `fallback` itself (dispatch will then
// report the miss and tui.js surfaces a toast).
export function resolveCommandId(commands, button) {
  return resolveCommandEntry(commands, button).entry?.id ?? button?.fallback
}

// True when the command `button` dispatches to asks for an argument, i.e. its
// live `slash` metadata is an OBJECT with `arguments: true` (the host keeps
// the slash command in the prompt and passes the raw input to `run`).  A
// bare-string slash spec carries no metadata, and a match through the stored
// `fallback` id alone says nothing about the button's own slash line, so both
// dispatch directly.  Garbage command lists resolve to no entry: false, no
// throw.  Precedence is `resolveCommandId`'s (shared resolver).
export function commandAcceptsArguments(commands, button) {
  const { entry, bySlash } = resolveCommandEntry(commands, button)
  if (!bySlash || !entry) return false
  const spec = entry.slash
  return Boolean(spec && typeof spec === "object" && spec.arguments === true)
}
