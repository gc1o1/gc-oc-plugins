// The nuclear option: one host compaction when the window has stayed above a size.

import type { Config } from "../config.js"
import type { UsageMeasurement } from "../core/tokens.js"
import type { SessionData } from "../store/state.js"

/** Completed responses to wait before firing again when a fired compaction
 *  never landed (ignored, refused, or still queued). */
const REFIRE_AFTER = 3

/** Folds happen in every mode except "only" (compactions only, no compressions). */
export function compressionsEnabled(config: Config): boolean {
  return config.compaction.mode !== "only"
}

/** Lossless pruning: always on outside "only"; there a toggle decides. */
export function pruningEnabled(config: Config): boolean {
  return config.compaction.mode !== "only" || config.compaction.prune
}

export interface CompactInput {
  /** Real context requests only: auxiliary and compaction requests never fire. */
  createAnchors: boolean
  usage?: UsageMeasurement
  modelContextLimit?: number
}

/**
 * Fire one host compaction per threshold episode, after the window has stayed
 * above the threshold for `compaction.sustained` consecutive readings (a
 * single transient spike never compacts). A fresh reading below the threshold
 * re-arms (so does the compaction itself, which resets the metering and this
 * state); while the window stays over without a compaction landing, the fire
 * is retried every REFIRE_AFTER responses. One decision per completed provider
 * response — a retry of the same response can never fire twice. Manual mode
 * holds back this trigger like every fold.
 */
export function composeCompaction(state: SessionData, config: Config, input: CompactInput): boolean {
  if (config.compaction.mode === "off") return false
  if (!input.createAnchors || state.manual !== false) return false
  const usage = input.usage
  if (!usage || !usage.responseId || !Number.isFinite(usage.tokens) || usage.tokens <= 0 || !Number.isFinite(usage.completedAt)) {
    return false
  }
  const threshold = config.compaction.threshold
  if (!Number.isFinite(threshold) || threshold <= 0) return false

  const n = state.compaction
  if (n.lastResponseId === usage.responseId) return false // one decision per response
  n.lastResponseId = usage.responseId

  if (usage.tokens < threshold) {
    n.armed = true
    n.sinceFired = 0
    n.streak = 0
    return false
  }
  // Above the threshold: fire only after `sustained` consecutive readings.
  n.streak = (n.streak ?? 0) + 1
  if (n.armed !== false) {
    if (n.streak < Math.max(1, config.compaction.sustained)) return false
  } else {
    n.sinceFired = (n.sinceFired ?? 0) + 1
    if (n.sinceFired < REFIRE_AFTER) return false
  }
  n.armed = false
  n.sinceFired = 0
  n.streak = 0
  return true
}
