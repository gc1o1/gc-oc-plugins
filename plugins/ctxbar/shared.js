// ctxbar/shared.js — pure helpers shared by the server half (index.js), the
// TUI half (tui.js), and the unit tests.  No TUI/server runtime imports;
// everything here is plain JS.
//
// What this computes: the COMPOSITION OF THE CURRENT CONTEXT — every
// qualitatively different part of what the model is being asked to read,
// itemized by category:
//
//   conversation   input / system reminders / attachments / thoughts /
//                  assistant output / compaction summary
//   tool traffic   tool calls, tool results, skill instructions, MCP servers,
//                  agent parts, other parts
//   request-side   system prompt, instructions (AGENTS.md), environment info,
//                  skills catalog, tool schemas — the parts the SERVER builds
//                  per request and the transcript never shows; they arrive
//   residual       unaccounted (estimator error + overhead) or, when no
//                  request snapshot exists yet, hidden (system + tools +
//                  overhead) exactly like the companion TUI's /context
//
// Accounting (inspiration: the companion TUI's context module —
// "inspiration source, never modified", like the sess-stats plugin):
//
//   total = prompt + generated + trailing
//     prompt     provider-reported prompt tokens of the last completed
//                request (input + cache.read + cache.write; opencode splits
//                cached input out of `tokens.input`) — EXACT
//     generated  that request's output + reasoning — EXACT (kept in the
//                context the next request will carry)
//     trailing   bytes/4 estimate of anything admitted after that request
//                (usually 0, or a fresh user prompt)
//
//   Category rows estimate the serialized outgoing request when captured;
//   otherwise they fall back to the transcript and assembled system/tools.
//   Captures are bound to individual requests, not reused across history.
//   The rows are components of the same walls total, so
//   `unaccounted = total - Σ rows`
//   (clamped at 0) absorbs the system/tooling overhead the transcript cannot
//   see plus the estimator's own error; on overshoot it reports 0 and the
//   render notes the rows as upper bounds.  Percentages never go negative.
//
// Input payload: the v2 session message stream (docs/V2-CONTRACTS.md in
// the companion TUI, observed source of truth) — flat wire records
// ({id, type: "user"|"assistant"|"idle"|"compaction", text|content|summary,
// tokens, ...}) and the older {info, parts} wrapper; normalizeEntries
// tolerates both plus {data:[...]} / {messages:[...]} envelopes.

// ---- the RPC contract ------------------------------------------------------
// Defined inline: neither runtime resolves a @opencode/plugin/rpc import here,
// so this literal IS the definition and ctx.rpc.register / context.client.rpc
// do the runtime work around it.
export const CtxBarRpc = {
  id: "ctxbar",
  methods: {
    render: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          // Detail-table width in columns (the bar takes the same width).
          width: { type: "number" },
          // Detail viewport height in rows: the history histogram fills
          // the rest of the view's last screen.
          height: { type: "number" },
          // Arrow-key zoom level for the histogram (see zoomFrom).
          zoom: { type: "number" },
          // Clicked histogram category pinned to the bottom band of the
          // stacks ("" / absent = the size ranking decides).
          pin: { type: "string" },
          // Optional visible-row cap; the smallest rows collapse into other.
          topN: { type: "number" },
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
                parts: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      text: { type: "string" },
                      tone: { type: "string" },
                      // Hover metadata for histogram cells: {id, hint}.
                      meta: { type: "object" },
                    },
                    required: ["text", "tone"],
                  },
                },
              },
              required: ["parts"],
            },
          },
          // The sidebar bar: one entry per same-color run of block cells.
          bar: {
            type: "array",
            items: {
              type: "object",
              properties: {
                text: { type: "string" },
                tone: { type: "string" },
                // Hover metadata: {id, hint} naming the run's category and
                // its share of the context.
                meta: { type: "object" },
              },
              required: ["text", "tone"],
            },
          },
          caption: { type: "string" },
          status: { type: "string" },
          ok: { type: "boolean" },
          reason: { type: "string" },
          live: { type: "boolean" },
          generatedAt: { type: "number" },
        },
        required: ["rows", "bar"],
      },
      errors: {
        no_session: { description: "no sessionID given" },
        fetch_failed: { description: "could not load the session messages" },
      },
    },
  },
  events: {},
}

export const DEFAULT_WIDTH = 100
export const BAR_WIDTH = 24

// The detail width is a TUI fact; the server clamps it so one bogus value
// cannot build absurd rows (sess-stats' clamp contract).
export function clampWidth(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(36, Math.min(512, Math.round(n))) : DEFAULT_WIDTH
}

// The sidebar bar is small by design ("a little colored bar"): a measured
// sidebar width clamps into a readable band.
export function clampBarWidth(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(12, Math.min(60, Math.round(n))) : BAR_WIDTH
}

export const DEFAULT_HEIGHT = 40

// The detail viewport height is a TUI fact too (sess-stats' clamp): the
// histogram fills whatever rows the panel really has, so one bogus value
// cannot build absurd charts.
export function clampHeight(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(16, Math.min(200, Math.round(n))) : DEFAULT_HEIGHT
}

// ---- token accounting ------------------------------------------------------

/** Rough token estimate for a string: UTF-8 bytes / 4, ceiling.  Callers
 *  present these as estimates — the true ratio varies with content (prose,
 *  code, JSON) and tokenizer, never exact.  (the companion TUI's context module
 *  contract.) */
// One shared encoder: estTokensOf runs thousands of times per render and a
// fresh TextEncoder per call is pure allocation churn.
const UTF8 = new TextEncoder()

export function estTokensOf(value) {
  if (value == null) return 0
  const text = typeof value === "string" ? value : String(value)
  if (!text) return 0
  return Math.ceil(UTF8.encode(text).length / 4)
}

/** One usage record's accounting (message or step).  Prompt-side tokens are
 *  non-cached input + cache reads + cache writes (opencode splits cached
 *  input out of `tokens.input`); output/reasoning are generation and are kept
 *  in the context the next request carries. */
export function usageOf(tokens) {
  const t = tokens && typeof tokens === "object" ? tokens : {}
  const cache = t.cache && typeof t.cache === "object" ? t.cache : {}
  const input = Number(t.input) || 0
  const cacheRead = Number(cache.read) || 0
  const cacheWrite = Number(cache.write) || 0
  const output = Number(t.output) || 0
  const reasoning = Number(t.reasoning) || 0
  return {
    input,
    cacheRead,
    cacheWrite,
    output,
    reasoning,
    prompt: input + cacheRead + cacheWrite,
    total: input + cacheRead + cacheWrite,
  }
}

// Usable-window math (the companion TUI's context module): the usable window is what
// opencode counts against — limit.context minus the reserved output
// (OUTPUT_TOKEN_MAX-capped, with a 20k compaction buffer unless limit.input
// is explicit).
export const OUTPUT_TOKEN_MAX = 32000
export const COMPACTION_BUFFER = 20000

export function maxOutputTokens(m) {
  return Math.min((m && m.limit && m.limit.output) || 0, OUTPUT_TOKEN_MAX) || OUTPUT_TOKEN_MAX
}

export function usableContext(m, reserved) {
  const context = m && m.limit && m.limit.context
  if (!context) return 0
  const res = reserved != null ? reserved : Math.min(COMPACTION_BUFFER, maxOutputTokens(m))
  return m.limit && m.limit.input ? Math.max(0, m.limit.input - res) : Math.max(0, context - maxOutputTokens(m))
}

/** Tokens as a percentage of the window, or null when the window is not a
 *  usable positive number.  null is the only "unknown" value callers may
 *  render — never a fake 0%. */
export function contextWindowPct(tokens, window) {
  if (!Number.isFinite(window) || window <= 0) return null
  const value = Number(tokens)
  return ((Number.isFinite(value) ? value : 0) / window) * 100
}

// ---- text sections ---------------------------------------------------------
// The harness injects qualitatively different blocks into plain message text
// and into the system instructions.  These marker heuristics split them out so
// they can be counted apart (markers seen in real native-TUI traffic; an
// unrecognized block degrades into the ordinary text bucket).

const HOST_WRAPPER_KINDS = [
  { re: /(?:^|-)system-reminder$/i, kind: "reminder" },
  { re: /checkpoint|compact/i, kind: "compaction" },
]

const SECTION_MARKERS = [
  { kind: "instructions", re: /Instructions from:/ },
  { kind: "skills", re: /Skills provide specialized instructions|<available_skills>|New skills are available/ },
  { kind: "environment", re: /Here is some useful information about the environment|<env>/ },
]

// A balanced wrapper pair; the close tag must repeat the open tag's name.
// This used to be one lazy regex (/<([a-z][\w-]*)\b[^<>]*>[\s\S]*?<\/\1\s*>/g),
// whose body rescan made every close-less open tag cost a sweep of the whole
// rest of the text — quadratic on angle-bracket-heavy content (code such as
// `std::vector<int>` or `i<j && k>0` is full of open tags with no close), and
// it runs per text item per render AND per captured request.  Measured: 200KB
// of code-like text took ~375ms, 400KB ~1.5s.  wrapperPairs walks the same
// match sequence in linear time — leftmost start, longest name parse first,
// shortest body, non-overlapping — by indexing the close tags by name once
// and pairing each open tag with its first same-name close (binary search).
const CLOSE_TAG_RE = /<\/([a-z][\w-]*)\s*>/g

// \w for a single UTF-16 unit, without a per-call regex (hot loop).
function isWordUnit(code) {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90)
    || (code >= 48 && code <= 57) || code === 95
}

// \w or '-': the tag-name character class.
function isTagUnit(code) {
  return isWordUnit(code) || code === 45
}

/** The balanced wrapper pairs of `src` as [{start, end, name}] — exactly the
 *  match sequence of the wrapper regex this replaces (same leftmost-start /
 *  longest-name / shortest-body / non-overlapping semantics, including the
 *  name backtracking the backreference regex performs at `\b` cuts). */
