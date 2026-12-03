// The universal "zip" store: every pruned artifact is archived and retrievable.

import fs from "node:fs"
import path from "node:path"

import { formatArchiveId, decodeArchiveId } from "../core/ids.js"
import { storageRoot } from "./persistence.js"

export type ArchiveKind =
  | "omitted-read"
  | "dedup-output"
  | "purged-input"
  | "swept-output"
  | "compressed-source"
  | "redistiled-source"

export type ArchiveReason =
  | "edited"
  | "covered"
  | "repeated"
  | "duplicate"
  | "failure"
  | "sweep"
  | "aged"
  | "folded"
  | "redistiled"

export interface ArchiveEntry {
  id: string
  kind: ArchiveKind
  callID?: string
  tool: string
  path?: string
  reason: ArchiveReason
  chars: number
  /** Rendered once at archive time; the request view reuses these exact bytes. */
  placeholder: string
  blockNo?: number
  dropped?: boolean
  madeAt: number
}

const REASON_TEXT: Record<ArchiveReason, string> = {
  edited: "superseded file read (state before later edits)",
  covered: "superseded file read (covered by a later re-read)",
  repeated: "superseded file read (a later identical snapshot exists)",
  duplicate: "duplicate call; the newest output is kept",
  "failure": "failed-call input was archived",
  sweep: "swept to save context",
  aged: "aged out of the live view",
  folded: "raw content of a compressed range",
  redistiled: "summary text before re-distillation",
}

export function reasonText(reason: ArchiveReason): string {
  return REASON_TEXT[reason]
}

/** One uniform stub shape for every archived artifact; built once, stored verbatim. */
export function makeOutputStub(id: string, reason: ArchiveReason): string {
  return `[context-zip: tool output #${id} archived (${REASON_TEXT[reason]}). Retrieve with context_retrieve({"id":"${id}"})]`
}

export function makeInputStub(id: string): string {
  return `[context-zip: tool input #${id} archived (${REASON_TEXT["failure"]}). Retrieve with context_retrieve({"id":"${id}"})]`
}

export function makeCompressedStub(id: string): string {
  return `[context-zip: raw content #${id} archived (${REASON_TEXT.folded}). Retrieve with context_retrieve({"id":"${id}"})]`
}

export function archiveDir(sessionId: string): string {
  return path.join(storageRoot(), "archive", sessionId)
}

export function archiveFile(sessionId: string, id: string): string {
  return path.join(archiveDir(sessionId), `${id}.txt`)
}

export interface ArchiveInput {
  kind: ArchiveKind
  reason: ArchiveReason
  tool: string
  callID?: string
  path?: string
  blockNo?: number
  content: string
}

/**
 * Write-before-record: the entry only becomes visible once its bytes are on
 * disk, so a failed write never leaves an unretrievable stub in the view.
 */
export function putArchive(
  sessionId: string,
  entries: ArchiveEntry[],
  nextIdRef: { value: number },
  input: ArchiveInput,
): ArchiveEntry | undefined {
  const id = formatArchiveId(nextIdRef.value)
  try {
    fs.mkdirSync(archiveDir(sessionId), { recursive: true })
    fs.writeFileSync(archiveFile(sessionId, id), input.content, "utf8")
  } catch {
    return undefined
  }
  nextIdRef.value += 1
  const placeholder =
    input.kind === "purged-input"
      ? makeInputStub(id)
      : input.kind === "compressed-source"
        ? makeCompressedStub(id)
        : makeOutputStub(id, input.reason)
  const entry: ArchiveEntry = {
    id,
    kind: input.kind,
    callID: input.callID,
    tool: input.tool,
    path: input.path,
    reason: input.reason,
    chars: input.content.length,
    placeholder,
    blockNo: input.blockNo,
    madeAt: Date.now(),
  }
  entries.push(entry)
  return entry
}

export function getArchiveContent(sessionId: string, id: string): string | undefined {
  try {
    return fs.readFileSync(archiveFile(sessionId, id), "utf8")
  } catch {
    return undefined
  }
}

export function deleteArchiveFile(sessionId: string, id: string): void {
  try {
    fs.rmSync(archiveFile(sessionId, id), { force: true })
  } catch {
    // idempotent
  }
}

/** Oldest live entries first, until the retained total fits the cap. */
export function planEvictions(entries: ArchiveEntry[], capChars: number): ArchiveEntry[] {
  const live = entries.filter((e) => !e.dropped)
  let total = live.reduce((sum, e) => sum + e.chars, 0)
  const evict: ArchiveEntry[] = []
  for (const entry of live) {
    if (total <= capChars) break
    evict.push(entry)
    total -= entry.chars
  }
  return evict
}

export function applyEvictions(sessionId: string, entries: ArchiveEntry[], capChars: number): ArchiveEntry[] {
  const evict = planEvictions(entries, capChars)
  for (const entry of evict) {
    deleteArchiveFile(sessionId, entry.id)
    entry.dropped = true
  }
  return evict
}

export interface ArchiveMatch {
  entry: ArchiveEntry
  snippet: string
}

/**
 * Search stored originals. `query` is a substring, or /pattern/flags as a
 * regular expression. Archived entries only; dropped content is not searchable.
 */
export function searchArchive(
  sessionId: string,
  entries: ArchiveEntry[],
  query: string,
  limit = 20,
): ArchiveMatch[] {
  let test: (text: string) => boolean
  let locate: (text: string) => number
  const asRegex = /^\/(.+)\/([gimsuy]*)$/.exec(query.trim())
  if (asRegex) {
    let re: RegExp
    try {
      re = new RegExp(asRegex[1], asRegex[2].replace("g", ""))
    } catch {
      return []
    }
    test = (text) => re.test(text)
    locate = (text) => text.search(re)
  } else {
    const needle = query.toLowerCase()
    test = (text) => text.toLowerCase().includes(needle)
    locate = (text) => text.toLowerCase().indexOf(needle)
  }
  const matches: ArchiveMatch[] = []
  for (const entry of entries) {
    if (matches.length >= limit) break
    if (entry.dropped) continue
    const content = getArchiveContent(sessionId, entry.id)
    if (content === undefined || !test(content)) continue
    const at = Math.max(0, locate(content) - 60)
    const snippet = (at > 0 ? "…" : "") + content.slice(at, at + 160).replace(/\s+/g, " ")
    matches.push({ entry, snippet })
  }
  return matches
}

export function findEntry(entries: ArchiveEntry[], idOrCall: string): ArchiveEntry | undefined {
  const id = decodeArchiveId(idOrCall) ? idOrCall : undefined
  return entries.find((e) => e.id === id) ?? entries.find((e) => e.callID === idOrCall)
}
