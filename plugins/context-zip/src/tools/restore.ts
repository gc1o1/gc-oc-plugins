// Model-callable block restoration: return one compressed block (or a whole
// message-mode run) to the conversation view through the same release and
// reconciliation path the UI uses. State-only; no stored transcript changes.

import type { Config } from "../config.js"
import { COMPRESS_TOOL } from "../config.js"
import { formatBlockRef, formatMessageRef } from "../core/ids.js"
import { cloneMessage, isToolCallPart, isToolResultPart, type Message } from "../core/messages.js"
import { heavyIndexesBefore, rankMessages } from "../core/priority.js"
import { measureMessagesTokens, measureTokens } from "../core/tokens.js"
import { REMINDER_TEXTS } from "../prompts.js"
import { findTarget, refreshBlockIndexes, activeBlocks, type SessionData, type SummaryBlock } from "../store/state.js"
import { pruningEnabled } from "../view/compact.js"
import { attachReferenceEntries } from "../view/pipeline.js"
import { refreshChildOutputs } from "../view/protect.js"
import { dropDuplicateNotices, pairToolParts, projectStubs, projectSummaries } from "../view/prune.js"
import { tagToolOutputs } from "../view/refs.js"

/** Used when no absolute configured ceiling can be resolved (e.g. a percent). */
export const DEFAULT_RESTORE_VIEW_LIMIT = 200_000

export interface RestoreDeps {
  state: SessionData
  config: Config
  /** Raw conversation snapshot; falls back to the session's recorded snapshot. */
  messages?: readonly Message[]
  /** Child final reports for task/subagent outputs (experimental.subagents). */
  childReports?: (callID: string) => string | undefined
  /** Assistant message that produced the tool call, when the host supplies one. */
  responseId?: string
  now?: number
}

export interface RestoreOutcome {
  ok: boolean
  text: string
}

/** A restored view may not grow past this bound. */
export function restoreSafetyLimit(config: Config): { limit: number; source: string } {
  const raw = config.compress.nudgeCeiling
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return { limit: Math.floor(raw), source: "the configured context ceiling" }
  }
  return { limit: DEFAULT_RESTORE_VIEW_LIMIT, source: "the default restore safety bound" }
}

