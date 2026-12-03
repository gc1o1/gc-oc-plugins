// File export of one restored block. The export is assembled from what the
// session actually still holds: the stored rendered summaries plus the archive
// snapshots captured when each fold ran. Archive snapshots are rendered text,
// not guaranteed original provider bytes or media, and an evicted archive is
// reported as missing instead of being papered over.

import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { formatBlockRef, unwrapSummary } from "../core/ids.js"
import {
  isToolCallPart,
  isToolResultPart,
  resultDisplay,
  type Message,
} from "../core/messages.js"
import { findEntry, getArchiveContent, reasonText, type ArchiveEntry } from "../store/archive.js"
import { findTarget, getBlock, type SessionData, type SummaryBlock } from "../store/state.js"
import { collectCalls } from "../core/toolmeta.js"

/** Most material one export may contain. Over the limit the export fails; it is
 *  never silently truncated. */
export const EXPORT_MAX_BYTES = 10 * 1024 * 1024

/** Deepest nested archive-stub expansion. */
export const EXPORT_MAX_DEPTH = 6

export type ExportResult =
  | { ok: true; blockNo: number; path: string; bytes: number; blocks: number; missing: number; reused: boolean }
  | { ok: false; error: string }

export interface ExportOptions {
  /** Test hook: lower the byte ceiling without allocating 10 MiB fixtures. */
  maxBytes?: number
  now?: number
  /** Raw conversation snapshot, used to verify/include paired call/result data
   *  that fell outside the archived fold snapshots. */
  messages?: readonly Message[]
  /** Assistant response that requested the export. Reuse is limited to retries
   *  of the same response; a later response gets a fresh file. */
  responseId?: string
}

/** Managed export directory: `$XDG_STATE_HOME/opencode/context-zip/exports`
 *  (default `~/.local/state/opencode/context-zip/exports`). */
export function exportRoot(): string {
  const xdg = process.env.XDG_STATE_HOME
  const base = xdg && xdg.length > 0 ? xdg : path.join(os.homedir(), ".local", "state")
  return path.join(base, "opencode", "context-zip", "exports")
}

class ExportLimitError extends Error {}

class Assembler {
  private readonly parts: string[] = []
  private readonly max: number
  private total = 0

  constructor(max: number) {
    this.max = max
  }

  push(text: string): void {
    const bytes = Buffer.byteLength(text, "utf8")
    if (this.total + bytes > this.max) {
      throw new ExportLimitError(`the export would exceed the ${this.max}-byte limit`)
    }
    this.parts.push(text)
    this.total += bytes
  }

  get bytes(): number {
    return this.total
  }

  text(): string {
    return this.parts.join("")
  }
}

interface PairedCall {
  callMessage?: string
  tool?: string
  input?: unknown
  resultMessage?: string
  result?: unknown
  /** The call had no result part anywhere in the supplied snapshot. */
  pending?: boolean
}

interface ExportContext {
  state: SessionData
  assembler: Assembler
  missing: string[]
  missingKeys: Set<string>
  /** callID → its call/result parts in the available snapshot. */
  calls: Map<string, PairedCall>
  /** True when no raw snapshot was available to verify pairing. */
  noSnapshot: boolean
}

/** Export one block (a message-mode run is exported as its whole group) to a
 *  private, uniquely named file under managed state storage. */
