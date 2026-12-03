// Pure pinned-session helpers shared by the TUI entry (tui.js) and the unit
// tests.  Pins live in the official TUI's state session.json as `pinned`
// (array of session ids, in pin order).  Pin order IS quick-slot assignment:
// with tabs off, <leader>N jumps to the Nth pinned top-level session (V2
// 2.0.22 derives slots from `pinned`; there is no separate slot store).  Every
// helper here preserves array order and never reorders the store.
//
// `pinned_slots` (slot -> id) is a LEGACY key written by the
// companion TUI; the official V2 TUI reads/writes only `pinned`, so numbering follows
// pin order and the panel always matches <leader>N.

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, relative } from "node:path"

/** Number of quick slots the official TUI derives from pin order (<leader>1-9). */
export const PIN_SLOTS = 9

// The `opencode` wrapper script unconditionally points XDG_STATE_HOME at
// $OPENCODE_DATA_DIR/.local/state for every launch it spawns.  Prefer the
// standard XDG variable (correctly set inside the wrapped TUI), then mirror
// the wrapper's own default mapping (OPENCODE_DATA_DIR:-$HOME) for a bare
// launch — same resolution as the companion TUI's PINS_FILE.  Both
// TUIs then share one pin file.
export function stateDir(env = process.env) {
  if (env.XDG_STATE_HOME) return join(env.XDG_STATE_HOME, "opencode")
  return join(env.OPENCODE_DATA_DIR ?? homedir(), ".local", "state", "opencode")
}

export function pinsFile(env = process.env) {
  return join(stateDir(env), "session.json")
}

// Parse the pin store's `pinned` array from raw session.json text.  Tolerant:
// garbage JSON, a missing `pinned` key, a non-array `pinned`, or non-string
// entries never throw and never leak into the result.
export function parsePinned(text) {
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return []
  }
  return Array.isArray(value?.pinned) ? value.pinned.filter((id) => typeof id === "string") : []
}

export function readPinned(file) {
  try {
    return parsePinned(readFileSync(file, "utf8"))
  } catch {
    return []
  }
}

// Index to switch to when moving `direction` (-1/+1) through `ids` (the
// available pinned ids, in pin order) from `currentID`.  Returns -1 with
// nothing pinned.  Off-list starts at the first (prev) or last (next) entry;
// movement wraps around.  Mirrors the V1 movePinned() math exactly.
export function pinnedTargetIndex(ids, currentID, direction) {
  if (ids.length === 0) return -1
  const index = ids.indexOf(currentID)
  if (index === -1) return direction < 0 ? 0 : ids.length - 1
  return (index + direction + ids.length) % ids.length
}

// Pinned id at quick slot `slot` (1-based) among `ids` (already the
// alive-filtered pin order, i.e. the order the panel numbers 1..N), or
// undefined when the slot is empty.  Target selection for the plugin's own
// <leader>pN bindings (tui.js jumpToPinnedSlot), which work with tabs on or
// off; the native <leader>N quick slots only exist with tabs off.
export function pinnedSlotID(ids, slot) {
  const n = Number(slot)
  if (!Number.isInteger(n) || n < 1 || n > ids.length) return undefined
  return ids[n - 1]
}

// Tolerate both session.get response shapes: the V2 API wraps the body
// ({data: Session.Info}) while some client layers unwrap it.  (Same helper as
// mcp-toggle/shared.js, kept local so this plugin deploys standalone.)
// Toggle `id` in the `pinned` array of a session.json document.  Pure text ->
// text; the caller owns the file IO.  Pinning appends at the end (pin order is
// quick-slot assignment, matching the native togglePin); unpinned ids are
// removed in place.  Any other keys in the document are preserved.
export function togglePinnedText(text, id) {
  let doc = {}
  try {
    doc = JSON.parse(text)
  } catch {
    doc = {}
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) doc = {}
  const pinned = parsePinned(text)
  doc.pinned = pinned.includes(id) ? pinned.filter((x) => x !== id) : [...pinned, id]
  return JSON.stringify(doc, null, 2) + "\n"
}

export function unwrapSession(res) {
  return res?.data?.id !== undefined ? res.data : res
}

