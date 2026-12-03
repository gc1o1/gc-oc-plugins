// Native OpenCode routes bypass aisdk.language. Guard successful generation
// responses before their protocol decoder can publish ANY text to the session.
// Buffering also makes SSE/network chunking irrelevant to the safety decision.
// Like the aisdk guard, this boundary salvages context-zip calls written as
// text (injecting them back as REAL protocol tool calls) and reports emptied
// turns to events.emptyTurn so the loop can recover.

import { scrubOutputInfo, type GuardEvents } from "./outputguard.js"
import { salvageCallId, type SalvagedCall } from "./salvage.js"

type RecordValue = Record<string, any>
interface Slot { owner: RecordValue; key: string; channel: string; visible: boolean }
const record = (v: unknown): v is RecordValue => typeof v === "object" && v !== null && !Array.isArray(v)

export type WireProtocol = "chat" | "responses" | "messages" | "gemini"

export function responseProtocol(url: string): WireProtocol | undefined {
  const path = new URL(url).pathname.replace(/\/$/, "")
  if (/\/chat\/completions$/.test(path)) return "chat"
  if (/\/responses(?:\/compact)?$/.test(path)) return "responses"
  if (/\/messages$/.test(path)) return "messages"
  if (/:(?:streamGenerateContent|generateContent)$/.test(path)) return "gemini"
  return undefined
}

/** Collect only protocol-defined MODEL TEXT. Tool arguments, tool results,
 *  signatures, encrypted reasoning, usage and finish metadata are not text.
 *  `visible` marks user-visible model text (not thinking/reasoning). */
function textSlots(body: RecordValue, protocol: WireProtocol, streaming: boolean): Slot[] {
  const slots: Slot[] = []
  const add = (owner: unknown, key: string, channel: string, visible = false) => {
    if (record(owner) && typeof owner[key] === "string") slots.push({ owner, key, channel, visible })
  }
  if (protocol === "chat") {
    for (const choice of body.choices ?? []) {
      const message = streaming ? choice.delta : choice.message
      if (!record(message)) continue
      const base = `choice:${choice.index ?? 0}:`
      add(message, "content", base + "text", true)
      add(message, "refusal", base + "text", true)
      for (const field of ["reasoning_content", "reasoning", "reasoning_text"]) add(message, field, base + field)
      for (const detail of message.reasoning_details ?? []) {
        if (detail.type === "reasoning.text") add(detail, "text", base + `detail:${detail.index ?? detail.id ?? 0}:text`)
        if (detail.type === "reasoning.summary") add(detail, "summary", base + `detail:${detail.index ?? detail.id ?? 0}:summary`)
      }
      if (Array.isArray(message.content)) {
        for (const part of message.content) if (part.type === "text") add(part, "text", base + "text", true)
      }
    }
  } else if (protocol === "messages") {
    const base = `block:${body.index ?? 0}:`
    if (body.type === "content_block_delta") {
      if (body.delta?.type === "text_delta") add(body.delta, "text", base + "text", true)
      if (body.delta?.type === "thinking_delta") add(body.delta, "thinking", base + "thinking")
    }
    if (body.type === "content_block_start") {
      if (body.content_block?.type === "text") add(body.content_block, "text", base + "text", true)
      if (body.content_block?.type === "thinking") add(body.content_block, "thinking", base + "thinking")
    }
    if (Array.isArray(body.content)) body.content.forEach((part: RecordValue, i: number) => {
      if (part.type === "text") add(part, "text", `block:${i}:text`, true)
      if (part.type === "thinking") add(part, "thinking", `block:${i}:thinking`)
    })
  } else if (protocol === "gemini") {
    for (const candidate of body.candidates ?? []) {
      for (const part of candidate.content?.parts ?? []) {
        add(part, "text", `candidate:${candidate.index ?? 0}:${part.thought ? "thought" : "text"}`, !part.thought)
      }
    }
  } else {
    // Incremental text, plus redundant full snapshots. Snapshots are scrubbed
    // independently, not appended to their already-delivered delta channel.
    const type = body.type ?? ""
    if (/^response\.(?:output_text|refusal|reasoning_summary_text|reasoning_text)\.delta$/.test(type)) {
      add(body, "delta", `${body.item_id ?? body.output_index ?? 0}:${body.content_index ?? body.summary_index ?? 0}:${type}`, !type.includes("reasoning"))
    }
    if (/^response\.(?:output_text|refusal|reasoning_summary_text|reasoning_text)\.done$/.test(type)) {
      add(body, type.includes("refusal") ? "refusal" : "text", "snapshot:done", !type.includes("reasoning"))
    }
    const visit = (item: unknown) => {
      if (!record(item)) return
      if (["output_text", "text", "summary_text", "reasoning_text"].includes(item.type)) {
        add(item, "text", `snapshot:${slots.length}`, item.type === "output_text" || item.type === "text")
      }
      if (item.type === "refusal") add(item, "refusal", `snapshot:${slots.length}`, true)
      for (const field of ["output", "content", "summary"]) {
        if (Array.isArray(item[field])) for (const child of item[field]) visit(child)
      }
    }
    visit(body)
    visit(body.response)
    visit(body.item)
    visit(body.part)
  }
  return slots
}

