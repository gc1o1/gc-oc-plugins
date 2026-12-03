// timeline/shared.js — pure helpers shared by the server half (index.js),
// the TUI half (tui.js), and the unit tests.  No TUI/server runtime imports;
// everything here is plain JS.
//
// Input: the v2 session message stream (see the companion TUI's docs/
// V2-CONTRACTS.md): flat wire records ({id, type: "user"|"assistant"|"idle",
// time: {created, ...}, text | content: [...]}) and the older {info, parts}
// wrapper.  Output: the task timeline the companion TUI's /timeline view
// shows — task windows with LLM request lanes (dotted to first token, T0),
// thought/answer/tool phases, tool rows and unattributed time — rendered as
// plain rows for the /btw-style dialog.
//
// Request lanes here are derived from the transcript: one assistant message
// is one LLM request, its T0 is the first recorded content start, and its
// phases are its content items.  User waits (permission/question waits) are
// live-signal facts the transcript does not record, so they are omitted.
//
// Geometry and duration helpers are adapted from
// the companion TUI's timeline module, fmtCost from
// the companion TUI's stats module (those are inspiration
// sources and are never modified).  Message accessors follow
// msg-summary/shared.js.

// ---- the RPC contract ------------------------------------------------------
// Defined inline: neither runtime resolves a @opencode/plugin/rpc import here,
// so this literal IS the definition and ctx.rpc.register / context.client.rpc
// do the runtime work around it.
export const TimelineRpc = {
  id: "tline",
  methods: {
    render: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          width: { type: "number" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          rows: {
            type: "array",
            items: {
              type: "object",
              properties: {
                text: { type: "string" },
                tone: { type: "string" },
              },
              required: ["text", "tone"],
            },
          },
          generatedAt: { type: "number" },
          live: { type: "boolean" },
          tasks: { type: "number" },
        },
        required: ["rows"],
      },
      errors: {
        no_session: { description: "no sessionID given" },
        fetch_failed: { description: "could not load the session messages" },
      },
    },
  },
  events: {},
}

// Row tones the TUI maps onto theme colors.
export const ROW_TONES = ["title", "accent", "info", "ok", "warn", "error", "muted", "base"]

export const DEFAULT_WIDTH = 100

// The panel width is a TUI fact; the server clamps it so one bogus value
// cannot build absurd bars.  The high bound is generous on purpose: the bars
// should span the whole terminal, not a fixed-width slice of it.
export function clampWidth(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(36, Math.min(512, Math.round(n))) : DEFAULT_WIDTH
}

// ---- message accessors (shape coverage follows msg-summary/shared.js) -------

// Message id across OpenCode message shapes: flat {id, ...} or the
// {info: {...}, parts: [...]} wrapper.
export function messageID(msg) {
  return msg?.id ?? msg?.info?.id ?? msg?.messageID ?? msg?.info?.messageID
}

// Role across message shapes: `type` for the flattened v2 wire shape
// ({type: "user"|"assistant"|"idle"|"compaction", ...}) and info.role for the
// older wrapper.
export function messageRole(msg) {
  return msg?.type ?? msg?.role ?? msg?.info?.role ?? ""
}

// Extract the human text of one message (same shapes as msg-summary):
//   user      {type: "user", text, ...}
//   assistant {type: "assistant", content: [{type: "text", text}, ...]}
//   older     {info: {role}, parts: [...]}  (and content/parts hybrids)
export function messageText(msg) {
  if (!msg) return ""
  if (typeof msg.text === "string" && msg.text.trim()) return msg.text
  const parts = msg.parts ?? msg.info?.parts ?? msg.content ?? []
  const chunks = []
  for (const part of Array.isArray(parts) ? parts : []) {
    if (typeof part === "string") chunks.push(part)
    else if (part?.type === "text" && typeof part.text === "string") chunks.push(part.text)
  }
  return chunks.join("\n").trim()
}

// The message list out of any ctx.session.context-style payload: a bare
// array, {messages: [...]}, or a {data: ...} envelope of either.
export function extractMessages(payload) {
  const d = payload?.data ?? payload
  if (Array.isArray(d)) return d
  if (Array.isArray(d?.messages)) return d.messages
  if (Array.isArray(payload?.messages)) return payload.messages
  return []
}

