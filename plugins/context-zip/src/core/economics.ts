// Economic compression trigger. A compression rewrites history, so the
// provider's prompt cache stops matching from the edited point on: the next
// request re-bills everything after it at the uncached price. Afterwards every
// request is cheaper because the window is smaller. Compressing pays when the
// per-request saving, over the requests still to come, beats that one-time
// cost. Prices are USD per million tokens (OpenCode's Model.Info.cost).

export interface CostTier {
  tier?: { type?: string; size?: number }
  input?: number
  output?: number
  cache?: { read?: number; write?: number }
}

export interface Pricing {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

function price(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

/** The cost tier in effect at this context size: a tier of size S applies above S tokens. */
export function pricingFor(tiers: readonly CostTier[] | undefined, contextTokens: number): Pricing | undefined {
  if (!Array.isArray(tiers) || tiers.length === 0) return undefined
  let chosen: CostTier | undefined
  let chosenSize = -1
  for (const tier of tiers) {
    if (!tier || typeof tier !== "object") continue
    const size = typeof tier.tier?.size === "number" && Number.isFinite(tier.tier.size) ? tier.tier.size : 0
    if (size > 0 && contextTokens <= size) continue
    if (size > chosenSize) {
      chosen = tier
      chosenSize = size
    }
  }
  if (!chosen) return undefined
  const pricing: Pricing = {
    input: price(chosen.input),
    output: price(chosen.output),
    cacheRead: price(chosen.cache?.read),
    cacheWrite: price(chosen.cache?.write),
  }
  // Free or unpriced models: there is nothing to optimize.
  if (pricing.input === 0 && pricing.cacheRead === 0) return undefined
  return pricing
}

export interface EconomicInput {
  pricing: Pricing
  /** Current window size (provider-reported). */
  contextTokens: number
  /** Tokens a compression could remove (before adding its summary back). */
  spanTokens: number
  /** Tokens after the compressed span; the rewrite re-bills them uncached. */
  tailTokens: number
  /** Summary size as a fraction of the span. */
  summaryRatio: number
  /** Future requests the saving is amortized over. */
  horizon: number
  /** Required ratio of total saving to one-time cost. */
  margin: number
  /** Measured share of input tokens served from cache (0..1), when known. */
  cacheHitRate?: number
  /** The provider cache has expired (idle past its TTL): the tail is re-billed anyway. */
  cold?: boolean
}

export interface EconomicVerdict {
  /** USD paid once: re-billing the rewritten tail, the compress step itself and the summary. */
  oneTimeCost: number
  /** USD saved on every later request. */
  perRequestSaving: number
  /** Requests until the saving repays the one-time cost (Infinity when it never does). */
  breakEven: number
  horizon: number
  margin: number
  worthIt: boolean
  spanTokens: number
  tailTokens: number
  summaryTokens: number
  /** Whether the model has a cache discount at all. */
  cached: boolean
  cold: boolean
  cacheHitRate?: number
}

export function economicVerdict(input: EconomicInput): EconomicVerdict {
  const { pricing } = input
  const cached = pricing.cacheRead > 0 && pricing.cacheRead < pricing.input
  // Uncached models (no cache price, or no discount) pay full input on every
  // request, so a rewrite costs nothing extra. A cache-write price of 0 means
  // writes are billed as ordinary input.
  const rewrite = cached ? (pricing.cacheWrite > 0 ? pricing.cacheWrite : pricing.input) : pricing.input
  const hit = cached
    ? typeof input.cacheHitRate === "number" && Number.isFinite(input.cacheHitRate)
      ? Math.min(1, Math.max(0, input.cacheHitRate))
      : 1
    : 0
  // Price of a reused token: cached share at the read price, misses re-written.
  const reuse = cached ? hit * pricing.cacheRead + (1 - hit) * rewrite : pricing.input
  const span = Math.max(0, input.spanTokens)
  const tail = Math.max(0, input.tailTokens)
  const summary = Math.round(span * Math.min(1, Math.max(0, input.summaryRatio)))
  const perRequestSaving = ((span - summary) * reuse) / 1e6
  // One-time: the summary and the tail behind it are re-written (unless the
  // cache already expired, when the next request re-bills them regardless),
  // plus the compress step itself — one extra request — and the summary output.
  const cold = cached && input.cold === true
  const oneTimeCost =
    ((cold ? 0 : summary + tail) * Math.max(0, rewrite - reuse) +
      Math.max(0, input.contextTokens) * reuse +
      summary * pricing.output) /
    1e6
  const breakEven = perRequestSaving > 0 ? oneTimeCost / perRequestSaving : Number.POSITIVE_INFINITY
  const horizon = Math.max(0, input.horizon)
  const margin = Math.max(0, input.margin)
  const verdict: EconomicVerdict = {
    oneTimeCost,
    perRequestSaving,
    breakEven,
    horizon,
    margin,
    worthIt: perRequestSaving > 0 && perRequestSaving * horizon >= margin * oneTimeCost,
    spanTokens: span,
    tailTokens: tail,
    summaryTokens: summary,
    cached,
    cold,
  }
  if (cached) verdict.cacheHitRate = hit
  return verdict
}

/** What the request pipeline knows about the window, priced at decision time. */
export interface EconomicContext {
  pricing: Pricing
  /** System prompt + tool schemas: the stable prefix, never compressed. */
  prefixTokens: number
  /** Share (0..1) of history after the last user message — the active work. */
  tailShare: number
  /** Tokens already held by summary blocks (re-compressing them saves little). */
  summaryBlockTokens: number
  /** Completed requests so far, for the automatic horizon. */
  requestsSoFar: number
  cacheHitRate?: number
  cold?: boolean
}

export interface EconomicSettings {
  summaryRatio: number
  /** 0 = automatic: as many future requests as there have been, within [5, 200]. */
  horizon: number
  margin: number
}

export const AUTO_HORIZON_MIN = 5
export const AUTO_HORIZON_MAX = 200

export function horizonFor(settings: EconomicSettings, requestsSoFar: number): number {
  if (settings.horizon > 0) return settings.horizon
  return Math.min(AUTO_HORIZON_MAX, Math.max(AUTO_HORIZON_MIN, Math.round(requestsSoFar)))
}

/** Price "compress the old history now, keep the active work" for the current window. */
export function estimateVerdict(
  context: EconomicContext,
  settings: EconomicSettings,
  currentTokens: number,
): EconomicVerdict | undefined {
  if (!(currentTokens > 0)) return undefined
  const history = Math.max(0, currentTokens - Math.max(0, context.prefixTokens))
  const tail = Math.round(history * Math.min(1, Math.max(0, context.tailShare)))
  const span = Math.max(0, history - tail - Math.max(0, context.summaryBlockTokens))
  const input: EconomicInput = {
    pricing: context.pricing,
    contextTokens: currentTokens,
    spanTokens: span,
    tailTokens: tail,
    summaryRatio: settings.summaryRatio,
    horizon: horizonFor(settings, context.requestsSoFar),
    margin: settings.margin,
  }
  if (context.cacheHitRate !== undefined) input.cacheHitRate = context.cacheHitRate
  if (context.cold) input.cold = true
  return economicVerdict(input)
}

/** Share of the newest completed request's input served from cache, from the provider's books. */
export function cacheHitRateOf(tokens: unknown): number | undefined {
  if (!tokens || typeof tokens !== "object") return undefined
  const t = tokens as { input?: unknown; cache?: { read?: unknown; write?: unknown } }
  const input = typeof t.input === "number" && Number.isFinite(t.input) ? Math.max(0, t.input) : undefined
  if (input === undefined) return undefined
  const read = typeof t.cache?.read === "number" && Number.isFinite(t.cache.read) ? Math.max(0, t.cache.read) : 0
  const write = typeof t.cache?.write === "number" && Number.isFinite(t.cache.write) ? Math.max(0, t.cache.write) : 0
  const total = input + read + write
  return total > 0 ? read / total : undefined
}

function fmtUsd(value: number): string {
  if (!Number.isFinite(value)) return "n/a"
  if (value >= 1) return `$${value.toFixed(2)}`
  if (value >= 0.01) return `$${value.toFixed(3)}`
  return `$${value.toPrecision(2)}`
}

/** One-line human summary for reports and the model-facing guidance. */
export function describeVerdict(verdict: EconomicVerdict): string {
  if (!verdict.cached) {
    return `no prompt-cache discount on this model: compressing ~${verdict.spanTokens} tokens saves ${fmtUsd(verdict.perRequestSaving)} per request with no cache to lose`
  }
  const breakEven = Number.isFinite(verdict.breakEven) ? `~${Math.max(1, Math.ceil(verdict.breakEven))} requests` : "never"
  const hit = verdict.cacheHitRate !== undefined ? `, cache hit ${Math.round(verdict.cacheHitRate * 100)}%` : ""
  return (
    `compressing ~${verdict.spanTokens} older tokens costs ${fmtUsd(verdict.oneTimeCost)} once` +
    `${verdict.cold ? " (cache already expired)" : ""} and saves ${fmtUsd(verdict.perRequestSaving)} per request` +
    ` — break-even ${breakEven}, horizon ${verdict.horizon} requests${hit}`
  )
}
