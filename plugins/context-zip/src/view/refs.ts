// Message references: stable @N@ aliases, inline tags and index entries.

import type { Priority } from "../core/ids.js"
import { PROTECTED_REF, formatInjection, formatRefLine } from "../core/ids.js"
import type { Message } from "../core/messages.js"
import { isAssistantMessage, userMessageIsBlank, isTextPart, isToolResultPart, isUserMessage, toolCalls } from "../core/messages.js"
import type { SessionData } from "../store/state.js"

const ROLES = new Set(["user", "assistant", "tool"])

/**
 * Assign stable per-message refs in chronological order. Ignored user messages
 * and (in subagents) the initial imperative prompt get none. Messages without
 * an id cannot be referenced and get none.
 */
export function assignRefs(
  state: SessionData,
  messages: Message[],
  opts: { isSubAgent: boolean },
): (string | undefined)[] {
  const refs = state.refs ?? (state.refs = { refById: {}, refCounter: 1 })
  const byIndex: (string | undefined)[] = []
  let seenFirstUser = false
  for (const message of messages) {
    if (!ROLES.has(message.role) || userMessageIsBlank(message)) {
      byIndex.push(undefined)
      continue
    }
    if (opts.isSubAgent && isUserMessage(message) && !seenFirstUser) {
      seenFirstUser = true
      byIndex.push(undefined)
      continue
    }
    if (isUserMessage(message)) seenFirstUser = true
    const id = message.id
    if (!id) {
      byIndex.push(undefined)
      continue
    }
    let ref = refs.refById[id]
    if (ref === undefined) {
      ref = refs.refCounter++
      refs.refById[id] = ref
    }
    byIndex.push(`@${ref}@`)
  }
  return byIndex
}

export function refOfMessage(state: SessionData, messageId: string): string | undefined {
  const n = state.refs?.refById[messageId]
  return n === undefined ? undefined : `@${n}@`
}

/**
 * Tag every completed tool output with its owning message's ref so the model
 * can cite tool content by ID. Idempotent — residue stripping runs first.
 */
export function tagToolOutputs(
  messages: Message[],
  resolve: (message: Message) => { ref: string; priority?: Priority } | undefined,
): void {
  const ownerByCall = new Map<string, Message>()
  for (const message of messages) {
    for (const call of toolCalls(message)) ownerByCall.set(call.id, message)
  }
  for (const message of messages) {
    for (const part of message.content) {
      if (!isToolResultPart(part) || part.result.type !== "text" || typeof part.result.value !== "string") continue
      const owner = ownerByCall.get(part.id) ?? message
      const info = resolve(owner)
      if (!info) continue
      part.result.value = `${part.result.value}${formatInjection(info.ref, info.priority)}`
    }
  }
}

/** The per-message reference index entry delivered as hidden metadata. */
export function referenceEntryText(ref: string, role: string, priority: Priority): string {
  return `Reference index entry — describes the previous message and its tool results:\n${formatRefLine(ref, priority).trimStart()} = ${role}`
}

export function roleOf(message: Message): string {
  return message.role
}