export function exportBlock(state: SessionData, blockNo: number, options: ExportOptions = {}): ExportResult {
  const target = findTarget(state, blockNo)
  if (!target) return { ok: false, error: `Summary #${blockNo} does not exist in this session.` }
  const displayId = target.displayId
  const responseKey = options.responseId !== undefined && options.responseId.length > 0 ? options.responseId : undefined

  // Reuse only a retry of the same assistant response: a later response must
  // see a fresh file so newly available snapshot/archive material is included.
  if (
    responseKey !== undefined &&
    state.lastExport?.responseId === responseKey &&
    state.lastExport?.blockNo === displayId &&
    path.dirname(path.resolve(state.lastExport.path)) === path.resolve(exportRoot()) &&
    fs.existsSync(state.lastExport.path) &&
    fileSize(state.lastExport.path) === state.lastExport.bytes
  ) {
    return {
      ok: true,
      blockNo: state.lastExport.blockNo,
      path: state.lastExport.path,
      bytes: state.lastExport.bytes,
      blocks: state.lastExport.blocks ?? 0,
      missing: state.lastExport.missing ?? 0,
      reused: true,
    }
  }

  const maxBytes = options.maxBytes ?? EXPORT_MAX_BYTES
  const assembler = new Assembler(maxBytes)
  const missing: string[] = []
  const missingKeys = new Set<string>()
  const ctx: ExportContext = {
    state,
    assembler,
    missing,
    missingKeys,
    calls: collectCallParts(options.messages),
    noSnapshot: options.messages === undefined,
  }

  const included: SummaryBlock[] = []
  const seen = new Set<number>()
  const visit = (id: number): void => {
    if (seen.has(id)) return
    seen.add(id)
    const block = getBlock(state, id)
    if (!block) {
      noteMissing(
        ctx,
        `Block ${formatBlockRef(id)} is referenced as nested content but is no longer in this session's state (a compaction may have reset block bookkeeping).`,
        `block:${id}`,
      )
      return
    }
    included.push(block)
    for (const child of block.absorbedBlocks ?? []) visit(child)
  }
  for (const block of target.blocks) visit(block.blockNo)
  included.sort((a, b) => a.blockNo - b.blockNo)

  try {
    writeHeader(ctx, displayId, target.blocks, included, options.now ?? Date.now())
    for (const block of included) writeBlock(ctx, block)
    writePairedMaterial(ctx, included)
    writeMissing(ctx)
  } catch (error) {
    if (error instanceof ExportLimitError) {
      return {
        ok: false,
        error: `Export refused: the assembled block would exceed the ${maxBytes}-byte export limit. Nothing was written and nothing was truncated. Export a narrower block or use context_retrieve by archive id for individual snapshots.`,
      }
    }
    return { ok: false, error: `Export failed while assembling the block: ${errorText(error)}. Nothing was written.` }
  }

  const text = assembler.text()
  const bytes = assembler.bytes
  const dir = exportRoot()
  const safeSession = state.sessionId.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64)
  const name = `context-zip-${safeSession}-b${displayId}-${randomBytes(16).toString("hex")}.md`
  const finalPath = path.resolve(dir, name)
  if (path.dirname(finalPath) !== path.resolve(dir)) {
    return { ok: false, error: "Export refused: the generated path escaped the managed export directory." }
  }
  const tmpPath = path.resolve(dir, `.${name}.${process.pid}.tmp`)
  let fd: number | undefined
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fd = fs.openSync(tmpPath, "wx", 0o600)
    fs.writeFileSync(fd, text, "utf8")
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    fs.chmodSync(tmpPath, 0o600)
    fs.renameSync(tmpPath, finalPath)
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // best effort
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true })
    } catch {
      // best effort
    }
    return { ok: false, error: `Export failed while writing the private file: ${errorText(error)}. Nothing else changed.` }
  }

  state.lastExport = {
    blockNo: displayId,
    path: finalPath,
    bytes,
    blocks: included.length,
    missing: missing.length,
    ...(responseKey === undefined ? {} : { responseId: responseKey }),
  }
  return { ok: true, blockNo: displayId, path: finalPath, bytes, blocks: included.length, missing: missing.length, reused: false }
}

function writeHeader(
  ctx: ExportContext,
  displayId: number,
  targetBlocks: readonly SummaryBlock[],
  included: readonly SummaryBlock[],
  now: number,
): void {
  const root = targetBlocks[0]
  const mode = root ? root.mode : "unknown"
  const topic = root?.groupTopic || root?.topic || ""
  const refs = included.map((block) => formatBlockRef(block.blockNo)).join(", ")
  const grouped = targetBlocks.length > 1 ? ` (message-mode group of ${targetBlocks.length} blocks)` : ""
  ctx.assembler.push(
    [
      "# context-zip block export",
      "",
      `Block: ${formatBlockRef(displayId)} — ${mode}${grouped}${topic ? `, "${topic}"` : ""}`,
      `Session: ${ctx.state.sessionId}`,
      `Exported: ${new Date(now).toISOString()}`,
      `Blocks included, oldest first: ${refs}`,
      "",
      "## Provenance",
      "- Rendered summary text: read from this session's stored block records.",
      "- Archived source snapshots: the rendered text captured when each fold ran. They are NOT guaranteed to be the original provider bytes, binary/media content, or untouched tool payloads; reasoning parts and media attachments are not represented in a rendered snapshot and are not claimed to be present.",
      "- Archived stubs inside a snapshot are expanded in place from the local archive when still available. An unexpanded stub stays visible and is listed under MISSING FRAGMENTS.",
      "- Paired tool calls/results covered by a block but outside its archived text snapshot are included separately from the session snapshot or archive; unverifiable or missing pairs are listed under MISSING FRAGMENTS.",
      "",
    ].join("\n"),
  )
}

