
/**
 * The unified compress executor. Entries are range-style ({startId, endId,
 * summary}), message-style ({messageId, summary}) or sparse ({spans:
 * [{startId, endId} | {messageId}], summary} — several disjoint spans folded
 * under ONE summary) and may be mixed freely in one batch; each kind keeps its
 * own semantics. Ranges and sparse spans may nest earlier compressions through
 * block placeholders; message entries never nest.
 *
 * All plans are prepared before anything is applied: a hard failure anywhere
 * leaves the session, archives, block/batch counters and housekeeping
 * untouched.
 */

import type { Config } from "../config.js"
import {
  BLOCK_PLACEHOLDER_RE,
  SUMMARY_HEADER,
  formatBlockRef,
  formatMessageRef,
  isProtectedRef,
  decodeBlockRef,
  decodeMessageRef,
  unwrapSummary,
  wrapSummary,
} from "../core/ids.js"
import {
  userMessageIsBlank,
  isTextPart,
  isToolCallPart,
  isToolResultPart,
  isUserMessage,
  resultDisplay,
  type Message,
} from "../core/messages.js"
import { ensureShrink } from "../core/shrink.js"
import { measureMessagesTokens } from "../core/tokens.js"
import { collectCalls } from "../core/toolmeta.js"
import { runHousekeeping } from "../core/strategies.js"
import { measureMessageTokens, measureTokens } from "../core/tokens.js"
import { putArchive } from "../store/archive.js"
import {
  absorbedIds,
  activeBlocks,
  addFreed,
  claimBlockNo,
  claimBatchNo,
  foldNestedBlocks,
  flushFreed,
  getBlock,
  markMessagesCompressed,
  type SummaryBlock,
  type SessionData,
} from "../store/state.js"
import { gatherProtectedText, type ProtectedContentOptions } from "../view/protect.js"

export interface CompressSpanInput {
  startId?: string
  endId?: string
  messageId?: string
}

export interface CompressEntryInput {
  startId?: string
  endId?: string
  messageId?: string
  /** Sparse entry: several disjoint spans folded under ONE summary. */
  spans?: CompressSpanInput[]
  /** Re-distill entry: existing block numbers rewritten tighter under ONE summary. */
  blocks?: number[]
  summary?: string
  topic?: string
}

export interface CompressArgs {
  topic?: string
  content?: CompressEntryInput[]
}

export interface CompressDeps {
  state: SessionData
  config: Config
  /** Raw conversation snapshot (post-residue-strip, pre-prune). */
  messages: Message[]
  /** id → raw index; derived from `messages` when omitted. */
  rawIndexById?: Map<string, number>
  isSubAgent?: boolean
  originMessageId?: string
  originCallId?: string
  /** Child final reports for task/subagent outputs (experimental.subagents). */
  childReports?: (callID: string) => string | undefined
  now?: number
}

export interface CompressBlockResult {
  blockNo: number
  batchNo: number
  mode: "range" | "message" | "redistil"
  topic: string
  resultTokens: number
  sourceTokens: number
  archivedId?: string
}

/** Token sizes around one compression call, for the notification report. */
export interface CompressSizes {
  /** What the fold replaces as it sits in context now (raw messages + released summaries). */
  chunkBefore: number
  /** What the new summary blocks cost. */
  chunkAfter: number
  /** The original raw material the new summaries stand for; nested folds count their own originals. */
  chunkOriginal: number
  /** Whole-view context tokens before the fold. */
  contextBefore: number
  /** Whole-view context tokens after the fold. */
  contextAfter: number
}

export interface CompressResult {
  messageCount: number
  blocks: CompressBlockResult[]
  issues: string[]
  text: string
  sizes: CompressSizes
}

type EntryStyle = "range" | "message"

interface SkipIssue {
  index: number
  message: string
}

interface View {
  messages: Message[]
  rawIndexById: Map<string, number>
  refByMessage: Record<string, number>
  messageByRef: Map<number, string>
  messageIds: (string | undefined)[]
}

interface RangePlan {
  kind: "range"
  index: number
  entry: CompressEntryInput
  style: EntryStyle
  startRef: string
  endRef: string
  refLabel: string
  startRaw: number
  endRaw: number
  selectedRaw: Set<number>
  anchorId: string
  blockNo: number
  topic: string
  selectedIndexes: number[]
  messageIds: string[]
  callIds: string[]
  requiredBlockIds: number[]
  absorbedBlocks: number[]
  summaryBody: string
  storedSummary: string
  resultTokens: number
  sourceTokens: number
  releasedSummaryTokens: number
  perMessageTokens: Map<string, number>
}

interface MessagePlan {
  kind: "message"
  index: number
  entry: CompressEntryInput
  ref: string
  messageId: string
  rawIndex: number
  blockNo: number
  topic: string
  selectedIndexes: number[]
  messageIds: string[]
  callIds: string[]
  absorbedBlocks: number[]
  summaryBody: string
  storedSummary: string
  resultTokens: number
  sourceTokens: number
  releasedSummaryTokens: number
  perMessageTokens: Map<string, number>
}

interface RedistilPlan {
  kind: "redistil"
  index: number
  entry: CompressEntryInput
  refLabel: string
  startRef: string
  endRef: string
  startRaw: number
  endRaw: number
  anchorId: string
  blockNo: number
  topic: string
  selectedIndexes: number[]
  messageIds: string[]
  callIds: string[]
  absorbedBlocks: number[]
  summaryBody: string
  storedSummary: string
  resultTokens: number
  sourceTokens: number
  releasedSummaryTokens: number
  perMessageTokens: Map<string, number>
}

type Plan = RangePlan | MessagePlan | RedistilPlan

/** A re-distill rewrite may weigh at most this share of the text it replaces. */
const REDISTIL_MAX_SHARE = 0.5

const EXEMPLAR_MESSAGE = formatMessageRef(4)
const EXEMPLAR_BLOCK = formatBlockRef(1)