export function wrapperPairs(src) {
  const out = []
  // Close tags indexed by name, in position order.  A close `</name\s*>`
  // parses to exactly one name (the greedy `[\w-]*` run stops at the same
  // `\s`/`>` the backreference needs), so this index is exact.
  const closes = new Map()
  CLOSE_TAG_RE.lastIndex = 0
  for (let m; (m = CLOSE_TAG_RE.exec(src)); ) {
    let list = closes.get(m[1])
    if (!list) closes.set(m[1], (list = []))
    list.push(m.index, m.index + m[0].length)
  }
  if (!closes.size) return out // no pair possible: cheap exit for code text
  const len = src.length
  let pos = 0
  while (pos < len) {
    const start = src.indexOf("<", pos)
    if (start < 0) break
    // The name run: [a-z][\w-]* at start+1 (lowercase first char, like the
    // wrapper regex).
    let runEnd = start + 1
    const first = src.charCodeAt(runEnd)
    if (!(first >= 97 && first <= 122)) {
      pos = start + 1
      continue
    }
    runEnd++
    while (runEnd < len && isTagUnit(src.charCodeAt(runEnd))) runEnd++
    // The open tag's '>' must be the first angle char after the name run —
    // attrs are [^<>]* — and it is the same for every name parse below.
    let at = runEnd
    while (at < len && src[at] !== "<" && src[at] !== ">") at++
    if (src[at] !== ">") {
      pos = start + 1 // a '<' here is itself the next candidate
      continue
    }
    const openEnd = at + 1
    // Name parses, one char at a time from the longest (the regex's
    // backtracking order), keeping only cuts where \b holds between name and
    // attrs.  First parse with a same-name close at/after openEnd wins, and
    // its first close is the lazy body's end.
    let pair = null
    for (let cut = runEnd; cut > start + 1; cut--) {
      const left = src.charCodeAt(cut - 1)
      const right = cut < len ? src.charCodeAt(cut) : -1
      if (isWordUnit(left) === isWordUnit(right)) continue // no \b at this cut
      const name = src.slice(start + 1, cut)
      const list = closes.get(name)
      if (!list) continue
      // First close at or after openEnd (the lazy `[\s\S]*?` body).
      let lo = 0
      let hi = list.length >> 1
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (list[mid * 2] < openEnd) lo = mid + 1
        else hi = mid
      }
      if (lo * 2 < list.length) {
        pair = { start, end: list[lo * 2 + 1], name }
        break
      }
    }
    if (pair) {
      out.push(pair)
      pos = pair.end // non-overlapping, like the /g regex's lastIndex
    } else {
      pos = start + 1
    }
  }
  return out
}

// A standalone [bracket] first line followed by a body: a summary record.
const BRACKET_HEAD_RE = /^\[[^\]\n]{1,80}\]$/

// Fenced code masks classification: pasted examples stay ordinary text.
const FENCE_LINE_RE = new RegExp("^[ \\t]*(?:" + String.fromCharCode(96) + "{3,}|~{3,})")

function maskSpans(src) {
  const spans = []
  let open = -1
  let offset = 0
  for (const line of src.split("\n")) {
    if (FENCE_LINE_RE.test(line)) {
      if (open < 0) open = offset
      else {
        spans.push([open, offset + line.length])
        open = -1
      }
    }
    offset += line.length + 1
  }
  if (open >= 0) spans.push([open, src.length])
  return spans
}

function isBracketBlock(segText) {
  const text = segText.replace(/^\n+/, "")
  const nl = text.indexOf("\n")
  if (nl < 0) return false
  if (!BRACKET_HEAD_RE.test(text.slice(0, nl).trim())) return false
  return text.slice(nl + 1).trim().length > 0
}

/** Split a text into [{kind, text}] sections: "reminder" (injected wrapper
 *  blocks), "compaction" (summary records: a checkpoint-ish wrapper or a
 *  [bracket] header block), "instructions" / "skills" / "environment" (host
 *  markers) and "" (ordinary text).  Classification is structural — no plugin
 *  is named here.  opts.sectionMarkers / opts.wrapperKinds extend the rule
 *  tables; opts.wrappers = false confines matching to the host's own wrapper
 *  shapes so tool output and assistant text keep their markup counted as
 *  ordinary content.  Overlapping markers degrade to plain text. */
export function splitTextSections(text, opts = {}) {
  const src = typeof text === "string" ? text : ""
  if (!src) return []
  const wrappersOn = opts.wrappers !== false
  const wrapperRules = HOST_WRAPPER_KINDS.concat(Array.isArray(opts.wrapperKinds) ? opts.wrapperKinds : [])
  const markers = SECTION_MARKERS.concat(Array.isArray(opts.sectionMarkers) ? opts.sectionMarkers : [])
  const masks = maskSpans(src)
  // Pass 1: pull wrapper blocks out whole — before marker sweeping, so a
  // marker section can never swallow wrapper content.  The pair list is the
  // wrapper regex's match sequence (non-overlapping, in order); a skipped
  // pair (rule-less with wrappers off, or fenced) leaves `cursor` where it
  // was so its text stays ordinary, exactly like the old exec loop.
  const kept = []
  const hidden = []
  let cursor = 0
  for (const pair of wrapperPairs(src)) {
    const rule = wrapperRules.find((r) => r.re.test(String(pair.name || "")))
    if (!rule && !wrappersOn) continue
    if (masks.some(([a, b]) => pair.start >= a && pair.start < b)) continue
    if (pair.start > cursor) kept.push({ kind: "", text: src.slice(cursor, pair.start) })
    hidden.push({ kind: rule ? rule.kind : "reminder", text: src.slice(pair.start, pair.end) })
    cursor = pair.end
  }
  if (cursor < src.length) kept.push({ kind: "", text: src.slice(cursor) })
  // Pass 2: split each plain run at the section markers.
  const out = []
  for (const run of kept) {
    const marks = []
    for (const marker of markers) {
      const at = run.text.search(marker.re)
      if (at >= 0) marks.push({ at, kind: marker.kind })
    }
    const segments = []
    if (!marks.length) {
      segments.push(run)
    } else {
      marks.sort((a, b) => a.at - b.at)
      // Plain prefix before the first marker, then one section per marker
      // running until the next marker (or the end).
      if (marks[0].at > 0) segments.push({ kind: "", text: run.text.slice(0, marks[0].at) })
      for (let i = 0; i < marks.length; i++) {
        const start = marks[i].at
        const end = i + 1 < marks.length ? marks[i + 1].at : run.text.length
        if (end > start) segments.push({ kind: marks[i].kind, text: run.text.slice(start, end) })
      }
    }
    // Pass 3: a [bracket] header block on a message surface is a summary record.
    for (const seg of segments) {
      const bracket = wrappersOn && seg.kind === "" && isBracketBlock(seg.text)
      out.push(bracket ? { kind: "compaction", text: seg.text } : seg)
    }
  }
  // Hidden blocks keep their text order interleaved only loosely — enough for
  // token accounting (order does not matter there).
  return [...out.filter((s) => s.text), ...hidden.filter((s) => s.text)]
}

const SECTION_BUCKETS = {
  "": null, // decided by role via ROLE_TEXT_BUCKETS
  reminder: "reminders",
  instructions: "instructions",
  skills: "skills-catalog",
  environment: "environment",
  compaction: "compaction",
}

// Plain-text fallback bucket by owning role.  "synthetic" and "system" are the
// injected wire records: attachment payloads (AGENTS.md echoes) and harness
// notices ("New skills are available", the environment update).
const ROLE_TEXT_BUCKETS = {
  user: "input",
  assistant: "output",
  synthetic: "attachments",
  system: "reminders",
}

// ---- message normalization -------------------------------------------------

export function extractMessages(payload) {
  const d = payload && payload.data !== undefined ? payload.data : payload
  if (Array.isArray(d)) return d
  if (Array.isArray(d && d.messages)) return d.messages
  if (Array.isArray(payload && payload.messages)) return payload.messages
  return []
}

function modelOf(info) {
  const model = info && info.model
  if (model && (model.providerID || model.provider)) {
    return {
      providerID: model.providerID || model.provider,
      modelID: model.modelID || model.id || null,
    }
  }
  if (info && (info.providerID || info.provider)) {
    return {
      providerID: info.providerID || info.provider,
      modelID: info.modelID || info.id || null,
    }
  }
  return null
}

function contentItem(item) {
  if (!item || typeof item !== "object") return null
  const type = item.type
  if (type === "text" || type === "reasoning") {
    const out = { type, text: typeof item.text === "string" ? item.text : "" }
    if (item.synthetic === true) out.synthetic = true
    return out
  }
  if (type === "tool") {
    return {
      type,
      tool: item.tool || item.name || "unknown",
      state: item.state && typeof item.state === "object" ? item.state : {},
    }
  }
  return { type, raw: item }
}

/** Wall-clock facts of a record, normalized to numbers (missing → null).
 *  Feeds assignTasks' busy-window walk (the sess-stats task semantics). */
function timeOf(raw) {
  const t = (raw && (raw.time || (raw.info && raw.info.time))) || {}
  const num = (...vals) => {
    for (const v of vals) {
      const n = Number(v)
      if (Number.isFinite(n)) return n
    }
    return null
  }
  return {
    created: num(t.created, raw && raw.createdTs, raw && raw.ts),
    completed: num(t.completed, raw && raw.completedTs),
    streamed: num(t.streamed),
  }
}

/** Normalize any tolerated payload shape into entries:
 *  {id, kind: "user"|"assistant"|"compaction"|"idle"|"synthetic"|"system",
 *   role, error, tokens,
 *   model, status, summary, items, time}.  `items` keep their own `type` — the
 *  classifier wants step-start/step-finish/patch/compaction markers visible. */