function writeBlock(ctx: ExportContext, block: SummaryBlock): void {
  const ref = formatBlockRef(block.blockNo)
  ctx.assembler.push(
    [
      `## Block ${ref} — ${block.mode}${block.topic ? `, "${block.topic}"` : ""}`,
      `Coverage: ${block.startRef}..${block.endRef}; ${(block.newMessages ?? []).length} new message(s), ${block.resultTokens ?? 0} stored summary tokens`,
      "### Rendered summary",
      "",
      unwrapSummary(block.summary),
      "",
    ].join("\n"),
  )

  const entries = ctx.state.archive.filter((entry) => entry.blockNo === block.blockNo)
  if (entries.length === 0) {
    noteMissing(
      ctx,
      `Block ${ref} has no archived source snapshot in this session; only its rendered summary above is available. The summary is a distillation, not the original exchange.`,
      `no-archive:${block.blockNo}`,
    )
    return
  }
  for (const entry of entries) writeSnapshot(ctx, entry)
}

function writeSnapshot(ctx: ExportContext, entry: ArchiveEntry): void {
  const ref = entry.blockNo === undefined ? "an unknown block" : formatBlockRef(entry.blockNo)
  if (entry.dropped) {
    noteMissing(
      ctx,
      `Archive #${entry.id} for ${ref} was evicted from the local store (${reasonText(entry.reason)}); its text is not included and cannot be retrieved again.`,
      `dropped:${entry.id}`,
    )
    return
  }
  const content = getArchiveContent(ctx.state.sessionId, entry.id)
  if (content === undefined) {
    noteMissing(
      ctx,
      `Archive #${entry.id} for ${ref} is recorded but its stored bytes are gone; its text is not included.`,
      `gone:${entry.id}`,
    )
    return
  }
  const where = entry.path ? `, ${entry.path}` : ""
  ctx.assembler.push(
    [
      `### Archived source snapshot #${entry.id} (${entry.kind}${where})`,
      `Captured at fold time as rendered text; ${entry.chars} recorded characters.`,
      "",
    ].join("\n"),
  )
  expandStubs(ctx, content, 0, new Set([entry.id]))
  ctx.assembler.push(`\n[context-zip: end of snapshot #${entry.id}]\n\n`)
}

