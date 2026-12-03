// Shrink guard: a compression summary must measurably beat the content it
// replaces. With shrinkFloor = 0 that means "any shrink, by at least one
// token". Tiny targets (both sides under SMALL_PAIR_TOKENS) are exempt so
// small cleanups are not blocked by rounding.

export const SMALL_PAIR_TOKENS = 200

export function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, value))
}

/** Largest summary size that still passes for a given replaced size. */
export function shrinkCeiling(replacedTokens: number, shrinkFloor: number): number {
  const percent = clampPct(shrinkFloor)
  return Math.min(replacedTokens - 1, Math.floor((replacedTokens * (100 - percent)) / 100))
}

export interface ShrinkCheck {
  label: string
  resultTokens: number
  replacedTokens: number
  shrinkFloor: number
}

export type ShrinkResult = { ok: true } | { ok: false; message: string }

export function ensureShrink(check: ShrinkCheck): ShrinkResult {
  const { label, resultTokens, replacedTokens, shrinkFloor } = check
  if (resultTokens < SMALL_PAIR_TOKENS && replacedTokens < SMALL_PAIR_TOKENS) return { ok: true }
  const limit = shrinkCeiling(replacedTokens, shrinkFloor)
  if (resultTokens <= limit) return { ok: true }
  const percent = clampPct(shrinkFloor)
  const demand = percent > 0 ? `, at least ${percent}% smaller` : ""
  return {
    ok: false,
    message:
      `${label}: the summary (${resultTokens} tokens) has to come out lighter than the text it replaces ` +
      `(${replacedTokens} tokens${demand}). Compress much harder — only decisions with their rationale, exact values and identifiers, ` +
      `hard constraints and open questions deserve to survive — or skip this range if it is too small to benefit from compression.`,
  }
}
