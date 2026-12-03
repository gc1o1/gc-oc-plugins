import test from "node:test"
import assert from "node:assert/strict"
import { collectAttribution, attributionCache, backgroundScanner, boundedPanelCall, collectWithin, latestRunner, panelCostStatus,
  renderLocalPanel, renderWithAttribution, sanitizeLegacyPanel, selectRemotePanel, startServerFallback, unavailablePanel } from "../attribution.js"
import { applyAttribution, buildStatsModel, plotEntries, renderStatsRows, renderMini, renderMiniRows, renderChart } from "../shared.js"
import { scanReport } from "../report.js"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { historyFile } from "../shared.js"

const req = (id, time, cost = 1, parts = []) => ({ id, type: "assistant", cost,
  time: { created: time, completed: time + 1 },
  tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, parts })
const call = (child, start, end, status = "completed") => ({ type: "tool", tool: "task",
  state: { status, metadata: { sessionID: child }, time: { start, ...(end == null ? {} : { end }) } } })
// A background invocation: the tool call completes immediately, but its
// metadata says the child is still running and the child session continues.
const backgroundCall = (child, start, end) => ({ type: "tool", name: "subagent",
  time: { ran: start, completed: end },
  state: { status: "completed", metadata: { sessionID: child, status: "running" } } })
const record = (id, cost, owner, ancestors = []) => ({ id, cost, owner, ancestors, tin: 0, tout: 0, usageKnown: true })
const client = (sessions, messages) => ({
  session: { list: async ({ parentID }) => ({ data: sessions.filter((s) => s.parentID === parentID) }) },
  message: { list: async ({ sessionID }) => ({ data: messages[sessionID] ?? [] }) },
})
const snapshot = (c, now = 1000) => collectAttribution(c, "root", now)

test("direct, nested and sequential resumed children attribute to the responsible request", async () => {
  const c = client([{ id: "child", parentID: "root" }, { id: "nested", parentID: "child" }], {
    root: [req("p1", 1, 2, [call("child", 10, 30)]), req("p2", 40, 3, [call("child", 50, 80)])],
    child: [req("c1", 12, 4, [call("nested", 15, 25)]), req("c2", 55, 5)],
    nested: [req("n", 20, 6)],
  })
  const s = await snapshot(c)
  assert.equal(s.complete, true); assert.equal(s.cost, 15); assert.equal(s.unattributed, 0)
  assert.deepEqual(s.byRequest, [{ id: "p1", cost: 10 }, { id: "p2", cost: 5 }])
  const model = buildStatsModel([req("p1", 1, 2), req("p2", 40, 3)])
  assert.equal(applyAttribution(model, s), true)
  assert.deepEqual(model.requests.map((r) => [r.cost, r.subagentCost, r.totalCost, r.cumCost, r.cumTotalCost]),
    [[2, 10, 12, 2, 12], [3, 5, 8, 5, 20]])
  const tasks = plotEntries(model, "tasks")
  assert.equal(tasks[0].totalCost, 20); assert.equal(tasks[0].cumTotalCost, 20)
})

test("child agents ride on records; the dominant child agent registers per request", async () => {
  const child = [
    { ...req("c1", 12, 4), agent: "explore" },
    { ...req("c2", 15, 2), agent: " build " },
    // The {info}-wrapped shape keeps the whole message, agent included,
    // under info.
    { info: { id: "c3", role: "assistant", agent: "review", cost: 3,
      time: { created: 55, completed: 56 },
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } } },
    req("c4", 60, 1), // no agent reported: the record omits the field
  ]
  const c = client([{ id: "child", parentID: "root" }], {
    root: [req("p1", 1, 2, [call("child", 10, 30)]), req("p2", 40, 3, [call("child", 50, 80)])],
    child,
  })
  const s = await snapshot(c)
  assert.equal(s.complete, true)
  assert.deepEqual(s.records.map((r) => [r.id, r.agent]),
    [["c1", "explore"], ["c2", "build"], ["c3", "review"], ["c4", undefined]])
  assert.equal(Object.hasOwn(s.records.find((r) => r.id === "c4"), "agent"), false)
  // p1: explore 4 beats build 2; p2: review 3 (the agent-less record adds
  // no candidate).  Both parent requests use the same agent.
  const model = buildStatsModel([
    { ...req("p1", 1, 2), agent: "general" },
    { ...req("p2", 40, 3), agent: "general" },
  ])
  assert.equal(applyAttribution(model, s), true)
  assert.deepEqual(model.requests.map((r) => [r.subagentAgent, r.subagentAgentSlot]),
    [["explore", 1], ["review", 3]])
  // Every attributable child agent registers on first sight (explore, then
  // build, then review); only the dominant ones increment their count.
  assert.deepEqual(model.agents, [
    { agent: "general", slot: 0, requests: 2 },
    { agent: "explore", slot: 1, requests: 1 },
    { agent: "build", slot: 2, requests: 0 },
    { agent: "review", slot: 3, requests: 1 },
  ])
})

test("applyAttribution accepts older agent-less records, initializes agents and breaks ties later-seen", () => {
  const legacy = { complete: true, count: 2, cost: 4, tin: 0, tout: 0, unattributed: 0,
    byRequest: [{ id: "p1", cost: 4 }],
    records: [record("c1", 2, "p1"), record("c2", 2, "p1")] }
  const model = buildStatsModel([{ ...req("p1", 1, 2), agent: "general" }])
  assert.equal(applyAttribution(model, legacy), true)
  assert.equal(model.requests[0].subagentCost, 4)
  assert.equal(model.requests[0].subagentAgent, null)
  assert.equal(model.requests[0].subagentAgentSlot, null)
  assert.deepEqual(model.agents, [{ agent: "general", slot: 0, requests: 1 }])
  // Equal cost -> the later-seen record's agent wins.
  const tied = { ...legacy, records: [
    { ...record("c1", 2, "p1"), agent: "explore" },
    { ...record("c2", 2, "p1"), agent: "review" },
  ] }
  assert.equal(applyAttribution(model, tied), true)
  assert.equal(model.requests[0].subagentAgent, "review")
  assert.equal(model.requests[0].subagentAgentSlot, 2)
  // A model built without `agents` still gains the child agents, once.
  const bare = { requests: [{ id: "p1", cost: 2, cumCost: 2 }] }
  assert.equal(applyAttribution(bare, tied), true)
  assert.deepEqual(bare.agents.map((a) => [a.agent, a.slot]),
    [["explore", 0], ["review", 1]])
  applyAttribution(bare, tied)
  assert.equal(bare.agents.length, 2) // registration is idempotent
  assert.equal(bare.requests[0].subagentAgentSlot, 1)
})

test("applyAttribution: an 'unknown' child agent is absent but keeps its cost", () => {
  const model = buildStatsModel([{ ...req("p1", 1, 2), agent: "general" }])
  const s = { complete: true, count: 1, cost: 3, tin: 0, tout: 0, unattributed: 0,
    byRequest: [{ id: "p1", cost: 3 }],
    records: [{ ...record("c", 3, "p1"), agent: " Unknown " }] }
  assert.equal(applyAttribution(model, s), true)
  assert.equal(model.requests[0].subagentCost, 3)
  assert.equal(model.requests[0].subagentAgent, null)
  assert.equal(model.requests[0].subagentAgentSlot, null)
  assert.deepEqual(model.requests[0].subagentAgentCosts, [])
  // "unknown" never reaches the agent legend.
  assert.deepEqual(model.agents, [{ agent: "general", slot: 0, requests: 1 }])
})

test("plotEntries: a task sums the full child-agent breakdown per request", () => {
  const model = buildStatsModel([
    { id: "u", type: "user", text: "x", time: { created: 1 } },
    { ...req("p1", 2, 1), agent: "general" },
    { ...req("p2", 4, 1), agent: "general" },
  ])
  const s = { complete: true, count: 3, cost: 16, tin: 0, tout: 0, unattributed: 0, byRequest: [],
    records: [
      { ...record("a", 6, "p1"), agent: "A" },
      { ...record("b", 5, "p1"), agent: "B" },
      { ...record("c", 5, "p2"), agent: "B" },
    ] }
  assert.equal(applyAttribution(model, s), true)
  // p1's own winner is A (6 > 5), but across the whole task B has 10 > 6:
  // the task winner must come from the summed breakdown, not the winners.
  assert.equal(model.requests[0].subagentAgent, "A")
  assert.equal(plotEntries(model, "tasks")[0].subagentAgent, "B")
  assert.equal(plotEntries(model, "tasks")[0].subagentAgentSlot,
    model.agents.find((a) => a.agent === "B").slot)
})

test("plotEntries: task ties follow the request's later-seen child, then the later request", () => {
  // Single-request task with equal child costs: the task must pick exactly
  // the request's dominant slot — the later-seen child (B).
  const model = buildStatsModel([{ ...req("p", 1, 1), agent: "parent" }])
  const tie = { complete: true, count: 2, cost: 2, tin: 0, tout: 0, unattributed: 0, byRequest: [],
    records: [
      { ...record("c1", 1, "p"), agent: "A" },
      { ...record("c2", 1, "p"), agent: "B" },
    ] }
  assert.equal(applyAttribution(model, tie), true)
  assert.equal(model.requests[0].subagentAgent, "B")
  const task = plotEntries(model, "tasks")[0]
  assert.equal(task.subagentAgent, "B")
  assert.equal(task.subagentAgentSlot, model.requests[0].subagentAgentSlot)
  // Multi-request tie: equal totals in different requests -> the later
  // request's child wins.
  const multi = buildStatsModel([
    { id: "u", type: "user", text: "x", time: { created: 0 } },
    { ...req("p1", 1, 1), agent: "parent" },
    { ...req("p2", 3, 1), agent: "parent" },
  ])
  const spread = { complete: true, count: 2, cost: 6, tin: 0, tout: 0, unattributed: 0, byRequest: [],
    records: [
      { ...record("c1", 3, "p1"), agent: "A" },
      { ...record("c2", 3, "p2"), agent: "B" },
    ] }
  assert.equal(applyAttribution(multi, spread), true)
  assert.equal(plotEntries(multi, "tasks")[0].subagentAgent, "B")
})

test("plotEntries: a task takes its dominant child agent by summed child cost", () => {
  const messages = [
    { id: "u1", type: "user", text: "one", time: { created: 0 } },
    { ...req("p1", 1, 1), agent: "general" },
    { ...req("p2", 2, 1), agent: "general" },
    { id: "u2", type: "user", text: "two", time: { created: 10 } },
    { ...req("p3", 11, 1), agent: "general" },
  ]
  const model = buildStatsModel(messages)
  assert.deepEqual(model.requests.map((r) => r.task), [1, 1, 2])
  const s = { complete: true, count: 2, cost: 6, tin: 0, tout: 0, unattributed: 0,
    byRequest: [{ id: "p1", cost: 1 }, { id: "p2", cost: 5 }],
    records: [
      { ...record("c1", 1, "p1"), agent: "explore" },
      { ...record("c2", 5, "p2"), agent: "review" },
    ] }
  assert.equal(applyAttribution(model, s), true)
  const tasks = plotEntries(model, "tasks")
  // Task 1: review's 5 beats explore's 1 even though explore is earlier.
  assert.deepEqual([tasks[0].subagentAgent, tasks[0].subagentAgentSlot, tasks[0].subagentCost],
    ["review", 2, 6])
  // Task 2 has no child spend at all: the last request's null value stands.
  assert.deepEqual([tasks[1].subagentAgent, tasks[1].subagentAgentSlot, tasks[1].subagentCost],
    [null, null, 0])
})

