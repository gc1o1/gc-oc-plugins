// Request-view pruning: compressed-range projection, archive stubs, scrubs.
// Nothing here touches stored session history — only the outgoing view.

import { createHash } from "node:crypto"

import type { Message } from "../core/messages.js"
import {
  cloneMessage,
  isTextPart,
  isToolCallPart,
  isToolResultPart,
  partIsIgnored,
  userMessageIsBlank,
} from "../core/messages.js"
import { absorbedIds, activeBlocks, type SessionData } from "../store/state.js"

const QUESTION_INPUT_MARKER = "[question list archived; the answers remain in the output]"
const FAILED_INPUT_MARKER = "[failed-call input was archived]"

export function summaryMsgId(blockNo: number, anchorId: string): string {
  const hex = createHash("sha256").update(`${blockNo}:${anchorId}`).digest("hex").slice(0, 16)
  return `msg_cz_summary_${hex}`
}

function summaryMessage(blockNo: number, anchorId: string, summary: string): Message {
  return {
    id: summaryMsgId(blockNo, anchorId),
    role: "user",
    content: [{ type: "text", text: summary }],
  }
}

export function islandMsgId(blockNo: number, anchorId: string, island: number): string {
  const hex = createHash("sha256").update(`${blockNo}:${anchorId}:island:${island}`).digest("hex").slice(0, 16)
  return `msg_cz_island_${hex}`
}

/** Chronology marker for a sparse block's island after the first: the island's
 *  content lives in the summary at the anchor, but its place in the timeline
 *  is preserved here so later events do not read as earlier ones. */
function islandMarker(blockNo: number, anchorId: string, island: number): Message {
  return {
    id: islandMsgId(blockNo, anchorId, island),
    role: "user",
    content: [
      {
        type: "text",
        text: `[context-zip: content here is folded into summary block @b${blockNo}@ (shown earlier)]`,
      },
    ],
  }
}

type Block = ReturnType<typeof activeBlocks>[number]

/**
 * Drop every message absorbed by an active compression block and insert each
 * block's stored summary as a synthetic user message at its anchor position.
 * A sparse block (several disjoint islands of covered messages) leaves a
 * one-line chronology marker at each island after the first: the full text
 * stays in the single summary, but the timeline still shows where content
 * was folded from. Deterministic — identical input renders identical bytes,
 * which is what keeps the provider prefix cache valid between requests.
 */
export function projectSummaries(messages: Message[], state: SessionData): Message[] {
  const blocks = activeBlocks(state)
  const coveredBy = new Map<string, Block[]>()
  const blocksByAnchor = new Map<string, Block[]>()
  for (const block of blocks) {
    for (const id of block.allMessages) {
      const list = coveredBy.get(id) ?? []
      list.push(block)
      coveredBy.set(id, list)
    }
    const list = blocksByAnchor.get(block.anchorId) ?? []
    list.push(block)
    blocksByAnchor.set(block.anchorId, list)
  }
  const out: Message[] = []
  const emitted = new Set<number>()
  const islands = new Map<number, number>()
  const runOpen = new Map<number, boolean>()
  const emitSummary = (block: Block): void => {
    if (emitted.has(block.blockNo)) return
    out.push(summaryMessage(block.blockNo, block.anchorId, block.summary))
    emitted.add(block.blockNo)
    islands.set(block.blockNo, (islands.get(block.blockNo) ?? 0) + 1)
    runOpen.set(block.blockNo, true)
  }
  for (const message of messages) {
    const anchored = message.id ? blocksByAnchor.get(message.id) : undefined
    if (anchored) {
      for (const block of [...anchored].sort((a, b) => a.blockNo - b.blockNo)) emitSummary(block)
    }
    const owners = (message.id ? coveredBy.get(message.id) : undefined) ?? []
    const ownerNos = new Set(owners.map((owner) => owner.blockNo))
    if (!userMessageIsBlank(message)) {
      for (const key of [...runOpen.keys()]) {
        if (!ownerNos.has(key)) runOpen.set(key, false)
      }
    }
    for (const owner of owners) {
      if (!runOpen.get(owner.blockNo)) {
        const seen = islands.get(owner.blockNo) ?? 0
        if (seen > 0) {
          islands.set(owner.blockNo, seen + 1)
          out.push(islandMarker(owner.blockNo, owner.anchorId, seen + 1))
        } else {
          emitSummary(owner) // anchor absent from this view: project at the first island seen
        }
      }
      runOpen.set(owner.blockNo, true)
    }
    if (owners.length > 0) continue
    out.push(message)
  }
  return out
}

