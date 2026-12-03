// Per-session JSON persistence under the OpenCode plugin storage root.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import type { ArchiveEntry } from "./archive.js"
import { newSessionData, type SummaryBlock, type ManualState, type SessionData } from "./state.js"

export function storageRoot(): string {
  const override = process.env.CONTEXT_ZIP_STORAGE_DIR
  if (override && override.length > 0) return override
  const xdg = process.env.XDG_DATA_HOME
  const base = xdg && xdg.length > 0 ? xdg : path.join(os.homedir(), ".local", "share")
  return path.join(base, "opencode", "storage", "plugin", "context-zip")
}

export function stateFile(sessionId: string): string {
  return path.join(storageRoot(), `${sessionId}.json`)
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

function validEntry(v: unknown): v is ArchiveEntry {
  return (
    isRecord(v) &&
    typeof v.id === "string" &&
    typeof v.kind === "string" &&
    typeof v.tool === "string" &&
    typeof v.reason === "string" &&
    typeof v.chars === "number" &&
    typeof v.placeholder === "string" &&
    typeof v.madeAt === "number"
  )
}

function validBlock(v: unknown): v is SummaryBlock {
  return (
    isRecord(v) &&
    typeof v.blockNo === "number" &&
    typeof v.batchNo === "number" &&
    typeof v.active === "boolean" &&
    typeof v.summary === "string" &&
    typeof v.anchorId === "string" &&
    Array.isArray(v.absorbedBlocks) &&
    Array.isArray(v.allMessages) &&
    Array.isArray(v.allCalls)
  )
}

function stringArray(v: unknown): string[] {
  return Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string"))] : []
}

/** Strict shape check; a malformed file is ignored wholesale. */
export function parseState(sessionId: string, text: string): SessionData | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(raw)) return undefined
  const prune = raw.prune
  if (!isRecord(prune)) return undefined
  const archive = raw.archive
  const blocksRaw = prune.blocks
  if (archive !== undefined && !Array.isArray(archive)) return undefined
  if (blocksRaw !== undefined && !isRecord(blocksRaw)) return undefined
  const stats = raw.stats
  if (!isRecord(stats) || typeof stats.totalPruneTokens !== "number") return undefined
  const nudges = raw.nudges
  if (!isRecord(nudges)) return undefined

  const state = newSessionData(sessionId)
  state.manual = (raw.manual === "active" || raw.manual === "compress-pending"
    ? raw.manual
    : raw.manual === true
      ? "active"
      : false) as ManualState
  if (typeof raw.supersessionHints === "boolean") state.supersessionOverride = raw.supersessionHints
  if (typeof raw.archiveSupersededReads === "boolean") state.archiveOverride = raw.archiveSupersededReads
  if (
    isRecord(raw.lastHousekeeping) &&
    typeof raw.lastHousekeeping.messageID === "string" &&
    typeof raw.lastHousekeeping.at === "number"
  ) {
    state.lastHousekeeping = { messageID: raw.lastHousekeeping.messageID, at: raw.lastHousekeeping.at }
  }
  if (
    isRecord(raw.restore) &&
    typeof raw.restore.responseId === "string" &&
    raw.restore.responseId.length > 0 &&
    typeof raw.restore.blockNo === "number" &&
    Number.isSafeInteger(raw.restore.blockNo) &&
    raw.restore.blockNo >= 1
  ) {
    state.restore = { responseId: raw.restore.responseId, blockNo: raw.restore.blockNo }
  }
  if (
    isRecord(raw.lastExport) &&
    typeof raw.lastExport.blockNo === "number" &&
    Number.isSafeInteger(raw.lastExport.blockNo) &&
    raw.lastExport.blockNo >= 1 &&
    typeof raw.lastExport.path === "string" &&
    raw.lastExport.path.length > 0 &&
    typeof raw.lastExport.bytes === "number" &&
    Number.isSafeInteger(raw.lastExport.bytes) &&
    raw.lastExport.bytes >= 0
  ) {
    state.lastExport = {
      blockNo: raw.lastExport.blockNo,
      path: raw.lastExport.path,
      bytes: raw.lastExport.bytes,
      blocks: typeof raw.lastExport.blocks === "number" && Number.isSafeInteger(raw.lastExport.blocks) && raw.lastExport.blocks >= 0
        ? raw.lastExport.blocks
        : 0,
      missing: typeof raw.lastExport.missing === "number" && Number.isSafeInteger(raw.lastExport.missing) && raw.lastExport.missing >= 0
        ? raw.lastExport.missing
        : 0,
      ...(typeof raw.lastExport.responseId === "string" && raw.lastExport.responseId.length > 0
        ? { responseId: raw.lastExport.responseId }
        : {}),
    }
  }
  state.archive = Array.isArray(archive) ? (archive.filter(validEntry) as ArchiveEntry[]) : []
  if (isRecord(raw.callArchive)) {
    for (const [k, v] of Object.entries(raw.callArchive)) if (typeof v === "string") state.callArchive[k] = v
  }
  if (isRecord(prune.tools)) {
    for (const [k, v] of Object.entries(prune.tools)) {
      if (isRecord(v) && typeof v.tokens === "number") {
        state.prunedCalls[k] = {
          tokens: v.tokens,
          kind: v.kind === "sweep" ? "sweep" : "dedup",
        }
      }
    }
  }
  state.purgedInputs = stringArray(raw.purgedInputs)
  if (isRecord(blocksRaw)) {
    for (const [key, v] of Object.entries(blocksRaw)) {
      if (validBlock(v)) state.blocks[key] = v
    }
  }
  state.liveBlocks = Array.isArray(prune.liveBlocks)
    ? (prune.liveBlocks.filter((x): x is number => typeof x === "number"))
    : []
  if (isRecord(prune.anchorToBlock)) {
    for (const [k, v] of Object.entries(prune.anchorToBlock)) if (typeof v === "number") state.anchorToBlock[k] = v
  }
  if (isRecord(prune.membership)) {
    for (const [k, v] of Object.entries(prune.membership)) {
      if (isRecord(v)) {
        state.membership[k] = {
          all: Array.isArray(v.all) ? v.all.filter((x): x is number => typeof x === "number") : [],
          active: Array.isArray(v.active) ? v.active.filter((x): x is number => typeof x === "number") : [],
        }
      }
    }
  }
  if (isRecord(prune.memberTokens)) {
    for (const [k, v] of Object.entries(prune.memberTokens)) if (typeof v === "number") state.memberTokens[k] = v
  }
  if (typeof prune.nextBlockNo === "number") state.nextBlockNo = prune.nextBlockNo
  if (typeof prune.nextBatchNo === "number") state.nextBatchNo = prune.nextBatchNo
  if (typeof raw.nextArchiveId === "number") state.nextArchiveId = raw.nextArchiveId
  // Old anchor/quiet/overflow state is intentionally discarded. Archives and
  // blocks need no migration; only the small request controller starts fresh.
  for (const key of ["lastResponseId", "compressionResponseId"] as const) {
    if (typeof nudges[key] === "string" && nudges[key].length > 0) state.nudges[key] = nudges[key]
  }
  for (const key of ["lastCompletedAt", "since", "ceilingNudges"] as const) {
    const value = nudges[key]
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
      state.nudges[key] = key === "ceilingNudges" ? Math.min(2, value) : value
    }
  }
  if (nudges.reminder === "advisory" || nudges.reminder === "context-limit" || nudges.reminder === "emergency") {
    state.nudges.reminder = nudges.reminder
  }
  const compaction = raw.compaction
  if (isRecord(compaction)) {
    if (typeof compaction.lastResponseId === "string" && compaction.lastResponseId.length > 0) {
      state.compaction.lastResponseId = compaction.lastResponseId
    }
    if (compaction.armed === true || compaction.armed === false) state.compaction.armed = compaction.armed
    if (typeof compaction.sinceFired === "number" && Number.isSafeInteger(compaction.sinceFired) && compaction.sinceFired >= 0) {
      state.compaction.sinceFired = compaction.sinceFired
    }
    if (typeof compaction.streak === "number" && Number.isSafeInteger(compaction.streak) && compaction.streak >= 0) {
      state.compaction.streak = compaction.streak
    }
  }
  state.stats = { recentFreed: 0, freedTotal: stats.totalPruneTokens }
  if (typeof raw.compactionsSeen === "number") state.compactionsSeen = raw.compactionsSeen
  if (isRecord(raw.viewStats)) {
    const v = raw.viewStats
    const num = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) ? x : 0)
    state.viewStats = {
      system: num(v.system),
      schemas: num(v.schemas),
      user: num(v.user),
      assistant: num(v.assistant),
      reasoning: num(v.reasoning),
      tools: num(v.tools),
      total: num(v.total),
      at: num(v.at),
    }
  }
  return state
}

