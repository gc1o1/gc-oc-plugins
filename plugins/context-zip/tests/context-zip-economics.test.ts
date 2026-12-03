import { test } from "node:test"
import assert from "node:assert/strict"

import { baseConfig, type Config } from "../src/config.ts"
import {
  cacheHitRateOf,
  describeVerdict,
  economicVerdict,
  estimateVerdict,
  horizonFor,
  pricingFor,
  type EconomicContext,
  type Pricing,
} from "../src/core/economics.ts"
import type { Message } from "../src/core/messages.ts"
import type { Priority } from "../src/core/ids.ts"
import type { Supersession } from "../src/core/staleness.ts"
import { composeNudges } from "../src/view/nudges.ts"
import { newSessionData } from "../src/store/state.ts"
import { contextReport } from "../src/ui/format.ts"

const CLAUDE: Pricing = { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 }
const CHEAP: Pricing = { input: 0.07, output: 0.14, cacheRead: 0.007, cacheWrite: 0 }
const NEMOTRON: Pricing = { input: 0.15, output: 0.65, cacheRead: 0, cacheWrite: 0 }

const close = (actual: number, expected: number, tolerance = 1e-9) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`)

test("pricingFor picks the tier for the context size and skips free models", () => {
  const tiers = [
    { input: 2, output: 10, cache: { read: 0.2, write: 2.5 } },
    { tier: { type: "context", size: 200000 }, input: 4, output: 15, cache: { read: 0.4, write: 5 } },
  ]
  assert.deepEqual(pricingFor(tiers, 100000), { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 })
  assert.deepEqual(pricingFor(tiers, 250000), { input: 4, output: 15, cacheRead: 0.4, cacheWrite: 5 })
  assert.equal(pricingFor([], 1000), undefined)
  assert.equal(pricingFor(undefined, 1000), undefined)
  assert.equal(pricingFor([{ input: 0, output: 0, cache: { read: 0, write: 0 } }], 1000), undefined)
})

test("the verdict prices the cache rewrite, the compress step and the summary", () => {
  const v = economicVerdict({
    pricing: CLAUDE,
    contextTokens: 150000,
    spanTokens: 60000,
    tailTokens: 52000,
    summaryRatio: 2000 / 60000,
    horizon: 30,
    margin: 1,
  })
  assert.equal(v.summaryTokens, 2000)
  close(v.perRequestSaving, (58000 * 0.25) / 1e6)
  close(v.oneTimeCost, (54000 * 12.25 + 150000 * 0.25 + 2000 * 50) / 1e6)
  close(v.breakEven, v.oneTimeCost / v.perRequestSaving)
  assert.equal(v.worthIt, false) // ~55 requests to repay, horizon 30
  assert.equal(economicVerdict({ ...inputOf(v), horizon: 60 }).worthIt, true)
})

function inputOf(v: ReturnType<typeof economicVerdict>) {
  return {
    pricing: CLAUDE,
    contextTokens: 150000,
    spanTokens: v.spanTokens,
    tailTokens: v.tailTokens,
    summaryRatio: v.summaryTokens / v.spanTokens,
    horizon: v.horizon,
    margin: v.margin,
  }
}

test("a recent span is cheaper to compress than old history", () => {
  const base = { pricing: CLAUDE, contextTokens: 150000, spanTokens: 60000, summaryRatio: 0.05, horizon: 30, margin: 1 }
  const old = economicVerdict({ ...base, tailTokens: 80000 })
  const recent = economicVerdict({ ...base, tailTokens: 5000 })
  assert.ok(recent.breakEven < old.breakEven)
  assert.equal(recent.worthIt, true)
  assert.equal(old.worthIt, false)
})

test("cache write price 0 means writes are billed as input", () => {
  const v = economicVerdict({ pricing: CHEAP, contextTokens: 150000, spanTokens: 60000, tailTokens: 52000, summaryRatio: 0, horizon: 10, margin: 1 })
  close(v.oneTimeCost, (52000 * (0.07 - 0.007) + 150000 * 0.007) / 1e6)
})

test("models without a cache discount have nothing to lose", () => {
  const v = economicVerdict({ pricing: NEMOTRON, contextTokens: 150000, spanTokens: 60000, tailTokens: 52000, summaryRatio: 0, horizon: 3, margin: 1 })
  assert.equal(v.cached, false)
  close(v.perRequestSaving, (60000 * 0.15) / 1e6)
  close(v.oneTimeCost, (150000 * 0.15) / 1e6) // just the compress step
  assert.equal(v.worthIt, true)
  assert.match(describeVerdict(v), /no prompt-cache discount/)
})

test("an expired cache makes the rewrite free; a low hit rate shrinks the premium", () => {
  const base = { pricing: CLAUDE, contextTokens: 150000, spanTokens: 60000, tailTokens: 80000, summaryRatio: 0.05, horizon: 20, margin: 1 }
  const warm = economicVerdict(base)
  const cold = economicVerdict({ ...base, cold: true })
  close(cold.oneTimeCost, (150000 * 0.25 + 3000 * 50) / 1e6)
  assert.equal(cold.worthIt, true)
  assert.equal(warm.worthIt, false)
  assert.match(describeVerdict(cold), /cache already expired/)
  const missing = economicVerdict({ ...base, cacheHitRate: 0 })
  // With no hits every request already re-writes: compressing only saves.
  close(missing.perRequestSaving, (57000 * 12.5) / 1e6)
  assert.equal(missing.worthIt, true)
})

test("horizon: explicit wins, automatic follows the session length within bounds", () => {
  const s = { summaryRatio: 0.1, horizon: 0, margin: 1 }
  assert.equal(horizonFor(s, 0), 5)
  assert.equal(horizonFor(s, 40), 40)
  assert.equal(horizonFor(s, 1000), 200)
  assert.equal(horizonFor({ ...s, horizon: 12 }, 1000), 12)
})

test("cache hit rate comes from the provider books", () => {
  assert.equal(cacheHitRateOf({ input: 1000, cache: { read: 9000, write: 0 } }), 0.9)
  assert.equal(cacheHitRateOf({ input: 0, cache: { read: 0, write: 0 } }), undefined)
  assert.equal(cacheHitRateOf(undefined), undefined)
})

function econContext(over: Partial<EconomicContext> = {}): EconomicContext {
  return { pricing: CLAUDE, prefixTokens: 20000, tailShare: 0.05, summaryBlockTokens: 0, requestsSoFar: 100, ...over }
}

test("estimateVerdict carves the window into prefix, compressible span and active tail", () => {
  const v = estimateVerdict(econContext(), { summaryRatio: 0.1, horizon: 0, margin: 1 }, 120000)!
  assert.equal(v.tailTokens, 5000)
  assert.equal(v.spanTokens, 95000)
  assert.equal(v.horizon, 100)
  assert.equal(estimateVerdict(econContext(), { summaryRatio: 0.1, horizon: 0, margin: 1 }, 0), undefined)
})

function msg(id: string, role: Message["role"], tokens?: number): Message {
  const metadata = tokens === undefined ? undefined : { tokens: { input: tokens, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }
  return { id, role, content: [{ type: "text", text: "body" }], metadata }
}

function nudgeInput(messages: Message[], economics?: EconomicContext) {
  const metered = messages.find((m) => m.metadata?.tokens)
  return {
    anchorId: messages[messages.length - 1].id,
    anchorIndex: messages.length - 1,
    usage: { responseId: metered!.id!, completedAt: 1, tokens: (metered!.metadata!.tokens as { input: number }).input },
    priorities: new Map<number, Priority>(),
    staleReads: [] as Supersession[],
    refOfIndex: (i: number) => `@${i + 1}@`,
    modelKey: "prov/model",
    modelContextLimit: 200000,
    createAnchors: true,
    economics,
  }
}

function econConfig(over: (c: Config) => void = () => {}): Config {
  const c = baseConfig()
  c.compress.trigger = "economic"
  c.compress.nudgeFloor = 10000
  over(c)
  return c
}

test("economic mode replaces the floor: no advisory while compressing does not pay", () => {
  const messages = [msg("u1", "user"), msg("a1", "assistant", 60000), msg("u2", "user")]
  const state = newSessionData("s")
  // Tiny horizon: the one-time cost dominates.
  const cfg = econConfig((c) => (c.compress.economicHorizon = 1))
  assert.deepEqual(composeNudges(state, cfg, nudgeInput(messages, econContext({ tailShare: 0.5 }))), [])
  assert.equal(state.economics?.worthIt, false)
  // Threshold mode with the same window would nudge (60k > floor 10k).
  const thresholdState = newSessionData("t")
  const thresholdCfg = econConfig((c) => (c.compress.trigger = "threshold"))
  assert.equal(composeNudges(thresholdState, thresholdCfg, nudgeInput(messages, econContext())).length, 1)
})

test("economic mode nudges when it pays, with qualitative cost context and no numeric verdict", () => {
  const messages = [msg("u1", "user"), msg("a1", "assistant", 150000), msg("u2", "user")]
  const state = newSessionData("s")
  const plans = composeNudges(state, econConfig(), nudgeInput(messages, econContext({ cold: true })))
  assert.equal(plans.length, 1)
  assert.equal(plans[0]!.kind, "advisory")
  assert.match(plans[0]!.text, /Cost context:/)
  assert.match(plans[0]!.text, /cache has expired/)
  assert.match(plans[0]!.text, /estimate currently favors folding resolved history/)
  assert.doesNotMatch(plans[0]!.text, /Estimate:|\$\d|break-even|horizon/)
})

test("the ceiling still fires in economic mode, and missing pricing falls back to the floor", () => {
  const state = newSessionData("s")
  const cfg = econConfig((c) => (c.compress.economicHorizon = 1))
  const plans = composeNudges(state, cfg, nudgeInput([msg("u1", "user"), msg("a1", "assistant", 190000)], econContext()))
  assert.equal(plans[0]?.kind, "context-limit")
  const fallback = newSessionData("f")
  const plans2 = composeNudges(fallback, cfg, nudgeInput([msg("u1", "user"), msg("a1", "assistant", 60000), msg("u2", "user")]))
  assert.equal(plans2.length, 1)
  assert.equal(fallback.economics, undefined)
})

test("the context report shows the economics line when present", () => {
  const breakdown = { system: 1, schemas: 1, user: 1, assistant: 1, reasoning: 0, tools: 1, total: 5 }
  const base = { breakdown, archivedCalls: 0, archivedTokens: 0, liveBlocks: 0, prunedCalls: 0 }
  assert.doesNotMatch(contextReport(base), /Economics/)
  assert.match(contextReport({ ...base, economics: "break-even ~3 requests" }), /Economics: break-even ~3 requests/)
})
