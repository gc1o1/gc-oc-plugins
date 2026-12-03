// Compression candidates for automatic reminders: concrete, stable spans the
// model may choose to fold. Guidance only — the model still decides whether a
// span is resolved, and an empty list is a valid answer.

import type { Config } from "../config.js"
import {
  isAssistantMessage,
  isTextPart,
  isToolCallPart,
  isToolResultPart,
  isUserMessage,
  partIsIgnored,
  resultDisplay,
  userMessageIsBlank,
  type Message,
  type Part,
} from "../core/messages.js"
import { collectCalls, type CallRecord } from "../core/toolmeta.js"
import { measureMessagesTokens, measureTokens } from "../core/tokens.js"
import { absorbedIds, type SessionData } from "../store/state.js"
import { callIsProtected, type ProtectionRules } from "./protect.js"
import { PROTECT_TAG_RE } from "./strip.js"

export interface CandidateSpan {
  startRef: string
  endRef: string
  /** Messages covered, including a group's trailing tool-result messages. */
  messages: number
  /** Estimated tokens of the whole span. */
  tokens: number
  /** Estimated tokens carried by tool calls/results in the span. */
  toolTokens: number
  /** Estimated tokens carried by text (and reasoning) parts. */
  textTokens: number
}

export interface CandidateOptions {
  state: SessionData
  config: Config
  refOfIndex: (rawIndex: number) => string | undefined
  /** Exclusive upper bound: never suggest the newest group or anything after it. */
  beforeIndex: number
  /** The actual projected request view. When supplied, eligibility and token
   *  sizes come from it (dropped duplicate notices become barriers, archive
   *  stubs set the real size); boundaries still map back to raw message refs. */
  viewMessages?: readonly Message[]
}

export const MAX_CANDIDATES = 5

/** Non-global copy so repeated `.test` calls do not advance lastIndex. */
const PROTECT_I_RE = new RegExp(PROTECT_TAG_RE.source, "i")

/** One selectable atomic group: an owner message plus its trailing tool results. */
interface Group {
  startRef: string
  endRef: string
  messages: number
  /** Projected-view size: what the fold actually frees on the wire. */
  tokens: number
  /** Raw-snapshot size: what the compressor's min-span floor measures. */
  rawTokens: number
  toolTokens: number
  textTokens: number
}

/**
 * Oldest-first candidate spans, at most MAX_CANDIDATES.
 *
 * Every boundary is a currently injected message reference. A candidate never
 * starts inside a call/result pair, starts or ends on a blank/unreferenced
 * boundary, overlaps an active compression block, carries protected content,
 * reaches the newest group, or includes an in-flight (result-less) call. A
 * barrier between groups ends the run; conservative exclusion is preferred to
 * a misleading suggestion.
 */
export function candidateSpans(messages: readonly Message[], options: CandidateOptions): CandidateSpan[] {
  const { state, config } = options
  const absorbed = absorbedIds(state)
  const calls = new Map<string, CallRecord>()
  for (const record of collectCalls(messages)) calls.set(record.callID, record)
  const rules: ProtectionRules = { tools: config.compress.protectedTools, files: config.protectedPaths }
  const viewById = new Map<string, Message>()
  if (options.viewMessages !== undefined) {
    for (const message of options.viewMessages) {
      if (typeof message.id === "string") viewById.set(message.id, message)
    }
  }

  const groups: Array<Group | null> = []
  let index = 0
  while (index < messages.length && index < options.beforeIndex) {
    const message = messages[index]
    if (message === undefined) break
    // Blank user messages carry no model-visible content and no reference:
    // they neither break a run nor deserve one of their own.
    if (isUserMessage(message) && userMessageIsBlank(message)) {
      index += 1
      continue
    }
    // An assistant message with no visible payload is not foldable material on
    // its own; it neither starts a group nor splits the run around it.
    if (assistantMessageIsBlank(message)) {
      index += 1
      continue
    }
    if (message.role === "system" || message.role === "tool" || (!isUserMessage(message) && !isAssistantMessage(message))) {
      groups.push(null)
      index += 1
      continue
    }
    let end = index
    while (end + 1 < messages.length && messages[end + 1]?.role === "tool") end += 1
    // A group whose trailing results cross the clock boundary cannot be
    // expressed without taking the newest work: stop there.
    if (end >= options.beforeIndex) break

    const measured: Message[] = []
    let selectable = true
    for (let at = index; at <= end; at += 1) {
      const raw = messages[at]
      const id = raw?.id
      // With a projected view, a message absent from it is not sent: a dropped
      // duplicate notice or a pruned message is a barrier, never a candidate.
      const seen = options.viewMessages === undefined ? raw : id ? viewById.get(id) : undefined
      if (!raw || !seen) {
        selectable = false
        break
      }
      measured.push(seen)
      if (!id) continue
      if (absorbed.messages.has(id)) selectable = false
      if ((state.membership[id]?.active.length ?? 0) > 0) selectable = false
    }
    const group = selectable
      ? measureGroup(
          measured,
          options.refOfIndex(index),
          options.refOfIndex(end),
          measureMessagesTokens(messages.slice(index, end + 1)),
        )
      : undefined
    if (group !== undefined && groupIsProtected(messages, index, end, calls, rules, config)) selectable = false
    // Both halves of every call/result pair must sit inside this atomic group.
    // A call whose result lives elsewhere, a result whose call lives elsewhere,
    // and a still-pending call are all barriers, never split recommendations.
    if (selectable && !groupPairSafe(messages, index, end, calls)) selectable = false
    if (!selectable || group === undefined) {
      groups.push(null)
    } else {
      groups.push(group)
    }
    index = end + 1
  }

  // The compressor rejects a fold below compress.minSpanTokens unless the whole
  // session is still smaller than twice that floor. Do not recommend a span the
  // tool would refuse; small groups still merge into a larger run.
  const minSpan = Math.max(0, Math.floor(config.compress.minSpanTokens))
  // The executor applies its floor to the raw snapshot, not to the smaller
  // projected view, so use the same (larger) measurement here.
  const enforceMinSpan = minSpan > 0 && measureMessagesTokens(messages) >= minSpan * 2

  const spans: CandidateSpan[] = []
  let run: CandidateSpan | undefined
  let runRawTokens = 0
  const close = (): void => {
    if (run !== undefined && spans.length < MAX_CANDIDATES && (!enforceMinSpan || runRawTokens >= minSpan)) {
      spans.push(run)
    }
    run = undefined
    runRawTokens = 0
  }
  for (const group of groups) {
    if (group === null) {
      close()
      continue
    }
    if (run === undefined) {
      run = {
        startRef: group.startRef,
        endRef: group.endRef,
        messages: group.messages,
        tokens: group.tokens,
        toolTokens: group.toolTokens,
        textTokens: group.textTokens,
      }
    } else {
      run.endRef = group.endRef
      run.messages += group.messages
      run.tokens += group.tokens
      run.toolTokens += group.toolTokens
      run.textTokens += group.textTokens
    }
    runRawTokens += group.rawTokens
  }
  close()
  return spans
}

