// Per-session runtime state: compression blocks, marks, refs, nudges, stats.

import type { ArchiveEntry } from "./archive.js"
import type { CallCacheEntry } from "./toolcache.js"

import type { Message } from "../core/messages.js"
import type { EconomicVerdict } from "../core/economics.js"
import type { NudgeKind } from "../prompts.js"

export type ManualState = false | "active" | "compress-pending"
export type BlockMode = "range" | "message" | "redistil"

export interface SummaryBlock {
  blockNo: number
  batchNo: number
  active: boolean
  userReleased: boolean
  mode: BlockMode
  topic: string
  groupTopic?: string
  startRef: string
  endRef: string
  anchorId: string
  originMessageId?: string
  originCallId?: string
  containedBlocks: number[]
  absorbedBlocks: number[]
  absorbedInto: number[]
  newMessages: string[]
  newCalls: string[]
  allMessages: string[]
  allCalls: string[]
  sourceTokens: number
  resultTokens: number
  elapsedMs?: number
  madeAt: number
  endedAt?: number
  endedByBlockNo?: number
  /** Stored, wrapped summary text (header + body + block-ref footer). */
  summary: string
}

export interface CompactionTriggerState {
  /** Last completed response already decided on (one decision per response). */
  lastResponseId?: string
  /** Armed until fired; disarmed while waiting for the compaction to land. */
  armed?: boolean
  /** Completed responses since the last fire (patience for a lost compaction). */
  sinceFired?: number
  /** Consecutive readings above threshold in the current episode. */
  streak?: number
}

export interface NudgeState {
  lastResponseId?: string
  lastCompletedAt?: number
  /** Responses since the last reminder; absent means no reminder yet. */
  since?: number
  /** Initial above-ceiling opportunities used (0..2), not failed folds. */
  ceilingNudges?: number
  /** Reuse this decision on a retry of the same observation. */
  reminder?: NudgeKind
  /** The response that called compress still measures the pre-fold window. */
  compressionResponseId?: string
}

export interface SessionData {
  sessionId: string
  manual: ManualState
  pendingTrigger?: string
  /** "redistil" relaxes the reluctant last-resort gate for that one trigger. */
  pendingTriggerKind?: "compress" | "redistil"
  supersessionOverride?: boolean
  archiveOverride?: boolean
  archive: ArchiveEntry[]
  /** callID → archive entry id. */
  callArchive: Record<string, string>
  /** callIDs pruned wholesale (dedup/sweep); render uses the linked archive stub. */
  prunedCalls: Record<string, { tokens: number; kind: "dedup" | "sweep" }>
  /** callIDs whose string input values were scrubbed after a failed call. */
  purgedInputs: string[]
  blocks: Record<string, SummaryBlock>
  liveBlocks: number[]
  anchorToBlock: Record<string, number>
  membership: Record<string, { all: number[]; active: number[] }>
  memberTokens: Record<string, number>
  nextBlockNo: number
  nextBatchNo: number
  nextArchiveId: number
  nudges: NudgeState
  compaction: CompactionTriggerState
  stats: { recentFreed: number; freedTotal: number }
  compactionsSeen: number
  /** Producing message of the last successful compress/retrieve call: evidence
   *  for the backstop that a right-after empty turn is a correct silent ending. */
  lastHousekeeping?: { messageID: string; at: number }
  /** Last successful in-context restore: one block per assistant response. */
  restore?: { responseId: string; blockNo: number }
  /** Last successful file export: a retry of the same block returns the same file. */
  lastExport?: { blockNo: number; path: string; bytes: number; blocks: number; missing: number; responseId?: string }
  /** Measured over the last sent context view (pipeline-recorded; persisted). */
  viewStats?: {
    system: number
    user: number
    assistant: number
    tools: number
    total: number
    at: number
    /** Request-side rows added later; old persisted stats may lack them. */
    reasoning?: number
    schemas?: number
  }
  // Runtime-only (never persisted).
  /** Latest economic-trigger estimate (compress.trigger = "economic"). */
  economics?: EconomicVerdict & { at: number }
  refs?: { refById: Record<string, number>; refCounter: number }
  callCache?: CallCacheEntry[]
  /** Pre-prune conversation snapshot (post residue-strip) for the compress tool. */
  lastRaw?: { messages: Message[]; rawIndexById: Map<string, number> }
  /** callID → child report text (empty string = nothing to inject). Runtime only. */
  childReportCache?: Map<string, string>
}

