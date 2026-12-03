// Message priority map (used by single-message compression and nudges).
// Token-heavy messages rank high; anything that contains a completed
// compression call is always high priority (compression records must survive).
import { measureMessageTokens } from "./tokens.ts"
import { hasToolCall, type Message } from "./messages.ts"
import type { Priority } from "./ids.ts"

export const HEAVY_MESSAGE_TOKENS = 5000
export const MEDIUM_MESSAGE_TOKENS = 500

export interface PriorityOptions {
  compressTool?: string
  /** Raw indexes that are protected (protected user messages, etc.). */
  protectedIndexes?: ReadonlySet<number>
  /** Raw indexes already absorbed by an active compression. */
  absorbedIndexes?: ReadonlySet<number>
  /** Raw indexes hidden from the model (ignored messages). */
  hiddenIndexes?: ReadonlySet<number>
}

export function priorityOf(tokens: number, completedCompress: boolean): Priority {
  if (completedCompress) return "high"
  if (tokens >= HEAVY_MESSAGE_TOKENS) return "high"
  if (tokens >= MEDIUM_MESSAGE_TOKENS) return "medium"
  return "low"
}

/** Priority per raw message index; absent when the message cannot be ranked. */
export function rankMessages(messages: readonly Message[], options: PriorityOptions = {}): Map<number, Priority> {
  const compressTool = options.compressTool ?? "compress"
  const out = new Map<number, Priority>()
  messages.forEach((message, index) => {
    if (options.hiddenIndexes?.has(index)) return
    if (options.absorbedIndexes?.has(index)) return
    const protectedUser = options.protectedIndexes?.has(index) ?? false
    const tokens = measureMessageTokens(message)
    out.set(index, priorityOf(tokens, !protectedUser && hasToolCall(message, compressTool)))
  })
  return out
}

/** High-priority indexes strictly before `beforeIndex` (oldest first, deduped). */
export function heavyIndexesBefore(priorities: ReadonlyMap<number, Priority>, beforeIndex: number): number[] {
  const out: number[] = []
  for (const [index, priority] of [...priorities.entries()].sort((a, b) => a[0] - b[0])) {
    if (index >= beforeIndex) break
    if (priority === "high") out.push(index)
  }
  return out
}