export function normalizeEntries(payload) {
  const out = []
  for (const raw of extractMessages(payload)) {
    if (!raw || typeof raw !== "object") continue
    if (raw.info || Array.isArray(raw.parts)) {
      // Older {info, parts} wrapper.
      const info = raw.info || {}
      const role = info.role || raw.role || "assistant"
      const kind = role === "idle" ? "idle" : role === "user" ? "user" : "assistant"
      out.push({
        id: info.id || raw.id || null,
        kind,
        role,
        error: Boolean(info.error),
        tokens: usageOf(info.tokens),
        model: modelOf(info),
        time: timeOf(raw),
        items: (Array.isArray(raw.parts) ? raw.parts : [])
          .map((part) => (part && part.type === "step-start") || (part && part.type === "step-finish")
            ? { type: part.type, tokens: usageOf(part.tokens) }
            : part && part.type === "compaction"
              ? { type: "compaction", text: typeof part.text === "string" ? part.text : "" }
              : contentItem(part))
          .filter(Boolean),
      })
      continue
    }
    // v2 flat wire record (Session.Message.*).
    const type = raw.type || "assistant"
    if (type === "user") {
      const items = []
      if (typeof raw.text === "string" && raw.text) items.push({ type: "text", text: raw.text })
      for (const c of Array.isArray(raw.content) ? raw.content : []) {
        const item = contentItem(c)
        if (item) items.push(item)
      }
      out.push({
        id: raw.id || null, kind: "user", role: "user", error: false,
        tokens: usageOf(raw.tokens), model: modelOf(raw), time: timeOf(raw), items,
      })
    } else if (type === "assistant") {
      out.push({
        id: raw.id || null, kind: "assistant", role: "assistant",
        error: Boolean(raw.error),
        tokens: usageOf(raw.tokens),
        model: modelOf(raw),
        time: timeOf(raw),
        items: (Array.isArray(raw.content) ? raw.content : [])
          .map(contentItem)
          .filter(Boolean),
      })
    } else if (type === "compaction") {
      out.push({
        id: raw.id || null, kind: "compaction", role: "user", error: false,
        tokens: usageOf(raw.tokens), model: modelOf(raw),
        status: raw.status || "completed",
        summary: typeof raw.summary === "string" ? raw.summary : "",
        time: timeOf(raw),
        items: [],
      })
    } else if (type === "idle") {
      out.push({
        id: raw.id || null, kind: "idle", role: "idle", error: false,
        tokens: usageOf(raw.tokens), model: null, time: timeOf(raw), items: [],
      })
    } else if (type === "synthetic" || type === "system") {
      // Injected text records: instruction attachments (synthetic — e.g. the
      // AGENTS.md "Instructions from: …" payload) and harness notices
      // (system — "New skills are available", the environment update).  They
      // ride in the sent context (verified against request deltas), so the
      // walk must see their text.  model-switched and other pure event
      // records carry no content and stay skipped.
      out.push({
        id: raw.id || null, kind: type, role: type, error: false,
        tokens: usageOf(raw.tokens), model: null, time: timeOf(raw),
        items: typeof raw.text === "string" && raw.text
          ? [{ type: "text", text: raw.text }]
          : [],
      })
    }
  }
  return out
}

/** Task index per entry (sess-stats busy-window semantics): a real prompt from
 *  idle starts the next task, a prompt that lands while the previous assistant
 *  is still busy (or before its span ends) steers — same task — and an idle or
 *  compaction record closes the turn so the next prompt bumps the task.
 *  Returns an array parallel to `entries`; 0 outside user/assistant entries. */
export function assignTasks(entries) {
  const list = Array.isArray(entries) ? entries : []
  const tasks = new Array(list.length).fill(0)
  let task = 0
  let prev = null
  for (let i = 0; i < list.length; i++) {
    const e = list[i] || {}
    const t = e.time || {}
    if (e.kind === "user") {
      const prompt = (Array.isArray(e.items) ? e.items : [])
        .some((it) => it && it.type === "text" && it.text)
      if (!prompt) continue
      const spanEnd = prev ? prev.completed ?? prev.streamed ?? null : null
      const created = t.created == null ? null : t.created
      const steer = Boolean(prev) && (!prev.settled
        || (spanEnd != null && created != null && created < spanEnd))
      if (task === 0) task = 1
      else if (!steer) task += 1
    } else if (e.kind === "idle" || e.kind === "compaction") {
      prev = null
    } else if (e.kind === "assistant") {
      tasks[i] = Math.max(1, task)
      const isLive = t.completed == null && t.streamed == null
      prev = {
        created: t.created == null ? null : t.created,
        completed: t.completed == null ? null : t.completed,
        streamed: t.streamed == null ? null : t.streamed,
        settled: !isLive,
      }
    }
  }
  return tasks
}

// ---- the last completed request (the exact anchor) -------------------------

/** The session's last completed request.  Preference order: a `step-finish`
 *  item with positive usage (per-request exact, with its message-level
 *  contextEnd) then message-level tokens (basis "message" — the aggregate of
 *  a message's requests when no step metadata exists; flagged in the render).
 *  Zeroed creation/aborted records are skipped. */
export function findAnchor(entries) {
  const list = Array.isArray(entries) ? entries : []
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i] || {}
    if (e.kind !== "assistant" || e.error) continue
    const items = Array.isArray(e.items) ? e.items : []
    for (let j = items.length - 1; j >= 0; j--) {
      const item = items[j]
      if (!item || item.type !== "step-finish") continue
      const usage = item.tokens || usageOf(null)
      if (usage.prompt <= 0) break // zeroed creation update / aborted call
      let contextEnd = 0
      for (let k = j - 1; k >= 0; k--) {
        if (items[k] && items[k].type === "step-start") { contextEnd = k; break }
      }
      return {
        basis: "step", usage, messageIndex: i, messageID: e.id || null,
        model: e.model || null, contextEnd,
      }
    }
    if (e.tokens && e.tokens.prompt > 0) {
      return {
        basis: "message", usage: e.tokens, messageIndex: i, messageID: e.id || null,
        model: e.model || null, contextEnd: 0,
      }
    }
  }
  return null
}

/** The post-compaction context start: the newest compaction marker — a v2
 *  compaction record (its summary IS the first message of the rebuilt
 *  context) or, in the older shape, the trigger message (a `compaction`
 *  part).  The walk begins AT it; everything before is gone. */
export function compactionBoundary(entries, maxIndex = Infinity) {
  const list = Array.isArray(entries) ? entries : []
  let boundary = 0
  for (let i = 0; i < list.length && i <= maxIndex; i++) {
    const e = list[i] || {}
    if (e.kind === "compaction") boundary = i
    else if ((e.items || []).some((item) => item && item.type === "compaction")) boundary = i
  }
  return boundary
}

/** Summary specs carried in a tool call's input (any compression tooling):
 *  input.content[] entries with a string summary. */
export function compressionSummaries(state) {
  const s = state && typeof state === "object" ? state : {}
  const specs = s.input && Array.isArray(s.input.content) ? s.input.content : []
  return specs
    .map((spec) => (spec && typeof spec.summary === "string" ? spec.summary : ""))
    .filter(Boolean)
}

/** Harness compression markers (compression tooling).  The tool REWRITES
 *  WHAT IS SENT — older message ranges are replaced by the summary blocks in
 *  its input — while opencode's storage keeps the raw transcript (verified on
 *  live data: each completed compress call is followed by a prompt-size drop
 *  in the exact usage). These markers alone cannot reconstruct what the model
 *  receives: arbitrary older messages can be retained and summaries can be
 *  superseded. This is ONLY a
 *  fallback approximation when an outgoing-request capture is absent. maxIndex
 *  scopes the scan: a compress only shapes requests built AFTER it ran. */
export function findCompressMarks(entries, maxIndex = Infinity) {
  const list = Array.isArray(entries) ? entries : []
  let boundary = -1
  const summaries = []
  for (let i = 0; i < list.length && i <= maxIndex; i++) {
    for (const item of (list[i] && list[i].items) || []) {
      if (!item || item.type !== "tool") continue
      const state = item.state && typeof item.state === "object" ? item.state : {}
      if (state.status === "error" || state.status === "failed") continue
      const texts = compressionSummaries(state)
      if (!texts.length) continue
      boundary = i
      summaries.push(...texts)
    }
  }
  return { boundary, summaries }
}

// ---- buckets ---------------------------------------------------------------

// Transcript-only fallback: an empirical estimate of missing per-message
// dressing (295 tokens/message on 156 request deltas). Much of it may be
// injected reminders, NOT tokenizer framing. Never add this constant when
// those reminders are already visible in a serialized-request capture.
export const FRAMING_PER_MESSAGE = 295

const BUCKET_META = {
  input: { label: "input (your prompts)", group: "conversation" },
  reminders: { label: "system reminders (injected)", group: "conversation" },
  attachments: { label: "attachments & server text", group: "conversation" },
  thoughts: { label: "thoughts", group: "conversation" },
  output: { label: "assistant output", group: "conversation" },
  compaction: { label: "compaction summary", group: "conversation" },
  framing: { label: "message framing (serialization)", group: "conversation" },
  skill: { label: "skill instructions", group: "tools" },
  "tool-calls": { label: "tool calls (arguments)", group: "tools" },
  "tool-results": { label: "tool results", group: "tools" },
  agent: { label: "agent parts", group: "tools" },
  other: { label: "other parts", group: "tools" },
  "system-prompt": { label: "system prompt", group: "snapshot" },
  instructions: { label: "instructions (AGENTS.md)", group: "snapshot" },
  environment: { label: "environment info", group: "snapshot" },
  "skills-catalog": { label: "skills catalog", group: "snapshot" },
  "tool-schemas": { label: "tool schemas", group: "snapshot" },
}


function bucketMeta(id) {
  const key = String(id || "")
  if (BUCKET_META[key]) return { id: key, ...BUCKET_META[key] }
  if (key.startsWith("mcp:")) {
    return { id: key, label: "MCP " + key.slice(4) + " (calls & results)", group: "tools" }
  }
  return { id: key, label: key, group: "tools" }
}

function bucketFor(buckets, id) {
  let bucket = buckets.get(id)
  if (!bucket) {
    const meta = bucketMeta(id)
    bucket = { id, label: meta.label, group: meta.group, tokens: 0, count: 0 }
    buckets.set(id, bucket)
  }
  return bucket
}

function add(buckets, id, tokens, count = 1) {
  const bucket = bucketFor(buckets, id)
  bucket.tokens += tokens > 0 ? tokens : 0
  bucket.count += count
  return bucket
}

/** The MCP server owning a tool name, or null.  An explicit
 *  `mcpToolPatterns` map (server -> prefixes) is consulted first — bare
 *  plugin-provided names get attributed without guessing.  Configured server
 *  keys then match as `<key>_<tool>`; the underscore matters: server "mcp-out"
 *  must not claim "mcp-outlook_x".  Anything unmatched stays ordinary
 *  tooling.  (the companion TUI's context module contract.) */
