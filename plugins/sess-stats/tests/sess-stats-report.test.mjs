import { test } from "node:test"
import assert from "node:assert/strict"
import { describe, reportEntries, aggregateReport, scanReport, renderReport } from "../report.js"

const prompt = (id = "u") => ({ id, type: "user", text: "hello", time: { created: 0 } })
const request = (id, model = "m", cost = 1, extra = {}) => ({ id, type: "assistant", modelID: model,
  providerID: "p", cost, time: { created: 1000, completed: 3000 },
  tokens: { input: 100, output: 10, reasoning: 10, cache: { read: 100 } }, ...extra })

test("report pairs requests and tasks by model on wide panels, stacks on narrow panels", () => {
  const report = { ...aggregateReport(reportEntries([prompt(), request("a"), request("b", "other")])),
    generatedAt: 0, coverage: { scanned: 1, sessions: 1, failed: 0, empty: 0, messages: 3, live: 0, duplicates: 0 } }
  const wide = renderReport(report, 200).map((r) => r.text)
  assert.ok(wide.some((s) => /^REQUESTS\s+│ TASKS$/.test(s)))
  assert.ok(wide.some((s) => /^2 requests\s+│ 1 tasks$/.test(s)))
  const totals = wide.find((s) => s.startsWith("Known cost total:"))
  assert.match(totals, /^Known cost total: \$2\s+│ Known cost total: \$2$/)
  assert.ok(wide.includes("[mixed models]"))
  assert.ok(wide.includes("MODEL + EFFORT COMPARISON · means"))
  assert.ok(wide.some((s) => s.startsWith("Model · effort")))
  assert.ok(wide.some((s) => s.includes("No requests in this model+effort bin")))
  assert.ok(wide.some((s) => s.includes("No tasks in this model+effort bin")))
  assert.ok(wide.filter((s) => s.includes(" │ ")).every((s) => s.length <= 200))
  const narrow = renderReport(report, 100).map((r) => r.text)
  assert.ok(narrow.includes("REQUESTS · 2"))
  assert.ok(narrow.includes("TASKS · 1"))
  assert.ok(!narrow.some((s) => s.includes(" │ ")))
})

test("population moments, quantiles, zero and missing observations", () => {
  assert.deepEqual(describe([null, undefined, NaN, Infinity]),
    { n: 0, sum: 0, mean: null, sd: null, median: null, p90: null })
  const s = describe([0, 2, null, 4])
  assert.equal(s.n, 3); assert.equal(s.mean, 2)
  assert.equal(s.sd, Math.sqrt(8 / 3)); assert.equal(s.median, 2); assert.equal(s.p90, 3.6)
  assert.equal(describe([3]).sd, 0)
})

test("comparison headers sort exact values in both directions, with missing and pooled last", () => {
  const report = { ...aggregateReport(reportEntries([
    prompt(), request("a", "cheap", 1.0000001), request("b", "dear", 1.0000002), request("c", "unknown", null),
  ])), generatedAt: 0, coverage: { scanned: 1, sessions: 1, failed: 0, empty: 0, messages: 4, live: 0, duplicates: 0 } }
  const names = (rows) => rows.filter((r) => r.parts).map((r) => r.parts[0].text.trim())
  const descending = renderReport(report, 250, { column: 3, descending: true })
  assert.deepEqual(names(descending), ["p/dear · default", "p/cheap · default", "[mixed models]", "p/unknown · default", "ALL MODELS"])
  const ascending = renderReport(report, 250, { column: 3, descending: false })
  assert.deepEqual(names(ascending), ["p/cheap · default", "p/dear · default", "[mixed models]", "p/unknown · default", "ALL MODELS"])
  const header = descending.find((r) => r.sortHeaders)
  assert.match(header.text, /\$\/request ↓/)
  assert.equal(header.sortHeaders[4].column, 3)
  assert.equal(header.sortHeaders[0].column, "model")
  const narrow = renderReport(report, 80, { column: 3, descending: true })
  assert.ok(narrow.filter((r) => r.sortHeaders).length > 1)
  assert.ok(narrow.filter((r) => r.sortHeaders).every((r) => r.sortHeaders.every((h) => h.to <= 80)))
})

