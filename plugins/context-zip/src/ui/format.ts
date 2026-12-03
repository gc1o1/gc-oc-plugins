// Plain-text report builders for commands and notifications. Pure functions.

import { measureTokens, roughTokens } from "../core/tokens.js"
import { type Message, isTextPart, isUserMessage, isAssistantMessage, userMessageIsBlank } from "../core/messages.js"
import { type SummaryTarget } from "../store/state.js"

export function fmtTokens(n: number): string {
  const abs = Math.abs(n)
  if (abs >= 1_000_000) return `${trim1(n / 1_000_000)}M`
  if (abs >= 1_000) return `${trim1(n / 1_000)}K`
  return `${Math.round(n)}`
}

function trim1(x: number): string {
  const s = (Math.round(x * 10) / 10).toFixed(1)
  return s.endsWith(".0") ? s.slice(0, -2) : s
}

export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${trim1(ms / 1000)} s`
  const totalSec = Math.round(ms / 1000)
  const minutes = Math.floor(totalSec / 60)
  if (minutes < 60) return `${minutes}m ${totalSec % 60}s`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${minutes % 60}m`
}

export function barCells(fraction: number, width = 16): string {
  const filled = Math.max(0, Math.min(width, Math.round(fraction * width)))
  return "\u2588".repeat(filled) + " ".repeat(width - filled)
}

export interface ContextBreakdown {
  system: number
  schemas: number
  user: number
  assistant: number
  reasoning: number
  tools: number
  total: number
}

function callPayloadStrings(input: unknown, output: unknown): string[] {
  const parts: string[] = []
  parts.push(typeof input === "string" ? input : JSON.stringify(input ?? ""))
  parts.push(typeof output === "string" ? output : JSON.stringify(output ?? ""))
  return parts
}

export function contextBreakdown(
  messages: readonly Message[],
  systemTexts: readonly string[] = [],
  toolDefs?: Readonly<Record<string, unknown>>,
): ContextBreakdown {
  let system = measureTokens(systemTexts.join("\n"))
  // Request-side row the transcript never shows: the tool-schema block the
  // provider receives on every call.
  const schemas = toolDefs ? measureTokens(JSON.stringify(toolDefs)) : 0
  let user = 0
  let assistant = 0
  let reasoning = 0
  let tools = 0
  for (const msg of messages) {
    for (const part of msg.content) {
      if (isTextPart(part)) {
        const tokens = measureTokens(part.text)
        if (isUserMessage(msg)) user += tokens
        else if (isAssistantMessage(msg)) assistant += tokens
        else system += tokens
      } else if (part.type === "reasoning") {
        // Hidden reasoning is carried in context too — nearly a fifth of a
        // heavy window when thoughts stay invisible.
        const text = (part as { text?: unknown }).text
        if (typeof text === "string") reasoning += measureTokens(text)
      } else if (part.type === "tool-call") {
        tools += roughTokens(callPayloadStrings(part.input, undefined))
      } else if (part.type === "tool-result") {
        const value = (part as { result?: { value?: unknown } }).result?.value
        tools += roughTokens([typeof value === "string" ? value : JSON.stringify(value ?? "")])
      }
    }
  }
  return {
    system,
    schemas,
    user,
    assistant,
    reasoning,
    tools,
    total: system + schemas + user + assistant + reasoning + tools,
  }
}

export interface ContextReportInput {
  breakdown: ContextBreakdown
  reportedTotal?: number
  archivedCalls: number
  archivedTokens: number
  liveBlocks: number
  prunedCalls: number
  /** Economic-trigger estimate line (compress.trigger = "economic"). */
  economics?: string
}

export function contextReport(input: ContextReportInput): string {
  const rows: Array<[string, number]> = [
    ["System", input.breakdown.system],
    ["Schemas", input.breakdown.schemas],
    ["User", input.breakdown.user],
    ["Assistant", input.breakdown.assistant],
    ["Thoughts", input.breakdown.reasoning],
    ["Tools", input.breakdown.tools],
  ]
  const max = Math.max(1, ...rows.map(([, v]) => v))
  const lines = rows.map(
    ([label, value]) => `  ${label.padEnd(10)} ${barCells(value / max)}  ${fmtTokens(value)} tokens`,
  )
  lines.push("")
  lines.push(`  Total in view ~${fmtTokens(input.reportedTotal ?? input.breakdown.total)} tokens`)
  lines.push(
    `  Archived: ${input.archivedCalls} call(s) (~${fmtTokens(input.archivedTokens)} tokens), ` +
      `${input.prunedCalls} call(s) pruned, ${input.liveBlocks} active summary block(s)`,
  )
  if (input.economics) lines.push(`  Economics: ${input.economics}`)
  return ["context-zip \u00b7 context", ...lines].join("\n")
}

export interface SessionStats {
  blockCount: number
  activeBlocks: number
  sourceTokens: number
  resultTokens: number
  freedRecent: number
  freedAll: number
  archiveEntries: number
  archiveChars: number
  elapsedMs: number
}

export interface AllTimeStats {
  freedTotal: number
  blocks: number
  archiveEntries: number
  sessions: number
}

