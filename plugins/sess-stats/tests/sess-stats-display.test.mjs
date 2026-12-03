import test from "node:test"
import assert from "node:assert/strict"
import { PANEL_CHROME_ROWS, panelFooter, panelPresentation, renderLocalPanel, selectRemotePanel, unavailablePanel } from "../attribution.js"

const message = { id: "p", type: "assistant", model: "model-a", cost: 1,
  time: { created: 1, completed: 1001 },
  tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, parts: [] }
const client = { session: { context: async () => ({ data: [message] }) } }
const scan = { complete: true, usageComplete: true, count: 1, cost: 2, tin: 0, tout: 0, unattributed: 0,
  byRequest: [{ id: "p", cost: 2 }], records: [{ id: "c", cost: 2, owner: "p", ancestors: [], tin: 0, tout: 0, usageKnown: true }] }
const modern = { rows: [{ text: "opaque modern chart" }], parentIDs: ["p"], cost: 1, totalCost: 1,
  subagents: { count: 0, cost: 0, tin: 0, tout: 0, complete: true } }
const legacy = { rows: [{ text: "opaque legacy chart" }, { text: "1 request · 1 task · cost $1.00" }],
  cost: 1, totalCost: 1, subagents: { count: 1, cost: 9, tin: 0, tout: 0 } }

function geometry(view) {
  const titles = view.rows.flatMap((r, i) => r.kind === "title" ? [[r.plot, i]] : [])
  const heights = titles.map(([plot]) => view.rows.filter((r) => r.plot === plot && r.kind === "chart").length)
  return { titles, heights }
}

test("actual local/remote display path retains geometry through child scan transitions", async () => {
  for (const width of [36, 100]) for (const focus of [-1, 0, 4]) for (const xAxis of ["requests", "tasks"]) {
    const args = { sessionID: "root", width, height: 31, focus, zoom: 1 }
    const local = (a, circuit = false, history = [message]) => renderLocalPanel(client, args, { xAxis }, a, circuit, history)
    const first = await local(undefined, false, null)
    const pending = await local(scan)
    const complete = selectRemotePanel(modern, pending, width, scan)
    const old = selectRemotePanel(legacy, pending, width, scan)
    // Attribution is derived from records only after parent-ID reconciliation;
    // an ownerless child remains genuinely unattributed after that check.
    const partialScan = { ...scan, complete: false, countComplete: false, usageComplete: false,
      unattributed: 2, byRequest: [], records: scan.records.map((r) => ({ ...r, owner: "" })) }
    const partialPending = await local(partialScan)
    const partial = selectRemotePanel(modern, partialPending, width, partialScan)
    const fallback = await local({ kind: "session-summary", count: 1, countKnown: true, countComplete: false,
      costKnown: false, complete: false, usageComplete: false, estimateCost: 9, estimatePartial: true })
    const circuit = await local(scan, true)
    const error = { ...pending, rows: [...pending.rows, { text: "server panel · circuit open", tone: "muted" }] }
    const views = [first, pending, complete, old, partial, fallback, circuit, error, partialPending].map((p) => panelPresentation(p, width))
    for (const view of views) {
      assert.deepEqual(geometry(view), geometry(views[0]))
      assert.equal(view.notices.length, 8)
      assert.ok(view.rows.every((r) => r.text.length <= width))
      assert.ok(view.notices.every((s) => s.length <= width))
      // The default combined mode has no split-cell cost legend; the single
      // cost chart carries the total instead.
      assert.ok(!view.rows.some((r) => r.kind === "cost-legend"))
      assert.ok(!view.rows.some((r) => r.text.includes("⡇ main · ⢸ subagents")))
    }
    assert.equal(complete.subagents.cost, 2)
    if (focus === -1 || focus === 0)
      assert.ok(views[2].rows.some((r) => r.plot === 0 && r.kind === "chart" && /[⣿⢸⡇]/.test(r.text)))
    assert.match(views[0].notices.join(" "), /history.*incomplete/)
    assert.match(views[1].notices.join(" "), /awaiting parent IDs/)
    assert.equal(partialPending.subagents.costKnown, false)
    assert.match(views[8].notices.join(" "), /child cost · unavailable/)
    assert.doesNotMatch(views[8].notices.join(" "), /unattributed|\$2\.00/)
    assert.equal(partial.subagents.unattributed, 2)
    assert.equal(partial.subagents.complete, false)
    assert.match(views[4].notices.join(" "), /unattributed · \$2\.00/)
    assert.match(views[5].notices.join(" "), /partial \/ overlap/)
    assert.match(views[6].notices.join(" "), /circuit open/)
    assert.match(views[7].notices.join(" "), /circuit open/)
    assert.ok(!views[3].rows.some((r) => r.text.includes("opaque")))
  }
})