// ---- time extraction -------------------------------------------------------

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

// First finite timestamp among several shape-dependent candidates.
function firstTime(...values) {
  for (const value of values) {
    const n = num(value)
    if (n != null) return n
  }
  return null
}

function modelLabel(model) {
  if (!model) return null
  if (typeof model === "string") return model
  return model.modelID ?? model.id ?? null
}

// Content items across shapes: flat wire `content`, normalized `parts`, or
// the older wrapper's parts.  Strings and junk are dropped.
function contentItems(msg) {
  const list = msg?.content ?? msg?.parts ?? msg?.info?.parts ?? []
  return Array.isArray(list) ? list.filter((part) => part && typeof part === "object") : []
}

// Timeline kind of one content item.  "task" tool calls are subagent work
// (the companion TUI's timelineActions); a v1 "agent" part is subagent
// output.
function itemKind(item, role) {
  if (item.type === "reasoning") return "thoughts"
  if (item.type === "text") return role === "system" ? "system" : "agent"
  if (item.type === "tool") return (item.tool ?? item.name) === "task" ? "subagent" : "tools"
  if (item.type === "agent") return "subagent"
  return null
}

/**
 * Normalize raw messages into timeline entries:
 *   {id, role, created, completed, streamed, complete, live, text,
 *    cost, tokensIn, tokensOut, model, agent,
 *    items: [{kind, tool, text, error, rawStart, rawEnd, start, end, live}]}
 *
 * Item times accept wire content times ({created, completed} or {ran,
 * created, completed}) and the normalized {start, end} / state.time shapes.
 * A missing part interval is an event at the message time, not an entire
 * message-long span (the companion TUI's timeline module timelineActionTimes
 * semantics); rawStart/rawEnd keep what was actually recorded so unmeasured
 * phases stay unmeasured.
 */
export function normalizeMessages(messages, now = Date.now()) {
  const out = []
  for (const msg of messages ?? []) {
    if (!msg || typeof msg !== "object") continue
    const role = messageRole(msg)
    if (!role) continue
    const created = firstTime(msg.time?.created, msg.info?.time?.created, msg.createdTs, msg.ts)
    const completed = firstTime(msg.time?.completed, msg.info?.time?.completed, msg.completedTs)
    const streamed = firstTime(msg.time?.streamed, msg.info?.time?.streamed)
    const entry = {
      id: messageID(msg),
      role,
      created,
      completed,
      streamed,
      complete: role !== "assistant" ? true : completed != null || streamed != null,
      live: role === "assistant" && completed == null && streamed == null,
      text: role === "user" || role === "system" ? messageText(msg) : "",
      cost: num(msg.cost ?? msg.info?.cost) ?? 0,
      tokensIn: num(msg.tokens?.input ?? msg.info?.tokens?.input) ?? 0,
      tokensOut: num(msg.tokens?.output ?? msg.info?.tokens?.output) ?? 0,
      model: modelLabel(msg.model ?? msg.info?.model),
      agent: msg.agent ?? msg.info?.agent ?? null,
      items: [],
    }
    if (role !== "assistant" && role !== "system") {
      out.push(entry)
      continue
    }
    let i = 0
    for (const item of contentItems(msg)) {
      const kind = itemKind(item, role)
      if (!kind) continue
      const rawStart = firstTime(
        item.time?.start, item.state?.time?.start,
        item.time?.ran, item.time?.created, item.state?.time?.created,
      )
      const rawEnd = firstTime(
        item.time?.end, item.state?.time?.end,
        item.time?.completed, item.state?.time?.completed,
      )
      const start = rawStart ?? rawEnd ?? created ?? now
      let end
      if (rawEnd != null) end = rawEnd
      else if (rawStart != null) end = completed == null ? null : rawStart
      else end = start
      const status = item.state?.status ?? item.status
      entry.items.push({
        kind,
        tool: item.tool ?? item.name ?? null,
        text: typeof item.text === "string" ? item.text : "",
        error: status === "error" || item.state?.error != null,
        rawStart,
        rawEnd,
        start,
        end,
        live: rawStart != null && rawEnd == null && entry.live,
        key: `${entry.id}:${kind}:${i++}`,
      })
    }
    out.push(entry)
  }
  return out
}