// ---------------------------------------------------------------------------
// Visited-order "Open" switcher (the ctrl+o dialog, see tui.js openSwitcher).
// Rows order: sessions with a gutter marker first (attention !, question ?,
// running >, open in a tab # -- "anything with a marker next to it"), then by
// which session the user VISITED most recently.  "Visited" is tracked in
// plugin storage "visits" ({id: epoch-ms}); sessions never visited through the
// tracker fall back to the session's own time.updated so the order still makes
// sense before the history accumulates.

/** Cap on remembered visit stamps; the oldest are dropped first. */
export const VISITS_CAP = 500

/** New visits map with `id` stamped at `now`, pruned to the `cap` newest. */
export function recordVisit(visits, id, now = Date.now(), cap = VISITS_CAP) {
  const next = { ...visits, [id]: now }
  const keys = Object.keys(next)
  if (keys.length <= cap) return next
  const keep = new Set(keys.sort((a, b) => next[b] - next[a]).slice(0, cap))
  return Object.fromEntries(Object.entries(next).filter(([key]) => keep.has(key)))
}

// ---------------------------------------------------------------------------
// Visited-session walk (alt+left / alt+right).  The visits map above only
// remembers the newest stamp per session, which cannot express the PATH the
// user walked -- navigating to a session restamps it and reorders that map.
// The walk therefore keeps its own ordered history ({ids, cursor}) with
// browser-style semantics: a plain navigation truncates the forward tail and
// appends, while stepping just moves the cursor, so the opposite arrow can
// retrace the same path.  The cursor clamps at the ends.

/** Cap on remembered visited-session history entries. */
export const HISTORY_CAP = 50

/** Coerce a stored {ids, cursor} history into a valid shape. */
export function normalizeHistory(value, cap = HISTORY_CAP) {
  const raw = Array.isArray(value?.ids) ? value.ids.filter((id) => typeof id === "string" && id !== "") : []
  const ids = raw.length > cap ? raw.slice(raw.length - cap) : raw
  const stored = Number.isInteger(value?.cursor) ? value.cursor : ids.length - 1
  const cursor = ids.length ? Math.min(Math.max(stored, 0), ids.length - 1) : -1
  return { ids, cursor }
}

/** Record a visit: drop the forward tail, append the id, and move the cursor. */
export function pushHistory(history, id, cap = HISTORY_CAP) {
  const { ids, cursor } = normalizeHistory(history, cap)
  if (typeof id !== "string" || !id) return { ids, cursor }
  const kept = ids.slice(0, cursor + 1).filter((entry) => entry !== id)
  kept.push(id)
  const trimmed = kept.length > cap ? kept.slice(kept.length - cap) : kept
  return { ids: trimmed, cursor: trimmed.length - 1 }
}

/**
 * Move `delta` entries through the history (-1 = previous visited session,
 * +1 = next), skipping `skip` ids.  A step past either end is a no-op with
 * `id: undefined` (no wrap).
 */
export function stepHistory(history, delta, skip = new Set(), cap = HISTORY_CAP) {
  const { ids, cursor } = normalizeHistory(history, cap)
  if (!delta) return { ids, cursor, id: undefined }
  const direction = delta < 0 ? -1 : 1
  let index = cursor + direction
  while (index >= 0 && index < ids.length && skip.has(ids[index])) index += direction
  if (index < 0 || index >= ids.length) return { ids, cursor, id: undefined }
  return { ids, cursor: index, id: ids[index] }
}

/** Drop ids from a history, keeping the cursor on the same entry when it survives. */
export function dropHistoryIDs(history, drop, cap = HISTORY_CAP) {
  const { ids, cursor } = normalizeHistory(history, cap)
  const gone = drop instanceof Set ? drop : new Set(drop ?? [])
  const kept = ids.filter((id) => !gone.has(id))
  if (kept.length === ids.length) return { ids, cursor }
  if (!kept.length) return { ids: [], cursor: -1 }
  const found = cursor >= 0 && cursor < ids.length ? kept.indexOf(ids[cursor]) : -1
  return { ids: kept, cursor: found !== -1 ? found : Math.min(Math.max(cursor, 0), kept.length - 1) }
}

/**
 * Keymap commands for the visited-session walk.  `step(delta)` advances the
 * history: -1 goes back to the previously visited session, +1 goes forward
 * along the same path.
 */
