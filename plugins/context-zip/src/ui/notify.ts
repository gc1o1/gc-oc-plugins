// Notification payloads: one builder per event kind, rendered per channel
// (chat text vs toast) and per detail level.

import type { CompressResult } from "../tools/compress.js"
import type { SweepOutcome } from "../tools/sweep.js"
import { fmtTokens } from "./format.js"

export type NotifyLevel = "off" | "minimal" | "detailed"
export type NotifyChannel = "chat" | "toast"

export interface ToastPayload {
  title: string
  message: string
  variant: "info" | "success" | "warning" | "error"
  duration?: number
}

export interface Notification {
  chat: string
  toast: ToastPayload
}

const TOAST_TITLE = "context-zip"

/** Percentage of the original size, one decimal below 10% (3.6%, 34%, <0.1%). */
function fmtPercent(fraction: number): string {
  const pct = fraction * 100
  const rounded = pct < 10 ? Math.round(pct * 10) / 10 : Math.round(pct)
  if (pct > 0 && rounded === 0) return "<0.1%"
  return `${Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)}%`
}

export function notifyCompression(
  result: CompressResult,
  opts: { level: NotifyLevel; sessionLabel: string; batchTopic?: string; echoSummaries?: boolean },
): Notification | undefined {
  if (opts.level === "off" || result.blocks.length === 0) return undefined
  const { chunkBefore, chunkAfter, chunkOriginal, contextBefore, contextAfter } = result.sizes
  // Chunk line: previous chunk size -> the new size as a percentage of the
  // original material behind it (new chunk size / original size * 100).
  const chunk =
    chunkOriginal > 0
      ? `${fmtTokens(chunkBefore)} \u2192 ${fmtPercent(chunkAfter / chunkOriginal)}`
      : `${fmtTokens(chunkBefore)} \u2192 ${fmtTokens(chunkAfter)}`
  const context = `${fmtTokens(contextBefore)} \u2192 ${fmtTokens(contextAfter)}`
  const batch = result.blocks[0]?.batchNo
  // The session is named in every notification (its title, human-readable):
  // toasts are global, so the reader must be able to tell WHERE the
  // compression happened. The first row is just the session title, the next
  // row the context sizes; the toast title already carries the plugin name,
  // so the body never repeats it.
  const session = opts.sessionLabel
  if (opts.level === "minimal") {
    const chat = `${session}\n${context}`
    return {
      chat,
      toast: { title: TOAST_TITLE, message: chat, variant: "info", duration: 5000 },
    }
  }
  const lines = [session, context]
  lines.push(
    chunkOriginal > 0
      ? `\u2192 chunk ${fmtTokens(chunkBefore)} \u2192 ${fmtTokens(chunkAfter)} (${fmtPercent(chunkAfter / chunkOriginal)} of ${fmtTokens(chunkOriginal)} original)`
      : `\u2192 chunk ${chunk}`,
  )
  lines.push(`\u2192 Batch #${batch ?? "?"}`)
  for (const block of result.blocks) {
    lines.push(
      `\u2192 #${block.blockNo} (${block.mode}, ${block.topic}): -${fmtTokens(block.sourceTokens)} +${fmtTokens(block.resultTokens)}`,
    )
  }
  if (opts.batchTopic) lines.push(`\u2192 Topic: ${opts.batchTopic}`)
  const itemCount = `${result.messageCount} message(s)`
  lines.push(`\u2192 Items: ${itemCount} folded`)
  if (opts.echoSummaries && result.blocks.length > 0) {
    lines.push(`\u2192 ${result.text.split("\n")[0] ?? ""}`)
  }
  const chat = lines.join("\n")
  return {
    chat,
    toast: { title: TOAST_TITLE, message: chat.split("\n").slice(0, 6).join("\n"), variant: "info", duration: 6000 },
  }
}

export function notifyPrune(
  outcome: SweepOutcome,
  opts: { level: NotifyLevel; source: "sweep" | "strategy" },
): Notification | undefined {
  if (opts.level === "off" || outcome.swept === 0) return undefined
  const metrics = `~${fmtTokens(outcome.tokensFreed)} freed \u00b7 ${outcome.swept} call(s)`
  // The toast title carries the plugin name — the body stays bare metrics.
  if (opts.level === "minimal") {
    return { chat: metrics, toast: { title: TOAST_TITLE, message: metrics, variant: "info", duration: 4000 } }
  }
  const lines = [`${metrics} \u00b7 ${opts.source === "sweep" ? "swept" : "deduplicated"}`]
  for (const item of outcome.items.slice(0, 10)) {
    const key = item.key.length > 48 ? `${item.key.slice(0, 45)}...` : item.key
    lines.push(`\u2192 ${item.tool}: ${key}`)
  }
  if (outcome.items.length > 10) lines.push(`... and ${outcome.items.length - 10} more`)
  const chat = lines.join("\n")
  return {
    chat,
    toast: { title: TOAST_TITLE, message: chat.split("\n").slice(0, 6).join("\n"), variant: "info", duration: 5000 },
  }
}

export function configWarningToast(warnings: ReadonlyArray<{ layer: string; file?: string; message: string }>): ToastPayload | undefined {
  if (warnings.length === 0) return undefined
  const shown = warnings.slice(0, 3)
  const extra = warnings.length - shown.length
  const message = shown.map((w) => `${w.layer}: ${w.message}`).join("\n") + (extra > 0 ? `\n(+${extra} more)` : "")
  return { title: `${TOAST_TITLE} config warning`, message, variant: "warning", duration: 7000 }
}
