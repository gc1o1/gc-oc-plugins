// Protected content: what compression must carry verbatim into summaries.

import type { Message, Part } from "../core/messages.js"
import { isTextPart, isToolCallPart, isToolResultPart, messageText, resultDisplay } from "../core/messages.js"
import { inputFilePaths } from "../core/toolmeta.js"
import { PROTECT_TAG_RE } from "./strip.js"

export function patternMatches(value: string, pattern: string): boolean {
  const v = value.replace(/\\/g, "/")
  const p = pattern.replace(/\\/g, "/")
  if (p.length === 0) return false
  let re = ""
  for (let i = 0; i < p.length; i++) {
    const c = p[i]
    if (c === "*") {
      if (p[i + 1] === "*") {
        if (p[i + 2] === "/") {
          re += "(?:.*/)?"
          i += 2
        } else {
          re += ".*"
          i += 1
        }
        continue
      }
      re += "[^/]*"
      continue
    }
    if (c === "?") {
      re += "[^/]"
      continue
    }
    if ("\\.^$+{}()|[]".includes(c)) re += `\\${c}`
    else re += c
  }
  return new RegExp(`^${re}$`).test(v)
}

export function nameIsProtected(name: string, patterns: readonly string[]): boolean {
  for (const pattern of patterns) {
    if (!pattern.includes("*") && !pattern.includes("?")) {
      if (pattern === name) return true
      continue
    }
    if (patternMatches(name, pattern)) return true
  }
  return false
}

export interface ProtectionRules {
  tools: readonly string[]
  files: readonly string[]
}

interface NestedCall {
  tool?: string
  name?: string
  input?: unknown
}

export function callIsProtected(
  tool: string,
  input: unknown,
  rules: ProtectionRules,
  metadata?: Record<string, unknown>,
): boolean {
  if (nameIsProtected(tool, rules.tools)) return true
  for (const filePath of inputFilePaths(tool, input)) {
    for (const pattern of rules.files) {
      if (patternMatches(filePath, pattern)) return true
    }
  }
  // Combined outputs (code-mode style) are protected when any nested call is.
  const nested = metadata?.toolCalls
  if (Array.isArray(nested)) {
    for (const call of nested as NestedCall[]) {
      const name = call.tool ?? call.name
      if (typeof name === "string" && callIsProtected(name, call.input, rules)) return true
    }
  }
  return false
}

export interface ProtectedContentOptions {
  keepUserMessages: boolean
  keepProtectTags: boolean
  protectedTools: ProtectionRules
  subagents: boolean
  /** Full child-session report for task/subagent calls, when available. */
  subagentTranscript?: (callID: string) => string | undefined
}

const TASK_TOOLS = new Set(["task", "subagent"])
const RESULT_WRAPPERS = [/<task_result>([\s\S]*?)<\/task_result>/, /<subagent\b[^>]*>([\s\S]*?)<\/subagent>/]

/** Re-fill a wrappered task output with the full child report. */
export function spliceSubagentReport(output: string, transcript: string): string {
  for (const wrapper of RESULT_WRAPPERS) {
    if (wrapper.test(output)) {
      return output.replace(wrapper, (match, body: string) => match.replace(body, `\n${transcript}\n`))
    }
  }
  return output
}

/**
 * Re-fill task/subagent outputs with the child session's current final report,
 * so the parent keeps the full text even after the child folds its own history.
 * Returns new messages; the input list is never mutated.
 */
export function refreshChildOutputs(
  messages: Message[],
  transcript: (callID: string) => string | undefined,
): Message[] {
  return messages.map((message) => {
    let messageChanged = false
    const content = message.content.map((part) => {
      if (!isToolResultPart(part)) return part
      if (part.result.type !== "text" || typeof part.result.value !== "string") return part
      const call = findCall(messages, part.id)
      if (!call || !TASK_TOOLS.has(call.tool)) return part
      const report = transcript(part.id)
      if (!report || report.length === 0) return part
      const spliced = spliceSubagentReport(part.result.value, report)
      if (spliced === part.result.value) return part
      messageChanged = true
      return { ...part, result: { type: "text" as const, value: spliced } }
    })
    return messageChanged ? { ...message, content } : message
  })
}

/**
 * Verbatim append for compression summaries: protected user texts, <protect>
 * tag bodies and protected tool outputs, in that order.
 */
export function gatherProtectedText(
  messages: Message[],
  indexes: readonly number[],
  opts: ProtectedContentOptions,
): string {
  const userTexts: string[] = []
  const tagTexts: string[] = []
  const toolSections: string[] = []

  for (const index of indexes) {
    const message = messages[index]
    if (!message) continue
    if (message.role === "user") {
      const text = messageText(message)
      if (text.length === 0) continue
      if (opts.keepUserMessages) userTexts.push(text)
      if (opts.keepProtectTags) {
        for (const match of text.matchAll(PROTECT_TAG_RE)) {
          const inner = match[1].trim()
          if (inner.length > 0) tagTexts.push(inner)
        }
      }
      continue
    }
    for (const part of message.content) {
      if (!isToolResultPart(part)) continue
      const call = findCall(messages, part.id)
      if (!call) continue
      const protectedCall = callIsProtected(call.tool, call.input, opts.protectedTools, part.metadata)
      if (!protectedCall) continue
      if (part.result.type === "error") continue
      let output = resultDisplay(part.result)
      if (output.length === 0) continue
      if (opts.subagents && TASK_TOOLS.has(call.tool) && typeof part.result.value === "string") {
        const transcript = opts.subagentTranscript?.(part.id)
        if (transcript && transcript.length > 0) output = spliceSubagentReport(output, transcript)
      }
      toolSections.push(`\n### Tool: ${call.tool}\n${output}`)
    }
  }

  let out = ""
  if (userTexts.length > 0) {
    out += "\n\nThe following user messages were sent in this conversation verbatim:"
    for (const text of userTexts) out += `\n${text}`
  }
  if (tagTexts.length > 0) {
    out += "\n\nThe following protected prompt information was included in this conversation verbatim:"
    for (const text of tagTexts) out += `\n${text}`
  }
  if (toolSections.length > 0) {
    out += "\n\nThe following protected tools were used in this conversation as well:"
    for (const section of toolSections) out += section
  }
  return out
}

function findCall(
  messages: Message[],
  callID: string,
): { tool: string; input: unknown } | undefined {
  for (const message of messages) {
    for (const part of message.content) {
      if (isToolCallPart(part) && part.id === callID) return { tool: part.name, input: part.input }
    }
  }
  return undefined
}

export function partText(part: Part): string {
  return isTextPart(part) ? part.text : ""
}