export function runCompress(args: CompressArgs, deps: CompressDeps): CompressResult {
  // Planning claims block numbers before all entries are validated. A rejected
  // batch restores those counters so a failure leaves no observable state
  // drift; successful calls keep their claimed numbers.
  const blockCounter = deps.state.nextBlockNo
  const batchCounter = deps.state.nextBatchNo
  try {
    return runCompressInner(args, deps)
  } catch (error) {
    deps.state.nextBlockNo = blockCounter
    deps.state.nextBatchNo = batchCounter
    throw error
  }
}

function runCompressInner(args: CompressArgs, deps: CompressDeps): CompressResult {
  const { state, config } = deps
  enforceGuards(deps)
  const groupTopic = validateEntries(args)
  const view = buildView(deps)

  const issues: SkipIssue[] = []
  const rangePlans: RangePlan[] = []
  const messagePlans: MessagePlan[] = []

  // Ranges first (hard errors abort), then message entries (soft skips).
  const entries = args.content as CompressEntryInput[]
  entries.forEach((entry, index) => {
    if (entryStyle(entry) !== "range") return
    rangePlans.push(planRange(entry, index, groupTopic, view, deps))
  })
  rejectOverlaps(rangePlans)

  const seenMessageRefs = new Set<string>()
  entries.forEach((entry, index) => {
    if (entryStyle(entry) !== "message") return
    const outcome = planMessage(entry, index, groupTopic, view, deps, seenMessageRefs)
    if ("issue" in outcome) issues.push(outcome.issue)
    else messagePlans.push(outcome.plan)
  })
  rejectCrossKind(rangePlans, messagePlans)

  // Re-distill entries last: they need the batch's raw footprint to judge
  // whether anything older is still foldable.
  const coveredRaw = new Set<number>()
  for (const plan of rangePlans) for (const raw of plan.selectedRaw) coveredRaw.add(raw)
  for (const plan of messagePlans) coveredRaw.add(plan.rawIndex)
  // Blocks a range folds in this batch, and blocks any entry lists explicitly:
  // one entry may take a block per call, so both stay out of auto-consumption.
  const takenByRanges = new Set<number>()
  for (const plan of rangePlans) for (const id of plan.absorbedBlocks) takenByRanges.add(id)
  const reservedTargets = new Set<number>()
  for (const entry of entries) {
    if (entryStyle(entry) !== "redistil") continue
    for (const n of entry.blocks as number[]) reservedTargets.add(n)
  }
  const redistilPlans: RedistilPlan[] = []
  const claimedTargets = new Set<number>()
  entries.forEach((entry, index) => {
    if (entryStyle(entry) !== "redistil") return
    redistilPlans.push(
      planRedistil(entry, index, groupTopic, view, deps, coveredRaw, claimedTargets, takenByRanges, reservedTargets),
    )
  })
  rejectRedistilConflicts(redistilPlans, rangePlans)

  const plans: Plan[] = [...rangePlans, ...messagePlans, ...redistilPlans]
  if (plans.length === 0) {
    const lines = issues.map((issue) => `- ${issue.message}`)
    throw new Error(
      `Nothing was compressed. ${issues.length} issue(s):\n${lines.join("\n")}`,
    )
  }

  // Absolute per-entry cap on the fully rendered stored summary, which already
  // includes expanded block placeholders and verbatim protected text. Runs
  // before any block or archive mutation, so a mixed batch is rejected whole.
  const summaryCap = Math.max(0, Math.floor(config.compress.summaryMaxTokens))
  if (summaryCap > 0) {
    for (const plan of plans) {
      const rendered = measureTokens(plan.storedSummary)
      if (rendered <= summaryCap) continue
      const label =
        plan.kind === "message"
          ? `content entry ${plan.ref}`
          : `content[${plan.index}] (${plan.refLabel})`
      throw new Error(
        `${label}: the fully rendered summary is ${rendered} tokens, above the per-entry cap of ${summaryCap} tokens (compress.summaryMaxTokens). ` +
          `The cap counts expanded block placeholders and protected text carried verbatim. Split the range into smaller entries, ` +
          `cite fewer existing blocks, or leave protected messages raw; do not discard required detail just to fit.`,
      )
    }
  }

  // Shrink guards run before any state mutation.
  for (const plan of plans) {
    const label =
      plan.kind === "message"
        ? `content entry ${plan.ref}`
        : `content[${plan.index}] (${plan.refLabel})`
    const check = ensureShrink({
      label,
      resultTokens: plan.resultTokens,
      replacedTokens: plan.sourceTokens + plan.releasedSummaryTokens,
      shrinkFloor: config.compress.shrinkFloor,
    })
    if (!check.ok) throw new Error(check.message)
  }

  // Minimum fold size: a whole call that replaces less than minSpanTokens is
  // not worth a round trip — leave the spans raw and batch more history. A
  // session too small to ever batch that much folds freely.
  const minSpan = Math.max(0, Math.floor(config.compress.minSpanTokens))
  const replacedTotal = plans.reduce((sum, plan) => sum + plan.sourceTokens + plan.releasedSummaryTokens, 0)
  if (minSpan > 0 && replacedTotal < minSpan && measureMessagesTokens(view.messages) >= minSpan * 2) {
    throw new Error(
      `Too small to fold: this call would replace only ${replacedTotal} tokens (minimum ${minSpan}). ` +
        `Leave these spans raw and batch them with more resolved history in one call.`,
    )
  }

  // Minimum net saving for the call: a fold that frees almost nothing still
  // pays the cache-rewrite and lost-detail cost of a compression. Measure the
  // whole batch so several small entries that together reclaim real context
  // are still accepted. Sessions too small to ever free that much are exempt,
  // matching the min-span rule.
  const minFree = Math.max(0, Math.floor(config.compress.minFreeTokens))
  const freedTotal = plans.reduce(
    (sum, plan) => sum + plan.sourceTokens + plan.releasedSummaryTokens - plan.resultTokens,
    0,
  )
  if (minFree > 0 && freedTotal < minFree && measureMessagesTokens(view.messages) >= minFree * 2) {
    throw new Error(
      `Too little saving: this call would free only ${Math.max(0, freedTotal)} tokens (minimum ${minFree}, ` +
        `compress.minFreeTokens). Fold a larger span, batch this material with more resolved history in one call, or leave it raw.`,
    )
  }

  // Every validation passed. Only now run the lossless housekeeping passes
  // that piggyback on a successful compression: duplicates, failed inputs and
  // superseded reads are archived and everything stays retrievable. Running
  // them after validation keeps a rejected batch (including an over-cap
  // summary) atomic: no archive, block, counter or stats mutation happens on
  // that path.
  runHousekeeping(deps.state, deps.config, collectCalls(deps.messages))

  // Size report for the notification: what the fold replaces as it sits in
  // context now, what the new summaries cost, and the original raw material
  // behind them (nested folds carry their own originals).
  let chunkBefore = 0
  let chunkAfter = 0
  let chunkOriginal = 0
  const counted = new Set<number>()
  for (const plan of plans) {
    chunkBefore += plan.sourceTokens + plan.releasedSummaryTokens
    chunkAfter += plan.resultTokens
    chunkOriginal += plan.sourceTokens
    for (const id of plan.absorbedBlocks) chunkOriginal += originalTokensOf(state, id, counted)
  }
  const contextBefore = state.viewStats?.total ?? measureMessagesTokens(deps.messages)
  const contextAfter = Math.max(0, contextBefore - chunkBefore + chunkAfter)
  const sizes: CompressSizes = { chunkBefore, chunkAfter, chunkOriginal, contextBefore, contextAfter }

  const batchNo = claimBatchNo(state)
  const now = deps.now ?? Date.now()
  const applied: CompressBlockResult[] = []
  const nextIdRef = { value: state.nextArchiveId }
  let messageCount = 0

  for (const plan of plans.sort(sortByRaw)) {
    const block = buildBlock(plan, batchNo, view, deps, now)
    if (plan.absorbedBlocks.length > 0) foldNestedBlocks(state, block, plan.absorbedBlocks, now)
    for (const messageId of plan.messageIds) {
      markMessagesCompressed(
        state,
        messageId,
        block.blockNo,
        plan.perMessageTokens.get(messageId) ?? 0,
      )
    }
    const redistil = plan.kind === "redistil"
    const content = redistil ? redistiledText(state, plan) : rawSpanText(view, plan.selectedIndexes)
    const archived = putArchive(state.sessionId, state.archive, nextIdRef, {
      kind: redistil ? "redistiled-source" : "compressed-source",
      reason: redistil ? "redistiled" : "folded",
      tool: "compress",
      blockNo: block.blockNo,
      content,
    })
    state.blocks[String(block.blockNo)] = block
    state.liveBlocks.push(block.blockNo)
    state.anchorToBlock[block.anchorId] = block.blockNo
    addFreed(state, redistil ? plan.releasedSummaryTokens - plan.resultTokens : plan.sourceTokens)
    messageCount += plan.messageIds.length
    applied.push({
      blockNo: block.blockNo,
      batchNo,
      mode: plan.kind,
      topic: plan.topic,
      resultTokens: plan.resultTokens,
      sourceTokens: plan.sourceTokens,
      archivedId: archived?.id,
    })
  }
  state.nextArchiveId = nextIdRef.value
  flushFreed(state)

  if (state.manual === "compress-pending") {
    state.manual = config.manual.enabled ? "active" : false
    state.pendingTrigger = undefined
    state.pendingTriggerKind = undefined
  }

  const redistilPlansApplied = plans.filter((plan): plan is RedistilPlan => plan.kind === "redistil")
  const redistiledBlocks = redistilPlansApplied.reduce((n, plan) => n + plan.absorbedBlocks.length, 0)
  const lines = [
    redistiledBlocks > 0 && messageCount === 0
      ? `Summary block created (${SUMMARY_HEADER}) re-distilling ${redistiledBlocks} block${redistiledBlocks === 1 ? "" : "s"}.`
      : `Summary block created (${SUMMARY_HEADER}) spanning ${messageCount} message${messageCount === 1 ? "" : "s"}.`,
  ]
  if (redistiledBlocks > 0) {
    const before = redistilPlansApplied.reduce((n, plan) => n + plan.releasedSummaryTokens, 0)
    const after = redistilPlansApplied.reduce((n, plan) => n + plan.resultTokens, 0)
    lines.push(`Re-distilled ${before} \u2192 ${after} tokens. The replaced text stays in the archive (context_retrieve).`)
  }
  if (issues.length > 0) {
    lines.push(`Entries skipped: ${issues.length}`)
    for (const issue of issues) lines.push(`- ${issue.message}`)
  }
  return {
    messageCount,
    blocks: applied,
    issues: issues.map((issue) => issue.message),
    text: lines.join("\n"),
    sizes,
  }
}