test("background launches attribute resumed work on request and task axes in both views", async () => {
  const messages = [
    { id: "u1", type: "user", text: "first", time: { created: 0 } },
    req("p1", 1, 1, [backgroundCall("child", 10, 11)]),
    { id: "u2", type: "user", text: "second", time: { created: 39 } },
    req("p2", 40, 1, [backgroundCall("child", 40, 41)]),
  ]
  const c = client([{ id: "child", parentID: "root" }], {
    root: messages,
    // The child keeps working after each tool call returned; each completed
    // turn ends with a recorded idle marker, which separates the launches.
    child: [req("c1", 20, 2), req("c2", 30, 3), { id: "turn-1", type: "idle", time: { created: 35 } },
      req("c3", 50, 4), { id: "turn-2", type: "idle", time: { created: 60 } }],
  })
  const s = await snapshot(c)
  assert.equal(s.complete, true)
  assert.equal(s.cost, 9)
  assert.equal(s.unattributed, 0)
  assert.deepEqual(s.byRequest, [{ id: "p1", cost: 5 }, { id: "p2", cost: 4 }])
  const model = buildStatsModel(messages)
  assert.equal(applyAttribution(model, s), true)
  assert.deepEqual(model.requests.map((r) => [r.task, r.cost, r.subagentCost, r.totalCost, r.cumCost, r.cumTotalCost]),
    [[1, 1, 5, 6, 1, 6], [2, 1, 4, 5, 2, 11]])
  for (const xAxis of ["requests", "tasks"]) {
    // Each task owns one request, so both axes carry the same child spend.
    assert.deepEqual(plotEntries(model, xAxis).map((e) => [e.cost, e.subagentCost, e.totalCost, e.cumTotalCost]),
      [[1, 5, 6, 6], [1, 4, 5, 11]])
    for (const costMode of ["per-request", "cumulative"]) {
      for (const costDisplay of ["combined", "separate", "hidden"]) {
        const opts = { xAxis, costMode, costDisplay }
        const titles = renderStatsRows(model, 60, 40, 1000, opts)
          .filter((r) => r.kind === "title").map((r) => r.text)
        if (costDisplay === "combined") {
          const costTitle = titles.find((t) => t.includes("cost per") || t.includes("cumulative cost"))
          assert.ok(costTitle.includes("$11.00 total"))
        } else if (costDisplay === "separate") {
          assert.ok(titles.some((t) => t.includes("subagent cost") && t.includes("$9.00")))
        } else {
          assert.ok(titles.some((t) => t.includes("$2.00 main")))
          assert.ok(!titles.some((t) => t.includes("subagent cost")))
        }
        // The sidebar repeats the same series and value mode.
        const tips = renderMiniRows(model, 40, opts).flatMap((r) => r.tips ?? [])
        const prefix = xAxis === "tasks" ? "task " : ""
        const expected = costDisplay === "combined"
          ? costMode === "cumulative" ? ["#1 $6.00", "#2 $11.00"] : ["#1 $6.00", "#2 $5.00"]
          : costDisplay === "separate"
            ? costMode === "cumulative" ? ["#1 $5.00", "#2 $9.00"] : ["#1 $5.00", "#2 $4.00"]
            : costMode === "cumulative" ? ["#1 $1.00", "#2 $2.00"] : ["#1 $1.00", "#2 $1.00"]
        for (const tip of expected.map((t) => prefix + t))
          assert.ok(tips.includes(tip), `${costDisplay}/${costMode}/${xAxis}: ${tip}`)
      }
    }
  }
})

test("a foreground invocation cannot truncate an open background window", async () => {
  const c = client([{ id: "child", parentID: "root" }], {
    root: [req("p1", 1, 1, [backgroundCall("child", 10, 11)]), req("p2", 19, 1, [call("child", 20, 30)])],
    child: [req("c", 25, 2)],
  })
  const s = await snapshot(c)
  assert.equal(s.unattributed, 2); assert.deepEqual(s.byRequest, [])
})

test("a launch after the snapshot cannot bound an open background window", async () => {
  const c = client([{ id: "child", parentID: "root" }], {
    root: [req("p1", 1, 1, [backgroundCall("child", 10, 11)]), req("p2", 2000, 1, [backgroundCall("child", 2000, 2001)])],
    child: [req("c", 1500, 2)],
  })
  const s = await snapshot(c)
  assert.equal(s.unattributed, 2); assert.deepEqual(s.byRequest, [])
})

test("a background turn is bounded by its own idle marker, not the next launch", async () => {
  const c = client([{ id: "child", parentID: "root" }], {
    root: [req("p1", 1, 1, [backgroundCall("child", 10, 11)]), req("p2", 40, 1, [backgroundCall("child", 40, 41)])],
    child: [req("c1", 20, 2), { id: "i1", type: "idle", time: { created: 25 } },
      req("c2", 50, 3), { id: "i2", type: "idle", time: { created: 60 } }],
  })
  const s = await snapshot(c)
  assert.equal(s.unattributed, 0)
  assert.deepEqual(s.byRequest, [{ id: "p1", cost: 2 }, { id: "p2", cost: 3 }])
})

test("follow-ups sharing one background turn leave only pre-join work attributable", async () => {
  const c = client([{ id: "child", parentID: "root" }], {
    root: [req("p1", 1, 1, [backgroundCall("child", 10, 11)]), req("p2", 19, 1, [backgroundCall("child", 20, 21)])],
    child: [req("early", 15, 2), req("joined", 25, 3)],
  })
  const s = await snapshot(c)
  assert.equal(s.cost, 5); assert.equal(s.unattributed, 3)
  assert.deepEqual(s.byRequest, [{ id: "p1", cost: 2 }])
})

test("an idle marker after both launches does not retroactively split their turn", async () => {
  const c = client([{ id: "child", parentID: "root" }], {
    root: [req("p1", 1, 1, [backgroundCall("child", 10, 11)]), req("p2", 19, 1, [backgroundCall("child", 20, 21)])],
    child: [req("early", 15, 2), req("joined", 22, 3), { id: "i", type: "idle", time: { created: 25 } }],
  })
  const s = await snapshot(c)
  assert.equal(s.unattributed, 3)
  assert.deepEqual(s.byRequest, [{ id: "p1", cost: 2 }])
})

test("foreground overlap inside a closed background turn stays unattributed", async () => {
  const c = client([{ id: "child", parentID: "root" }], {
    root: [req("p1", 1, 1, [backgroundCall("child", 10, 11)]), req("p2", 19, 1, [call("child", 20, 30)])],
    child: [req("c", 25, 2), { id: "i", type: "idle", time: { created: 35 } }],
  })
  const s = await snapshot(c)
  assert.equal(s.unattributed, 2); assert.deepEqual(s.byRequest, [])
})

test("two resumed turns separated by idle attribute independently", async () => {
  const c = client([{ id: "child", parentID: "root" }], {
    root: [req("p1", 1, 1, [backgroundCall("child", 10, 11)]), req("p2", 30, 1, [backgroundCall("child", 30, 31)])],
    child: [req("c1", 15, 2), { id: "i1", type: "idle", time: { created: 20 } },
      req("c2", 35, 3), { id: "i2", type: "idle", time: { created: 40 } }],
  })
  const s = await snapshot(c)
  assert.equal(s.unattributed, 0)
  assert.deepEqual(s.byRequest, [{ id: "p1", cost: 2 }, { id: "p2", cost: 3 }])
})

test("a completion notice is not a turn boundary", async () => {
  const notice = { id: "notice", type: "synthetic", time: { created: 15 },
    metadata: { source: "subagent", childID: "child", state: "completed" } }
  const c = client([{ id: "child", parentID: "root" }], {
    root: [req("p1", 1, 1, [backgroundCall("child", 10, 11)]), notice, req("p2", 19, 1, [backgroundCall("child", 20, 21)])],
    child: [req("c", 25, 2)],
  })
  const s = await snapshot(c)
  assert.equal(s.unattributed, 2); assert.deepEqual(s.byRequest, [])
})

test("invalid idle markers leave the affected child unattributed", async (t) => {
  const cases = [
    ["missing time", [req("c", 15, 2), { id: "i", type: "idle" }]],
    ["future time", [req("c", 15, 2), { id: "i", type: "idle", time: { created: 2000 } }]],
    ["non-monotonic time", [req("c", 20, 2), { id: "i", type: "idle", time: { created: 15 } }]],
    ["conflicting duplicate", [req("c", 15, 2), { id: "i", type: "idle", time: { created: 20 } },
      { id: "i", type: "idle", time: { created: 25 } }]],
    ["duplicate marker times", [req("c", 15, 2), { id: "i1", type: "idle", time: { created: 20 } },
      { id: "i2", type: "idle", time: { created: 20 } }]],
    ["launch on the marker instant", [req("c", 15, 2), { id: "i", type: "idle", time: { created: 10 } }]],
  ]
  for (const [name, child] of cases) {
    await t.test(name, async () => {
      const c = client([{ id: "child", parentID: "root" }], {
        root: [req("p", 1, 1, [backgroundCall("child", 10, 11)])], child,
      })
      const s = await snapshot(c)
      assert.equal(s.cost, 2); assert.equal(s.unattributed, 2); assert.deepEqual(s.byRequest, [])
    })
  }
  const repeated = client([{ id: "child", parentID: "root" }], {
    root: [req("p", 1, 1, [backgroundCall("child", 10, 11)])],
    child: [req("c", 15, 2), { id: "i", type: "idle", time: { created: 20 } },
      { id: "i", type: "idle", time: { created: 20 } }],
  })
  const s = await snapshot(repeated)
  assert.equal(s.unattributed, 0); assert.deepEqual(s.byRequest, [{ id: "p", cost: 2 }])

  const inherited = client([{ id: "child", parentID: "root" }], {
    root: [{ id: "shared-marker", type: "idle", time: { created: 5 } },
      req("p", 1, 1, [backgroundCall("child", 10, 11)])],
    child: [req("c", 15, 2), { id: "shared-marker", type: "idle", time: { created: 20 } }],
  })
  const fork = await snapshot(inherited)
  assert.equal(fork.unattributed, 2); assert.deepEqual(fork.byRequest, [])
})

test("a shared parent turn leaves its descendants unattributed", async () => {
  const c = client([{ id: "child", parentID: "root" }, { id: "nested", parentID: "child" }], {
    root: [req("p1", 1, 1, [backgroundCall("child", 10, 11)]), req("p2", 19, 1, [backgroundCall("child", 20, 21)])],
    child: [req("c", 25, 2, [backgroundCall("nested", 26, 27)])],
    nested: [req("d", 30, 3)],
  })
  const s = await snapshot(c)
  assert.equal(s.cost, 5); assert.equal(s.unattributed, 5); assert.deepEqual(s.byRequest, [])
})