export function mcpServerFor(name, mcpServers, mcpToolPatterns) {
  const tool = String(name || "")
  if (!tool) return null
  for (const [server, patterns] of Object.entries(mcpToolPatterns || {})) {
    for (const pattern of Array.isArray(patterns) ? patterns : []) {
      if (pattern && tool.startsWith(pattern)) return server
    }
  }
  for (const server of mcpServers || []) {
    if (server && tool.startsWith(server + "_")) return server
  }
  return null
}

function toolResultText(state) {
  // The v2 wire carries tool results as `state.content` (a string or an array
  // of text blocks) and failures as `state.error`; `state.output`/`state.title`
  // are the older {info, parts} shape.  Count whatever is actually there —
  // tool output is the biggest moving part of an agent's context.
  const pieces = []
  const push = (value) => {
    if (typeof value === "string") {
      if (value) pieces.push(value)
      return
    }
    if (value === undefined) return
    const json = JSON.stringify(value)
    if (typeof json === "string" && json) pieces.push(json)
  }
  push(state.output)
  if (Array.isArray(state.content)) {
    for (const block of state.content) {
      if (block && typeof block.text === "string") {
        if (block.text) pieces.push(block.text)
      } else {
        push(block)
      }
    }
  } else {
    push(state.content)
  }
  push(state.error)
  if (typeof state.title === "string" && state.title) pieces.push(state.title)
  return pieces
}

function toolSizes(part) {
  const state = part && part.state && typeof part.state === "object" ? part.state : {}
  const input = state.input === undefined ? "" : JSON.stringify(state.input)
  return {
    call: estTokensOf(input || ""),
    result: toolResultText(state).reduce((sum, piece) => sum + estTokensOf(piece), 0),
  }
}

function fileSizes(part) {
  // The attachment payload travels as server-expanded synthetic text parts;
  // the file part itself is identity only.  data: URLs are not counted —
  // image tokenization is not a character ratio, and counting base64 would
  // poison the estimate.
  const pieces = [part.filename, part.title, part.mime, part.source && part.source.path]
  return pieces.reduce((sum, piece) => sum + estTokensOf(piece), 0) + 1
}

/** Classify one normalized item into [{id, tokens}] contributions.  `role` is
 *  the owning message's role; opts carries the MCP attribution config. */
export function classifyItem(item, role, opts = {}) {
  const out = []
  if (!item || typeof item !== "object") return out
  switch (item.type) {
    case "text": {
      if (item.synthetic === true) {
        out.push({ id: "attachments", tokens: estTokensOf(item.text) })
        return out
      }
      for (const section of splitTextSections(item.text, {
        wrappers: role !== "assistant",
        sectionMarkers: opts.sectionMarkers,
        wrapperKinds: opts.wrapperKinds,
      })) {
        const id = SECTION_BUCKETS[section.kind] ?? (ROLE_TEXT_BUCKETS[role] || "output")
        out.push({ id, tokens: estTokensOf(section.text) })
      }
      return out
    }
    case "reasoning":
      out.push({ id: role === "user" ? "input" : "thoughts", tokens: estTokensOf(item.text) })
      return out
    case "file":
      out.push({ id: "attachments", tokens: fileSizes(item) })
      return out
    case "tool": {
      const name = item.tool || "unknown"
      // A call carrying summary specs is bookkeeping, not content: its
      // summaries are counted once as the compaction bucket
      // (findCompressMarks), and its JSON arguments would double-count them.
      if (compressionSummaries(item.state).length) return out
      const sizes = toolSizes(item)
      if (name === "skill") {
        out.push({ id: "skill", tokens: sizes.call + sizes.result })
        return out
      }
      const server = mcpServerFor(name, opts.mcpServers, opts.mcpToolPatterns)
      if (server) {
        out.push({ id: "mcp:" + server, tokens: sizes.call + sizes.result })
        return out
      }
      if (sizes.call) out.push({ id: "tool-calls", tokens: sizes.call })
      if (sizes.result) out.push({ id: "tool-results", tokens: sizes.result })
      return out
    }
    case "agent":
      out.push({ id: "agent", tokens: estTokensOf(JSON.stringify(item.raw || item)) })
      return out
    case "compaction": // the trigger; the summary rides on the next message
      return out
    case "step-start":
    case "step-finish":
    case "patch": // apply_patch's diff duplicates the tool part's output
      return out
    default:
      out.push({ id: "other", tokens: estTokensOf(JSON.stringify(item.raw || item)) })
      return out
  }
}

// ---- the live request snapshot (server hook) --------------------------------

/** Summarize a `ctx.session.hook("context")` event into the request-side
 *  buckets the transcript can never show: the assembled system instructions
 *  (split into system prompt / instructions / environment / skills catalog /
 *  injected reminders) and the tool schemas actually sent.  Pure — index.js
 *  owns the capture bookkeeping. */
export function snapshotFromHookEvent(event, now = Date.now()) {
  const buckets = new Map()
  const system = Array.isArray(event && event.system) ? event.system : []
  for (const part of system) {
    const text = part && typeof part === "object"
      ? (typeof part.text === "string" ? part.text : JSON.stringify(part))
      : String(part ?? "")
    const sections = splitTextSections(text)
    if (!sections.length) {
      add(buckets, "system-prompt", estTokensOf(text))
      continue
    }
    for (const section of sections) {
      const id = SECTION_BUCKETS[section.kind] ?? "system-prompt"
      add(buckets, id, estTokensOf(section.text))
    }
  }
  const tools = event && event.tools && typeof event.tools === "object" ? event.tools : {}
  const names = Object.keys(tools)
  if (names.length) add(buckets, "tool-schemas", estTokensOf(JSON.stringify(tools)), names.length)
  return {
    at: now,
    agent: (event && event.agent) || null,
    model: event && event.model
      ? { providerID: event.model.providerID || null, modelID: event.model.id || event.model.modelID || null }
      : null,
    buckets,
    toolCount: names.length,
  }
}

// ---- the report ------------------------------------------------------------

function emptyBucketList(buckets) {
  return [...buckets.values()].filter((bucket) => bucket.tokens > 0 || bucket.count > 0)
}

// Biggest first, ALWAYS — bar, legend and table all follow this order (the
// user reads size, not taxonomy).  The residual row sorts along like any
// other: it is real wall space with a real (if humbler) size.
function sortRows(rows) {
  return [...rows].sort((a, b) => b.tokens - a.tokens || a.id.localeCompare(b.id))
}

/** One classification pass over every entry item — the per-item regex work is
 *  the only expensive part of a report, and the per-request history re-walks
 *  the entries once per request.  Caches the two role variants an entry can
 *  need (its own role, or "summary" for the legacy compaction-follow shape). */
export function entryPlans(entries, classifyOpts = {}) {
  const list = Array.isArray(entries) ? entries : []
  const plans = []
  for (let i = 0; i < list.length; i++) {
    const e = list[i] || {}
    const plan = {
      kind: e.kind,
      summary: typeof e.summary === "string" ? e.summary : "",
      summaryTokens: 0,
      summaryFollow: false,
      contribs: [],
      contribsPlain: [],
    }
    if (e.kind === "compaction") {
      plan.summaryTokens = estTokensOf(plan.summary)
      plans.push(plan)
      continue
    }
    // The older shape renders a compaction summary as the assistant message
    // right after the trigger; its text/reasoning is summary, not output.
    const prev = list[i - 1] || {}
    plan.summaryFollow = e.kind === "assistant" && i > 0
      && (prev.items || []).some((item) => item && item.type === "compaction")
      && !(prev.items || []).some((item) => item && item.type !== "compaction")
    plan.contribsPlain = entryContribs(e, e.role, classifyOpts)
    plan.contribs = plan.summaryFollow ? entryContribs(e, "summary", classifyOpts) : plan.contribsPlain
    plans.push(plan)
  }
  return plans
}

function entryContribs(e, role, classifyOpts) {
  const contribs = []
  for (const item of e.items || []) {
    for (const c of classifyItem(item, role, classifyOpts)) {
      const id = role === "summary" && (c.id === "output" || c.id === "thoughts") ? "compaction" : c.id
      contribs.push({ id, tokens: c.tokens })
    }
  }
  return contribs
}

// The summary remap applies only when the walk can see the trigger entry
// itself (boundary < i); at the boundary the follow is not a summary.
function planContribs(plan, index, boundary) {
  return plan.summaryFollow && boundary < index ? plan.contribs : plan.contribsPlain
}

function requestCapture(opts, messageID) {
  const capture = opts.requests?.get?.(messageID)
  return capture?.source === "request" && capture.buckets instanceof Map ? capture : null
}

// A request capture ends before its own response. Add provider-reported
// generation exactly once, distributing output among visible text/call parts.
// Tool RESULTS are executed afterwards, not generated by the model; they
// increase the next context separately, just like a trailing user prompt.
function addResponse(buckets, entry, usage, classifyOpts) {
  const output = new Map()
  let results = 0
  for (const item of entry?.items || []) {
    if (item.type === "text") {
      for (const c of classifyItem(item, "assistant", classifyOpts)) add(output, c.id, c.tokens)
    } else if (item.type === "tool") {
      const name = item.tool || "unknown"
      const server = mcpServerFor(name, classifyOpts.mcpServers, classifyOpts.mcpToolPatterns)
      const callID = name === "skill" ? "skill" : server ? "mcp:" + server : "tool-calls"
      const resultID = name === "skill" ? "skill" : server ? "mcp:" + server : "tool-results"
      const sizes = toolSizes(item)
      if (sizes.call) add(output, callID, sizes.call)
      if (sizes.result) { add(buckets, resultID, sizes.result); results += sizes.result }
    }
  }
  const weights = [...output.values()].filter((b) => b.tokens > 0)
  if (weights.length) {
    const tokens = apportion(weights.map((b) => b.tokens), usage.output)
    for (let i = 0; i < weights.length; i++) if (tokens[i]) add(buckets, weights[i].id, tokens[i], weights[i].count)
  } else if (usage.output > 0) add(buckets, "output", usage.output)
  if (usage.reasoning > 0) add(buckets, "thoughts", usage.reasoning)
  return results
}

