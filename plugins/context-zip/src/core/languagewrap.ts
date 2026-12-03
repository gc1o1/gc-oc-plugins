// Output-side guard (the DCP `text.complete` lesson, ported to the v2 AISDK
// hook surface): strip hallucinated tool-call syntax from generated text
// BEFORE it reaches the session. Filtering failures must never return raw text.
// Stripping alone can kill the turn, so the guard also SALVAGES context-zip's
// own calls written as text (replayed as real tool calls) and REPORTS emptied
// turns to events.emptyTurn so the loop can re-prompt instead of stopping.

import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Content,
  LanguageModelV3GenerateResult,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
} from "@ai-sdk/provider"

import { OutputBuffer, scrubOutputInfo, type GuardEvents, type ScrubInfo } from "./outputguard.js"
import { salvageCallId, type SalvagedCall } from "./salvage.js"

/** Stop-like = the model ended on its own with nothing pending. Accepts the
 *  V3 {unified} shape and plain legacy strings (tests, older providers). */
function isStopLike(finishReason: unknown): boolean {
  if (finishReason === undefined || finishReason === "stop" || finishReason === "unknown") return true
  return (
    typeof finishReason === "object" &&
    finishReason !== null &&
    (finishReason as { unified?: unknown }).unified === "stop"
  )
}

export function scrubGenerateResult(
  result: LanguageModelV3GenerateResult,
  events?: GuardEvents,
): LanguageModelV3GenerateResult {
  const content: LanguageModelV3Content[] = []
  // Providers may split a single text section into several content parts.
  const joined: LanguageModelV3Content[] = []
  for (const part of result.content) {
    const prev = joined.at(-1)
    if ((part.type === "text" || part.type === "reasoning") && prev?.type === part.type) {
      prev.text += part.text
    } else joined.push({ ...part })
  }
  let visible = false
  let stripped = false
  let narrated = false
  let salvage: SalvagedCall | undefined
  const cuts: Array<{ at: number; size: number }> = []
  let tail = false
  for (const part of joined) {
    if (part.type !== "text" && part.type !== "reasoning") {
      content.push(part)
      visible = true
      continue
    }
    // Narration stripping is for visible text only; reasoning must round-trip.
    const info = scrubOutputInfo(part.text, { narration: events?.scrubNarration === true && part.type === "text" })
    cuts.push(...info.cuts)
    tail = tail || info.tail
    narrated = narrated || info.narration
    if (part.type === "reasoning" && info.text !== part.text && part.providerMetadata) {
      throw new Error("context-zip output guard: cannot redact provider-bound reasoning")
    }
    if (info.scrubbed) stripped = true
    salvage ??= info.salvage
    if (info.text.length === 0) continue
    content.push({ ...part, text: info.text })
    // Reasoning alone is not a message: the user-visible turn would be empty.
    if (part.type === "text") visible = true
  }
  if (salvage) {
    // The model wrote its call as text. Replay it as the REAL call it meant.
    content.push({ type: "tool-call", toolCallId: salvageCallId(), toolName: salvage.tool, input: salvage.input })
    visible = true
  }
  if (stripped) events?.strip?.({ salvaged: salvage !== undefined }, { cuts, tail, narration: narrated })
  if (!visible && isStopLike(result.finishReason)) events?.emptyTurn?.("generate")
  return { ...result, content }
}

function isDeltaPart(part: LanguageModelV3StreamPart): part is
  | { type: "text-delta"; id: string; delta: string }
  | { type: "reasoning-delta"; id: string; delta: string } {
  return part.type === "text-delta" || part.type === "reasoning-delta"
}

function isEndPart(part: LanguageModelV3StreamPart): part is
  | { type: "text-end"; id: string }
  | { type: "reasoning-end"; id: string } {
  return part.type === "text-end" || part.type === "reasoning-end"
}

function scrubKey(type: "text-delta" | "reasoning-delta" | "text-end" | "reasoning-end", id: string): string {
  return (type === "text-delta" || type === "text-end" ? "t:" : "r:") + id
}

// Parts that carry visible output of their own (beyond text sections).
const VISIBLE_PARTS = new Set(["tool-call", "tool-result", "file", "source", "tool-approval-request"])