test("descendants beyond an ancestor idle stay unattributed", async () => {
  const c = client([{ id: "child", parentID: "root" }, { id: "nested", parentID: "child" }], {
    root: [req("p", 1, 1, [backgroundCall("child", 10, 11)])],
    child: [req("c", 15, 2, [backgroundCall("nested", 16, 17)]), { id: "i", type: "idle", time: { created: 20 } }],
    nested: [req("d", 25, 3)],
  })
  const s = await snapshot(c)
  // The child turn ended at its idle marker, so work launched inside it but
  // finishing later is outside every ancestor window: counted, not attributed.
  assert.equal(s.unattributed, 3); assert.deepEqual(s.byRequest, [{ id: "p", cost: 2 }])
})

test("reviewer round-2 regressions: turn ownership, ties and manual resumes", async (t) => {
  const tree = [{ id: "c", parentID: "root" }, { id: "d", parentID: "c" }]
  const cases = [
    ["ancestor idle", { root: [req("p", 1, 1, [backgroundCall("c", 10, 11)])],
      c: [req("a", 15, 2, [backgroundCall("d", 16, 17)]), { id: "i", type: "idle", time: { created: 20 } }],
      d: [req("b", 25, 3)] }, tree, 3],
    ["ancestor overlap", { root: [req("p1", 1, 1, [backgroundCall("c", 10, 11)]),
      req("p2", 18, 1, [backgroundCall("c", 20, 21)])],
      c: [req("a", 15, 2, [backgroundCall("d", 16, 17)]), { id: "i", type: "idle", time: { created: 40 } }],
      d: [req("b", 25, 3)] }, tree, 3],
    ["tied start", { root: [req("p", 1, 1, [backgroundCall("c", 10, 11)])],
      c: [req("a", 10, 2), { id: "i", type: "idle", time: { created: 20 } }] }, tree.slice(0, 1), 2],
    ["manual turn", { root: [req("p0", 0, 1, [backgroundCall("c", 1, 2)]),
      req("p1", 9, 1, [backgroundCall("c", 10, 11)])],
      c: [req("a", 2, 1), { id: "i0", type: "idle", time: { created: 5 } },
        { id: "u", type: "user", text: "continue", time: { created: 6 } },
        req("b", 7, 1), req("z", 15, 2), { id: "i1", type: "idle", time: { created: 20 } }] },
      tree.slice(0, 1), 3],
  ]
  for (const [name, messages, sessions, want] of cases) {
    await t.test(name, async () => {
      const s = await snapshot(client(sessions, messages))
      assert.equal(s.unattributed, want)
    })
  }
  const idleBound = await snapshot(client(tree, {
    root: [req("p", 1, 1, [backgroundCall("c", 10, 11)])],
    c: [req("a", 15, 2, [backgroundCall("d", 16, 17)]), { id: "i", type: "idle", time: { created: 20 } }],
    d: [req("b", 25, 3)],
  }))
  assert.deepEqual(idleBound.byRequest, [{ id: "p", cost: 2 }])
  const manual = await snapshot(client(tree.slice(0, 1), {
    root: [req("p0", 0, 1, [backgroundCall("c", 1, 2)]), req("p1", 9, 1, [backgroundCall("c", 10, 11)])],
    c: [req("a", 2, 1), { id: "i0", type: "idle", time: { created: 5 } },
      { id: "u", type: "user", text: "continue", time: { created: 6 } },
      req("b", 7, 1), req("z", 15, 2), { id: "i1", type: "idle", time: { created: 20 } }],
  }))
  assert.deepEqual(manual.byRequest, [{ id: "p0", cost: 1 }])
})


test("overlap, missing times and background work outside a completed invocation stay unattributed", async () => {
  const c = client([{ id: "c", parentID: "root" }], {
    root: [req("p", 1, 1, [call("c", 10, 30), call("c", 20, 40)])],
    c: [req("overlap", 25, 2), req("background", 50, 3), { ...req("missing", 0, 4), time: {} }],
  })
  const s = await snapshot(c)
  assert.equal(s.cost, 9); assert.equal(s.unattributed, 9); assert.deepEqual(s.byRequest, [])
})

test("running invocation is attributed only while its window is unambiguous", async () => {
  const c = client([{ id: "c", parentID: "root" }], {
    root: [req("p", 1, 1, [call("c", 10, null, "running")])], c: [req("a", 20, 2), req("future", 1001, 3)],
  })
  const s = await snapshot(c)
  assert.equal(s.unattributed, 3); assert.deepEqual(s.byRequest, [{ id: "p", cost: 2 }])
})

test("duplicate IDs across sessions count once but cannot be assigned to either", async () => {
  const c = client([{ id: "a", parentID: "root" }, { id: "b", parentID: "root" }], {
    root: [req("p", 1, 1, [call("a", 10, 30), call("b", 10, 30)])],
    a: [req("same", 20, 2), req("p", 1, 1)], b: [req("same", 20, 2)],
  })
  const s = await snapshot(c)
  assert.equal(s.cost, 2); assert.equal(s.unattributed, 2); assert.deepEqual(s.byRequest, [])
})

test("failed or repeated pages mark the snapshot incomplete, with observed spend unattributed", async () => {
  const c = client([{ id: "c", parentID: "root" }], {
    root: [req("p", 1, 1, [call("c", 10, 30)])], c: [req("x", 20, 4)],
  })
  c.message.list = async ({ sessionID, cursor }) => sessionID === "root"
    ? { data: [req("p", 1, 1, [call("c", 10, 30)])] }
    : { data: [req("x", 20, 4)], cursor: { next: "repeat" } }
  const s = await snapshot(c)
  assert.equal(s.complete, false); assert.equal(s.cost, 4); assert.equal(s.unattributed, 4)
  assert.deepEqual(s.byRequest, [])
  const failed = await snapshot({ session: { list: async () => { throw Error("gone") } }, message: c.message })
  assert.equal(failed, null)
})

test("failed snapshots are retried and completed snapshots refresh after expiry", async () => {
  let attempts = 0
  const c = client([], { root: [req("p", 1)] })
  c.session.list = async () => { attempts++; if (attempts === 1) throw Error("gone"); return { data: [] } }
  const get = attributionCache(c, 0)
  assert.equal((await get("root")).complete, true) // session-only fallback found no children
  assert.equal((await get("root")).complete, true)
  await get("root"); assert.equal(attempts, 4)
})

test("pagination, partial child fetches, and missing usage cannot produce false completeness", async () => {
  const c = client([{ id: "c", parentID: "root" }], {
    root: [req("p", 1, 1, [call("c", 10, 50)])], c: [req("x", 20, 2)],
  })
  c.message.list = async ({ sessionID, cursor }) => {
    if (sessionID === "root") return cursor ? { data: [] } : { data: [req("p", 1, 1, [call("c", 10, 50)])], cursor: { next: "page2" } }
    if (cursor) throw Error("partial")
    return { data: [req("x", 20, 2)], cursor: { next: "page2" } }
  }
  const s = await snapshot(c)
  assert.equal(s.complete, false); assert.equal(s.cost, 2); assert.equal(s.unattributed, 2)
  const missing = client([{ id: "c", parentID: "root" }], {
    root: [req("p", 1, 1, [call("c", 10, 50)])], c: [{ ...req("x", 20, 2), tokens: undefined }],
  })
  assert.equal((await snapshot(missing)).usageComplete, false)
})

test("no children preserve the original panel; missing request IDs remain unattributed", async () => {
  const messages = [req("p", 1, 1)]
  const before = buildStatsModel(messages), after = buildStatsModel(messages)
  const empty = await snapshot(client([], { root: messages }))
  assert.equal(empty.complete, true); assert.equal(empty.count, 0)
  applyAttribution(after, empty)
  assert.deepEqual(renderStatsRows(after, 100, 40), renderStatsRows(before, 100, 40))
  applyAttribution(after, { complete: true, count: 1, cost: 2, tin: 0, tout: 0, unattributed: 0,
    byRequest: [{ id: "absent", cost: 2 }], records: [record("c", 2, "absent")] })
  assert.equal(after.subagents.unattributed, 2)
  assert.ok(renderStatsRows(after, 100, 40).some((r) => r.text.includes("unattributed")))
})

test("stack bars distinguish the main and child using opposite dot columns", () => {
  const chart = renderChart([4], { width: 20, height: 2, stackMain: [2], display: {} })
  const glyphs = chart.rows.map((r) => r.text).join("")
  // Full lower rows are left-only and upper rows right-only.
  assert.ok(glyphs.includes("⡇")); assert.ok(glyphs.includes("⢸"))
})

test("cost display modes survive task grouping, cumulative mode, zoom and folding", async () => {
  const messages = Array.from({ length: 80 }, (_, i) => req(`p${i}`, i * 10, 1))
  const model = buildStatsModel(messages)
  applyAttribution(model, { complete: true, count: 1, cost: 160, tin: 1, tout: 1, unattributed: 0,
    byRequest: messages.map((m) => ({ id: m.id, cost: 2 })),
    records: messages.map((m) => record(`child-${m.id}`, 2, m.id)) })
  for (const xAxis of ["tasks", "requests"]) for (const costMode of ["cumulative", "request"]) {
    for (const costDisplay of ["combined", "separate", "hidden"]) {
      const rows = renderStatsRows(model, 36, 40, 1000, { xAxis, costMode, zoom: 1, focus: 0, costDisplay })
      // No split braille series or legend in any mode.
      assert.ok(!rows.some((r) => r.text.includes("⡇ main · ⢸ subagents")))
      assert.ok(!rows.some((r) => r.kind === "cost-legend"))
      const titles = rows.filter((r) => r.kind === "title")
      assert.ok(titles.length >= 1)
      assert.ok(rows.some((r) => r.kind === "chart" && r.parts.some((p) => /[⣿⢸⡇]/.test(p.text))))
      // Without focus the sixth (separate) chart must also be present.
      const all = renderStatsRows(model, 36, 40, 1000, { xAxis, costMode, zoom: 1, costDisplay })
      assert.equal(all.filter((r) => r.kind === "title").length, costDisplay === "separate" ? 6 : 5)
      if (costDisplay === "separate")
        assert.ok(all.some((r) => r.kind === "title" && r.text.includes("subagent cost")))
    }
  }
})

test("all-session report counts parent and child independently, not the panel attribution", async () => {
  const c = client([{ id: "c", parentID: "root" }], { root: [req("p", 1, 2)], c: [req("c1", 20, 4)] })
  c.session.list = async () => ({ data: [{ id: "root" }, { id: "c", parentID: "root" }] })
  const report = await scanReport(c)
  assert.equal(report.requests.overall.count, 2)
  assert.equal(report.requests.overall.metrics.cost.sum, 6)
})

