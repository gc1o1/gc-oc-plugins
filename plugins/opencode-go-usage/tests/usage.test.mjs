import test from "node:test"
import assert from "node:assert/strict"
import {
  USAGE_URL,
  barCells,
  buildModelRows,
  compactUsageLine,
  fetchUsage,
  formatPercent,
  formatReset,
  formatUSD,
  formatUsageCell,
  goKeyFromCredentials,
  parseUsage,
  safeError,
  sidebarLines,
  usageLevel,
} from "../src/usage.mjs"
import { resolveOptions } from "../src/options.mjs"
import {
  buildActualModelRows,
  formatCost,
  formatTokens,
  spendCell,
  toSpendRecords,
  windowStarts,
} from "../src/local-usage.mjs"

const payload = {
  usage: {
    rolling: { percent: 14, status: "ok", resetsAt: "2026-12-07T12:00:00.000Z" },
    weekly: { percent: 28, status: "ok", resetsAt: "2026-12-14T00:00:00.000Z" },
    monthly: { percent: 56, status: "ok", resetsAt: "2027-01-01T00:00:00.000Z" },
  },
}

test("parseUsage normalises all three windows", () => {
  const usage = parseUsage(payload)
  assert.equal(usage.rolling.percent, 14)
  assert.equal(usage.weekly.percent, 28)
  assert.equal(usage.monthly.percent, 56)
  assert.equal(usage.rolling.resetsAt, Date.parse("2026-12-07T12:00:00.000Z"))
})

test("fetchUsage sends a bearer header and only keeps the meters", async () => {
  let seen
  const fetchImpl = async (url, init) => {
    seen = { url, init }
    return { ok: true, json: async () => payload }
  }
  const usage = await fetchUsage("test-key-not-a-real-credential", { fetchImpl })
  assert.equal(seen.url, USAGE_URL)
  assert.equal(seen.init.headers.Authorization, "Bearer test-key-not-a-real-credential")
  assert.equal(usage.monthly.percent, 56)
  assert.equal(JSON.stringify(usage).includes("test-key"), false)
})

test("goKeyFromCredentials accepts an active key credential", () => {
  const entries = [
    { integrationID: "opencode-go", active: false, value: { type: "key", key: "old" } },
    { integrationID: "other", active: true, value: { type: "key", key: "wrong" } },
    { integrationID: "opencode-go", active: true, value: { type: "key", key: "current" } },
  ]
  assert.equal(goKeyFromCredentials(entries), "current")
  assert.equal(goKeyFromCredentials({ data: entries }), "current")
  assert.equal(goKeyFromCredentials([]), "")
})

test("goKeyFromCredentials accepts the oauth credential written by /connect", () => {
  const entries = [
    { integrationID: "opencode", active: true, value: { type: "oauth", access: "oauth-access", refresh: "ignored" } },
  ]
  assert.equal(goKeyFromCredentials(entries), "oauth-access")
  assert.equal(
    goKeyFromCredentials([{ integrationID: "opencode", active: true, value: { type: "oauth", refresh: "ignored" } }]),
    "",
  )
})

test("sidebar lines and levels are compact", () => {
  const usage = parseUsage(payload)
  const lines = sidebarLines(usage)
  assert.deepEqual(lines.map((line) => line.key), ["rolling", "weekly", "monthly"])
  assert.match(lines[0].text, /^5h\s+14%\s+█/)
  assert.equal(compactUsageLine(usage), "5h:14% wk:28% mo:56%")
  assert.equal(usageLevel(94), "limit")
  assert.equal(usageLevel(80), "high")
  assert.equal(usageLevel(14), "low")
  assert.equal(barCells(100, 4), "████")
  assert.equal(formatPercent(null), "—")
})

test("model rows use one shared allowance with exclusive-use estimates", () => {
  const models = [
    {
      id: "free-model",
      name: "Free Model",
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
      go: { monthly_usage: { go: null }, training: false, zdr: true },
    },
    {
      id: "paid-model",
      name: "Paid Model",
      type: "chat",
      cost: { text: { input: { price: 0.5 }, output: { price: 2 } } },
      go: { monthly_usage: { go: 100, "go-plus": 200 }, zdr: true, featured: true },
    },
  ]
  const rows = buildModelRows(models, "go", parseUsage(payload))
  assert.equal(rows[0].id, "paid-model")
  assert.equal(rows[0].cap, 100)
  assert.equal(rows[0].used5h, 2.8)
  assert.equal(rows[0].usedWeek, 14)
  assert.equal(rows[0].usedMonth, 56)
  assert.equal(rows[0].pct5h, 14)
  assert.equal(rows[0].pctWeek, 28)
  assert.equal(rows[0].pctMonth, 56)
  assert.equal(formatUsageCell(rows[0].used5h, rows[0].pct5h), "$2.8/14%")
  assert.equal(rows[0].left5h, 17.2)
  assert.equal(rows[0].leftWeek, 36)
  assert.equal(rows[0].leftMonth, 44)
  assert.equal(rows[1].free, true)
  assert.equal(rows[1].used5h, null)
  assert.equal(rows[1].pct5h, null)
  assert.equal(rows[1].left5h, null)
  assert.equal(formatUsageCell(null, null), "—")
  assert.equal(formatUSD(rows[1].cap), "free")
})