test("token means and detailed statistics use k, never scientific notation", () => {
  const message = request("large", "m", 123456)
  message.tokens = { input: 63345, output: 250000, reasoning: 0 }
  const report = { ...aggregateReport(reportEntries([prompt(), message])), generatedAt: 0,
    coverage: { scanned: 1, sessions: 1, failed: 0, empty: 0, messages: 2, live: 0, duplicates: 0 } }
  for (const width of [100, 250]) {
    const rows = renderReport(report, width)
    const text = rows.map((r) => r.text).join("\n")
    assert.match(text, /63\.3k/)
    assert.match(text, /250\.0k/)
    assert.match(text, /313\.3k/)
    assert.match(text, /123456/)
    assert.doesNotMatch(text, /\d(?:\.\d+)?e[+-]\d/i)
    const summary = rows.find((r) => r.parts?.[0].text.trim() === "p/m · default")
    assert.ok(summary)
    assert.ok(rows.some((r) => r.parts?.some((p) => p.text.trim() === "63.3k")))
  }
})

test("model comparison colors extrema, pools means, and splits narrow columns", () => {
  const report = { ...aggregateReport(reportEntries([
    prompt("u1"), request("a", "cheap", 1), prompt("u2"), request("b", "dear", 4),
    prompt("u3"), request("c", "cheap", 1),
  ])), generatedAt: 0, coverage: { scanned: 1, sessions: 1, failed: 0, empty: 0, messages: 6, live: 0, duplicates: 0 } }
  const rows = renderReport(report, 200)
  const cheap = rows.find((r) => r.parts?.[0].text.trim() === "p/cheap · default")
  const dear = rows.find((r) => r.parts?.[0].text.trim() === "p/dear · default")
  assert.ok(cheap && dear)
  assert.equal(cheap.parts[1].text.trim(), "0")
  assert.equal(cheap.parts[2].text.trim(), "2")
  assert.equal(dear.parts[1].text.trim(), "0")
  assert.equal(dear.parts[2].text.trim(), "1")
  assert.equal(cheap.parts[1].tone, "muted")
  assert.equal(cheap.parts[2].tone, "muted")
  assert.equal(cheap.parts[4].tone, "ok")
  assert.equal(dear.parts[4].tone, "error")
  // Identical runtimes are not simultaneously best and worst.
  assert.equal(cheap.parts[6].tone, "muted")
  const pooled = rows.find((r) => r.parts?.[0].text.trim() === "ALL MODELS")
  assert.equal(pooled.parts[1].text.trim(), "1")
  assert.equal(pooled.parts[2].text.trim(), "3")
  assert.equal(pooled.parts[4].text.trim(), "2")
  assert.ok(pooled.parts.every((p) => p.tone === "title"))
  assert.ok(rows.findIndex((r) => r.text === "MODEL + EFFORT COMPARISON · means") < rows.findIndex((r) => r.text.startsWith("REQUESTS")))
  const narrow = renderReport(report, 80).filter((r) => r.parts)
  assert.ok(narrow.length > 3)
  assert.ok(narrow.every((r) => r.text.length <= 80))
})