test("older RPC callers get a safe incomplete count without guessed session costs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sstats-test-")), sid = `test-${process.pid}-${Date.now()}`
  const oldConfig = process.env.XDG_CONFIG_HOME, oldState = process.env.XDG_STATE_HOME
  process.env.XDG_CONFIG_HOME = dir; process.env.XDG_STATE_HOME = dir
  try {
    const plugin = (await import("../index.js")).default
    let handlers
    plugin.setup({ rpc: { register: (_contract, impl) => { handlers = impl; return {} } }, session: {
      context: async () => [req("p", 1, 1)],
      list: async ({ parentID }) => ({ data: parentID === sid ? [{ id: "child", parentID: sid, cost: 99 }] : [] }),
    } })
    const result = await handlers.render({ sessionID: sid, width: 100, height: 40 }, { error: (c) => Error(c) })
    assert.equal(result.subagents.count, 1); assert.equal(result.subagents.cost, 0)
    assert.equal(result.subagents.complete, false); assert.equal(result.totalCost, 1)
    assert.ok(result.rows.some((r) => r.text.includes("incomplete")))
    const missing = await collectAttribution({ session: { list() {} } }, sid)
    assert.equal(missing, null)
    const sent = []
    const fallback = await renderWithAttribution({ render: async (input) => {
      sent.push(input); return handlers.render(input, { error: (c) => Error(c) })
    } }, { sessionID: sid, width: 100, height: 40 }, missing)
    assert.equal(fallback.subagents.count, 1)
    assert.equal(Object.hasOwn(sent[0], "attribution"), false)
    for (const c of [
      { session: { list: async () => { throw Error("unsupported") } }, message: { list: async () => ({ data: [] }) } },
      { session: { list: async () => ({ data: [] }) }, message: { list: async () => { throw Error("unsupported") } } },
    ]) {
      const unavailable = await collectAttribution(c, sid)
      assert.equal(unavailable, null)
      const out = await renderWithAttribution({ render: (input) => handlers.render(input, { error: (code) => Error(code) }) },
        { sessionID: sid, width: 100, height: 40 }, unavailable)
      assert.equal(out.subagents.count, 1)
    }
    let slowHandlers, listCalls = 0
    plugin.setup({ rpc: { register: (_contract, impl) => { slowHandlers = impl; return {} } }, session: {
      context: async () => [req("p", 1, 1)], list: () => { listCalls++; return new Promise(() => {}) },
    } })
    const slow = await slowHandlers.render({ sessionID: sid, width: 36, height: 40 }, { error: (c) => Error(c) })
    assert.equal(slow.subagents.countComplete, false)
    assert.ok(slow.rows.some((r) => r.text.includes("incomplete")))
    assert.ok(slow.rows.some((r) => r.text === "child cost · unavailable"))
    await slowHandlers.render({ sessionID: sid, width: 36, height: 40 }, { error: (c) => Error(c) })
    assert.equal(listCalls, 2)
  } finally {
    rmSync(historyFile(sid), { force: true }); rmSync(dir, { recursive: true, force: true })
    if (oldConfig === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = oldConfig
    if (oldState === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = oldState
  }
})

test("mini returns parent IDs and applies the TUI attribution snapshot", async () => {
  const sid = `mini-${process.pid}-${Date.now()}`
  try {
    let handlers
    const plugin = (await import("../index.js")).default
    plugin.setup({ rpc: { register: (_c, h) => { handlers = h; return {} } }, session: {
      context: async () => [req("p", 1, 1)],
      list: async () => ({ data: [] }),
    } })
    const snap = { complete: true, count: 1, cost: 2, tin: 0, tout: 0, unattributed: 0,
      byRequest: [{ id: "p", cost: 2 }], records: [record("c", 2, "root")] }
    const mini = await handlers.mini({ sessionID: sid, width: 36, attribution: snap }, { error: (c) => Error(c) })
    assert.deepEqual(mini.parentIDs, ["p"])
    assert.equal(mini.cost, 1); assert.equal(mini.subagents.cost, 2); assert.equal(mini.totalCost, 3)
  } finally {
    rmSync(historyFile(sid), { force: true })
  }
})

test("stack proportions are linear despite the sharpening setting", () => {
  const chart = renderChart([100], { width: 36, height: 4, stackMain: [25], display: { sharpen: 0.5 } })
  const glyphs = chart.rows.slice(0, 4).map((r) => r.text.at(-1))
  assert.deepEqual(glyphs, ["⢸", "⢸", "⢸", "⡇"])
})

test("dense request task boundaries cannot overwrite stacked bars", () => {
  const values = Array(100).fill(100)
  const chart = renderChart(values, { width: 36, height: 4, stackMain: values.map(() => 25),
    tasks: values.map((_, i) => i + 1), display: {} })
  assert.match(chart.rows[4].text, /⡇/)
})

test("narrow panels retain both component labels and the unattributed amount", () => {
  const model = buildStatsModel([req("p", 1, 1)])
  applyAttribution(model, { complete: true, usageComplete: true, count: 123456, cost: 3,
    tin: 0, tout: 0, unattributed: 1, byRequest: [{ id: "p", cost: 2 }],
    records: [record("c1", 2, "p"), record("c2", 1, "")] })
  const rows = renderStatsRows(model, 36, 40, 1000)
  // Combined default: one total series, no split-cell legend, and an
  // explicit lower-bound marker while some child spend is unattributed.
  assert.ok(!rows.some((r) => r.text.includes("⡇ main · ⢸ subagents")))
  assert.ok(rows.some((r) => r.kind === "title" && r.text.includes("known")))
  assert.ok(rows.some((r) => r.text === "unattributed · $1.00"))
  assert.ok(rows.every((r) => r.text.length <= 36))
  // Separate mode still surfaces its own labelled chart at the min width.
  const separate = renderStatsRows(model, 36, 40, 1000, { costDisplay: "separate" })
  assert.ok(separate.some((r) => r.kind === "title" && r.text.includes("subagent cost")))
  assert.ok(separate.every((r) => r.text.length <= 36))
  // Hidden keeps child cost out of the charts but not out of the warnings.
  const hidden = renderStatsRows(model, 36, 40, 1000, { costDisplay: "hidden" })
  assert.ok(hidden.some((r) => r.kind === "title" && r.text.includes("main")))
  assert.ok(!hidden.some((r) => r.kind === "title" && r.text.includes("subagent cost")))
})

test("nested work after an ancestor invocation ends stays unattributed", async () => {
  const c = client([{ id: "c", parentID: "root" }, { id: "n", parentID: "c" }, { id: "d", parentID: "n" }], {
    root: [req("p", 1, 1, [call("c", 10, 30)])],
    c: [req("c1", 12, 2, [call("n", 15, 80)])],
    n: [req("inside", 20, 3, [call("d", 21, 90)]), req("outside", 35, 4)],
    d: [req("deep-inside", 25, 5), req("deep-outside", 40, 6)],
  })
  const s = await snapshot(c)
  assert.equal(s.cost, 20); assert.equal(s.unattributed, 10)
  assert.deepEqual(s.byRequest, [{ id: "p", cost: 10 }])
})

test("missing or partial token fields are unknown, not zero", async () => {
  for (const tokens of [undefined, {}, { input: 1, output: 2 },
    { input: 1, output: 2, reasoning: 0, cache: { read: 0 } },
    { input: 1, output: 2, reasoning: null, cache: { read: 0, write: 0 } }]) {
    const c = client([{ id: "c", parentID: "root" }], {
      root: [req("p", 1, 1, [call("c", 10, 30)])], c: [{ ...req("x", 20, 2), tokens }],
    })
    const s = await snapshot(c)
    assert.equal(s.complete, true); assert.equal(s.usageComplete, false)
    assert.deepEqual(s.byRequest, [{ id: "p", cost: 2 }])
    const model = buildStatsModel([req("p", 1, 1)])
    applyAttribution(model, s)
    assert.equal(model.requests[0].subagentCost, 2)
    const line = renderStatsRows(model, 100, 40).find((r) => r.text.startsWith("subagents ·"))
    assert.match(line.text, /tokens unavailable/)
    assert.doesNotMatch(line.text, /0 in \/ 0 out/)
  }
  const zero = client([{ id: "c", parentID: "root" }], {
    root: [req("p", 1, 1, [call("c", 10, 30)])],
    c: [{ ...req("x", 20, 2), tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }],
  })
  assert.equal((await snapshot(zero)).usageComplete, true)
})

test("later parent requests are deduplicated against child costs before totals and attribution", async () => {
  const c = client([{ id: "c", parentID: "root" }, { id: "nested", parentID: "c" }], {
    root: [req("p", 1, 1, [call("c", 10, 50)])],
    c: [req("shared", 20, 2, [call("nested", 21, 40)]), req("other", 22, 3)],
    nested: [req("descendant", 25, 4)],
  })
  const s = await snapshot(c)
  assert.equal(s.cost, 9)
  const model = buildStatsModel([req("p", 1, 1), req("shared", 20, 2)])
  assert.equal(applyAttribution(model, s), true)
  assert.equal(model.totals.cost, 3)
  assert.equal(model.subagents.cost, 7)
  assert.equal(model.requests[0].subagentCost, 3)
  assert.equal(model.subagents.unattributed, 4)
  assert.equal(model.requests[1].cumTotalCost, 6)
  const laterUser = buildStatsModel([req("p", 1, 1)])
  applyAttribution(laterUser, s, ["other"])
  assert.equal(laterUser.subagents.cost, 6)
  assert.equal(laterUser.requests[0].subagentCost, 6)
})

test("incomplete aggregate remains visible at the minimum panel width", () => {
  const model = buildStatsModel([req("p", 1, 1)])
  applyAttribution(model, { complete: false, usageComplete: false, count: 100, cost: 2,
    tin: 0, tout: 0, unattributed: 2, byRequest: [], records: [record("c", 2, "")] })
  const line = renderStatsRows(model, 36, 40).find((r) => r.text.startsWith("subagents ·"))
  assert.match(line.text, /incomplete/); assert.match(line.text, /\$2\.00/)
})

test("collection deadline and closure stop pagination and bound uncooperative requests", async () => {
  let calls = 0, observedSignal
  const client = { session: { list: async () => ({ data: [] }) }, message: { list: (_args, options) => {
    calls++; observedSignal = options.signal; return new Promise(() => {})
  } } }
  const get = attributionCache(client, 0)
  assert.equal(await collectWithin(get, "root", { timeoutMs: 10 }), null)
  assert.equal(observedSignal.aborted, true); assert.equal(calls, 1)
  await turn()
  assert.equal(await collectWithin(get, "root", { timeoutMs: 10 }), null)
  assert.equal(calls, 2) // one spare permits recovery; two stuck calls open the circuit
  assert.equal((await collectWithin(get, "root", { timeoutMs: 10 })).kind, "session-summary")
  assert.equal(calls, 2)

  const controller = new AbortController(), gate = deferred()
  let pages = 0
  const other = attributionCache({ session: { list: async () => ({ data: [] }) }, message: { list: () => {
    pages++; return gate.promise
  } } })
  const pending = collectWithin(other, "root", { signal: controller.signal, timeoutMs: 1000 })
  controller.abort()
  assert.equal(await pending, null)
  gate.resolve({ data: [req("p", 1)], cursor: { next: "next" } })
  await turn(); assert.equal(pages, 1)
})

