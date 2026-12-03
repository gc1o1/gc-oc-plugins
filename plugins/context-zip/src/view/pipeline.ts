// Request pipeline: one ordered pass from raw request to enriched view.
// Stored history is never modified — everything happens on cloned messages.

import { COMPRESS_TOOL, RETRIEVE_TOOL, type Config } from "../config.js"
import type { Message } from "../core/messages.js"
import {
  cloneMessage,
  isAssistantMessage,
  userMessageIsBlank,
  isTextPart,
  isToolCallPart,
  isToolResultPart,
  isUserMessage,
  toolCalls,
  toolResults,
} from "../core/messages.js"
import type { Priority } from "../core/ids.js"
import { rankMessages } from "../core/priority.js"
import { findSupersessions, liveSupersessions } from "../core/staleness.js"
import { collectCalls } from "../core/toolmeta.js"
import { runHousekeeping } from "../core/strategies.js"
import type { EconomicContext, Pricing } from "../core/economics.js"
import { measureMessagesTokens, type UsageMeasurement } from "../core/tokens.js"
import {
  absorbedIds,
  activeResultTokens,
  resetAfterCompaction,
  reconcileBlocks,
  type SessionData,
} from "../store/state.js"
import { contextBreakdown } from "../ui/format.js"
import { buildTurnCounter, refreshCallCache } from "../store/toolcache.js"
import {
  ANTI_ECHO,
  MANUAL_EXTENSION,
  SUBAGENT_EXTENSION,
  TOOL_USAGE_GUIDE,
  environmentToolsNote,
} from "../prompts.js"
import { wrapReminder } from "../core/ids.js"
import { composeNudges, type NudgeDraft } from "./nudges.js"
import { composeCompaction, compressionsEnabled, pruningEnabled } from "./compact.js"
import { dropDuplicateNotices, pairToolParts, projectStubs, projectSummaries } from "./prune.js"
import { refreshChildOutputs } from "./protect.js"
import { tagToolOutputs, assignRefs, referenceEntryText } from "./refs.js"
import {
  modelKeyOf,
  clearForeignMetadata,
  scrubResidue,
} from "./strip.js"

export interface PipelineInput {
  sessionId: string
  messages: Message[]
  system: string[]
  /** Assembled tool schemas of the request (for the Schemas row of the report). */
  tools?: Record<string, unknown>
  /** Provider-reported usage of the last completed request (decision meter). */
  usage?: UsageMeasurement
  /** Cost facts for the economic trigger; the pipeline adds the window shape. */
  economics?: EconomicFacts
  config: Config
  state: SessionData
  modelKey: string
  modelContextLimit?: number
  modelInputLimit?: number
  modelOutputLimit?: number
  isSubAgent: boolean
  /** Child final reports for task/subagent outputs (experimental.subagents). */
  childReports?: (callID: string) => string | undefined
  /** Auxiliary requests neither emit reminders nor advance the controller. */
  kind: "context" | "compaction"
  now?: number
}

export interface EconomicFacts {
  pricing: Pricing
  /** Share of the newest completed request's input served from cache. */
  cacheHitRate?: number
  /** When the newest request completed (ms epoch), for cache expiry. */
  lastCompletedAt?: number
}

/** Window shape for the economic trigger, from the measured view. */
function economicContext(
  facts: EconomicFacts | undefined,
  config: Config,
  state: SessionData,
  view: readonly Message[],
  raw: readonly Message[],
  now: number,
): EconomicContext | undefined {
  if (!facts || config.compress.trigger !== "economic" || !state.viewStats) return undefined
  const stats = state.viewStats
  const prefix = stats.system + (stats.schemas ?? 0)
  const history = Math.max(0, stats.total - prefix)
  let lastUser = -1
  for (let i = view.length - 1; i >= 0; i--) {
    if (isUserMessage(view[i]!) && !userMessageIsBlank(view[i]!)) {
      lastUser = i
      break
    }
  }
  const tail = lastUser >= 0 ? measureMessagesTokens(view.slice(lastUser)) : history
  const ttl = config.compress.cacheTtlMinutes * 60_000
  const context: EconomicContext = {
    pricing: facts.pricing,
    prefixTokens: prefix,
    tailShare: history > 0 ? Math.min(1, tail / history) : 1,
    summaryBlockTokens: activeResultTokens(state),
    requestsSoFar: raw.filter((m) => isAssistantMessage(m)).length,
  }
  if (facts.cacheHitRate !== undefined) context.cacheHitRate = facts.cacheHitRate
  if (ttl > 0 && facts.lastCompletedAt !== undefined && now - facts.lastCompletedAt > ttl) context.cold = true
  return context
}

