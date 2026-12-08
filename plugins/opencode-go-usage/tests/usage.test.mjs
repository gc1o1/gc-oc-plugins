import test from "node:test"
import assert from "node:assert/strict"
import {
  USAGE_URL,
  barCells,
  buildModelRows,
  compactUsageLine,
  compareCatalogRows,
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
  estimateCost,
  formatCost,
  formatTokens,
  readCatalogPrice,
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
  assert.equal(
    compactUsageLine({ rolling: { percent: 1.234 }, weekly: { percent: 9.5 }, monthly: { percent: 12.6 } }),
    "5h:1.23% wk:9.5% mo:13%",
  )
  // The Go API sends whole percentages; do not add false precision to them.
  assert.equal(
    compactUsageLine({ rolling: { percent: 0 }, weekly: { percent: 2 }, monthly: { percent: 2 } }),
    "5h:0% wk:2% mo:2%",
  )
  // 100.00% on every meter: the display keeps whole percentages at 10% and up.
  const full = compactUsageLine({
    rolling: { percent: 100.0 },
    weekly: { percent: 100.0 },
    monthly: { percent: 100.0 },
  })
  assert.equal(full, "5h:100% wk:100% mo:100%")
  // The narrowest sidebar is 28 columns with 2 columns of padding; the summary
  // must fit without cropping the monthly value from the right.
  assert.ok(full.length <= 28 - 2, `summary ${JSON.stringify(full)} must fit in 26 columns`)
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

test("catalogue rows are ranked by estimated requests per month", () => {
  const rows = [
    { name: "Free", requests: null },
    { name: "Low", requests: 120 },
    { name: "High", requests: 9_000 },
    { name: "Tie B", requests: 400 },
    { name: "Tie A", requests: 400 },
  ]
  const sorted = [...rows].sort(compareCatalogRows).map((row) => row.name)
  assert.deepEqual(sorted, ["High", "Tie A", "Tie B", "Low", "Free"])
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
    {
      modelID: "model-a",
      providerID: "opencode-go",
      cost: 1.25,
      time: 1_000,
      tokens: 1_150,
      detail: { input: 800, output: 200, reasoning: 0, cacheRead: 100, cacheWrite: 50 },
    },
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
  assert.equal(c.priced5h, false)
  assert.equal(spendCell(c.spent5h, c.runs5h, c.tokens5h, c.priced5h), "1.2k tok")
  assert.equal(spendCell(0, 0, 0), "—")
})

test("zero-cost token sessions show estimated dollars when catalogue price exists", () => {
  const now = Date.parse("2026-12-07T12:00:00.000Z")
  const models = [
    {
      id: "model-priced",
      name: "Priced",
      cost: { text: { input: { price: 0.15, cache: { read: 0.003 } }, output: { price: 0.6 } } },
    },
  ]
  const sessions = [
    {
      cost: 0,
      tokens: { input: 1_000, output: 200, reasoning: 100, cache: { read: 0, write: 0 } },
      model: { id: "model-priced", providerID: "opencode-go" },
      time: { created: Date.parse("2026-12-07T11:30:00.000Z") },
    },
  ]
  const rows = buildActualModelRows(toSpendRecords(sessions), models, now)
  const row = rows[0]
  assert.equal(row.priced5h, true)
  assert.equal(Number(row.spent5h.toFixed(8)), 0.00033)
  assert.equal(spendCell(row.spent5h, row.runs5h, row.tokens5h, row.priced5h), "0.03¢")
  assert.equal(row.runs5h, 1)
  assert.equal(row.tokens5h, 1_300)
})

test("catalogue prices read base per-million token rates", () => {
  const price = readCatalogPrice({
    cost: {
      text: {
        input: { price: 0.15, cache: { read: 0.003, write: { "30m": 0.25, "12h": 0.5 } } },
        output: { price: 0.6 },
      },
    },
  })
  assert.deepEqual(price, { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.25 })
  assert.equal(readCatalogPrice({ cost: { text: { input: { price: 1 }, output: { price: 2 } } } }).cacheWrite, null)
})

test("estimated cost uses token counts when local session cost is zero", () => {
  const detail = { input: 1_000, output: 200, reasoning: 100, cacheRead: 0, cacheWrite: 0 }
  const price = { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.25 }
  // 1000/1M*0.15 + 200/1M*0.6 + 100/1M*0.6 = 0.00033
  assert.equal(Number(estimateCost(detail, price).toFixed(8)), 0.00033)
  assert.equal(estimateCost(detail, {}), null)
})

test("small costs are shown in cents and token counts are compact", () => {
  assert.equal(formatCost(0.0042), "0.42¢")
  assert.equal(formatCost(0.5), "$0.50")
  assert.equal(formatTokens(1_234), "1.2k")
  assert.equal(formatTokens(2_500_000), "2.5M")
  assert.equal(spendCell(0.0042, 1, 30), "0.42¢")
  assert.equal(spendCell(0, 1, 1_200, true), "$0.00")
})
