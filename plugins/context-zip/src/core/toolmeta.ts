// Tool-call metadata extraction: pairing calls with results and pulling file
// paths out of tool inputs (used by staleness detection and protection rules).
import {
  isToolCallPart,
  isToolResultPart,
  resultErrorText,
  resultText,
  type Message,
  type ToolCallPart,
  type ToolResultPart,
} from "./messages.ts"

export interface CallRecord {
  callID: string
  tool: string
  input: unknown
  status: "completed" | "error" | "running"
  /** Result value when completed. */
  output: unknown
  /** Result value when errored. */
  error: unknown
  /** Raw message index carrying the tool call. */
  callIndex: number
  /** Raw message index carrying the tool result, or -1. */
  resultIndex: number
}

export function collectCalls(messages: readonly Message[]): CallRecord[] {
  const results = new Map<string, { part: ToolResultPart; index: number }>()
  messages.forEach((message, index) => {
    for (const part of message.content) {
      if (isToolResultPart(part) && !results.has(part.id)) results.set(part.id, { part, index })
    }
  })

  const records: CallRecord[] = []
  messages.forEach((message, index) => {
    for (const part of message.content) {
      if (!isToolCallPart(part)) continue
      const hit = results.get(part.id)
      const record: CallRecord = {
        callID: part.id,
        tool: part.name,
        input: part.input,
        status: hit ? (resultErrorText(hit.part.result) !== null ? "error" : "completed") : "running",
        output: hit ? (hit.part.result as { value?: unknown })?.value : undefined,
        error: hit && resultErrorText(hit.part.result) !== null ? (hit.part.result as { value?: unknown })?.value : undefined,
        callIndex: index,
        resultIndex: hit ? hit.index : -1,
      }
      records.push(record)
    }
  })
  return records
}

const PATCH_FILE_RE = /^\*\*\* (?:Add|Delete|Update) File: (.+)$/gm

function stringField(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null
}

/** File paths referenced by a tool input (deduplicated, order preserved). */
export function inputFilePaths(tool: string, input: unknown): string[] {
  const out: string[] = []
  const push = (path: unknown) => {
    const text = stringField(path)
    if (text && !out.includes(text)) out.push(text)
  }
  if (!input || typeof input !== "object") return out
  const record = input as Record<string, unknown>

  if (tool === "apply_patch" || tool === "patch") {
    const patchText = stringField(record.patchText) ?? stringField(record.patch)
    if (patchText) {
      PATCH_FILE_RE.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = PATCH_FILE_RE.exec(patchText)) !== null) push(match[1])
    }
  }
  if (tool === "multiedit") {
    push(record.filePath)
    const edits = Array.isArray(record.edits) ? record.edits : []
    for (const edit of edits) {
      if (edit && typeof edit === "object") push((edit as Record<string, unknown>).filePath)
    }
  }
  if (tool === "read" || tool === "write" || tool === "edit") push(record.path)
  push(record.filePath)
  return out
}

export type { ToolCallPart, ToolResultPart }
