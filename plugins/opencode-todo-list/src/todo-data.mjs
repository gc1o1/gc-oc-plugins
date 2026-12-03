// Pure todo parsing and formatting helpers. The TUI imports this module and
// tests exercise it without an OpenCode host.

export const STATUS_ORDER = ["in_progress", "pending", "completed", "cancelled"]

export function normalizeStatus(value) {
  const raw = String(value ?? "").toLowerCase().replace(/[-\s]+/g, "_")
  if (raw === "in_progress" || raw === "inprogress" || raw === "active" || raw === "doing" || raw === "started") return "in_progress"
  if (raw === "completed" || raw === "complete" || raw === "done" || raw === "finished") return "completed"
  if (raw === "cancelled" || raw === "canceled" || raw === "abandoned" || raw === "skipped") return "cancelled"
  return "pending"
}

export function normalizePriority(value) {
  const raw = String(value ?? "").toLowerCase()
  if (raw === "high" || raw === "urgent" || raw === "critical" || raw === "p1" || raw === "1") return "high"
  if (raw === "low" || raw === "minor" || raw === "p3" || raw === "3") return "low"
  return "medium"
}

export function normalizeTodo(item) {
  if (!item || typeof item !== "object") return null
  const content = String(item.content ?? item.task ?? item.title ?? item.text ?? "").replace(/\s+/g, " ").trim()
  if (!content) return null
  return {
    content,
    status: normalizeStatus(item.status),
    priority: normalizePriority(item.priority),
  }
}

export function messageParts(message) {
  const parts = message?.parts ?? message?.info?.parts ?? message?.content ?? []
  return Array.isArray(parts) ? parts.filter((part) => part && typeof part === "object") : []
}

export function todoListFromPart(part) {
  if (!part || (part.type !== "tool" && part.type !== "tool-invocation")) return null
  const tool = part.tool ?? part.name ?? part.toolName
  if (tool !== "todowrite" && tool !== "todo") return null
  const state = part.state && typeof part.state === "object" ? part.state : {}
  const input = state.input ?? part.input ?? {}
  let list = input.todos ?? input.items ?? state.metadata?.todos ?? state.metadata?.items
  if (typeof list === "string") {
    try { list = JSON.parse(list) } catch { list = null }
  }
  if (!Array.isArray(list)) return null
  return list.map(normalizeTodo).filter(Boolean)
}

export function partTime(part) {
  const state = part?.state && typeof part.state === "object" ? part.state : {}
  const value =
    state.time?.end ??
    state.time?.start ??
    part?.time?.end ??
    part?.time?.start ??
    part?.time_created ??
    part?.timeCreated
  if (value === undefined || value === null || value === "") return null
  const time = Number(value)
  return Number.isFinite(time) ? time : null
}

export function todoSignature(todos) {
  return todos.map((todo) => `${todo.content}\u0000${todo.priority}`).join("\u0001")
}

// Walk messages once. Consecutive todowrite calls with the same item set are
// one snapshot (their statuses may differ); the latest call wins.
//
// Native V2 renders only messages before session.revert.messageID; the
// reverted message and everything after it are undone. An unknown revert id
// means "no cutoff", matching the native view.
export function todoCutoff(messages, revertMessageID) {
  const rows = Array.isArray(messages) ? messages : []
  let cutoff = rows.length - 1
  if (revertMessageID) {
    const id = typeof revertMessageID === "string" ? revertMessageID : revertMessageID.messageID ?? revertMessageID.messageId ?? revertMessageID.id
    if (id) {
      const index = rows.findIndex((message) => String(message?.id ?? message?.info?.id ?? message?.messageID ?? message?.info?.messageID ?? "") === String(id))
      if (index >= 0) cutoff = index - 1
    }
  }
  return { rows, cutoff }
}

export function todoSnapshots(messages, revertMessageID) {
  const { rows, cutoff } = todoCutoff(messages, revertMessageID)
  const snapshots = []
  for (let i = 0; i <= cutoff; i += 1) {
    for (const part of messageParts(rows[i])) {
      const todos = todoListFromPart(part)
      if (!todos) continue
      const signature = todoSignature(todos)
      const time = partTime(part)
      const last = snapshots[snapshots.length - 1]
      if (last && last.signature === signature) {
        last.todos = todos
        last.time = time
        last.done = countDone(todos)
        last.messageIndex = i
      } else {
        snapshots.push({
          id: part.id ?? `${i}:${snapshots.length}`,
          signature,
          time,
          todos,
          done: countDone(todos),
          messageIndex: i,
        })
      }
    }
  }
  return { snapshots, current: snapshots.length ? snapshots[snapshots.length - 1] : null }
}

export function todoFromMessages(messages, revertMessageID) {
  return todoSnapshots(messages, revertMessageID)
}

export function countDone(todos) {
  return todos.filter((todo) => todo.status === "completed").length
}