/** Build the composition report (see the header's accounting).
 *
 *  opts:
 *    entries          raw payload or normalizeEntries output
 *    snapshot         snapshotFromHookEvent output (optional; request-side
 *                     rows appear only when present)
 *    requests         Map(messageID -> outgoing-request capture), preferred
 *                     over the lossy transcript reconstruction when available
 *    mcpServers / mcpToolPatterns  MCP attribution (classifyItem)
 *    contextWindow    the last request model's usable window in tokens
 *                     (0/absent when unknown): enables window percentages
 *    topN             visible-row cap; the smallest rows collapse into other
 *
 *  Returns { ok: false, reason } when no completed request exists. */
export function buildContextReport(opts = {}) {
  const raw = Array.isArray(opts.entries) && opts.entries.length && opts.entries[0] && opts.entries[0].items
    ? opts.entries
    : normalizeEntries(opts.entries)
  const entries = raw
  const anchor = findAnchor(entries)
  if (!anchor) return { ok: false, reason: "no-completed-call" }
  const contextWindow = Number.isFinite(opts.contextWindow) && opts.contextWindow > 0
    ? opts.contextWindow : 0
  const classifyOpts = {
    mcpServers: opts.mcpServers,
    mcpToolPatterns: opts.mcpToolPatterns,
  }
  const plans = Array.isArray(opts.plans) && opts.plans.length === entries.length
    ? opts.plans
    : entryPlans(entries, classifyOpts)
  const buckets = new Map()
  let trailing = 0
  const capture = anchor.basis === "message" ? requestCapture(opts, anchor.messageID) : null
  // Fallback ONLY: compress markers cannot describe arbitrary retained ranges.
  const marks = findCompressMarks(entries, anchor.messageIndex - 1)
  const boundary = Math.max(compactionBoundary(entries), marks.boundary)
  if (capture) {
    for (const bucket of capture.buckets.values()) add(buckets, bucket.id, bucket.tokens, bucket.count)
    trailing += addResponse(buckets, entries[anchor.messageIndex], anchor.usage, classifyOpts)
    for (let i = anchor.messageIndex + 1; i < entries.length; i++) {
      const p = plans[i]
      if (!p || p.kind === "idle") continue
      if (p.kind === "compaction") {
        add(buckets, "compaction", p.summaryTokens, p.summary ? 1 : 0)
        trailing += p.summaryTokens
      } else for (const c of p.contribsPlain) {
        add(buckets, c.id, c.tokens)
        trailing += c.tokens
      }
    }
  } else {
    for (let i = boundary; i < entries.length; i++) {
      const p = plans[i]
      if (!p || p.kind === "idle") continue
      const after = i > anchor.messageIndex
      add(buckets, "framing", FRAMING_PER_MESSAGE)
      if (after) trailing += FRAMING_PER_MESSAGE
      if (p.kind === "compaction") {
        add(buckets, "compaction", p.summaryTokens, p.summary ? 1 : 0)
        if (after) trailing += p.summaryTokens
        continue
      }
      for (const c of planContribs(p, i, boundary)) {
        add(buckets, c.id, c.tokens)
        if (after) trailing += c.tokens
      }
    }
    // Transcript fallback summaries; superseded summaries may overcount.
    for (const summary of marks.summaries) {
      add(buckets, "compaction", estTokensOf(summary), 1)
    }
    // Never add this assembled-system fallback on top of an outgoing capture.
    if (opts.snapshot && opts.snapshot.buckets) {
      for (const bucket of opts.snapshot.buckets.values()) {
        add(buckets, bucket.id, bucket.tokens, bucket.count)
      }
    }
  }
  // Estimated skipped mass (not a claim that ALL of it was pruned).
  let pruned = 0
  for (let i = 0; i < boundary; i++) {
    const p = plans[i]
    if (p && p.kind !== "idle") pruned += FRAMING_PER_MESSAGE
    for (const c of p.contribsPlain) pruned += c.tokens
  }
  const prompt = anchor.usage.prompt
  const generated = anchor.usage.output + anchor.usage.reasoning
  const total = prompt + generated + trailing
  const visible = sortRows(emptyBucketList(buckets))
  const sumVisible = visible.reduce((sum, bucket) => sum + bucket.tokens, 0)
  const unaccounted = Math.max(0, total - sumVisible)
  const overshoot = Math.max(0, sumVisible - total)
  const topN = Number.isSafeInteger(opts.topN) && opts.topN > 0 ? opts.topN : 0
  let rows = visible
  if (topN && rows.length > topN) {
    const tail = rows.slice(topN - 1)
    rows = rows.slice(0, topN - 1)
    rows.push({
      id: "other",
      label: `other (${tail.length} categories)`,
      group: "tools",
      tokens: tail.reduce((sum, bucket) => sum + bucket.tokens, 0),
      count: tail.reduce((sum, bucket) => sum + bucket.count, 0),
    })
    rows = sortRows(rows)
  }
  const residual = {
    id: capture || opts.snapshot ? "unaccounted" : "hidden",
    label: capture || opts.snapshot
      ? "unaccounted (est error + overhead)"
      : "hidden (system + tools + overhead)",
    group: "residual",
    tokens: unaccounted,
    count: null,
  }
  rows = sortRows([...rows, residual])
  const pct = (tokens) => (total > 0 ? (tokens / total) * 100 : 0)
  rows = rows.map((row) => ({
    ...row,
    pct: pct(row.tokens),
    windowPct: contextWindowPct(row.tokens, contextWindow),
  }))
  const windowFree = contextWindow > 0 ? Math.max(0, contextWindow - total) : null
  return {
    ok: true,
    anchor: {
      messageID: anchor.messageID,
      basis: capture ? "request" : anchor.basis,
      providerID: anchor.model ? anchor.model.providerID : null,
      modelID: anchor.model ? anchor.model.modelID : null,
    },
    prompt,
    generated,
    trailing,
    total,
    output: anchor.usage.output,
    reasoning: anchor.usage.reasoning,
    rows,
    accounting: capture ? "request" : "transcript",
    pruned,
    compressions: marks.summaries.length,
    overshoot,
    overshootPct: pct(overshoot),
    contextWindow,
    windowUsedPct: contextWindowPct(total, contextWindow),
    windowFree,
    windowFreePct: contextWindowPct(windowFree, contextWindow),
    snapshot: capture ? { at: capture.at, toolCount: capture.toolCount }
      : opts.snapshot ? { at: opts.snapshot.at, toolCount: opts.snapshot.toolCount } : null,
  }
}

// ---- per-request history ---------------------------------------------------

/** One point per completed request (assistant message with provider usage):
 *  the EXACT context that request carried (its prompt — input + cache.read +
 *  cache.write) plus an estimated composition of that same view.  The view is
 *  the one the request consumed: the walk stops just before the response and
 *  compress marks are scoped to `k - 1` (a compress inside message k ran too
 *  late to shape its own request — its drop shows in the NEXT point).  The
 *  response each request generated becomes part of the next point.
 *
 *  A compaction removes the earlier records from /context, so requests before
 *  it are replayed from opts.requests (the durable per-request captures) and
 *  flagged archived:true.  Their height is exact when the capture recorded the
 *  provider's prompt total, and estimated:true when only the category sum was
 *  available.
 *
 *  Returns {ok, points: [{request, messageIndex, total, generated,
 *  compressions, task, taskStart, segments: [{id, tokens}]}]}; task/taskStart
 *  come from the busy-window walk (assignTasks); segments carry raw estimates
 *  plus a residual hidden/unaccounted segment when the estimates undershoot
 *  the exact prompt (the chart renderer shrinks them to fit when they
 *  overshoot). */