test("reset strings and errors stay generic", () => {
  assert.equal(formatReset(null), "—")
  assert.equal(formatReset(Date.parse("2026-12-07T12:00:00.000Z"), Date.parse("2026-12-07T11:30:00.000Z")), "30m")
  assert.equal(safeError(new Error("Bearer switchblade was rejected"), "switchblade"), "Bearer [redacted] was rejected")
})

test("options are generic and validated", () => {
  const defaults = resolveOptions({})
  assert.equal(defaults.refreshMs, 60_000)
  assert.equal(resolveOptions({ refreshMs: -1 }).refreshMs, 60_000)
  assert.equal(resolveOptions({ plan: "go-plus" }).plan, undefined)
})

test("local records keep only model, cost and time", () => {
  const records = toSpendRecords([
    {
      id: "session-id",
      title: "private title",
      cost: 1.25,
      tokens: {
        input: 800,
        output: 200,
        reasoning: 0,
        cache: { read: 100, write: 50 },
      },
      model: { id: "model-a", providerID: "opencode-go" },
      time: { created: 1_000, updated: 2_000, idle: 3_000 },
    },
    { cost: 5, model: { id: "model-b" }, time: {} },
  ])
  assert.deepEqual(records, [
    { modelID: "model-a", providerID: "opencode-go", cost: 1.25, time: 1_000, tokens: 1_150 },
  ])
  assert.equal(JSON.stringify(records).includes("private title"), false)
})

test("windows align with the shared Go pools", () => {
  const now = Date.parse("2026-12-07T12:00:00.000Z")
  const starts = windowStarts(now)
  assert.equal(starts.rolling, Date.parse("2026-12-07T07:00:00.000Z"))
  assert.equal(starts.weekly, Date.parse("2026-12-07T00:00:00.000Z"))
  assert.equal(starts.monthly, Date.parse("2026-12-01T00:00:00.000Z"))
})

test("actual spend table includes only models with recorded activity", () => {
  const now = Date.parse("2026-12-07T12:00:00.000Z")
  const models = [
    { id: "model-a", name: "Model A" },
    { id: "model-b", name: "Model B" },
    { id: "model-c", name: "Model C" },
    { id: "model-unused", name: "Unused" },
  ]
  const sessions = [
    { cost: 1.5, model: { id: "model-a", providerID: "opencode-go" }, time: { created: Date.parse("2026-12-07T11:00:00.000Z") } },
    { cost: 0.5, model: { id: "model-a", providerID: "opencode-go" }, time: { created: Date.parse("2026-12-07T03:00:00.000Z") } },
    { cost: 2, model: { id: "model-b", providerID: "opencode-go" }, time: { created: Date.parse("2026-12-05T10:00:00.000Z") } },
    { cost: 0, tokens: { input: 1_000, output: 200 }, model: { id: "model-c", providerID: "opencode-go" }, time: { created: Date.parse("2026-12-07T11:30:00.000Z") } },
    { cost: 9, model: { id: "model-a", providerID: "opencode-go" }, time: { created: Date.parse("2026-11-30T10:00:00.000Z") } },
    { cost: 5, model: { id: "model-a", providerID: "another-provider" }, time: { created: Date.parse("2026-12-07T11:00:00.000Z") } },
  ]
  const rows = buildActualModelRows(toSpendRecords(sessions), models, now)
  assert.deepEqual(rows.map((row) => row.id), ["model-a", "model-b", "model-c"])
  const a = rows.find((row) => row.id === "model-a")
  assert.equal(a.spent5h, 1.5)
  assert.equal(a.spentWeek, 2)
  assert.equal(a.spentMonth, 2)
  assert.equal(a.runs5h, 1)
  assert.equal(a.runsWeek, 2)
  assert.equal(a.runsMonth, 2)
  const b = rows.find((row) => row.id === "model-b")
  assert.equal(b.spent5h, 0)
  assert.equal(b.spentMonth, 2)
  assert.equal(b.runs5h, 0)
  const c = rows.find((row) => row.id === "model-c")
  assert.equal(c.spent5h, 0)
  assert.equal(c.runs5h, 1)
  assert.equal(c.tokens5h, 1_200)
  assert.equal(spendCell(c.spent5h, c.runs5h, c.tokens5h), "1.2k tok")
  assert.equal(spendCell(0, 0, 0), "—")
})

test("small costs are shown in cents and token counts are compact", () => {
  assert.equal(formatCost(0.0042), "0.42¢")
  assert.equal(formatCost(0.5), "$0.50")
  assert.equal(formatTokens(1_234), "1.2k")
  assert.equal(formatTokens(2_500_000), "2.5M")
  assert.equal(spendCell(0.0042, 1, 30), "0.42¢")
})