export function todoProgress(todos) {
  const list = Array.isArray(todos) ? todos : []
  const done = list.filter((todo) => todo.status === "completed").length
  const cancelled = list.filter((todo) => todo.status === "cancelled").length
  const inProgress = list.filter((todo) => todo.status === "in_progress").length
  const pending = list.filter((todo) => todo.status === "pending").length
  const total = list.length
  const counted = Math.max(0, total - cancelled)
  return {
    total,
    done,
    cancelled,
    inProgress,
    pending,
    remaining: inProgress + pending,
    percent: counted === 0 ? (total === 0 ? 0 : 100) : Math.round((done / counted) * 100),
  }
}

export function todoGroups(todos, hideCompleted = false) {
  const list = Array.isArray(todos) ? todos : []
  const groups = []
  for (const status of STATUS_ORDER) {
    if (hideCompleted && status === "completed") continue
    const items = list.filter((todo) => todo.status === status)
    if (items.length) groups.push({ status, items })
  }
  return groups
}

export function orderedTodos(todos, hideCompleted = false) {
  const list = Array.isArray(todos) ? todos : []
  return list.filter((todo) => !hideCompleted || todo.status !== "completed")
}

/** Native V2 todo markers, identical to the built-in TUI: pending `[ ]`,
 *  in_progress `[•]`, completed `[✓]`, cancelled `[-]`. `ascii=true` exposes
 *  the native fallbacks `[>]` and `[x]`; the rendered UI uses the glyph forms.
 *  Cancelled stays `[-]` in both modes, matching the native helper. */
export function todoMarker(status, ascii = false) {
  if (status === "completed") return ascii ? "[x]" : "[\u2713]"
  if (status === "in_progress") return ascii ? "[>]" : "[\u2022]"
  if (status === "cancelled") return "[-]"
  return "[ ]"
}

/** One sidebar row. Pending items keep the empty native marker; no item is
 *  promoted to in-progress by position or by being first in the list.
 *
 *  The first cell is a fixed hover gutter: a space when idle, `▸` when the
 *  row is hovered. It must stay exactly one cell wide. `truncateCells` folds
 *  whitespace runs into one space, so a two-space idle gutter would render as
 *  one cell and the marker would jump one column right as soon as the arrow
 *  appeared. */
export function sidebarRowText(todo, hovered = false) {
  const gutter = hovered ? "\u25b8" : " "
  return `${gutter}${todoMarker(todo?.status)} ${priorityMark(todo?.priority)}${todo?.content ?? ""}`
}

/** The ordered rows that fit the sidebar, plus the overflow count. */
export function sidebarRows(todos, maxItems) {
  const list = orderedTodos(todos, false)
  const limit = Math.max(0, Math.floor(Number(maxItems) || 0))
  return { rows: list.slice(0, limit), overflow: Math.max(0, list.length - limit) }
}

// Identity deliberately ignores mutable status and priority. Duplicate texts
// are distinguished by their occurrence in the current list.
export function sidebarIdentities(todos) {
  const seen = new Map()
  return todos.map((todo) => {
    const content = String(todo?.content ?? "")
    const occurrence = seen.get(content) ?? 0
    seen.set(content, occurrence + 1)
    return JSON.stringify([content, occurrence])
  })
}

export function createSidebarCollapseState(maxSessions = 20) {
  const sessions = new Map()
  function session(id) {
    let value = sessions.get(id)
    if (!value) value = new Set()
    sessions.delete(id)
    sessions.set(id, value)
    while (sessions.size > Math.max(1, maxSessions)) sessions.delete(sessions.keys().next().value)
    return value
  }
  return {
    reconcile(id, identities) {
      const value = session(id)
      const current = new Set(identities)
      for (const key of value) if (!current.has(key)) value.delete(key)
    },
    has(id, key) { return sessions.get(id)?.has(key) === true },
    toggle(id, key) {
      const value = session(id)
      if (value.has(key)) value.delete(key)
      else value.add(key)
    },
  }
}

export function sidebarItemLines(todo, width, collapsed = false, hovered = false, widthMethod = "unicode") {
  const limit = Math.max(1, Math.floor(Number(width) || 1))
  if (collapsed) return [truncateCells(sidebarRowText(todo, hovered), limit, widthMethod)]
  const prefix = `${hovered ? "▸" : " "}${todoMarker(todo?.status)} ${priorityMark(todo?.priority)}`
  const prefixWidth = cellWidth(prefix, widthMethod)
  // At tiny widths, use the full subsequent rows rather than leaving no room
  // for content. The marker itself is clipped only when it cannot fit.
  if (prefixWidth >= limit) {
    return [truncateCells(prefix, limit, widthMethod), ...wrapCells(todo?.content, limit, widthMethod)]
  }
  const lines = wrapCells(todo?.content, limit - prefixWidth, widthMethod)
  return lines.map((line, index) => (index ? " ".repeat(prefixWidth) : prefix) + line)
}

function clockTime(ms) {
  if (ms === undefined || ms === null || ms === "") return null
  const value = Number(ms)
  if (!Number.isFinite(value)) return null
  return Number.isNaN(new Date(value).getTime()) ? null : value
}