interface WireInfo {
  stripped: boolean
  salvage?: SalvagedCall
  visible: boolean
  toolCall: boolean
  cuts: Array<{ at: number; size: number }>
  tail: boolean
  narration: boolean
}

/** Does the response ALREADY carry a real tool call? Then nothing is missing. */
function hasToolCall(bodies: RecordValue[], protocol: WireProtocol, streaming: boolean): boolean {
  const itemCall = (item: unknown): boolean => {
    if (!record(item)) return false
    if (item.type === "tool_use" || item.type === "function_call") return true
    if (item.type === "content_block_start" && item.content_block?.type === "tool_use") return true
    if (item.delta?.type === "input_json_delta") return true
    for (const field of ["output", "content", "summary", "parts", "tool_calls"]) {
      if (Array.isArray(item[field]) && item[field].some(itemCall)) return true
    }
    return false
  }
  for (const body of bodies) {
    if (protocol === "chat") {
      for (const choice of body.choices ?? []) {
        const message = streaming ? choice.delta : choice.message
        if (record(message) && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) return true
        if (choice.finish_reason === "tool_calls") return true
      }
    } else if (protocol === "messages") {
      if (itemCall(body)) return true
    } else if (protocol === "responses") {
      if (itemCall(body.item) || itemCall(body.response) || itemCall(body)) return true
    } else {
      for (const candidate of body.candidates ?? []) {
        for (const part of candidate.content?.parts ?? []) if (record(part) && part.functionCall) return true
      }
    }
  }
  return false
}

function scrubBodies(bodies: RecordValue[], protocol: WireProtocol, streaming: boolean, events?: GuardEvents): WireInfo {
  const channels = new Map<string, Slot[]>()
  const slots = bodies.flatMap((body) => textSlots(body, protocol, streaming))
  for (const [index, slot] of slots.entries()) {
    // Snapshots are complete values, never deltas spanning frames.
    const channel = slot.channel.startsWith("snapshot:") ? `${index}:${slot.channel}` : slot.channel
    const group = channels.get(channel) ?? []
    group.push(slot)
    channels.set(channel, group)
  }
  let stripped = false
  let narration = false
  let salvage: SalvagedCall | undefined
  const cuts: Array<{ at: number; size: number }> = []
  let tail = false
  for (const group of channels.values()) {
    const text = group.map(({ owner, key }) => owner[key]).join("")
    // Narration stripping is for visible text only; thinking/reasoning keeps
    // its bytes (signed thinking must round-trip).
    const info = scrubOutputInfo(text, {
      narration: events?.scrubNarration === true && group.some(({ visible }) => visible),
    })
    if (!info.scrubbed) continue
    stripped = true
    narration = narration || info.narration
    salvage ??= info.salvage
    cuts.push(...info.cuts)
    tail = tail || info.tail
    // Signed thinking must round-trip byte-for-byte to the provider. If it
    // contains reserved artifacts, withhold the response rather than forge an
    // edited thinking block under its original signature.
    if ((protocol === "messages" && group[0]!.channel.endsWith(":thinking")) ||
        group.some(({ owner }) => typeof owner.signature === "string" && owner.signature.length > 0)) {
      throw new Error("context-zip output guard: cannot redact signed reasoning")
    }
    // The response is already fully buffered: replacing the first delta and
    // clearing later deltas cannot expose an unsafe intermediate prefix.
    group.forEach(({ owner, key }, index) => { owner[key] = index === 0 ? info.text : "" })
  }
  const visible = slots.some(({ owner, key, visible }) => visible && owner[key].length > 0)
  return { stripped, salvage, visible, toolCall: hasToolCall(bodies, protocol, streaming), cuts, tail, narration }
}