export function newSessionData(sessionId: string, manualDefault = false): SessionData {
  return {
    sessionId,
    manual: manualDefault ? "active" : false,
    archive: [],
    callArchive: {},
    prunedCalls: {},
    purgedInputs: [],
    blocks: {},
    liveBlocks: [],
    anchorToBlock: {},
    membership: {},
    memberTokens: {},
    nextBlockNo: 1,
    nextBatchNo: 1,
    nextArchiveId: 1,
    nudges: {},
    compaction: {},
    stats: { recentFreed: 0, freedTotal: 0 },
    compactionsSeen: 0,
    refs: { refById: {}, refCounter: 1 },
    callCache: [],
  }
}

export function claimBlockNo(state: SessionData): number {
  const id = state.nextBlockNo
  state.nextBlockNo = Number.isInteger(id) && id >= 1 ? id + 1 : 2
  return Number.isInteger(id) && id >= 1 ? id : 1
}

export function claimBatchNo(state: SessionData): number {
  const id = state.nextBatchNo
  state.nextBatchNo = Number.isInteger(id) && id >= 1 ? id + 1 : 2
  return Number.isInteger(id) && id >= 1 ? id : 1
}

export function getBlock(state: SessionData, blockNo: number): SummaryBlock | undefined {
  return state.blocks[String(blockNo)]
}

export function allBlocks(state: SessionData): SummaryBlock[] {
  return Object.values(state.blocks).sort((a, b) => a.blockNo - b.blockNo)
}

export function activeBlocks(state: SessionData): SummaryBlock[] {
  return allBlocks(state).filter((b) => b.active)
}

export function freedTotal(state: SessionData): number {
  return state.stats.freedTotal + state.stats.recentFreed
}

/** Active summary tokens (statistics and economic estimates only). */
export function activeResultTokens(state: SessionData): number {
  return activeBlocks(state).reduce((sum, b) => sum + b.resultTokens, 0)
}

export function markCallPruned(state: SessionData, callID: string, tokens: number, kind: "dedup" | "sweep"): void {
  if (state.prunedCalls[callID]) return
  state.prunedCalls[callID] = { tokens, kind }
  state.stats.freedTotal += state.stats.recentFreed + tokens
  state.stats.recentFreed = 0
}

/** Accounts pruning savings accrued outside explicit marks (input scrubs). */
export function addFreed(state: SessionData, tokens: number): void {
  state.stats.recentFreed += tokens
}

export function flushFreed(state: SessionData): void {
  state.stats.freedTotal += state.stats.recentFreed
  state.stats.recentFreed = 0
}

/**
 * Re-derive which blocks are active:
 *  - the block's origin message must still exist (when recorded),
 *  - a block consumed by a currently active block stays inactive,
 *  - user-deactivated blocks stay inactive.
 * Anchor mapping: one active block per anchor message, newest block wins.
 */
export function reconcileBlocks(state: SessionData, liveMessageIds: ReadonlySet<string>): void {
  const consumedByActive = new Set<number>()
  for (const block of allBlocks(state)) {
    if (!block.active) continue
    for (const consumed of block.absorbedBlocks) consumedByActive.add(consumed)
  }
  const byAnchor = new Map<string, SummaryBlock>()
  for (const block of allBlocks(state)) {
    let active = !block.userReleased
    if (active && block.originMessageId && !liveMessageIds.has(block.originMessageId)) active = false
    if (active && consumedByActive.has(block.blockNo)) {
      active = false
      if (block.endedAt === undefined) {
        block.endedAt = Date.now()
        block.endedByBlockNo = allBlocks(state).find((b) => b.active && b.absorbedBlocks.includes(block.blockNo))?.blockNo
      }
    }
    block.active = active
    if (active) {
      const current = byAnchor.get(block.anchorId)
      if (!current || current.blockNo < block.blockNo) byAnchor.set(block.anchorId, block)
    }
  }
  refreshBlockIndexes(state)
}

