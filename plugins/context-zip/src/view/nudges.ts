// One provider-response clock, one periodic cadence, one reminder per request.

import { thresholdsFor, type Config } from "../config.js"
import { formatBlockRef, type Priority } from "../core/ids.js"
import { heavyIndexesBefore } from "../core/priority.js"
import type { Message } from "../core/messages.js"
import type { Supersession } from "../core/staleness.js"
import type { UsageMeasurement } from "../core/tokens.js"
import { activeBlocks, type SessionData } from "../store/state.js"
import { REMINDER_TEXTS, type NudgeKind } from "../prompts.js"
import { estimateVerdict, type EconomicContext, type EconomicVerdict } from "../core/economics.js"
import { candidateSpans, type CandidateSpan } from "./candidates.js"

/** Two urgent opportunities per above-ceiling episode, then periodic pressure.
 *  These are reminders delivered, not a guess about whether folding can work. */
const CEILING_BURST = 2

/** Only the successful tool executor calls this, including through Code Mode.
 *  Its producing response still meters the pre-fold request. Do not treat it
 *  as post-fold evidence or replenish an above-ceiling burst. */
export function noteCompression(state: SessionData, responseId: string): void {
  state.nudges.compressionResponseId = responseId
  state.nudges.reminder = undefined
  if (!state.nudges.ceilingNudges) state.nudges.since = 0
}

export interface NudgeDraft {
  kind: NudgeKind
  anchorId: string
  /** Hidden-block body (without wrapper). */
  text: string
}

export interface NudgeInput {
  /** Newest complete call/result group in the outgoing view (rendering only). */
  anchorId?: string
  anchorIndex: number
  priorities: ReadonlyMap<number, Priority>
  staleReads: readonly Supersession[]
  refOfIndex: (rawIndex: number) => string | undefined
  modelKey: string
  modelContextLimit?: number
  modelInputLimit?: number
  modelOutputLimit?: number
  /** False for auxiliary requests: no reminders and no controller mutation. */
  createAnchors: boolean
  /** Raw conversation snapshot used to list concrete candidate spans. */
  messages?: readonly Message[]
  /** Actual projected request view: candidate eligibility and sizes use it. */
  viewMessages?: readonly Message[]
  usage?: UsageMeasurement
  economics?: EconomicContext
  now?: number
}

function positive(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
}

/** Capacity is separate from the configured ceiling. Reserve the configured
 *  output allowance; without one, reserve 10% capped at 8192 tokens. Respect a
 *  separate input cap too. Unknown limits never manufacture an emergency. */
export function usableContextLimit(context?: number, output?: number, input?: number): number | undefined {
  const capacity = positive(context)
    ? Math.max(0, context - (positive(output) ? output : Math.min(8192, Math.ceil(context * 0.1))))
    : undefined
  if (!positive(input)) return capacity
  return capacity === undefined ? input : Math.min(input, capacity)
}

/** Evaluate once per unique completed provider response. A retry reproduces
 *  the same decision without consuming cadence or burst opportunities. */
export function composeNudges(state: SessionData, config: Config, input: NudgeInput): NudgeDraft[] {
  if (!input.createAnchors || state.manual !== false || !input.anchorId) return []
  const usage = input.usage
  if (!usage || !usage.responseId || !positive(usage.tokens) || !Number.isFinite(usage.completedAt)) return []
  const n = state.nudges
  if (n.lastCompletedAt !== undefined && usage.completedAt < n.lastCompletedAt) return []

  const { min, max } = thresholdsFor(config, input.modelKey, input.modelContextLimit)
  const overMax = max !== undefined && usage.tokens > max
  const capacity = usableContextLimit(input.modelContextLimit, input.modelOutputLimit, input.modelInputLimit)
  const emergency = capacity !== undefined && usage.tokens >= capacity
  const verdict = economicVerdictFor(config, input, usage.tokens)
  state.economics = verdict ? { ...verdict, at: input.now ?? Date.now() } : undefined
  const advisory = verdict ? verdict.worthIt : min !== undefined && usage.tokens >= min

  if (usage.responseId !== n.lastResponseId) {
    n.lastResponseId = usage.responseId
    n.lastCompletedAt = usage.completedAt
    n.reminder = undefined
    // A successful fold's own usage is pre-fold. Wait for a later response;
    // repeated evaluations and extra folds cannot counterfeit fresh evidence.
    if (usage.responseId !== n.compressionResponseId) {
      n.compressionResponseId = undefined
      const interval = Math.max(1, Math.floor(config.compress.nudgeInterval))
      n.since = Math.min(interval, (n.since ?? interval) + 1)
      if (!overMax) n.ceilingNudges = 0
      if (overMax && ((n.ceilingNudges ?? 0) < CEILING_BURST || n.since >= interval)) {
        n.reminder = "context-limit"
        n.ceilingNudges = Math.min(CEILING_BURST, (n.ceilingNudges ?? 0) + 1)
      } else if (!overMax && advisory && n.since >= interval) {
        n.reminder = "advisory"
      } else if (!overMax && !advisory) {
        n.since = undefined // below the floor is naturally quiet
      }
      if (n.reminder) n.since = 0
    }
  }

  // Emergency always wins, including retries, pending folds and ordinary
  // backoff. It never asserts that live work can safely be compressed away.
  const kind = emergency ? "emergency" : n.reminder
  if (!kind || (kind === "context-limit" && !overMax) || (kind === "advisory" && !advisory)) return []
  return [{ kind, anchorId: input.anchorId, text: composeNudge(kind, state, config, input) }]
}