/** Cumulative original raw tokens behind a block: its own source plus the
 *  originals of every block it absorbed (each counted once). */
function originalTokensOf(state: SessionData, blockNo: number, counted: Set<number>): number {
  if (counted.has(blockNo)) return 0
  counted.add(blockNo)
  const block = getBlock(state, blockNo)
  if (!block) return 0
  let total = block.sourceTokens
  for (const id of block.absorbedBlocks) total += originalTokensOf(state, id, counted)
  return total
}

function enforceGuards(deps: CompressDeps): void {
  const { state, config } = deps
  if (!config.enabled) {
    throw new Error("context-zip is OFF. Turn it on with /cz on before compressing.")
  }
  if (config.compress.permission === "deny") {
    throw new Error("Compression is disabled by configuration (compress.permission is deny).")
  }
  if (config.compress.permission === "ask") {
    throw new Error(
      "Compression permission 'ask' cannot be honored by this plugin yet. Set compress.permission to \"allow\".",
    )
  }
  if (deps.isSubAgent && !config.experimental.subagents) {
    throw new Error("Subagent sessions cannot run compression.")
  }
  if (state.manual && state.manual !== "compress-pending") {
    throw new Error(
      "Manual mode: compression is blocked. It runs only after the manual trigger appears in the conversation.",
    )
  }
}