/**
 * Recompute only the derived block indexes from the current `active` flags.
 * Never changes a block's active state: callers that deliberately changed one
 * block (a user restore) must not retire unrelated blocks whose origin
 * messages are outside the snapshot they happen to pass.
 */
export function refreshBlockIndexes(state: SessionData): void {
  const byAnchor = new Map<string, SummaryBlock>()
  for (const block of allBlocks(state)) {
    if (!block.active) continue
    const current = byAnchor.get(block.anchorId)
    if (!current || current.blockNo < block.blockNo) byAnchor.set(block.anchorId, block)
  }
  state.liveBlocks = activeBlocks(state).map((b) => b.blockNo)
  state.anchorToBlock = {}
  for (const [anchor, block] of byAnchor) state.anchorToBlock[anchor] = block.blockNo
  for (const [messageId, record] of Object.entries(state.membership)) {
    record.active = record.all.filter((id) => state.blocks[String(id)]?.active)
    if (record.all.length === 0) delete state.membership[messageId]
  }
}

/** Message/tool ids currently absorbed by any active block. */
export function absorbedIds(state: SessionData): { messages: Set<string>; tools: Set<string> } {
  const messages = new Set<string>()
  const tools = new Set<string>()
  for (const block of activeBlocks(state)) {
    for (const id of block.allMessages) messages.add(id)
    for (const id of block.allCalls) tools.add(id)
  }
  return { messages, tools }
}

export interface SummaryTarget {
  displayId: number
  batchNo: number
  topic: string
  sourceTokens: number
  elapsedMs?: number
  grouped: boolean
  blocks: SummaryBlock[]
}

/** Active targets for UI: message-mode blocks sharing a batchNo form one target. */
export function listActiveTargets(state: SessionData): SummaryTarget[] {
  const targets: SummaryTarget[] = []
  const byRun = new Map<number, SummaryTarget>()
  for (const block of activeBlocks(state)) {
    if (block.mode === "message") {
      const existing = byRun.get(block.batchNo)
      if (existing) {
        existing.blocks.push(block)
        existing.sourceTokens += block.sourceTokens
        existing.elapsedMs = Math.max(existing.elapsedMs ?? 0, block.elapsedMs ?? 0) || undefined
        continue
      }
      const target: SummaryTarget = {
        displayId: block.blockNo,
        batchNo: block.batchNo,
        topic: block.groupTopic || block.topic,
        sourceTokens: block.sourceTokens,
        elapsedMs: block.elapsedMs,
        grouped: true,
        blocks: [block],
      }
      byRun.set(block.batchNo, target)
      targets.push(target)
      continue
    }
    targets.push({
      displayId: block.blockNo,
      batchNo: block.batchNo,
      topic: block.topic,
      sourceTokens: block.sourceTokens,
      elapsedMs: block.elapsedMs,
      grouped: false,
      blocks: [block],
    })
  }
  return targets.sort((a, b) => a.displayId - b.displayId)
}

/** Inactive targets whose origin message survived: candidates for recompression. */
export function listReleasableTargets(state: SessionData, liveMessageIds: ReadonlySet<string>): SummaryTarget[] {
  const groups = new Map<number, SummaryBlock[]>()
  for (const block of allBlocks(state)) {
    if (block.active) continue
    if (!block.originMessageId || !liveMessageIds.has(block.originMessageId)) continue
    const key = block.mode === "message" ? block.batchNo : -block.blockNo
    const list = groups.get(key) ?? []
    list.push(block)
    groups.set(key, list)
  }
  const targets: SummaryTarget[] = []
  for (const blocks of groups.values()) {
    const userDeactivated = blocks.some((b) => b.userReleased)
    if (!userDeactivated) continue
    const first = blocks[0]
    targets.push({
      displayId: Math.min(...blocks.map((b) => b.blockNo)),
      batchNo: first.batchNo,
      topic: first.groupTopic || first.topic,
      sourceTokens: blocks.reduce((sum, b) => sum + b.sourceTokens, 0),
      elapsedMs: Math.max(...blocks.map((b) => b.elapsedMs ?? 0)) || undefined,
      grouped: first.mode === "message",
      blocks,
    })
  }
  return targets.sort((a, b) => a.displayId - b.displayId)
}