const deferred = () => {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}
const turn = () => new Promise((resolve) => setImmediate(resolve))

test("overlapping refreshes are serialized and only the latest result is published", async () => {
  const calls = [], published = [], busy = [], gates = [deferred(), deferred()]
  const runner = latestRunner(async (args) => { calls.push(args); return gates[calls.length - 1].promise },
    (error, value, args) => { assert.equal(error, undefined); published.push([args, value]) }, (v) => busy.push(v))
  runner.request("old"); runner.request("middle"); runner.request("new")
  assert.deepEqual(calls, ["old"])
  gates[0].resolve("stale"); await turn()
  assert.deepEqual(calls, ["old", "new"]); assert.deepEqual(published, [])
  gates[1].resolve("fresh"); await turn()
  assert.deepEqual(published, [["new", "fresh"]]); assert.deepEqual(busy, [true, false])
  runner.stop()
})

test("cancelling a view discards queued work and prevents stale publication", async () => {
  const gate = deferred(), calls = [], published = []
  const runner = latestRunner(async (args) => { calls.push(args); return gate.promise },
    (_error, value) => published.push(value))
  runner.request("in-flight"); runner.request("queued"); runner.cancel()
  gate.resolve("stale"); await turn()
  assert.deepEqual(calls, ["in-flight"]); assert.deepEqual(published, [])
  runner.stop()
})

test("attribution cache coalesces concurrent scans and does not cache failures", async () => {
  const gate = deferred(), c = client([], { root: [req("p", 1)] })
  let calls = 0
  c.message.list = async () => { calls++; await gate.promise; return { data: [req("p", 1)] } }
  const get = attributionCache(c), first = get("root"), second = get("root")
  assert.equal(calls, 1)
  gate.resolve(); assert.equal((await first).complete, true); assert.equal((await second).complete, true)
  assert.equal(calls, 1)
})

test("different roots cannot race to replace the cache with an older snapshot", async () => {
  const gates = [deferred(), deferred()], calls = []
  const c = client([], {})
  c.message.list = async ({ sessionID }) => {
    calls.push(sessionID); await gates[calls.length - 1].promise
    return { data: [req(sessionID, 1)] }
  }
  const get = attributionCache(c), a = get("a"), b = get("b")
  assert.deepEqual(calls, ["a"])
  gates[0].resolve(); await turn()
  assert.deepEqual(calls, ["a", "b"])
  gates[1].resolve(); await Promise.all([a, b]); await get("b")
  assert.deepEqual(calls, ["a", "b"])
})

test("older servers rejecting attribution receive a compatible retry", async () => {
  const calls = [], rpc = { render: async (args) => {
    calls.push(args)
    if (args.attribution) throw Error("unknown input")
    return { rows: [] }
  } }
  const args = { sessionID: "root", width: 36 }
  assert.deepEqual(await renderWithAttribution(rpc, args, { complete: true }), { rows: [] })
  assert.equal(calls.length, 2); assert.deepEqual(calls[1], args)
})

test("full parent history is excluded before transmission even when the server model is compacted", async () => {
  const c = client([{ id: "c", parentID: "root" }], {
    root: [req("old", 1, 8), { id: "user-id", type: "user" }, req("p", 2, 1, [call("c", 10, 30)])],
    c: [req("old", 1, 8), req("user-id", 3, 7), req("child", 20, 2)],
  })
  const s = await snapshot(c)
  assert.deepEqual(s.records.map((r) => r.id), ["child"])
  const model = buildStatsModel([req("p", 2, 1)])
  applyAttribution(model, s)
  assert.equal(model.subagents.cost, 2)
  const missingId = client([{ id: "c", parentID: "root" }], { root: [{ ...req("x", 1), id: "" }], c: [req("x", 1)] })
  assert.equal(await snapshot(missingId), null)
})

test("partial discovery reports a visible lower bound even at narrow widths", async () => {
  const c = client([{ id: "c", parentID: "root" }], { root: [req("p", 1)], c: [] })
  c.session.list = async ({ parentID }) => parentID === "root"
    ? { data: [{ id: "c", parentID: "root" }, { bad: true }] }
    : { data: [], cursor: { next: 123 } }
  const s = await snapshot(c)
  assert.equal(s.complete, false); assert.equal(s.countComplete, false); assert.equal(s.count, 1)
  const model = buildStatsModel([req("p", 1)])
  applyAttribution(model, s)
  assert.ok(renderStatsRows(model, 36, 40).some((r) => r.text === "sessions · at least 1"))
})

test("fallback malformed listing is incomplete and session aggregates are separate estimates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sstats-test-")), sid = `fallback-${process.pid}-${Date.now()}`
  const config = process.env.XDG_CONFIG_HOME, state = process.env.XDG_STATE_HOME
  process.env.XDG_CONFIG_HOME = dir; process.env.XDG_STATE_HOME = dir
  try {
    let handlers, listCalls = 0
    const plugin = (await import("../index.js")).default
    plugin.setup({ rpc: { register: (_c, h) => { handlers = h; return {} } }, session: {
      context: async () => [req("p", 1)],
      list: async ({ parentID }) => { listCalls++; return { data: parentID === sid ? [{ id: "c", parentID: sid, cost: "9",
        tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } } }, {}] : [] } },
    } })
    const initial = await handlers.render({ sessionID: sid, width: 36, height: 40, childScanPending: true }, { error: (c) => Error(c) })
    assert.equal(listCalls, 0); assert.equal(initial.subagents.countKnown, false)
    assert.deepEqual(initial.parentIDs, ["p"])
    assert.ok(initial.rows.some((r) => r.text === "sessions · count unavailable"))
    const out = await handlers.render({ sessionID: sid, width: 36, height: 40 }, { error: (c) => Error(c) })
    assert.equal(out.subagents.countComplete, false); assert.equal(out.subagents.estimateCost, 9)
    assert.equal(out.totalCost, 1); assert.equal(out.subagents.cost, 0)
    assert.ok(out.rows.some((r) => r.text === "sessions · at least 1"))
    assert.ok(out.rows.some((r) => r.text.includes("may overlap")))
    assert.equal(out.subagents.estimateTin, 1); assert.equal(out.subagents.estimateTout, 2)
    assert.ok(out.rows.some((r) => r.text === "est. tokens · may overlap"))
    const empty = buildStatsModel([])
    empty.subagents = { count: 0, cost: 0, complete: false, countComplete: false }
    assert.ok(renderStatsRows(empty, 36, 40).some((r) => r.text === "sessions · at least 0"))
  } finally {
    rmSync(historyFile(sid), { force: true }); rmSync(dir, { recursive: true, force: true })
    if (config === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = config
    if (state === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = state
  }
})

test("ordinary rows arrive before slow background attribution; late results are ignored", async () => {
  const gate = deferred(), events = []
  const scanner = backgroundScanner(async () => { events.push("scan"); return gate.promise }, (id) => events.push(id))
  const rpc = { render: async (args) => { assert.equal(args.childScanPending, true); events.push("rows"); return { rows: [] } } }
  await renderWithAttribution(rpc, { sessionID: "a", childScanPending: true }, scanner.get("a"))
  scanner.start("a"); await turn()
  assert.deepEqual(events, ["rows", "scan"])
  scanner.start("b"); await turn()
  gate.resolve({ complete: true }); await turn()
  assert.deepEqual(events, ["rows", "scan", "scan", "b"])
  const late = deferred(), stopped = []
  const closed = backgroundScanner(() => late.promise, (id) => stopped.push(id))
  closed.start("a"); await turn(); closed.stop(); late.resolve({}); await turn()
  assert.deepEqual(stopped, []); scanner.stop()
})

test("scanner keeps its last complete snapshot while the next scan runs", async () => {
  const gate = deferred(), scanner = backgroundScanner(async () => gate.promise, () => {}, 1)
  scanner.start("a"); await turn()
  gate.resolve({ complete: true, count: 1, cost: 2 }); await turn()
  assert.deepEqual(scanner.get("a"), { complete: true, count: 1, cost: 2 })
  await new Promise((resolve) => setTimeout(resolve, 10)) // older than the 1ms TTL
  assert.deepEqual(scanner.get("a"), { complete: true, count: 1, cost: 2 })
  scanner.stop()
})

test("a healthy tree taking over 1.5 seconds completes in one background job", async () => {
  const pause = () => new Promise((resolve) => setTimeout(resolve, 400))
  const c = client([{ id: "c", parentID: "root" }], {
    root: [req("p", 1, 1, [call("c", 10, 30)])], c: [req("x", 20, 2)],
  })
  for (const api of [c.message, c.session]) {
    const list = api.list
    api.list = async (...args) => { await pause(); return list(...args) }
  }
  const begin = Date.now(), s = await attributionCache(c, 0)("root")
  assert.ok(Date.now() - begin >= 1500); assert.equal(s.complete, true); assert.equal(s.cost, 2)
})

test("a single permanently stuck API call leaves a bounded retry slot", async () => {
  let calls = 0
  const c = client([], { root: [req("p", 1)] })
  c.message.list = async () => { calls++; if (calls === 1) return new Promise(() => {}); return { data: [req("p", 1)] } }
  const get = attributionCache(c, 0, { callTimeoutMs: 10 })
  assert.equal((await get("root")).complete, true) // the session listing can still prove no children
  for (let i = 0; i < 5; i++) assert.equal((await get("root")).complete, true)
  assert.equal(calls, 6)
})

test("wrapped SDK wire messages and malformed child rows never claim complete cost", async () => {
  const wrapped = (m) => ({ info: { id: m.id, role: m.type, time: m.time, cost: m.cost, tokens: m.tokens }, parts: m.parts })
  for (const bad of [null, {}, { info: { id: "bad" }, parts: [] }, { info: { role: "assistant" }, parts: [] }]) {
    const c = client([{ id: "c", parentID: "root" }], {
      root: [wrapped(req("p", 1, 1, [call("c", 10, 30)]))],
      c: [wrapped(req("x", 20, 2)), bad],
    })
    const s = await snapshot(c)
    assert.equal(s.complete, false); assert.equal(s.cost, 2); assert.equal(s.unattributed, 2)
  }
  const c = client([{ id: "c", parentID: "root" }], {
    root: [wrapped(req("p", 1, 1, [call("c", 10, 30)]))], c: [wrapped(req("x", 20, 2))],
  })
  assert.deepEqual((await snapshot(c)).byRequest, [{ id: "p", cost: 2 }])
})