function validateEntries(args: CompressArgs): string {
  const topic = typeof args.topic === "string" ? args.topic.trim() : ""
  if (topic.length === 0) {
    throw new Error("topic must be present and non-empty.")
  }
  if (!Array.isArray(args.content) || args.content.length === 0) {
    throw new Error("content must be a non-empty array.")
  }
  args.content.forEach((entry, index) => {
    if (entry === null || typeof entry !== "object") {
      throw new Error(`content[${index}] must be an object.`)
    }
    const style = entryStyle(entry)
    const hasSpans = entry.spans !== undefined
    const hasBlocks = Array.isArray(entry.blocks) && entry.blocks.length > 0
    if (entry.messageId !== undefined && (entry.startId !== undefined || entry.endId !== undefined)) {
      throw new Error(
        `content[${index}] mixes messageId with startId/endId; pick one style per entry.`,
      )
    }
    if (hasBlocks && (entry.messageId !== undefined || entry.startId !== undefined || entry.endId !== undefined || entry.spans !== undefined)) {
      throw new Error(
        `content[${index}] mixes blocks with startId/endId/messageId/spans; pick one style per entry.`,
      )
    }
    if (hasSpans && (entry.messageId !== undefined || entry.startId !== undefined || entry.endId !== undefined)) {
      throw new Error(
        `content[${index}] mixes spans with startId/endId/messageId; pick one style per entry.`,
      )
    }
    if (style === "none") {
      throw new Error(
        `content[${index}] needs startId/endId (range), messageId (message), spans (sparse set), or blocks (re-distill).`,
      )
    }
    const fields =
      style === "range" && !hasSpans
        ? ["startId", "endId", "summary"]
        : ["summary"]
    for (const field of fields) {
      const value = (entry as Record<string, unknown>)[field]
      if (typeof value !== "string" || value.trim().length === 0) {
        throw new Error(`content[${index}].${field} must be present and non-empty.`)
      }
    }
    if (hasBlocks) {
      ;(entry.blocks as number[]).forEach((n, k) => {
        if (!Number.isInteger(n) || (n as number) < 1) {
          throw new Error(`content[${index}].blocks[${k}] must be a positive block number.`)
        }
      })
    }
    if (hasSpans) {
      const spans = entry.spans
      if (!Array.isArray(spans) || spans.length === 0) {
        throw new Error(`content[${index}].spans must be a non-empty array.`)
      }
      spans.forEach((span, k) => {
        const item = (span ?? {}) as CompressSpanInput
        const single = typeof item.messageId === "string" && item.messageId.trim().length > 0
        const pair =
          typeof item.startId === "string" &&
          item.startId.trim().length > 0 &&
          typeof item.endId === "string" &&
          item.endId.trim().length > 0
        if (!single && !pair) {
          throw new Error(`content[${index}].spans[${k}] needs either startId/endId or messageId.`)
        }
      })
    }
  })
  return topic
}

function entryStyle(entry: CompressEntryInput): "range" | "message" | "redistil" | "none" {
  const hasMessage = typeof entry.messageId === "string" && entry.messageId.trim().length > 0
  const hasRange =
    (typeof entry.startId === "string" && entry.startId.trim().length > 0) ||
    (typeof entry.endId === "string" && entry.endId.trim().length > 0)
  const hasSpans = Array.isArray(entry.spans) && entry.spans.length > 0
  const hasBlocks = Array.isArray(entry.blocks) && entry.blocks.length > 0
  if (hasBlocks) return "redistil" // mixing with other selectors is flagged in validation
  if (hasMessage && hasRange) return "range" // flagged separately in validation
  if (hasSpans) return "range" // sparse set: several disjoint spans, one summary
  if (hasMessage) return "message"
  if (hasRange) return "range"
  return "none"
}

function buildView(deps: CompressDeps): View {
  const { state, messages } = deps
  const rawIndexById = deps.rawIndexById ?? new Map<string, number>()
  if (deps.rawIndexById === undefined) {
    messages.forEach((message, index) => {
      if (message.id) rawIndexById.set(message.id, index)
    })
  }
  const refByMessage = state.refs?.refById ?? {}
  const messageByRef = new Map<number, string>()
  for (const [messageId, n] of Object.entries(refByMessage)) {
    if (!messageByRef.has(n)) messageByRef.set(n, messageId)
  }
  return {
    messages,
    rawIndexById,
    refByMessage,
    messageByRef,
    messageIds: messages.map((message) => message.id),
  }
}

interface Boundary {
  rawIndex: number
  messageId: string
  blockNo?: number
}

function resolveBoundary(
  raw: string,
  side: string,
  index: number,
  view: View,
  state: SessionData,
): Boundary {
  const trimmed = raw.trim()
  const parsed = decodeMessageRef(trimmed) ?? decodeBlockRef(trimmed)
  if (!parsed) {
    throw new Error(
      `content[${index}].${side} is not a message or block token. Expected ${EXEMPLAR_MESSAGE} or ${EXEMPLAR_BLOCK}.`,
    )
  }
  if (parsed.kind === "message") {
    const messageId = view.messageByRef.get(parsed.n)
    const rawIndex = messageId === undefined ? undefined : view.rawIndexById.get(messageId)
    if (messageId === undefined || rawIndex === undefined) {
      throw new Error(
        `content[${index}].${side} ${trimmed} does not resolve to anything in the current context. Use an ID that is currently injected.`,
      )
    }
    return { rawIndex, messageId }
  }
  const block = getBlock(state, parsed.n)
  if (!block || !block.active) {
    throw new Error(
      `content[${index}].${side} ${trimmed} does not resolve to anything in the current context. Use an ID that is currently injected.`,
    )
  }
  const rawIndex = view.rawIndexById.get(block.anchorId)
  if (rawIndex === undefined) {
    throw new Error(
      `content[${index}].${side} ${trimmed} does not resolve to anything in the current context. Use an ID that is currently injected.`,
    )
  }
  return { rawIndex, messageId: block.anchorId, blockNo: block.blockNo }
}