/** Assistant messages carrying no visible payload (empty, or only blank or
 *  ignored text). Tool calls, results and reasoning are payload, never blank. */
function assistantMessageIsBlank(message: Message): boolean {
  if (!isAssistantMessage(message)) return false
  return message.content.every(
    (part) => partIsIgnored(part) || (isTextPart(part) && part.text.trim() === ""),
  )
}

function measureGroup(
  messages: readonly Message[],
  startRef: string | undefined,
  endRef: string | undefined,
  rawTokens: number,
): Group | undefined {
  let tokens = 0
  let toolTokens = 0
  let textTokens = 0
  let count = 0
  if (startRef === undefined || endRef === undefined) return undefined
  for (const message of messages) {
    count += 1
    for (const part of message.content) {
      const measured = partTokenSplit(part)
      tokens += measured.tokens
      toolTokens += measured.tool
      textTokens += measured.tokens - measured.tool
    }
  }
  return { startRef, endRef, messages: count, tokens, rawTokens, toolTokens, textTokens }
}

function partTokenSplit(part: Part): { tokens: number; tool: number } {
  if (isToolCallPart(part)) {
    const tokens = measureTokens(safeJson(part.input))
    return { tokens, tool: tokens }
  }
  if (isToolResultPart(part)) {
    const tokens = measureTokens(resultDisplay(part.result))
    return { tokens, tool: tokens }
  }
  if (isTextPart(part)) return { tokens: measureTokens(part.text), tool: 0 }
  if ((part as { type?: unknown }).type === "reasoning") {
    const text = (part as { text?: unknown }).text
    return { tokens: typeof text === "string" ? measureTokens(text) : 0, tool: 0 }
  }
  return { tokens: 0, tool: 0 }
}

function safeJson(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function groupIsProtected(
  messages: readonly Message[],
  start: number,
  end: number,
  calls: ReadonlyMap<string, CallRecord>,
  rules: ProtectionRules,
  config: Config,
): boolean {
  for (let at = start; at <= end; at += 1) {
    const message = messages[at]
    if (message === undefined) return true
    if (isUserMessage(message)) {
      if (config.compress.keepUserMessages) return true
      if (config.compress.keepProtectTags) {
        for (const part of message.content) {
          if (isTextPart(part) && PROTECT_I_RE.test(part.text)) return true
        }
      }
    }
    for (const part of message.content) {
      if (isToolCallPart(part)) {
        if (callIsProtected(part.name, part.input, rules)) return true
        continue
      }
      if (isToolResultPart(part)) {
        const record = calls.get(part.id)
        // A result whose call is unknown cannot be proven safe to select.
        if (!record) return true
        if (callIsProtected(record.tool, record.input, rules, part.metadata)) return true
      }
    }
  }
  return false
}

/** A group is pair-safe only when every call and every result it contains is
 *  paired with its counterpart inside the same group. Anything else (a call
 *  whose result is elsewhere, a result whose call is elsewhere, or a pending
 *  call) is a barrier so a recommendation cannot split the pair. */
function groupPairSafe(
  messages: readonly Message[],
  start: number,
  end: number,
  calls: ReadonlyMap<string, CallRecord>,
): boolean {
  for (let at = start; at <= end; at += 1) {
    const message = messages[at]
    if (message === undefined) return false
    for (const part of message.content) {
      if (isToolCallPart(part)) {
        const record = calls.get(part.id)
        if (!record || record.status === "running") return false
        if (record.callIndex < start || record.callIndex > end) return false
        if (record.resultIndex < start || record.resultIndex > end) return false
        continue
      }
      if (isToolResultPart(part)) {
        const record = calls.get(part.id)
        if (!record) return false
        if (record.callIndex < start || record.callIndex > end) return false
        if (record.resultIndex < start || record.resultIndex > end) return false
      }
    }
  }
  return true
}
