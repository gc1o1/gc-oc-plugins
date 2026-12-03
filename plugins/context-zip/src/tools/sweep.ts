// Manual sweep: archive tool outputs wholesale so the view stays lean while
// every original byte stays retrievable from the archive.

import type { Config } from "../config.js"
import type { Message } from "../core/messages.js"
import { collectCalls, type CallRecord } from "../core/toolmeta.js"
import { callIsProtected } from "../view/protect.js"
import { measureTokens, roughTokens } from "../core/tokens.js"
import { userMessageIsBlank, isUserMessage } from "../core/messages.js"
import type { SessionData } from "../store/state.js"
import { markCallPruned, addFreed } from "../store/state.js"
import { putArchive, type ArchiveInput } from "../store/archive.js"

export interface SweepArgs {
  /** Sweep the last N calls instead of everything since the last user message. */
  count?: number
}

export interface SweepItemDetail {
  callID: string
  tool: string
  key: string
  tokens: number
}

export interface SweepOutcome {
  swept: number
  skippedProtected: number
  tokensFreed: number
  items: SweepItemDetail[]
  noAnchor?: boolean
}

function firstParamKey(input: unknown): string {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const keys = Object.keys(input as Record<string, unknown>)
    if (keys.length > 0) {
      const key = keys[0]!
      const value = (input as Record<string, unknown>)[key]
      const shown = typeof value === "string" ? value : JSON.stringify(value ?? "")
      return `${key}=${shown ?? ""}`
    }
  }
  return "(no input)"
}

function callTokens(call: CallRecord): number {
  const input = typeof call.input === "string" ? call.input : JSON.stringify(call.input ?? "")
  const output = typeof call.output === "string" ? call.output : JSON.stringify(call.output ?? "")
  return measureTokens(`${input} ${output}`)
}

export function runSweep(args: SweepArgs, deps: {
  state: SessionData
  config: Config
  messages: readonly Message[]
  now?: number
}): SweepOutcome {
  const { state, config, messages } = deps
  const calls = collectCalls(messages)
  const pending = calls.filter(
    (c) => c.status === "completed" && !(c.callID in state.prunedCalls) && !(c.callID in state.callArchive),
  )

  let selection: CallRecord[]
  if (typeof args.count === "number" && args.count > 0) {
    selection = pending.slice(-args.count)
  } else {
    let lastUser = -1
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]!
      if (isUserMessage(msg) && !userMessageIsBlank(msg)) {
        lastUser = i
        break
      }
    }
    if (lastUser < 0) {
      return { swept: 0, skippedProtected: 0, tokensFreed: 0, items: [], noAnchor: true }
    }
    selection = pending.filter((c) => c.callIndex > lastUser)
  }

  const outcome: SweepOutcome = { swept: 0, skippedProtected: 0, tokensFreed: 0, items: [] }
  for (const call of selection) {
    if (callIsProtected(call.tool, call.input, {
      tools: [...config.commands.protectedTools, ...config.compress.protectedTools],
      files: config.protectedPaths,
    })) {
      outcome.skippedProtected += 1
      continue
    }
    const content = typeof call.output === "string" ? call.output : JSON.stringify(call.output ?? "")
    if (content.length === 0) continue
    const nextIdRef = { value: state.nextArchiveId }
    const input: ArchiveInput = {
      kind: "swept-output",
      reason: "sweep",
      tool: call.tool,
      callID: call.callID,
      content,
    }
    const entry = putArchive(state.sessionId, state.archive, nextIdRef, input)
    state.nextArchiveId = nextIdRef.value
    if (!entry) continue
    state.callArchive[call.callID] = entry.id
    const tokens = callTokens(call)
    markCallPruned(state, call.callID, tokens, "sweep")
    addFreed(state, tokens)
    outcome.swept += 1
    outcome.tokensFreed += tokens
    outcome.items.push({ callID: call.callID, tool: call.tool, key: firstParamKey(call.input), tokens })
  }
  return outcome
}

export function archiveCharsTotal(state: SessionData): number {
  return state.archive.reduce((sum, e) => sum + (e.dropped ? 0 : e.chars), 0)
}

export function archiveTokenTotal(state: SessionData): number {
  return state.archive.reduce((sum, e) => sum + roughTokens([String(e.chars)]), 0)
}