export function restoreBlockInContext(blockNo: number, deps: RestoreDeps): RestoreOutcome {
  const { state, config } = deps
  const target = findTarget(state, blockNo)
  if (!target) {
    return {
      ok: false,
      text: `Summary #${blockNo} does not exist in this session. A host compaction resets block bookkeeping; archived material may still be retrievable by id with {"list": true}.`,
    }
  }
  const displayId = target.displayId
  const release: SummaryBlock[] = []
  const seen = new Set<number>()
  const collect = (block: SummaryBlock): void => {
    if (seen.has(block.blockNo)) return
    seen.add(block.blockNo)
    release.push(block)
    for (const child of block.absorbedBlocks ?? []) {
      const nested = state.blocks[String(child)]
      if (nested) collect(nested)
    }
  }
  for (const block of target.blocks) collect(block)
  const releaseSet = new Set(release.map((block) => block.blockNo))

  const activeParent = activeBlocks(state).find(
    (parent) => !releaseSet.has(parent.blockNo) && absorbedClosure(state, parent).some((id) => releaseSet.has(id)),
  )
  if (activeParent) {
    return {
      ok: false,
      text: `Block ${formatBlockRef(displayId)} is contained in the active block ${formatBlockRef(activeParent.blockNo)}; restoring the outer block is what brings its material back. Nothing was changed.`,
    }
  }

  const anyActive = target.blocks.some((block) => block.active)
  if (!anyActive) {
    if (target.blocks.every((block) => block.userReleased)) {
      return {
        ok: true,
        text: `Block ${formatBlockRef(displayId)} is already restored; nothing changed.`,
      }
    }
    return {
      ok: false,
      text: `Block ${formatBlockRef(displayId)} is inactive because its origin message is no longer in this conversation view (a compaction may have reset it). It cannot be put back into context; use {"restore": ${displayId}, "mode": "file"} to export what is still stored.`,
    }
  }

  if (deps.responseId && state.restore && state.restore.responseId === deps.responseId && state.restore.blockNo !== displayId) {
    return {
      ok: false,
      text: `Only one block may be restored per assistant response. This response already restored ${formatBlockRef(state.restore.blockNo)}; export ${formatBlockRef(displayId)} to a file instead, or restore it in a later response. Nothing was changed.`,
    }
  }

  const messages = deps.messages ?? state.lastRaw?.messages
  if (messages === undefined || messages.length === 0) {
    return {
      ok: false,
      text: "No conversation snapshot is available yet. Send a message first, then restore the block. Nothing was changed.",
    }
  }

  const projected = projectedViewTokensAfterRestore(state, config, messages, release, {
    ...(deps.childReports === undefined ? {} : { childReports: deps.childReports }),
  })
  if (projected === undefined) {
    return {
      ok: false,
      text: "No measured conversation view is available yet, and child-report expansion (when enabled) could not be bounded. Send a message first, then restore the block. Nothing was changed.",
    }
  }
  const bound = restoreSafetyLimit(config)
  if (projected > bound.limit) {
    return {
      ok: false,
      text: `Restore refused: the estimated view after restoring ${formatBlockRef(displayId)} would be about ${projected} tokens, above ${bound.source} of ${bound.limit} tokens. The estimate includes paired tool calls/results, archive stubs, and nested or grouped blocks. Nothing was changed. Export it with {"restore": ${displayId}, "mode": "file"} or raise the bound in config.`,
    }
  }

  // Baseline is the view as it stands before anything is released. Measuring
  // it after the release would make the reported "tokens added" always zero.
  const baseline = projectedViewTokensAfterRestore(state, config, messages, [], {
    ...(deps.childReports === undefined ? {} : { childReports: deps.childReports }),
  })

  const now = deps.now ?? Date.now()
  for (const block of release) {
    block.active = false
    block.userReleased = true
    block.endedAt = now
    block.endedByBlockNo = undefined
  }
  // Refresh derived indexes only. Re-running the full origin-liveness
  // reconciliation here would let this one release activate or retire
  // unrelated blocks based on a snapshot that need not contain their origin
  // messages; the request pipeline owns origin liveness and will reconcile
  // those blocks on the next real request.
  refreshBlockIndexes(state)
  if (deps.responseId) state.restore = { responseId: deps.responseId, blockNo: displayId }

  const messageIds = new Set<string>()
  for (const block of release) for (const id of block.allMessages ?? []) messageIds.add(id)
  const nested = release.length - target.blocks.length
  const remaining = activeBlocks(state).length
  const added = Math.max(0, projected - (baseline ?? state.viewStats?.total ?? projected))
  const parts = [
    `Restored block ${formatBlockRef(displayId)}: ${messageIds.size} message${messageIds.size === 1 ? "" : "s"} returned to the conversation view (~${added} estimated tokens added, including paired tool results and nested groups).`,
  ]
  if (target.blocks.length > 1) parts.push(`The whole message-mode group was restored (${target.blocks.length} blocks).`)
  if (nested > 0) parts.push(`${nested} nested summary block${nested === 1 ? "" : "s"} were released with it.`)
  parts.push(
    `${remaining} other block${remaining === 1 ? "" : "s"} stay unchanged. ` +
      `Use {"restore": ${displayId}, "mode": "file"} if you need the covered material on disk instead.`,
  )
  return { ok: true, text: parts.join(" ") }
}

/** True when the projected view carries a task/subagent output that the real
 *  pipeline may re-fill with a child report. */
function hasTaskOutput(messages: readonly Message[]): boolean {
  const taskTools = new Set(["task", "subagent"])
  const taskCalls = new Set<string>()
  for (const message of messages) {
    for (const part of message.content) {
      if (isToolCallPart(part) && taskTools.has(part.name)) taskCalls.add(part.id)
    }
  }
  if (taskCalls.size === 0) return false
  for (const message of messages) {
    for (const part of message.content) {
      if (isToolResultPart(part) && taskCalls.has(part.id)) return true
    }
  }
  return false
}

/** Every block a parent transitively absorbed (cycle-safe). */
function absorbedClosure(state: SessionData, parent: SummaryBlock): number[] {
  const out: number[] = []
  const seen = new Set<number>()
  const stack = [...(parent.absorbedBlocks ?? [])]
  while (stack.length > 0) {
    const id = stack.pop() as number
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
    const block = state.blocks[String(id)]
    if (block) stack.push(...(block.absorbedBlocks ?? []))
  }
  return out
}