function planRange(
  entry: CompressEntryInput,
  index: number,
  groupTopic: string,
  view: View,
  deps: CompressDeps,
): RangePlan {
  const { state, config } = deps
  // One entry = one summary. A sparse entry (spans[]) folds several disjoint
  // spans under that single summary: one protected-carry preamble, one size
  // check — the messages between the spans stay in the view untouched.
  const specs: Array<{
    startRaw: string
    endRaw: string
    side: (which: "startId" | "endId") => string
  }> =
    Array.isArray(entry.spans) && entry.spans.length > 0
      ? entry.spans.map((span, k) => {
          const item = (span ?? {}) as CompressSpanInput
          const single = typeof item.messageId === "string" && item.messageId.trim().length > 0
          const token = single ? (item.messageId as string) : ""
          return {
            startRaw: single ? token : String(item.startId ?? ""),
            endRaw: single ? token : String(item.endId ?? ""),
            side: (which: "startId" | "endId") => `spans[${k}].${which}`,
          }
        })
      : [
          {
            startRaw: String(entry.startId ?? ""),
            endRaw: String(entry.endId ?? ""),
            side: (which: "startId" | "endId") => which,
          },
        ]

  const invalid: string[] = []
  const resolved: Array<{
    startRaw: string
    endRaw: string
    from: Boundary
    to: Boundary
    label: string
  }> = []
  for (const spec of specs) {
    let from: Boundary | undefined
    let to: Boundary | undefined
    try {
      from = resolveBoundary(spec.startRaw, spec.side("startId"), index, view, state)
    } catch (error) {
      invalid.push((error as Error).message)
    }
    try {
      to = resolveBoundary(spec.endRaw, spec.side("endId"), index, view, state)
    } catch (error) {
      invalid.push((error as Error).message)
    }
    if (!from || !to) continue
    if (from.rawIndex > to.rawIndex) {
      invalid.push(
        `content[${index}].${spec.side("startId")} ${spec.startRaw.trim()} comes after ${spec.side("endId")} ${spec.endRaw.trim()}. A range must run forward.`,
      )
      continue
    }
    resolved.push({
      startRaw: spec.startRaw,
      endRaw: spec.endRaw,
      from,
      to,
      label: `${spec.startRaw.trim()}..${spec.endRaw.trim()}`,
    })
  }
  if (invalid.length > 0) {
    throw new Error(invalid.map((line) => `- ${line}`).join("\n"))
  }
  resolved.sort((a, b) => a.from.rawIndex - b.from.rawIndex || a.to.rawIndex - b.to.rawIndex)
  for (let a = 0; a < resolved.length; a++) {
    for (let b = a + 1; b < resolved.length; b++) {
      if (resolved[b].from.rawIndex <= resolved[a].to.rawIndex) {
        throw new Error(
          `content[${index}]: spans ${resolved[a].label} and ${resolved[b].label} overlap. One entry's spans must be disjoint.`,
        )
      }
    }
  }
  const refLabel = resolved.map((span) => span.label).join(", ")

  const selectedIndexes: number[] = []
  const messageIds: string[] = []
  const callIds: string[] = []
  const perMessageTokens = new Map<string, number>()
  for (const span of resolved) {
    for (let i = span.from.rawIndex; i <= span.to.rawIndex && i < view.messages.length; i++) {
      const message = view.messages[i]
      if (!message || userMessageIsBlank(message)) continue
      selectedIndexes.push(i)
      if (message.id) {
        messageIds.push(message.id)
        perMessageTokens.set(message.id, measureMessageTokens(message))
      }
      for (const part of message.content) {
        if ((isToolCallPart(part) || isToolResultPart(part)) && part.id.length > 0) {
          if (!callIds.includes(part.id)) callIds.push(part.id)
        }
      }
    }
  }
  if (selectedIndexes.length === 0) {
    throw new Error(
      `content[${index}] (${refLabel}) covers no conversation messages. Widen the boundaries.`,
    )
  }

  const selectedSet = new Set(messageIds)
  const requiredBlockIds = activeBlocks(state)
    .filter((block) => selectedSet.has(block.anchorId))
    .sort((a, b) => {
      const ai = view.rawIndexById.get(a.anchorId) ?? 0
      const bi = view.rawIndexById.get(b.anchorId) ?? 0
      return ai - bi || a.blockNo - b.blockNo
    })
    .map((block) => block.blockNo)

  const expanded = expandBlockRefs(entry.summary as string, requiredBlockIds, state)
  let body = expanded.body
  const consumed = new Set(expanded.consumed)

  // Blocks used as span boundaries are folded in too: their content is spliced
  // around the authored summary in chronological order (start side before it,
  // end side after), once per block however many spans touch it.
  const pre: string[] = []
  const post: string[] = []
  for (const span of resolved) {
    for (const [boundary, sink] of [
      [span.from, pre],
      [span.to, post],
    ] as const) {
      const blockId = boundary.blockNo
      if (blockId === undefined || consumed.has(blockId)) continue
      const block = getBlock(state, blockId)
      if (!block) continue
      sink.push(unwrapSummary(block.summary))
      consumed.add(blockId)
    }
  }
  if (pre.length > 0) body = `${pre.join("\n\n")}\n\n${body}`
  if (post.length > 0) body = `${body}\n\n${post.join("\n\n")}`

  const missing = expanded.missing.filter((id) => !consumed.has(id))
  if (missing.length > 0) {
    const parts = missing.map((id) => {
      const block = getBlock(state, id)
      consumed.add(id)
      return `### ${formatBlockRef(id)}\n${block ? unwrapSummary(block.summary) : ""}`
    })
    body += `\n\nThese earlier compressed sections were also part of this range:\n${parts.join("\n")}`
  }

  const protectedContent = gatherProtectedText(view.messages, selectedIndexes, {
    keepUserMessages: config.compress.keepUserMessages,
    keepProtectTags: config.compress.keepProtectTags,
    protectedTools: protectionRules(config),
    subagents: config.experimental.subagents,
    subagentTranscript: deps.childReports,
  })
  body += protectedContent

  const blockNo = claimBlockNo(state)
  const storedSummary = wrapSummary(body, blockNo)
  let releasedSummaryTokens = 0
  for (const id of consumed) {
    const block = getBlock(state, id)
    if (block && block.active) releasedSummaryTokens += block.resultTokens
  }

  const absorbed = absorbedIds(state)
  let sourceTokens = 0
  for (const messageId of messageIds) {
    if (absorbed.messages.has(messageId)) continue
    const tokens = Math.max(
      state.memberTokens[messageId] ?? 0,
      perMessageTokens.get(messageId) ?? 0,
    )
    sourceTokens += tokens
  }

  return {
    kind: "range",
    index,
    entry,
    style: "range",
    startRef: resolved[0].startRaw.trim(),
    endRef: resolved[resolved.length - 1].endRaw.trim(),
    refLabel,
    startRaw: resolved[0].from.rawIndex,
    endRaw: resolved[resolved.length - 1].to.rawIndex,
    selectedRaw: new Set(selectedIndexes),
    anchorId: resolved[0].from.messageId,
    blockNo,
    topic: entry.topic?.trim() || groupTopic,
    selectedIndexes,
    messageIds,
    callIds,
    requiredBlockIds,
    absorbedBlocks: [...consumed],
    summaryBody: body,
    storedSummary,
    resultTokens: measureTokens(storedSummary),
    sourceTokens,
    releasedSummaryTokens,
    perMessageTokens,
  }
}

