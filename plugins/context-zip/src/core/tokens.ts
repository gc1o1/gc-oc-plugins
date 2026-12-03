// Token accounting. Provider-reported usage is the ground truth for the live
// context size; these helpers estimate content sizes for guards, priorities
// and statistics with a single consistent counter.
import { getTokenizer } from "@anthropic-ai/tokenizer"
import { isTextPart, isToolCallPart, isToolResultPart, resultDisplay, type Message, type Part } from "./messages.ts"

export const COMPACTED_OUTPUT_NOTE = "[older result content dropped]"

// The package's countTokens() rebuilds its whole Tiktoken dictionary on every
// call (~100ms of fixed overhead) and frees it again — ruinous now that the
// pipeline measures per message. One shared instance keeps each call at real
// encoding cost only. Same encoding as countTokens (NFKC, all specials).
type Tokenizer = ReturnType<typeof getTokenizer>
let shared: Tokenizer | undefined

export function measureTokens(text: string): number {
  try {
    shared ??= getTokenizer()
    return shared.encode(text.normalize("NFKC"), "all").length
  } catch {
    return Math.round(text.length / 4)
  }
}

export function roughTokens(texts: readonly (string | undefined | null)[]): number {
  return measureTokens(texts.filter((t) => typeof t === "string").join(" "))
}

function partPayloads(part: Part): string[] {
  if (isTextPart(part)) return [part.text]
  // Reasoning ("thoughts") text rides the live window like any other payload.
  if ((part as { type?: unknown }).type === "reasoning") {
    const text = (part as { text?: unknown }).text
    return typeof text === "string" ? [text] : []
  }
  if (isToolCallPart(part)) {
    let input: string
    try {
      input = typeof part.input === "string" ? part.input : JSON.stringify(part.input)
    } catch {
      input = String(part.input)
    }
    return [input]
  }
  if (isToolResultPart(part)) {
    const meta = part.metadata as { time?: { compacted?: boolean } } | undefined
    if (meta?.time?.compacted) return [COMPACTED_OUTPUT_NOTE]
    return [resultDisplay(part.result)]
  }
  return []
}

export function payloadTexts(message: Message): string[] {
  const out: string[] = []
  for (const part of message.content) out.push(...partPayloads(part))
  return out
}

export function measureMessageTokens(message: Message): number {
  return roughTokens(payloadTexts(message))
}

export function measureMessagesTokens(messages: readonly Message[]): number {
  const payloads: string[] = []
  for (const message of messages) payloads.push(...payloadTexts(message))
  return roughTokens(payloads)
}

/** One entry of the session message stream (provider usage included). */
export interface UsageEntry {
  id?: string
  type?: string
  tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } }
  time?: { completed?: number }
}

export interface UsageMeasurement {
  responseId: string
  completedAt: number
  tokens: number
}

/** A completed, identified provider response is the only decision clock and
 *  meter. Neither transcript length nor local token estimates can stand in.
 *  Ignore in-flight/invalid records and usage from before a compaction. */
export function reportedMeasurement(entries: readonly UsageEntry[]): UsageMeasurement | undefined {
  let after = -1
  for (let i = 0; i < entries.length; i++) if (entries[i]?.type === "compaction") after = i
  for (let i = entries.length - 1; i > after; i--) {
    const entry = entries[i]
    if (entry?.type !== "assistant") continue
    if (!entry.id || typeof entry.time?.completed !== "number" || !Number.isFinite(entry.time.completed) || entry.time.completed < 0) continue
    const t = entry.tokens
    if (!t || typeof t.input !== "number") continue
    const parts = [t.input, t.output ?? 0, t.reasoning ?? 0, t.cache?.read ?? 0, t.cache?.write ?? 0]
    if (parts.some((value) => typeof value !== "number" || !Number.isFinite(value) || value < 0)) continue
    const tokens = parts.reduce((sum, value) => sum + value, 0)
    if (!Number.isFinite(tokens) || tokens <= 0) continue
    return { responseId: entry.id, completedAt: entry.time.completed, tokens }
  }
  return undefined
}

export function reportedUsage(entries: readonly UsageEntry[]): number {
  return reportedMeasurement(entries)?.tokens ?? 0
}