export function buildHistorySeries(opts = {}) {
  const raw = Array.isArray(opts.entries) && opts.entries.length && opts.entries[0] && opts.entries[0].items
    ? opts.entries
    : normalizeEntries(opts.entries)
  const entries = raw
  const classifyOpts = {
    mcpServers: opts.mcpServers,
    mcpToolPatterns: opts.mcpToolPatterns,
  }
  const plans = Array.isArray(opts.plans) && opts.plans.length === entries.length
    ? opts.plans
    : entryPlans(entries, classifyOpts)
  const points = []
  const tasks = assignTasks(entries)
  const n = entries.length

  // /context projects only the live context: after a compaction it no longer
  // contains the assistant records that preceded it.  RequestSnapshots keeps
  // one capture per request, so replay the captures whose record has dropped
  // out as the earliest points of the series.  Their height is the exact
  // prompt total when reconcile annotated it, otherwise the category sum.
  const liveIDs = new Set(entries.map((entry) => entry.id).filter((id) => typeof id === "string"))
  const earliestVisible = entries.reduce((min, entry) => {
    const created = entry?.time?.created
    return Number.isFinite(created) && (min === null || created < min) ? created : min
  }, null)
  const archived = []
  let order = 0
  for (const [id, capture] of opts.requests || []) {
    if (liveIDs.has(id) || !capture || capture.source !== "request" || !(capture.buckets instanceof Map)) continue
    // A capture from another branch or an abandoned call can be newer than
    // everything still in context; the ID barrier is gone, so the visible
    // transcript's oldest record is the only reliable cut-off.
    if (earliestVisible !== null && Number.isFinite(capture.at) && capture.at > earliestVisible) continue
    const rows = sortRows(emptyBucketList(capture.buckets))
    const estimatedTotal = rows.reduce((sum, bucket) => sum + bucket.tokens, 0)
    const exactTotal = Number(capture.prompt) > 0 ? capture.prompt : 0
    const total = exactTotal || estimatedTotal
    if (!(total > 0)) continue
    archived.push({
      at: Number.isFinite(capture.at) ? capture.at : null,
      order: order++,
      total,
      generated: Number.isFinite(capture.generated) && capture.generated >= 0 ? capture.generated : null,
      estimated: exactTotal <= 0,
      segments: rows.map((bucket) => ({ id: bucket.id, tokens: bucket.tokens })),
    })
  }
  archived.sort((a, b) => (a.at === null ? Infinity : a.at) - (b.at === null ? Infinity : b.at) || a.order - b.order)
  for (let i = 0; i < archived.length; i++) {
    const point = archived[i]
    const sum = point.segments.reduce((total, segment) => total + segment.tokens, 0)
    const segments = point.segments.filter((segment) => segment.tokens > 0)
    if (point.total > sum) segments.push({ id: "unaccounted", tokens: point.total - sum })
    points.push({
      request: i + 1,
      messageIndex: -1,
      total: point.total,
      generated: point.generated,
      accounting: "request",
      archived: true,
      estimated: point.estimated,
      compressions: 0,
      task: 1,
      taskStart: i === 0,
      segments,
    })
  }

  // One prefix pass replaces what used to be a full rescan of the earlier
  // entries per request (findCompressMarks + compactionBoundary + the walk —
  // O(requests × entries), seconds on a long session and recomputed on every
  // render).  Per entry: the walk rows (framing + its plan rows, in both the
  // boundary-remapped and plain variants), the compression summaries' token
  // mass, and the two marker positions the walk start needs.
  const EMPTY_ROWS = []
  const walkRows = (i, remap) => {
    const p = plans[i]
    if (!p || p.kind === "idle") return EMPTY_ROWS
    const rows = [{ id: "framing", tokens: FRAMING_PER_MESSAGE, count: 1 }]
    if (p.kind === "compaction") {
      rows.push({ id: "compaction", tokens: p.summaryTokens, count: p.summary ? 1 : 0 })
      return rows
    }
    for (const c of (remap ? p.contribs : p.contribsPlain)) rows.push({ id: c.id, tokens: c.tokens, count: 1 })
    return rows
  }
  const rowsRemap = new Array(n)
  const rowsPlain = new Array(n) // only where the two variants differ
  // Σ estTokensOf(summary) / count of the compression summaries in [0, i).
  const markTokens = new Array(n + 1).fill(0)
  const markCount = new Array(n + 1).fill(0)
  // walk start for a request at index i: max(compactionBoundary, marks
  // boundary) over [0, i-1] — the defaults (0 / -1) included, exactly like
  // compactionBoundary()/findCompressMarks() on an empty range.
  const boundAt = new Array(n + 1).fill(0)
  let markLast = -1
  let compLast = 0
  for (let i = 0; i < n; i++) {
    boundAt[i] = Math.max(compLast, markLast)
    markTokens[i + 1] = markTokens[i]
    markCount[i + 1] = markCount[i]
    const e = entries[i] || {}
    for (const item of e.items || []) {
      if (!item || item.type !== "tool") continue
      const state = item.state && typeof item.state === "object" ? item.state : {}
      if (state.status === "error" || state.status === "failed") continue
      const summaries = compressionSummaries(state)
      if (!summaries.length) continue
      markLast = i
      for (const summary of summaries) {
        markTokens[i + 1] += estTokensOf(summary)
        markCount[i + 1] += 1
      }
    }
    if (e.kind === "compaction") compLast = i
    else if ((e.items || []).some((item) => item && item.type === "compaction")) compLast = i
    rowsRemap[i] = walkRows(i, true)
    const p = plans[i]
    if (p && p.summaryFollow) rowsPlain[i] = walkRows(i, false)
  }

  // The walk window [boundary, k-1] slides monotonically across points
  // (boundary and k only grow), so rows enter and leave the running map once
  // each instead of being re-summed per request.
  const win = new Map()
  const bump = (map, row, sign) => {
    let bucket = map.get(row.id)
    if (!bucket) {
      bucket = { id: row.id, tokens: 0, count: 0 }
      map.set(row.id, bucket)
    }
    bucket.tokens += sign * row.tokens
    bucket.count += sign * row.count
  }
  let winLo = 0
  let winHi = -1

  let request = archived.length
  let lastPointTask = archived.length ? 1 : 0
  for (let k = 0; k < n; k++) {
    const e = entries[k] || {}
    if (e.kind !== "assistant" || e.error) continue
    const usage = e.tokens || usageOf(null)
    if (usage.prompt <= 0) continue // zeroed creation update / aborted call
    request++
    const capture = requestCapture(opts, e.id)
    // Slide the window onto [boundary, k-1]: rows enter at the right edge in
    // their boundary-remapped variant and leave at the left edge the same way.
    while (winHi < k - 1) {
      winHi++
      for (const row of rowsRemap[winHi]) bump(win, row, +1)
    }
    const boundary = boundAt[k]
    while (winLo < boundary) {
      for (const row of rowsRemap[winLo]) bump(win, row, -1)
      winLo++
    }
    const buckets = new Map()
    if (capture) {
      for (const bucket of capture.buckets.values()) add(buckets, bucket.id, bucket.tokens, bucket.count)
    } else {
      for (const bucket of win.values()) buckets.set(bucket.id, { ...bucket })
      // planContribs remaps a summary-follow message only when the walk can
      // see its trigger — strictly after the boundary; at the boundary itself
      // it is not a summary.  Swap that one entry's rows back to plain.
      if (boundary <= k - 1 && rowsPlain[boundary]) {
        for (const row of rowsRemap[boundary]) bump(buckets, row, -1)
        for (const row of rowsPlain[boundary]) bump(buckets, row, +1)
      }
      // Transcript fallback summaries; superseded summaries may overcount.
      if (markCount[k] > 0) add(buckets, "compaction", markTokens[k], markCount[k])
      if (opts.snapshot && opts.snapshot.buckets) {
        for (const bucket of opts.snapshot.buckets.values()) {
          add(buckets, bucket.id, bucket.tokens, bucket.count)
        }
      }
    }
    const total = usage.prompt
    const visible = sortRows(emptyBucketList(buckets))
    const sumVisible = visible.reduce((sum, bucket) => sum + bucket.tokens, 0)
    const segments = visible.map((bucket) => ({ id: bucket.id, tokens: bucket.tokens }))
    const residual = total - sumVisible
    if (residual > 0) {
      segments.push({ id: capture || opts.snapshot ? "unaccounted" : "hidden", tokens: residual })
    }
    points.push({
      request,
      messageIndex: k,
      total,
      generated: usage.output + usage.reasoning,
      accounting: capture ? "request" : "transcript",
      compressions: markCount[k],
      task: tasks[k],
      taskStart: tasks[k] !== lastPointTask,
      segments: segments.filter((segment) => segment.tokens > 0),
    })
    lastPointTask = tasks[k]
  }
  return { ok: points.length > 0, points }
}

// ---- bar geometry ----------------------------------------------------------

/** Largest-remainder apportionment: integer cells that always sum to `width`
 *  and never zero a bucket that is over its exact share.
 *  (the companion TUI's context module contract.) */
export function apportion(weights, width) {
  const cells = weights.map(() => 0)
  const total = weights.reduce((sum, weight) => sum + (weight > 0 ? weight : 0), 0)
  if (width <= 0 || total <= 0) return cells
  const remainders = []
  let used = 0
  for (let i = 0; i < weights.length; i++) {
    const raw = weights[i] > 0 ? (weights[i] / total) * width : 0
    cells[i] = Math.floor(raw)
    used += cells[i]
    remainders.push({ i, frac: raw - cells[i] })
  }
  remainders.sort((a, b) => b.frac - a.frac || a.i - b.i)
  for (let k = 0; used < width && k < width * 2; k++) {
    const slot = remainders[k % remainders.length]
    if (weights[slot.i] > 0) { cells[slot.i]++; used++ }
  }
  return cells
}

/** The bar's segments: one per report row (residual included — it is real
 *  wall space), cells apportioned by token weight and always summing to
 *  `width`. */
export function barSegments(report, width) {
  if (!report || !report.ok || !Array.isArray(report.rows)) return []
  const entries = report.rows.filter((row) => row.tokens > 0)
  const cells = apportion(entries.map((row) => row.tokens), Math.floor(width) || 0)
  return entries.map((row, i) => ({ ...row, cells: cells[i] }))
}

// ---- rendering -------------------------------------------------------------

export function fmt(value) {
  return Math.round(Number(value) || 0).toLocaleString("en-US")
}

export function fmtPct(value, width = 5) {
  if (value == null) return "—".padStart(width + 1)
  return `${(Number(value) || 0).toFixed(1).padStart(width)}%`
}

/** Compact token count for the sidebar caption: 943 · 57.2k · 1.2m. */
export function fmtCompact(value) {
  const n = Math.round(Number(value) || 0)
  if (n < 10000) return fmt(n)
  if (n < 1000000) return `${(n / 1000).toFixed(1)}k`
  return `${(n / 1000000).toFixed(1)}m`
}

/** Shorter k-style count for hover hints — the hint line has no room for
 *  digit grouping: 30 · 1.5k · 57.2k · 1.2m. */
function hintTokens(value) {
  const n = Math.round(Number(value) || 0)
  if (n < 1000) return String(n)
  if (n < 1000000) return `${(n / 1000).toFixed(1)}k`
  return `${(n / 1000000).toFixed(1)}m`
}

/** ANSI color for a bucket id: fixed hues so categories never collapse into
 *  one color on a missing theme entry; MCP servers rotate a small set by a
 *  stable hash of the server name. */
const TONE_HEX = {
  input: "#5fafff",
  reminders: "#ff5f5f",
  attachments: "#af87ff",
  thoughts: "#d787ff",
  output: "#5fff87",
  compaction: "#c6c6c6",
  // Steel blue-gray: structurally distinct from the pure grays (compaction /
  // other / unaccounted) it would otherwise read as.
  framing: "#8fa8bf",
  skill: "#ffff5f",
  "tool-calls": "#ffaf5f",
  "tool-results": "#ff8787",
  agent: "#5fd7af",
  other: "#8a8a8a",
  "system-prompt": "#ffd75f",
  // White, not a peach: must stay visually distinct from the tool-calls orange
  // (they read as identical otherwise) and from gold/cyan bar neighbors.
  instructions: "#ffffff",
  environment: "#5fffff",
  "skills-catalog": "#ff5fd7",
  "tool-schemas": "#8787ff",
  unaccounted: "#5f5f5f",
  hidden: "#5f5f5f",
}

const MCP_TONES = ["#00d7ff", "#ff87d7", "#87d75f", "#d7afff"]

export function toneHex(tone) {
  const key = String(tone || "")
  if (Object.prototype.hasOwnProperty.call(TONE_HEX, key)) return TONE_HEX[key]
  if (key.startsWith("mcp:")) {
    let hash = 0
    for (const ch of key.slice(4)) hash = (hash + ch.codePointAt(0)) % 997
    return MCP_TONES[hash % MCP_TONES.length]
  }
  return null
}

/** The bar as same-color runs: [{text: "█".repeat(cells), tone}], each with
 *  hover meta {id, hint} naming the category and its token count — the
 *  sidebar swaps its caption to hint while the mouse is over a color. */