type MessagePlanOutcome = { plan: MessagePlan } | { issue: SkipIssue }

function planMessage(
  entry: CompressEntryInput,
  index: number,
  groupTopic: string,
  view: View,
  deps: CompressDeps,
  seen?: Set<string>,
): MessagePlanOutcome {
  const { state, config } = deps
  const raw = (entry.messageId as string).trim()
  const skip = (message: string): MessagePlanOutcome => ({
    issue: { index, message: `content[${index}] ${message}` },
  })

  if (isProtectedRef(raw)) {
    return skip(`${raw} points at a protected message.`)
  }
  const parsed = decodeMessageRef(raw)
  if (!parsed) {
    if (decodeBlockRef(raw)) {
      return skip(
        `${raw} cannot serve as messageId; only message IDs like ${EXEMPLAR_MESSAGE} qualify here.`,
      )
    }
    return skip(`${raw} is not a message token. Expected an injected message ID like ${EXEMPLAR_MESSAGE}.`)
  }
  const messageId = view.messageByRef.get(parsed.n)
  const rawIndex = messageId === undefined ? undefined : view.rawIndexById.get(messageId)
  if (messageId === undefined || rawIndex === undefined) {
    return skip(
      `${raw} does not resolve to anything in the current context. Use an ID that is currently injected.`,
    )
  }
  const message = view.messages[rawIndex]
  if (
    config.compress.keepUserMessages &&
    message !== undefined &&
    isUserMessage(message) &&
    !userMessageIsBlank(message)
  ) {
    return skip(`${raw} targets a protected user message.`)
  }
  const membership = state.membership[messageId]
  if (absorbedIds(state).messages.has(messageId) || (membership && membership.active.length > 0)) {
    return skip(`${raw} is already covered by an active summary block.`)
  }
  const seenSet = seen ?? new Set<string>()
  if (seenSet.has(raw)) {
    return skip(`${raw} appears more than once in this batch.`)
  }
  seenSet.add(raw)

  const protectedContent = gatherProtectedText(view.messages, [rawIndex], {
    keepUserMessages: false,
    keepProtectTags: config.compress.keepProtectTags,
    protectedTools: protectionRules(config),
    subagents: config.experimental.subagents,
    subagentTranscript: deps.childReports,
  })
  const body = `${(entry.summary as string).trim()}${protectedContent}`
  const blockNo = claimBlockNo(state)
  const storedSummary = wrapSummary(body, blockNo)
  const tokens = message === undefined ? 0 : measureMessageTokens(message)
  const perMessageTokens = new Map<string, number>([[messageId, tokens]])
  const callIds: string[] = []
  for (const part of message?.content ?? []) {
    if ((isToolCallPart(part) || isToolResultPart(part)) && part.id.length > 0 && !callIds.includes(part.id)) {
      callIds.push(part.id)
    }
  }
  const absorbed = absorbedIds(state)
  const sourceTokens = absorbed.messages.has(messageId)
    ? 0
    : Math.max(state.memberTokens[messageId] ?? 0, tokens)

  return {
    plan: {
      kind: "message",
      index,
      entry,
      ref: raw,
      messageId,
      rawIndex,
      blockNo,
      topic: entry.topic?.trim() || groupTopic,
      selectedIndexes: [rawIndex],
      messageIds: [messageId],
      callIds,
      absorbedBlocks: [],
      summaryBody: body,
      storedSummary,
      resultTokens: measureTokens(storedSummary),
      sourceTokens,
      releasedSummaryTokens: 0,
      perMessageTokens,
    },
  }
}

/** Plan one re-distill entry: a tighter rewrite replacing listed active blocks.
 *  Reluctant by construction — see the last-resort gate below. */