export interface PipelineOutput {
  messages: Message[]
  system: string[]
  toolsRemoved: string[]
  /** The nuclear option fired: run one host compaction after this request. */
  compactNow: boolean
}

const OUTPUT_STUB_KINDS = new Set(["omitted-read", "dedup-output", "swept-output"])

function countCompactionMarkers(messages: readonly Message[]): number {
  let count = 0
  for (const message of messages) {
    for (const part of message.content) {
      if ((part as { type?: string }).type === "compaction") count += 1
    }
  }
  return count
}

function scrubAllResidue(messages: Message[]): void {
  for (const message of messages) {
    for (const part of message.content) {
      // Only the model's own text is residue-scrubbed. User text is ground
      // truth: the user must be able to quote a leak when reporting one.
      if (isTextPart(part)) {
        if (message.role === "assistant") part.text = scrubResidue(part.text)
      }
      else if (isToolResultPart(part) && typeof part.result.value === "string" && part.result.type !== "error") {
        part.result.value = scrubResidue(part.result.value)
      }
    }
  }
}

/**
 * Owner of each message: itself for user/assistant messages, the assistant
 * that issued the calls for trailing tool-result messages. A message with a
 * tool call that has no result yet owns nothing — metadata is never placed
 * between a call and its results.
 */
export function computeGroupOwners(messages: readonly Message[]): (number | undefined)[] {
  const resultIds = new Set<string>()
  for (const message of messages) {
    for (const part of toolResults(message)) resultIds.add(part.id)
  }
  const owners: (number | undefined)[] = new Array(messages.length).fill(undefined)
  let current = -1
  messages.forEach((message, index) => {
    if (message.role === "tool") {
      owners[index] = current >= 0 ? current : undefined
      return
    }
    if (!isUserMessage(message) && !isAssistantMessage(message)) {
      current = -1
      return
    }
    const calls = toolCalls(message)
    const pending = calls.length > 0 && calls.some((call) => !resultIds.has(call.id))
    if (pending) {
      current = -1
      return // no boundary this request
    }
    owners[index] = index
    current = isAssistantMessage(message) && calls.length > 0 ? index : -1
  })
  return owners
}

function hiddenMessage(body: string): Message {
  return { role: "user", content: [{ type: "text", text: wrapReminder(body) }] }
}

function assembleSystem(config: Config, isSubAgent: boolean): string {
  const parts = [ANTI_ECHO]
  if (config.compress.protectedTools.length > 0) {
    parts.push(environmentToolsNote(config.compress.protectedTools))
  }
  if (isSubAgent && config.experimental.subagents) parts.push(SUBAGENT_EXTENSION)
  return parts.join("\n\n")
}

