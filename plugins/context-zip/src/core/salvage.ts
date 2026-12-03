// The output guard strips tool calls the model wrote as TEXT. Stripping alone
// can kill the turn: the thought stays, nothing executes, the agent loop
// stops. Salvage recognizes context-zip's OWN call shapes inside the leak and
// replays them as REAL tool calls, so the intended action happens and the turn
// continues. Only shapes that name one of our tools (or carry the distinctive
// compression schema) are eligible for replay; every other payload stays
// strictly stripped, and index.ts' dead-turn backstop re-prompts instead.

export const SALVAGE_COMPRESS = "compress"
export const SALVAGE_RETRIEVE = "context_retrieve"

export interface SalvagedCall {
  tool: typeof SALVAGE_COMPRESS | typeof SALVAGE_RETRIEVE
  /** Stringified tool arguments, the tool-call wire shape. */
  input: string
  /** Parsed arguments, the AISDK content-part shape. */
  args: Record<string, unknown>
}

let salvageSeq = 0

/** Tool-call id for a replayed call; unique within a response. */
export function salvageCallId(): string {
  salvageSeq = (salvageSeq + 1) % 1_000_000
  return "ctxzip-salvage-" + Date.now().toString(36) + "-" + salvageSeq.toString(36)
}

// The distinctive compression shapes (shared with the output guard): a JSON
// batch/entry carrying compression boundaries, or a call wrapper that NAMES
// one of our tools. Ordinary JSON is never reserved.
const BOUNDARY_KEY = '"(?:startId|endId|messageId|spans)"'
export const CALL_JSON = new RegExp(
  "\\{[^{}]*" + BOUNDARY_KEY + "\\s*:[\\s\\S]*?\"summary\"\\s*:|\\{\\s*\"topic\"\\s*:[\\s\\S]*?\"content\"\\s*:\\s*\\[",
  "g",
)
export const WRAP_JSON = /\{\s*"(?:name|tool|toolName)"\s*:\s*"(?:compress|context_retrieve)"\s*,/g

const ENVELOPE_OPEN = /<(?:[a-z]+:)?(?:invoke|function)\s*(?:=|\s+name\s*=)\s*"?([a-z_][a-z0-9_.-]*)"?\s*[^>]*>/i
const PARAM_BLOCK = /<(?:[a-z]+:)?parameter(?:\s*=\s*"?([a-z_][a-z0-9_-]*)"?)?[^>]*>([\s\S]*?)(?:<\/(?:[a-z]+:)?parameter\s*>|$)/gi
// Any call wrapper/envelope, foreign names included: a payload that BELONGS
// to a foreign call is never replayable, however compression-shaped it is.
const ANY_WRAP_JSON = /\{\s*"(?:name|tool|toolName)"\s*:\s*"([a-z_][a-z0-9_.-]*)"\s*,/g
const ANY_ENVELOPE_OPEN = /<(?:[a-z]+:)?(?:invoke|function)\s*(?:=|\s+name\s*=)\s*"?([a-z_][a-z0-9_.-]*)"?\s*[^>]*>/gi

function stringAt(value: Record<string, unknown>, key: string): string | undefined {
  return typeof value[key] === "string" ? (value[key] as string) : undefined
}

/** Boundary ids must carry content: an empty id can never match a session
 *  reference, so it counts as absent (and never marks an entry salvageable). */
function boundaryAt(value: Record<string, unknown>, key: string): string | undefined {
  const text = stringAt(value, key)
  return text !== undefined && text.trim().length > 0 ? text : undefined
}

/** Extract one balanced JSON object starting at `at`, string/escape aware. */
export function extractObject(text: string, at: number): string | undefined {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = at; i < text.length; i++) {
    const char = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === "{") depth++
    else if (char === "}") {
      depth--
      if (depth === 0) return text.slice(at, i + 1)
    }
  }
  return undefined
}