/**
 * Keep tool calls and tool results paired. A compression block records call
 * ids (both halves share one id) but absorbs messages by id: when the
 * assistant message that made a call is absorbed and the trailing tool
 * message that carried its result is not — or the reverse — the survivor is
 * an orphan. Providers differ in tolerance: the OpenAI Responses API rejects
 * the request outright ("No tool call found for function call output"),
 * while chat-completions paths shrug it off. So drop every call/result part
 * absorbed by an active block (both halves share the id, so they leave
 * together), then any result still missing its call, then messages emptied
 * by the scrubbing. Pending calls (no result yet) are never touched: only
 * results are removed without their pair, never the reverse. Deterministic —
 * same input, same bytes.
 */
export function pairToolParts(messages: Message[], state: SessionData): Message[] {
  const absorbed = absorbedIds(state).tools
  const callIds = new Set<string>()
  for (const message of messages) {
    for (const part of message.content) {
      if (isToolCallPart(part)) callIds.add(part.id)
    }
  }
  const out: Message[] = []
  for (const message of messages) {
    let dirty = false
    const content = message.content.filter((part) => {
      if (!isToolCallPart(part) && !isToolResultPart(part)) return true
      if (absorbed.has(part.id)) {
        dirty = true
        return false
      }
      if (isToolResultPart(part) && !callIds.has(part.id)) {
        dirty = true
        return false
      }
      return true
    })
    if (content.length === 0 && message.content.length > 0) continue // emptied by scrubbing
    if (!dirty) {
      out.push(message)
      continue
    }
    const cloned = cloneMessage(message)
    cloned.content = content
    out.push(cloned)
  }
  return out
}

const OUTPUT_KINDS = new Set(["omitted-read", "dedup-output", "swept-output"])

/**
 * Replace archived tool outputs with their byte-stable stubs and scrub inputs
 * of archived failed calls. Operates on cloned messages.
 */
export function projectStubs(messages: Message[], state: SessionData): Message[] {
  return messages.map((message) => {
    let dirty = false
    const content = message.content.map((part) => {
      if (isToolResultPart(part)) {
        const id = state.callArchive[part.id]
        const entry = id ? state.archive.find((e) => e.id === id) : undefined
        if (entry && OUTPUT_KINDS.has(entry.kind) && part.result.type !== "error" && typeof part.result.value === "string") {
          dirty = true
          return { ...part, result: { type: "text", value: entry.placeholder } }
        }
        return part
      }
      if (isToolCallPart(part)) {
        const scrub = state.purgedInputs.includes(part.id)
        const prunedQuestion = state.prunedCalls[part.id] !== undefined && part.name === "question"
        if (scrub || prunedQuestion) {
          dirty = true
          return { ...part, input: scrubInput(part.input, prunedQuestion) }
        }
      }
      return part
    })
    if (!dirty) return message
    const cloned = cloneMessage(message)
    cloned.content = content
    return cloned
  })
}

function scrubInput(input: unknown, question: boolean): unknown {
  if (question) {
    if (input !== null && typeof input === "object" && !Array.isArray(input)) {
      const record = { ...(input as Record<string, unknown>) }
      if ("questions" in record) record.questions = QUESTION_INPUT_MARKER
      return record
    }
    return { questions: QUESTION_INPUT_MARKER }
  }
  if (typeof input === "string") return FAILED_INPUT_MARKER
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    const record: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      record[key] = typeof value === "string" ? FAILED_INPUT_MARKER : value
    }
    return record
  }
  return input
}

/** Exact-duplicate notice dedupe. Repeated large pure-text system/user messages
 *  (tool catalogs, policy notices) are byte-identical copies of each other and
 *  cost full price every occurrence. The FIRST copy is kept so the provider
 *  prefix cache stays valid and chronology stays intact; later byte-identical
 *  copies go. Near-duplicates, short messages, tool-bearing messages and the
 *  window's final message are never touched. */
export function dropDuplicateNotices(
  messages: readonly Message[],
  opts: { minChars: number },
): Message[] {
  const minChars = Math.max(1, Math.floor(opts.minChars))
  const keptNotices = new Set<string>()
  const out: Message[] = []
  const last = messages.length - 1
  messages.forEach((message, at) => {
    const text = noticeText(message)
    if (text !== undefined && at !== last && text.length >= minChars) {
      if (keptNotices.has(text)) return
      keptNotices.add(text)
    }
    out.push(message)
  })
  return out
}

/** The joined text of a pure-text system/user notice; undefined when the
 *  message carries anything else (tool parts, opaque parts, ignored parts,
 *  synthetic context-zip markers). */
function noticeText(message: Message): string | undefined {
  if (message.role !== "user" && message.role !== "system") return undefined
  if (message.id?.startsWith("msg_cz_")) return undefined
  let text = ""
  for (const part of message.content) {
    if (!isTextPart(part) || partIsIgnored(part)) return undefined
    text += part.text
  }
  return text
}