test("a failed subagent launch without a child does not invalidate the snapshot", async () => {
  // A launch can fail before creating a child session: the tool part records
  // an error state and no metadata.sessionID. It has no child spend, so it
  // must not discard the attribution of every other observed child.
  const failed = { type: "tool", name: "subagent", time: { ran: 35, completed: 36 },
    state: { status: "error", error: "launch failed", input: { agent: "x" } } }
  const c = client([{ id: "c", parentID: "root" }], {
    root: [req("p", 1, 1, [call("c", 10, 30), failed])],
    c: [req("x", 20, 2)],
  })
  const s = await snapshot(c)
  assert.equal(s.complete, true); assert.equal(s.cost, 2); assert.equal(s.unattributed, 0)
  assert.deepEqual(s.byRequest, [{ id: "p", cost: 2 }])
  // A non-error launch without a child ID is still unknown, not a failure: it
  // keeps the scan incomplete, but cannot invalidate the other children's
  // explicit invocation windows.
  const unknown = { type: "tool", tool: "task", time: { start: 35, end: 36 },
    state: { status: "completed" } }
  const u = await snapshot(client([{ id: "c", parentID: "root" }], {
    root: [req("p", 1, 1, [call("c", 10, 30), unknown])], c: [req("x", 20, 2)],
  }))
  assert.equal(u.complete, false); assert.equal(u.unattributed, 0)
  assert.deepEqual(u.byRequest, [{ id: "p", cost: 2 }])
})

test("an id-less running follow-up cannot extend an open background window", async () => {
  // The follow-up may have resumed the already-running child, but it carries
  // no id. Its start fences the open background window: work after it is
  // ambiguous, not chargeable to the earlier launch.
  const followUp = { type: "tool", name: "subagent", time: { ran: 40, completed: 41 },
    state: { status: "running", metadata: {} } }
  const s = await snapshot(client([{ id: "child", parentID: "root" }], {
    root: [req("p", 1, 1, [backgroundCall("child", 10, 11)]),
      req("resume", 40, 1, [followUp])],
    child: [req("inside", 20, 2), req("resumed", 50, 3)],
  }))
  assert.equal(s.complete, false)
  assert.equal(s.cost, 5)
  assert.equal(s.unattributed, 3); assert.deepEqual(s.byRequest, [{ id: "p", cost: 2 }])
})

test("malformed tool parts still make every child path unsafe", async () => {
  // Invalid containers are corruption, not a launch still starting: they must
  // keep the whole scan unsafe instead of merely incomplete.
  for (const parts of ["broken", [null]]) {
    const s = await snapshot(client([{ id: "c", parentID: "root" }], {
      root: [req("p", 1, 1, [call("c", 10, 30)]), req("bad", 40, 1, parts)],
      c: [req("x", 20, 2)],
    }))
    assert.equal(s.complete, false); assert.equal(s.cost, 2)
    assert.equal(s.unattributed, 2); assert.deepEqual(s.byRequest, [])
  }
})

test("an empty child ID is unknown, not a silently complete part", async () => {
  // Absent and empty IDs are the same thing: the launch cannot be placed, so
  // the snapshot stays a lower bound instead of claiming completeness.
  for (const metadata of [{ sessionID: "" }, { sessionId: "" }]) {
    const s = await snapshot(client([{ id: "c", parentID: "root" }], {
      root: [req("p", 1, 1, [call("c", 10, 30)]),
        req("launch", 40, 1, [{ type: "tool", tool: "task", state: { status: "completed", metadata } }])],
      c: [req("x", 20, 2)],
    }))
    assert.equal(s.complete, false)
    assert.equal(s.cost, 2); assert.equal(s.unattributed, 0)
    assert.deepEqual(s.byRequest, [{ id: "p", cost: 2 }])
  }
})

test("an in-flight launch without a child ID keeps 60 known children attributed", async () => {
  // Regression: one background launch that has not recorded its child session
  // yet (status "running", empty metadata) must not erase the attribution of
  // every other child in the tree.
  const children = Array.from({ length: 60 }, (_, i) => `s${i}`)
  const root = children.map((child, i) => req(`p${i}`, 1000 + i * 100, 1,
    [call(child, 1020 + i * 100, 1040 + i * 100)]))
  // A launch still starting: it has no episode/window and no child spend.
  root.push(req("pending", 8000, 0.5,
    [{ type: "tool", tool: "subagent", state: { status: "running", metadata: {} } }]))
  const messages = { root }
  for (const [i, child] of children.entries()) messages[child] = [req(`c${i}`, 1030 + i * 100, 2)]
  // Genuinely ambiguous work stays unattributed; a live record without a cost
  // (a child request still streaming) only lowers the precision of the total.
  messages.s1.push(req("stray", 9000, 0.25))
  messages.s0.push({ id: "live", type: "assistant", time: { created: 9100 }, parts: [] })
  const s = await snapshot(client(children.map((id) => ({ id, parentID: "root" })), messages), 10000)
  assert.equal(s.complete, false)
  assert.equal(s.count, 60)
  assert.ok(s.cost > 0)
  assert.equal(s.cost, 120.25)
  assert.equal(s.unattributed, 0.25) // only "stray"
  assert.equal(s.byRequest.length, 60)
  assert.ok(s.byRequest.every((entry) => entry.cost === 2))
  assert.deepEqual(s.byRequest.find((entry) => entry.id === "p0"), { id: "p0", cost: 2 })

  const model = buildStatsModel(root)
  assert.equal(applyAttribution(model, s), true)
  assert.equal(model.subagents.cost, 120.25)
  assert.equal(model.subagents.complete, false)
  assert.equal(model.subagents.unattributed, 0.25)
  assert.equal(model.requests.find((r) => r.id === "p0").subagentCost, 2)
  assert.equal(model.requests.find((r) => r.id === "p59").subagentCost, 2)
  assert.equal(model.requests.find((r) => r.id === "pending").subagentCost, 0)
  assert.equal(model.requests.reduce((sum, r) => sum + (r.subagentCost ?? 0), 0), 120)

  const panelRows = (m) => renderStatsRows(m, 100, 60, 1000, { costDisplay: "separate" })
  const separate = panelRows(model).filter((r) => r.kind === "title").map((r) => r.text)
  assert.ok(separate.some((t) => t.includes("subagent cost per request")
    && t.includes("$120.25") && t.includes("lower bound")), separate.join("\n"))
  const rows = panelRows(model)
  assert.ok(rows.some((r) => r.text.startsWith("subagents ·") && r.text.includes("$120.25")))
  assert.ok(rows.some((r) => r.text === "unattributed · 25¢"))
  const combined = renderStatsRows(model, 100, 60, 1000, { costDisplay: "combined" })
    .filter((r) => r.kind === "title").map((r) => r.text)
  assert.ok(combined.some((t) => t.includes("≥ $180.75 known total")), combined.join("\n"))
  // The full panel must PLOT each child's share, not merely report the total:
  // the child histogram is plot 1 in separate mode.
  const series = (m) => panelRows(m).filter((r) => r.plot === 1 && r.kind === "chart")
    .map((r) => r.text).join("\n")
  const plotted = series(model)
  assert.ok(plotted.includes("⣿"))
  // Every child's own bar carries its $2: zeroing any single request must
  // change the rendered series.
  for (const r of model.requests.filter((r) => r.subagentCost === 2)) {
    const saved = { subagentCost: r.subagentCost, totalCost: r.totalCost,
      cumSubagentCost: r.cumSubagentCost, cumTotalCost: r.cumTotalCost }
    r.subagentCost = 0; r.totalCost = r.cost
    r.cumSubagentCost = 0; r.cumTotalCost = r.cumCost
    assert.notEqual(series(model), plotted, `${r.id} child bar is not plotted`)
    Object.assign(r, saved)
  }
  // With every child value zeroed the histogram is empty even though the
  // subagents total line still reports $120.25.
  const zeroed = buildStatsModel(root)
  assert.equal(applyAttribution(zeroed, s), true)
  for (const r of zeroed.requests) {
    r.subagentCost = 0; r.totalCost = r.cost
    r.cumSubagentCost = 0; r.cumTotalCost = r.cumCost
  }
  const zeroSeries = series(zeroed)
  assert.notEqual(zeroSeries, plotted)
  assert.ok(!zeroSeries.includes("⣿"))
  // The sidebar mini must plot the same non-zero child spend.
  const miniSeparate = renderMiniRows(model, 40, { costDisplay: "separate" })
    .flatMap((r) => r.tips ?? [])
  assert.ok(miniSeparate.some((t) => t.includes("$2.00")), miniSeparate.join("\n"))
  const miniCombined = renderMiniRows(model, 40, { costDisplay: "combined" })
    .flatMap((r) => r.tips ?? [])
  assert.ok(miniCombined.some((t) => t.includes("$3.00")), miniCombined.join("\n"))
})

test("a live child request without a recorded cost keeps settled attribution", async () => {
  // While a child streams, its newest assistant record has no cost or tokens
  // yet. The scan cannot claim a complete total, but the settled records in
  // the same child still have valid invocation windows and owners.
  const live = { id: "live", type: "assistant", time: { created: 25 }, parts: [] }
  const s = await snapshot(client([{ id: "c", parentID: "root" }], {
    root: [req("p", 1, 1, [call("c", 10, 30)])],
    c: [req("x", 20, 2), live],
  }))
  assert.equal(s.complete, false); assert.equal(s.usageComplete, false)
  assert.equal(s.cost, 2); assert.equal(s.unattributed, 0)
  assert.deepEqual(s.byRequest, [{ id: "p", cost: 2 }])
  // Mixed duplicates are ambiguous, not merely pending, and are dropped.
  const mixed = await snapshot(client([{ id: "c1", parentID: "root" }, { id: "c2", parentID: "root" }], {
    root: [req("p", 1, 1, [call("c1", 10, 30), call("c2", 10, 30)])],
    c1: [req("x", 20, 2)],
    c2: [{ ...live, id: "x" }],
  }))
  assert.equal(mixed.complete, false); assert.equal(mixed.cost, 0); assert.equal(mixed.unattributed, 0)
})

test("circuit is visibly unavailable when two SDK operations ignore cancellation and resets on settlement", async () => {
  const gates = [deferred(), deferred()]; let calls = 0
  const c = client([], {})
  c.message.list = () => { const n = calls++; return n < 2 ? gates[n].promise : Promise.resolve({ data: [req("p", 1)] }) }
  const get = attributionCache(c, 0, { callTimeoutMs: 10 })
  assert.equal((await get("root")).complete, true)
  assert.equal((await get("root")).kind, "session-summary")
  assert.equal(get.circuitOpen(), true)
  for (let i = 0; i < 3; i++) assert.equal((await get("root")).kind, "session-summary")
  assert.equal(calls, 2)
  const contextClient = { session: { context: async () => ({ data: [req("p", 1)] }) } }
  const panel = await renderLocalPanel(contextClient, { sessionID: "root", width: 36, height: 40 }, {}, null, true)
  assert.ok(panel.rows.some((r) => r.text.includes("circuit open")))
  gates[0].resolve({ data: [] }); await turn()
  assert.equal(get.circuitOpen(), false); assert.equal((await get("root")).complete, true)
})

