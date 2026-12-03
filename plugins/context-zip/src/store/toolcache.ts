// Tool-call metadata cache: keeps signatures, inputs and statuses available
// after outputs have been archived, so dedup/error strategies keep working.

import type { CallRecord } from "../core/toolmeta.js"

export interface CallCacheEntry {
  callID: string
  tool: string
  input: unknown
  status: "completed" | "error" | "running"
  error?: string
  turn: number
  tokens: number
}

export const CALL_CACHE_LIMIT = 1000

export interface TurnGuard {
  enabled: boolean
  turns: number
}

/**
 * Sync the cache from the raw call records. `turn` counts assistant messages
 * up to and including the call's message. Calls inside the turn-protection
 * window are not cached, so no strategy can prune them.
 */
export function refreshCallCache(
  cache: CallCacheEntry[],
  records: CallRecord[],
  turnsByMessage: number[],
  currentTurn: number,
  protection: TurnGuard,
): void {
  const known = new Set(cache.map((e) => e.callID))
  for (const record of records) {
    if (known.has(record.callID)) continue
    const turn = turnsByMessage[record.callIndex] ?? currentTurn
    if (protection.enabled && currentTurn - turn < Math.max(1, protection.turns)) continue
    cache.push({
      callID: record.callID,
      tool: record.tool,
      input: record.input,
      status: record.status,
      turn,
      tokens: 0,
      error: typeof record.error === "string" ? record.error : undefined,
    })
    known.add(record.callID)
  }
  while (cache.length > CALL_CACHE_LIMIT) cache.shift()
}

/** Turn counter: one turn per assistant message carrying content. */
export function buildTurnCounter(isAssistant: boolean[]): number[] {
  const turns: number[] = []
  let turn = 0
  for (const assistant of isAssistant) {
    if (assistant) turn += 1
    turns.push(turn)
  }
  return turns
}
