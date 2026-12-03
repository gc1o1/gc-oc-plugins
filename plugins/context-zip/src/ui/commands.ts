// Slash-command dispatch: parses the command text, touches session state where
// needed, and returns one plain-text report per invocation. Pure except for the
// state mutations and the injected fs helpers (gc, allTime).

import type { Config } from "../config.js"
import type { Message } from "../core/messages.js"
import { decodeBlockRef } from "../core/ids.js"
import { formatBlockRef } from "../core/ids.js"
import { manualTriggerPrompt, redistilTriggerPrompt } from "../prompts.js"
import type { SessionData } from "../store/state.js"
import {
  listActiveTargets,
  listReleasableTargets,
  findTarget,
  releaseTarget,
  reapplyTarget,
  reconcileBlocks,
} from "../store/state.js"
import { searchArchive } from "../store/archive.js"
import { describeVerdict } from "../core/economics.js"
import { projectSummaries, projectStubs } from "../view/prune.js"
import { runSweep } from "../tools/sweep.js"
import {
  contextBreakdown,
  contextReport,
  statsReport,
  helpReport,
  sweepReport,
  gcReport,
  targetListReport,
  storeListReport,
  fmtTokens,
  type AllTimeStats,
  type GcOutcome,
  type ContextReportInput,
  type SessionStats,
} from "./format.js"
import type { ToastPayload } from "./notify.js"

export interface CommandDeps {
  state: SessionData
  config: Config
  messages?: readonly Message[]
  systemTexts?: readonly string[]
  liveMessageIds?: ReadonlySet<string>
  gc?: (liveIds?: readonly string[]) => GcOutcome
  allTime?: () => AllTimeStats
  /** Persist a global config value (keyPath like ["enabled"]). */
  writeConfig?: (keyPath: string[], value: unknown) => void
  liveIds?: readonly string[]
  reportedTotal?: number
  now?: number
}

export interface CommandResult {
  report: string
  toast?: ToastPayload
}

const COMMANDS = ["context", "stats", "store", "sweep", "gc", "manual", "notify", "compress", "redistil", "decompress", "recompress", "on", "off", "help"] as const

export function parseCommandText(name: "cz" | "cz-compress", text: string): { sub: string; rest: string } {
  const trimmed = text.trim()
  if (name === "cz-compress") return { sub: "compress", rest: trimmed }
  const match = /^(\S+)\s*([\s\S]*)$/.exec(trimmed)
  if (!match) return { sub: "help", rest: "" }
  return { sub: match[1]!.toLowerCase(), rest: match[2]!.trim() }
}

function blockGuidance(state: SessionData): string {
  const refs = listActiveTargets(state)
    .map((t) => formatBlockRef(t.displayId))
    .slice(0, 12)
  const n = state.liveBlocks.length
  return `Active summary blocks in this session: ${n} (${refs.join(", ") || "none"}).`
}

function snapshotMissing(): string {
  return "No conversation snapshot is available yet. Send a message first."
}