export function historyCommands(step) {
  return [
    {
      id: "session.visited.previous",
      title: "Switch to the previously visited session",
      group: "Session",
      bind: "alt+left",
      run: () => step(-1),
    },
    {
      id: "session.visited.next",
      title: "Switch to the next visited session",
      group: "Session",
      bind: "alt+right",
      run: () => step(1),
    },
  ]
}

// ---------------------------------------------------------------------------
// Liveness sweep for the session-keyed stores ("visits", "flagged").  Sessions
// can be deleted out of band (an external cleanup script fires no
// session.deleted hook), so the stores accumulate dead keys.  A key may only
// be dropped on a PROVABLY-gone verdict; transient RPC errors keep everything
// and retry on the next sweep.

// True only for a definite "session is gone" probe error: HTTP 404 or
// unambiguous not-found wording.  Mirrors scheduler/shared.js
// isSessionGoneError so this plugin deploys standalone.
export function isSessionGoneError(err) {
  const status = Number(err?.status ?? err?.statusCode ?? err?.response?.status ?? err?.data?.status)
  if (status === 404) return true
  const message = String(err?.message ?? err)
  return /\b404\b|not.?found|no such session|unknown session|does not exist/i.test(message)
}

/**
 * Copies of the {id: epoch-ms} stores with every `gone` session id removed
 * (both stores are keyed by session id).  Pure: the inputs are never mutated,
 * and ids outside `gone` -- live sessions and transient probe errors -- pass
 * through untouched.
 */
export function pruneGoneSessionKeys({ visits = {}, flagged = {} }, gone) {
  const drop = gone instanceof Set ? gone : new Set(gone ?? [])
  const clean = (store) => Object.fromEntries(Object.entries(store).filter(([id]) => !drop.has(id)))
  return { visits: clean(visits), flagged: clean(flagged) }
}

// Rendered symbols, ASCII ONLY (user direction 2026-10-20: "symbols that can
// be rendered even in an old terminal like PuTTY" -- no fancy Unicode glyphs,
// which mojibake on non-UTF-8/fonts/code pages).  Every character the UI
// draws comes from this table; tests/pinned-sessions-glyphs.test.mjs asserts
// each one stays plain ASCII and one column wide (the ellipsis is the single
// multi-column exception: "..." is the classic ASCII truncation marker).
// ONE non-ASCII exception: `unread`, the bullet for sessions with unseen
// results (user request 2026-10-20: "a bullet ... the same way bullets are
// used in the tabs bar").  It is the native tabs-bar unreadMarker default
// ("small-dot" = U+2022), written as an escape so this source file stays
// ASCII; the tabs bar renders the same character already.
export const GLYPHS = {
  running: ">", // gutter marker: running session (was U+25B8 "▸")
  inTab: "#", // gutter marker: open in a tab (was U+25AA "▪")
  unread: "\u2022", // bullet: unseen results (tabs-bar unreadMarker "small-dot")
  ellipsis: "...", // mid-line truncation marker (was U+2026 "…")
  open: "v", // sidebar disclosure, expanded (was U+25BC "▼")
  closed: ">", // sidebar disclosure, collapsed (was U+25B6 "▶")
  done: "=", // completed subagent session (running stays GLYPHS.running)
}

// Glyph precedence mirrors the native open dialog's gutter: ! permission,
// ? form/question, running (the native dialog animates it), open in a tab.
export function markerFor(flags = {}) {
  if (flags.attention) return "!"
  if (flags.question) return "?"
  if (flags.running) return GLYPHS.running
  if (flags.inTab) return GLYPHS.inTab
  return ""
}

/**
 * Unseen results: the native tabs-bar unread predicate (2.0.22 SessionTabs
 * `Ge`) -- the session went idle after the user last viewed it (`time.idle`
 * newer than `time.viewed`, or never viewed).  That is what puts the bullet
 * in the tabs bar; the switcher bullet reuses the same notion (and clears
 * the same way, when the TUI stamps `time.viewed`).
 */
export function hasUnseenResults(session) {
  const t = session?.time
  if (!t || t.idle === undefined || t.idle === null) return false
  return t.viewed === undefined || t.viewed === null || t.idle > t.viewed
}

/** Marked rows first, then most recently visited; ties fall back to updated. */
export function compareSessionRows(a, b) {
  if (a.marked !== b.marked) return a.marked ? -1 : 1
  if (b.visited !== a.visited) return b.visited - a.visited
  return b.updated - a.updated
}