const STUB_RE = /\[context-zip: (tool output|tool input|raw content) #(zip-\d{4,}) archived[^\]]*\]/g

function collectCallParts(messages: readonly Message[] | undefined): Map<string, PairedCall> {
  const map = new Map<string, PairedCall>()
  if (!messages) return map
  const status = new Map(collectCalls(messages).map((record) => [record.callID, record.status]))
  for (const message of messages) {
    const mid = typeof message.id === "string" ? message.id : undefined
    for (const part of message.content) {
      if (isToolCallPart(part)) {
        const row = map.get(part.id) ?? {}
        row.callMessage = mid
        row.tool = part.name
        row.input = part.input
        map.set(part.id, row)
      } else if (isToolResultPart(part)) {
        const row = map.get(part.id) ?? {}
        row.resultMessage = mid
        row.result = part.result
        map.set(part.id, row)
      }
    }
  }
  for (const [id, row] of map) {
    row.pending = row.result === undefined && status.get(id) === "running"
  }
  return map
}

/** A paired part outside the archived snapshot is included explicitly so
 *  covered call/result data cannot go missing silently. */
function writePairedMaterial(ctx: ExportContext, included: readonly SummaryBlock[]): void {
  const callIds = new Set<string>()
  for (const block of included) for (const id of block.allCalls ?? []) callIds.add(id)
  const covered = new Set<string>()
  for (const block of included) for (const id of block.allMessages ?? []) covered.add(id)
  // Blocks written before message entries recorded their call ids can have an
  // empty allCalls even though their covered messages carry tool parts. Derive
  // those ids from the covered messages too, so paired data is never omitted.
  for (const [id, info] of ctx.calls) {
    const callCovered = info.callMessage !== undefined && covered.has(info.callMessage)
    const resultCovered = info.resultMessage !== undefined && covered.has(info.resultMessage)
    if (callCovered || resultCovered) callIds.add(id)
  }
  if (callIds.size === 0) return
  if (ctx.noSnapshot) {
    noteMissing(
      ctx,
      `Paired tool call/result coverage for ${callIds.size} covered call id(s) could not be verified: no conversation snapshot was available to the export, so the archived fold snapshots are not claimed to contain those parts.`,
      "pairing:no-snapshot",
    )
    return
  }

  let header = false
  const ensureHeader = (): void => {
    if (header) return
    ctx.assembler.push(
      "\n## Paired tool material outside the archived fold snapshots\nThese parts are covered by the block's call ids but were not inside the archived text of any included fold. They are included here so the export does not silently omit covered output.\n",
    )
    header = true
  }

  for (const id of [...callIds].sort()) {
    const info = ctx.calls.get(id)
    const callInside = info?.callMessage !== undefined && covered.has(info.callMessage)
    const resultInside = info?.resultMessage !== undefined && covered.has(info.resultMessage)
    if (callInside && resultInside) continue

    if (!callInside) {
      if (info !== undefined && (info.tool !== undefined || info.input !== undefined)) {
        ensureHeader()
        ctx.assembler.push(
          `\n### Tool call ${id} (outside the archived snapshots; message ${info.callMessage ?? "id unavailable"})\nTool: ${info.tool ?? "unknown"}\nInput: ${safeStringify(info.input)}\n`,
        )
      } else {
        const archived = archivedInput(ctx, id)
        if (archived) {
          ensureHeader()
          ctx.assembler.push(`\n### Tool call ${id} (outside the archived snapshots; archived failed-call input #${archived.entry.id})\n`)
          ctx.assembler.push(archived.content)
          ctx.assembler.push("\n")
        } else {
          noteMissing(
            ctx,
            `Tool call ${id} is covered by a block but its call input is neither in the available snapshot nor in the archive; that input cannot be included.`,
            `call:${id}`,
          )
        }
      }
    }

    if (!resultInside) {
      if (info?.result !== undefined) {
        ensureHeader()
        ctx.assembler.push(
          `\n### Tool result ${id} (outside the archived snapshots; message ${info.resultMessage ?? "id unavailable"})\n`,
        )
        expandStubs(ctx, resultDisplay(info.result), 0, new Set())
        ctx.assembler.push("\n")
      } else {
        const archived = archivedOutput(ctx, id)
        if (archived) {
          ensureHeader()
          ctx.assembler.push(`\n### Tool result ${id} (outside the archived snapshots; archived output #${archived.entry.id})\n`)
          expandStubs(ctx, archived.content, 0, new Set())
          ctx.assembler.push("\n")
        } else if (info !== undefined) {
          // A covered call with no result counterpart is never declared
          // complete: the result may be hidden outside the available snapshot,
          // or the call may genuinely have been pending there. Say which, and
          // mark the export incomplete either way.
          ensureHeader()
          noteMissing(
            ctx,
            info.pending
              ? `Tool result ${id} could not be verified: the call was still pending in the available snapshot, so no covered result was present there and a later/hidden result is not claimed.`
              : `Tool result ${id} is covered by a block but its counterpart is absent from the available snapshot and archive; a hidden or unavailable result cannot be verified.`,
            `result:${id}`,
          )
          ctx.assembler.push(
            `\n### Tool result ${id}\n${info.pending ? "The call was pending in the available snapshot; no result existed there at export time." : "No result counterpart was available for this covered call."}\n`,
          )
        } else {
          noteMissing(
            ctx,
            `Tool result ${id} is covered by a block but is neither in the available snapshot nor in the archive; that output cannot be included.`,
            `result:${id}`,
          )
        }
      }
    }
  }
}

function archivedInput(ctx: ExportContext, callID: string): { entry: ArchiveEntry; content: string } | undefined {
  const entry = ctx.state.archive.find((item) => item.callID === callID && item.kind === "purged-input")
  return usableEntry(ctx, entry)
}

function archivedOutput(ctx: ExportContext, callID: string): { entry: ArchiveEntry; content: string } | undefined {
  const direct = ctx.state.callArchive[callID]
  const entry =
    (direct ? findEntry(ctx.state.archive, direct) : undefined) ??
    ctx.state.archive.find(
      (item) =>
        item.callID === callID &&
        (item.kind === "omitted-read" || item.kind === "dedup-output" || item.kind === "swept-output"),
    )
  return usableEntry(ctx, entry)
}

function usableEntry(
  ctx: ExportContext,
  entry: ArchiveEntry | undefined,
): { entry: ArchiveEntry; content: string } | undefined {
  if (!entry || entry.dropped) return undefined
  const content = getArchiveContent(ctx.state.sessionId, entry.id)
  return content === undefined ? undefined : { entry, content }
}

function safeStringify(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

function expandStubs(ctx: ExportContext, content: string, depth: number, pathIds: Set<string>): void {
  let cursor = 0
  for (const match of content.matchAll(STUB_RE)) {
    const at = match.index ?? 0
    ctx.assembler.push(content.slice(cursor, at))
    cursor = at + match[0].length
    const id = match[2] as string
    if (depth >= EXPORT_MAX_DEPTH) {
      ctx.assembler.push(match[0])
      noteMissing(ctx, `Stub #${id} was not expanded: nested archive expansion stopped at depth ${EXPORT_MAX_DEPTH}.`, `depth:${id}`)
      continue
    }
    if (pathIds.has(id)) {
      ctx.assembler.push(match[0])
      noteMissing(ctx, `Stub #${id} was not expanded: the archive reference is cyclic.`, `cycle:${id}`)
      continue
    }
    const entry = findEntry(ctx.state.archive, id)
    if (!entry || entry.dropped) {
      ctx.assembler.push(match[0])
      noteMissing(
        ctx,
        entry?.dropped
          ? `Stub #${id} could not be expanded: the archived entry was evicted from the local store.`
          : `Stub #${id} could not be expanded: no matching archive entry is present in this session.`,
        `stub:${id}`,
      )
      continue
    }
    const inner = getArchiveContent(ctx.state.sessionId, id)
    if (inner === undefined) {
      ctx.assembler.push(match[0])
      noteMissing(ctx, `Stub #${id} could not be expanded: its stored bytes are gone.`, `stub-gone:${id}`)
      continue
    }
    const where = entry.path ? `, ${entry.path}` : ""
    ctx.assembler.push(
      `\n[context-zip: expanded archived snapshot #${id} (${entry.kind}${where}) — rendered text, not guaranteed original bytes]\n`,
    )
    pathIds.add(id)
    expandStubs(ctx, inner, depth + 1, pathIds)
    pathIds.delete(id)
    ctx.assembler.push(`\n[context-zip: end of expanded snapshot #${id}]\n`)
  }
  ctx.assembler.push(content.slice(cursor))
}

function writeMissing(ctx: ExportContext): void {
  if (ctx.missing.length === 0) {
    ctx.assembler.push(
      "\n## Completeness\nCOMPLETE for this session's local store: every rendered summary, archived source snapshot, and paired tool call/result part covered by the block was included or verified in place. The snapshots are still rendered text, not guaranteed original bytes or media, and do not represent reasoning parts or media attachments; those are not claimed.\n",
    )
    return
  }
  ctx.assembler.push(
    [
      "",
      "## MISSING FRAGMENTS (not included)",
      `Completeness: INCOMPLETE — ${ctx.missing.length} covered fragment(s) could not be included.`,
      "This file does not pretend those fragments are present; nothing was silently truncated.",
      ...ctx.missing.map((line) => `- ${line}`),
      "- Use context_retrieve ({\"list\": true} or {\"id\": \"zip-NNNN\"}) for any individual snapshot still present in the archive.",
      "",
    ].join("\n"),
  )
}

function noteMissing(ctx: ExportContext, line: string, key: string): void {
  if (ctx.missingKeys.has(key)) return
  ctx.missingKeys.add(key)
  ctx.missing.push(line)
}

function fileSize(file: string): number | undefined {
  try {
    return fs.statSync(file).size
  } catch {
    return undefined
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