export interface ProjectionOptions {
  /** Same resolver the request pipeline uses for child final reports. */
  childReports?: (callID: string) => string | undefined
}

/** Conservative allowance for the one optional reminder plus candidate list,
 *  supersession paths and manual-trigger text the next request may add. The
 *  deterministic ref tags and index entries are measured exactly. */
export const NUDGE_METADATA_HEADROOM = 4096

/** Projected post-restore request-view size, from the measured prefix plus the
 *  actual projected history (summaries, stubs, pairing, dedupe, child reports,
 *  ref tags and reference-index entries applied). */
export function projectedViewTokensAfterRestore(
  state: SessionData,
  config: Config,
  messages: readonly Message[],
  release: readonly SummaryBlock[],
  options: ProjectionOptions = {},
): number | undefined {
  const stats = state.viewStats
  if (!stats || !(stats.total > 0) || messages.length === 0) return undefined
  const released = new Set(release.map((block) => block.blockNo))
  const blocks: Record<string, SummaryBlock> = {}
  for (const [id, block] of Object.entries(state.blocks)) {
    blocks[id] = released.has(block.blockNo)
      ? { ...block, active: false, userReleased: true }
      : block
  }
  const projected: SessionData = { ...state, blocks }
  // Measure the actual post-restore request view, not just the covered message
  // ids: a folded tool call can hide its separately stored result, and the
  // released pair, archive stubs and nested/grouped summaries all change the
  // real output size.
  let view = projectSummaries(messages.map((message) => cloneMessage(message)), projected)
  if (pruningEnabled(config)) view = projectStubs(view, projected)
  view = pairToolParts(view, projected)
  if (pruningEnabled(config) && config.compress.dedupeNotices) {
    view = dropDuplicateNotices(view, { minChars: config.compress.dedupeNoticesMinChars })
  }
  // The real pipeline re-fills task/subagent outputs with the child's current
  // final report. If such an output is present and the same resolver is not
  // supplied, the expansion cannot be bounded, so fail closed instead of
  // under-reporting the restored view.
  if (config.experimental.subagents && hasTaskOutput(view)) {
    if (options.childReports === undefined) return undefined
    view = refreshChildOutputs(view, options.childReports)
  }

  const priorities = rankMessages(messages, { compressTool: COMPRESS_TOOL })
  const rawIndexById = new Map<string, number>()
  messages.forEach((message, index) => {
    if (typeof message.id === "string") rawIndexById.set(message.id, index)
  })
  const refOf = (messageId: string | undefined): string | undefined => {
    if (messageId === undefined) return undefined
    const n = state.refs?.refById[messageId]
    return n === undefined ? undefined : formatMessageRef(n)
  }
  const priorityOf = (message: Message) => {
    const index = message.id === undefined ? undefined : rawIndexById.get(message.id)
    return index === undefined ? undefined : priorities.get(index)
  }
  // Inline ref tags, then the hidden reference-index entries: both are added
  // after the pipeline's own viewStats measurement and therefore missing from
  // the stored total.
  tagToolOutputs(view, (message) => {
    const ref = refOf(message.id)
    return ref === undefined ? undefined : { ref, priority: priorityOf(message) }
  })
  const withEntries = attachReferenceEntries(view, (id) => refOf(id), priorityOf, new Map())
  const priorityRefs = heavyIndexesBefore(priorities, messages.length)
    .map((index) => refOf(messages[index]?.id))
    .filter((ref): ref is string => ref !== undefined)
  const priorityLine = `Message priority context:\n- High-priority message IDs before this point: ${priorityRefs.length > 0 ? priorityRefs.join(", ") : "none"}`
  const reminder = Math.max(...Object.values(REMINDER_TEXTS).map((text) => measureTokens(text)))
  const optionalNudge = reminder + measureTokens(priorityLine) + NUDGE_METADATA_HEADROOM

  const prefix = stats.system + (stats.schemas ?? 0)
  // `withEntries` already contains the deterministic tags and index entries;
  // `optionalNudge` bounds the single reminder the next request may attach.
  return prefix + measureMessagesTokens(withEntries) + optionalNudge
}