function parseObject(raw: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(raw) as unknown
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

/** True when `at` sits inside a call that names a DIFFERENT tool: that payload
 *  belongs to the foreign call and stays strictly stripped. */
function foreignOwner(text: string, at: number): boolean {
  ANY_WRAP_JSON.lastIndex = 0
  for (const match of text.matchAll(ANY_WRAP_JSON)) {
    const name = match[1]!.toLowerCase()
    if (name === SALVAGE_COMPRESS || name === SALVAGE_RETRIEVE) continue
    const start = match.index!
    const raw = extractObject(text, start)
    // An unterminated wrapper owns the rest of the text (closed failure).
    if (raw === undefined ? start < at : start <= at && start + raw.length > at) return true
  }
  ANY_ENVELOPE_OPEN.lastIndex = 0
  for (const match of text.matchAll(ANY_ENVELOPE_OPEN)) {
    const name = match[1]!.toLowerCase()
    if (name === SALVAGE_COMPRESS || name === SALVAGE_RETRIEVE) continue
    const start = match.index!
    const tail = text.slice(start + match[0].length)
    const endRel = tail.search(/<\/(?:[a-z]+:)?(?:invoke|function)\s*>/i)
    // An unterminated envelope owns the rest of the text (closed failure).
    const end = endRel < 0 ? text.length : start + match[0].length + endRel
    if (start <= at && end > at) return true
  }
  return false
}

function parseJsonParam(raw: string | undefined): unknown {
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

function normalizeSpan(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined
  const span: Record<string, unknown> = {}
  for (const key of ["startId", "endId", "messageId"]) {
    const text = boundaryAt(value as Record<string, unknown>, key)
    if (text !== undefined) span[key] = text
  }
  return Object.keys(span).length > 0 ? span : undefined
}

function normalizeEntry(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined
  const source = value as Record<string, unknown>
  const summary = stringAt(source, "summary")
  if (summary === undefined) return undefined
  const entry: Record<string, unknown> = { summary }
  for (const key of ["startId", "endId", "messageId"]) {
    const text = boundaryAt(source, key)
    if (text !== undefined) entry[key] = text
  }
  const topic = stringAt(source, "topic")
  if (topic !== undefined) entry.topic = topic
  if (source.spans !== undefined) {
    if (!Array.isArray(source.spans) || source.spans.length === 0) return undefined
    const spans = source.spans.map(normalizeSpan)
    if (spans.some((span) => span === undefined)) return undefined
    entry.spans = spans
  }
  return entry
}

function entryHasTarget(entry: Record<string, unknown>): boolean {
  return (
    entry.startId !== undefined ||
    entry.endId !== undefined ||
    entry.messageId !== undefined ||
    Array.isArray(entry.spans)
  )
}

/** Unwrap {"name": ..., "arguments": {...}} / {"tool": ..., "args": {...}}. */
function unwrapCall(value: Record<string, unknown>): Record<string, unknown> {
  for (const key of ["arguments", "args", "input"]) {
    const inner = value[key]
    if (inner !== null && typeof inner === "object" && !Array.isArray(inner)) return inner as Record<string, unknown>
  }
  return value
}

/** Validate a compress call shape; returns the stringified tool input. */
export function salvageCompress(value: unknown): string | undefined {
  const source =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? unwrapCall(value as Record<string, unknown>)
      : undefined
  if (!source) return undefined
  let content: unknown
  if (Array.isArray(source.content)) content = source.content
  else if (Array.isArray(source.entries)) content = source.entries
  else if (typeof source.summary === "string") content = [source]
  if (!Array.isArray(content) || content.length === 0) return undefined
  const entries = content.map(normalizeEntry)
  if (entries.some((entry) => entry === undefined)) return undefined
  const targets = entries.filter((entry) => entryHasTarget(entry!))
  if (targets.length === 0) return undefined
  const args: Record<string, unknown> = { topic: stringAt(source, "topic") ?? "recovered call", content: entries }
  return JSON.stringify(args)
}

/** Validate a context_retrieve call shape; returns the stringified tool input. */
export function salvageRetrieve(value: unknown): string | undefined {
  const source =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? unwrapCall(value as Record<string, unknown>)
      : undefined
  if (!source) return undefined
  const args: Record<string, unknown> = {}
  const restore = positiveBlockNumber(source.restore)
  const mode = source.mode
  const hasBrowse = stringAt(source, "id") !== undefined || stringAt(source, "search") !== undefined || source.list === true
  if (restore !== undefined) {
    // One block per call: a restore mixed with a browse action is ambiguous and
    // stays strictly stripped instead of being replayed as something else.
    if (hasBrowse) return undefined
    args.restore = restore
    if (mode !== undefined) {
      if (mode !== "context" && mode !== "file") return undefined
      args.mode = mode
    }
    return JSON.stringify(args)
  }
  if (mode !== undefined) return undefined // mode without restore is a no-op
  const id = stringAt(source, "id")
  if (id !== undefined) args.id = id
  const search = stringAt(source, "search")
  if (search !== undefined) args.search = search
  if (source.list === true) args.list = true
  // An argument-less "retrieve" is a no-op: strict strip instead.
  return Object.keys(args).length > 0 ? JSON.stringify(args) : undefined
}

/** A positive block number from a number or an @bN@ / N string, else undefined. */
function positiveBlockNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 1 ? value : undefined
  if (typeof value !== "string") return undefined
  const match = /^@?b?(\d+)@?$/i.exec(value.trim())
  if (!match) return undefined
  const n = Number.parseInt(match[1] as string, 10)
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined
}

function call(input: string, tool: SalvagedCall["tool"]): SalvagedCall {
  return { tool, input, args: parseObject(input) ?? {} }
}

/** Replayable JSON leak: batch/entry JSON or a wrapper naming one of our tools. */
function salvageFromJson(text: string): { at: number; salvaged: SalvagedCall } | undefined {
  CALL_JSON.lastIndex = 0
  WRAP_JSON.lastIndex = 0
  const bare = CALL_JSON.exec(text)
  const wrap = WRAP_JSON.exec(text)
  const hit = bare && (!wrap || bare.index <= wrap.index) ? bare : wrap
  if (!hit) return undefined
  const raw = extractObject(text, hit.index)
  const parsed = raw === undefined ? undefined : parseObject(raw)
  if (!parsed) return undefined
  const named = stringAt(parsed, "name") ?? stringAt(parsed, "tool") ?? stringAt(parsed, "toolName")
  const input =
    named === SALVAGE_RETRIEVE
      ? salvageRetrieve(parsed)
      : named !== undefined && named !== SALVAGE_COMPRESS
        ? undefined // foreign tool names stay strictly stripped
        : salvageCompress(parsed)
  if (input === undefined) return undefined
  return { at: hit.index, salvaged: call(input, named === SALVAGE_RETRIEVE ? SALVAGE_RETRIEVE : SALVAGE_COMPRESS) }
}

/** Replayable envelope leak: a call envelope written as text with its params. */
function salvageFromEnvelope(text: string): { at: number; salvaged: SalvagedCall } | undefined {
  const open = ENVELOPE_OPEN.exec(text)
  if (!open) return undefined
  const tool = open[1]!.toLowerCase()
  const named: Record<string, string> = {}
  const positional: string[] = []
  for (const match of text.slice(open.index).matchAll(PARAM_BLOCK)) {
    const name = (match[1] ?? "").toLowerCase()
    const value = (match[2] ?? "").trim()
    if (name) named[name] = value
    else if (value) positional.push(value)
  }
  let input: string | undefined
  if (tool === SALVAGE_COMPRESS) {
    let content = parseJsonParam(named.content ?? named.entries)
    const summary = named.summary
    if (content === undefined && summary !== undefined) {
      content = [
        {
          summary,
          startId: named.startId,
          endId: named.endId,
          messageId: named.messageId,
          spans: parseJsonParam(named.spans),
        },
      ]
    }
    if (content === undefined && positional.length > 0) content = parseJsonParam(positional[positional.length - 1])
    input = salvageCompress({ topic: named.topic ?? named.t, content })
  } else if (tool === SALVAGE_RETRIEVE) {
    const args: Record<string, unknown> = {}
    const restore = named.restore ?? positional.find((value) => /^@b\d+@$/i.test(value.trim()))
    if (restore !== undefined) args.restore = restore
    const id = named.id ?? positional.find((value) => /^zip-\d+$/.test(value))
    if (id !== undefined) args.id = id
    const search = named.search ?? (id === undefined && restore === undefined && positional.length === 1 ? positional[0] : undefined)
    if (search !== undefined) args.search = search
    if (named.list === "true" || named.list === "") args.list = true
    if (named.mode !== undefined) args.mode = named.mode
    input = salvageRetrieve(args)
  }
  if (input === undefined) return undefined
  return {
    at: open.index,
    salvaged: call(input, tool === SALVAGE_RETRIEVE ? SALVAGE_RETRIEVE : SALVAGE_COMPRESS),
  }
}

/** The earliest replayable call in `text`, if any. Payloads owned by a
 *  foreign call (any wrapper/envelope naming a different tool) never qualify. */
export function salvageFrom(text: string): SalvagedCall | undefined {
  const json = salvageFromJson(text)
  const envelope = salvageFromEnvelope(text)
  const hit = json && envelope ? (json.at <= envelope.at ? json : envelope) : (json ?? envelope)
  if (!hit) return undefined
  if (foreignOwner(text, hit.at)) return undefined
  return hit.salvaged
}

/** A turn that ended on "stop" with no visible text and no tool call: the
 *  model wrote its call as text (now stripped) or emitted nothing at all. */
export function isDeadTurn(message: unknown): boolean {
  if (message === null || typeof message !== "object") return false
  const row = message as { type?: unknown; finish?: unknown; content?: unknown }
  if (row.type !== "assistant") return false
  if (row.finish !== undefined && row.finish !== "stop" && row.finish !== "unknown") return false
  const content = Array.isArray(row.content) ? row.content : []
  return !content.some((part) => {
    const item = part as { type?: unknown; text?: unknown }
    return item?.type === "tool" || (item?.type === "text" && typeof item.text === "string" && item.text.trim().length > 0)
  })
}

/** Producing message of the last successful compress/context_retrieve call. */
export interface HousekeepingMark {
  messageID: string
  at: number
}

/** An empty final turn that is the CORRECT silent ending: it directly follows
 *  the message that made a successful housekeeping call, the mark is fresh and
 *  the user's request was already answered by visible assistant text after
 *  their last message (the housekeeping message itself may carry the answer).
 *  Missing or mismatched evidence fails toward re-prompting. */
export function isIntentionalSilence(
  entries: readonly unknown[],
  mark: HousekeepingMark | undefined,
  now = Date.now(),
): boolean {
  if (mark === undefined || typeof mark.messageID !== "string" || mark.messageID.length === 0) return false
  if (typeof mark.at !== "number" || !Number.isFinite(mark.at)) return false
  if (now - mark.at > 15 * 60_000 || mark.at - now > 60_000) return false
  if (entries.length < 2 || !isDeadTurn(entries[entries.length - 1])) return false
  const before = entries[entries.length - 2] as { id?: unknown } | null
  if (before === null || typeof before !== "object" || before.id !== mark.messageID) return false
  let from = 0
  for (let i = entries.length - 2; i >= 0; i--) {
    const row = entries[i] as { type?: unknown } | null
    if (row !== null && typeof row === "object" && row.type === "user") {
      from = i + 1
      break
    }
  }
  for (let i = from; i < entries.length - 1; i++) {
    const row = entries[i] as { type?: unknown; content?: unknown } | null
    if (row === null || typeof row !== "object" || row.type !== "assistant") continue
    const content = Array.isArray(row.content) ? row.content : []
    const answered = content.some((part) => {
      const item = part as { type?: unknown; text?: unknown }
      return item?.type === "text" && typeof item.text === "string" && item.text.trim().length > 0
    })
    if (answered) return true
  }
  return false
}