/**
 * Build sorted switcher rows from Session.Info-like objects.
 * flags: Map<sessionID, {attention, question, running, inTab, unseen}>.
 * `unseen` falls back to hasUnseenResults(s) when the caller does not set it.
 */
export function buildSessionRows(sessions, { visits = {}, flags = new Map() } = {}) {
  return sessions
    .map((s) => {
      const f = flags.get(s.id) ?? {}
      const marker = markerFor(f)
      const directory = s.location?.directory ?? ""
      const title = s.title || s.id.slice(-6)
      const updated = s.time?.updated ?? 0
      return {
        id: s.id,
        title,
        directory,
        marker,
        marked: marker !== "",
        unseen: f.unseen ?? hasUnseenResults(s),
        visited: visits[s.id] ?? updated,
        updated,
        searchText: `${title} ${directory} ${s.id}`.toLowerCase(),
      }
    })
    .sort(compareSessionRows)
}

/**
 * Child (subagent) row title: 1-cell bullet gutter + space + a depth indent
 * (4 spaces at depth 1) + 2-cell marker field + title.  There is no pin
 * field: children cannot be pinned.  The gutter above the marker is as wide
 * as the parent's bullet/marker/pin gutter, so the marker sits under the
 * parent's title column (column 6 at depth 1) and the child's title follows
 * two columns right of the parent's title.  Titles start at a fixed column
 * for a given depth, so a parent row and its children form a readable tree.
 */
export function childRowTitle(unseen, marker, title, depth = 1) {
  return `${unseen ? GLYPHS.unread : " "} ${"  ".repeat(depth + 1)}${marker ? `${marker} ` : "  "}${title}`
}

/**
 * Build the switcher rows for one parent's direct children.
 * flags: Map<sessionID, {running, unseen}>; `running` selects the active
 * marker (GLYPHS.running) over the completed one (GLYPHS.done), and `unseen`
 * falls back to hasUnseenResults(child).  Rows whose parentID names a
 * different session are dropped, so a server response that ignores the
 * parentID filter cannot leak unrelated sessions into a parent's subtree.
 * Active children come first, then newest time.updated; the input array is
 * never mutated.
 */
export function buildChildSessionRows(children, { parent, flags = new Map() } = {}) {
  return (Array.isArray(children) ? children : [])
    .filter(
      (child) =>
        child &&
        typeof child === "object" &&
        typeof child.id === "string" &&
        (!child.parentID || child.parentID === parent?.id),
    )
    .map((child) => {
      const f = flags.get(child.id) ?? {}
      const title = child.title || child.id.slice(-6)
      const marker = f.running ? GLYPHS.running : GLYPHS.done
      return {
        id: child.id,
        title,
        parentID: child.parentID ?? parent?.id,
        depth: 1,
        marker,
        marked: marker !== "",
        unseen: f.unseen ?? hasUnseenResults(child),
        updated: child.time?.updated ?? 0,
        searchText: `${title} ${child.id} ${parent?.title ?? ""} subagent child`.toLowerCase(),
      }
    })
    .sort((a, b) => {
      const aActive = a.marker === GLYPHS.running
      const bActive = b.marker === GLYPHS.running
      if (aActive !== bActive) return aActive ? -1 : 1
      return b.updated - a.updated
    })
}

/**
 * Color for subagent (child-session) rows: the theme's semantic info color,
 * then the accent ramp, then muted text, then white.  The panel and the
 * switcher both use this so child rows read the same in either surface.
 */
export function subagentColorOf(theme) {
  return (
    theme?.text?.feedback?.info?.base ??
    theme?.hue?.accent?.[300] ??
    theme?.text?.muted ??
    "white"
  )
}

/** Case-insensitive substring match; an empty query matches everything. */
export function matchesQuery(searchText, query) {
  const needle = String(query ?? "").trim().toLowerCase()
  return needle === "" || String(searchText ?? "").toLowerCase().includes(needle)
}