/** Resolve one block id to its restorable group (message-mode run group). */
export function findTarget(state: SessionData, blockNo: number): SummaryTarget | undefined {
  const block = getBlock(state, blockNo)
  if (!block) return undefined
  const blocks = block.mode === "message" ? allBlocks(state).filter((b) => b.batchNo === block.batchNo && b.mode === "message") : [block]
  return {
    displayId: Math.min(...blocks.map((b) => b.blockNo)),
    batchNo: block.batchNo,
    topic: block.groupTopic || block.topic,
    sourceTokens: blocks.reduce((sum, b) => sum + b.sourceTokens, 0),
    elapsedMs: Math.max(...blocks.map((b) => b.elapsedMs ?? 0)) || undefined,
    grouped: block.mode === "message",
    blocks,
  }
}

/** User decompression: deactivate the whole target, keeping history restorable. */
export function releaseTarget(state: SessionData, target: SummaryTarget, now = Date.now()): void {
  for (const block of target.blocks) {
    block.active = false
    block.userReleased = true
    block.endedAt = now
    block.endedByBlockNo = undefined
  }
}

/** User recompression: re-apply a previously decompressed target. */
export function reapplyTarget(state: SessionData, target: SummaryTarget, now = Date.now()): void {
  for (const block of target.blocks) {
    block.userReleased = false
    block.endedAt = undefined
    block.endedByBlockNo = undefined
  }
  void now
}

/** Nested blocks rolled into `block` become its children and go inactive. */
export function foldNestedBlocks(state: SessionData, block: SummaryBlock, consumedIds: number[], now = Date.now()): void {
  for (const id of consumedIds) {
    const consumed = getBlock(state, id)
    if (!consumed) continue
    consumed.active = false
    consumed.endedAt = now
    consumed.endedByBlockNo = block.blockNo
    if (!block.absorbedInto.includes(id)) block.absorbedInto.push(id)
    if (!consumed.containedBlocks.includes(block.blockNo)) consumed.containedBlocks.push(block.blockNo)
  }
  block.absorbedBlocks = [...new Set([...block.absorbedBlocks, ...consumedIds])]
  for (const [messageId, record] of Object.entries(state.membership)) {
    record.active = record.active.filter((id) => !consumedIds.includes(id))
    void messageId
  }
}

export function markMessagesCompressed(
  state: SessionData,
  messageId: string,
  blockNo: number,
  tokens: number,
): void {
  const record = state.membership[messageId] ?? { all: [], active: [] }
  if (!record.all.includes(blockNo)) record.all.push(blockNo)
  if (!record.active.includes(blockNo)) record.active.push(blockNo)
  state.membership[messageId] = record
  state.memberTokens[messageId] = Math.max(state.memberTokens[messageId] ?? 0, tokens)
}

/**
 * Compaction reset: blocks, marks, refs and anchors are meaningless after the
   * host compacts history. Archive entries survive — retrieval is a feature.
 */
export function resetAfterCompaction(state: SessionData, now = Date.now()): void {
  state.blocks = {}
  state.liveBlocks = []
  state.anchorToBlock = {}
  state.membership = {}
  state.memberTokens = {}
  state.prunedCalls = {}
  state.purgedInputs = []
  state.nudges = {}
  state.compaction = {}
  state.restore = undefined
  state.lastExport = undefined
  state.refs = { refById: {}, refCounter: 1 }
  state.callCache = []
  state.stats.recentFreed = 0
  state.compactionsSeen = now
}