test("fallback retries after one stuck listing and reports a full circuit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sstats-test-")), sid = `circuit-${process.pid}-${Date.now()}`
  const state = process.env.XDG_STATE_HOME, config = process.env.XDG_CONFIG_HOME
  process.env.XDG_STATE_HOME = dir; process.env.XDG_CONFIG_HOME = dir
  try {
    let handlers, calls = 0
    const plugin = (await import("../index.js")).default
    plugin.setup({ rpc: { register: (_c, h) => { handlers = h; return {} } }, session: {
      context: async () => [req("p", 1)],
      list: () => { calls++; return calls === 2 ? Promise.resolve({ data: [] }) : new Promise(() => {}) },
    } })
    const render = () => handlers.render({ sessionID: sid, width: 36, height: 40 }, { error: (c) => Error(c) })
    assert.equal((await render()).subagents.countComplete, false)
    assert.equal((await render()).subagents.count, 0)
    const out = await render()
    assert.equal(out.subagents.circuitOpen, true); assert.equal(calls, 3)
    assert.ok(out.rows.some((r) => r.text.includes("circuit open")))
    await render(); assert.equal(calls, 3)
  } finally {
    rmSync(historyFile(sid), { force: true }); rmSync(dir, { recursive: true, force: true })
    if (state === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = state
    if (config === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = config
  }
})

test("legacy wire retry cannot delay ordinary first rows and its aggregate stays an overlapping estimate", async () => {
  const gate = deferred(), calls = []
  const message = req("p", 1, 1)
  const client = { session: { context: async () => ({ data: [{ info: { id: message.id, role: "assistant",
    time: message.time, cost: message.cost, tokens: message.tokens }, parts: [] }] }) } }
  const args = { sessionID: "root", width: 80, height: 40 }
  const first = await renderLocalPanel(client, args, {}, undefined)
  assert.equal(first.requests, 1); assert.ok(first.rows.some((r) => r.text.includes("cost")))
  const rpc = { render: async (input) => {
    calls.push(input)
    if (input.childScanPending) throw Error("unknown input")
    return gate.promise
  } }
  const remote = boundedPanelCall(client, "panel", () => renderWithAttribution(rpc, { ...args, childScanPending: true }), 1000)
  await turn(); assert.equal(calls.length, 2)
  gate.resolve({ data: { rows: [{ text: "chart", tone: "base" },
    { text: "subagents · 1 session · cost $9.00", tone: "muted" },
    { text: "1 request · 1 task · cost $1.00 + $9.00 subagents = $10.00", tone: "muted" }],
    requests: 1, tasks: 1, cost: 1, totalCost: 10, subagents: { count: 1, cost: 9, tin: 10, tout: 5 } } })
  const safe = sanitizeLegacyPanel(await remote, first, 80)
  assert.equal(safe.totalCost, 1)
  assert.ok(safe.rows.some((r) => r.text.includes("overlap")))
  assert.ok(safe.rows.some((r) => r.text === "$9.00"))
  assert.ok(safe.rows.some((r) => r.text === "legacy tokens · unavailable"))
  assert.ok(!safe.rows.some((r) => r.text.includes("$10.00")))
})

test("older servers without parent IDs keep child cost unknown while showing their separate estimate", async () => {
  const parent = req("old", 1, 1, [call("c", 10, 30)]), current = req("new", 40, 1)
  const c = client([{ id: "c", parentID: "root" }], { root: [parent, current], c: [req("child", 20, 2)] })
  c.session.context = async () => ({ data: [current] })
  const get = attributionCache(c), attribution = await get("root")
  assert.equal(attribution.records.some((r) => r.id === "old"), false)
  const args = { sessionID: "root", width: 80, height: 40 }
  const local = await renderLocalPanel(c, args, {}, attribution, false, get.parentHistory("root"))
  assert.equal(local.requests, 2); assert.equal(local.totalCost, 2)
  assert.ok(local.rows.some((r) => r.text.includes("awaiting parent IDs")))
  const legacy = { data: { rows: [{ text: "1 request · 1 task · cost $1.00" }],
    requests: 1, tasks: 1, cost: 1, subagents: { count: 1, cost: 9, tin: 0, tout: 0 } } }
  const shown = sanitizeLegacyPanel(legacy, local, 80, true)
  assert.equal(shown.totalCost, 2)
  assert.equal(shown.subagents.costKnown, false)
  assert.ok(shown.rows.some((r) => r.text.includes("legacy estimate") && r.text.includes("overlap")))
})

test("valid idle, compaction and other SDK records keep complete full-root IDs", async () => {
  const tool = { type: "tool", id: "tool", name: "task", state: { status: "completed", metadata: { sessionID: "c" } },
    time: { created: 9, ran: 10, completed: 30 } }
  const markers = ["idle", "compaction", "synthetic", "system", "skill", "shell", "agent-switched", "model-switched", "location-switched"]
    .map((type, i) => ({ id: `marker-${i}`, type, time: { created: 5 } }))
  const c = client([{ id: "c", parentID: "root" }], {
    root: [req("p", 1, 1, [tool]), ...markers],
    c: [req("marker-0", 20, 7), req("child", 20, 2), { id: "child-idle", type: "idle", time: { created: 21 } }],
  })
  const s = await snapshot(c)
  assert.equal(s.complete, true); assert.equal(s.cost, 2)
  assert.deepEqual(s.byRequest, [{ id: "p", cost: 2 }])
  assert.deepEqual(s.records.map((r) => r.id), ["child"])
})

test("compacted remote rows cannot replace full local charts or count newly inherited costs", async () => {
  const c = client([{ id: "c", parentID: "root" }, { id: "n", parentID: "c" }], {
    root: [req("old", 1, 1, [call("c", 10, 50)]), req("new", 51, 1)],
    c: [req("shared", 20, 2, [call("n", 21, 40)]), req("unique", 22, 3)], n: [req("desc", 25, 4)],
  })
  c.session.context = async () => ({ data: [req("new", 51, 1)] })
  const get = attributionCache(c), attribution = await get("root")
  const args = { sessionID: "root", width: 80, height: 40 }
  const local = await renderLocalPanel(c, args, {}, attribution, false, get.parentHistory("root"))
  assert.equal(local.totalCost, 2)
  const remote = { rows: [{ text: "compacted", tone: "muted" }], requests: 2, tasks: 1, cost: 3,
    totalCost: 12, parentIDs: ["new", "shared"], subagents: { count: 2, cost: 9, tin: 0, tout: 0, complete: true } }
  const selected = selectRemotePanel(remote, local, 80)
  assert.equal(selected.requests, 2); assert.equal(selected.cost, 2); assert.equal(selected.totalCost, 9)
  assert.equal(selected.subagents.cost, 7); assert.equal(selected.subagents.unattributed, 4)
  assert.equal(selected.subagents.complete, false)
  assert.ok(!selected.rows.some((r) => r.text.includes("⡇ main · ⢸ subagents")))
  assert.ok(selected.rows.some((r) => r.kind === "title" && r.text.includes("known total")))
  assert.ok(selected.rows.some((r) => r.text.includes("newer server IDs")))
  assert.ok(!selected.rows.some((r) => r.text === "compacted"))
})

test("legacy zero token fields are unavailable in both legacy render paths", () => {
  const legacy = { rows: [{ text: "1 request · 1 task · cost $1.00" }], requests: 1, tasks: 1, cost: 1,
    subagents: { count: 1, cost: 0, tin: 0, tout: 0 } }
  const local = { rows: [{ text: "main" }], cost: 1, totalCost: 1 }
  for (const prefer of [false, true]) {
    const panel = sanitizeLegacyPanel(legacy, local, 80, prefer)
    assert.ok(panel.rows.some((r) => r.text === "legacy tokens · unavailable"))
    assert.ok(panel.rows.some((r) => r.text === "legacy cost · unavailable"))
    assert.ok(!panel.rows.some((r) => /0 in \/ 0 out/.test(r.text)))
  }
})

test("RPC timeout forwards the SDK signal, releases cooperative slots and does not retry after abort", async () => {
  const owner = {}, calls = []
  const rpc = { render: (_input, options) => {
    calls.push(options.signal)
    return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(Error("aborted")), { once: true }))
  } }
  for (let i = 0; i < 4; i++) {
    await assert.rejects(boundedPanelCall(owner, "panel", (signal) => renderWithAttribution(rpc,
      { sessionID: "root", childScanPending: true }, null, { signal }), 10))
    await turn()
  }
  assert.equal(calls.length, 4); assert.ok(calls.every((s) => s.aborted))
  let seen
  const old = { render: async (args, options) => { seen = options.signal; if (args.childScanPending) throw Error("old"); return { rows: [] } } }
  const controller = new AbortController()
  await renderWithAttribution(old, { sessionID: "root", childScanPending: true }, null, { signal: controller.signal })
  assert.equal(seen, controller.signal)
})

test("missing client context starts the available server fallback", async () => {
  const args = { sessionID: "root", width: 36, height: 40 }, calls = []
  await assert.rejects(renderLocalPanel({ session: {} }, args, {}, null))
  const scanner = { get: () => null, start: (id) => calls.push(["scan", id]) }
  const remote = { request: (job) => calls.push(["remote", job]) }
  startServerFallback(args, scanner, remote)
  assert.deepEqual(calls, [["scan", "root"], ["remote", { args, local: null, attribution: null }]])
  const result = selectRemotePanel({ rows: [{ text: "server charts", tone: "muted" }], cost: 1,
    subagents: { count: 0, cost: 0, tin: 0, tout: 0, complete: true } }, null, 36)
  assert.ok(result.rows.some((r) => r.text.startsWith("chart unavailable")))
  assert.ok(!result.rows.some((r) => r.text === "server charts"))
  assert.ok(result.rows.some((r) => r.text === "main · history completeness unknown"))
})

test("client-only paginated session listings retain counts and separate overlap-prone estimates", async () => {
  const c = { session: {
    context: async () => ({ data: [req("p", 1, 1)] }),
    list: async ({ parentID, cursor }) => {
      if (parentID === "root") return cursor
        ? { data: [{ id: "b", parentID: "root" }], cursor: { next: null } }
        : { data: [{ id: "a", parentID: "root", cost: "1.5" }], cursor: { next: "next" } }
      if (parentID === "a") return { data: [{ id: "n", parentID: "a", cost: 4 }] }
      return { data: [] }
    },
  } }
  const get = attributionCache(c, 0), summary = await get("root")
  assert.equal(summary.kind, "session-summary"); assert.equal(summary.count, 3); assert.equal(summary.countComplete, true)
  assert.equal(summary.costKnown, false); assert.equal(summary.estimateCost, 5.5)
  assert.equal(summary.estimatePartial, true)
  const args = { sessionID: "root", width: 36, height: 40 }
  const local = await renderLocalPanel(c, args, {}, summary)
  assert.equal(local.totalCost, 1)
  assert.ok(local.rows.some((r) => r.text === "child cost · unavailable"))
  assert.ok(local.rows.some((r) => r.text.includes("may overlap")))
  const remote = { rows: [{ text: "main chart", tone: "muted" }], cost: 1, totalCost: 1,
    subagents: { count: 0, cost: 0, tin: 0, tout: 0, complete: false } }
  const selected = selectRemotePanel(remote, local, 36, summary)
  assert.equal(selected.totalCost, 1); assert.equal(selected.subagents.count, 3)
  assert.ok(selected.rows.some((r) => r.text === "child cost · unavailable"))
  assert.ok(unavailablePanel(summary, "parent chart unavailable", 36).some((r) => r.text.includes("client sessions · 3")))
})

