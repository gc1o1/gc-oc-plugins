
/**
 * context_retrieve — browse and read the session's archive ("the zip"), and
 * restore one compressed block either into the conversation view or to a
 * private local file. Every pruned artifact keeps its stored content here; a
 * compressed-range entry is a rendered text snapshot, not guaranteed original
 * provider bytes. The model can list entries, search their contents, fetch one
 * by id, or restore a block by number.
 */

import { decodeBlockRef } from "../core/ids.js"
import type { Message } from "../core/messages.js"
import type { Config } from "../config.js"
import { getArchiveContent, searchArchive, findEntry } from "../store/archive.js"
import { findTarget, type SessionData } from "../store/state.js"
import { exportBlock } from "./export.js"
import { restoreBlockInContext } from "./restore.js"

export type RestoreMode = "context" | "file"

export interface RetrieveArgs {
  id?: string
  list?: boolean
  search?: string
  /** One active or inactive summary block number to restore. */
  restore?: number | string
  /** Where a restore should land: the conversation view (default) or a file. */
  mode?: RestoreMode
}

export interface RetrieveDeps {
  state: SessionData
  /** Required for restore actions; list/search/id do not need it. */
  config?: Config
  /** Raw conversation snapshot (helps restore estimate and reconcile). */
  messages?: readonly Message[]
  /** Child final reports for task/subagent outputs (experimental.subagents). */
  childReports?: (callID: string) => string | undefined
  /** Assistant message that produced the call, when the host supplies one. */
  responseId?: string
  now?: number
}

export function runRetrieve(args: RetrieveArgs, deps: RetrieveDeps): string {
  const { state } = deps
  const entries = state.archive

  if (args.restore !== undefined) return runRestore(args, deps)

  if (typeof args.id === "string" && args.id.trim().length > 0) {
    return fetchOne(state, args.id.trim())
  }

  if (typeof args.search === "string" && args.search.trim().length > 0) {
    const query = args.search.trim()
    const matches = searchArchive(state.sessionId, entries, query)
    if (matches.length === 0) return `Nothing in the archive matches ${query}.`
    return matches
      .map((match) => {
        const { entry, snippet } = match
        const where = entry.path ? ` of ${entry.path}` : ""
        return `# ${entry.id} — ${entry.tool}${where} (${entry.chars} chars)\n${snippet}`
      })
      .join("\n\n")
  }

  if (entries.length === 0) return "The archive is empty for this session."
  return entries
    .map((entry) => {
      const where = entry.path ?? "-"
      const dropped = entry.dropped ? "  [dropped]" : ""
      return `${entry.id}  ${entry.tool}  ${where}  ${entry.chars} chars${dropped}`
    })
    .join("\n")
}

function runRestore(args: RetrieveArgs, deps: RetrieveDeps): string {
  if (args.id !== undefined || args.list === true || args.search !== undefined) {
    return 'Pick one action per call: {"restore": N} restores a block, while "id", "search" and "list" browse archived entries. Nothing was changed.'
  }
  const blockNo = parseBlockNumber(args.restore)
  if (blockNo === undefined) {
    return 'restore must be one positive summary block number, e.g. {"restore": 2}. Block tokens (@b2@) are accepted too. Nothing was changed.'
  }
  const mode = args.mode ?? "context"
  if (mode !== "context" && mode !== "file") {
    return 'mode must be "context" or "file". Nothing was changed.'
  }
  if (mode === "file") {
    const target = findTarget(deps.state, blockNo)
    if (!target) return `Summary #${blockNo} does not exist in this session.`
    const displayId = target.displayId
    if (
      deps.responseId &&
      deps.state.restore?.responseId === deps.responseId &&
      deps.state.restore.blockNo !== displayId
    ) {
      return `Only one block may be restored per assistant response. This response already restored block #${deps.state.restore.blockNo}; restore block #${displayId} in a later response. Nothing was changed.`
    }
    const outcome = exportBlock(deps.state, blockNo, {
      ...(deps.now === undefined ? {} : { now: deps.now }),
      ...(deps.messages === undefined ? {} : { messages: deps.messages }),
      ...(deps.responseId === undefined ? {} : { responseId: deps.responseId }),
    })
    if (!outcome.ok) return `${outcome.error}`
    if (deps.responseId) deps.state.restore = { responseId: deps.responseId, blockNo: outcome.blockNo }
    const reused = outcome.reused ? " Reused the existing export for this block." : ""
    const missing =
      outcome.missing > 0
        ? ` It is marked INCOMPLETE: read MISSING FRAGMENTS in the file; nothing was silently truncated.`
        : ""
    return (
      `Exported block #${outcome.blockNo} to ${outcome.path} (${outcome.bytes} bytes, ${outcome.blocks} block(s) included, ${outcome.missing} missing fragment(s)).` +
      ` The file contains rendered text snapshots, not guaranteed original bytes, media or untouched tool payloads.${missing}${reused}`
    )
  }
  if (!deps.config) {
    return "In-context restoration is unavailable in this context. Export the block with mode file instead. Nothing was changed."
  }
  const restoreDeps: Parameters<typeof restoreBlockInContext>[1] = {
    state: deps.state,
    config: deps.config,
  }
  if (deps.messages) restoreDeps.messages = deps.messages
  if (deps.childReports) restoreDeps.childReports = deps.childReports
  if (deps.responseId) restoreDeps.responseId = deps.responseId
  if (deps.now !== undefined) restoreDeps.now = deps.now
  return restoreBlockInContext(blockNo, restoreDeps).text
}

function parseBlockNumber(raw: number | string | undefined): number | undefined {
  if (typeof raw === "number") return Number.isSafeInteger(raw) && raw >= 1 ? raw : undefined
  if (typeof raw !== "string") return undefined
  const text = raw.trim()
  const block = decodeBlockRef(text)
  if (block) return block.n
  const plain = /^#?(\d+)$/.exec(text)
  if (!plain) return undefined
  const n = Number.parseInt(plain[1] as string, 10)
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined
}

function fetchOne(state: SessionData, id: string): string {
  const entry = findEntry(state.archive, id)
  if (!entry) {
    return `No archive entry has id "${id}". Run {"list": true} to see the ids.`
  }
  const where = entry.path ?? "the source"
  if (entry.dropped) {
    return `# ${entry.id} was dropped from the local store to stay within the size cap. Open ${where} on disk if you still need it.`
  }
  const content = getArchiveContent(state.sessionId, entry.id)
  if (content === undefined) {
    return `# ${entry.id}: the stored bytes are gone (the store may have been cleaned). Open ${where} on disk if you still need it.`
  }
  const withPath = entry.path ? ` of ${entry.path}` : ""
  return `# ${entry.id} — ${entry.tool}${withPath} (${entry.chars} chars, ${entry.reason})\n\n${content}`
}