test("task stats sum costs/time/tokens, last context, mean rates, mixed bin", () => {
  const second = request("b", "other", 3)
  second.tokens = { input: 10, output: 30 }
  const data = reportEntries([prompt(), request("a"), second])
  assert.equal(data.requests.length, 2); assert.equal(data.tasks.length, 1)
  const t = data.tasks[0]
  assert.equal(t.cost, 4); assert.equal(t.durationSec, 4)
  assert.equal(t.context, 40); assert.equal(t.tin, 210); assert.equal(t.tout, 50)
  assert.equal(t.hit, 25); assert.equal(t.tps, 12.5)
  assert.equal(t.model, "[mixed models]")
  const agg = aggregateReport(data)
  assert.equal(agg.requests.overall.metrics.cost.mean, 2)
  assert.equal(agg.requests.byModel.length, 2)
  assert.equal(agg.tasks.byModel[0].model, "[mixed models]")
  assert.equal(agg.tasks.overall.metrics.requestCount.mean, 2)
})

test("missing spend stays missing, incomplete task duration is not a partial sum", () => {
  const live = request("b", "m", null)
  delete live.tokens; delete live.time.completed
  const data = reportEntries([prompt(), request("a", "m", 0), live])
  assert.equal(data.requests[0].cost, 0)
  assert.equal(data.requests[1].cost, null)
  assert.equal(data.requests[1].tin, null)
  assert.equal(data.tasks[0].cost, null)
  assert.equal(data.tasks[0].durationSec, null)
  assert.equal(data.tasks[0].tin, null)
  assert.equal(aggregateReport(data).requests.overall.metrics.cost.n, 1)
})

test("report bins resolve aliases and combine the base model with effective effort", () => {
  const catalog = [
    { id: "model-a", modelID: "model-a-2026-01-01", providerID: "p", settings: { effort: "medium" } },
    { id: "direct", modelID: "direct", providerID: "p" },
  ]
  const data = reportEntries([
    prompt(), request("a", "model-a", 1), request("b", "model-a", 1, { variant: "low" }),
    request("c", "legacy-alias", 1),
  ], catalog)
  assert.deepEqual(data.requests.map((r) => r.model), [
    "p/model-a-2026-01-01 · medium",
    "p/model-a-2026-01-01 · low",
    "p/legacy-alias · default",
  ])
  assert.deepEqual(data.requests.map((r) => r.effort), ["medium", "low", "default"])
  assert.deepEqual(data.requests.map((r) => r.modelResolved), [true, true, false])
  // Same task, different model+effort bins: unranked mixed bin.
  assert.equal(data.tasks[0].model, "[mixed models]")
  const agg = aggregateReport(data)
  assert.deepEqual(agg.requests.byModel.map((g) => g.model), [
    "p/legacy-alias · default", "p/model-a-2026-01-01 · low", "p/model-a-2026-01-01 · medium",
  ])
})

test("report keeps the recorded id when the catalog is absent or ambiguous", () => {
  const catalog = [
    { id: "dup", modelID: "one", providerID: "p" },
    { id: "dup", modelID: "two", providerID: "q" },
  ]
  const bare = request("a", "dup", 1)
  delete bare.providerID
  const data = reportEntries([prompt(), bare], catalog)
  assert.equal(data.requests[0].model, "dup · default")
  const noCatalog = reportEntries([prompt(), request("b", "missing", 1, { variant: "high" })])
  assert.equal(noCatalog.requests[0].model, "p/missing · high")
  assert.equal(noCatalog.requests[0].modelResolved, false)
})

test("task IDs stay session-local when aggregating", () => {
  const a = reportEntries([prompt(), request("a")])
  const b = reportEntries([prompt(), request("b")])
  assert.equal(aggregateReport({ requests: [...a.requests, ...b.requests],
    tasks: [...a.tasks, ...b.tasks] }).tasks.overall.count, 2)
})

function fixture() {
  const calls = []
  const client = { session: {
    list: async (input) => {
      calls.push(["sessions", input])
      return input.cursor ? { data: [{ id: "child", parentID: "root" }, { id: "bad" }], cursor: {} }
        : { data: [{ id: "root", cost: 1 }], cursor: { next: "sessions2" } }
    },
  }, message: { list: async (input) => {
      calls.push(["messages", input])
      if (input.sessionID === "bad") throw new Error("gone")
      if (input.sessionID === "child") return { data: [prompt(), request("c", "child", 2)] }
      return input.cursor ? { data: [request("r")], cursor: {} }
        : { data: [prompt()], cursor: { next: "messages2" } }
    } },
  }
  return { client, calls }
}