// Shared hover hint for bar runs and the label row under the full-screen bar:
// category name and its absolute size, e.g. "thoughts 8.2k".  The share is
// dropped — the bar's widths already show it.
function shareHint(segment) {
  const label = BUCKET_META[segment.id] ? BUCKET_META[segment.id].label : segment.id
  return `${label} ${hintTokens(segment.tokens)}`
}

export function barRuns(report, width) {
  return barSegments(report, width)
    .filter((segment) => segment.cells > 0)
    .map((segment) => ({
      text: "█".repeat(segment.cells),
      tone: segment.id,
      meta: {
        id: segment.id,
        hint: shareHint(segment),
      },
    }))
}

/** The sidebar caption: `57.2k/200k · 28.6%` (or `57.2k` alone when the
 *  usable window is unknown). */
export function renderCaption(report) {
  if (!report || !report.ok) return ""
  const used = fmtCompact(report.total)
  if (!(report.contextWindow > 0)) return `${used}`
  return `${used}/${fmtCompact(report.contextWindow)} · ${report.windowUsedPct.toFixed(1)}%`
}

function part(text, tone, meta) {
  const out = { text: String(text ?? ""), tone: tone || "base" }
  // Optional hover metadata for chart cells: {id, hint}.  The TUI hit-tests
  // runs by mouse column and shows hint in the footer (histogram rows only).
  if (meta) out.meta = meta
  return out
}

/** Clip a row's spans to `width` columns (sess-stats contract: rows are
 *  plain text clipped to the measured width so nothing wraps mid-art). */
export function clipParts(parts, width) {
  const span = Math.floor(Number(width))
  if (!Number.isFinite(span) || span <= 0) return parts
  const out = []
  let used = 0
  for (const p of parts) {
    const text = String(p?.text ?? "")
    if (used >= span) break
    const room = span - used
    const take = text.length <= room ? text : text.slice(0, room)
    out.push({ ...p, text: take })
    used += take.length
  }
  return out
}

/** Human name for a bucket id; unknown ids print raw. */
export function bucketLabel(id) {
  return BUCKET_META[id] ? BUCKET_META[id].label : String(id ?? "")
}

const LABEL_W = 26

// The histogram block: header + plot + x axis + note rows.  HISTORY_H is the
// default block height; HISTORY_MIN leaves enough room for a readable plot.
const HISTORY_H = 16
const HISTORY_MIN = 9

/**
 * The histogram's x-axis window start (0-based point index) for zoom level
 * `zoom` — sess-stats' zoomFrom contract, copied so both plugins feel
 * identical: level 0 shows the whole session (the axis reaches back to
 * request #1); level L keeps the last max(2, ceil(N / 2^L)) requests.  The
 * right edge — the newest request — is always the anchor, so zooming in
 * slides the starting point forward while zooming out walks it back.
 */
export function zoomFrom(total, zoom = 0) {
  const n = Math.max(0, Math.floor(Number(total) || 0))
  const level = Math.max(0, Math.min(8, Math.round(Number(zoom) || 0)))
  if (n <= 2) return 0
  return Math.max(0, n - Math.max(2, Math.ceil(n / 2 ** level)))
}

/** The bottom histogram: requests spread across the available width (newest
 *  at the right edge), height = the exact prompt that request carried, colors =
 *  estimated composition in one shared stack order so a color band means the
 *  same category all the way across (the biggest component of the window
 *  shown at the bottom, residual included).  Only the full block character — the chart
 *  stacks solid cells, no half blocks (font-fallback glyphs render at wrong
 *  heights).  `height` is the TOTAL block height (header + plot + axis +
 *  notes) so callers can pack it into exact screens; `opts.zoom` (zoomFrom)
 *  windows the x axis onto the recent requests and `opts.pin` moves one
 *  category to the bottom band (the category a histogram click pins). */
export function renderHistoryChart(series, width, height = HISTORY_H, opts = {}) {
  const w = clampWidth(width)
  const all = series && Array.isArray(series.points) ? series.points : []
  if (!all.length) {
    return [{ parts: [part("context history: no completed requests yet.", "muted")] }]
  }
  // Arrow-key zoom, anchored on the newest request (sess-stats zoomFrom).
  const from = zoomFrom(all.length, opts.zoom)
  const points = all.slice(from)
  const maxTotal = points.reduce((max, point) => Math.max(max, point.total), 0)
  // Statistics-style labels hug the axis; a dynamic gutter avoids a wide
  // empty label column. ASCII axes avoid the font fallback of shaded/braille
  // glyphs; the colored bars keep the user's preferred full block.
  const labelW = Math.max(3, fmtCompact(maxTotal).length)
  const chartW = Math.max(8, w - labelW - 2)
  // Downsample when requests outnumber columns: one column per contiguous
  // range showing its peak request, so drops and spikes survive.
  let columns = points
  let per = 1
  if (points.length > chartW) {
    per = Math.ceil(points.length / chartW)
    columns = []
    for (let i = 0; i < points.length; i += per) {
      const slice = points.slice(i, i + per)
      const peak = slice.reduce((a, b) => (b.total > a.total ? b : a))
      columns.push({ ...peak, firstTask: slice[0].task, firstTaskStart: slice[0].taskStart })
    }
  }
  // Shared stack order: the biggest component of what the chart currently
  // shows sits at the BOTTOM — always, including after zoom.  The residual
  // (hidden/unaccounted) takes part in the same ranking like any category
  // (it used to be pinned to the top as a capstone, which broke the rule
  // whenever it was the biggest).  Measured over every point of the zoom
  // window, not the downsampled columns, so resizing the panel cannot
  // re-sort the bands.
  const mass = new Map()
  for (const point of points) {
    for (const segment of point.segments) {
      mass.set(segment.id, (mass.get(segment.id) || 0) + segment.tokens)
    }
  }
  const byMass = (a, b) => mass.get(b) - mass.get(a) || a.localeCompare(b)
  // A clicked color (opts.pin, a bucket id) pins its category to the bottom
  // band of every stack — the first one to stack; the rest keep the size
  // ranking.  An unknown id changes nothing.
  const pinned = typeof opts.pin === "string" && mass.has(opts.pin) ? opts.pin : null
  const order = pinned
    ? [pinned, ...[...mass.keys()].filter((id) => id !== pinned).sort(byMass)]
    : [...mass.keys()].sort(byMass)
  // The block height budget splits into chrome (header + x axis + note rows)
  // and plot rows: the caller hands over whole rows and gets exactly as many
  // back (while the budget covers the 3-row plot minimum).
  const chrome = 2 + (per > 1 ? 1 : 0)
  const budget = Number.isFinite(height) && height > 0 ? Math.floor(height) : HISTORY_H
  const h = Math.max(3, budget - chrome)
  // Per column: integer rows from the exact height share (min 1 so tiny
  // requests stay visible), then each category's rows by largest remainder,
  // bottom-up in the shared order.  Estimates that overshoot the exact prompt
  // shrink proportionally — the bar height is never a lie.
  const stacks = columns.map((col) => {
    const weights = order.map((id) => {
      const segment = col.segments.find((s) => s.id === id)
      return segment ? segment.tokens : 0
    })
    const sum = weights.reduce((a, b) => a + b, 0)
    const scaled = sum > col.total && sum > 0 ? weights.map((t) => (t / sum) * col.total) : weights
    const rowsHigh = maxTotal > 0 ? Math.max(1, Math.round((col.total / maxTotal) * h)) : 0
    return { cells: apportion(scaled, rowsHigh), rowsHigh }
  })
  const rows = []
  rows.push({
    history: true,
    parts: [
      part("history  ", "title"),
      part("context size per request", "value"),
      // The zoom window early: the tail below routinely clips at narrow
      // widths, and "showing which requests" is essential state.
      ...(from > 0
        ? [part(` · showing ${points[0].request}\u2013${points[points.length - 1].request}`, "title")]
        : []),
      // Pin state early as well (like the zoom window): the muted tail below
      // routinely clips at narrow widths.
      ...(pinned ? [part(` · ${bucketLabel(pinned)} pinned to the bottom`, "title")] : []),
      part(" — height = the exact prompt each request carried · colors = estimated composition", "muted"),
    ],
  })
  // Spread request buckets across the whole plot, just like Statistics.
  // Zooming gives fewer, wider bars rather than an empty left-hand plot.
  const columnAt = (x) => Math.min(columns.length - 1, Math.floor(x * columns.length / chartW))
  const columnStart = (i) => Math.ceil(i * chartW / columns.length)
  // Task boundaries (sess-stats): a muted "|" at the first request of each
  // busy-window task, drawn BEHIND the bars — only in the cells above that
  // column's stacked bar, so no data cell is given up.  Only where a task
  // actually begins — a zoomed window can open mid-task and gets no phantom
  // mark at x = 0.
  const colTask = (col) => col.firstTask ?? col.task ?? 0
  const colStarts = (col) => col.firstTaskStart ?? col.taskStart ?? false
  const boundary = Array.from({ length: chartW }, (_, x) => {
    const j = columnAt(x)
    if (j === columnAt(x - 1)) return false
    return x === 0 ? colStarts(columns[0]) : colTask(columns[j]) !== colTask(columns[j - 1])
  })
  // Hover hints for chart cells: every colored run names its category, its
  // size in that request, and which request it belongs to (the TUI shows the
  // hint under the mouse in the footer).
  const labelOf = (id) => (BUCKET_META[id] ? BUCKET_META[id].label : id)
  const segHint = (col, id, tokens) =>
    `${labelOf(id)} · ${fmtCompact(tokens)} tokens · ${(col.total > 0 ? (tokens / col.total) * 100 : 0).toFixed(1)}% of request ${col.request}'s ${fmtCompact(col.total)} context`
    + (per > 1 ? ` · peak of ${per} requests` : "")
  const gridRows = new Set([h - 1, Math.max(0, Math.round(h / 2) - 1)])
  if (h >= 12) {
    gridRows.add(Math.round(h / 4) - 1)
    gridRows.add(Math.round(3 * h / 4) - 1)
  }
  for (let r = h - 1; r >= 0; r--) {
    const grid = gridRows.has(r)
    const label = grid ? fmtCompact(maxTotal * (r + 1) / h) : ""
    const parts = [part(label.padStart(labelW) + (grid ? " +" : " |"), "muted")]
    let run = { text: "", tone: "base", meta: null, column: -1 }
    const flushRun = () => {
      if (run.text) parts.push(part(run.text, run.tone, run.meta))
      run = { text: "", tone: "base", meta: null, column: -1 }
    }
    for (let x = 0; x < chartW; x++) {
      const ci = columnAt(x)
      const stack = stacks[ci]
      // Gridlines only fill empty cells: never erase category colors/data.
      let tone = grid ? "muted" : "base"
      let ch = grid ? "-" : " "
      let meta = null
      if (r < stack.rowsHigh) {
        ch = "█"
        let acc = 0
        for (let j = 0; j < order.length; j++) {
          acc += stack.cells[j]
          if (r < acc) {
            tone = order[j]
            const seg = (columns[ci].segments ?? []).find((s) => s.id === order[j])
            meta = { id: order[j], hint: segHint(columns[ci], order[j], seg ? seg.tokens : 0) }
            break
          }
        }
      }
      // A task start draws its vertical indicator behind the bar: only from
      // the height the stacked bar reaches to, upward (sess-stats gridline
      // semantics — indicators never erase category colors/data).
      if (boundary[x] && r >= stack.rowsHigh) {
        ch = "|"
        tone = "muted"
        meta = { id: "task", hint: `task ${colTask(columns[ci])} starts here (request ${columns[ci].request})` }
      }
      // Runs merge within one column only: every colored run is exactly one
      // (request, category) slice, so hover can name both precisely.
      const sameMeta = (!run.meta && !meta) || (run.meta && meta && run.meta.id === meta.id)
      if (tone === run.tone && sameMeta && run.column === ci) run.text += ch
      else { flushRun(); run = { text: ch, tone, meta, column: ci } }
    }
    flushRun()
    rows.push({ history: true, parts })
  }
  // The x axis: request numbers every tenth column and at the newest one
  // (the newest label wins a collision).  A zoomed-in window is dense —
  // every column tries to label, one clear column apart.
  const axis = Array.from({ length: chartW }, () => "-")
  const writeLabel = (x, text) => {
    let start = x
    if (start + text.length > chartW) start = chartW - text.length
    for (let i = 0; i < text.length && start + i < chartW; i++) {
      if (start + i >= 0) axis[start + i] = text[i]
    }
  }
  const last = columns[columns.length - 1]
  const lastText = String(last.request)
  let lastStart = columnStart(columns.length - 1)
  if (lastStart + lastText.length > chartW) lastStart = chartW - lastText.length
  const dense = columns.length <= 12
  let lastEnd = -1
  columns.forEach((col, x) => {
    if (!dense && x !== 0 && col.request % 10 !== 0) return
    const text = String(col.request)
    const start = columnStart(x)
    if (start < lastEnd + 1) return
    if (start < lastStart + lastText.length && lastStart < start + text.length) return
    writeLabel(start, text)
    lastEnd = start + text.length
  })
  writeLabel(lastStart, lastText)
  rows.push({ history: true, parts: [part("0".padStart(labelW) + " +", "muted"), part(axis.join(""), "muted")] })
  if (per > 1) {
    rows.push({
      history: true,
      parts: [part(`note: ${points.length} requests in ${columns.length} columns — each column shows its range's peak request.`, "muted")],
    })
  }
  if (points.some((point) => point.estimated)) {
    rows.push({
      history: true,
      parts: [part("note: requests before the last compaction are rebuilt from stored captures; their heights are estimates when the exact prompt was not recorded.", "muted")],
    })
  }
  return rows
}

