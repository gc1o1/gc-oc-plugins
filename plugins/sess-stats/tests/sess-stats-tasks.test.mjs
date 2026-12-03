import test from "node:test"
import assert from "node:assert/strict"
import { buildStatsModel, plotEntries, renderStatsRows, renderMini, miniOptions, miniRowCount } from "../shared.js"

const T = 1_700_000_000_000
const assistant = (id, start, end) => ({
  id, type: "assistant", time: { created: start, ...(end === undefined ? {} : { completed: end }) },
  cost: 0.1, tokens: { input: 100, output: 10 },
})

test("duration is start-to-finish seconds; live/missing/invalid times stay unknown", () => {
  const msgs = [assistant("a", T, T + 1250), assistant("b", T + 2000),
    assistant("c", T, T - 1000), assistant("d", T, T)]
  const rs = buildStatsModel(msgs, T + 5000).requests
  assert.deepEqual(rs.map((r) => r.durationSec), [1.25, null, null, 0])
  assert.equal(buildStatsModel([{ type: "assistant", time: { completed: T } }]).requests[0].durationSec, null)
  assert.equal(buildStatsModel([{ type: "assistant", time: { created: T, streamed: T + 500 } }]).requests[0].durationSec, 0.5)
})

const fixture = () => ({ requests: [
  { index: 1, task: 1, cost: 0.1, cumCost: 0.1, durationSec: 2, context: 5000, tps: 10, hit: 20, modelSlot: 0 },
  { index: 2, task: 1, cost: 0.3, cumCost: 0.4, durationSec: 4, context: 2000, tps: 30, hit: 80, modelSlot: 1 },
  { index: 3, task: 2, cost: 0.2, cumCost: 0.6, durationSec: 3, context: 1000, tps: 40, hit: 0, modelSlot: 0 },
], totals: { cost: 0.6, tin: 8000, tout: 100, context: 1000 }, tasks: 2 })

test("tasks sum cost/time, keep final context, and average request speed/cache without mutating the model", () => {
  const model = fixture()
  const before = structuredClone(model)
  assert.equal(plotEntries(model), model.requests)
  const tasks = plotEntries(model, "tasks")
  assert.equal(tasks.length, 2)
  assert.deepEqual(tasks.map((r) => r.requestCount), [2, 1])
  assert.equal(tasks[0].cost, 0.4)
  assert.equal(tasks[0].durationSec, 6)
  assert.equal(tasks[0].context, 2000) // final, not mean (3500) or peak (5000)
  assert.equal(tasks[0].tps, 20)
  assert.equal(tasks[0].hit, 50)
  assert.equal(tasks[0].modelSlot, 1)
  assert.equal(tasks[1].cumCost, 0.6)
  assert.deepEqual(model, before)
})

test("unknown task measurements stay unknown; pending requests don't invent runtime", () => {
  const model = fixture()
  model.requests[1].context = null
  model.requests[1].durationSec = null
  model.requests[1].live = true
  model.requests[2].durationSec = null
  model.requests[2].tps = null
  const tasks = plotEntries(model, "tasks")
  assert.equal(tasks[0].context, null) // don't resurrect an older context
  assert.equal(tasks[0].durationSec, 2) // known completed runtime so far
  assert.equal(tasks[0].live, true)
  assert.equal(tasks[1].durationSec, null)
  assert.equal(tasks[1].tps, null)
})

test("panel has fifth duration plot and can maximize it", () => {
  const model = fixture()
  const rows = renderStatsRows(model, 100, 40, T)
  assert.equal(rows.length, 40)
  assert.equal(rows.filter((r) => r.kind === "title").length, 5)
  assert.ok(rows.find((r) => r.plot === 4 && r.kind === "title").text.includes("duration per request (sec)"))
  const max = renderStatsRows(model, 100, 40, T, { focus: 4 })
  assert.equal(max.length, 40)
  assert.deepEqual(max.filter((r) => r.kind === "title").map((r) => r.plot), [4])
})

test("both views group whole tasks before windowing and use task labels", () => {
  const model = fixture()
  const rows = renderStatsRows(model, 100, 40, T, { xAxis: "tasks" })
  assert.equal(rows.length, 40)
  assert.ok(rows.some((r) => r.text.includes("cost per task")))
  assert.ok(rows.some((r) => r.text.includes("context at end of task")))
  assert.ok(rows.at(-1).text.startsWith("3 requests"))
  const mini = renderMini(model, 10, { xAxis: "tasks" })
  assert.deepEqual(mini.rows[0].tips, ["task #1 40¢", "task #2 20¢"])
  assert.deepEqual(mini.rows[2].tips, ["task #1 2k tok", "task #2 1k tok"])
  assert.deepEqual(mini.rows[4].tips, ["task #1 20 TPS", "task #2 40 TPS"])
  assert.deepEqual(mini.rows[6].tips, ["task #1 50%", "task #2 0%"])
  assert.deepEqual(mini.rows[8].tips, ["task #1 6s", "task #2 3s"])
  const cum = renderMini(model, 10, { xAxis: "tasks", costMode: "cumulative" })
  assert.deepEqual(cum.rows[0].tips, ["task #1 40¢", "task #2 60¢"])
  // Width four: keep the newest four TASKS, never just four requests.
  const many = { ...model, requests: Array.from({ length: 12 }, (_, i) => ({
    ...model.requests[0], index: i + 1, task: Math.floor(i / 2) + 1,
  })) }
  const recent = renderMini(many, 4, { xAxis: "tasks", rowsPerPlot: 1 })
  assert.equal(recent.rows[0].tips[0], "task #3 20¢")
  assert.equal(recent.rows[4].tips[0], "task #3 4s")
  const zoom = renderStatsRows(many, 100, 40, T, { xAxis: "tasks", zoom: 1 })
  assert.ok(zoom.at(-1).text.includes("showing tasks 4–6"))
})

test("options clamp, persist backward-compatible defaults, and allow duration alone", () => {
  assert.equal(miniOptions().xAxis, "requests")
  assert.equal(miniOptions({ xAxis: "junk" }).xAxis, "requests")
  const opts = { plotCost: "off", plotContext: "off", plotTps: "off", plotHit: "off", plotDuration: "bar" }
  assert.equal(miniOptions(opts).plotCost, "off")
  assert.equal(miniRowCount(opts), 2)
  assert.equal(renderMini(fixture(), 10, opts).rows[0].tips[0], "#1 2s")
  assert.equal(miniOptions({ ...opts, plotDuration: "off" }).plotCost, "bar")
  // The same bag in its pre-style boolean form still loads.
  const legacy = { plotCost: false, plotContext: false, plotTps: false, plotHit: false, plotDuration: true }
  assert.equal(miniOptions(legacy).plotHit, "off")
  assert.equal(miniOptions(legacy).plotDuration, "bar")
})

test("dense task charts keep their data bars instead of overwriting every column with boundaries", () => {
  const model = fixture()
  model.requests = Array.from({ length: 100 }, (_, i) => ({
    ...model.requests[0], index: i + 1, task: i + 1, durationSec: i + 1,
  }))
  const rows = renderStatsRows(model, 36, 40, T, { xAxis: "tasks", focus: 4 })
  assert.equal(rows.length, 40)
  assert.ok(rows.some((r) => r.parts.some((p) => p.shade?.startsWith("h:") && /[\u2801-\u28ff]/.test(p.text))))
  assert.ok(rows.every((r) => r.text.length <= 36))
})