test("scan pages all sessions and full messages, child once, progress, partial failures", async () => {
  const { client, calls } = fixture(), progress = []
  const report = await scanReport(client, { progress: (s) => progress.push(s) })
  assert.equal(report.coverage.sessions, 3); assert.equal(report.coverage.scanned, 2)
  assert.equal(report.coverage.failed, 1)
  assert.deepEqual(report.coverage.errors, ["gone"])
  assert.equal(report.requests.overall.count, 2); assert.equal(report.tasks.overall.count, 2)
  assert.equal(report.requests.overall.metrics.cost.sum, 3)
  assert.equal(report.coverage.catalog, "unavailable")
  assert.equal(progress.length, 5)
  const next = calls.find(([kind, input]) => kind === "messages" && input.cursor)[1]
  assert.equal(next.order, undefined); assert.equal(next.sessionID, "root")
  assert.ok(renderReport(report).some((r) => r.text.startsWith("WARNING")))
  assert.ok(renderReport(report).some((r) => r.text.includes("population standard deviation")))
  assert.ok(renderReport(report).some((r) => r.text.includes("Model catalog unavailable")))
})

test("scan resolves aliases through the model catalog and counts coverage", async () => {
  const client = {
    model: { list: async () => ({ location: {}, data: [
      { id: "alias", modelID: "base", providerID: "p", settings: { effort: "high" } },
      { id: "unused", modelID: "other", providerID: "p" },
    ] }) },
    session: { list: async () => ({ data: [{ id: "s" }] }) },
    message: { list: async () => ({ data: [prompt(),
      request("a", "alias", 1), request("b", "ghost", 1)] }) },
  }
  const report = await scanReport(client)
  assert.equal(report.coverage.catalog, "ok")
  assert.equal(report.coverage.resolved, 1)
  assert.equal(report.coverage.unresolved, 1)
  assert.deepEqual(report.requests.byModel.map((g) => g.model),
    ["p/base · high", "p/ghost · default"])
  const text = renderReport(report).map((r) => r.text).join("\n")
  assert.match(text, /1 requests resolved through it · 1 used ids absent/)
  assert.match(text, /MODEL \+ EFFORT COMPARISON/)
})

test("scanner cancels without publishing a partial snapshot", async () => {
  const { client } = fixture(), controller = new AbortController()
  await assert.rejects(scanReport(client, { signal: controller.signal,
    progress: () => controller.abort() }), /cancelled/)
})

test("malformed and repeated pagination fail instead of silently claiming complete", async () => {
  const message = { list: async () => ({ data: [] }) }
  await assert.rejects(scanReport({ session: { list: async () => ({ error: "bad" }) }, message }), /Invalid/)
  await assert.rejects(scanReport({ session: { list: async () => ({ data: [{ id: "s" }],
    cursor: { next: "same" } }) }, message }), /did not advance/)
})

test("missing top-level message API fails clearly, rather than failing every session", async () => {
  await assert.rejects(scanReport({ session: { message: { list() {} } } }), /expected client.message.list/)
})

test("fork requests deduplicated, overlapping tasks excluded", async () => {
  const client = { session: {
    list: async () => ({ data: [{ id: "a" }, { id: "b" }] }),
  }, message: { list: async ({ sessionID }) => ({ data: [prompt(), request("inherited"),
      ...(sessionID === "b" ? [request("new")] : [])] }) },
  }
  const report = await scanReport(client)
  assert.equal(report.requests.overall.count, 2)
  assert.equal(report.tasks.overall.count, 1)
  assert.equal(report.coverage.duplicates, 1)
})