test("client fallback marks partial and missing-cost listings as lower bounds and unknown", async () => {
  const c = { session: { list: async ({ parentID }) => {
    if (parentID === "root") return { data: [{ id: "c", parentID: "root" }, {}] }
    throw Error("partial")
  } } }
  const s = await attributionCache(c, 0)("root")
  assert.equal(s.count, 1); assert.equal(s.countComplete, false); assert.equal(s.costKnown, false)
  assert.equal(Object.hasOwn(s, "estimateCost"), false)
  const rows = unavailablePanel(s, "parent chart unavailable", 36)
  assert.ok(rows.some((r) => r.text === "client sessions · at least 1"))
  assert.ok(rows.some((r) => r.text === "child cost · unavailable"))
  assert.ok(!rows.some((r) => /0¢ known/.test(r.text)))
  const empty = await attributionCache({ session: { list: async () => ({ data: [] }) } }, 0)("root")
  assert.equal(empty.complete, true); assert.equal(empty.count, 0)
})

test("child snapshots stay hidden until the server reconciles newly appeared parent IDs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sstats-test-")), sid = `reconcile-${process.pid}-${Date.now()}`
  const config = process.env.XDG_CONFIG_HOME, state = process.env.XDG_STATE_HOME
  process.env.XDG_CONFIG_HOME = dir; process.env.XDG_STATE_HOME = dir
  try {
    const parent = req("old", 1, 1, [call("c", 10, 50)]), fresh = req("new", 51, 1)
    const c = client([{ id: "c", parentID: sid }, { id: "n", parentID: "c" }], {
      [sid]: [parent, fresh], c: [req("old", 1, 1), req("shared", 20, 2, [call("n", 21, 40)]), req("unique", 22, 3)],
      n: [req("desc", 25, 4)],
    })
    c.session.context = async () => ({ data: [fresh] })
    const get = attributionCache(c), snapshot = await get(sid)
    assert.ok(!snapshot.records.some((r) => r.id === "old"))
    const args = { sessionID: sid, width: 80, height: 40 }
    const first = await renderLocalPanel(c, args, {}, snapshot, false, get.parentHistory(sid))
    assert.equal(first.totalCost, 2); assert.equal(first.subagents.costKnown, false)
    assert.ok(first.rows.some((r) => r.text.includes("awaiting parent IDs")))
    assert.ok(first.rows.some((r) => r.kind === "title" && r.text.includes("known total")))
    assert.ok(!first.rows.some((r) => r.text.includes("⡇ main · ⢸ subagents")))
    let handlers, sent
    const plugin = (await import("../index.js")).default
    plugin.setup({ rpc: { register: (_c, h) => { handlers = h; return {} } }, session: {
      context: async () => [fresh, req("shared", 20, 2)], list: async () => ({ data: [] }),
    } })
    const remote = await renderWithAttribution({ render: (input) => { sent = input; return handlers.render(input, { error: (code) => Error(code) }) } },
      { ...args, childScanPending: true }, null)
    assert.equal(Object.hasOwn(sent, "attribution"), false)
    const checked = selectRemotePanel(remote, first, 80, snapshot)
    assert.equal(checked.totalCost, 9); assert.equal(checked.subagents.cost, 7); assert.equal(checked.subagents.unattributed, 4)
    assert.ok(checked.rows.some((r) => r.kind === "title" && r.text.includes("total")))
    assert.ok(!checked.rows.some((r) => r.text.includes("⡇ main · ⢸ subagents")))
    const old = selectRemotePanel({ ...remote, parentIDs: undefined }, first, 80, snapshot)
    assert.equal(old.totalCost, 2); assert.equal(old.subagents.costKnown, false)
    assert.ok(old.rows.some((r) => r.text.includes("server IDs unavailable")))
  } finally {
    rmSync(historyFile(sid), { force: true }); rmSync(dir, { recursive: true, force: true })
    if (config === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = config
    if (state === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = state
  }
})

test("missing client context uses full-root history but never waits for a slow old-server chart", async () => {
  const c = client([{ id: "c", parentID: "root" }], {
    root: [req("p", 1, 1, [call("c", 10, 30)])], c: [req("child", 20, 2)],
  })
  const get = attributionCache(c), snapshot = await get("root"), args = { sessionID: "root", width: 36, height: 40 }
  const local = await renderLocalPanel(c, args, {}, snapshot, false, get.parentHistory("root"))
  assert.equal(local.totalCost, 1); assert.ok(local.rows.some((r) => r.text.includes("history snapshot")))
  assert.ok(local.rows.some((r) => r.text.includes("awaiting parent IDs")))
  const old = { render: async () => new Promise(() => {}) }
  await assert.rejects(boundedPanelCall(c, "old-panel", (signal) => renderWithAttribution(old,
    { ...args, childScanPending: true }, null, { signal }), 10))
  const rows = unavailablePanel(snapshot, "parent chart unavailable", 36)
  assert.ok(rows.some((r) => r.text.includes("awaiting parent IDs")))
  assert.ok(!rows.some((r) => /0¢ known/.test(r.text)))
})

test("cooperative message-list aborts release slots and future scans retry", async () => {
  let calls = 0
  const c = client([], { root: [req("p", 1)] })
  c.message.list = (_args, { signal }) => {
    calls++
    if (calls > 3) return Promise.resolve({ data: [req("p", 1)] })
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(Error("aborted")), { once: true }))
  }
  const get = attributionCache(c, 0, { callTimeoutMs: 10 })
  for (let i = 0; i < 3; i++) { assert.equal((await get("root")).complete, true); await turn(); assert.equal(get.circuitOpen(), false) }
  assert.equal((await get("root")).complete, true); assert.equal(calls, 4)
})

test("unknown child-inclusive totals are unavailable, not confused with a known zero", () => {
  for (const width of [36, 100, 200]) {
    const model = buildStatsModel([req("p", 1, 0)])
    model.subagents = { count: 1, cost: 0, tin: 0, tout: 0, complete: false, usageComplete: false, costKnown: false }
    const rows = renderStatsRows(model, width, 40)
    assert.ok(rows.some((r) => r.text === "total with subagents · unavailable"))
    assert.ok(!rows.some((r) => /total with subagents (?:\$|\d)/.test(r.text)))
    assert.ok(!rows.some((r) => /\+ 0¢ subagents/.test(r.text)))
  }
  const zero = buildStatsModel([req("p", 1, 0)])
  zero.subagents = { count: 1, cost: 0, tin: 0, tout: 0, complete: true, usageComplete: true, costKnown: true }
  assert.ok(renderStatsRows(zero, 200, 40).some((r) => r.text.includes("total with subagents 0¢")))
  const partial = buildStatsModel([req("p", 1, 1)])
  partial.subagents = { count: 1, cost: 2, tin: 0, tout: 0, complete: false, usageComplete: false, costKnown: true }
  assert.ok(renderStatsRows(partial, 200, 40).some((r) => r.text.includes("known total with subagents $3.00")))
  const empty = buildStatsModel([])
  empty.subagents = { count: 0, cost: 0, complete: false, costKnown: false, countKnown: false }
  assert.ok(renderStatsRows(empty, 36, 40).some((r) => r.text === "total with subagents · unavailable"))
  assert.equal(panelCostStatus({ cost: 1, totalCost: 1, subagents: { complete: false, costKnown: false } }),
    "main $1.00 · total unavailable")
  assert.equal(panelCostStatus({ cost: 0, totalCost: 0, subagents: { complete: true, costKnown: true } }), "$0.00")
})

test("modern and legacy remote fallbacks retain a parent-history uncertainty label", async () => {
  const args = { sessionID: "root", width: 36, height: 40 }
  const local = await renderLocalPanel({ session: { context: async () => ({ data: [req("p", 1, 1)] }) } }, args, {}, null)
  assert.ok(local.rows.some((r) => r.text.includes("history loading")))
  const modern = { rows: [{ text: "remote charts", tone: "muted" }], cost: 1, totalCost: 1,
    subagents: { count: 0, cost: 0, tin: 0, tout: 0, complete: true } }
  const legacy = { rows: [{ text: "remote charts", tone: "muted" }, { text: "1 request · 1 task · cost $1.00", tone: "muted" }],
    requests: 1, tasks: 1, cost: 1, totalCost: 1, subagents: { count: 0, cost: 0, tin: 0, tout: 0 } }
  for (const remote of [modern, legacy]) for (const previous of [local, null]) {
    const out = selectRemotePanel(remote, previous, args.width)
    assert.ok(!out.rows.some((r) => r.text === "remote charts"))
    if (previous) assert.ok(out.rows.some((r) => r.text.includes("history loading")))
    else assert.ok(out.rows.some((r) => r.text.startsWith("chart unavailable")))
    assert.ok(out.rows.every((r) => r.text.length <= args.width))
  }
})

test("history style off leaves the separate subagent plot uncolored in the mini and the panel", () => {
  // Two equal-cost child agents hang off one parent request: the separate
  // subagent plot names child-b (the approved task tie rule), and with the
  // history style OFF it must fall back to the uniform "base" tone like
  // every other plot — never a surviving agent color.
  const messages = [
    { id: "u1", type: "user", time: { created: 1 } },
    { id: "a1", type: "assistant", time: { created: 2, completed: 3 }, model: { id: "model-a" },
      agent: "parent", cost: 1, tokens: { input: 10, output: 20 } },
  ]
  const snap = { count: 2, cost: 2, tin: 0, tout: 0, unattributed: 0, complete: true, records: [
    { id: "c1", owner: "a1", ancestors: [], cost: 1, tin: 0, tout: 0, usageKnown: true, agent: "child-a" },
    { id: "c2", owner: "a1", ancestors: [], cost: 1, tin: 0, tout: 0, usageKnown: true, agent: "child-b" },
  ] }
  const model = buildStatsModel(messages, 100)
  assert.equal(applyAttribution(model, snap), true)
  const opts = { historyBy: "agent", historyStyle: "off", costDisplay: "separate" }
  // Mini: no m: tone survives in ANY bar part, and the separate plot exists.
  const mini = renderMini(model, 40, opts)
  const bars = mini.rows.filter((row) => row.kind === "bar")
  assert.ok(bars.some((row) => row.plot === 1), "separate subagent plot is present")
  assert.deepEqual(bars.flatMap((row) => row.parts)
    .filter((part) => part.tone?.startsWith("m:") && part.text.trim()), [])
  assert.ok(bars.flatMap((row) => row.parts).some((part) => part.tone === "base" && part.text.trim()))
  // Panel: every chart row is base/muted too.  The legend keeps its identity
  // swatches (the pre-change off behavior for model history as well).
  const rows = renderStatsRows(model, 80, 40, 1000, opts)
  const chartParts = rows.filter((row) => row.kind === "chart").flatMap((row) => row.parts)
  assert.deepEqual(chartParts.filter((part) => part.tone?.startsWith("m:") && part.text.trim()), [])
  const subagent = rows.filter((row) => row.kind === "chart" && row.plot === 1)
  assert.ok(subagent.length > 0)
  assert.deepEqual([...new Set(subagent.flatMap((row) => row.parts).map((part) => part.tone))].sort(),
    ["base", "muted"])
})