// ---- formatting helpers ----------------------------------------------------

export function formatTimelineOffset(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "—"
  const totalSeconds = Math.max(0, Math.round(ms / 1000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const seconds = totalSeconds % 60
  const totalMinutes = Math.floor(totalSeconds / 60)
  if (totalMinutes < 60) return `${totalMinutes}m${seconds}s`
  const minutes = totalMinutes % 60
  return `${Math.floor(totalMinutes / 60)}h${minutes}m${seconds}s`
}

export function formatTimelineDuration(ms) {
  if (ms > 0 && ms < 1000) return "<1s"
  return formatTimelineOffset(ms)
}

// Cost label mirroring the v1 client's fmtCost (unit is the cents glyph).
// Copied from the companion TUI's stats module.
export function fmtCost(usd, unit = "¢") {
  if (!Number.isFinite(usd) || usd <= 0) return `0${unit}`
  if (usd >= 1) return `$${usd.toFixed(2)}`
  const cents = usd * 100
  if (cents >= 10) return `${Math.round(cents)}${unit}`
  if (cents >= 1) return `${cents.toFixed(1).replace(/\.0$/, "")}${unit}`
  return `${cents.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")}${unit}`
}

export function fmtTokens(n) {
  const v = num(n) ?? 0
  if (v < 1000) return String(v)
  if (v < 1_000_000) return `${(v / 1000).toFixed(1).replace(/\.0$/, "")}k`
  return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
}

export function truncate(text, width) {
  const s = String(text ?? "")
  if (width <= 0) return ""
  return s.length <= width ? s : width <= 1 ? "…" : `${s.slice(0, width - 1)}…`
}

export function clipLine(line, width) {
  return String(line ?? "").slice(0, Math.max(0, width))
}

// ---- bar geometry (adapted from the companion TUI's timeline module) ---------------

/** A common per-task axis: all spans use exactly the same cell mapping. */
export function timelineCell(time, start, end, width) {
  if (width <= 1 || end <= start) return 0
  return Math.max(0, Math.min(width - 1,
    Math.round((Math.max(start, Math.min(end, time)) - start) / (end - start) * (width - 1))))
}

export function timelineBar(start, end, from, to, width, glyph = "█") {
  if (width <= 0) return ""
  const first = timelineCell(from, start, end, width)
  const last = timelineCell(to, start, end, width)
  const cells = Array(width).fill(" ")
  // Even an instant event fills its cell with the row's glyph.
  for (let i = first; i <= (to <= from ? first : last); i++) cells[i] = glyph
  return cells.join("")
}

export function timelineLayout(width, breakdown = false, summaryNeed = null) {
  const label = Math.min(breakdown ? 16 : 18,
    Math.max(0, Math.floor((width - 6) / (breakdown ? 4 : 3))))
  const duration = width >= 36 ? 8 : width >= 20 ? 5 : 0
  // The right gutter only has to hold what rows trail past their bar ends
  // (summaries for request lanes, durations for the rest).  When the caller
  // measured its rows (`summaryNeed`), reserve exactly that — never narrower
  // than the duration column, never the old fixed 48 — so the axis gets every
  // remaining column on a full-screen panel.  Unmeasured callers keep the
  // historical proportional gutter.
  const summary = breakdown && width >= 50
    ? (summaryNeed == null
      ? Math.min(48, Math.floor((width - label - 1) * 0.5))
      : Math.min(48, Math.max(duration, Math.ceil(summaryNeed)))) : 0
  const right = summary || duration
  const axis = Math.max(1, width - label - right - (label ? 1 : 0))
  return { label, duration, axis, summary, prefix: " ".repeat(label ? label + 1 : 0) }
}

/** Float the label into the empty axis cells just before its own bar. */
export function timelineLabeledCells(bar, layout, label, labelWidth) {
  if (!label) return layout.prefix + bar
  const first = bar.search(/[·─█⣿=│├┤›]/u)
  if (first < 0) return layout.prefix + bar
  const barStart = layout.prefix.length + first
  const labelStart = Math.max(0, barStart - labelWidth - 1)
  // A malformed/very narrow layout may leave no room before the bar. Keep
  // the bar in its time cell rather than shifting it to accommodate the name.
  if (barStart - labelStart <= labelWidth) return layout.prefix + bar
  return " ".repeat(labelStart) + label + " " + bar.slice(first)
}

export function timelineLabeledBar(start, end, from, to, layout, label, labelWidth, glyph = "█") {
  return timelineLabeledCells(timelineBar(start, end, from, to, layout.axis, glyph),
    layout, label, labelWidth)
}

/** The complement of all *measured* spans, merging overlaps before
 *  subtraction.  Unknown time is deliberately not labeled idle. */
export function timelineUnattributed(task, spans) {
  const ranges = (spans || []).map((span) => [
    Math.max(task.start, span.start), Math.min(task.end, span.end),
  ]).filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const gaps = []
  let cursor = task.start
  for (const [start, end] of ranges) {
    if (start > cursor) gaps.push({ start: cursor, end: start })
    cursor = Math.max(cursor, end)
  }
  if (task.end > cursor) gaps.push({ start: cursor, end: task.end })
  return gaps
}

/** Draw every gap on the same axis, including short sub-cell gaps. */
export function timelineSegmentBar(task, segments, width) {
  const cells = Array(Math.max(0, width)).fill(" ")
  for (const span of segments) {
    const bar = timelineBar(task.start, task.end, span.start, span.end, width)
    for (let i = 0; i < cells.length; i++) if (bar[i] !== " ") cells[i] = bar[i]
  }
  return cells.join("")
}

export function timelineRuler(start, end, width) {
  if (width <= 0) return { ticks: "", labels: "" }
  const ticks = Array(width).fill("─")
  const labels = Array(width).fill(" ")
  const duration = Math.max(0, end - start)
  const offsets = [100, 250, 500, 1000, 2000, 5000, 10_000, 15_000,
    30_000, 60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000,
    3_600_000, 7_200_000, 21_600_000, 43_200_000, 86_400_000, 604_800_000]
  const desiredStep = duration / Math.max(1, Math.floor(width / 12))
  const step = offsets.find((ms) => ms >= desiredStep)
    ?? Math.ceil(desiredStep / 604_800_000) * 604_800_000
  const label = (ms) => ms < 1000 ? `${Math.round(ms)}ms` : formatTimelineOffset(ms)
  const right = label(duration)
  const rightStart = width >= right.length + 2 ? width - right.length : width
  let lastLabelEnd = 0
  for (let ms = step; ms < duration; ms += step) {
    const cell = timelineCell(start + ms, start, end, width)
    ticks[cell] = "┬"
    const text = label(ms)
    if (cell <= lastLabelEnd + 1 || cell + text.length + 1 >= rightStart) continue
    for (let i = 0; i < text.length; i++) labels[cell + i] = text[i]
    lastLabelEnd = cell + text.length
  }
  ticks[0] = "┬"
  ticks[width - 1] = "┬"
  labels[0] = "0"
  if (rightStart < width)
    for (let i = 0; i < right.length; i++) labels[width - right.length + i] = right[i]
  return { ticks: ticks.join(""), labels: labels.join("") }
}

// ---- request lanes (adapted from the companion TUI's timeline module) -------------

/** The measured phases of one request from its normalized content items.
 *  Missing part intervals stay unknown: only recorded intervals overlay the
 *  lane; an open part of a live request counts to the request's display end. */
export function requestPhases(request, items) {
  return (items || [])
    .filter((item) => ["thoughts", "agent", "tools", "subagent"].includes(item.kind))
    .map((item) => {
      const started = item.rawStart != null
      const ended = item.rawEnd != null
      const live = started && !ended && request.live
      const end = live ? request.end ?? item.end : item.end
      const known = started && (ended || live) && end >= item.start
      return {
        kind: item.kind,
        label: item.kind === "thoughts" ? "thnk"
          : item.kind === "agent" ? "ans"
            : String(item.tool || "tool"),
        start: known ? item.start : null,
        end: known ? end : null,
        live,
      }
    })
}

/** Only measured values appear: T0 once the first token arrived, a group once
 *  any of its phases has recorded time.  Nothing below one second is printed
 *  (the companion TUI's timeline module timelineRequestSummary semantics). */
export function timelineRequestSummary(request, phases, { phases: withPhases = true } = {}) {
  const fields = []
  const elapsed = request.end - request.start
  if (elapsed >= 1_000)
    fields.push(`${formatTimelineDuration(elapsed)}${request.live ? "+" : ""}`)
  if (request.latency != null && request.latency >= 1_000)
    fields.push(`T0=${formatTimelineDuration(request.latency)}`)
  if (!withPhases) return fields.join(" ")
  const groups = new Map()
  for (const phase of phases) {
    // Tool durations live beside their own rows below the request.
    if (phase.kind !== "thoughts" && phase.kind !== "agent") continue
    if (!groups.has(phase.label)) groups.set(phase.label, { ranges: [], unknown: false, live: false })
    const group = groups.get(phase.label)
    if (phase.start == null || phase.end == null) group.unknown = true
    else group.ranges.push([phase.start, phase.end])
    if (phase.live) group.live = true
  }
  const field = ([label, group]) => {
    if (!group.ranges.length) return null
    const ranges = group.ranges.sort((a, b) => a[0] - b[0])
    let total = 0
    let end = -Infinity
    for (const [start, to] of ranges) {
      total += Math.max(0, to - Math.max(start, end))
      end = Math.max(end, to)
    }
    if (total < 1_000) return null
    return `${label}=${formatTimelineDuration(total)}`
      + (group.live ? "+" : "") + (group.unknown ? "+?" : "")
  }
  fields.push(...[...groups.entries()].map(field).filter(Boolean))
  return fields.join(" ")
}

/** One request lane: dotted time-to-first-token, then a line ending at the
 *  request completion.  Reasoning, output and tool phases overwrite the line
 *  when their own duration is known; boundary markers remain visible. */
export function timelineRequestBar(task, request, phases, width) {
  const cells = Array(Math.max(0, width)).fill(" ")
  if (!cells.length) return ""
  const cell = (time) => timelineCell(time, task.start, task.end, width)
  const first = cell(request.start)
  const last = cell(request.end)
  for (let i = first; i <= last; i++) cells[i] = "─"
  const tokenEnd = request.latency == null
    ? (request.live ? request.end : null)
    : Math.max(request.start, Math.min(request.end, request.requestStart + request.latency))
  const tokenCell = tokenEnd == null ? null : cell(tokenEnd)
  if (tokenCell != null) for (let i = first; i < tokenCell; i++) cells[i] = "·"
  for (const phase of phases) {
    if (phase.start == null || phase.end == null || phase.end < task.start || phase.start > task.end) continue
    const glyph = phase.kind === "thoughts" ? "█" : phase.kind === "agent" ? "=" : "⣿"
    for (let i = cell(phase.start); i <= cell(phase.end); i++) cells[i] = glyph
  }
  if (tokenCell != null && tokenCell !== last) cells[tokenCell] = "├"
  cells[last] = request.live ? "›" : last === first ? "│" : "┤"
  return cells.join("")
}

/** The prompt a task belongs to: the first real prompt inside its window,
 *  else the latest prompt at or before its start (`continued` flags that
 *  fallback).  Prompts must be chronological. */
export function timelineTaskPrompt(task, prompts) {
  const list = prompts || []
  for (const prompt of list) {
    const start = prompt.created
    if (Number.isFinite(start) && start >= task.start - 2000 && start <= task.end + 1000)
      return { prompt, continued: false }
  }
  let before = null
  for (const prompt of list) {
    const start = prompt.created
    if (Number.isFinite(start) && start <= task.start - 2000) before = prompt
  }
  return before ? { prompt: before, continued: true } : { prompt: null, continued: false }
}

// ---- task windows + actions ------------------------------------------------

function requestSource(m) {
  return `${m.model || "unknown model"} · ${m.agent || "unknown agent"}`
    + (m.live ? " · in flight" : "")
}

// Time to first token from the recorded content starts (reasoning counts as
// first token).  Null when nothing was recorded.
function requestLatency(m) {
  let best = null
  for (const item of m.items) {
    if (item.rawStart == null) continue
    if (item.kind !== "thoughts" && item.kind !== "agent") continue
    if (best == null || item.rawStart < best) best = item.rawStart
  }
  if (best == null) {
    for (const item of m.items) {
      if (item.rawStart == null) continue
      if (best == null || item.rawStart < best) best = item.rawStart
    }
  }
  return best != null && m.created != null ? Math.max(0, best - m.created) : null
}

/**
 * Group normalized messages into task windows (the busy-window semantics of
 * the companion TUI's timeline module buildV2Timeline: a prompt sent while a
 * response is still being produced is a steer and continues the same task;
 * only a real prompt after a settled response starts the next task; idle
 * records close a turn), attach the transcript actions to windows by
 * overlap + the 10-second user-kickoff rule (the companion TUI's timeline module
 * buildTimeline semantics), and derive one request action per assistant
 * message.  Returns {windows, live}; windows are chronological and carry
 * {index, start, end, live, prompts, metrics, actions}.
 */
export function buildTimelineModel(messages, now = Date.now()) {
  const windows = []
  let current = null
  let prevAssistant = null
  const openWindow = (start) => ({
    index: 0, start, end: start, live: false,
    prompts: [], actions: [],
    metrics: { cost: 0, requests: 0, calls: 0, tin: 0, tout: 0, model: null, agent: null },
  })
  for (const m of messages) {
    if (m.role === "user") {
      const prompt = m.text.trim().length > 0
      const spanEnd = prevAssistant
        ? prevAssistant.completed ?? prevAssistant.streamed ?? null : null
      const steer = Boolean(prevAssistant)
        && (!prevAssistant.complete || (spanEnd != null && m.created != null && m.created < spanEnd))
      if (!current || (prompt && !steer)) {
        if (current) windows.push(current)
        current = openWindow(m.created ?? now)
      }
      if (prompt) current.prompts.push(m)
      continue
    }
    if (!current) continue
    if (m.role === "assistant") {
      prevAssistant = m
      const end = m.completed ?? m.streamed ?? null
      if (end != null) current.end = Math.max(current.end, end)
      if (!m.complete) current.live = true
      const metrics = current.metrics
      metrics.cost += m.cost
      metrics.requests += 1
      metrics.tin += m.tokensIn
      metrics.tout += m.tokensOut
      metrics.calls += m.items.filter((item) => item.kind === "tools" || item.kind === "subagent").length
      if (m.model) metrics.model = m.model
      if (m.agent) metrics.agent = m.agent
    } else if (m.role === "idle" || m.role === "compaction") {
      if (m.created != null) current.end = Math.max(current.end, m.created)
      current.live = false
      prevAssistant = null
    }
  }
  if (current) windows.push(current)
  windows.sort((a, b) => a.start - b.start || a.end - b.end)
  windows.forEach((window, index) => { window.index = index + 1 })
  // A live window's display end is now, so open rows and lanes reach it.
  for (const window of windows) {
    if (window.live) window.end = Math.max(window.end, now)
  }

  const actions = []
  for (const m of messages) {
    if (m.role === "user") {
      if (!m.text.trim() || m.created == null) continue
      actions.push({
        key: `u:${m.id}`, kind: "user", label: "prompt",
        start: m.created, end: m.created,
        source: m.text, message: m,
      })
      continue
    }
    if (m.role !== "assistant" && m.role !== "system") continue
    if (m.role === "assistant" && m.created != null) {
      const request = {
        key: `req:${m.id}`, kind: "request", label: "req",
        start: m.created,
        end: m.completed ?? m.streamed ?? (m.live ? now : m.created),
        requestStart: m.created,
        latency: requestLatency(m),
        live: m.live,
        source: requestSource(m),
        message: m,
      }
      request.phases = requestPhases(request, m.items)
      actions.push(request)
    }
    m.items.forEach((item, i) => {
      actions.push({
        key: item.key ?? `p:${m.id}:${i}`,
        kind: item.kind,
        tool: item.tool,
        label: item.kind,
        start: item.start,
        end: item.end,
        error: item.error,
        source: item.text,
        message: m,
        item,
      })
    })
  }

  for (const window of windows) {
    window.actions.push({
      key: `task-start:${window.index}:${window.start}`,
      kind: "start", start: window.start, end: window.start,
      source: "Task started",
    })
  }
  for (const action of actions) {
    const start = action.start
    if (start == null) continue
    const end = Math.max(start, action.end ?? now)
    const window = windows.find((candidate) => {
      const overlaps = end >= candidate.start && start <= candidate.end
      const kickoff = action.kind === "user" && start < candidate.start
        && candidate.start - start <= 10_000
      return overlaps || kickoff
    })
    if (!window) continue
    window.actions.push({
      ...action,
      start: Math.max(window.start, start),
      end: Math.min(window.end, Math.max(window.start, end)),
    })
  }
  for (const window of windows) {
    window.actions.sort((a, b) => (a.kind === "start" ? -1 : b.kind === "start" ? 1 : 0)
      || a.start - b.start || a.end - b.end || a.key.localeCompare(b.key))
    let seq = 0
    for (const action of window.actions) {
      if (action.kind === "request") action.seq = ++seq
    }
  }
  return { windows, live: windows.some((window) => window.live) }
}

// ---- rendering -------------------------------------------------------------

function actionLabel(action) {
  if (action.kind === "start") return "task started"
  if (action.kind === "request") return action.seq != null ? `req${action.seq}` : "request"
  if (action.kind === "user") return "prompt"
  if (action.kind === "thoughts") return "thnk"
  if (action.kind === "tools") return action.tool || "tool"
  if (action.kind === "subagent") return action.tool === "task" ? "subtask" : "subagent output"
  if (action.kind === "system") return "system"
  return "ans"
}

function actionTone(action) {
  if (action.kind === "request") return "warn"
  if (action.kind === "user" || action.kind === "subagent") return "info"
  if (action.kind === "thoughts" || action.kind === "wait" || action.kind === "system") return "accent"
  if (action.kind === "agent") return "ok"
  if (action.kind === "tools") return action.error ? "error" : "muted"
  return "base"
}

function actionLine(action, task, layout) {
  const name = layout.label ? truncate(actionLabel(action), layout.label) : ""
  const glyph = action.kind === "tools" || (action.kind === "subagent" && action.item)
    ? "⣿" : "█"
  const bar = timelineLabeledBar(
    task.start, task.end, action.start, action.end, layout, name, name.length, glyph).trimEnd()
  const duration = layout.duration
    ? truncate(formatTimelineDuration(action.end - action.start), layout.duration) : ""
  return bar + duration
}

function requestLine(action, task, layout, summary) {
  const name = layout.label ? truncate(actionLabel(action), layout.label) : ""
  const bar = timelineLabeledCells(
    timelineRequestBar(task, action, action.phases || [], layout.axis),
    layout, name, name.length).trimEnd()
  if (layout.summary) return bar + truncate(summary, layout.summary)
  return bar + (layout.duration
    ? truncate(formatTimelineDuration(action.end - action.start), layout.duration) : "")
}

function gapLine(task, gaps, layout) {
  const name = layout.label ? truncate("unattributed", layout.label) : ""
  const bar = timelineSegmentBar(task, gaps, layout.axis)
  const total = gaps.reduce((ms, gap) => ms + gap.end - gap.start, 0)
  const duration = layout.duration
    ? truncate(formatTimelineDuration(total), layout.duration) : ""
  return timelineLabeledCells(bar, layout, name, name.length).trimEnd() + duration
}

/**
 * Render the model as dialog rows [{text, tone}] at `width` columns — the
 * same blocks the companion TUI's /timeline paints: legend, then newest
 * task first with its metrics, prompt anchor, ruler, request/action rows,
 * and unattributed time.
 */
export function renderTimelineRows(model, width, now = Date.now()) {
  const w = clampWidth(width)
  // Measure the trailing summary text first so the right gutter reserves
  // exactly what the rows trail and the bars stretch across the rest.
  let summaryNeed = 0
  for (const task of model.windows || []) {
    for (const action of task.actions || []) {
      if (action.kind !== "request") continue
      summaryNeed = Math.max(summaryNeed,
        timelineRequestSummary(action, action.phases || []).length)
    }
  }
  const layout = timelineLayout(w, true, summaryNeed)
  const rows = []
  const push = (text, tone = "base") => rows.push({ text: clipLine(text, w), tone })

  push("timeline · task axes: LLM requests, first-token latency, tools, unattributed time", "muted")
  push("LLM row: ···├──┤   · before T0   ├ T0   ─ rest of request", "muted")
  push("        ┤ request ends   › in flight   █ thnk   = ans   ⣿ tool", "muted")
  push("rows: prompt   tool   subagent   unattributed = unmeasured", "muted")
  push("durations: + still running   +? partially unmeasured", "muted")
  push("", "muted")

  const windows = model.windows || []
  if (!windows.length) {
    push("(no task timeline yet — send a prompt to start a task)", "muted")
    push("", "muted")
    return rows
  }

  for (let index = windows.length - 1; index >= 0; index--) {
    const task = windows[index]
    const duration = formatTimelineDuration(task.end - task.start)
    const stateLabel = task.live ? "in flight" : "complete"
    push(`task ${task.index} · ${new Date(task.start).toLocaleTimeString()} · ${duration} ${stateLabel}`, "title")

    const metrics = task.metrics
    push(`  ${fmtCost(metrics.cost)} · ${metrics.requests} request${metrics.requests === 1 ? "" : "s"}`
      + ` · ${metrics.calls} tool call${metrics.calls === 1 ? "" : "s"}`
      + ` · ${fmtTokens(metrics.tin)} in / ${fmtTokens(metrics.tout)} out`
      + (task.live ? "" : ` · ${metrics.model || "—"} · ${metrics.agent || "—"}`), "muted")

    // Prompt anchor at the task top (a window can open mid-work, so say
    // which prompt the task belongs to — "continued from task N" when the
    // prompt itself lives in an earlier window).
    const anchor = timelineTaskPrompt(task, task.prompts)
    if (anchor.prompt) {
      const at = anchor.prompt.created
      const text = String(anchor.prompt.text || "").trim()
      const first = truncate(text.split("\n")[0], Math.max(1, w - 14))
      const held = anchor.continued
        ? windows.find((other) => at >= other.start - 2000 && at <= other.end + 1000)
        : null
      const lead = anchor.continued
        ? `  continued from task ${held?.index ?? "?"} · ` : "  "
      push(`${lead}prompt: ${first}`, "info")
    }

    const ruler = timelineRuler(task.start, task.end, layout.axis)
    push(layout.prefix + ruler.labels, "muted")
    push(layout.prefix + ruler.ticks, "muted")

    // Newest action on top: rows run bottom-left to top-right, matching the
    // newest-first task order.
    const requestIDs = new Set(task.actions
      .filter((action) => action.kind === "request")
      .map((action) => action.message?.id))
    for (const action of [...task.actions].reverse()) {
      if (action.kind === "start") continue
      // A request owns its thought/answer parts: they ride the request lane.
      if (["thoughts", "agent"].includes(action.kind) && requestIDs.has(action.message?.id))
        continue
      if (action.kind === "request") {
        const summary = timelineRequestSummary(action, action.phases || [])
        push(requestLine(action, task, layout, summary), actionTone(action))
        continue
      }
      push(actionLine(action, task, layout), actionTone(action))
    }

    const measured = task.actions.filter((action) =>
      ["request", "tools", "subagent", "thoughts", "agent", "wait"].includes(action.kind))
    const gaps = timelineUnattributed(task, measured)
    push(gaps.length ? gapLine(task, gaps, layout) : "  unattributed 0s", "muted")
    push("", "muted")
    if (index && task.start > windows[index - 1].end)
      push(`  between tasks · ${formatTimelineDuration(task.start - windows[index - 1].end)}`, "muted")
  }
  return rows
}