/** The full-screen detail rows (the companion TUI's /context view minus the
 *  auto-compaction footnote, which has no native-TUI meaning here): head,
 *  totals, the big colored bar with aligned labels, the per-category table and
 *  the honest footnotes.  Each row is {parts:[{text, tone}]} — one text
 *  renderable with colored spans (sess-stats rendering contract). */
export function renderDetailRows(report, width, opts = {}) {
  const w = clampWidth(width)
  const rows = []
  if (!report || !report.ok) {
    rows.push({ parts: [part("context: no completed request yet — send a prompt first.", "muted")] })
    return rows
  }
  const modelKey = report.anchor.providerID
    ? `${report.anchor.providerID}/${report.anchor.modelID || "?"}`
    : ""
  rows.push({
    parts: [
      part("context composition · ", "title"),
      part(modelKey || "unknown model", "value"),
      part(` · ${report.anchor.messageID || "?"}`, "muted"),
      ...(report.anchor.basis === "message"
        ? [part(" (message-level usage)", "warn")]
        : []),
    ],
  })
  rows.push({
    parts: [
      part("total  ", "title"),
      part(fmt(report.total), "value"),
      part(" tokens in context = ", "muted"),
      part(fmt(report.prompt), "value"),
      part(" prompt (exact) + ", "muted"),
      part(fmt(report.generated), "value"),
      part(" generated (exact)", "muted"),
      ...(report.trailing > 0
        ? [part(` + ${fmt(report.trailing)} trailing (est)`, "muted")]
        : []),
    ],
  })
  if (report.contextWindow > 0) {
    rows.push({
      parts: [
        part("window  ", "title"),
        part(`usable ${fmt(report.contextWindow)}`, "value"),
        part(" · used ", "muted"),
        part(`${fmt(report.total)} (${report.windowUsedPct.toFixed(1)}%)`, "value"),
        part(" · free ", "muted"),
        part(`${fmt(report.windowFree)} (${report.windowFreePct.toFixed(1)}%)`, "value"),
      ],
    })
  } else {
    rows.push({
      parts: [
        part("window  ", "title"),
        part("unknown — usable-window metadata unavailable", "muted"),
      ],
    })
  }
  rows.push({ parts: [part("")] })
  // The bar over the composition, full width.  Runs keep their hover meta so
  // the full-screen view can name the color under the mouse, like the sidebar.
  rows.push({ parts: barRuns(report, w).map((run) => part(run.text, run.tone, run.meta)) })
  // Labels start directly below their bar sections. Keep each span exactly
  // as wide as its section: show the name in full, else as many characters
  // as fit (only when more than 3 fit — a stub of 3 or less reads as noise),
  // else nothing.  Never spill into a neighbor.
  rows.push({
    parts: barSegments(report, w)
      .filter((segment) => segment.cells > 0)
      .map((segment) => part(
        (segment.label.length <= segment.cells
          ? segment.label
          : segment.cells > 3 ? segment.label.slice(0, segment.cells) : ""
        ).padEnd(segment.cells),
        segment.id,
        { id: segment.id, hint: shareHint(segment) },
      )),
  })
  rows.push({ parts: [part("")] })
  // The per-category table packs several entries per line at wide widths —
  // the freed rows go to the histogram below (whose block fills the view's
  // last screen).  Every slot has identical field widths, computed from the
  // content here, so columns stay aligned across slots and lines alike.
  const labW = LABEL_W - 2
  const tokW = Math.max(6, ...report.rows.map((row) => fmt(row.tokens).length))
  const ctxW = Math.max(3, ...report.rows.map((row) => fmtPct(row.pct).length))
  const winW = Math.max(3, ...report.rows.map((row) => fmtPct(row.windowPct).length))
  const cntW = Math.max(5, ...report.rows.map((row) =>
    (row.count == null ? "" : `${row.count} ${row.count === 1 ? "part" : "parts"}`).length))
  const headerCell = [
    part("  " + "category".padEnd(labW) + "  ", "title"),
    part("tokens".padStart(tokW) + " ", "title"),
    part("ctx".padStart(ctxW) + " ", "title"),
    part("win".padStart(winW) + " ", "title"),
    part("count".padStart(cntW), "title"),
  ]
  const rowCell = (row) => [
    part("█ " + row.label.slice(0, labW).padEnd(labW) + "  ", row.id),
    part(fmt(row.tokens).padStart(tokW) + " ", "value"),
    part(fmtPct(row.pct).padStart(ctxW) + " ", "base"),
    part(fmtPct(row.windowPct).padStart(winW) + " ", row.windowPct == null ? "muted" : "base"),
    part((row.count == null ? "" : `${row.count} ${row.count === 1 ? "part" : "parts"}`).padStart(cntW), "muted"),
  ]
  const cellW = 2 + labW + 2 + tokW + 1 + ctxW + 1 + winW + 1 + cntW
  const slots = Math.max(1, Math.floor((w + 2) / (cellW + 2)))
  const cells = [headerCell, ...report.rows.map(rowCell)]
  for (let i = 0; i < cells.length; i += slots) {
    const line = []
    for (const cell of cells.slice(i, i + slots)) {
      if (line.length) line.push(part("  ", "muted"))
      line.push(...cell)
    }
    rows.push({ parts: line })
  }
  // The methodology notes (estimates basis, message-level usage, snapshot
  // provenance, generation split, compressed-away mass) were cut at the
  // user's request — they ate vertical space and read as boilerplate.  Only
  // the overshoot warning survives: it flags a genuine accuracy breakdown,
  // and only when it fires.
  if (report.overshoot > 0) {
    rows.push({ parts: [part("")] })
    rows.push({
      parts: [part(`note: estimates exceed the reported totals by ${report.overshootPct.toFixed(1)}%; rows are upper bounds.`, "warn")],
    })
  }
  // The per-request histogram closes the view (the user reads size over time
  // last, after the table explains the palette).  It fills the rest of the
  // view's last screen — or one more whole screen when that remainder is too
  // small for a readable chart — so no vertical space is ever left empty and
  // page-down lands exactly on the block (/sstats' screen contract).
  if (opts.history) {
    rows.push({ parts: [part("")] })
    const wantH = Number(opts.height)
    const vh = Number.isFinite(wantH) && wantH > 0 ? clampHeight(wantH) : 0
    let blockH = HISTORY_H
    if (vh > 0) {
      const raw = vh - (rows.length % vh)
      blockH = raw >= HISTORY_MIN ? raw : raw + vh
    }
    for (const row of renderHistoryChart(opts.history, w, blockH, { zoom: opts.zoom, pin: opts.pin })) rows.push(row)
  }
  // Keep row flags (the history block's history:true marks the wheel-zoom
  // surface for the TUI) while clipping the spans to the panel width.
  return rows.map((row) => ({ ...row, parts: clipParts(row.parts, w) }))
}