/** Replay a text-written call as the REAL protocol tool call it should have
 *  been. Mutates parsed bodies (SSE frames re-serialize their body refs);
 *  streaming protocols that need extra event bodies get them returned. */
function injectWireCall(
  bodies: RecordValue[],
  protocol: WireProtocol,
  salvaged: SalvagedCall,
  streaming: boolean,
): RecordValue[] {
  const callId = salvageCallId()
  if (protocol === "chat") {
    // Prefer the finish frame so tool_calls lands beside finish_reason; else
    // the first frame that carries a message/delta object at all.
    let target: RecordValue | undefined
    for (const body of bodies) {
      for (const choice of body.choices ?? []) {
        if (typeof choice.finish_reason === "string") { target = choice; break }
        if (!target && (record(choice.delta) || record(choice.message))) target = choice
      }
      if (target && typeof target.finish_reason === "string") break
    }
    const message = target && record(streaming ? target.delta : target.message)
      ? (streaming ? target.delta : target.message)
      : undefined
    if (target && message) {
      const list = Array.isArray(message.tool_calls) ? message.tool_calls : []
      message.tool_calls = [...list, {
        index: list.length,
        id: callId,
        type: "function",
        function: { name: salvaged.tool, arguments: salvaged.input },
      }]
      if ("finish_reason" in target) target.finish_reason = "tool_calls"
    }
    return []
  }
  if (protocol === "messages") {
    const toolUse = { type: "tool_use", id: "toolu_" + callId, name: salvaged.tool, input: salvaged.args }
    if (!streaming) {
      const body = bodies.find((candidate) => Array.isArray(candidate.content))
      if (body) body.content.push(toolUse)
      else if (bodies[0]) bodies[0].content = [toolUse]
      return []
    }
    let index = 1
    for (const body of bodies) if (typeof body.index === "number" && body.index >= index) index = body.index + 1
    return [
      { type: "content_block_start", index, content_block: toolUse },
      { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: salvaged.input } },
      { type: "content_block_stop", index },
    ]
  }
  if (protocol === "responses") {
    const item = {
      id: "fc_" + callId,
      type: "function_call",
      call_id: "call_" + salvageCallId(),
      name: salvaged.tool,
      arguments: salvaged.input,
    }
    if (!streaming) {
      const output = Array.isArray(bodies[0]?.output)
        ? bodies[0].output
        : Array.isArray(bodies[0]?.response?.output)
          ? bodies[0].response.output
          : undefined
      if (output) output.push(item)
      else if (bodies[0]) bodies[0].output = [item]
      return []
    }
    let index = 0
    for (const body of bodies) if (typeof body.output_index === "number" && body.output_index >= index) index = body.output_index + 1
    return [
      { type: "response.output_item.added", output_index: index, item: { ...item, arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: item.id, output_index: index, delta: salvaged.input },
      { type: "response.function_call_arguments.done", item_id: item.id, output_index: index, arguments: salvaged.input },
      { type: "response.output_item.done", output_index: index, item },
    ]
  }
  const call = { functionCall: { name: salvaged.tool, args: salvaged.args } }
  for (const body of bodies) {
    for (const candidate of body.candidates ?? []) {
      if (Array.isArray(candidate.content?.parts)) {
        candidate.content.parts.push(call)
        return []
      }
    }
  }
  return []
}