function planRedistil(
  entry: CompressEntryInput,
  index: number,
  groupTopic: string,
  view: View,
  deps: CompressDeps,
  coveredRaw: ReadonlySet<number>,
  claimedTargets: Set<number>,
  takenByRanges: ReadonlySet<number>,
  reservedTargets: ReadonlySet<number>,
): RedistilPlan {
  const { state, config } = deps
  const numbers = entry.blocks as number[]
  const refLabel = numbers.map((n) => formatBlockRef(n)).join(", ")
  const label = `content[${index}] (${refLabel})`
  const targets: Array<{ block: SummaryBlock; rawIndex: number }> = []
  for (const n of numbers) {
    if (claimedTargets.has(n)) {
      throw new Error(
        `${label}: ${formatBlockRef(n)} is targeted by more than one entry. Each block may be re-distilled only once per call.`,
      )
    }
    claimedTargets.add(n)
    const block = getBlock(state, n)
    if (!block || !block.active) {
      throw new Error(
        `${label}: ${formatBlockRef(n)} is not an active compressed block. Use block numbers of summaries currently in the context.`,
      )
    }
    const rawIndex = view.rawIndexById.get(block.anchorId)
    if (rawIndex === undefined) {
      throw new Error(
        `${label}: ${formatBlockRef(n)} no longer maps into the conversation snapshot and cannot be re-distilled.`,
      )
    }
    targets.push({ block, rawIndex })
  }
  targets.sort((a, b) => a.rawIndex - b.rawIndex || a.block.blockNo - b.block.blockNo)

  // Predecessors this rewrite fully subsumes retire with it: any active block
  // whose every covered message is covered here is consumed at creation time.
  // Mere overlap never retires a summary — the covered set must be a subset.
  const coveredIds = new Set<string>()
  for (const { block } of targets) for (const id of block.allMessages) coveredIds.add(id)
  const subsumed: SummaryBlock[] = []
  for (const block of activeBlocks(state)) {
    const n = block.blockNo
    if (numbers.includes(n) || reservedTargets.has(n) || claimedTargets.has(n) || takenByRanges.has(n)) continue
    if (block.allMessages.length === 0) continue
    if (!block.allMessages.every((id) => coveredIds.has(id))) continue
    subsumed.push(block)
    claimedTargets.add(n)
  }
  subsumed.sort((a, b) => a.blockNo - b.blockNo)

  const body = `${(entry.summary as string).trim()}`
  if (BLOCK_PLACEHOLDER_RE.test(body)) {
    throw new Error(
      `${label}: the rewrite must contain no block placeholders — write the distilled text out in full.`,
    )
  }

  const releasedSummaryTokens =
    targets.reduce((n, t) => n + t.block.resultTokens, 0) + subsumed.reduce((n, b) => n + b.resultTokens, 0)
  const authoredTokens = measureTokens(body)
  const limit = Math.floor(releasedSummaryTokens * REDISTIL_MAX_SHARE)
  if (authoredTokens > limit) {
    throw new Error(
      `${label}: the rewrite (${authoredTokens} tokens) must weigh at most half of the text it replaces (${releasedSummaryTokens} tokens, limit ${limit}). ` +
        `Distil harder — keep decisions with their rationale, exact values and identifiers, hard constraints and open questions; drop narrative.`,
    )
  }

  // Reluctance gate: re-distillation is the last resort. While anything older
  // than the target material is still foldable raw, fold that first.
  const oldestRaw = minRawOfTargets(targets, view)
  const foldable = foldableRawBefore(view, state, config, oldestRaw, coveredRaw)
  const floorTokens = Math.max(1, Math.floor(config.compress.minSpanTokens))
  if (foldable >= floorTokens && state.pendingTriggerKind !== "redistil") {
    throw new Error(
      `${label}: re-distillation is the last resort. ${foldable} tokens of older conversation are still foldable raw — fold and batch that first, then re-distill.`,
    )
  }

  // Protected carry (user messages, protected tool output) travels through the
  // rewrite untouched: it is re-gathered from the covered messages verbatim.
  const messageIds = new Set<string>()
  for (const { block } of targets) for (const id of block.allMessages) messageIds.add(id)
  const indexes = [...messageIds]
    .map((id) => view.rawIndexById.get(id))
    .filter((i): i is number => i !== undefined)
    .sort((a, b) => a - b)
  const protectedContent = gatherProtectedText(view.messages, indexes, {
    keepUserMessages: config.compress.keepUserMessages,
    keepProtectTags: config.compress.keepProtectTags,
    protectedTools: protectionRules(config),
    subagents: config.experimental.subagents,
    subagentTranscript: deps.childReports,
  })

  const blockNo = claimBlockNo(state)
  const storedSummary = wrapSummary(`${body}${protectedContent}`, blockNo)
  return {
    kind: "redistil",
    index,
    entry,
    refLabel,
    startRef: formatBlockRef(targets[0].block.blockNo),
    endRef: formatBlockRef(targets[targets.length - 1].block.blockNo),
    startRaw: targets[0].rawIndex,
    endRaw: targets[targets.length - 1].rawIndex,
    anchorId: targets[0].block.anchorId,
    blockNo,
    topic: entry.topic?.trim() || groupTopic,
    selectedIndexes: [],
    messageIds: [],
    callIds: [],
    absorbedBlocks: [...targets.map((t) => t.block.blockNo), ...subsumed.map((b) => b.blockNo)],
    summaryBody: `${body}${protectedContent}`,
    storedSummary,
    resultTokens: measureTokens(storedSummary),
    sourceTokens: 0,
    releasedSummaryTokens,
    perMessageTokens: new Map<string, number>(),
  }
}

/** Earliest raw index the target material covers (its oldest covered message). */
function minRawOfTargets(
  targets: Array<{ block: SummaryBlock; rawIndex: number }>,
  view: View,
): number {
  let min = Infinity
  for (const { block, rawIndex } of targets) {
    min = Math.min(min, rawIndex)
    for (const id of block.allMessages) {
      const at = view.rawIndexById.get(id)
      if (at !== undefined) min = Math.min(min, at)
    }
  }
  return Number.isFinite(min) ? min : 0
}

/** Unabsorbed raw tokens older than `beforeRaw` that a fold could still take. */
function foldableRawBefore(
  view: View,
  state: SessionData,
  config: Config,
  beforeRaw: number,
  coveredRaw: ReadonlySet<number>,
): number {
  const absorbed = absorbedIds(state)
  let total = 0
  for (let i = 0; i < beforeRaw && i < view.messages.length; i++) {
    if (coveredRaw.has(i)) continue
    const message = view.messages[i]
    const messageId = message?.id
    if (!message || !messageId || userMessageIsBlank(message)) continue
    if (absorbed.messages.has(messageId)) continue
    const membership = state.membership[messageId]
    if (membership && membership.active.length > 0) continue
    if (config.compress.keepUserMessages && isUserMessage(message)) continue
    total += Math.max(state.memberTokens[messageId] ?? 0, measureMessageTokens(message))
  }
  return total
}

