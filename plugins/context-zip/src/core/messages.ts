// Structural message model shared by the request pipeline and the tests.
// The hook hands us request-side messages (text/media/tool-call/tool-result/
// reasoning/compaction/effort parts); unknown part kinds pass through untouched.

export interface PartMeta {
  readonly [key: string]: unknown
}

export interface TextPart {
  type: "text"
  text: string
  metadata?: PartMeta
  providerMetadata?: PartMeta
}

export interface ToolCallPart {
  type: "tool-call"
  id: string
  name: string
  input: unknown
  metadata?: PartMeta
  providerMetadata?: PartMeta
}

export interface ToolResultPart {
  type: "tool-result"
  id: string
  name: string
  result: ResultValueLike
  metadata?: PartMeta
  providerMetadata?: PartMeta
}

export interface OpaquePart {
  type: string
  [key: string]: unknown
}

export type Part = TextPart | ToolCallPart | ToolResultPart | OpaquePart

export interface Message {
  id?: string
  role: "system" | "user" | "assistant" | "tool"
  content: Part[]
  metadata?: PartMeta
  providerMetadata?: PartMeta
  [key: string]: unknown
}

export function isTextPart(part: Part): part is TextPart {
  return part.type === "text" && typeof (part as TextPart).text === "string"
}

export function isToolCallPart(part: Part): part is ToolCallPart {
  return part.type === "tool-call" && typeof (part as ToolCallPart).id === "string"
}

export function isToolResultPart(part: Part): part is ToolResultPart {
  return part.type === "tool-result" && typeof (part as ToolResultPart).id === "string"
}

export function isUserMessage(message: Message): boolean {
  return message.role === "user"
}

export function isAssistantMessage(message: Message): boolean {
  return message.role === "assistant"
}

/** A part explicitly marked invisible to the model. */
export function partIsIgnored(part: Part): boolean {
  const meta = part.metadata as PartMeta | undefined
  return meta?.ignored === true || (part as OpaquePart).ignored === true
}

/** User messages that carry no model-visible content. */
export function userMessageIsBlank(message: Message): boolean {
  if (message.role !== "user") return false
  return message.content.length === 0 || message.content.every((part) => partIsIgnored(part) || !isTextPart(part) || part.text.trim() === "")
}

export function textParts(message: Message): TextPart[] {
  return message.content.filter(isTextPart)
}

export function messageText(message: Message): string {
  return textParts(message)
    .map((part) => part.text)
    .join("\n")
}

export function toolCalls(message: Message): ToolCallPart[] {
  return message.content.filter(isToolCallPart)
}

export function toolResults(message: Message): ToolResultPart[] {
  return message.content.filter(isToolResultPart)
}

export function hasToolCall(message: Message, toolName: string): boolean {
  return toolCalls(message).some((call) => call.name === toolName)
}

/** True when the message runs `toolName`: a direct call, Code Mode `execute`
 *  code that calls `tools.<toolName>`, or a recorded result for it.  Code Mode
 *  hides nested calls inside the `execute` part, so a name match alone misses
 *  them. */
export function invokedTool(message: Message, toolName: string): boolean {
  if (hasToolCall(message, toolName)) return true
  if (toolResults(message).some((result) => result.name === toolName)) return true
  return toolCalls(message).some((call) => {
    const input = call.input as { code?: unknown } | null | undefined
    return (
      typeof input === "object" &&
      input !== null &&
      typeof input.code === "string" &&
      codeCallsTool(input.code, toolName)
    )
  })
}

function codeCallsTool(code: string, toolName: string): boolean {
  const escaped = toolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`tools\\s*(?:\\.${escaped}|\\[\\s*["']${escaped}["']\\s*\\])`).test(code)
}

/** The first model-visible text of a user message (protection rules use it). */
export function firstUserText(message: Message): string {
  for (const part of message.content) {
    if (isTextPart(part) && !partIsIgnored(part) && part.text.trim() !== "") return part.text
  }
  return ""
}

export function cloneMessage(message: Message): Message {
  return {
    ...message,
    content: message.content.map((part) => {
      const copy = { ...(part as Record<string, unknown>) } as Part
      if (copy.type === "tool-result") copy.result = structuredClone(copy.result)
      if (copy.type === "tool-call") copy.input = structuredClone(copy.input)
      return copy
    }),
  }
}

/** Drop provider metadata from a part (model-switch hygiene); content stays. */
export function stripPartProviderMetadata(part: Part): Part {
  if (!("metadata" in part) && !("providerMetadata" in part)) return part
  const clone: OpaquePart = { ...part } as OpaquePart
  delete clone.metadata
  delete clone.providerMetadata
  return clone as Part
}

export interface ResultValueLike {
  type?: string
  value?: unknown
}

/** A tool result reduced to its display string, or null when it is not text. */
export function resultText(result: unknown): string | null {
  const value = result as ResultValueLike | null | undefined
  if (!value || typeof value !== "object") return typeof result === "string" ? result : null
  if (value.type === "text" && typeof value.value === "string") return value.value
  return null
}

export function resultErrorText(result: unknown): string | null {
  const value = result as ResultValueLike | null | undefined
  if (!value || typeof value !== "object") return null
  if (value.type === "error") {
    return typeof value.value === "string" ? value.value : JSON.stringify(value.value)
  }
  return null
}

/** String form used for token accounting and archiving. */
export function resultDisplay(result: unknown): string {
  const text = resultText(result)
  if (text !== null) return text
  const error = resultErrorText(result)
  if (error !== null) return error
  try {
    return JSON.stringify(result)
  } catch {
    return String(result)
  }
}