export function scrubWireBody(text: string, protocol: WireProtocol, sse: boolean, events?: GuardEvents): string {
  const finish = (info: WireInfo, replayed: boolean) => {
    if (info.stripped) events?.strip?.({ salvaged: replayed }, { cuts: info.cuts, tail: info.tail, narration: info.narration })
    if (!info.visible && !info.toolCall && !info.salvage) events?.emptyTurn?.(protocol)
  }
  if (!sse) {
    const value = JSON.parse(text)
    const bodies = Array.isArray(value) ? value : [value]
    const info = scrubBodies(bodies, protocol, false, events)
    let replayed = false
    if (info.salvage && !info.toolCall) {
      injectWireCall(bodies, protocol, info.salvage, false)
      replayed = true
    }
    finish(info, replayed)
    return JSON.stringify(value)
  }
  const frames = text.replace(/\r\n|\r/g, "\n").replace(/^\uFEFF/, "").split("\n\n").map((frame) => {
    const lines = frame.split("\n")
    const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n")
    const body = data.trim() && data.trim() !== "[DONE]" ? JSON.parse(data) : undefined
    return { frame, lines, body }
  })
  const bodies = frames.flatMap(({ body }) => body ? [body] : [])
  const info = scrubBodies(bodies, protocol, true, events)
  let replayed = false
  let extra: RecordValue[] = []
  if (info.salvage && !info.toolCall) {
    extra = injectWireCall(bodies, protocol, info.salvage, true)
    replayed = true
  }
  finish(info, replayed)
  const rendered = frames.map(({ frame, lines, body }) => {
    if (!body) return frame
    let emitted = false
    return lines.flatMap((line) => {
      if (!line.startsWith("data:")) return [line]
      if (emitted) return []
      emitted = true
      return ["data: " + JSON.stringify(body)]
    }).join("\n")
  }).join("\n\n")
  if (extra.length === 0) return rendered
  // Appended event bodies become their own SSE frames at the end.
  return rendered + "\n\n" + extra.map((body) => "data: " + JSON.stringify(body)).join("\n\n")
}

export async function guardHttpResponse(
  response: Response,
  requestURL: string,
  events?: GuardEvents,
): Promise<Response> {
  const protocol = responseProtocol(requestURL)
  if (!response.ok || !response.body) return response
  if (!protocol) {
    await response.body.cancel().catch(() => {})
    throw new Error("context-zip output guard: unsupported native generation endpoint")
  }
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase()
  if (type !== "text/event-stream" && type !== "application/json") {
    await response.body.cancel().catch(() => {})
    throw new Error("context-zip output guard: unsupported generation response type")
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const chunks: string[] = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > 16 * 1024 * 1024) throw new Error("context-zip output guard: response exceeds safety limit")
      chunks.push(decoder.decode(value, { stream: true }))
    }
    chunks.push(decoder.decode())
    const text = scrubWireBody(chunks.join(""), protocol, type === "text/event-stream", events)
    const headers = new Headers(response.headers)
    for (const name of ["content-length", "content-encoding", "transfer-encoding", "etag", "content-md5"]) headers.delete(name)
    return new Response(text, { status: response.status, statusText: response.statusText, headers })
  } catch {
    // Never return the original bytes on a parsing/filtering failure.
    await reader.cancel().catch(() => {})
    // Parser errors can contain excerpts of the untrusted payload. Do not put
    // them in the visible error message OR its serialized cause chain.
    throw new Error("context-zip output guard: response withheld")
  } finally {
    reader.releaseLock()
  }
}