export function buildRequestView(input: PipelineInput): PipelineOutput {
  const { state, config } = input
  const now = input.now ?? Date.now()

  // Compaction reset: block and ref bookkeeping cannot survive compacted history.
  const compactionMarkers = countCompactionMarkers(input.messages)
  if (compactionMarkers > state.compactionsSeen) {
    resetAfterCompaction(state, now)
    state.compactionsSeen = compactionMarkers
  }

  const toolsRemoved: string[] = []
  if (!config.enabled) {
    return { messages: input.messages, system: input.system, toolsRemoved, compactNow: false }
  }
  if (input.isSubAgent && !config.experimental.subagents) {
    toolsRemoved.push(COMPRESS_TOOL, RETRIEVE_TOOL)
    return { messages: input.messages, system: input.system, toolsRemoved, compactNow: false }
  }
  // Compactions-only mode withholds the fold tool from the model entirely.
  if (!compressionsEnabled(config)) toolsRemoved.push(COMPRESS_TOOL)

  // 1. Clone so the caller's request array is never mutated.
  const raw = input.messages.map((message) => cloneMessage(message))

  // 2. Remove residue echoed back by the model.
  scrubAllResidue(raw)

  // 3. Stable message refs.
  const refByIndex = assignRefs(state, raw, { isSubAgent: input.isSubAgent })
  const rawIndexById = new Map<string, number>()
  raw.forEach((message, index) => {
    if (message.id) rawIndexById.set(message.id, index)
  })
  // Snapshot hardening: only real context requests describe the conversation
  // — tiny auxiliary requests must not clobber it.
  if (input.kind === "context" && raw.length >= 2) {
    state.lastRaw = { messages: structuredClone(raw), rawIndexById: new Map(rawIndexById) }
  }
  const refOfIndex = (rawIndex: number): string | undefined => refByIndex[rawIndex]
  const refOfMessageId = (messageId: string): string | undefined => {
    const index = rawIndexById.get(messageId)
    return index === undefined ? undefined : refByIndex[index]
  }

  // 4. Compression block liveness.
  const liveIds = new Set(raw.map((m) => m.id).filter((id): id is string => typeof id === "string"))
  reconcileBlocks(state, liveIds)

  // 5. Tool metadata cache (turn-protected calls stay invisible to strategies).
  const records = collectCalls(raw)
  const turnsByMessage = buildTurnCounter(raw.map((m) => isAssistantMessage(m)))
  const cache = state.callCache ?? (state.callCache = [])
  refreshCallCache(cache, records, turnsByMessage, turnsByMessage[turnsByMessage.length - 1] ?? 0, {
    enabled: config.turnGuard.enabled,
    turns: config.turnGuard.turns,
  })

  // 5.5. Compactions-only mode: with no compressions to piggyback on, the
  // lossless passes run per request instead (compaction.prune).
  if (config.compaction.mode === "only" && config.compaction.prune && (state.manual === false || config.manual.autoStrategies)) {
    runHousekeeping(state, config, records)
  }

  // 6. Pruning: compressed ranges, then archive stubs and input scrubs,
  // then call/result pairing (an absorbed call must not leave its result
  // behind — GPT's Responses API rejects the request when it does).
  let view = projectSummaries(raw, state)
  if (pruningEnabled(config)) view = projectStubs(view, state)
  view = pairToolParts(view, state)
  // Exact-duplicate large notices (repeated tool catalogs, policy boilerplate):
  // keep the first copy for prefix-cache validity, drop later identical ones.
  if (pruningEnabled(config) && config.compress.dedupeNotices) {
    view = dropDuplicateNotices(view, { minChars: config.compress.dedupeNoticesMinChars })
  }

  // Persisted view stats: measured HERE, the only place the sent view exists,
  // so /cz context survives plugin reloads (lastRaw is runtime-only).
  if (input.kind === "context" && raw.length >= 2) {
    const systemTexts = (input.system ?? []) as unknown as readonly string[]
    state.viewStats = { ...contextBreakdown(view, systemTexts, input.tools), at: now }
  }

  if (config.experimental.subagents && input.childReports) {
    const report = input.childReports
    view = refreshChildOutputs(view, (callID) => {
      if (state.callArchive[callID] || state.prunedCalls[callID]) return undefined
      return report(callID)
    })
  }

  // 7. Staleness ranking (guidance only — deletion happens at compress time).
  const { messages: absorbedMessageIds, tools: absorbedToolIds } = absorbedIds(state)
  const archivedCallIds = new Set(Object.keys(state.callArchive))
  const stale = liveSupersessions(findSupersessions(records), {
    absorbedCallIds: new Set(records.filter((r) => absorbedToolIds.has(r.callID) || absorbedMessageIds.has(String(raw[r.callIndex]?.id))).map((r) => r.callID)),
    archivedCallIds,
  })
  const staleRanked = config.compress.supersessionHints ? stale : []

  // 8. Priority map over raw indexes.
  const priorities: Map<number, Priority> = rankMessages(raw, {
    compressTool: COMPRESS_TOOL,
  })

  // 9. One policy decision, placed at the newest fully settled group in the
  // outgoing view. Placement never competes with reminder priority/cadence.
  const owners = computeGroupOwners(view)
  const lastOwner = [...owners].reverse().find((owner) => owner !== undefined)
  const anchorId = lastOwner === undefined ? undefined : view[lastOwner]?.id
  // Fold reminders need the fold tool; compactions-only mode silences them.
  const nudges: NudgeDraft[] = compressionsEnabled(config)
    ? composeNudges(state, config, {
        anchorId,
        anchorIndex: anchorId ? rawIndexById.get(anchorId) ?? Math.max(0, raw.length - 1) : raw.length,
        priorities,
        staleReads: staleRanked,
        refOfIndex,
        messages: raw,
        viewMessages: view,
        modelKey: input.modelKey,
        modelContextLimit: input.modelContextLimit,
        modelInputLimit: input.modelInputLimit,
        modelOutputLimit: input.modelOutputLimit,
        createAnchors: input.kind === "context",
        usage: input.usage,
        economics: economicContext(input.economics, config, state, view, raw, now),
        now,
      })
    : []
  const nudgeByAnchor = new Map<string, NudgeDraft>()
  for (const plan of nudges) nudgeByAnchor.set(plan.anchorId, plan)

  // The nuclear option: one host compaction per threshold episode.
  const compactNow = composeCompaction(state, config, {
    createAnchors: input.kind === "context",
    usage: input.usage,
    modelContextLimit: input.modelContextLimit,
  })

  // 10. Inline ref tags on completed tool outputs (after stubs, so stubs get tags too).
  const priorityOfMessage = (message: Message): Priority | undefined => {
    const index = message.id ? rawIndexById.get(message.id) : undefined
    return index === undefined ? undefined : priorities.get(index)
  }
  tagToolOutputs(view, (message) => {
    const ref = message.id ? refOfMessageId(message.id) : undefined
    if (!ref) return undefined
    return { ref, priority: priorityOfMessage(message) }
  })

  // 11. Per-message hidden metadata at boundaries (index entry + frozen nudge).
  view = attachReferenceEntries(view, refOfMessageId, priorityOfMessage, nudgeByAnchor)

  // 11.5. A queued manual trigger replaces the newest real user text (view only).
  if (state.pendingTrigger) {
    for (let i = view.length - 1; i >= 0; i--) {
      const message = view[i]!
      if (!isUserMessage(message) || !message.id || userMessageIsBlank(message)) continue
      const content = [...message.content]
      const at = content.findIndex((part) => isTextPart(part))
      if (at < 0) continue
      const part = content[at]!
      content[at] = { ...part, text: state.pendingTrigger } as typeof part
      view[i] = { ...message, content }
      break
    }
  }

  // 12. Model-switch metadata hygiene.
  for (let i = 0; i < view.length; i++) {
    const message = view[i]
    if (!isAssistantMessage(message)) continue
    const key = modelKeyOf(message)
    if (key !== undefined && key !== input.modelKey) {
      view[i] = { ...message, content: clearForeignMetadata(message.content) }
    }
  }

  const system = [...input.system, assembleSystem(config, input.isSubAgent)]
  if (config.manual.enabled && state.manual !== false) {
    system.push(MANUAL_EXTENSION)
  }
  void TOOL_USAGE_GUIDE
  return { messages: view, system, toolsRemoved, compactNow }
}

export function attachReferenceEntries(
  view: Message[],
  refOfMessageId: (messageId: string) => string | undefined,
  priorityOfMessage: (message: Message) => Priority | undefined,
  nudgeByAnchor: Map<string, NudgeDraft>,
): Message[] {
  const owners = computeGroupOwners(view)
  const lastByOwner = new Map<number, number>()
  owners.forEach((owner, index) => {
    if (owner !== undefined) lastByOwner.set(owner, index)
  })
  const out: Message[] = []
  view.forEach((message, index) => {
    out.push(message)
    const owner = owners[index]
    if (owner === undefined || lastByOwner.get(owner) !== index) return
    const anchor = view[owner]
    const ref = anchor.id ? refOfMessageId(anchor.id) : undefined
    if (!ref) return
    const priority = priorityOfMessage(anchor)
    let body = referenceEntryText(ref, anchor.role, priority ?? "low")
    const nudge = anchor.id ? nudgeByAnchor.get(anchor.id) : undefined
    if (nudge) body += `\n\n${nudge.text}`
    out.push(hiddenMessage(body))
  })
  return out
}