/** Compact age label: "now", "42m", "5h", "3d", "2mo", "1y". */
export function relTime(now, ts) {
  const min = Math.floor((now - ts) / 60000)
  if (min < 1) return "now"
  if (min < 60) return `${min}m`
  const hours = Math.floor(min / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months}mo`
  return `${Math.floor(months / 12)}y`
}

/** "~", "~/projects/app", or the absolute path when outside home. */
export function homeRelative(path, home) {
  if (!path) return ""
  if (!home) return path
  if (path === home) return "~"
  const prefix = home.endsWith("/") ? home : `${home}/`
  return path.startsWith(prefix) ? `~/${path.slice(prefix.length)}` : path
}

/** Middle-ellipsis, like the TUI's own row truncator: keep the head and tail
 * ("projects/app/...essions"), return the text untouched when it fits.  The
 * marker is GLYPHS.ellipsis ("..."); a max too small for it degrades to its
 * own prefix (".", ".."). */
export function midTruncate(text, max) {
  const s = String(text ?? "")
  const ell = GLYPHS.ellipsis
  if (max <= 0) return ""
  if (s.length <= max) return s
  if (max <= ell.length) return ell.slice(0, max)
  const head = Math.ceil((max - ell.length) / 2)
  const tail = Math.floor((max - ell.length) / 2)
  // NB tail can be 0 at max === ell.length + 1; s.slice(-0) is the WHOLE
  // string, so guard it.
  return `${s.slice(0, head)}${ell}${tail > 0 ? s.slice(-tail) : ""}`
}

/** Nearest ancestor of `directory` (itself included) accepted by `isRepoRoot`
 * \u2014 the git work-tree root.  The predicate is injected so this stays pure;
 * returns null outside any repository. */
export function findRepoRoot(directory, isRepoRoot) {
  let dir = String(directory ?? "")
  for (;;) {
    if (!dir || dir === "/") return null
    if (isRepoRoot(dir)) return dir
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/** "projects/app/.../pinned-sessions" — repository name plus the path inside it,
 * middle-truncated to `max` columns.  "" outside a repository. */
export function repoLabel(root, directory, max = 20) {
  if (!root) return ""
  const rel = relative(root, directory ?? root)
  const label = rel && rel !== "." ? `${basename(root)}/${rel}` : basename(root)
  return midTruncate(label, max)
}

/** Width of the repository column in the switcher's right-hand info grid. */
export const REPO_W = 18

/** Right-hand switcher column as a fixed-width grid, so the column starts
 * line up on every row: `v`-age (4 cols, age right-aligned), `u`-age (4 cols),
 * repository (REPO_W cols), two spaces between fields.  Total width is always
 * 4+2+4+2+REPO_W = 30, whatever the ages or the repository length.  Missing
 * data renders as "-" (untracked visits, projects), keeping the grid intact
 * instead of dropping out of a join like the old format did.  Examples:
 * "v 5m  u 2h  app/py" and "v  -  u 3d  gc" (both padded to 30). */
export function footerInfo(now, visited, updated, tracked, repo) {
  const v = tracked && Number(visited) > 0 ? relTime(now, visited) : "-"
  const u = Number(updated) > 0 ? relTime(now, updated) : "-"
  const where = midTruncate(String(repo ?? ""), REPO_W).padEnd(REPO_W)
  return `v${v.padStart(3)}  u${u.padStart(3)}  ${where}`
}

/** Should this session carry the `•` bullet?  The manual ctrl+1 flag ORs with
 * the native "results landed since you last looked" predicate, so a flag
 * lights the bullet even on a session whose time fields say "seen". */
export function rowUnseen(isFlagged, session) {
  return Boolean(isFlagged || hasUnseenResults(session))
}

/**
 * Next `time` record for a manual unseen poke (the tabs-bar bullet derives
 * from these fields).  Type-agnostic on purpose: `time.idle`/`time.viewed`
 * may be DateTime objects rather than numbers, so never build comparison
 * values arithmetically.
 *  - on:  drop `viewed` entirely -- "never viewed" reads as unseen without
 *         any comparison -- forging `idle = Date.now()` only when idle is
 *         missing (the predicate needs a defined idle).
 *  - off: `viewed = idle` verbatim -- identical values make `idle > viewed`
 *         false whatever the value type.
 */
export function unseenPokeTime(time, on) {
  const t = { ...(time ?? {}) }
  if (on) {
    delete t.viewed
    if (t.idle === undefined || t.idle === null) t.idle = Date.now()
  } else {
    t.viewed = t.idle ?? Date.now()
  }
  return t
}

/** Switcher row title: 1-cell bullet gutter + 2-cell marker field + 2-cell
 * pin field + title, so titles start at the same column with or without
 * bullet, marker or pin. */
export function rowTitle(unseen, marker, title, pinned = false) {
  return `${unseen ? GLYPHS.unread : " "} ${marker ? `${marker} ` : "  "}${pinned ? "F " : "  "}${title}`
}

// Session.Info from a session.* event. Builds differ in whether the payload is
// nested under data, properties, or a sync envelope; never treat event.id as a
// session id because it belongs to the event itself.
export function sessionInfoFromEvent(event) {
  // session.renamed carries { sessionID, title } under data (no time, no info).
  if (event?.type === "session.renamed" || event?.details?.type === "session.renamed") {
    const data = event?.data ?? event?.details?.data
    if (data && typeof data.sessionID === "string" && typeof data.title === "string") {
      return { id: data.sessionID, title: data.title }
    }
  }
  const nested = [
    event?.details?.data?.info,
    event?.details?.info,
    event?.data?.syncEvent?.data?.info,
    event?.syncEvent?.data?.info,
    event?.data?.info,
    event?.properties?.info,
    event?.info,
  ]
  for (const info of nested) {
    if (info && typeof info === "object") return info
  }
  const payloads = [
    event?.details?.data,
    event?.details,
    event?.data?.syncEvent?.data,
    event?.syncEvent?.data,
    event?.data,
    event?.properties,
    event,
  ]
  for (const payload of payloads) {
    if (payload && typeof payload === "object" && payload.time !== undefined) return payload
  }
  return undefined
}

export function sessionIDFromEvent(event, info = sessionInfoFromEvent(event)) {
  return (
    event?.details?.data?.sessionID ??
    event?.details?.sessionID ??
    event?.data?.syncEvent?.data?.sessionID ??
    event?.syncEvent?.data?.sessionID ??
    event?.data?.sessionID ??
    event?.properties?.sessionID ??
    event?.sessionID ??
    info?.sessionID ??
    info?.id
  )
}

export function eventNameFromEvent(event) {
  return event?.details?.type ?? event?.syncEvent?.type ?? event?.data?.syncEvent?.type ?? event?.type
}

// --- Full-text session search ---------------------------------------------
//
// The API has no message-search endpoint, so the TUI pages every session's
// messages into memory and runs the pattern locally.  These helpers are pure
// and framework-free: extraction per message, pattern compilation, matching,
// and snippet rendering.  The caps keep a pathological tool output from
// dominating both the index and the dialog.
export const SEARCH_PART_CAP = 16 * 1024
export const SEARCH_SESSION_CAP = 512 * 1024
export const SEARCH_SAMPLES_PER_SESSION = 5
export const SEARCH_MATCHED_SESSIONS = 100
export const SEARCH_ROWS_CAP = 500
export const SEARCH_MATCH_CAP = 10000
export const SEARCH_SNIPPET_CONTEXT = 48
export const SEARCH_SNIPPET_MAX = 240

/** Compile a user-typed word/regex.  Case-insensitive; empty is not an error.
 * Returns { regex, error, empty } so the caller can render a hint or the
 * engine's own error text without throwing. */
export function compileSearchPattern(query) {
  const text = typeof query === "string" ? query : ""
  if (!text) return { regex: null, error: null, empty: true }
  try {
    return { regex: new RegExp(text, "gi"), error: null, empty: false }
  } catch (e) {
    return { regex: null, error: e instanceof Error ? e.message : String(e), empty: false }
  }
}

function searchPushSegment(out, role, text, partCap) {
  if (typeof text !== "string" || !text.trim()) return
  const value = text.length > partCap ? `${text.slice(0, partCap)}\n[truncated]` : text
  out.push({ role: role || "text", text: value })
}

function searchInputText(input) {
  if (input == null) return ""
  if (typeof input === "string") return input
  try {
    return JSON.stringify(input)
  } catch {
    return ""
  }
}

function searchErrorText(error) {
  if (error == null) return ""
  if (typeof error === "string") return error
  if (typeof error.message === "string") return error.message
  if (typeof error.data === "string") return error.data
  if (typeof error.name === "string") return error.name
  if (error.response && typeof error.response.body === "string") return error.response.body
  return searchInputText(error)
}

function searchPartText(part, out, partCap) {
  if (!part || typeof part !== "object") return
  const type = typeof part.type === "string" ? part.type : ""
  if (type === "tool") {
    const name = typeof part.name === "string" && part.name ? part.name : "tool"
    const state = part.state && typeof part.state === "object" ? part.state : {}
    const input = searchInputText(state.input)
    searchPushSegment(out, `tool:${name}`, input ? `${name} ${input}` : name, partCap)
    for (const content of Array.isArray(state.content) ? state.content : []) {
      if (content?.type === "text" && typeof content.text === "string") {
        searchPushSegment(out, `tool:${name}`, content.text, partCap)
      } else if (content?.type === "file" && typeof content.uri === "string") {
        searchPushSegment(out, `tool:${name}`, `${content.uri} ${content.name ?? ""}`, partCap)
      }
    }
    if (typeof state.output === "string") {
      searchPushSegment(out, `tool:${name}`, state.output, partCap)
    }
    if (state.status === "error") {
      searchPushSegment(out, `tool:${name} error`, searchErrorText(state.error), partCap)
    }
    return
  }
  const text = part.text ?? part.thinking ?? part.reasoning ?? part.content
  if (typeof text !== "string") return
  const role = type === "reasoning" ? "thinking" : type === "text" ? "assistant" : type || "assistant"
  searchPushSegment(out, role, text, partCap)
}

/**
 * Flatten one session message into searchable { role, text } segments.
 * Covers the v2 shapes (flat user/system/synthetic/skill text, assistant
 * content parts, tool input/output, shell command/output, compaction summary)
 * plus older { info, parts } records.  Attachment base64 is never indexed.
 */
export function extractMessageSegments(message, { partCap = SEARCH_PART_CAP } = {}) {
  const out = []
  if (!message || typeof message !== "object") return out
  const info = message.info && typeof message.info === "object" ? message.info : null
  const base = info ?? message
  const role =
    (typeof base.type === "string" && base.type) ||
    (typeof base.role === "string" && base.role) ||
    (typeof message.type === "string" && message.type) ||
    "message"

  if (typeof base.text === "string" && base.text.trim()) {
    searchPushSegment(out, role, base.text, partCap)
  }
  if (typeof base.command === "string" && base.command.trim()) {
    searchPushSegment(out, "shell", base.command, partCap)
    const output = typeof base.output === "string" ? base.output : base.output?.output
    if (typeof output === "string") searchPushSegment(out, "shell", output, partCap)
  }
  if (typeof base.summary === "string" && base.summary.trim()) {
    searchPushSegment(out, "summary", base.summary, partCap)
  }
  if (base.error) searchPushSegment(out, "error", searchErrorText(base.error), partCap)

  for (const file of Array.isArray(base.files) ? base.files : []) {
    const text = [file?.name, file?.description].filter((v) => typeof v === "string").join(" ")
    if (text) searchPushSegment(out, "attachment", text, partCap)
  }
  for (const agent of Array.isArray(base.agents) ? base.agents : []) {
    if (typeof agent?.name === "string") searchPushSegment(out, "attachment", agent.name, partCap)
  }
  for (const skill of Array.isArray(base.skills) ? base.skills : []) {
    const text = [skill?.name, skill?.text].filter((v) => typeof v === "string").join(" ")
    if (text) searchPushSegment(out, "attachment", text, partCap)
  }

  const parts = Array.isArray(base.content)
    ? base.content
    : Array.isArray(base.parts)
      ? base.parts
      : Array.isArray(message.parts)
        ? message.parts
        : Array.isArray(message.content)
          ? message.content
          : []
  for (const part of parts) searchPartText(part, out, partCap)
  return out
}

/** One-line excerpt around a match, with ellipses when clipped.  `index` and
 * `length` come from the match on the ORIGINAL text; whitespace is collapsed
 * only after slicing so offsets stay valid. */
export function searchSnippet(
  text,
  index,
  length,
  context = SEARCH_SNIPPET_CONTEXT,
  max = SEARCH_SNIPPET_MAX,
) {
  const source = typeof text === "string" ? text : ""
  const at = Math.max(0, Math.min(source.length, Number(index) || 0))
  const span = Math.max(0, Number(length) || 0)
  const start = Math.max(0, at - Math.max(0, context))
  const end = Math.min(source.length, at + span + Math.max(0, context))
  let out = source.slice(start, end).replace(/\s+/g, " ").trim()
  if (!out) out = source.slice(at, at + span).replace(/\s+/g, " ").trim()
  if (out.length > max) out = `${out.slice(0, Math.max(0, max - 1))}…`
  if (start > 0) out = `…${out}`
  if (end < source.length) out = `${out}…`
  return out
}

/** Header text for a session group in the search dialog. */
export function searchGroupTitle(label) {
  const text = String(label ?? "").replace(/\s+/g, " ").trim() || "Untitled session"
  return `── ${text} ──`
}

/** Width of the right-aligned role column in the search dialog. */
export const SEARCH_ROLE_WIDTH = 14

/** Short uppercase name for the origin of a transcript excerpt. */
export function searchRoleLabel(role) {
  const value = String(role || "text")
  if (value === "attachment") return "FILE"
  return value.toUpperCase()
}

/** Color for the role column; label colors stay readable on the dialog. */
export function searchRoleColor(role) {
  const value = String(role || "")
  if (value === "user") return "#58a6ff"
  if (value === "assistant") return "#3fb950"
  if (value === "thinking") return "#d29922"
  if (value.startsWith("tool:")) return "#f0883e"
  if (value === "shell") return "#bc8cff"
  if (value === "attachment" || value === "file") return "#39c5cf"
  if (value === "summary") return "#8b949e"
  if (value === "error") return "#f85149"
  return "#8b949e"
}

/**
 * Match a compiled query against corpus entries.  Returns one hit per session
 * with the total count and up to maxSamplesPerSession excerpts.  Sessions are
 * ranked by match count, then recency, then title.  Row counts are bounded by
 * maxSamplesPerSession/maxSessions; the caller adds the "more" rows.
 */
export function searchCorpus(entries, query, options = {}) {
  const {
    maxSamplesPerSession = SEARCH_SAMPLES_PER_SESSION,
    maxSessions = SEARCH_MATCHED_SESSIONS,
    snippetContext = SEARCH_SNIPPET_CONTEXT,
    snippetMax = SEARCH_SNIPPET_MAX,
    matchCap = SEARCH_MATCH_CAP,
  } = options
  const compiled = compileSearchPattern(query)
  const empty = compiled.empty
  if (empty || compiled.error) {
    return {
      sessions: [],
      totalMatches: 0,
      matchedSessions: 0,
      truncatedSessions: false,
      truncatedMatches: false,
      error: compiled.error,
      empty,
    }
  }
  const hits = []
  for (const entry of entries ?? []) {
    if (!entry?.id || !Array.isArray(entry.segments)) continue
    let count = 0
    const samples = []
    let sampledAll = true
    for (const segment of entry.segments) {
      if (typeof segment?.text !== "string" || !segment.text) continue
      const regex = new RegExp(compiled.regex.source, compiled.regex.flags)
      let match
      while ((match = regex.exec(segment.text)) != null) {
        count++
        if (samples.length < maxSamplesPerSession) {
          samples.push({
            role: segment.role || "text",
            snippet: searchSnippet(
              segment.text,
              match.index,
              match[0].length,
              snippetContext,
              snippetMax,
            ),
          })
        } else {
          sampledAll = false
        }
        if (count >= matchCap) {
          sampledAll = false
          break
        }
        // A zero-width match would otherwise leave lastIndex unchanged and
        // spin forever (e.g. the pattern "^" or "(?=foo)").
        if (match[0].length === 0) {
          regex.lastIndex++
          if (regex.lastIndex > segment.text.length) break
        }
      }
      if (count >= matchCap) break
    }
    if (count > 0) {
      hits.push({
        id: entry.id,
        title: entry.title ?? "",
        updated: entry.updated ?? 0,
        count,
        samples,
        truncated: !sampledAll,
      })
    }
  }
  hits.sort(
    (a, b) =>
      b.count - a.count ||
      (b.updated ?? 0) - (a.updated ?? 0) ||
      String(a.title).localeCompare(String(b.title)),
  )
  const totalMatches = hits.reduce((sum, hit) => sum + hit.count, 0)
  const sessions = hits.slice(0, maxSessions)
  return {
    sessions,
    totalMatches,
    matchedSessions: hits.length,
    truncatedSessions: hits.length > sessions.length,
    truncatedMatches: hits.some((hit) => hit.truncated),
    error: null,
    empty: false,
  }
}
