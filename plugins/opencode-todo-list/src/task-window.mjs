// The current-task boundary for the sidebar.
//
// The sidebar shows a todo list only while it still belongs to the newest
// task. A task starts at the newest genuine user prompt; an internal note,
// a synthetic record or a queued placeholder must not end the running task.
// The task digest plugin owns the full task-window model; this module keeps
// the small boundary check the sidebar needs without depending on it.

import { todoCutoff } from "./todo-data.mjs"

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

export function messageInfo(message) {
  return isObject(message?.info) ? message.info : message ?? {}
}

export function messageID(message, fallback = "") {
  const value = message?.id ?? message?.info?.id ?? message?.messageID ?? message?.info?.messageID
  return value == null ? fallback : String(value)
}

export function messageRole(message) {
  const value = message?.type ?? message?.role ?? message?.info?.role ?? ""
  return typeof value === "string" ? value.toLowerCase() : ""
}

export function messageParts(message) {
  const list = message?.parts ?? message?.info?.parts ?? message?.content ?? []
  return Array.isArray(list) ? list.filter((part) => part && typeof part === "object") : []
}

export function messageText(message) {
  if (typeof message?.text === "string" && message.text.trim()) return message.text
  if (typeof message?.info?.text === "string" && message.info.text.trim()) return message.info.text
  const chunks = []
  for (const part of messageParts(message)) {
    if (typeof part === "string") chunks.push(part)
    else if ((part.type === "text" || part.type == null) && typeof part.text === "string") chunks.push(part.text)
  }
  return chunks.join("\n").trim()
}

/** Whether one user message is a real prompt that starts a task window.
 *
 *  Rejected: non-user records; synthetic/system ids, roles and parts;
 *  queued placeholders that the server has not promoted; and messages with
 *  no human text. This is intentionally conservative: an internal note
 *  rendered as a user message must not split the running task. */
export function isGenuinePrompt(message) {
  const role = messageRole(message)
  if (role !== "user") return false
  const info = messageInfo(message)
  const id = messageID(message)
  if (id.startsWith("sys-")) return false
  if (info.synthetic === true || message?.synthetic === true) return false
  if (info.queuedFlag === true || info.queued === true) return false
  if (info.role === "system" || message?.role === "system") return false
  const parts = messageParts(message)
  if (parts.length) {
    const textParts = parts.filter((part) => part.type === "text" || part.type == null)
    if (textParts.length && textParts.every((part) => part.synthetic === true || part.ignored === true)) return false
    const hasHumanText = textParts.some((part) => typeof part.text === "string" && part.text.trim())
    const hasTopText = typeof message?.text === "string" && message.text.trim()
    if (!hasHumanText && !hasTopText) return false
  } else if (!messageText(message)) {
    return false
  }
  return Boolean(messageText(message))
}

/** Index of the newest genuine prompt, or -1 when there is none. A revert
 *  cutoff follows the native rule: the reverted message and everything after
 *  it are undone. */
export function latestPromptIndex(messages, revertMessageID) {
  const { rows, cutoff } = todoCutoff(messages, revertMessageID)
  for (let index = cutoff; index >= 0; index -= 1) {
    if (isGenuinePrompt(rows[index])) return index
  }
  return -1
}