export function loadState(sessionId: string): SessionData | undefined {
  try {
    return parseState(sessionId, fs.readFileSync(stateFile(sessionId), "utf8"))
  } catch {
    return undefined
  }
}

export function serializeState(state: SessionData): string {
  return JSON.stringify(
    {
      version: 1,
      sessionId: state.sessionId,
      manual: state.manual,
      supersessionHints: state.supersessionOverride,
      archiveSupersededReads: state.archiveOverride,
      archive: state.archive,
      callArchive: state.callArchive,
      purgedInputs: state.purgedInputs,
      nextArchiveId: state.nextArchiveId,
      prune: {
        tools: state.prunedCalls,
        blocks: state.blocks,
        liveBlocks: state.liveBlocks,
        anchorToBlock: state.anchorToBlock,
        membership: state.membership,
        memberTokens: state.memberTokens,
        nextBlockNo: state.nextBlockNo,
        nextBatchNo: state.nextBatchNo,
      },
      nudges: state.nudges,
      compaction: state.compaction,
      stats: { totalPruneTokens: state.stats.freedTotal },
      compactionsSeen: state.compactionsSeen,
      lastHousekeeping: state.lastHousekeeping,
      restore: state.restore,
      lastExport: state.lastExport,
      viewStats: state.viewStats,
      lastUpdated: new Date().toISOString(),
    },
    null,
    2,
  )
}

export function saveState(state: SessionData): void {
  try {
    const file = stateFile(state.sessionId)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, serializeState(state), "utf8")
    fs.renameSync(tmp, file)
  } catch {
    // persistence is best-effort
  }
}

export function listStateSessionIds(): string[] {
  try {
    return fs
      .readdirSync(storageRoot())
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.slice(0, -".json".length))
  } catch {
    return []
  }
}

export function listArchiveSessionIds(): string[] {
  try {
    return fs
      .readdirSync(path.join(storageRoot(), "archive"), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
  } catch {
    return []
  }
}