/** Depth guidance stays qualitative: the model chooses from the candidates
 *  and decides how much material is genuinely resolved. */
export function batchedFoldGuidance(): string {
  return [
    "Compression depth context:",
    "- Fold once and deep in one batched call, taking every span that is genuinely resolved. A fold that only scrapes under a threshold frees little and forces another cache-invalidating rewrite soon.",
    "- Depth is your judgement from the material, not a target number to hit.",
  ].join("\n")
}

export function candidateGuidance(spans: readonly CandidateSpan[]): string {
  const lines = ["Compression candidates (guidance, not permission):"]
  if (spans.length === 0) {
    lines.push(
      "- None. No older run is both referenced and safely foldable right now. Do not invent a span; continue the user's work or end silently.",
    )
    return lines.join("\n")
  }
  for (const span of spans) {
    lines.push(
      `- ${span.startRef}..${span.endRef} — ${span.messages} message${span.messages === 1 ? "" : "s"}, ~${span.tokens} estimated tokens (${span.toolTokens} tool, ${span.textTokens} text)`,
    )
  }
  lines.push(
    "- Oldest first. Sizes are estimates. Each listed span uses stable, currently injected boundaries and excludes blank, unreferenced, already folded, protected, newest or in-flight material and split call/result pairs; selecting one is still your decision only if the material is truly resolved. An empty list is a valid answer.",
  )
  return lines.join("\n")
}

export function compressedBlockGuidance(state: SessionData): string {
  const blocks = activeBlocks(state)
  const refs = blocks.map((b) => formatBlockRef(b.blockNo)).join(", ")
  const count = `${blocks.length} ${refs.length > 0 ? `(${refs})` : "(none)"}`
  return [
    "Compressed block context:",
    `- Active compressed blocks in this session: ${count}`,
    "- When a listed block falls inside your selection, weave each required placeholder into the summary exactly once (use `@bN@`).",
  ].join("\n")
}

export function supersessionGuidance(
  stale: readonly Supersession[],
  refOfIndex: (rawIndex: number) => string | undefined,
  beforeIndex: number,
  limit = 24,
): string {
  const items: string[] = []
  let more = 0
  for (const read of stale) {
    if (read.rawIndex >= beforeIndex) continue
    if (items.length >= limit) {
      more += 1
      continue
    }
    items.push(`${refOfIndex(read.rawIndex) ?? `raw#${read.rawIndex}`} (${read.path})`)
  }
  const list = items.join(", ") + (more > 0 ? `, +${more} more` : "")
  return [
    "Superseded file-read context:",
    `- Older tool outputs here are file reads that were superseded by later edits or re-reads (pre-edit state): ${list}`,
    "- Compress these first when choosing targets. In summaries, summarize each as a single line (path and purpose). Later edits and current file contents stay verbatim.",
  ].join("\n")
}

function economicVerdictFor(config: Config, input: NudgeInput, current: number): EconomicVerdict | undefined {
  if (config.compress.trigger !== "economic" || !input.economics) return undefined
  return estimateVerdict(input.economics, {
    summaryRatio: config.compress.economicSummaryPercent / 100,
    horizon: config.compress.economicHorizon,
    margin: config.compress.economicMargin,
  }, current)
}

export function economicGuidance(verdict: EconomicVerdict): string {
  const lines = ["Cost context:"]
  lines.push(
    verdict.worthIt
      ? "- The estimate currently favors folding resolved history."
      : "- The estimate does not yet favor a rewrite; this reminder comes from ceiling or capacity pressure, not from cost.",
  )
  if (!verdict.cached) {
    lines.push("- This model has no prompt-cache discount, so rewriting history carries no cache-rewrite premium.")
  } else if (verdict.cold) {
    lines.push("- The prompt cache has expired, so rewriting history now costs nothing extra: compress generously.")
  } else {
    lines.push(
      "- Compressing invalidates the prompt cache from the first changed message onward. Prefer fewer, larger compressions, and recent bulky spans over old ones.",
    )
  }
  return lines.join("\n")
}

function composeNudge(kind: NudgeKind, state: SessionData, config: Config, input: NudgeInput): string {
  const guidance: string[] = [batchedFoldGuidance(), compressedBlockGuidance(state)]
  guidance.push(
    candidateGuidance(
      candidateSpans(input.messages ?? [], {
        state,
        config,
        refOfIndex: input.refOfIndex,
        beforeIndex: input.anchorIndex,
        ...(input.viewMessages === undefined ? {} : { viewMessages: input.viewMessages }),
      }),
    ),
  )
  guidance.push(priorityBlock(input.priorities, input.anchorIndex, input.refOfIndex))
  if (input.staleReads.length > 0) guidance.push(supersessionGuidance(input.staleReads, input.refOfIndex, input.anchorIndex))
  if (state.economics) guidance.push(economicGuidance(state.economics))
  const line = state.nudges.compressionResponseId
    ? "Freshness context:\n- This reading predates the latest successful fold; wait for a later response before judging its effect."
    : undefined
  if (line) guidance.push(line)
  return [REMINDER_TEXTS[kind], ...guidance].join("\n")
}

function priorityBlock(priorities: ReadonlyMap<number, Priority>, beforeIndex: number, refOfIndex: (rawIndex: number) => string | undefined): string {
  const refs = heavyIndexesBefore(priorities, beforeIndex).map(refOfIndex).filter((ref): ref is string => ref !== undefined)
  return ["Message priority context:", `- High-priority message IDs before this point: ${refs.length > 0 ? refs.join(", ") : "none"}`].join("\n")
}