test("cost display modes change the charts, not the geometry", async () => {
  const args = { sessionID: "root", width: 100, height: 31 }
  const model = { ...scan, subagents: { count: 1, cost: 2, costKnown: true, complete: true, tin: 0, tout: 0 } }
  for (const costDisplay of ["combined", "separate", "hidden"]) {
    const view = panelPresentation(await renderLocalPanel(client, args, { costDisplay }, model), args.width)
    const titles = view.rows.filter((r) => r.kind === "title")
    assert.equal(titles.length, costDisplay === "separate" ? 6 : 5)
    assert.ok(view.rows.some((r) => r.kind === "title"
      && r.text.includes(costDisplay === "combined" ? "total" : "main")))
    if (costDisplay === "separate")
      assert.ok(view.rows.some((r) => r.kind === "title" && r.text.includes("subagent cost")))
    else
      assert.ok(!view.rows.some((r) => r.kind === "title" && r.text.includes("subagent cost")))
    if (costDisplay === "hidden") {
      assert.ok(view.rows.some((r) => r.kind === "title" && r.text.includes("main")))
      assert.ok(view.notices.some((s) => s.includes("child cost")))
    }
  }
  assert.equal(panelFooter("", [], 200, 6), panelFooter("", [], 200, 6))
  assert.match(panelFooter("", [], 200, 6), /1–6 max/)
  assert.match(panelFooter("", [], 200, 5), /1–5 max/)
})

test("opaque servers cannot displace local charts and unavailable charts stay honest", async () => {
  const args = { sessionID: "root", width: 36, height: 31 }
  const local = await renderLocalPanel(client, args, {}, undefined)
  for (const remote of [modern, legacy]) {
    const view = panelPresentation(selectRemotePanel(remote, local, 36), 36)
    assert.ok(view.rows.some((r) => r.kind === "title"))
    assert.ok(!view.rows.some((r) => r.text.includes("opaque")))
    const unavailable = selectRemotePanel(remote, null, 36)
    assert.ok(unavailable.rows.some((r) => r.text.startsWith("chart unavailable")))
    assert.equal(unavailable.subagents.costKnown, false)
    assert.ok(!unavailable.rows.some((r) => r.text.includes("opaque")))
  }
  assert.ok(unavailablePanel(scan, "parent chart unavailable", 36)[0].text.includes("unavailable"))
})

test("narrow notices distinguish unknown, known zero and warning combinations", () => {
  const base = { rows: [{ text: "main · history snapshot; incomplete" }, { text: "scan unavailable · circuit open" },
    { text: "server IDs unavailable · incomplete" }, { text: "legacy estimate · partial / overlap" }, { text: "$9.00" }],
    subagents: { count: 2, countComplete: false, costKnown: false, usageComplete: false, complete: false, unattributed: 1 } }
  const unknown = panelPresentation(base, 36)
  assert.deepEqual(unknown.notices.map((s) => s.trim()), ["main history · snapshot incomplete", "scan unavailable · circuit open",
    "server IDs unavailable · incomplete", "child cost · unavailable", "unattributed · $1.00", "legacy $9.00 · partial / overlap",
    "child tokens · unavailable", "sessions · at least 2"])
  const zero = panelPresentation({ rows: [], subagents: { count: 1, cost: 0, costKnown: true, complete: true, usageComplete: true } }, 36)
  assert.match(zero.notices.join(" "), /child cost · 0¢/)
  assert.doesNotMatch(unknown.notices.join(" "), /child cost · 0¢/)
  assert.equal(PANEL_CHROME_ROWS, 1)
  assert.equal(panelFooter("total unavailable", "", 20), "total unavailable · ")
  assert.match(panelFooter("3 requests · $0.01", [], 200), /esc close$/)
  assert.equal(panelFooter("3 requests · $0.01", ["unattributed · $1.00"], 200),
    "unattributed · $1.00 · 3 requests · $0.01")
  assert.equal(panelFooter("3 requests", ["child cost · unavailable", "circuit open"], 200),
    "child cost · unavailable · circuit open · 3 requests")
  assert.doesNotMatch(panelFooter("3 requests", ["unattributed · $1.00"], 200), /esc close/)
  assert.ok(panelFooter("3 requests", ["very long warning ".repeat(20)], 40).length <= 40)
  assert.doesNotMatch(panelFooter("s", ["a", "b"], 200), /\n/)
})
