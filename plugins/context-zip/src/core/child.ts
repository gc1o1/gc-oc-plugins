// Child-session report extraction: task/subagent outputs re-read the child's
// final message so the parent keeps the full report even after the child
// compresses its own history.

/** Loose structural shape of a durable entry (host schema evolves). */
interface DurableEntryLike {
  type?: unknown
  content?: unknown
}

interface TextPartLike {
  text?: unknown
}

interface ToolPartLike {
  type?: unknown
  name?: unknown
  state?: unknown
}

function entryType(entry: unknown): string {
  const value = (entry as DurableEntryLike | undefined)?.type
  return typeof value === "string" ? value : ""
}

function partText(part: unknown): string {
  const p = part as TextPartLike | undefined
  if (typeof p?.text === "string") return p.text
  const nested = p?.text as { text?: unknown } | undefined
  if (typeof nested?.text === "string") return nested.text
  return ""
}

function foldedByCompress(items: readonly unknown[]): boolean {
  for (const item of items) {
    const p = item as ToolPartLike
    if (p?.type !== "tool") continue
    if (p.name !== "compress") continue
    const status = (p.state as { status?: unknown } | undefined)?.status
    if (status === "completed") return true
  }
  return false
}

/**
 * Final report of a child session: the last assistant message's text, plus the
 * assistant message before it when that one ended in a compress call (its text
 * may otherwise have been folded away inside the child).
 */
export function childReportFromEntries(entries: readonly unknown[]): string {
  const reports: Array<{ text: string; folded: boolean }> = []
  for (const entry of entries) {
    if (entryType(entry) !== "assistant") continue
    const content = (entry as DurableEntryLike).content
    const items = Array.isArray(content) ? content : []
    const text = items
      .map(partText)
      .filter((t) => t.trim().length > 0)
      .join("\n\n")
    if (text.trim().length === 0) continue
    reports.push({ text: text.trim(), folded: foldedByCompress(items) })
  }
  const last = reports.at(-1)
  if (!last) return ""
  if (!last.folded) return last.text
  const before = reports.at(-2)
  return before ? `${before.text}\n\n${last.text}` : last.text
}

/** Child session id recorded on a task/subagent result part, when present. */
export function childSessionId(resultMetadata: unknown): string | undefined {
  const meta = resultMetadata as { sessionId?: unknown; sessionID?: unknown } | undefined
  const id =
    typeof meta?.sessionId === "string"
      ? meta.sessionId
      : typeof meta?.sessionID === "string"
        ? meta.sessionID
        : undefined
  return id !== undefined && id.length > 0 ? id : undefined
}