export function coarseClock(ms) {
  const value = clockTime(ms)
  if (value === null) return ""
  const date = new Date(value)
  const pad = (n) => String(n).padStart(2, "0")
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function dayClock(ms) {
  const value = clockTime(ms)
  if (value === null) return ""
  const date = new Date(value)
  const pad = (n) => String(n).padStart(2, "0")
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })
function graphemes(text) {
  return Array.from(graphemeSegmenter.segment(String(text)), (part) => part.segment)
}

function codepointWidth(char) {
    const code = char.codePointAt(0)
    if (/\p{Mark}|\p{Cf}/u.test(char)) return 0
    const wide =
      code >= 0x1100 &&
      (code <= 0x115f ||
        code === 0x2329 ||
        code === 0x232a ||
        (code >= 0x2e80 && code <= 0xa4cf) ||
        (code >= 0xac00 && code <= 0xd7a3) ||
        (code >= 0xf900 && code <= 0xfaff) ||
        (code >= 0xfe30 && code <= 0xfe6f) ||
        (code >= 0xff00 && code <= 0xff60) ||
        (code >= 0xffe0 && code <= 0xffe6) ||
        (code >= 0x1f300 && code <= 0x1f64f) ||
        (code >= 0x1f900 && code <= 0x1f9ff) ||
        // Regional indicators already add up to two cells as a flag pair.
        (!(code >= 0x1f1e6 && code <= 0x1f1ff) && /\p{Emoji_Presentation}/u.test(char)) ||
        (code >= 0x20000 && code <= 0x3fffd))
    return wide ? 2 : 1
}

function graphemeWidth(cluster, widthMethod) {
  const widths = Array.from(cluster, codepointWidth)
  const sum = widths.reduce((total, value) => total + value, 0)
  if (widthMethod === "wcwidth") return sum
  // Unicode mode displays joined emoji, flags, modifiers and combining marks
  // as one cluster. VS16 and keycaps request emoji presentation.
  if (sum && (cluster.includes("\ufe0f") || cluster.includes("\u20e3") || /\p{Emoji_Modifier}/u.test(cluster) ||
      (cluster.includes("\u200d") && /\p{Extended_Pictographic}/u.test(cluster)) ||
      (cluster.match(/\p{Regional_Indicator}/gu)?.length ?? 0) >= 2)) return 2
  if (/\p{Script=Hangul}/u.test(cluster)) return Math.max(0, ...widths)
  return sum
}

export function cellWidth(text, widthMethod = "unicode") {
  let width = 0
  for (const cluster of graphemes(text)) {
    width += graphemeWidth(cluster, widthMethod)
  }
  return width
}

export function truncateCells(text, width, widthMethod = "unicode") {
  const value = String(text ?? "").replace(/\s+/g, " ")
  const limit = Math.max(0, Math.floor(Number(width) || 0))
  if (limit === 0) return ""
  if (cellWidth(value, widthMethod) <= limit) return value
  if (limit === 1) return "\u2026"
  let out = ""
  let used = 0
  for (const char of graphemes(value)) {
    const w = graphemeWidth(char, widthMethod)
    if (used + w > limit - 1) break
    out += char
    used += w
  }
  return out + "\u2026"
}

export function wrapCells(text, width, widthMethod = "unicode") {
  const limit = Math.max(1, Math.floor(Number(width) || 1))
  const words = String(text ?? "").replace(/\s+/g, " ").trim().split(" ").filter(Boolean)
  const lines = []
  let line = ""

  // Split an oversized word into limit-sized cell chunks, push all complete
  // chunks and leave the remaining tail (if any) in `line`.
  const addLongWord = (word) => {
    let rest = word
    while (cellWidth(rest, widthMethod) > limit) {
      let chunk = ""
      for (const char of graphemes(rest)) {
        if (chunk && cellWidth(chunk + char, widthMethod) > limit) break
        // A double-width glyph cannot fit a one-cell pane. Emit it alone
        // rather than looping without consuming it; the full text is more
        // important than replacing it.
        if (!chunk && cellWidth(char, widthMethod) > limit) {
          chunk = char
          break
        }
        chunk += char
      }
      // Defensive fallback: always consume at least one character.
      if (!chunk) chunk = graphemes(rest)[0] ?? ""
      if (!chunk) break
      lines.push(chunk)
      rest = rest.slice(chunk.length)
    }
    line = rest
  }

  for (const word of words) {
    if (!line) {
      if (cellWidth(word, widthMethod) <= limit) line = word
      else addLongWord(word)
      continue
    }
    const next = `${line} ${word}`
    if (cellWidth(next, widthMethod) <= limit) {
      line = next
      continue
    }
    lines.push(line)
    line = ""
    if (cellWidth(word, widthMethod) <= limit) line = word
    else addLongWord(word)
  }
  if (line) lines.push(line)
  return lines.length ? lines : [""]
}

export function progressBar(percent, width) {
  const cells = Math.max(1, Math.floor(Number(width) || 1))
  const clamped = Math.max(0, Math.min(100, Number(percent) || 0))
  const filled = Math.round((clamped / 100) * cells)
  return "\u2588".repeat(filled) + "\u2591".repeat(cells - filled)
}

export function priorityMark(priority) {
  if (priority === "high") return "!"
  if (priority === "low") return "\u00b7"
  return ""
}