export function scrubStreamResult(
  result: LanguageModelV3StreamResult,
  events?: GuardEvents,
): LanguageModelV3StreamResult {
  const reader = result.stream.getReader()
  const scrubbers = new Map<string, OutputBuffer>()
  let sawOutput = false
  let stripped = false
  let narrated = false
  let salvage: SalvagedCall | undefined
  const cuts: Array<{ at: number; size: number }> = []
  let tail = false
  let injected = false
  let reported = false
  const deltaPart = (key: string, delta: string): LanguageModelV3StreamPart => ({
    type: key.startsWith("t:") ? "text-delta" : "reasoning-delta",
    id: key.slice(2),
    delta,
  })
  const collect = (key: string, info: ScrubInfo): string => {
    if (info.scrubbed) stripped = true
    cuts.push(...info.cuts)
    tail = tail || info.tail
    narrated = narrated || info.narration
    salvage ??= info.salvage
    if (key.startsWith("t:") && info.text.length > 0) sawOutput = true
    return info.text
  }
  const inject = (controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>): void => {
    if (salvage === undefined || injected) return
    injected = true
    sawOutput = true
    controller.enqueue({
      type: "tool-call",
      toolCallId: salvageCallId(),
      toolName: salvage.tool,
      input: salvage.input,
    })
  }
  const report = (finishReason: unknown): void => {
    if (reported) return
    reported = true
    if (stripped) events?.strip?.({ salvaged: salvage !== undefined }, { cuts, tail, narration: narrated })
    if (!sawOutput && !salvage && isStopLike(finishReason)) events?.emptyTurn?.("stream")
  }
  const stream = new ReadableStream<LanguageModelV3StreamPart>({
    async pull(controller) {
      // Keep pulling until something is displayable: a pull that enqueues
      // nothing leaves a pending read stalled (web-streams does not re-call).
      for (;;) {
        const { done, value } = await reader.read()
        if (done) {
          // Truncated stream (interrupted generation): the leftovers are a
          // call fragment — flush() applies the exact full-text scrub and
          // usually returns nothing.
          for (const [key, scrub] of [...scrubbers]) {
            scrubbers.delete(key)
            const tail = collect(key, scrub.flushInfo())
            if (tail.length > 0) controller.enqueue(deltaPart(key, tail))
          }
          inject(controller)
          report(undefined)
          controller.close()
          return
        }
        if (isDeltaPart(value)) {
          const key = scrubKey(value.type, value.id)
          const scrub = scrubbers.get(key) ?? new OutputBuffer(key.startsWith("t:") ? events?.scrubNarration === true : false)
          scrubbers.set(key, scrub)
          const delta = scrub.push(value.delta)
          if (delta.length > 0) {
            if (key.startsWith("t:")) sawOutput = true
            controller.enqueue({ ...value, delta })
            return
          }
          continue
        }
        if (value.type === "finish") {
          // Some providers omit section-end events. Text must still land
          // BEFORE finish, not after it where a consumer may discard it.
          for (const [key, scrub] of scrubbers) {
            const tail = collect(key, scrub.flushInfo())
            if (tail.length > 0) controller.enqueue(deltaPart(key, tail))
          }
          scrubbers.clear()
          // A salvaged call is replayed BEFORE finish: after it, a consumer
          // may discard parts.
          inject(controller)
          report(value.finishReason)
          controller.enqueue(value)
          return
        }
        if (isEndPart(value)) {
          const key = scrubKey(value.type, value.id)
          const scrub = scrubbers.get(key)
          if (scrub) {
            scrubbers.delete(key)
            const tail = collect(key, scrub.flushInfo())
            if (tail.length > 0) controller.enqueue(deltaPart(key, tail))
          }
          controller.enqueue(value)
          return
        }
        if (VISIBLE_PARTS.has(value.type)) sawOutput = true
        controller.enqueue(value)
        return
      }
    },
    cancel(reason) {
      scrubbers.clear()
      return reader.cancel(reason)
    },
  })
  return { ...result, stream }
}

export function wrapLanguageModel(model: LanguageModelV3, events?: GuardEvents): LanguageModelV3 {
  const doGenerate = async (options: LanguageModelV3CallOptions) =>
    scrubGenerateResult(await model.doGenerate(options), events)
  const doStream = async (options: LanguageModelV3CallOptions) =>
    scrubStreamResult(await model.doStream(options), events)
  // Copying class instances loses non-enumerable properties/private receivers.
  return new Proxy(model, {
    get(target, key) {
      if (key === "doGenerate") return doGenerate
      if (key === "doStream") return doStream
      const value = Reflect.get(target, key, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}
