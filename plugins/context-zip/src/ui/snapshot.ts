// Snapshot assembly for the TUI panel RPC. Pure. CRITICAL CONTRACT: the host
// validates RPC outputs against the declared schema, so this object must never
// carry an undefined-valued key — optional fields are omitted entirely.

import type { Config } from "../config.js"
import type { RpcSnapshot } from "../rpc.js"
import type { SessionData } from "../store/state.js"
import { absorbedIds, listActiveTargets } from "../store/state.js"
import { collectCalls } from "../core/toolmeta.js"
import { findSupersessions, liveSupersessions } from "../core/staleness.js"
import { contextBreakdown } from "./format.js"
import { summarizeThresholds } from "./thresholds.js"
import { settingsCatalog } from "./settingsmap.js"
import { projectSummaries, projectStubs } from "../view/prune.js"
import { reasonText, type ArchiveEntry } from "../store/archive.js"

function finite(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

/** Wire shape for one archive item (rpc.storeGet): metadata, the stored
 *  original and — for fold sources — the block's summary and token sizes.
 *  Same strict-output contract as buildRpcSnapshot: optional keys are
 *  omitted entirely, never undefined. */
export function buildItemDetail(
  state: SessionData,
  entry: ArchiveEntry,
  text: string,
): Record<string, unknown> {
  const block = entry.blockNo === undefined ? undefined : state.blocks[String(entry.blockNo)]
  const out: Record<string, unknown> = {
    found: true,
    id: entry.id,
    kind: entry.kind,
    reason: reasonText(entry.reason),
    tool: entry.tool,
    chars: entry.chars,
    madeAt: entry.madeAt,
    text,
  }
  if (entry.path !== undefined) out.path = entry.path
  if (entry.callID !== undefined) out.callID = entry.callID
  if (entry.dropped === true) out.dropped = true
  if (block) {
    out.blockNo = block.blockNo
    out.mode = block.mode
    out.topic = block.topic
    out.sourceTokens = block.sourceTokens
    out.resultTokens = block.resultTokens
    out.summary = block.summary
  }
  return out
}

export function buildRpcSnapshot(state: SessionData, config: Config): RpcSnapshot {
  const raw = state.lastRaw
  // Pipeline-measured stats of the last sent view (persisted — survives
  // reloads); else measure the projected snapshot. Never the raw transcript:
  // the report must show what the provider receives.
  const vs = state.viewStats
  const breakdown = vs
    ? {
        system: finite(vs.system),
        schemas: finite(vs.schemas ?? 0),
        user: finite(vs.user),
        assistant: finite(vs.assistant),
        reasoning: finite(vs.reasoning ?? 0),
        tools: finite(vs.tools),
        total: finite(vs.total),
      }
    : contextBreakdown(projectStubs(projectSummaries([...(raw?.messages ?? [])], state), state), [])
  const staleReadCount = raw
    ? liveSupersessions(findSupersessions(collectCalls(raw.messages)), {
        absorbedCallIds: absorbedIds(state).tools,
        archivedCallIds: new Set(Object.keys(state.callArchive)),
      }).length
    : 0
  const canCompress = config.compress.permission !== "deny"
  const thresholds = summarizeThresholds(config)
  const targets = listActiveTargets(state).map((target) => {
    const item: RpcSnapshot["targets"][number] = {
      displayId: target.displayId,
      batchNo: target.batchNo,
      topic: target.topic,
      sourceTokens: target.sourceTokens,
      resultTokens: target.blocks.reduce((sum, block) => sum + block.resultTokens, 0),
      grouped: target.grouped,
    }
    if (typeof target.elapsedMs === "number") item.elapsedMs = target.elapsedMs
    return item
  })
  const snapshot: RpcSnapshot = {
    manual: state.manual !== false,
    supersessionHints: state.supersessionOverride ?? config.compress.supersessionHints,
    archiveSupersededReads: state.archiveOverride ?? config.compress.archiveSupersededReads,
    staleReadCount,
    archiveCount: state.archive.length,
    activeBlocks: state.liveBlocks.length,
    blockCount: Object.keys(state.blocks).length,
    freedRecent: finite(state.stats.recentFreed),
    freedAll: finite(state.stats.freedTotal),
    context: breakdown,
    targets,
    canCompress,
    nudgeFloor: thresholds.nudgeFloor,
    nudgeCeiling: thresholds.nudgeCeiling,
    shrinkFloor: thresholds.shrinkFloor,
    models: thresholds.models,
    notification: config.notification,
    notificationType: config.notificationType,
    pluginEnabled: config.enabled,
    settings: settingsCatalog(config),
  }
  if (!canCompress) {
    ;(snapshot as { blockedReason?: string }).blockedReason =
      "Compression is disabled by configuration."
  }
  return snapshot
}
