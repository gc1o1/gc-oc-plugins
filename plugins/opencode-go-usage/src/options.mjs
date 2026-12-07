import { MODELS_URL, USAGE_URL } from "./usage.mjs"

export const DEFAULT_OPTIONS = Object.freeze({
  refreshMs: 60_000,
  timeoutMs: 10_000,
  modelsTtlMs: 6 * 60 * 60 * 1000,
  usageURL: USAGE_URL,
  modelsURL: MODELS_URL,
})

function positiveNumber(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** Normalise cli.json options; unknown keys are ignored. */
export function resolveOptions(input = {}) {
  return {
    refreshMs: positiveNumber(input?.refreshMs, DEFAULT_OPTIONS.refreshMs),
    timeoutMs: positiveNumber(input?.timeoutMs, DEFAULT_OPTIONS.timeoutMs),
    modelsTtlMs: positiveNumber(input?.modelsTtlMs, DEFAULT_OPTIONS.modelsTtlMs),
    usageURL: typeof input?.usageURL === "string" && input.usageURL.trim()
      ? input.usageURL.trim()
      : DEFAULT_OPTIONS.usageURL,
    modelsURL: typeof input?.modelsURL === "string" && input.modelsURL.trim()
      ? input.modelsURL.trim()
      : DEFAULT_OPTIONS.modelsURL,
  }
}