/** The replaced summary text, preserved block by block for the archive. */
function redistiledText(state: SessionData, plan: RedistilPlan): string {
  const out: string[] = []
  for (const id of plan.absorbedBlocks) {
    const block = getBlock(state, id)
    if (!block) continue
    out.push(`## ${formatBlockRef(id)} (${block.topic})\n${unwrapSummary(block.summary)}`)
  }
  return out.join("\n\n")
}

function rejectRedistilConflicts(redistils: readonly RedistilPlan[], ranges: readonly RangePlan[]): void {
  const issues: string[] = []
  for (const redistil of redistils) {
    for (const range of ranges) {
      for (const id of redistil.absorbedBlocks) {
        if (!range.absorbedBlocks.includes(id)) continue
        issues.push(
          `content[${redistil.index}] (${redistil.refLabel}) re-distills ${formatBlockRef(id)} while content[${range.index}] (${range.refLabel}) folds it too. One entry may take a block per call.`,
        )
      }
    }
  }
  if (issues.length > 0) throw new Error(issues.map((line) => `- ${line}`).join("\n"))
}

function expandBlockRefs(
  summary: string,
  requiredBlockIds: number[],
  state: SessionData,
): { body: string; consumed: number[]; missing: number[] } {
  const required = new Set(requiredBlockIds)
  const consumed = new Set<number>()
  const pattern = new RegExp(BLOCK_PLACEHOLDER_RE.source, "g")
  let body = ""
  let cursor = 0
  for (const match of summary.matchAll(pattern)) {
    const at = match.index ?? 0
    const id = Number(match[1])
    const block = getBlock(state, id)
    const keep = required.has(id) && !consumed.has(id) && block !== undefined && block.active
    body += summary.slice(cursor, at)
    if (keep && block) {
      body += unwrapSummary(block.summary)
      consumed.add(id)
    } else {
      body += match[0]
    }
    cursor = at + match[0].length
  }
  body += summary.slice(cursor)
  const missing = requiredBlockIds.filter((id) => !consumed.has(id))
  return { body, consumed: [...consumed], missing }
}

function protectionRules(config: Config): ProtectedContentOptions["protectedTools"] {
  return {
    tools: config.compress.protectedTools,
    files: config.protectedPaths,
  }
}

function buildBlock(
  plan: Plan,
  batchNo: number,
  view: View,
  deps: CompressDeps,
  now: number,
): SummaryBlock {
  const consumedEffective = new Set<string>()
  const consumedTools = new Set<string>()
  for (const id of plan.absorbedBlocks) {
    const block = getBlock(deps.state, id)
    if (!block) continue
    for (const messageId of block.allMessages) consumedEffective.add(messageId)
    for (const callId of block.allCalls) consumedTools.add(callId)
  }
  const before = absorbedIds(deps.state)
  const newMessages = plan.messageIds.filter(
    (id) => !before.messages.has(id) && !consumedEffective.has(id),
  )
  const newCalls = plan.callIds.filter(
    (id) => !before.tools.has(id) && !consumedTools.has(id),
  )
  const allMessages = [
    ...new Set([...plan.messageIds, ...consumedEffective]),
  ]
  const allCalls = [...new Set([...plan.callIds, ...consumedTools])]

  return {
    blockNo: plan.blockNo,
    batchNo,
    active: true,
    userReleased: false,
    mode: plan.kind,
    topic: plan.topic,
    startRef: plan.kind === "message" ? plan.ref : plan.startRef,
    endRef: plan.kind === "message" ? plan.ref : plan.endRef,
    anchorId: plan.kind === "message" ? plan.messageId : plan.anchorId,
    originMessageId: deps.originMessageId,
    originCallId: deps.originCallId,
    containedBlocks: [...plan.absorbedBlocks, plan.blockNo],
    absorbedBlocks: [...plan.absorbedBlocks],
    absorbedInto: [],
    newMessages,
    newCalls,
    allMessages,
    allCalls,
    sourceTokens: plan.sourceTokens,
    resultTokens: plan.resultTokens,
    madeAt: now,
    summary: plan.storedSummary,
  }
}

function rawSpanText(view: View, indexes: readonly number[]): string {
  const out: string[] = []
  for (const index of indexes) {
    const message = view.messages[index]
    if (!message) continue
    const ref = message.id ? ` (${message.id})` : ""
    out.push(`## ${message.role}${ref}`)
    for (const part of message.content) {
      if (isTextPart(part)) out.push(part.text)
      else if (isToolCallPart(part)) {
        out.push(`[tool call ${part.name} ${JSON.stringify(part.input)}]`)
      } else if (isToolResultPart(part)) {
        out.push(`[tool result ${part.id}: ${resultDisplay(part.result)}]`)
      }
    }
  }
  return out.join("\n\n")
}

function rejectOverlaps(ranges: readonly RangePlan[]): void {
  const issues: string[] = []
  for (let i = 0; i < ranges.length; i++) {
    for (let j = i + 1; j < ranges.length; j++) {
      const a = ranges[i]
      const b = ranges[j]
      const hit = [...a.selectedRaw].some((raw) => b.selectedRaw.has(raw))
      if (!hit) continue
      issues.push(
        `content[${a.index}] (${a.refLabel}) overlaps content[${b.index}] (${b.refLabel}). Two entries cannot cover the same messages.`,
      )
    }
  }
  if (issues.length > 0) throw new Error(issues.map((line) => `- ${line}`).join("\n"))
}

function rejectCrossKind(ranges: readonly RangePlan[], messages: readonly MessagePlan[]): void {
  const issues: string[] = []
  for (const message of messages) {
    for (const range of ranges) {
      if (range.selectedRaw.has(message.rawIndex)) {
        issues.push(
          `content[${message.index}] (${message.ref}) lies inside content[${range.index}] (${range.refLabel}). Each message can enter only one entry per batch.`,
        )
      }
    }
  }
  if (issues.length > 0) throw new Error(issues.map((line) => `- ${line}`).join("\n"))
}

function sortByRaw(a: Plan, b: Plan): number {
  const ai = a.kind === "message" ? a.rawIndex : a.startRaw
  const bi = b.kind === "message" ? b.rawIndex : b.startRaw
  return ai - bi || a.index - b.index
}