export function statsReport(session: SessionStats, allTime?: AllTimeStats): string {
  const ratio = session.resultTokens > 0 ? `${Math.max(1, Math.round(session.sourceTokens / session.resultTokens))}:1` : "\u221e:1"
  const lines = [
    "context-zip \u00b7 stats",
    "  This session:",
    `    Summary blocks:  ${session.blockCount} (${session.activeBlocks} active)`,
    `    Folded in:       ~${fmtTokens(session.sourceTokens)} tokens`,
    `    Summaries out:   ~${fmtTokens(session.resultTokens)} tokens`,
    `    Ratio:           ${ratio}`,
    `    Pruning freed:   ~${fmtTokens(session.freedRecent)} tokens`,
    `    Archive:         ${session.archiveEntries} entries (${fmtTokens(session.archiveChars)} chars)`,
  ]
  if (session.elapsedMs > 0) lines.push(`    Compress time:   ${fmtDuration(session.elapsedMs)}`)
  if (allTime) {
    lines.push("  All sessions:")
    lines.push(`    Total freed:     ~${fmtTokens(allTime.freedTotal)} tokens`)
    lines.push(`    Summary blocks:  ${allTime.blocks}`)
    lines.push(`    Archive entries: ${allTime.archiveEntries}`)
    lines.push(`    Sessions:        ${allTime.sessions}`)
  }
  return lines.join("\n")
}

export function helpReport(manualOn: boolean, canCompress: boolean): string {
  const rows: Array<[string, string]> = [
    ["cz context", "token breakdown of the current view"],
    ["cz stats", "compression and pruning stats"],
    ["cz store [query]", "browse or search the archive"],
    ["cz sweep [N]", "archive tool outputs (since the last user message / last N)"],
    ["cz gc", "drop state of sessions that no longer exist"],
    ["cz manual [on|off]", `manual compression mode (now ${manualOn ? "ON" : "OFF"})`],
    ["cz on | cz off", "activate or deactivate the plugin (all sessions)"],
    ["cz notify [level] [channel]", "notification verbosity (off|minimal|detailed) and channel (chat|toast)"],
    ["cz decompress [n]", "list or release a summary block"],
    ["cz recompress [n]", "re-apply a released summary block"],
    ["cz help", "this list"],
  ]
  if (canCompress) rows.splice(6, 0, ["cz-compress [focus]", "queue a manual compression (optional keep hint)"])
  const width = Math.max(...rows.map(([name]) => name.length))
  const lines = rows.map(([name, desc]) => `  ${name.padEnd(width)}  ${desc}`)
  return ["context-zip \u00b7 commands", ...lines].join("\n")
}

export interface SweepItem {
  tool: string
  key: string
}

export interface SweepOutcome {
  swept: number
  skippedProtected: number
  tokensFreed: number
  items: SweepItem[]
  noAnchor?: boolean
}

export function sweepReport(outcome: SweepOutcome): string {
  if (outcome.noAnchor) return "Nothing swept: no earlier user message anchors this turn."
  const head =
    outcome.swept > 0
      ? `Swept ${outcome.swept} call(s) since the last user message. Freed ~${outcome.tokensFreed.toLocaleString("en-US")} tokens.`
      : "No tool outputs available to sweep."
  const lines = [head]
  if (outcome.skippedProtected > 0) lines.push(`(${outcome.skippedProtected} protected call(s) skipped)`)
  for (const item of outcome.items) {
    const key = item.key.length > 60 ? `${item.key.slice(0, 57)}...` : item.key
    lines.push(`\u2192 ${item.tool}: ${key}`)
  }
  return lines.join("\n")
}

export interface GcOutcome {
  removedSessions: number
  removedDirs: number
  skipped: boolean
}

export function gcReport(outcome: GcOutcome): string {
  return outcome.skipped
    ? "Storage sweep skipped: no live session list available. Nothing was deleted."
    : `Storage sweep: removed ${outcome.removedSessions} stale session(s) and ${outcome.removedDirs} archive dir(s).`
}

export function targetListReport(targets: SummaryTarget[], mode: "active" | "releasable"): string {
  const title = mode === "active" ? "Active summary blocks:" : "Released summary blocks:"
  if (targets.length === 0) {
    return mode === "active" ? "No summary blocks are active." : "No released blocks are available to re-apply."
  }
  const width = Math.max(...targets.map((t) => String(t.displayId).length)) + 2
  const lines = targets.map((t) => {
    const topic = t.topic.trim().replace(/\s+/g, " ") || "(no topic)"
    const extra = t.grouped ? ` \u00b7 batch #${t.batchNo}` : ""
    return `  #${String(t.displayId).padEnd(width)} ~${fmtTokens(t.sourceTokens)}${extra}  ${topic}`
  })
  return [title, ...lines].join("\n")
}

export function storeListReport(entries: ReadonlyArray<{ id: string; tool: string; path?: string; chars: number; dropped?: boolean }>): string {
  if (entries.length === 0) return "The archive is empty for this session."
  return entries
    .map((e) => `${e.id}  ${e.tool}  ${e.path ?? "-"}  ${e.chars} chars${e.dropped ? "  [dropped]" : ""}`)
    .join("\n")
}
