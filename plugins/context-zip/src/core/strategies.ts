// Automatic housekeeping passes that run at the start of every compression:
// duplicate-output folding, failed-call input scrubbing, and superseded-read
// archiving. Everything removed from the view lands in the archive first.

import type { Config } from "./../config.js"
import type { CallRecord } from "./toolmeta.js"
import type { SessionData } from "../store/state.js"
import { markCallPruned, addFreed, absorbedIds } from "../store/state.js"
import { putArchive, applyEvictions } from "../store/archive.js"
import type { CallCacheEntry } from "../store/toolcache.js"
import { callIsProtected } from "../view/protect.js"
import { findSupersessions, liveSupersessions, type Supersession } from "./staleness.js"
import { measureTokens } from "./tokens.js"

export interface HousekeepingResult {
  deduped: number
  scrubbed: number
  omitted: number
  shadowCandidates: number
  agedOut: number
}

/** Deterministic stringify with sorted keys and empty values dropped. */
export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return "null"
  if (typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== null && v !== undefined && typeof v !== "function")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`
}

function cacheByCallId(state: SessionData): Map<string, CallCacheEntry> {
  const map = new Map<string, CallCacheEntry>()
  for (const entry of state.callCache ?? []) map.set(entry.callID, entry)
  return map
}

function currentTurn(state: SessionData): number {
  let turn = 0
  for (const entry of state.callCache ?? []) turn = Math.max(turn, entry.turn)
  return turn
}

function archiveCallOutput(
  state: SessionData,
  call: CallRecord,
  kind: "dedup-output" | "swept-output" | "omitted-read",
  reason: "duplicate" | "sweep" | "edited" | "covered" | "repeated" | "aged",
  path?: string,
): boolean {
  const content = typeof call.output === "string" ? call.output : JSON.stringify(call.output ?? "")
  const nextIdRef = { value: state.nextArchiveId }
  const entry = putArchive(state.sessionId, state.archive, nextIdRef, {
    kind,
    reason,
    tool: call.tool,
    callID: call.callID,
    path,
    content,
  })
  state.nextArchiveId = nextIdRef.value
  if (!entry) return false
  state.callArchive[call.callID] = entry.id
  return true
}

/**
 * Fold duplicate calls (same tool + same arguments): everything except the
 * newest occurrence is archived and stubbed out of the view.
 */
function dedupePass(state: SessionData, config: Config, calls: readonly CallRecord[]): number {
  if (!config.strategies.dedupe.enabled) return 0
  if (state.manual !== false && !config.manual.autoStrategies) return 0
  const cache = cacheByCallId(state)
  const protectedSet = config.strategies.dedupe.protectedTools
  const groups = new Map<string, CallRecord[]>()
  for (const call of calls) {
    if (call.status !== "completed") continue
    if (call.callID in state.prunedCalls || call.callID in state.callArchive) continue
    if (!cache.has(call.callID)) continue
    if (callIsProtected(call.tool, call.input, { tools: protectedSet, files: config.protectedPaths })) continue
    const key = `${call.tool}.${stableStringify(call.input)}`
    const list = groups.get(key) ?? []
    list.push(call)
    groups.set(key, list)
  }
  let folded = 0
  for (const list of groups.values()) {
    if (list.length < 2) continue
    for (const call of list.slice(0, -1)) {
      const tokens = cache.get(call.callID)?.tokens ?? 0
      if (!archiveCallOutput(state, call, "dedup-output", "duplicate")) continue
      markCallPruned(state, call.callID, tokens, "dedup")
      addFreed(state, tokens)
      folded += 1
    }
  }
  return folded
}

/** Scrub string input values of old failed calls (the error itself stays). */
function scrubPass(state: SessionData, config: Config, calls: readonly CallRecord[]): number {
  if (!config.strategies.scrubErrors.enabled) return 0
  if (state.manual !== false && !config.manual.autoStrategies) return 0
  const cache = cacheByCallId(state)
  const turn = currentTurn(state)
  const protectedSet = config.strategies.scrubErrors.protectedTools
  let scrubbed = 0
  for (const call of calls) {
    if (call.status !== "error") continue
    if (state.purgedInputs.includes(call.callID)) continue
    const entry = cache.get(call.callID)
    if (!entry) continue
    if (turn - entry.turn < config.strategies.scrubErrors.turns) continue
    if (callIsProtected(call.tool, call.input, { tools: protectedSet, files: config.protectedPaths })) continue
    const content = JSON.stringify(call.input ?? null)
    const nextIdRef = { value: state.nextArchiveId }
    const stored = putArchive(state.sessionId, state.archive, nextIdRef, {
      kind: "purged-input",
      reason: "failure",
      tool: call.tool,
      callID: call.callID,
      content,
    })
    state.nextArchiveId = nextIdRef.value
    if (!stored) continue
    state.purgedInputs.push(call.callID)
    addFreed(state, measureTokens(content))
    scrubbed += 1
  }
  return scrubbed
}

/**
 * Archive superseded file reads (pre-edit state, covered re-reads, repeated
 * snapshots) and leave byte-stable stubs behind. Shadow mode only counts.
 */
function supersededPass(
  state: SessionData,
  config: Config,
  calls: readonly CallRecord[],
): { archived: number; shadow: number } {
  const mode =
    state.archiveOverride === true
      ? "enforce"
      : state.archiveOverride === false
        ? config.compress.archiveDryRun
          ? "shadow"
          : "off"
        : config.compress.archiveSupersededReads
          ? "enforce"
          : config.compress.archiveDryRun
            ? "shadow"
            : "off"
  if (mode === "off") return { archived: 0, shadow: 0 }
  const absorbed = absorbedIds(state)
  const stale = liveSupersessions(findSupersessions(calls), {
    absorbedCallIds: absorbed.tools,
    archivedCallIds: new Set(Object.keys(state.callArchive)),
  })
  const cache = cacheByCallId(state)
  const protectedSet = config.compress.protectedTools
  let archived = 0
  let shadow = 0
  const pending: Array<{ call: CallRecord; source: Supersession }> = []
  for (const source of stale) {
    const call = calls.find((c) => c.callID === source.callID)
    if (!call || call.status !== "completed") continue
    if (call.callID in state.callArchive || call.callID in state.prunedCalls) continue
    if (!cache.has(call.callID)) continue
    const output = typeof call.output === "string" ? call.output : ""
    if (output.length < config.store.minChars) continue
    if (callIsProtected(call.tool, call.input, { tools: protectedSet, files: config.protectedPaths })) continue
    if (mode === "shadow") {
      shadow += 1
      continue
    }
    pending.push({ call, source })
  }
  for (const { call, source } of pending) {
    if (archiveCallOutput(state, call, "omitted-read", source.reason, source.path)) archived += 1
  }
  if (archived > 0) applyEvictions(state.sessionId, state.archive, config.store.capChars)
  return { archived, shadow }
}

/**
 * Age-out sweep: archive + stub completed tool outputs that have aged past
 * `strategies.ageOut.turns` turns, so raw tool traffic keeps shrinking without
 * waiting for a fold or a manual /cz sweep.  Big outputs only (store.minChars
 * floor); protected tools and paths stay verbatim.  Everything removed remains
 * retrievable through the archive stubs.
 */
function ageOutPass(state: SessionData, config: Config, calls: readonly CallRecord[]): number {
  if (!config.strategies.ageOut.enabled) return 0
  if (state.manual !== false && !config.manual.autoStrategies) return 0
  const cache = cacheByCallId(state)
  const turn = currentTurn(state)
  const rules = {
    tools: [...config.compress.protectedTools, ...config.strategies.ageOut.protectedTools],
    files: config.protectedPaths,
  }
  let swept = 0
  for (const call of calls) {
    if (call.status !== "completed") continue
    if (call.callID in state.prunedCalls || call.callID in state.callArchive) continue
    const entry = cache.get(call.callID)
    if (!entry) continue
    if (turn - entry.turn < config.strategies.ageOut.turns) continue
    if (callIsProtected(call.tool, call.input, rules)) continue
    const output = typeof call.output === "string" ? call.output : JSON.stringify(call.output ?? "")
    if (output.length < config.store.minChars) continue
    if (!archiveCallOutput(state, call, "swept-output", "aged")) continue
    const tokens = entry.tokens ?? 0
    markCallPruned(state, call.callID, tokens, "sweep")
    addFreed(state, tokens)
    swept += 1
  }
  if (swept > 0) applyEvictions(state.sessionId, state.archive, config.store.capChars)
  return swept
}

export function runHousekeeping(
  state: SessionData,
  config: Config,
  calls: readonly CallRecord[],
): HousekeepingResult {
  const deduped = dedupePass(state, config, calls)
  const scrubbed = scrubPass(state, config, calls)
  const { archived, shadow } = supersededPass(state, config, calls)
  const agedOut = ageOutPass(state, config, calls)
  return { deduped, scrubbed, omitted: archived, shadowCandidates: shadow, agedOut }
}