export function handleCommand(
  input: { name: "cz" | "cz-compress"; text: string },
  deps: CommandDeps,
): CommandResult {
  const { state, config } = deps
  const { sub, rest } = parseCommandText(input.name, input.text)
  const canCompress =
    (config.compress.permission === "allow" || config.compress.permission === "ask") && config.compaction.mode !== "only"

  switch (sub) {
    case "help":
      return { report: helpReport(state.manual !== false, canCompress) }
    case "context": {
      // Preferred source: the pipeline-measured stats of the last sent view
      // (persisted — survives plugin reloads). Fallback: measure the live
      // snapshot (summary blocks + archive stubs applied), never the raw
      // transcript — "Total in view" must mean what the provider receives.
      const vs = state.viewStats
      const breakdown = vs
        ? {
            system: vs.system,
            schemas: vs.schemas ?? 0,
            user: vs.user,
            assistant: vs.assistant,
            reasoning: vs.reasoning ?? 0,
            tools: vs.tools,
            total: vs.total,
          }
        : deps.messages
          ? contextBreakdown(
              projectStubs(projectSummaries([...deps.messages], deps.state), deps.state),
              deps.systemTexts ?? [],
            )
          : undefined
      if (!breakdown) return { report: snapshotMissing() }
      const archivedCalls = state.archive.filter((e) => e.kind !== "compressed-source").length
      const archivedTokens = state.archive.reduce((sum, e) => sum + Math.round(e.chars / 4), 0)
      const input2: ContextReportInput = {
        breakdown,
        reportedTotal: deps.reportedTotal ?? vs?.total,
        archivedCalls,
        archivedTokens,
        liveBlocks: state.liveBlocks.length,
        prunedCalls: Object.keys(state.prunedCalls).length,
      }
      if (state.economics) input2.economics = describeVerdict(state.economics)
      return { report: contextReport(input2) }
    }
    case "stats": {
      const blocks = Object.values(state.blocks)
      const sessionStats: SessionStats = {
        blockCount: blocks.length,
        activeBlocks: state.liveBlocks.length,
        sourceTokens: blocks.reduce((sum, b) => sum + b.sourceTokens, 0),
        resultTokens: blocks.reduce((sum, b) => sum + b.resultTokens, 0),
        freedRecent: state.stats.recentFreed,
        freedAll: state.stats.freedTotal,
        archiveEntries: state.archive.length,
        archiveChars: state.archive.reduce((sum, e) => sum + (e.dropped ? 0 : e.chars), 0),
        elapsedMs: blocks.reduce((max, b) => Math.max(max, b.elapsedMs ?? 0), 0),
      }
      return { report: statsReport(sessionStats, deps.allTime?.()) }
    }
    case "store": {
      if (rest.length > 0) {
        const needle = rest.toLowerCase()
        const byMeta = state.archive.filter((e) =>
          [e.id, e.tool, e.path ?? ""].some((value) => value.toLowerCase().includes(needle)),
        )
        const byContent = searchArchive(state.sessionId, state.archive, rest).map((m) => m.entry)
        const seen = new Set<string>()
        const merged = [...byMeta, ...byContent].filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)))
        if (merged.length === 0) return { report: `Nothing in the archive matches ${rest}.` }
        return {
          report: merged
            .map((e) => `${e.id}  ${e.tool}  ${e.path ?? "-"}  ${e.chars} chars`)
            .join("\n"),
        }
      }
      return { report: storeListReport(state.archive) }
    }
    case "sweep": {
      if (!deps.messages) return { report: snapshotMissing() }
      const n = Number.parseInt(rest, 10)
      const outcome = runSweep(
        { count: Number.isFinite(n) && n > 0 ? n : undefined },
        { state, config, messages: deps.messages, now: deps.now },
      )
      return { report: sweepReport(outcome) }
    }
    case "gc": {
      const outcome = deps.gc?.(deps.liveIds) ?? { removedSessions: 0, removedDirs: 0, skipped: true }
      return { report: gcReport(outcome) }
    }
    case "manual": {
      const arg = rest.toLowerCase()
      let next: boolean
      if (arg === "on") next = true
      else if (arg === "off") next = false
      else if (arg === "" || arg === undefined) next = state.manual === false
      else return { report: `Unrecognized manual mode argument "${rest}". Use on or off.` }
      if (next) {
        state.manual = "active"
        state.pendingTrigger = undefined
      } else {
        state.manual = false
        state.pendingTrigger = undefined
      }
      return {
        report: next
          ? "Manual compression is now ON. Use /cz compress [focus] to request one. Only the summarizing fold waits for your trigger: the lossless pruning passes (dedupe, error scrub, age-out) still run with each compression — disable \"Auto strategies in manual\" to make triggers fold only what they were asked to."
          : "Manual compression is now OFF.",
      }
    }
    case "on":
    case "off": {
      const enable = sub === "on"
      if (!deps.writeConfig) return { report: "No config writer available here; nothing was changed." }
      deps.writeConfig(["enabled"], enable)
      config.enabled = enable
      return {
        report: enable
          ? "context-zip is ON again. Request decoration and compression are active."
          : "context-zip is OFF. The request pipeline is inert and compress refuses work. Turn it back on with /cz on.",
      }
    }
    case "compress": {
      if (!config.enabled) return { report: "context-zip is OFF. Turn it on with /cz on before compressing." }
      if (!canCompress) return { report: "Compression is disabled by configuration." }
      state.manual = "compress-pending"
      state.pendingTrigger = manualTriggerPrompt({
        blockGuidance: blockGuidance(state),
        focus: rest || undefined,
      })
      state.pendingTriggerKind = "compress"
      return {
        report: rest
          ? `Compression queued with focus: ${rest}`
          : "Compression queued. The model will compress on its next turn.",
      }
    }
    case "redistil": {
      if (!config.enabled) return { report: "context-zip is OFF. Turn it on with /cz on before re-distilling." }
      if (!canCompress) return { report: "Compression is disabled by configuration." }
      state.manual = "compress-pending"
      state.pendingTrigger = redistilTriggerPrompt({ blockGuidance: blockGuidance(state) })
      state.pendingTriggerKind = "redistil"
      return {
        report: "Re-distillation queued. The model will tighten the accumulated summaries on its next turn.",
      }
    }
    case "notify": {
      const parts = rest.split(/\s+/).filter((part) => part.length > 0)
      const levels = new Set(["off", "minimal", "detailed"])
      const channels = new Set(["chat", "toast"])
      let level = config.notification
      let channel = config.notificationType
      for (const part of parts) {
        const value = part.toLowerCase()
        if (levels.has(value)) level = value as typeof level
        else if (channels.has(value)) channel = value as typeof channel
        else {
          return {
            report:
              'Unknown notification setting "' +
              part +
              '". Use off, minimal or detailed, and chat or toast.',
          }
        }
      }
      if (parts.length === 0) {
        return {
          report:
            "Notifications: " +
            level +
            " (via " +
            channel +
            "). Change with: cz notify <off|minimal|detailed> [chat|toast]",
        }
      }
      if (!deps.writeConfig) return { report: "No config writer available here; nothing was changed." }
      if (level !== config.notification) {
        config.notification = level
        deps.writeConfig(["notification"], level)
      }
      if (channel !== config.notificationType) {
        config.notificationType = channel
        deps.writeConfig(["notificationType"], channel)
      }
      return { report: "Notifications are now " + level + " (via " + channel + ")." }
    }
    case "decompress":
    case "recompress": {
      const releasing = sub === "decompress"
      const live = deps.liveMessageIds ?? new Set<string>()
      if (rest.length === 0) {
        const targets = releasing ? listActiveTargets(state) : listReleasableTargets(state, live)
        return { report: targetListReport(targets, releasing ? "active" : "releasable") }
      }
      const parsed = decodeBlockRef(rest) ?? decodePlainNumber(rest)
      if (!parsed) return { report: `Enter a summary number. Example: ${sub} 2` }
      const target = findTarget(state, parsed.n)
      if (!target) return { report: `Summary #${parsed.n} does not exist.` }
      const anyActive = target.blocks.some((b) => b.active)
      const anyReleased = target.blocks.some((b) => b.userReleased)
      if (releasing) {
        if (!anyActive) return { report: `Summary #${parsed.n} is already released.` }
        releaseTarget(state, target, deps.now)
        reconcileBlocks(state, live)
        const messages = target.blocks.reduce((sum, b) => sum + b.newMessages.length, 0)
        return {
          report: `Summary #${parsed.n} released. ${messages} message(s) restored (~${fmtTokens(target.sourceTokens)}).`,
        }
      }
      if (anyActive) return { report: `Summary #${parsed.n} is already active.` }
      if (!anyReleased) return { report: `Summary #${parsed.n} is not released.` }
      reapplyTarget(state, target, deps.now)
      reconcileBlocks(state, live)
      const messages = target.blocks.reduce((sum, b) => sum + b.newMessages.length, 0)
      return {
        report: `Summary #${parsed.n} re-applied. ${messages} message(s) folded (~${fmtTokens(target.sourceTokens)}).`,
      }
    }
    default:
      return {
        report: `Unknown subcommand "${sub}". Known: ${COMMANDS.join(", ")}.\n\n${helpReport(state.manual !== false, canCompress)}`,
      }
  }
}

function decodePlainNumber(raw: string): { n: number } | null {
  const match = /^#?(\d+)$/.exec(raw.trim())
  if (!match) return null
  const n = Number.parseInt(match[1]!, 10)
  return Number.isFinite(n) && n > 0 ? { n } : null
}
