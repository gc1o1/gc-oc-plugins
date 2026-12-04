import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  DEFAULT_HEIGHT,
  DEFAULT_WIDTH,
  HEAT_LEVELS,
  MINI_OPTIONS,
  MINI_ROWS,
  PLOT_IDS,
  StatsRpc,
  anchorRequestBase,
  applyAttribution,
  applyRequestNumbers,
  bucketValues,
  buildStatsModel,
  clampHeight,
  clampMiniWidth,
  clampWidth,
  clipLine,
  extractMessages,
  fmtCost,
  fmtPct,
  fmtTokens,
  fmtTps,
  heatTone,
  historyBy,
  historyColor,
  historyEntries,
  historyNameOf,
  historySlotOf,
  loadOptions,
  logPath,
  historyFile,
  mergeMessages,
  messageEffort,
  messageID,
  messageRole,
  messageUsage,
  miniHoverText,
  miniOptionDefaults,
  miniOptions,
  miniRowCount,
  optionsPath,
  modelTone,
  parseMessageCost,
  plotOverrides,
  plotSettings,
  renderChart,
  renderMini,
  renderMiniRows,
  renderStatsRows,
  readHistory,
  requestBase,
  requestBaseFor,
  requestBaseIndex,
  requestLabel,
  requestNumbers,
  saveOptions,
  sumSubagents,
  toggleXAxis,
  writeHistory,
  usageOf,
  zoomFrom,
} from "../shared.js"

// ---- fixtures --------------------------------------------------------------

const T = 1_700_000_000_000

const assistant = (id, created, opts = {}) => ({
  id,
  type: "assistant",
  time: { created, streamed: opts.streamed, completed: opts.completed },
  // "model" in opts lets a test pass model: null for "none reported".
  model: "model" in opts ? opts.model : { id: "m1", providerID: "p1" },
  cost: opts.cost,
  tokens: opts.tokens,
  ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
})

const user = (id, created, text) => ({ id, type: "user", time: { created }, text })

const tokens = (input, output, opts = {}) => ({
  input,
  output,
  reasoning: opts.reasoning ?? 0,
  cache: { read: opts.read ?? 0, write: opts.write ?? 0 },
})

const SCENARIO = () => [
  user("u1", T, "fix the bug"),
  assistant("a1", T + 1000, {
    completed: T + 10000,
    cost: 0.25,
    tokens: tokens(1000, 200, { read: 3000, write: 500, reasoning: 100 }),
  }),
  user("u2", T + 20000, "now tests"),
  assistant("a2", T + 21000, {
    completed: T + 30000,
    cost: 0.5,
    tokens: tokens(2000, 300, { read: 6000 }),
  }),
  assistant("a3", T + 40000, {
    cost: 0,
    tokens: tokens(500, 50),
  }),
]

// ---- contract + sizing -----------------------------------------------------

test("StatsRpc is the sstats/render contract with width/height/zoom input", () => {
  assert.equal(StatsRpc.id, "sstats")
  assert.deepEqual(StatsRpc.methods.render.input.required, ["sessionID"])
  assert.equal(StatsRpc.methods.render.input.properties.height.type, "number")
  assert.equal(StatsRpc.methods.render.input.properties.zoom.type, "number")
  assert.equal(StatsRpc.methods.render.input.properties.focus.type, "number") // the [+] maximize button
  assert.ok(StatsRpc.methods.render.errors.no_session)
  assert.ok(StatsRpc.methods.render.errors.fetch_failed)
  // Rows carry color runs (parts) for the per-model bar colors.
  const items = StatsRpc.methods.render.output.properties.rows.items
  assert.equal(items.required.includes("parts"), false)
  assert.equal(items.properties.parts.type, "array")
  assert.deepEqual(items.properties.parts.items.required, ["text", "tone"])
  // Model colors are palette slot names; the TUI maps them to theme colors.
  assert.equal(modelTone(0), "m:0")
  assert.equal(modelTone(9), "m:1") // slots cycle over 8 palette colors
  // The envelope names the main session's spend, its subagents' and the sum.
  const output = StatsRpc.methods.render.output.properties
  assert.equal(output.totalCost.type, "number")
  assert.deepEqual(output.subagents.required, ["count", "cost", "tin", "tout"])
  assert.equal(output.subagents.properties.tin.type, "number")
  assert.equal(StatsRpc.methods.mini.output.properties.totalCost.type, "number")
})

test("clampWidth/clampHeight clamp bogus values and keep defaults", () => {
  assert.equal(clampWidth(undefined), DEFAULT_WIDTH)
  assert.equal(clampWidth("junk"), DEFAULT_WIDTH)
  assert.equal(clampWidth(10), 36)
  assert.equal(clampWidth(10_000), 512)
  assert.equal(clampWidth(80.6), 81)
  assert.equal(clampHeight(undefined), DEFAULT_HEIGHT)
  assert.equal(clampHeight(2), 16)
  assert.equal(clampHeight(9999), 200)
  assert.equal(clampHeight(40), 40)
})

test("messageID/messageRole/extractMessages handle flat and wrapped shapes", () => {
  assert.equal(messageID({ id: "m1" }), "m1")
  assert.equal(messageID({ info: { id: "m2" } }), "m2")
  assert.equal(messageRole({ type: "assistant" }), "assistant")
  assert.equal(messageRole({ info: { role: "user" } }), "user")
  assert.equal(messageRole({}), "")
  const list = [{ id: "m1" }]
  assert.equal(extractMessages({ data: { messages: list } }), list)
  assert.deepEqual(extractMessages({ data: {} }), [])
})

// ---- cost + usage ----------------------------------------------------------

test("parseMessageCost parses numbers and strings, rejects junk and empty", () => {
  assert.equal(parseMessageCost(0.42), 0.42)
  assert.equal(parseMessageCost("0.42"), 0.42)
  assert.equal(parseMessageCost(0), 0)
  assert.equal(parseMessageCost(null), null)
  assert.equal(parseMessageCost(undefined), null)
  assert.equal(parseMessageCost(""), null)
  assert.equal(parseMessageCost("  "), null)
  assert.equal(parseMessageCost("abc"), null)
  assert.equal(parseMessageCost({ input: 1 }), null)
  assert.equal(parseMessageCost(NaN), null)
})

test("usageOf: prompt excludes nothing cached, context adds output+reasoning", () => {
  // opencode splits cached input out of tokens.input (the companion TUI's context accounting).
  const u = usageOf(tokens(1000, 200, { read: 3000, write: 500, reasoning: 100 }))
  assert.equal(u.prompt, 1000 + 3000 + 500)
  assert.equal(u.context, 4500 + 200 + 100)
  const zero = usageOf(undefined)
  assert.equal(zero.prompt, 0)
  assert.equal(zero.context, 0)
})

test("messageUsage reads flat tokens then the info wrapper", () => {
  assert.equal(messageUsage({ tokens: tokens(10, 0) }).prompt, 10)
  assert.equal(messageUsage({ info: { tokens: tokens(20, 0) } }).prompt, 20)
  assert.equal(messageUsage({}).prompt, 0)
})

// ---- buildStatsModel -------------------------------------------------------

test("messageEffort reads every message shape and normalizes default", () => {
  assert.equal(messageEffort({}), "default")
  assert.equal(messageEffort({ variant: " max " }), "max")
  assert.equal(messageEffort({ variant: "default" }), "default")
  assert.equal(messageEffort({ model: { variant: "high" } }), "high")
  assert.equal(messageEffort({ info: { variant: "low" } }), "low")
  assert.equal(messageEffort({ info: { model: { variant: "xhigh" } } }), "xhigh")
  // An explicit effort field is the least ambiguous and wins.
  assert.equal(messageEffort({ effort: "medium", variant: "low" }), "medium")
})

test("buildStatsModel: effort rides on each request", () => {
  const model = buildStatsModel([
    { id: "a", type: "assistant", modelID: "m", variant: "max",
      time: { created: T, completed: T + 1000 }, tokens: tokens(10, 10) },
    { id: "b", type: "assistant", model: { id: "m", variant: "high" },
      time: { created: T + 2000, completed: T + 3000 }, tokens: tokens(10, 10) },
    { id: "c", type: "assistant", modelID: "m",
      time: { created: T + 4000, completed: T + 5000 }, tokens: tokens(10, 10) },
  ], T + 20_000)
  assert.deepEqual(model.requests.map((r) => r.effort), ["max", "high", "default"])
})

test("buildStatsModel numbers requests and accumulates cost monotonically", () => {
  const model = buildStatsModel(SCENARIO(), T + 50_000)
  assert.equal(model.requests.length, 3)
  assert.deepEqual(model.requests.map((r) => r.index), [1, 2, 3])
  assert.deepEqual(model.requests.map((r) => r.id), ["a1", "a2", "a3"])
  assert.deepEqual(model.requests.map((r) => r.cumCost), [0.25, 0.75, 0.75])
  assert.equal(model.totals.cost, 0.75)
  assert.deepEqual(model.requests.map((r) => r.context), [4800, 8300, 550])
  assert.equal(model.totals.context, 550) // context after the newest request
  assert.equal(model.totals.tin, 4500 + 8000 + 500)
  assert.equal(model.totals.tout, 300 + 300 + 50)
  // u1 starts task 1; u2 comes after a1 settled -> task 2; a3 rides on a2's.
  assert.deepEqual(model.requests.map((r) => r.task), [1, 2, 2])
  assert.equal(model.tasks, 2)
  // One model served everything: one legend entry, one palette slot.
  assert.deepEqual(model.models, [{ model: "m1", slot: 0, requests: 3 }])
  assert.deepEqual(model.requests.map((r) => r.modelSlot), [0, 0, 0])
  // tps = produced (output + reasoning) tokens per request second.
  assert.equal(model.requests[0].durationMs, 9000) // T+1000 .. T+10000
  assert.ok(Math.abs(model.requests[0].tps - 300 / 9) < 1e-9) // 300 produced
  assert.equal(model.requests[2].tps, null) // live: no speed yet
  // hit = cache reads ÷ prompt tokens (3000/4500, 6000/8000, 0/500).
  assert.ok(Math.abs(model.requests[0].hit - (3000 / 4500) * 100) < 1e-9)
  assert.ok(Math.abs(model.requests[1].hit - (6000 / 8000) * 100) < 1e-9)
  assert.equal(model.requests[2].hit, 0) // no cache reads is a real 0%
})

test("buildStatsModel: a steer continues the task, idle closes it", () => {
  const steer = buildStatsModel([
    user("u1", T, "go"),
    assistant("a1", T + 1000, { cost: 0, tokens: tokens(10, 1) }), // unsettled
    user("u2", T + 2000, "also do X"), // steer: a1 has no completed/streamed
    assistant("a2", T + 3000, { completed: T + 4000, cost: 0, tokens: tokens(10, 1) }),
  ], T + 5000)
  assert.deepEqual(steer.requests.map((r) => r.task), [1, 1])
  assert.equal(steer.tasks, 1)

  // An idle record closes the turn, so the next prompt starts a new task
  // even if it lands while nothing is streaming.
  const closed = buildStatsModel([
    user("u1", T, "go"),
    assistant("a1", T + 1000, { completed: T + 2000, cost: 0, tokens: tokens(10, 1) }),
    { id: "i1", type: "idle", time: { created: T + 3000 } },
    user("u2", T + 4000, "again"),
    assistant("a2", T + 5000, { completed: T + 6000, cost: 0, tokens: tokens(10, 1) }),
  ], T + 7000)
  assert.deepEqual(closed.requests.map((r) => r.task), [1, 2])
})

test("buildStatsModel: no usage means a null context, never a fake 0", () => {
  const model = buildStatsModel([
    assistant("a1", T, { completed: T + 1, cost: 0, tokens: undefined }),
    assistant("a2", T + 2, { completed: T + 3, cost: 0, tokens: tokens(0, 0) }),
  ], T)
  assert.deepEqual(model.requests.map((r) => r.context), [null, null])
  assert.equal(model.totals.context, 0)
})

test("buildStatsModel: an unfinished assistant message is live", () => {
  const model = buildStatsModel(SCENARIO(), T + 50_000)
  assert.equal(model.live, true) // a3 has neither streamed nor completed
  assert.equal(model.requests[2].live, true)
  const settled = buildStatsModel(
    [assistant("a1", T, { completed: T + 1, cost: 0.1, tokens: tokens(10, 1) })], T)
  assert.equal(settled.live, false)
})

test("buildStatsModel skips non-assistant messages and string costs parse", () => {
  const model = buildStatsModel([
    user("u1", T, "hi"),
    { id: "i1", type: "idle", time: { created: T + 5 } },
    assistant("a1", T + 10, { completed: T + 20, cost: "0.30", tokens: tokens(1, 1) }),
  ], T)
  assert.equal(model.requests.length, 1)
  assert.equal(model.totals.cost, 0.3)
})

test("buildStatsModel: models get palette slots in first-use order", () => {
  const model = buildStatsModel([
    assistant("a1", T, { completed: T + 1000, cost: 0, model: { id: "alpha" }, tokens: tokens(10, 40) }),
    assistant("a2", T + 2000, {
      completed: T + 5000, cost: 0, model: { id: "beta" }, tokens: tokens(10, 90, { reasoning: 90 }),
    }),
    assistant("a3", T + 6000, {
      completed: T + 7000, cost: 0, model: { id: "alpha" }, tokens: tokens(10, 0),
    }),
    assistant("a4", T + 8000, { cost: 0, model: { id: "beta" }, tokens: tokens(10, 50) }),
    assistant("a5", T + 9000, { completed: T + 10_000, cost: 0, model: null, tokens: undefined }),
  ], T + 20_000)
  assert.deepEqual(model.models, [
    { model: "alpha", slot: 0, requests: 2 },
    { model: "beta", slot: 1, requests: 2 },
    { model: "unknown", slot: 2, requests: 1 }, // no model reported
  ])
  assert.deepEqual(model.requests.map((r) => r.modelSlot), [0, 1, 0, 1, 2])
  assert.deepEqual(model.requests.map((r) => modelTone(r.modelSlot)),
    ["m:0", "m:1", "m:0", "m:1", "m:2"])
  assert.equal(model.requests[4].model, "unknown")
  // Speed needs both timing and usage: 40 produced / 1s, 180 produced / 3s.
  assert.ok(Math.abs(model.requests[0].tps - 40) < 1e-9)
  assert.ok(Math.abs(model.requests[1].tps - 60) < 1e-9)
  assert.equal(model.requests[2].tps, 0) // known zero is a real 0
  assert.equal(model.requests[3].tps, null) // live: no completed/streamed
  assert.equal(model.requests[4].tps, null) // no usage recorded
  assert.equal(model.requests[4].hit, null) // no prompt -> unknown, not 0%
})

test("buildStatsModel: agents get palette slots in first-use order, models stay separate", () => {
  const model = buildStatsModel([
    user("u0", T, "hi"), // user messages are not requests: no agent entry
    assistant("a1", T + 1000, {
      completed: T + 2000, agent: "build", model: { id: "alpha" }, tokens: tokens(10, 20),
    }),
    assistant("a2", T + 3000, {
      completed: T + 4000, agent: "plan", model: { id: "beta" }, tokens: tokens(10, 20),
    }),
    assistant("a3", T + 5000, {
      completed: T + 6000, agent: " build ", model: { id: "alpha" }, tokens: tokens(10, 20),
    }),
    {
      id: "a4",
      info: {
        role: "assistant", agent: "explore", modelID: "gamma",
        tokens: tokens(10, 20), time: { created: T + 7000, completed: T + 8000 },
      },
    },
    assistant("a5", T + 9000, {
      completed: T + 10_000, agent: "", model: { id: "beta" }, tokens: tokens(10, 20),
    }),
    assistant("a6", T + 11_000, { completed: T + 12_000, model: { id: "alpha" }, tokens: tokens(10, 20) }),
  ], T + 20_000)
  // First-use order, trimmed names, blank/missing collapsed to "unknown".
  assert.deepEqual(model.agents, [
    { agent: "build", slot: 0, requests: 2 },
    { agent: "plan", slot: 1, requests: 1 },
    { agent: "explore", slot: 2, requests: 1 }, // the {info}-wrapped shape
    { agent: "unknown", slot: 3, requests: 2 },
  ])
  assert.deepEqual(model.requests.map((r) => r.agent),
    ["build", "plan", "build", "explore", "unknown", "unknown"])
  assert.deepEqual(model.requests.map((r) => r.agentSlot), [0, 1, 0, 2, 3, 3])
  // The two channels are independent lists with their own slots.
  assert.deepEqual(model.models, [
    { model: "alpha", slot: 0, requests: 3 },
    { model: "beta", slot: 1, requests: 2 },
    { model: "gamma", slot: 2, requests: 1 },
  ])
  assert.deepEqual(model.requests.map((r) => modelTone(r.agentSlot)),
    ["m:0", "m:1", "m:0", "m:2", "m:3", "m:3"])
})

test("buildStatsModel: the live wire shape carries modelID into the model channel", () => {
  // Real assistant messages report their model as `modelID` (+ providerID),
  // not `model: {...}` — flat v2 and the older {info} wrapper alike.
  const model = buildStatsModel([
    {
      id: "a1", role: "assistant", modelID: "model-g", providerID: "acme",
      cost: 0.25, tokens: tokens(10, 40), time: { created: T, completed: T + 1000 },
    },
    {
      id: "a2",
      info: {
        role: "assistant", modelID: "model-m", providerID: "acme",
        cost: 0.5, tokens: tokens(10, 40), time: { created: T + 2000, completed: T + 3000 },
      },
    },
  ], T + 20_000)
  assert.deepEqual(model.models, [
    { model: "model-g", slot: 0, requests: 1 },
    { model: "model-m", slot: 1, requests: 1 },
  ])
  assert.deepEqual(model.requests.map((r) => modelTone(r.modelSlot)), ["m:0", "m:1"])
})

// ---- session-anchored request numbering ------------------------------------

test("requestBaseIndex/requestBase count assistant messages before a window", () => {
  const history = [
    user("u1", T, "one"),
    assistant("a1", T + 1000, { cost: 0, tokens: tokens(1, 1) }),
    { id: "i1", type: "idle", time: { created: T + 2000 } },
    assistant("a2", T + 3000, { cost: 0, tokens: tokens(1, 1) }),
    user("u2", T + 4000, "two"),
    assistant("a3", T + 5000, { cost: 0, tokens: tokens(1, 1) }),
  ]
  const index = requestBaseIndex(history)
  assert.deepEqual(index.ids, ["u1", "a1", "i1", "a2", "u2", "a3"])
  assert.deepEqual(index.before, [0, 0, 1, 1, 2, 2])
  assert.deepEqual(index.assistant, [false, true, false, true, false, true])
  assert.equal(requestBase(index, "a1"), 0) // the session's first request
  assert.equal(requestBase(index, "a2"), 1)
  assert.equal(requestBase(index, "a3"), 2)
  assert.equal(requestBase(index, "u1"), 0) // prompts carry no request number
  assert.equal(requestBase(index, "missing"), 0)
  // A page overlap repeats an id; it must not count as a second request.
  const overlapped = requestBaseIndex([...history, assistant("a2", T + 6000, { cost: 0 })])
  assert.deepEqual(overlapped, index)
})

test("requestBase/requestBaseFor fall back to window-relative without history", () => {
  // A host that cannot page the full history supplies no index and no
  // anchor; numbering must stay the visible window's own, never throw.
  assert.equal(requestBase(null, "a1"), 0)
  assert.equal(requestBase({}, "a1"), 0)
  assert.equal(requestBase({ ids: ["a1"], before: [7] }, null), 0)
  assert.equal(requestBaseFor(null, "a1").base, 0)
  assert.equal(requestBaseFor([], "a1").base, 0)
  assert.equal(requestBaseFor([assistant("a1", T, { cost: 0 })], "missing").base, 0)
  assert.deepEqual(requestBaseIndex(undefined), { ids: [], before: [], assistant: [] })
  assert.deepEqual(requestNumbers(null, null), [])
  assert.deepEqual(requestNumbers(["a1"], null), [])
})

test("anchorRequestBase numbers a compaction-trimmed window from the session start", () => {
  // The active-context payload starts at a compaction boundary; the full
  // history (as paged by the TUI) still holds the earlier requests.
  const full = Array.from({ length: 8 }, (_, i) =>
    assistant(`a${i}`, T + i * 10_000, { completed: T + i * 10_000 + 1000, cost: 0.1, tokens: tokens(1, 1) }))
  const trimmed = full.slice(-3) // three requests remain after compaction
  const model = buildStatsModel(trimmed, T + 100_000)
  assert.deepEqual(model.requests.map((r) => r.index), [1, 2, 3])
  const numbering = requestBaseFor(full, model.requests[0].id)
  assert.equal(numbering.base, 5)
  assert.equal(anchorRequestBase(model, model.requests[0].id, numbering), 3)
  assert.deepEqual(model.requests.map((r) => r.index), [6, 7, 8])
  // Only the request numbers moved: the list, its ids and values are intact.
  assert.deepEqual(model.requests.map((r) => r.id), ["a5", "a6", "a7"])
  assert.deepEqual(model.requests.map((r) => r.cost), [0.1, 0.1, 0.1])
  assert.equal(model.requests.length, 3)
})

test("persisted history with a gap preserves full-session request numbers", () => {
  const full = Array.from({ length: 8 }, (_, i) =>
    assistant(`a${i + 1}`, i * 10, { cost: 0.01 }))
  // A persisted history that missed a5/a6 must not renumber a7/a8 as 5/6.
  const model = buildStatsModel(mergeMessages(full.slice(2, 4), full.slice(6)))
  anchorRequestBase(model, model.requests[0].id, requestBaseFor(full, model.requests[0].id))
  assert.deepEqual(model.requests.map((r) => r.index), [3, 4, 7, 8])
})

test("requestNumbers/applyRequestNumbers number a gapped window and its tail", () => {
  const full = [
    user("u1", 1, "x"), assistant("a1", 2, { completed: 3, cost: 0.01 }),
    user("u2", 4, "x"), assistant("a2", 5, { completed: 6, cost: 0.01 }),
    user("u3", 7, "x"), assistant("a3", 8, { completed: 9, cost: 0.01 }),
    user("u4", 10, "x"), assistant("a4", 11, { completed: 12, cost: 0.01 }),
    user("u5", 13, "x"), assistant("a5", 14, { completed: 15, cost: 0.01 }),
  ]
  // A persisted window that missed the u2/a2 pair entirely.
  const window = [full[0], full[1], full[4], full[5], full[6], full[7], full[8], full[9]]
  const index = requestBaseIndex(full)
  const numbers = requestNumbers(window.map((m) => m.id), index)
  assert.deepEqual(numbers, [0, 1, 0, 3, 0, 4, 0, 5])
  const model = buildStatsModel(window)
  assert.equal(applyRequestNumbers(model, window[0].id, numbers, window), 4)
  assert.deepEqual(model.requests.map((r) => r.index), [1, 3, 4, 5])
  // A request that arrived after the client's snapshot keeps counting.
  const grown = [...window, assistant("a6", 16, { completed: 17, cost: 0.01 })]
  const tail = buildStatsModel(grown)
  assert.equal(applyRequestNumbers(tail, grown[0].id, numbers, grown), 5)
  assert.deepEqual(tail.requests.map((r) => r.index), [1, 3, 4, 5, 6])
  // A moved window (a different first message) is left alone.
  const moved = buildStatsModel(window.slice(2))
  assert.equal(applyRequestNumbers(moved, window[0].id, numbers, window.slice(2)), 0)
  assert.deepEqual(moved.requests.map((r) => r.index), [1, 2, 3])
})

test("a persisted request missing from paged history stays unnumbered", () => {
  const history = [assistant("a1", 1, { completed: 2 }), assistant("a3", 1, { completed: 2 })]
  const stored = [
    assistant("a1", 1, { completed: 2 }),
    assistant("a2", 1, { completed: 2 }),
    assistant("a3", 1, { completed: 2 }),
  ]
  const numbers = requestNumbers(stored.map((m) => m.id), requestBaseIndex(history))
  assert.deepEqual(numbers, [1, 0, 2])
  const model = buildStatsModel(stored)
  applyRequestNumbers(model, "a1", numbers, stored)
  // The deleted/omitted request must not steal a3's number.
  assert.equal(model.requests[2].index, 2)
  assert.notEqual(model.requests[1].index, model.requests[2].index)
  assert.deepEqual(model.requests.map((r) => r.index), [1, 0, 2])
})

test("a tail after an unknown request continues from the highest number", () => {
  const history = [assistant("a1", 1, { completed: 2 }), assistant("a3", 1, { completed: 2 })]
  const stored = [
    assistant("a1", 1, { completed: 2 }),
    assistant("a2", 1, { completed: 2 }), // not in the paged history
    assistant("a3", 1, { completed: 2 }),
  ]
  const numbers = requestNumbers(stored.map((m) => m.id), requestBaseIndex(history))
  // a4 arrived after the client's snapshot (numbers still cover three ids).
  const grown = [...stored, assistant("a4", 1, { completed: 2 })]
  const model = buildStatsModel(grown)
  assert.equal(applyRequestNumbers(model, "a1", numbers, grown), 3)
  assert.deepEqual(model.requests.map((r) => r.index), [1, 0, 2, 3])
})

test("requestLabel never shows an unnumbered request as zero", () => {
  assert.equal(requestLabel(1), "1")
  assert.equal(requestLabel(615), "615")
  assert.equal(requestLabel(0), "?")
  assert.equal(requestLabel(null), "?")
  assert.equal(requestLabel(Number.NaN), "?")
})

test("unnumbered requests render as ? in the mini, axis and footer", () => {
  const stored = [
    assistant("a1", 1, { completed: 2, cost: 0.01 }),
    assistant("a2", 3, { completed: 4, cost: 0.01 }),
    assistant("a3", 5, { completed: 6, cost: 0.01 }),
    assistant("a4", 7, { completed: 8, cost: 0.01 }),
  ]
  const history = [stored[0], stored[2]]
  const model = buildStatsModel(stored)
  applyRequestNumbers(model, "a1", requestNumbers(stored.map((m) => m.id), requestBaseIndex(history)), stored)
  // a2 and a4 are no longer in the paged history: unnumbered, not #0.
  assert.deepEqual(model.requests.map((r) => r.index), [1, 0, 2, 0])
  const tips = renderMiniRows(model, 40).flatMap((row) => row.tips ?? [])
  assert.ok(tips.includes("#? 1\u00a2"), tips.slice(0, 4).join(" "))
  assert.ok(!tips.some((tip) => /#0\b|\u20130\b/.test(tip)))
  const rows = renderStatsRows(model, 100, 40, 0, { zoom: 1 })
  const axis = rows.filter((row) => row.plot === 0 && row.kind === "chart").at(-1).text
  assert.ok(!/0/.test(axis), axis)
  assert.match(axis, /\?/)
  assert.doesNotMatch(rows.at(-1).text, /showing \d+\u20130\b/)
  assert.match(rows.at(-1).text, /showing 2\u2013\?/)
})

test("numbering keeps every request's true session number", () => {
  const full = [
    assistant("a1", 1, { completed: 2, cost: 0.01 }),
    assistant("a2", 3, { completed: 4, cost: 0.01 }),
    assistant("a3", 5, { completed: 6, cost: 0.01 }),
    assistant("a4", 7, { completed: 8, cost: 0.01 }),
  ]
  // The persisted window discovered a1 and a3 first; the merge appends the
  // older a2 and the newer a4, so the model order is a1, a3, a2, a4.
  const stored = mergeMessages([full[0], full[2]], full)
  const numbers = requestNumbers(stored.map((m) => m.id), requestBaseIndex(full))
  assert.deepEqual(stored.map((m) => m.id), ["a1", "a3", "a2", "a4"])
  assert.deepEqual(numbers, [1, 3, 2, 4])
  for (const mode of ["aligned", "index"]) {
    const model = buildStatsModel(stored)
    if (mode === "aligned") applyRequestNumbers(model, "a1", numbers, stored)
    else anchorRequestBase(model, "a1", requestBaseFor(full, "a1"))
    // True numbers, not an invented increasing sequence: a3 stays 3, the
    // later-discovered a2 keeps its real 2, and the newest request keeps 4.
    assert.deepEqual(model.requests.map((r) => r.index), [1, 3, 2, 4])
    assert.equal(model.requests.find((r) => r.id === "a4").index, 4)
  }
})

test("no index-known request leaves the window numbering untouched", () => {
  const stored = [
    assistant("a1", 1, { completed: 2 }),
    assistant("a2", 3, { completed: 4 }),
  ]
  const model = buildStatsModel(stored)
  assert.equal(applyRequestNumbers(model, "a1", [0, 0], stored), 0)
  assert.deepEqual(model.requests.map((r) => r.index), [1, 2])
  const other = buildStatsModel(stored)
  assert.equal(anchorRequestBase(other, "a1", requestBaseFor([], "a1")), 0)
  assert.deepEqual(other.requests.map((r) => r.index), [1, 2])
})

test("anchorRequestBase leaves a request absent from the index unnumbered", () => {
  const history = [assistant("a1", 1, { completed: 2 }), assistant("a3", 1, { completed: 2 })]
  const model = buildStatsModel([
    assistant("a1", 1, { completed: 2 }),
    assistant("a2", 1, { completed: 2 }),
    assistant("a3", 1, { completed: 2 }),
  ])
  anchorRequestBase(model, "a1", requestBaseFor(history, "a1"))
  assert.deepEqual(model.requests.map((r) => r.index), [1, 0, 2])
})

test("anchorRequestBase ignores a stale anchor or absent base", () => {
  const model = buildStatsModel([
    assistant("a5", T, { cost: 0, tokens: tokens(1, 1) }),
    assistant("a6", T + 1000, { cost: 0, tokens: tokens(1, 1) }),
  ], T + 2000)
  // An older client, a different window, or a missing count keeps the
  // window-relative numbers rather than shifting the wrong requests.
  assert.equal(anchorRequestBase(model, "a4", 10), 0)
  assert.equal(anchorRequestBase(model, "a5", 0), 0)
  assert.equal(anchorRequestBase(model, null, 10), 0)
  assert.equal(anchorRequestBase(model, "a5", Number.NaN), 0)
  assert.equal(anchorRequestBase(model, "a4", requestBaseFor([
    assistant("a5", T, { cost: 0 }), assistant("a6", T + 1, { cost: 0 }),
  ], "a5")), 0)
  assert.deepEqual(model.requests.map((r) => r.index), [1, 2])
})

test("task axis labels match the task band and footer across empty tasks", () => {
  const model = buildStatsModel([
    user("u1", 1, "x"), assistant("a1", 2, { completed: 3, cost: 0.01 }),
    user("u2", 10, "x"), assistant("a2", 11, { completed: 12, cost: 0.01 }),
    user("u3", 20, "x"), assistant("a3", 21, { completed: 22, cost: 0.01 }),
    user("u4", 30, "x"), user("u5", 40, "x"),
    assistant("a5", 41, { completed: 42, cost: 0.01 }),
    user("u6", 50, "x"), assistant("a6", 51, { completed: 52, cost: 0.01 }),
  ])
  const rows = renderStatsRows(model, 100, 40, 0, { xAxis: "tasks", zoom: 1 })
  const chart = rows.filter((row) => row.plot === 0 && row.kind === "chart")
  const axis = chart.at(-1).text
  const actual = axis.match(/\d+/g).map(Number)
  // Task 4 is empty; the visible tasks are 3, 5 and 6 — not positions 3,4,5.
  assert.deepEqual(actual, [3, 5, 6])
  assert.match(rows.at(-1).text, /showing tasks 3\u20136/)
})

test("renderStatsRows: the x axis and zoom footer show anchored request numbers", () => {
  const messages = Array.from({ length: 6 }, (_, i) =>
    assistant(`a${i}`, T + i * 10_000, { completed: T + i * 10_000 + 1000, cost: 0.1, tokens: tokens(1, 1) }))
  const model = buildStatsModel(messages, T + 100_000)
  assert.equal(anchorRequestBase(model, model.requests[0].id, 614), 614)
  const rows = renderStatsRows(model, 100, 40, T + 100_000)
  const axis = rows.filter((row) => row.kind === "chart").map((row) => row.text).join("\n")
  // The visible requests are #615..#620: labels come from the model's own
  // numbers, not their 1-based positions in the window.
  assert.ok(axis.includes("615"), axis)
  assert.ok(axis.includes("620"), axis)
  // Zooming keeps the right edge anchored and still reports absolute numbers.
  const zoomed = renderStatsRows(model, 100, 40, T + 100_000, { zoom: 1 })
  const footer = zoomed.map((row) => row.text).find((text) => text.includes("showing"))
  assert.match(footer, /showing 618\u2013620/)
})

test("StatsRpc carries the numbering inputs on both methods", () => {
  for (const method of ["render", "mini"]) {
    assert.equal(StatsRpc.methods[method].input.properties.requestAnchor.type, "string")
    assert.equal(StatsRpc.methods[method].input.properties.requestBase.type, "number")
    assert.equal(StatsRpc.methods[method].input.properties.requestNumbers.type, "array")
    assert.equal(StatsRpc.methods[method].input.properties.requestNumbersAnchor.type, "string")
  }
  assert.equal(StatsRpc.methods.render.output.properties.firstRequestID.type, "string")
  assert.equal(StatsRpc.methods.render.output.properties.requestNumbering.type, "boolean")
})

// ---- bucketValues ----------------------------------------------------------

test("bucketValues folds N values into columns with request-number spans", () => {
  const max = bucketValues([5, 1, 2, 3], 2, "max")
  assert.deepEqual(max.map((b) => b.value), [5, 3])
  assert.deepEqual(max.map((b) => [b.first, b.last]), [[1, 2], [3, 4]])
  const last = bucketValues([5, 1, 2, 3], 2, "last")
  assert.deepEqual(last.map((b) => b.value), [1, 3])
  const mean = bucketValues([0, 50, 100, 100], 2, "mean")
  assert.deepEqual(mean.map((b) => b.value), [25, 100]) // rates fold as means
})

test("bucketValues skips nulls and leaves unknown columns null", () => {
  const buckets = bucketValues([null, 4, null, null], 2, "max")
  assert.equal(buckets[0].value, 4)
  assert.equal(buckets[1].value, null) // no fake 0 for unknown values
  assert.equal(bucketValues([1, 2], 8, "max").length, 2) // never more than N
})

// ---- zoomFrom ---------------------------------------------------------------

test("zoomFrom slides the axis start towards the recent requests", () => {
  assert.equal(zoomFrom(30, 0), 0) // level 0 reaches back to request #1
  assert.equal(zoomFrom(30, 1), 15) // the last 15 of 30 requests
  assert.equal(zoomFrom(30, 2), 22) // ceil(30/4) = 8 kept
  assert.equal(zoomFrom(30, 99), 28) // level caps at 8, window at 2
  assert.equal(zoomFrom(30, -5), 0) // bogus levels are level 0
  assert.equal(zoomFrom(2, 3), 0) // tiny sessions never window
  assert.equal(zoomFrom(0, 3), 0)
})

// ---- renderChart -----------------------------------------------------------

test("renderChart draws bar rows + one x axis row, braille only, clipped to the width", () => {
  const values = Array.from({ length: 30 }, (_, i) => i + 1)
  const chart = renderChart(values, { width: 60, height: 8, fmt: fmtTokens, tone: "info" })
  assert.equal(chart.rows.length, 8 + 1) // bars + a single x axis row
  assert.equal(chart.columns, 30 <= 60 - 4 ? 30 : 56) // one column per request
  for (const row of chart.rows) {
    assert.ok(row.text.length <= 60, row.text)
    assert.ok(!/[\u2500-\u259f]/.test(row.text), row.text) // no block/box chars — ambiguous width
  }
  const bars = chart.rows.slice(0, 8)
  assert.ok(bars.some((row) => row.text.includes("\u28ff"))) // full braille fill
  assert.ok(bars.some((row) => /[\u28c0\u28e4\u28f6]/.test(row.text))) // partial braille fill
  // Chrome first, colored bar runs in the parts (single fallback tone here).
  assert.equal(chart.rows[0].tone, "muted")
  assert.ok(chart.rows[0].parts.some((part) => part.tone === "info"))
  assert.equal(chart.rows[chart.rows.length - 1].tone, "muted")
  // Parts must concatenate back to the row's text.
  for (const row of chart.rows)
    assert.equal(row.parts.map((part) => part.text).join(""), row.text)
})

test("renderChart labels the y axis top/bottom and x axis with request numbers", () => {
  const chart = renderChart([0, 4000, 8000], { width: 50, height: 6, fmt: fmtTokens })
  assert.ok(chart.rows[0].text.trimStart().startsWith("8k"))
  assert.ok(chart.rows[5].text.trimStart().startsWith("0 "))
  const labels = chart.rows[chart.rows.length - 1].text
  assert.ok(labels.includes("1"))
  assert.ok(labels.includes("3"))
})

test("renderChart aggregates dense request streams into wider columns", () => {
  const values = Array.from({ length: 500 }, (_, i) => i)
  const chart = renderChart(values, { width: 36, height: 5, fmt: fmtTokens, aggregate: "last" })
  assert.ok(chart.columns < 500)
  assert.ok(chart.columns <= 36)
  for (const row of chart.rows) assert.ok(row.text.length <= 36, row.text)
})

test("renderChart of no values renders nothing", () => {
  assert.deepEqual(renderChart([], { width: 40, height: 5 }).rows, [])
})

test("renderChart draws a task band with segment markers and labels", () => {
  const values = [1, 2, 3, 4, 5, 6]
  const chart = renderChart(values, {
    width: 36, height: 4, fmt: fmtTokens, tasks: [1, 1, 1, 2, 2, 2],
  })
  assert.equal(chart.rows.length, 4 + 2) // band + bars + one x axis row
  const band = chart.rows[0].text
  assert.equal(band.match(/\u28b8/g).length, 2) // one gridline per task segment
  assert.ok(band.includes("task 1"))
  assert.ok(band.includes("task 2"))
  // The gridlines run through the bars too (right of the y axis), so
  // segments stay visible.
  for (const row of chart.rows.slice(1, 5))
    assert.equal(row.text.slice(5).match(/\u28b8/g).length, 2)
  // No tasks -> no band row, no separators.
  assert.equal(renderChart(values, { width: 36, height: 4, fmt: fmtTokens }).rows.length, 4 + 1)
})

test("renderChart colors each bar column by its request's tone", () => {
  // 4 requests spread over the full width (fat columns): m:0 then m:1.
  const chart = renderChart([1, 2, 3, 4], {
    width: 40, height: 3, fmt: fmtTokens,
    tones: ["m:0", "m:0", "m:1", "m:1"],
  })
  for (const row of chart.rows.slice(0, 3)) {
    const parts = row.parts.filter((part) => part.tone !== "muted")
    assert.deepEqual(parts.map((part) => part.tone), ["m:0", "m:1"])
    assert.equal(parts.reduce((n, part) => n + part.text.length, 0), 35) // bw = 40 - 3 - 2
  }
})

test("renderChart: a narrow task band drops its label but keeps the marker", () => {
  const chart = renderChart([1, 1, 1, 1, 1, 1, 1, 1], {
    width: 36, height: 3, fmt: fmtTokens,
    tasks: [1, 2, 3, 4, 5, 6, 7, 8],
  })
  const band = chart.rows[0].text
  assert.equal(band.match(/\u28b8/g).length, 8) // every request its own task
  assert.ok(!band.includes("task 1")) // single-cell segments fit no label
})

test("renderChart: a forced label width lines charts up, from shifts x labels", () => {
  const a = renderChart([1, 2, 3, 4], { width: 40, height: 3, fmt: fmtTps, labelW: 8 })
  const b = renderChart([1, 2, 3, 4], { width: 40, height: 3, fmt: fmtCost, labelW: 8 })
  // Same label width -> same bar width -> byte-identical x axes.
  assert.equal(a.columns, b.columns)
  assert.equal(a.rows[a.rows.length - 1].text, b.rows[b.rows.length - 1].text)
  assert.ok(a.rows[1].text.startsWith(`${" ".repeat(8)} \u28b8`)) // padded empty label + y axis
  // `from` makes the labels absolute request numbers of a zoomed window.
  const zoomed = renderChart([1, 2, 3, 4], { width: 40, height: 3, fmt: fmtTps, labelW: 8, from: 9 })
  const axis = zoomed.rows[zoomed.rows.length - 1].text
  assert.ok(axis.includes("10"))
  assert.ok(axis.includes("13"))
})

// ---- subagents -------------------------------------------------------------

test("sumSubagents folds the child sessions' own cost and tokens", () => {
  // Session.Info rows: the server stores each child's cost and token totals
  // already aggregated over its whole conversation.
  const subs = sumSubagents([
    { id: "c1", cost: 0.02, tokens: { input: 1000, output: 200, reasoning: 50, cache: { read: 3000, write: 0 } } },
    { id: "c2", cost: "0.005", tokens: { input: 40, output: 10 } },
    { id: "c3" }, // reported no cost/tokens yet
    null,
    "junk",
  ])
  assert.equal(subs.count, 3) // every child counts, even one with no spend yet
  assert.ok(Math.abs(subs.cost - 0.025) < 1e-12) // string cost parses like the messages' costs
  // tin is the prompt side (input + cache reads/writes), same as the charts.
  assert.equal(subs.tin, 1000 + 3000 + 40)
  assert.equal(subs.tout, 200 + 50 + 10) // produced = output + reasoning
})

test("sumSubagents of no children is zero spend", () => {
  assert.deepEqual(sumSubagents([]), { count: 0, cost: 0, tin: 0, tout: 0 })
  assert.deepEqual(sumSubagents(undefined), { count: 0, cost: 0, tin: 0, tout: 0 })
})

// ---- renderStatsRows -------------------------------------------------------

test("renderStatsRows: five screen-filling histograms + a legend", () => {
  const model = buildStatsModel(SCENARIO(), T + 50_000)
  const rows = renderStatsRows(model, 100, 40, T + 50_000)
  assert.equal(rows.length, 40) // one screen: legend + four full-height plots + footer
  for (const row of rows) {
    assert.ok(row.text.length <= 100, row.text)
    assert.ok(!/[\u2500-\u259f]/.test(row.text), row.text) // braille only — no ambiguous-width chars
  }
  const text = rows.map((r) => r.text).join("\n")
  assert.ok(text.includes("cost per request"))
  assert.ok(text.includes("context window after request"))
  assert.ok(text.includes("tokens/sec per request"))
  assert.ok(text.includes("cache hit rate per request"))
  assert.ok(text.includes("3 requests"))
  assert.ok(text.includes("2 tasks"))
  assert.ok(text.includes("task 1")) // the band floats task labels in
  assert.ok(text.includes("\u28b8 = task start"))
  // The legend names every used model with a swatch in its color…
  assert.ok(rows[0].text.startsWith("models \u00b7 "))
  assert.ok(rows[0].text.includes("m1 (3)"))
  assert.ok(rows[0].parts.some((part) => part.tone === "m:0" && part.text.includes("\u28ff")))
  // …and the bars themselves carry the model color as multi-cell runs.
  // (A [XY] char class — /\u28/ would match the literal text "u28".)
  assert.ok(rows.some((row) =>
    row.parts.some((part) => part.tone === "m:0"
      && (part.text.match(/[\u2800-\u28ff]/g) || []).length >= 2)))
  // One screen, all four histograms taking EVERY row but the legend's and
  // the footer's (heights 10/10/9/9 at h=40 — within one row), and all four
  // axes are byte-identical — same request numbers on every chart.
  const axes = rows.filter((row) => row.text.includes("\u28f8")) // the axis corner
  assert.equal(axes.length, 5)
  assert.equal(new Set(axes.map((row) => row.text)).size, 1)
  assert.deepEqual(rows.map((row, i) => (row.text.includes("\u28f8") ? i : -1)).filter((i) => i >= 0),
     [8, 16, 24, 31, 38]) // legend, then five plot blocks (8/8/8/7/7 rows)
  assert.equal(rows[39].tone, "muted") // the totals footer closes the screen
})

test("renderStatsRows: the [+] on a title maximizes one plot to the full screen", () => {
  const model = buildStatsModel(SCENARIO(), T + 50_000)
  const rows = renderStatsRows(model, 100, 40, T + 50_000, { focus: 2 })
  assert.equal(rows.length, 40) // legend + one whole-screen plot + footer
  const text = rows.map((r) => r.text).join("\n")
  assert.ok(text.includes("[-] tokens/sec per request")) // the button flipped
  assert.ok(!text.includes("[+]"))
  assert.ok(!text.includes("context window after request"))
  const axes = rows.map((row, i) => (row.text.includes("\u28f8") ? i : -1)).filter((i) => i >= 0)
  assert.deepEqual(axes, [38]) // the one plot's x axis just above the footer
  assert.equal(rows[39].tone, "muted")
})

test("renderStatsRows titles are [+] buttons, one per plot", () => {
  const model = buildStatsModel(SCENARIO(), T + 50_000)
  const rows = renderStatsRows(model, 100, 40, T + 50_000)
  const titles = rows.filter((row) => row.kind === "title")
  assert.equal(titles.length, 5)
  assert.deepEqual(titles.map((row) => row.plot), [0, 1, 2, 3, 4])
  for (const row of titles) assert.ok(row.text.startsWith("[+] "), row.text)
})

test("renderStatsRows honors the shared display knobs (shades, blocks, model off)", () => {
  const model = buildStatsModel(SCENARIO(), T + 50_000)
  const rows = renderStatsRows(model, 100, 40, T + 50_000,
    { glyphs: "blocks", modelColor: "off", background: "hue" })
  const text = rows.map((r) => r.text).join("\n")
  assert.ok(text.includes("\u2588")) // eighth-block bars (the opt-in set)
  // Value-shade backgrounds and un-tinted ("base") bars, like the mini.
  assert.ok(rows.some((row) => row.parts.some((part) => /^h:\d+$/.test(part.shade ?? ""))))
  assert.ok(rows.some((row) => row.parts.some((part) => part.tone === "base" && /[\u2581-\u2588]/.test(part.text))))
})

test("renderStatsRows: one model strip for the whole screen", () => {
  const model = buildStatsModel(SCENARIO(), T + 50_000)
  // Model history "strip": ONE strip row under all four plots (the sidebar
  // mini shows its single strip the same way), not one per plot.
  const rows = renderStatsRows(model, 100, 40, T + 50_000, { modelColor: "strip" })
  assert.equal(rows.length, 40)
  assert.equal(rows.filter((row) => row.kind === "strip").length, 1)
  assert.equal(rows[38].kind, "strip") // legend + 37 plot rows + strip + footer
  assert.equal(rows[38].text.length, 100) // aligned with the bar area
  assert.ok(rows[38].parts.some((part) => part.tone === "m:0" && part.text.includes("\u28ff")))
  assert.ok(rows[39].text.includes("requests")) // the footer is last
  // A maximized plot keeps the single strip too.
  const focused = renderStatsRows(model, 100, 40, T + 50_000, { modelColor: "strip", focus: 1 })
  assert.equal(focused.length, 40)
  assert.equal(focused.filter((row) => row.kind === "strip").length, 1)
})

test("renderStatsRows: agent history drives the legend, bar tones and the strip", () => {
  const messages = [
    user("u1", T, "one"),
    assistant("a1", T + 1000, {
      completed: T + 2000, agent: "build", model: { id: "model-a" }, cost: 0.1, tokens: tokens(10, 20),
    }),
    user("u2", T + 3000, "two"),
    assistant("a2", T + 4000, {
      completed: T + 5000, agent: "plan", model: { id: "model-b" }, cost: 0.2, tokens: tokens(10, 20),
    }),
  ]
  const model = buildStatsModel(messages, T + 10_000)
  const rows = renderStatsRows(model, 100, 40, T + 10_000, { agentColor: "bar" })
  // The legend flips to the agent list and keeps the old row kind.
  assert.ok(rows[0].text.startsWith("agents \u00b7 "), rows[0].text)
  assert.ok(rows[0].text.includes("build (1)"))
  assert.ok(rows[0].text.includes("plan (1)"))
  assert.ok(!rows[0].text.includes("model-a"))
  const stable = renderStatsRows(model, 100, 40, T + 10_000, { agentColor: "bar", stablePanel: true })
  assert.equal(stable[0].kind, "model-legend")
  assert.ok(stable[0].text.startsWith("agents \u00b7 "))
  // Bars carry agent slots (m:1 = plan), not the model slots.
  assert.ok(rows.some((row) => row.kind === "chart"
    && row.parts.some((part) => part.tone === "m:1" && /[\u2800-\u28ff]/.test(part.text))))
  // Strip mode: ONE row under the plots, agent tones and the agent legend.
  const strip = renderStatsRows(model, 100, 40, T + 10_000, { agentColor: "strip" })
  assert.equal(strip.length, 40)
  const stripRows = strip.filter((row) => row.kind === "strip")
  assert.equal(stripRows.length, 1)
  assert.ok(strip[0].text.startsWith("agents \u00b7 "))
  assert.ok(stripRows[0].parts.some((part) => part.tone === "m:1"))
  // With agent history off, every model mode is byte-identical to before.
  for (const modelColor of ["bar", "strip", "off"]) {
    assert.deepEqual(
      renderStatsRows(model, 100, 40, T + 10_000, { modelColor, agentColor: "off" }),
      renderStatsRows(model, 100, 40, T + 10_000, { modelColor }))
    assert.ok(renderStatsRows(model, 100, 40, T + 10_000, { modelColor, agentColor: "off" })[0]
      .text.startsWith("models \u00b7 "))
  }
})

test("renderStatsRows: the separate subagent plot colors by the child agent", () => {
  const messages = [
    user("u1", T, "one"),
    assistant("a1", T + 1000, {
      completed: T + 2000, agent: "general", model: { id: "model-a" }, cost: 1, tokens: tokens(10, 10),
    }),
    user("u2", T + 3000, "two"),
    assistant("a2", T + 4000, {
      completed: T + 5000, agent: "general", model: { id: "model-b" }, cost: 1, tokens: tokens(10, 10),
    }),
    user("u3", T + 6000, "three"),
    assistant("a3", T + 7000, {
      completed: T + 8000, agent: "general", model: { id: "model-a" }, cost: 1, tokens: tokens(10, 10),
    }),
  ]
  const now = T + 10_000
  const model = buildStatsModel(messages, now)
  const snapshot = { complete: true, countComplete: true, usageComplete: true, count: 3, cost: 6,
    tin: 0, tout: 0, unattributed: 0,
    byRequest: [{ id: "a1", cost: 2 }, { id: "a2", cost: 3 }, { id: "a3", cost: 1 }],
    records: [
      { id: "c1", cost: 2, tin: 0, tout: 0, usageKnown: true, owner: "a1", ancestors: [], agent: "explore" },
      { id: "c2", cost: 3, tin: 0, tout: 0, usageKnown: true, owner: "a2", ancestors: [], agent: "review" },
      { id: "c3", cost: 1, tin: 0, tout: 0, usageKnown: true, owner: "a3", ancestors: [] },
    ] }
  assert.equal(applyAttribution(model, snapshot), true)
  assert.deepEqual(model.agents.map((a) => a.agent), ["general", "explore", "review"])
  const rows = renderStatsRows(model, 100, 40, now, { agentColor: "bar", costDisplay: "separate" })
  // The existing agent legend gains the child agents.
  assert.ok(rows[0].text.startsWith("agents \u00b7 "))
  assert.ok(rows[0].text.includes("explore (1)"))
  assert.ok(rows[0].text.includes("review (1)"))
  const glyph = /[\u2800-\u28ff]/
  const sub = rows.filter((row) => row.kind === "chart" && row.plot === 1)
  // Child slots color the separate plot; the agent-less third request falls
  // back to its parent agent slot.
  assert.ok(sub.some((row) => row.parts.some((part) => part.tone === "m:1" && glyph.test(part.text))))
  assert.ok(sub.some((row) => row.parts.some((part) => part.tone === "m:2" && glyph.test(part.text))))
  // The agent-less third request falls back to its parent agent slot (its
  // value sits at the range floor, so the run may be blank in this chart).
  assert.ok(sub.some((row) => row.parts.some((part) => part.tone === "m:0")))
  // Every other plot keeps the parent agent channel.
  const parent = rows.filter((row) => row.kind === "chart" && row.plot === 0)
  assert.ok(parent.some((row) => row.parts.some((part) => part.tone === "m:0" && glyph.test(part.text))))
  assert.ok(!parent.some((row) => row.parts.some((part) => (part.tone === "m:1" || part.tone === "m:2") && glyph.test(part.text))))
  // Cumulative mode is a running total but the color stays the request's
  // LOCAL child agent.
  const cum = renderStatsRows(model, 100, 40, now, {
    agentColor: "bar", costDisplay: "separate", costMode: "cumulative",
  })
  const cumSub = cum.filter((row) => row.kind === "chart" && row.plot === 1)
  assert.ok(cumSub.some((row) => row.parts.some((part) => part.tone === "m:1")))
  assert.ok(cumSub.some((row) => row.parts.some((part) => part.tone === "m:2")))
  // Even a maximized separate plot keeps the ONE strip on the parent channel.
  const focused = renderStatsRows(model, 100, 40, now, {
    agentColor: "strip", costDisplay: "separate", focus: 1,
  })
  const stripRow = focused.find((row) => row.kind === "strip")
  assert.ok(stripRow)
  assert.deepEqual([...new Set(stripRow.parts.map((part) => part.tone))].sort(), ["m:0", "muted"])
  // Agent history off is byte-identical to omitting the option.
  for (const costMode of ["per-request", "cumulative"]) {
    assert.deepEqual(
      renderStatsRows(model, 100, 40, now, { costDisplay: "separate", costMode, agentColor: "off" }),
      renderStatsRows(model, 100, 40, now, { costDisplay: "separate", costMode }))
  }
})

test("renderStatsRows splits folded columns across the braille dot columns", () => {
  // 50 requests over a narrow panel: columns fold pairs of requests, and in
  // the braille set each half keeps its own dot column (older left) — mixed
  // half-fill patterns appear only in split mode, never in the plain
  // fill/axis vocabulary.
  const messages = []
  for (let i = 0; i < 50; i++)
    messages.push(assistant(`a${i}`, T + i * 1000, { cost: i % 2 ? 40 : 1, tokens: tokens(i % 2 ? 5000 : 100, 10) }))
  const model = buildStatsModel(messages, T + 100_000)
  const rows = renderStatsRows(model, 40, 40, T + 100_000)
  const plain = new Set([" ", "\u28c0", "\u28e4", "\u28f6", "\u28ff", "\u28b8", "\u28f8"])
  assert.ok(rows.some((row) =>
    [...row.text].some((ch) => ch >= "\u2800" && ch <= "\u28ff" && !plain.has(ch))))
})

test("renderStatsRows zoom windows the axes but keeps session totals", () => {
  const model = buildStatsModel(SCENARIO(), T + 50_000)
  const rows = renderStatsRows(model, 100, 40, T + 50_000, { zoom: 1 })
  // 3 requests at level 1 -> the last 2 (requests 2..3) fill the axes.
  const axis = rows.find((row) => row.text.includes("\u28f8")).text
  assert.ok(axis.includes("2"))
  assert.ok(axis.includes("3"))
  const text = rows.map((r) => r.text).join("\n")
  assert.ok(text.includes("\u00b7 showing 2\u20133")) // the window marker trails the footer
  assert.ok(text.includes("75\u00a2 total")) // the head keeps the session-wide total (fmtCost)
})

test("renderStatsRows: subagent spend gets its own labelled line", () => {
  const model = buildStatsModel(SCENARIO(), T + 50_000)
  model.subagents = { count: 2, cost: 0.1, tin: 4000, tout: 500 }
  const rows = renderStatsRows(model, 100, 40, T + 50_000)
  // The line is carved out of the plots' share — the screen stays full.
  assert.equal(rows.length, 40)
  const line = rows.find((row) => row.text.startsWith("subagents \u00b7 "))
  assert.ok(line, rows.map((r) => r.text).join("\n"))
  assert.ok(line.text.includes("2 sessions"))
  assert.ok(line.text.includes("10\u00a2")) // its own spend
  assert.ok(line.text.includes("4k in / 500 out"))
  assert.ok(line.text.includes("total with subagents 85\u00a2"))
  // It sits directly above the totals footer.
  assert.equal(rows.at(-2).text, line.text)
  // Combined mode folds the child spend into the single cost series, so the
  // title names the total; the sibling line still breaks the sum down.
  const text = rows.map((r) => r.text).join("\n")
  assert.ok(text.includes("85\u00a2 total"))
  assert.ok(!text.includes("75\u00a2 main"))
  // …and the footer adds the two spends up explicitly.
  assert.ok(rows.at(-1).text.includes("cost 75\u00a2 + 10\u00a2 subagents = 85\u00a2"))
})

test("renderStatsRows: no subagents means no subagent line", () => {
  const model = buildStatsModel(SCENARIO(), T + 50_000)
  const rows = renderStatsRows(model, 100, 40, T + 50_000)
  assert.equal(rows.length, 40)
  assert.ok(!rows.some((row) => row.text.startsWith("subagents \u00b7 ")))
  assert.ok(!rows.at(-1).text.includes("subagent"))
  // With nothing to add up, the cost title keeps calling the figure the total.
  assert.ok(rows.some((row) => row.text.includes("75\u00a2 total")))
})

test("renderStatsRows: the cost chart follows the menu's cost values", () => {
  const model = buildStatsModel(
    [0, 1, 2].map((i) => assistant(`a${i}`, T + (i + 1) * 1000, { cost: (i + 1) / 10 })),
    T + 50_000,
  )
  // Per request (the default): 10c/20c/30c — the axis names the window's
  // max (30c) and min (10c).
  const base = renderStatsRows(model, 100, 40, T + 50_000).map((row) => row.text).join("\n")
  assert.ok(base.includes("cost per request"))
  assert.ok(base.includes("30\u00a2"))
  assert.ok(!base.includes("35\u00a2"))
  // Cumulative: running totals 10c/30c/60c — max 60c, mid 35c.
  const cum = renderStatsRows(model, 100, 40, T + 50_000, { costMode: "cumulative" }).map((row) => row.text).join("\n")
  assert.ok(cum.includes("cumulative cost"))
  assert.ok(cum.includes("35\u00a2"))
})

test("renderStatsRows: empty sessions say so, no charts", () => {
  const rows = renderStatsRows(buildStatsModel([], T), 80, 30, T)
  assert.equal(rows.length, 1)
  assert.match(rows[0].text, /no requests yet/)
})

test("renderStatsRows clips to the width and honors narrow/tall clamps", () => {
  const model = buildStatsModel(SCENARIO(), T)
  for (const row of renderStatsRows(model, 20, 500, T)) assert.ok(row.text.length <= 36)
  const tall = renderStatsRows(model, 100, 500, T)
  assert.equal(tall.length, 200) // clampHeight caps the one screen at 200 rows
})

test("clipLine trims to the width", () => {
  assert.equal(clipLine("abcdef", 3), "abc")
  assert.equal(clipLine("abc", 10), "abc")
})

test("fmtCost/fmtTokens/fmtTps/fmtPct format for the axis labels", () => {
  assert.equal(fmtCost(0), "0\u00a2")
  assert.equal(fmtCost(1.5), "$1.50")
  assert.equal(fmtCost(0.2), "20\u00a2")
  assert.equal(fmtCost(0.025), "2.5\u00a2") // tip precision under a dollar
  assert.equal(fmtCost(0.0031), "0.31\u00a2")
  assert.equal(fmtTokens(999), "999")
  assert.equal(fmtTokens(1500), "1.5k")
  assert.equal(fmtTokens(2_500_000), "2.5M")
  assert.equal(fmtTps(0), "0/s")
  assert.equal(fmtTps(1500), "1.5k/s")
  assert.equal(fmtPct(0), "0%")
  assert.equal(fmtPct(66.666), "67%")
  assert.equal(fmtPct(null), "0%") // unknown labels read as the zero tick
})

// ---- renderMiniRows (sidebar mini) -----------------------------------------

test("clampMiniWidth fits the request window to the sidebar column", () => {
  assert.equal(clampMiniWidth(1), 4)
  assert.equal(clampMiniWidth(10_000), 512)
  assert.equal(clampMiniWidth(39.6), 40)
  assert.equal(clampMiniWidth("bogus"), DEFAULT_WIDTH)
  assert.equal(clampMiniWidth(undefined), DEFAULT_WIDTH)
})

test("StatsRpc also carries the sstats/mini contract (sessionID + width)", () => {
  assert.deepEqual(StatsRpc.methods.mini.input.required, ["sessionID"])
  assert.equal(StatsRpc.methods.mini.input.properties.width.type, "number")
  assert.equal(StatsRpc.methods.mini.input.properties.height, undefined) // MINI_ROWS by construction
  assert.equal(StatsRpc.methods.mini.input.properties.glyphs, undefined) // braille everywhere, no probe
  assert.equal(StatsRpc.methods.mini.output, StatsRpc.methods.render.output) // shared envelope
  // The TUI supplies the same sanitized child snapshot to the mini; without
  // this input the schema rejected it and the mini stayed main-cost only.
  assert.equal(StatsRpc.methods.mini.input.properties.attribution,
    StatsRpc.methods.render.input.properties.attribution)
  assert.equal(StatsRpc.methods.mini.input.additionalProperties, false)
  assert.ok(StatsRpc.methods.mini.errors.no_session)
  assert.ok(StatsRpc.methods.mini.errors.fetch_failed)
})

test("heatTone names the fine value shades: monotone and clamped", () => {
  assert.equal(heatTone(0), "h:0")
  assert.equal(heatTone(1), `h:${HEAT_LEVELS - 1}`)
  assert.equal(heatTone(null), "h:0") // unknown reads as the floor (cells stay blank)
  assert.equal(heatTone(-5), "h:0")
  assert.equal(heatTone(5), `h:${HEAT_LEVELS - 1}`)
  const mid = Number(heatTone(0.5).slice(2))
  assert.ok(mid > 0 && mid < HEAT_LEVELS - 1)
  assert.ok(Number(heatTone(0.2).slice(2)) < mid)
  assert.ok(mid < Number(heatTone(0.8).slice(2)))
})

test("renderMiniRows: four two-row plots, height coarse and shade fine", () => {
  const model = buildStatsModel(SCENARIO(), T)
  const rows = renderMiniRows(model, 10)
  assert.equal(rows.length, MINI_ROWS) // two rows per plot
  for (const row of rows) {
    assert.equal(row.text.length, 10)
    assert.match(row.text, /^[ \u2800-\u28ff]+$/)
    assert.equal(row.parts.map((p) => p.text).join(""), row.text)
  }
  // The cache-rate plot scales to its window's min..max: hits [66.7%,
  // 75%, 0%] -> 7 and 8 of 8 dot rows (the min draws no bar), shades
  // [h:28, h:31, h:0] as the parts' BACKGROUND.  A
  // KNOWN zero draws no bar but keeps its shade and model — only padding
  // is muted.
  assert.equal(rows[6].text, "\u28f6\u28ff" + " ".repeat(8))
  assert.equal(rows[7].text, "\u28ff\u28ff" + " ".repeat(8))
  for (const row of [rows[6], rows[7]]) {
    assert.deepEqual(row.parts.map((p) => p.shade), ["h:28", "h:31", "h:0", undefined])
    // The dots' FOREGROUND carries the model (SCENARIO is all one model).
    assert.deepEqual(row.parts.map((p) => p.tone), ["m:0", "m:0", "m:0", "muted"])
  }
})

test("renderMiniRows: one request per cell, window = the last N", () => {
  const messages = Array.from({ length: 10 }, (_, i) =>
    assistant(`a${i}`, T + i * 10_000, {
      completed: T + i * 10_000 + 1000,
      cost: (i + 1) / 10,
      tokens: tokens(1, 1),
    }))
  const model = buildStatsModel(messages, T + 100_000)
  const rows = renderMiniRows(model, 4)
  // width 4 -> window #7..#10, one request per cell: costs [0.7, 0.8,
  // 0.9, 1.0] over their own min..max -> 0, 3, 6, 8 of 8 dot rows (the
  // window's min sits on the floor).  A window that wrongly started at
  // request 1 (cost 0.1) would read differently.
  // The max cell saturates at full height (the underline below separates
  // the plots).
  assert.equal(rows[0].text, "  \u28e4\u28ff")
  assert.equal(rows[1].text, " \u28f6\u28ff\u28ff")
  assert.deepEqual(rows[0].tips, [
    "#7 70\u00a2",
    "#8 80\u00a2",
    "#9 90\u00a2",
    "#10 $1.00",
  ])
  assert.deepEqual(rows[1].tips, rows[0].tips) // both rows of one bar
})

test("renderMiniRows: anchored numbering leaves the window and bars unchanged", () => {
  const messages = Array.from({ length: 10 }, (_, i) =>
    assistant(`a${i}`, T + i * 10_000, {
      completed: T + i * 10_000 + 1000,
      cost: (i + 1) / 10,
      tokens: tokens(1, 1),
    }))
  const plain = buildStatsModel(messages, T + 100_000)
  const anchored = buildStatsModel(messages, T + 100_000)
  // 128 requests came before this window in the full session.
  assert.equal(anchorRequestBase(anchored, anchored.requests[0].id, 128), 128)
  const before = renderMiniRows(plain, 4)
  const after = renderMiniRows(anchored, 4)
  // The window is still the last four requests: same cells, same bars.
  assert.deepEqual(after.map((row) => row.text), before.map((row) => row.text))
  assert.deepEqual(before[0].tips, ["#7 70\u00a2", "#8 80\u00a2", "#9 90\u00a2", "#10 $1.00"])
  assert.deepEqual(after[0].tips, ["#135 70\u00a2", "#136 80\u00a2", "#137 90\u00a2", "#138 $1.00"])
  assert.equal(after[0].tips.length, before[0].tips.length)
})

test("renderMiniRows: each cell's dots carry its request's model color", () => {
  const models = ["alpha", "alpha", "alpha", "beta", "alpha", "beta", "beta", "beta"]
  const model = buildStatsModel(models.map((id, i) =>
    assistant(`a${i}`, T + i * 10_000, {
      completed: T + i * 10_000 + 1000,
      cost: 0.1,
      model: { id },
      tokens: tokens(1, 1),
    })), T + 100_000)
  const rows = renderMiniRows(model, 4) // one request per cell
  // 8 requests at width 4 -> window #5..#8 = alpha,beta,beta,beta: cell 0
  // keeps its own model and identical tone+shade cells merge into one part
  // per model run.
  assert.deepEqual(rows[0].parts.map((p) => p.tone), ["m:0", "m:1"])
  assert.deepEqual(rows[1].parts.map((p) => p.tone), ["m:0", "m:1"])
  assert.deepEqual(rows[0].parts.map((p) => p.text), ["\u28ff", "\u28ff\u28ff\u28ff"])
  // The plot tips keep the values — the model lives in the dot color.
  assert.deepEqual(rows[0].tips, ["#5 10\u00a2", "#6 10\u00a2", "#7 10\u00a2", "#8 10\u00a2"])
})

test("renderMiniRows: no folding — every request keeps its own bar", () => {
  const requests = Array.from({ length: 8 }, (_, i) => ({
    index: i + 1, modelSlot: 0, cost: i % 2 ? 3 : 1,
    context: null, tps: null, hit: i % 2 ? 100 : 0,
  }))
  const rows = renderMiniRows({ requests }, 4) // one per cell
  // window #5..#8 alternates cost 1,3,1,3 — the spikes stand alone (the
  // min draws no bar, the max fills both rows) instead of folding into
  // neighbors.
  assert.equal(rows[0].text, " \u28ff \u28ff")
  assert.equal(rows[1].text, " \u28ff \u28ff")
  // The rate rows draw their own request too: hit 0,100,0,100 — a known
  // zero draws no bar (the cell keeps its model color and the floor shade)
  // while 100% fills both rows.
  assert.equal(rows[6].text, " \u28ff \u28ff")
  assert.equal(rows[7].text, " \u28ff \u28ff")
  assert.deepEqual(rows[7].parts.map((p) => p.shade), ["h:0", "h:31", "h:0", "h:31"])
  assert.deepEqual(rows[7].parts.map((p) => p.tone), ["m:0", "m:0", "m:0", "m:0"])
  assert.deepEqual(rows[7].tips, ["#5 0%", "#6 100%", "#7 0%", "#8 100%"])
})

test("renderMiniRows: a full-scale bar fills both rows — the underline separates the plots", () => {
  const requests = Array.from({ length: 8 }, (_, i) => ({
    index: i + 1, modelSlot: 0, cost: 1, context: 1, tps: 1, hit: 100, durationSec: 1,
  }))
  const rows = renderMiniRows({ requests }, 4)
  assert.equal(rows.length, MINI_ROWS)
  // Separation is the TUI's underline at each plot's baseline, not a
  // reserved glyph band: a full-scale bar fills its top row to the ceiling
  // (8 of 8 dot rows).
  for (let i = 0; i < rows.length; i += 2) {
    assert.equal(rows[i].text, "\u28ff".repeat(4))
    assert.equal(rows[i + 1].text, "\u28ff".repeat(4))
  }
})

test("renderMiniRows: empty sessions render nothing", () => {
  assert.deepEqual(renderMiniRows(buildStatsModel([], T), 20), [])
})

test("renderMiniRows: hover tips list every request of a cell, short and clipped", () => {
  const rows = renderMiniRows(buildStatsModel(SCENARIO(), T), 10)
  assert.equal(StatsRpc.methods.mini.output.properties.rows.items.properties.tips.items.type, "string")
  // One request per cell here.  SHORT entries (the
  // hovered row already says which plot it is): the cents glyph under $1,
  // compact units, no dangling .0.
  assert.deepEqual(rows[0].tips, ["#1 25\u00a2", "#2 50\u00a2", "#3 0\u00a2"])
  assert.deepEqual(rows[2].tips, ["#1 4.8k tok", "#2 8.3k tok", "#3 550 tok"])
  assert.deepEqual(rows[4].tips, ["#1 33.3 TPS", "#2 33.3 TPS", "#3 unknown"])
  assert.deepEqual(rows[6].tips, ["#1 66.7%", "#2 75%", "#3 0%"])
  // Both rows of one bar carry the same cell tips (either row hovers).
  assert.deepEqual(rows[1].tips, rows[0].tips)
  assert.deepEqual(rows[7].tips, rows[6].tips)
  // Regression guard for the wrap complaint: no tip may exceed the 24-column
  // floor (wider sidebars get wider tips - see the next test).
  for (const tip of rows.flatMap((row) => row.tips)) assert.ok(tip.length <= 24, tip)
})

test("renderMini: tips use the sidebar's width instead of a fixed 24 columns", () => {
  const model = { requests: Array.from({ length: 128 }, (_, i) => ({
    index: i + 1, modelSlot: 0, cost: 0.25, context: 1200, tps: null, hit: null,
  })) }
  const { rows } = renderMini(model, 32, { rowsPerPlot: 1, packing: "fit" })
  // 128 requests folded 4 per cell (one row per plot -> no label gutter).
  // A multi-request tip reads as "#1\u20134 [min,max] ~avg" — min/max bare,
  // units only after the average; the context one runs past the old
  // 24-column cap (26 columns — real sidebars are wider).
  assert.equal(rows[0].tips[0], "#1\u20134 [25,25] ~25\u00a2")
  assert.equal(rows[1].tips[0], "#1\u20134 [1.2k,1.2k] ~1.2k tok")
  assert.ok(rows[1].tips[0].length > 24, rows[1].tips[0])
  for (const tip of rows.flatMap((row) => row.tips)) assert.ok(tip.length <= 32, tip)
})

test("renderMiniRows: hover numbering follows the recent window, not its cell index", () => {
  const model = { requests: Array.from({ length: 10 }, (_, i) => ({
    index: i + 1, modelSlot: 0, cost: i / 10, context: null, tps: null, hit: null,
  })) }
  const rows = renderMiniRows(model, 4)
  // width 4 -> window #7..#10, one request per cell.
  assert.deepEqual(rows[0].tips, [
    "#7 60\u00a2",
    "#8 70\u00a2",
    "#9 80\u00a2",
    "#10 90\u00a2",
  ])
  assert.equal(rows[3].tips[0], "#7 unknown")
  assert.equal(rows[3].tips.length, 4) // one tip per cell
  assert.equal(rows[6].tips[0], "#7 unknown")
  assert.deepEqual(rows[1].tips, rows[0].tips) // the bottom row repeats them
})

test("miniHoverText: screen coordinates select the column; padding has no tooltip", () => {
  const row = { tips: ["first", "second"] }
  assert.equal(miniHoverText(row, 70, 70), "first")
  assert.equal(miniHoverText(row, 71, 70), "second")
  assert.equal(miniHoverText(row, 72, 70), "")
  assert.equal(miniHoverText(row, 69, 70), "")
  assert.equal(miniHoverText(row, undefined, 70), "")
  assert.equal(miniHoverText(row, 70, NaN), "")
  assert.equal(miniHoverText(undefined, 70, 70), "")
  assert.equal(miniHoverText({ text: "old server" }, 70, 70), "")
})

// ---- mini display options (the /sstats-mini menu) ---------------------------

test("miniOptions: defaults are the old fixed behavior; junk degrades to them", () => {
  const def = miniOptionDefaults()
  assert.deepEqual(miniOptions(undefined), def)
  assert.deepEqual(miniOptions({ nonsense: 1 }), def)
  assert.equal(def.rowsPerPlot, 2)
  assert.equal(def.packing, 1)
  assert.equal(def.glyphs, "braille")
  assert.equal(def.background, "none")
  assert.equal(def.luma, 0.5)
  // Enum junk falls back to the default; string values coerce.
  assert.equal(miniOptions({ rowsPerPlot: 9 }).rowsPerPlot, 2)
  assert.equal(miniOptions({ rowsPerPlot: "3" }).rowsPerPlot, 3)
  assert.equal(miniOptions({ packing: "fit" }).packing, "fit")
  assert.equal(miniOptions({ packing: "bogus" }).packing, 1)
  assert.equal(miniOptions({ packing: 20 }).packing, 20)
  assert.equal(miniOptions({ packing: "40" }).packing, 40)
  assert.equal(miniOptions({ packing: 30 }).packing, 1)
  // Ranges clamp to their bounds and snap to the step grid.
  assert.equal(miniOptions({ luma: 5 }).luma, 0.8)
  assert.equal(miniOptions({ luma: 0.05 }).luma, 0.15)
  assert.equal(miniOptions({ luma: 0.523 }).luma, 0.5)
  assert.equal(miniOptions({ sharpen: 0.74 }).sharpen, 0.75)
  // Model colors: the theme mix by default, or one fixed theme-independent palette.
  assert.equal(miniOptions().modelPalette, "theme")
  assert.equal(miniOptions({ modelPalette: "fixed" }).modelPalette, "fixed")
  assert.equal(miniOptions({ modelPalette: "bogus" }).modelPalette, "theme")
  // At least one plot stays visible; legacy booleans map onto the styles.
  assert.equal(miniOptions({ plotCost: false, plotContext: false, plotTps: false, plotHit: false, plotDuration: false }).plotCost, "bar")
  assert.equal(miniOptions({ plotCost: true, plotHit: false }).plotCost, "bar")
  assert.equal(miniOptions({ plotCost: true, plotHit: false }).plotHit, "off")
})

test("miniOptions: legacy modelColor/agentColor bags migrate to one channel plus one style", () => {
  // The schema exposes exactly the two new rows, with the requested labels.
  const row = (id) => MINI_OPTIONS.find((opt) => opt.id === id)
  assert.equal(row("historyBy").label, "history by")
  assert.deepEqual(row("historyBy").values, ["model", "agent"])
  assert.deepEqual(row("historyBy").labels, ["model", "agent"])
  assert.equal(row("historyStyle").label, "history style")
  assert.deepEqual(row("historyStyle").values, ["bar", "strip", "off"])
  assert.deepEqual(row("historyStyle").labels, ["bar foreground", "strip row", "off"])
  assert.equal(row("modelColor"), undefined)
  assert.equal(row("agentColor"), undefined)
  assert.equal(miniOptionDefaults().historyBy, "model")
  assert.equal(miniOptionDefaults().historyStyle, "bar")

  const migrated = (raw) => {
    const o = miniOptions(raw)
    return [o.historyBy, o.historyStyle]
  }
  // Legacy model-only bags keep their exact old behavior.
  assert.deepEqual(migrated({ modelColor: "bar" }), ["model", "bar"])
  assert.deepEqual(migrated({ modelColor: "strip" }), ["model", "strip"])
  assert.deepEqual(migrated({ modelColor: "off" }), ["model", "off"])
  assert.deepEqual(migrated({ modelColor: "strip", agentColor: "off" }), ["model", "strip"])
  // Legacy agent-on bags select and style the agent channel.
  assert.deepEqual(migrated({ agentColor: "bar" }), ["agent", "bar"])
  assert.deepEqual(migrated({ agentColor: "strip" }), ["agent", "strip"])
  // The user's both-on config rendered agents while claiming model coloring;
  // it migrates to exactly what was visible: agent/bar.
  assert.deepEqual(migrated({ modelColor: "bar", agentColor: "bar" }), ["agent", "bar"])
  assert.deepEqual(migrated({ modelColor: "strip", agentColor: "bar" }), ["agent", "bar"])
  // Both off is the model channel, off.
  assert.deepEqual(migrated({ modelColor: "off", agentColor: "off" }), ["model", "off"])
  // Junk and partial bags fall back to model/bar (or the valid legacy half).
  assert.deepEqual(migrated({ modelColor: "bogus", agentColor: "junk" }), ["model", "bar"])
  assert.deepEqual(migrated({ modelColor: "off", agentColor: "junk" }), ["model", "off"])
  assert.deepEqual(migrated({ agentColor: true }), ["model", "bar"])
  // A new key wins over the legacy key it replaces, key by key.
  assert.deepEqual(migrated({ historyBy: "model", historyStyle: "strip", modelColor: "off", agentColor: "bar" }),
    ["model", "strip"])
  assert.deepEqual(migrated({ historyBy: "agent", historyStyle: "off", modelColor: "bar", agentColor: "off" }),
    ["agent", "off"])
  assert.deepEqual(migrated({ historyBy: "agent", modelColor: "strip" }), ["agent", "strip"])
  // Invalid new values fall back to the legacy migration.
  assert.deepEqual(migrated({ historyBy: "junk", modelColor: "strip", agentColor: "off" }), ["model", "strip"])
  assert.deepEqual(migrated({ historyStyle: "junk", agentColor: "strip" }), ["agent", "strip"])
  // Only the new schema survives: a save can never write the legacy keys.
  for (const raw of [{ modelColor: "bar", agentColor: "off" }, { modelColor: "bar", agentColor: "bar" }]) {
    const o = miniOptions(raw)
    assert.equal("modelColor" in o, false)
    assert.equal("agentColor" in o, false)
  }
})

test("miniOptions: rowsPerPlot up to 5 clamps like the rest", () => {
  assert.equal(miniOptions({ rowsPerPlot: "5" }).rowsPerPlot, 5)
  assert.equal(miniOptions({ rowsPerPlot: 6 }).rowsPerPlot, 2)
  // The menu's two sections come straight off the schema; the shared one
  // holds every knob both views honor (the uniformity contract).
  assert.deepEqual([...new Set(MINI_OPTIONS.map((opt) => opt.scope))], ["both", "sidebar"])
  const shared = new Set(MINI_OPTIONS.filter((opt) => opt.scope === "both").map((opt) => opt.id))
  for (const id of ["glyphs", "background", "fold", "sharpen", "historyBy", "historyStyle", "modelPalette"])
    assert.ok(shared.has(id), id)
})

test("history helpers: one channel and one style, clamped independently", () => {
  const models = [{ model: "model-a", slot: 0, requests: 2 }]
  const agents = [{ agent: "build", slot: 0, requests: 2 }]
  const model = { models, agents }
  // Defaults and junk: model channel, bar style.
  assert.equal(historyBy(), "model")
  assert.equal(historyBy({}), "model")
  assert.equal(historyBy({ historyBy: "junk" }), "model")
  assert.equal(historyBy({ historyBy: "agent" }), "agent")
  assert.equal(historyBy({ historyBy: "model" }), "model")
  // Legacy keys are not read by the helpers: miniOptions() migrates first.
  assert.equal(historyBy({ agentColor: "bar" }), "model")
  assert.equal(historyColor({ modelColor: "off" }), "bar")
  assert.equal(historyColor(), "bar")
  assert.equal(historyColor({}), "bar")
  assert.equal(historyColor({ historyStyle: "bogus" }), "bar")
  assert.equal(historyColor({ historyStyle: "off" }), "off")
  assert.equal(historyColor({ historyStyle: "strip" }), "strip")
  // The two selectors are orthogonal: any channel with any style.
  for (const by of ["model", "agent"])
    for (const style of ["bar", "strip", "off"]) {
      const bag = { historyBy: by, historyStyle: style }
      assert.equal(historyBy(bag), by)
      assert.equal(historyColor(bag), style)
    }
  // The legend/entries follow the channel.
  assert.equal(historyEntries(model, {}), models)
  assert.equal(historyEntries(model, { historyBy: "model" }), models)
  assert.equal(historyEntries(model, { historyBy: "junk" }), models)
  assert.equal(historyEntries(model, { historyBy: "agent" }), agents)
  // Per-request slots and names: agent on the agent channel, model otherwise.
  const req = { model: "model-a", agent: "build", modelSlot: 2, agentSlot: 1 }
  assert.equal(historySlotOf(req, {}), 2)
  assert.equal(historySlotOf(req, { historyBy: "model" }), 2)
  assert.equal(historySlotOf(req, { historyBy: "agent" }), 1)
  assert.equal(historyNameOf(req, {}), "model-a")
  assert.equal(historyNameOf(req, { historyBy: "agent" }), "build")
  assert.equal(historyNameOf({ modelSlot: 0, agentSlot: 0 }, {}), "unknown")
})

test("miniOptions: per-plot styles are 3-way enums with legacy boolean support", () => {
  // Defaults: every plot keeps the classic two-row bar.
  assert.equal(miniOptionDefaults().plotCost, "bar")
  assert.equal(miniOptionDefaults().plotHit, "bar")
  // Older options.json files stored on/off booleans.
  assert.equal(miniOptions({ plotHit: true }).plotHit, "bar")
  assert.equal(miniOptions({ plotHit: false }).plotHit, "off")
  // Native enum values pass; junk falls back to "bar".
  assert.equal(miniOptions({ plotHit: "heat" }).plotHit, "heat")
  assert.equal(miniOptions({ plotHit: "off" }).plotHit, "off")
  assert.equal(miniOptions({ plotHit: "bogus" }).plotHit, "bar")
})

test("miniOptions: all-off still keeps one plot, in either spelling", () => {
  const off = { plotCost: "off", plotContext: "off", plotTps: "off", plotHit: "off", plotDuration: "off" }
  assert.equal(miniOptions(off).plotCost, "bar")
  const legacy = { plotCost: false, plotContext: false, plotTps: false, plotHit: false, plotDuration: false }
  assert.equal(miniOptions(legacy).plotCost, "bar")
  // Only the forced fallback comes back; the rest stay hidden.
  assert.equal(miniOptions(off).plotHit, "off")
  assert.equal(miniOptions(legacy).plotDuration, "off")
})

test("plotOverrides: defaults carry an empty map and the sanitizer keeps only known fields", () => {
  assert.deepEqual(PLOT_IDS, ["cost", "subagent", "context", "tps", "hit", "duration"])
  assert.deepEqual(miniOptionDefaults().plotOverrides, {})
  assert.deepEqual(plotOverrides(undefined), {})
  assert.deepEqual(plotOverrides(null), {})
  assert.deepEqual(plotOverrides("junk"), {})
  assert.deepEqual(plotOverrides([{ rows: 1 }]), {})
  // A full valid entry survives; unknown keys drop.
  assert.deepEqual(
    plotOverrides({ hit: { rows: "3", glyphs: "blocks", shade: false, bogus: 1 } }),
    { hit: { rows: 3, glyphs: "blocks", shade: false } })
  // Junk plot ids and non-object entries drop.
  assert.deepEqual(plotOverrides({ junk: { rows: 2 }, hit: [1, 2], tps: "blocks" }), {})
  // rows clamps and rounds; booleans, null and blank strings must not coerce.
  assert.equal(plotOverrides({ hit: { rows: 0 } }).hit.rows, 1)
  assert.equal(plotOverrides({ hit: { rows: 9 } }).hit.rows, 5)
  assert.equal(plotOverrides({ hit: { rows: 2.6 } }).hit.rows, 3)
  assert.equal(plotOverrides({ hit: { rows: "3" } }).hit.rows, 3)
  assert.deepEqual(plotOverrides({ hit: { rows: "x" } }), {})
  assert.deepEqual(plotOverrides({ hit: { rows: true } }), {})
  assert.deepEqual(plotOverrides({ hit: { rows: null } }), {})
  assert.deepEqual(plotOverrides({ hit: { rows: "" } }), {})
  assert.deepEqual(plotOverrides({ hit: { rows: "   " } }), {})
  // glyphs/shade accept only their literals; an empty entry is omitted.
  assert.deepEqual(plotOverrides({ hit: { glyphs: "quad" } }), {})
  assert.deepEqual(plotOverrides({ hit: { shade: "yes" } }), {})
  assert.deepEqual(plotOverrides({ hit: { shade: false } }), { hit: { shade: false } })
  assert.deepEqual(plotOverrides({ hit: {} }), {})
  // The input is never mutated and each call returns a new object.
  const raw = { hit: { rows: 2 } }
  const out = plotOverrides(raw)
  assert.notEqual(out, raw)
  out.hit.rows = 5
  assert.equal(raw.hit.rows, 2)
})

test("miniOptions: plotOverrides survives the option bag and resolves per plot", () => {
  const out = miniOptions({ plotOverrides: { hit: { rows: 1 }, junk: { rows: 2 } } })
  assert.deepEqual(out.plotOverrides, { hit: { rows: 1 } })
  // Junk or absent input still yields the map.
  assert.deepEqual(miniOptions(undefined).plotOverrides, {})
  assert.deepEqual(miniOptions({ plotOverrides: "junk" }).plotOverrides, {})
  assert.deepEqual(miniOptions({ plotOverrides: [{ rows: 1 }] }).plotOverrides, {})
  // Effective settings: the override first, then the global knobs; heat is
  // always one row, and the subagent plot inherits cost.
  const opts = miniOptions({ plotOverrides: { cost: { rows: 4, glyphs: "blocks", shade: false } } })
  assert.deepEqual(plotSettings(opts, "cost", "bar"), { rows: 4, glyphs: "blocks", shade: false })
  assert.deepEqual(plotSettings(opts, "subagent", "bar"), { rows: 4, glyphs: "blocks", shade: false })
  assert.deepEqual(plotSettings(opts, "hit", "bar"), { rows: 2, glyphs: "braille", shade: true })
  assert.deepEqual(plotSettings(opts, "hit", "heat"), { rows: 1, glyphs: "braille", shade: true })
})

test("miniRowCount: heat plots take one row, off plots none", () => {
  // Defaults: five visible plots, two rows each.
  assert.equal(miniRowCount({ plotHit: "heat" }), 9)
  assert.equal(miniRowCount({ plotHit: "off" }), 8)
  // A separate subagent-cost plot shares the cost plot's style.
  assert.equal(miniRowCount({ costDisplay: "separate" }), 12)
  assert.equal(miniRowCount({ costDisplay: "separate", plotCost: "heat" }), 10)
  assert.equal(miniRowCount({
    plotCost: "heat", plotContext: "heat", plotTps: "heat", plotHit: "heat", plotDuration: "heat",
  }), 5)
})

test("miniRowCount: per-plot rows overrides sum the effective rows", () => {
  // Defaults: five visible plots, rowsPerPlot 2 — 10 rows.
  assert.equal(miniRowCount({ plotOverrides: { hit: { rows: 1 } } }), 9)
  assert.equal(miniRowCount({ plotOverrides: { cost: { rows: 5 } } }), 13)
  assert.equal(miniRowCount({ costDisplay: "separate", plotOverrides: { subagent: { rows: 1 } } }), 11)
  // Heat ignores `rows` (always exactly one row); hidden plots contribute none.
  assert.equal(miniRowCount({ plotHit: "heat", plotOverrides: { hit: { rows: 3 } } }), 9)
  assert.equal(miniRowCount({ plotHit: "off", plotOverrides: { hit: { rows: 3 } } }), 8)
})

test("renderMini: a heat plot is one row of value-colored full blocks", () => {
  const model = buildStatsModel(SCENARIO(), T)
  const opts = { plotHit: "heat" }
  const { rows } = renderMini(model, 16, opts)
  assert.equal(rows.length, miniRowCount(opts))
  // All five plots stay visible: hit is index 3 and takes exactly one row.
  const heatRows = rows.filter((row) => row.plot === 3 && row.kind === "bar")
  assert.equal(heatRows.length, 1)
  const heatRow = heatRows[0]
  // Full-cell braille blocks, one per request column.
  assert.ok(heatRow.text.includes("\u28ff"), heatRow.text)
  // The VALUE is the FOREGROUND tone ("v:N"), never a background shade.
  assert.ok(heatRow.parts.some((part) => /^v:\d+$/.test(part.tone ?? "")), JSON.stringify(heatRow.parts))
  assert.equal(heatRow.parts.some((part) => part.shade), false)
  // The gutter is reserved for the bar plots' x axes but stays blank here:
  // no numeric range label is prepended to a heat row.
  assert.ok(heatRow.labelW > 0)
  assert.equal(heatRow.text.slice(0, heatRow.labelW).trim(), "")
  assert.ok(!/^[\d$]/.test(heatRow.text), heatRow.text)
  // Tips still come from the shared per-cell loop.
  assert.ok(heatRow.tips.length > 0)
  assert.deepEqual(heatRow.tips.slice(0, 3), ["#1 66.7%", "#2 75%", "#3 0%"])
  // The other plots keep their normal two bar rows...
  assert.equal(rows.filter((row) => row.plot === 0 && row.kind === "bar").length, 2)
  assert.equal(rows.filter((row) => row.plot === 4 && row.kind === "bar").length, 2)
  // ...and the same plot in "bar" style is two rows again.
  const bars = renderMini(model, 16, { plotHit: "bar" })
  assert.equal(bars.rows.filter((row) => row.plot === 3 && row.kind === "bar").length, 2)
})

test("renderMini: the blocks glyph set uses full eighth blocks in a heat row", () => {
  const model = buildStatsModel(SCENARIO(), T)
  const { rows } = renderMini(model, 10, { plotHit: "heat", glyphs: "blocks" })
  const heatRow = rows.find((row) => row.plot === 3 && row.kind === "bar")
  assert.ok(heatRow.text.includes("\u2588"), heatRow.text)
})

test("renderMini: a per-plot rows override gives a one-row bar with its shade", () => {
  const model = buildStatsModel(SCENARIO(), T)
  const opts = { plotOverrides: { hit: { rows: 1 } } }
  const { rows } = renderMini(model, 16, opts)
  assert.equal(rows.length, miniRowCount(opts))
  const hitRows = rows.filter((row) => row.plot === 3 && row.kind === "bar")
  assert.equal(hitRows.length, 1)
  const row = hitRows[0]
  // The other two-row plots still reserve the gutter, so x axes align; the
  // one-row bar itself prints no numeric range label.
  assert.ok(row.labelW > 0)
  assert.equal(row.text.slice(0, row.labelW).trim(), "")
  // Height only changed: the value background shade stays on, 4 braille
  // levels (one row).
  const shaded = row.parts.filter((part) => part.shade)
  assert.ok(shaded.length > 0)
  for (const part of shaded) assert.match(part.shade, /^h:\d+$/)
  // The other plots keep their two rows.
  for (const plot of [0, 1, 2, 4])
    assert.equal(rows.filter((r) => r.plot === plot && r.kind === "bar").length, 2)
})

test("renderMini: shade false drops the value background, keeping height", () => {
  const model = buildStatsModel(SCENARIO(), T)
  const { rows } = renderMini(model, 16, { plotOverrides: { hit: { shade: false } } })
  const hitRows = rows.filter((row) => row.plot === 3 && row.kind === "bar")
  assert.equal(hitRows.length, 2)
  for (const row of hitRows) assert.equal(row.parts.some((part) => part.shade), false)
  // The bars still draw dots from the values.
  assert.match(hitRows[1].text, /[\u2801-\u28ff]/)
  // Other plots keep their shade.
  assert.ok(rows.filter((row) => row.plot === 0 && row.kind === "bar")
    .some((row) => row.parts.some((part) => part.shade)))
})

test("renderMini: per-plot glyphs, and heat still ignores rows", () => {
  const model = buildStatsModel(SCENARIO(), T)
  const { rows } = renderMini(model, 16, { plotOverrides: { hit: { rows: 1, glyphs: "blocks" } } })
  const hitRows = rows.filter((row) => row.plot === 3 && row.kind === "bar")
  assert.equal(hitRows.length, 1)
  assert.doesNotMatch(hitRows[0].text, /[\u2800-\u28ff]/)
  assert.match(hitRows[0].text, /[\u2581-\u2588]/)
  // Heat is exactly one row whatever `rows` says.
  const heat = renderMini(model, 16, { plotHit: "heat", plotOverrides: { hit: { rows: 3 } } })
  const heatRows = heat.rows.filter((row) => row.plot === 3 && row.kind === "bar")
  assert.equal(heatRows.length, 1)
  assert.ok(heatRows[0].parts.some((part) => /^v:\d+$/.test(part.tone ?? "")))
  assert.equal(heatRows[0].parts.some((part) => part.shade), false)
})

test("renderMini: row count matches the rendered rows under mixed overrides", () => {
  const model = buildStatsModel(SCENARIO(), T)
  const combos = [
    { plotOverrides: { hit: { rows: 1 } } },
    { plotOverrides: { cost: { rows: 5 } } },
    { plotOverrides: { cost: { rows: 3 }, hit: { rows: 1 }, duration: { rows: 4 } } },
    { costDisplay: "separate", plotOverrides: { subagent: { rows: 1 }, tps: { rows: 3 } } },
    { plotHit: "heat", plotOverrides: { hit: { rows: 4 }, context: { rows: 1 } } },
    { separator: "stats", plotOverrides: { tps: { rows: 1 } } },
    { modelColor: "strip", plotOverrides: { duration: { rows: 1 } } },
    { plotCost: "off", plotTps: "off", plotOverrides: { hit: { rows: 3 } } },
  ]
  for (const opts of combos)
    assert.equal(miniRowCount(opts), renderMini(model, 16, opts).rows.length, JSON.stringify(opts))
})

test("toggleXAxis flips the shared x-axis knob and keeps the rest clamped", () => {
  assert.equal(miniOptionDefaults().xAxis, "requests")
  assert.equal(toggleXAxis(undefined).xAxis, "tasks")
  assert.equal(toggleXAxis({ xAxis: "tasks" }).xAxis, "requests")
  assert.equal(toggleXAxis({ xAxis: "requests" }).xAxis, "tasks")
  // Junk clamps to the default (requests) first, then flips.
  assert.equal(toggleXAxis({ xAxis: "bogus" }).xAxis, "tasks")
  const out = toggleXAxis({ xAxis: "tasks", luma: 5, nonsense: 1 })
  assert.equal(out.luma, 0.8)
  assert.equal(out.nonsense, undefined)
  assert.equal(out.rowsPerPlot, 2)
  // The input bag is never mutated.
  const raw = { xAxis: "tasks" }
  toggleXAxis(raw)
  assert.equal(raw.xAxis, "tasks")
})

test("loadOptions/saveOptions round-trip the user config and heal corruption", () => {
  const path = join(tmpdir(), `sess-stats-options-test-${process.pid}.json`)
  try {
    const saved = saveOptions({ luma: 0.35, glyphs: "blocks", rowsPerPlot: "3", plotOverrides: { hit: { rows: 1 }, junk: { rows: 2 } } }, path)
    assert.equal(saved.luma, 0.35)
    assert.deepEqual(saved.plotOverrides, { hit: { rows: 1 } })
    assert.deepEqual(loadOptions(path), {
      ...miniOptionDefaults(), luma: 0.35, glyphs: "blocks", rowsPerPlot: 3,
      plotOverrides: { hit: { rows: 1 } },
    })
    writeFileSync(path, "{ not json")
    assert.deepEqual(loadOptions(path), miniOptionDefaults())
    assert.deepEqual(loadOptions(join(tmpdir(), `sess-stats-no-such-options-${process.pid}.json`)), miniOptionDefaults())
  } finally {
    rmSync(path, { force: true })
  }
})

test("saveOptions/loadOptions round-trip only the new history keys", () => {
  const dir = mkdtempSync(join(tmpdir(), "sess-stats-history-migrate-"))
  try {
    const path = join(dir, "sess-stats.json")
    const saved = saveOptions({ modelColor: "bar", agentColor: "bar", luma: 0.3 }, path)
    assert.equal(saved.historyBy, "agent")
    assert.equal(saved.historyStyle, "bar")
    assert.equal("modelColor" in saved, false)
    assert.equal("agentColor" in saved, false)
    const disk = JSON.parse(readFileSync(path, "utf8"))
    assert.equal(disk.historyBy, "agent")
    assert.equal(disk.historyStyle, "bar")
    assert.equal("modelColor" in disk, false)
    assert.equal("agentColor" in disk, false)
    const loaded = loadOptions(path)
    assert.equal(loaded.historyBy, "agent")
    assert.equal(loaded.historyStyle, "bar")
    assert.equal(loaded.luma, 0.3)
    // A second save of the loaded bag is stable and still legacy-free.
    assert.deepEqual(saveOptions(loaded, path), loaded)
    const again = JSON.parse(readFileSync(path, "utf8"))
    assert.equal(again.historyBy, "agent")
    assert.equal(again.historyStyle, "bar")
    assert.equal("modelColor" in again, false)
    assert.equal("agentColor" in again, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("optionsPath and logPath follow XDG with portable defaults", () => {
  assert.equal(optionsPath({ XDG_CONFIG_HOME: "/x/config" }, "/home/u"), "/x/config/opencode/plugin-options/sess-stats.json")
  assert.equal(optionsPath({}, "/home/u"), "/home/u/.config/opencode/plugin-options/sess-stats.json")
  assert.equal(logPath({ XDG_STATE_HOME: "/x/state" }, "/home/u"), "/x/state/opencode/sess-stats.log")
  assert.equal(logPath({}, "/home/u"), "/home/u/.local/state/opencode/sess-stats.log")
})

test("miniRowCount follows the menu's layout knobs", () => {
  assert.equal(miniRowCount(), MINI_ROWS) // defaults = the fixed 8 rows
  assert.equal(miniRowCount({ rowsPerPlot: 1 }), 5)
  assert.equal(miniRowCount({ rowsPerPlot: 3 }), 15)
  assert.equal(miniRowCount({ separator: "row" }), 15) // + a gap under each plot
  assert.equal(miniRowCount({ separator: "stats" }), 15)
  assert.equal(miniRowCount({ modelColor: "strip" }), 11)
  assert.equal(miniRowCount({ agentColor: "strip" }), 11)
  assert.equal(miniRowCount({ modelColor: "off", agentColor: "strip" }), 11)
  assert.equal(miniRowCount({ plotContext: false, plotTps: false }), 6)
})

test("renderMini: rowsPerPlot 1 halves the block (one row per plot)", () => {
  const model = buildStatsModel(SCENARIO(), T)
  const { rows } = renderMini(model, 10, { rowsPerPlot: 1 })
  assert.equal(rows.length, 5)
  // hits [66.7%, 75%, 0%] over their own min..max: 4, 4, 0 of 4 dot rows.
  assert.equal(rows[3].text, "\u28ff\u28ff" + " ".repeat(8))
  assert.deepEqual(rows[3].parts.map((p) => p.shade), ["h:28", "h:31", "h:0", undefined])
  assert.equal(rows[3].rule, true) // the one row IS the plot's baseline
})

test("renderMini: rowsPerPlot 5 stacks five rows per plot (20 levels)", () => {
  const model = buildStatsModel(SCENARIO(), T)
  const { rows } = renderMini(model, 10, { ...miniOptionDefaults(), rowsPerPlot: 5 })
  assert.equal(rows.length, 25) // 5 plots x 5 rows
  assert.equal(miniRowCount({ ...miniOptionDefaults(), rowsPerPlot: 5 }), 25)
  // The cache-rate plot (rows 15..19) at hits 66.7/75/0% = 18, 20 and 0 of
  // 20 dot levels over their own min..max, filled bottom-up: the top row
  // keeps the partial cell's last 2 dots.
  assert.equal(rows[15].text, "\u28e4\u28ff" + " ".repeat(8))
  assert.equal(rows[16].text, "\u28ff\u28ff" + " ".repeat(8))
  assert.equal(rows[17].text, "\u28ff\u28ff" + " ".repeat(8))
  assert.equal(rows[19].text, "\u28ff\u28ff" + " ".repeat(8))
})

test("renderMini: two-row plots print their visible range at the left", () => {
  const model = buildStatsModel(SCENARIO(), T)
  const rows = renderMiniRows(model, 16, { plotContext: false, plotTps: false, plotDuration: false })
  assert.equal(rows.length, 4) // cost + cache rate, two rows each
  for (const row of rows) assert.equal(row.labelW, 2) // "50"/"75", the widest bare label
  // Cost names the window's max 50\u00a2 and min 0\u00a2 as bare cents; the area
  // is two columns ("50\u00a2" would need three, so no unit glyph).
  assert.equal(rows[0].text, "50" + "\u28c0\u28ff" + " ".repeat(12))
  assert.equal(rows[1].text, " 0" + "\u28ff\u28ff" + " ".repeat(12))
  // Cache rate: the window's max 75 and min 0, bare integers.
  assert.equal(rows[2].text, "75" + "\u28f6\u28ff" + " ".repeat(12))
  assert.equal(rows[3].text, " 0" + "\u28ff\u28ff" + " ".repeat(12))
  for (const row of rows) assert.ok(!/[$%\u00a2]/.test(row.text), row.text)
  // The gutter carries no tips; cells (and their tips) start at x = labelW,
  // immediately right of the labels (no separator column).
  assert.equal(miniHoverText(rows[0], 1, 0), "")
  assert.equal(miniHoverText(rows[0], 2, 0), "#1 25\u00a2")
  assert.equal(miniHoverText(rows[0], 4, 0), "#3 0\u00a2")
})

test("renderMini: the label gutter hugs its widest label", () => {
  const model = buildStatsModel(SCENARIO(), T)
  const { rows } = renderMini(model, 16, {
    plotContext: false, plotTps: false, plotHit: false,
  })
  // Cost alone: "50" / "0" -> two label columns flush against the bars,
  // and no free column for a \u00a2.
  assert.equal(rows[0].labelW, 2)
  assert.equal(rows[0].text.slice(0, 2), "50")
  assert.equal(rows[1].text.slice(0, 2), " 0")
})

test("renderMini: units come back only where the label area has room", () => {
  const model = buildStatsModel([
    assistant("a0", T + 1000, { cost: 1.23, tokens: tokens(1000, 50, { read: 1000 }) }),
    assistant("a1", T + 2000, { cost: 2.45, tokens: tokens(3000, 50, { read: 750 }) }),
  ], T)
  const rows = renderMiniRows(model, 16, {
    plotContext: false, plotTps: false,
  })
  // Cost crosses $1, so one unit rules both ends: dollars ("$2.45" /
  // "$1.23" — five columns, the widest); the cache rate's "50" / "20"
  // fit a % in their free columns of that five-wide gutter.
  assert.equal(rows[0].labelW, 5)
  assert.equal(rows[0].text.slice(0, 5), "$2.45")
  assert.equal(rows[1].text.slice(0, 5), "$1.23")
  assert.equal(rows[2].text.slice(0, 5), "  50%")
  assert.equal(rows[3].text.slice(0, 5), "  20%")
  for (const row of rows) assert.ok(!/\u00a2/.test(row.text), row.text)
})

test("renderMini: range labels widen with decimals until the two ends differ", () => {
  const model = buildStatsModel([
    assistant("a0", T + 1000, { cost: 0.002 }),
    assistant("a1", T + 2000, { cost: 0.004 }),
  ], T)
  const rows = renderMiniRows(model, 16, {
    plotContext: false, plotTps: false, plotHit: false,
  })
  // Whole cents name both ends "0" (0.2..0.4 cents) -> one decimal each
  // until they differ: the top says 0.4, the floor 0.2.  ("0.4\u00a2" would
  // need a fourth column; the area hugs the bare pair.)
  assert.equal(rows[0].text.slice(0, 3), "0.4")
  assert.equal(rows[1].text.slice(0, 3), "0.2")
  assert.equal(rows[0].labelW, 3)
})

test("renderMini: a collapsed range keeps its whole-number labels", () => {
  const model = buildStatsModel([
    assistant("a0", T + 1000, { cost: 0.25 }),
    assistant("a1", T + 2000, { cost: 0.25 }),
  ], T)
  const rows = renderMiniRows(model, 16, {
    plotContext: false, plotTps: false, plotHit: false,
  })
  // Both ends are the same value (25 cents) — no decimals to invent and no
  // free column for a \u00a2.
  assert.equal(rows[0].text.slice(0, 2), "25")
  assert.equal(rows[1].text.slice(0, 2), "25")
  assert.equal(rows[0].labelW, 2)
})

test("renderMini: the none separation keeps the baseline rule and full bars", () => {
  const requests = Array.from({ length: 4 }, (_, i) => ({
    index: i + 1, modelSlot: 0, cost: 1, context: 1, tps: 1, hit: 100,
  }))
  const { rows } = renderMini({ requests }, 4, { separator: "none" })
  // 8 dot rows over the pair with no reserved headroom: both cells fill.
  assert.equal(rows[0].text, "\u28ff".repeat(4))
  assert.equal(rows[1].text, "\u28ff".repeat(4))
  assert.equal(rows[0].rule, false)
  assert.equal(rows[1].rule, true) // the baseline row carries the underline
})

test("renderMini: separation 1 row inserts blank rows under the plots", () => {
  const model = buildStatsModel(SCENARIO(), T)
  const { rows } = renderMini(model, 10, { separator: "row" })
  assert.equal(rows.length, 15) // 10 bar rows + 5 gaps (one under each plot)
  for (const i of [2, 5, 8, 11, 14]) {
    assert.equal(rows[i].kind, "gap")
    assert.equal(rows[i].text, " ".repeat(10))
  }
  assert.equal(rows[0].rule, false) // the gap rows separate, not the rule
  assert.equal(rows[9].tips[0], "#1 66.7%") // plots stay in order
})

test("renderMini: plot toggles drop whole plots (order preserved)", () => {
  const model = buildStatsModel(SCENARIO(), T)
  const { rows } = renderMini(model, 10, { plotContext: false, plotTps: false, plotDuration: false })
  assert.equal(rows.length, 4) // cost + cache rate only
  assert.deepEqual(rows[0].tips, ["#1 25\u00a2", "#2 50\u00a2", "#3 0\u00a2"])
  assert.deepEqual(rows[2].tips, ["#1 66.7%", "#2 75%", "#3 0%"])
})

test("renderMini: packing 2 fits two requests per cell, tips show the range and stats", () => {
  const model = { requests: Array.from({ length: 8 }, (_, i) => ({
    index: i + 1, modelSlot: 0, cost: (i + 1) / 10, context: null, tps: null, hit: null,
  })) }
  const { rows } = renderMini(model, 4, { packing: 2 })
  // Window = the last 2\u00d7width = all 8 requests, cells = pairs: each tip
  // reads as the pair's range with its min/max/avg.
  assert.deepEqual(rows[0].tips, [
    "#1\u20132 [10,20] ~15\u00a2",
    "#3\u20134 [30,40] ~35\u00a2",
    "#5\u20136 [50,60] ~55\u00a2",
    "#7\u20138 [70,80] ~75\u00a2",
  ])
  assert.equal(rows[0].text.length, 4)
  for (const tip of rows[0].tips) assert.ok(tip.length <= 24, tip)
})

test("renderMini: packing fit folds the whole session into the window", () => {
  const model = { requests: Array.from({ length: 10 }, (_, i) => ({
    index: i + 1, modelSlot: 0, cost: 0.1, context: null, tps: null, hit: null,
  })) }
  const { rows } = renderMini(model, 4, { packing: "fit" })
  // 10 requests into 4 cells -> spans of 2,3,2,3 (bucketValues); each tip
  // names its cell's request range.
  assert.equal(rows[0].tips.length, 4)
  assert.match(rows[0].tips[0], /^#1\u20132 /)
  assert.match(rows[0].tips[3], /^#8\u201310 /)
  for (const tip of rows[0].tips) assert.ok(tip.length <= 24, tip)
})

test("renderMini: a fixed window shows exactly the most recent N requests", () => {
  const model = { requests: Array.from({ length: 25 }, (_, i) => ({
    index: i + 1, modelSlot: 0, cost: (i + 1) / 10, context: null, tps: null, hit: null,
  })) }
  const { rows } = renderMini(model, 10, { packing: 20 })
  // Window = requests #6..#25 (the most recent 20) folded 2 per cell; each
  // tip is the pair's range + min/max/avg (the last clips at 24 columns).
  assert.equal(rows[0].tips.length, 10)
  assert.equal(rows[0].tips[0], "#6\u20137 [60,70] ~65\u00a2")
  assert.equal(rows[0].tips[9], "#24\u201325 [2.40,2.50] ~$2.4")
  for (const tip of rows[0].tips) assert.ok(tip.length <= 24, tip)
})

test("renderMini: the range is the window's min..max and the labels name it", () => {
  const model = { requests: [0.8, 0.9, 1.0].map((cost, i) => ({
    index: i + 1, modelSlot: 0, cost, context: null, tps: null, hit: null,
  })) }
  const { rows } = renderMini(model, 16, {
    plotContext: false, plotTps: false, plotHit: false, plotDuration: false,
  })
  // Range = the visible 80\u00a2..$1.00: the max crosses $1, so one unit rules
  // both ends — the top label says $1, the floor $0.8 — and the floor bar
  // (exactly the min) draws nothing.
  assert.equal(rows.length, 2) // the cost plot alone
  assert.equal(rows[0].labelW, 4) // "$1" / "$0.8", flush, no separator
  assert.equal(rows[0].text.slice(0, 4), "  $1")
  assert.equal(rows[1].text.slice(0, 4), "$0.8")
  // 0.8 -> the floor (no dots), 0.9 -> (1/2)**0.8 -> 5 of 8 dots, 1.0 -> 8.
  assert.equal(rows[0].text.slice(4), " \u28c0\u28ff" + " ".repeat(9))
  assert.equal(rows[1].text.slice(4), " \u28ff\u28ff" + " ".repeat(9))
})

test("renderMini: cumulative cost over $1 prints dollars, not cents", () => {
  const model = buildStatsModel(
    [assistant("a0", T + 1000, { cost: 5.0 }), assistant("a1", T + 2000, { cost: 5.5 })],
    T,
  )
  const rows = renderMiniRows(model, 16, {
    costMode: "cumulative", plotContext: false, plotTps: false, plotHit: false,
  })
  // Running totals $5.00 and $10.50: the labels read "$10.5" / "$5" —
  // never the whole cents "1050" / "500".
  assert.equal(rows[0].labelW, 5)
  assert.equal(rows[0].text.slice(0, 5), "$10.5")
  assert.equal(rows[1].text.slice(0, 5), "   $5")
})

test("renderMini: one range, one unit — dollars rule both label ends", () => {
  const model = buildStatsModel(
    [assistant("a0", T + 1000, { cost: 0.3 }), assistant("a1", T + 2000, { cost: 10.2 })],
    T,
  )
  const rows = renderMiniRows(model, 16, {
    costMode: "cumulative", plotContext: false, plotTps: false, plotHit: false,
  })
  // Totals $0.30 and $10.50: the floor prints "$0.3" too — never the bare
  // cents "30" beside a "$10.5" top (one unit per pair, both ends or
  // neither).
  assert.equal(rows[0].labelW, 5)
  assert.equal(rows[0].text.slice(0, 5), "$10.5")
  assert.equal(rows[1].text.slice(0, 5), " $0.3")
})

test("renderMini: dollar labels keep every cent", () => {
  const model = buildStatsModel(
    [assistant("a0", T + 1000, { cost: 10.5 }), assistant("a1", T + 2000, { cost: 0.05 })],
    T,
  )
  const rows = renderMiniRows(model, 16, {
    costMode: "cumulative", plotContext: false, plotTps: false, plotHit: false,
  })
  // Totals $10.50 and $10.55: "$10.55" (six columns) must not clip to
  // "$10.5" and collide with the floor's label.
  assert.equal(rows[0].labelW, 6)
  assert.equal(rows[0].text.slice(0, 6), "$10.55")
  assert.equal(rows[1].text.slice(0, 6), " $10.5")
})

test("renderMini: dollar labels scale to k past $999", () => {
  const model = buildStatsModel([
    assistant("a0", T + 1000, { cost: 1000 }),
    assistant("a1", T + 2000, { cost: 1234.56 }),
  ], T)
  const rows = renderMiniRows(model, 16, {
    plotContext: false, plotTps: false, plotHit: false,
  })
  // $1,000 and $1,234.56: the labels read "$1.23k" / "$1k", like the
  // token axis reads k/M.
  assert.equal(rows[0].labelW, 6)
  assert.equal(rows[0].text.slice(0, 6), "$1.23k")
  assert.equal(rows[1].text.slice(0, 6), "   $1k")
})

test("renderMini: the stats line reads dollars when the range does", () => {
  const model = buildStatsModel(
    [assistant("a0", T + 1000, { cost: 5.0 }), assistant("a1", T + 2000, { cost: 5.5 })],
    T,
  )
  const { rows } = renderMini(model, 26, {
    costMode: "cumulative", separator: "stats",
    plotContext: false, plotTps: false, plotHit: false, plotDuration: false,
  })
  assert.equal(rows.length, 3) // two bar rows + the cost plot's stats row
  // $5.00..$10.50 running totals: dollars all through, one format for
  // the whole line.
  assert.equal(rows[2].text.trimEnd(), "2 req, [$5,$10.5] ~$7.75")
})

test("renderStatsRows: the y axis names the visible min and max", () => {
  const msgs = [0.8, 0.9, 1.0, 1.1].map((cost, i) =>
    assistant(`a${i}`, T + i * 1000, { cost, tokens: tokens(100, 10) }))
  const model = buildStatsModel(msgs, T + 60_000)
  const rows = renderStatsRows(model, 40, 16, T + 60_000)
  // Per-request cost 80\u00a2..$1.10: the axis top says $1.10 (the window's
  // max) and the floor 80\u00a2 (its min) — no quantile in between.
  const text = rows.map((row) => row.text).join("\n")
  assert.ok(text.includes("$1.10"), "max label")
  assert.ok(text.includes("80\u00a2"), "min label")
})

test("renderMini: multi-request cells split across the braille dot columns", () => {
  const requests = Array.from({ length: 8 }, (_, i) => ({
    index: i + 1, modelSlot: 0, cost: 0, context: null, tps: null,
    hit: [25, 100, 0, 50, 100, 100, 25, 0][i],
  }))
  const { rows } = renderMini({ requests }, 4, { packing: 2 })
  // Cells = pairs, each request in its own dot column (older LEFT): hits
  // 25/100 = 3 and 8 of 8 dots over the window's 0..100, 0/50 = none and
  // 5, and so on — the full 256-pattern braille set (LFILL | RFILL).
  assert.equal(rows[6].text, "\u28b8\u2880\u28ff ") // top row
  assert.equal(rows[7].text, "\u28fe\u28b8\u28ff\u2846") // bottom row
  // Shade stays the CELL's folded level (one background per character).
  assert.deepEqual(rows[7].parts.map((p) => p.shade), ["h:20", "h:7", "h:31", "h:0"])
  assert.deepEqual(rows[6].tips, [
    "#1\u20132 [25,100] ~62.5%", "#3\u20134 [0,50] ~25%",
    "#5\u20136 [100,100] ~100%", "#7\u20138 [0,25] ~12.5%",
  ])
  // The blocks set has no dot columns: the same pairs fold into one bar.
  const folded = renderMini({ requests }, 4, { packing: 2, glyphs: "blocks" }).rows
  assert.equal(folded[6].text, "\u2582 \u2588 ")
  assert.equal(folded[7].text, "\u2588\u2583\u2588 ")
})

test("renderMini: fold rule \u2014 smart means rates, mean everything, last wins", () => {
  const requests = Array.from({ length: 8 }, (_, i) => ({
    index: i + 1, modelSlot: 0, cost: 0, context: null, tps: null,
    hit: [0, 100, 50, 60, 0, 20, 35, 40][i],
  }))
  // Pairs fold per the rule (the blocks set folds instead of splitting its
  // dot columns, so the bar IS the folded value).  Smart folds rates by
  // mean: cells 50/55/10/37.5 over the window's 10..55.
  for (const fold of ["smart", "mean"]) {
    const { rows } = renderMini({ requests }, 4, { packing: 2, fold, glyphs: "blocks" })
    assert.equal(rows[6].text, "\u2587\u2588 \u2583", fold)
    assert.equal(rows[7].text, "\u2588\u2588 \u2588", fold)
    // Identical tone+shade cells merge into ONE part; shade = the fold.
    assert.deepEqual(rows[7].parts.map((p) => p.shade), ["h:28", "h:31", "h:0", "h:21"], fold)
  }
  // last keeps each pair's newer request (cells 100/60/20/40).
  const { rows } = renderMini({ requests }, 4, { packing: 2, fold: "last", glyphs: "blocks" })
  assert.equal(rows[6].text, "\u2588\u2581  ")
  assert.equal(rows[7].text, "\u2588\u2588 \u2585")
})



test("renderMini: model strip row (modelColor strip) and model colors off", () => {
  const requests = Array.from({ length: 3 }, (_, i) => ({
    index: i + 1, modelSlot: 0, model: `m${i + 1}`, cost: 1, context: null, tps: null, hit: null,
  }))
  const strip = renderMini({ requests }, 10, { modelColor: "strip" }).rows
  assert.equal(strip.length, 11)
  assert.equal(strip[10].kind, "strip")
  assert.equal(strip[10].text, "\u28ff".repeat(3) + " ".repeat(7))
  assert.deepEqual(strip[10].parts.map((p) => p.tone), ["m:0", "muted"])
  assert.deepEqual(strip[10].tips, ["#1 m1", "#2 m2", "#3 m3"])
  // Off: uniform "base" bars (the TUI tints them near-black) — no model
  // channel anywhere.
  const off = renderMini({ requests }, 10, { modelColor: "off" }).rows
  assert.deepEqual(off[6].parts.map((p) => p.tone), ["base", "muted"])
})

test("renderMini: agent history colors bars, strips its own row, and leaves off byte-identical", () => {
  const requests = [
    { index: 1, agent: "build", agentSlot: 0, model: "model-a", modelSlot: 0, cost: 1, context: null, tps: null, hit: null },
    { index: 2, agent: "plan", agentSlot: 1, model: "model-b", modelSlot: 1, cost: 1, context: null, tps: null, hit: null },
    { index: 3, agent: "plan", agentSlot: 1, model: "model-a", modelSlot: 0, cost: 1, context: null, tps: null, hit: null },
  ]
  const model = { requests }
  const modelBars = renderMini(model, 10, { modelColor: "bar" }).rows
  // Agent history "off" is the pre-change snapshot, byte for byte.
  assert.deepEqual(renderMini(model, 10, { modelColor: "bar", agentColor: "off" }).rows, modelBars)
  assert.deepEqual(renderMini(model, 10, { modelColor: "bar" }).rows, modelBars)
  // The model channel colors by modelSlot: [a, b, a] -> three runs.
  assert.deepEqual(modelBars[0].parts.map((p) => p.tone), ["m:0", "m:1", "m:0", "muted"])
  // Agent history REPLACES it: [build, plan, plan] -> the second and third
  // cells merge into one m:1 run, even though the models differ.
  const agentBars = renderMini(model, 10, { modelColor: "bar", agentColor: "bar" }).rows
  assert.deepEqual(agentBars[0].parts.map((p) => p.tone), ["m:0", "m:1", "muted"])
  // Agent bar wins over modelColor "off" too.
  const overOff = renderMini(model, 10, { modelColor: "off", agentColor: "bar" }).rows
  assert.deepEqual(overOff[0].parts.map((p) => p.tone), ["m:0", "m:1", "muted"])
  // Strip: one row, agent tones and agent names in the tips.
  const agentStrip = renderMini(model, 10, { agentColor: "strip" }).rows
  assert.equal(agentStrip.length, 11)
  assert.equal(agentStrip[10].kind, "strip")
  assert.deepEqual(agentStrip[10].parts.map((p) => p.tone), ["m:0", "m:1", "muted"])
  assert.deepEqual(agentStrip[10].tips, ["#1 build", "#2 plan", "#3 plan"])
  // With agent history off, modelColor "strip" is exactly the old behavior.
  assert.deepEqual(renderMini(model, 10, { modelColor: "strip", agentColor: "off" }).rows,
    renderMini(model, 10, { modelColor: "strip" }).rows)
  // Heat rows carry the value color ("v:N"), never a history tone: the
  // agent knob leaves them alone (all values known, so no cell falls back
  // to the history channel).
  const heatModel = buildStatsModel([
    assistant("h1", T, { completed: T + 1000, agent: "build", cost: 0.1, tokens: tokens(10, 20) }),
    assistant("h2", T + 2000, { completed: T + 3000, agent: "plan", cost: 0.2, tokens: tokens(20, 40) }),
  ], T + 5000)
  const heat = { plotCost: "heat", plotContext: "heat", plotTps: "heat", plotHit: "heat", plotDuration: "heat" }
  assert.deepEqual(renderMini(heatModel, 10, { ...heat, agentColor: "bar" }).rows,
    renderMini(heatModel, 10, { ...heat, agentColor: "off" }).rows)
})

test("renderMini: legacy history bags equal the new selector output", () => {
  const requests = [
    { index: 1, agent: "build", agentSlot: 0, model: "model-a", modelSlot: 0, cost: 1, context: null, tps: null, hit: null },
    { index: 2, agent: "plan", agentSlot: 1, model: "model-b", modelSlot: 1, cost: 1, context: null, tps: null, hit: null },
    { index: 3, agent: "plan", agentSlot: 1, model: "model-a", modelSlot: 0, cost: 1, context: null, tps: null, hit: null },
  ]
  const model = { requests }
  // The user's both-on config now renders exactly the agent/bar state it
  // actually showed, with no hidden model coloring.
  assert.deepEqual(
    renderMini(model, 10, { modelColor: "bar", agentColor: "bar" }).rows,
    renderMini(model, 10, { historyBy: "agent", historyStyle: "bar" }).rows)
  // Legacy model-only bags are byte-identical to the pre-change model output
  // (its exact tones are pinned by the tests above and bak44 comparison).
  for (const style of ["bar", "strip", "off"]) {
    assert.deepEqual(
      renderMini(model, 10, { modelColor: style, agentColor: "off" }).rows,
      renderMini(model, 10, { historyBy: "model", historyStyle: style }).rows)
    assert.deepEqual(
      renderMini(model, 10, { modelColor: style }).rows,
      renderMini(model, 10, { historyBy: "model", historyStyle: style }).rows)
  }
  // Legacy agent styles map straight across; only one channel is ever on.
  for (const style of ["bar", "strip"]) {
    assert.deepEqual(
      renderMini(model, 10, { agentColor: style }).rows,
      renderMini(model, 10, { historyBy: "agent", historyStyle: style }).rows)
  }
  // Off means off for both channels: uniform base bars, no strip.
  for (const by of ["model", "agent"]) {
    const off = renderMini(model, 10, { historyBy: by, historyStyle: "off" }).rows
    assert.deepEqual(off[0].parts.map((p) => p.tone), ["base", "muted"])
    assert.equal(off.some((row) => row.kind === "strip"), false)
    assert.equal(historyBy(miniOptions({ historyBy: by, historyStyle: "off" })), by)
  }
})

test("renderStatsRows: legacy both-on and model-only bags equal the new selectors", () => {
  const messages = [
    user("u1", T, "one"),
    assistant("a1", T + 1000, {
      completed: T + 2000, agent: "build", model: { id: "model-a" }, cost: 0.1, tokens: tokens(10, 20),
    }),
    user("u2", T + 3000, "two"),
    assistant("a2", T + 4000, {
      completed: T + 5000, agent: "plan", model: { id: "model-b" }, cost: 0.2, tokens: tokens(10, 20),
    }),
  ]
  const model = buildStatsModel(messages, T + 10_000)
  assert.deepEqual(
    renderStatsRows(model, 100, 40, T + 10_000, { modelColor: "bar", agentColor: "bar" }),
    renderStatsRows(model, 100, 40, T + 10_000, { historyBy: "agent", historyStyle: "bar" }))
  for (const style of ["bar", "strip", "off"]) {
    assert.deepEqual(
      renderStatsRows(model, 100, 40, T + 10_000, { modelColor: style, agentColor: "off" }),
      renderStatsRows(model, 100, 40, T + 10_000, { historyBy: "model", historyStyle: style }))
  }
  const agent = renderStatsRows(model, 100, 40, T + 10_000, { historyBy: "agent", historyStyle: "bar" })
  assert.ok(agent[0].text.startsWith("agents \u00b7 "))
  const plain = renderStatsRows(model, 100, 40, T + 10_000, { historyBy: "model", historyStyle: "bar" })
  assert.ok(plain[0].text.startsWith("models \u00b7 "))
})

test("renderMini: folded strip tips — per-request agents, pre-slice model naming", () => {
  // Regression: agent mode must name each request in a folded cell with ITS
  // agent — never the cell's newest agent.
  const agentModel = buildStatsModel(Array.from({ length: 8 }, (_, i) => ({
    id: `a${i}`, type: "assistant", agent: i % 2 ? "plan" : "build", cost: 1,
    time: { created: 2 * i + 1, completed: 2 * i + 2 },
  })))
  assert.equal(renderMini(agentModel, 4, { packing: 2, agentColor: "strip" })
    .rows.find((row) => row.kind === "strip").tips[0], "#1 build  #2 plan")
  // Model mode keeps the approved pre-feature behavior: every entry in a
  // folded cell names the cell's NEWEST model (shared.js.bak35/bak40).
  // (shared.js.bak39's per-request model naming was an unapproved
  // intermediate.)
  const modelModel = buildStatsModel(Array.from({ length: 8 }, (_, i) => ({
    id: `b${i}`, type: "assistant", model: { id: i % 2 ? "model-b" : "model-a" }, cost: 1,
    time: { created: 2 * i + 1, completed: 2 * i + 2 },
  })))
  const modelStrip = renderMini(modelModel, 4, { packing: 2, modelColor: "strip" })
    .rows.find((row) => row.kind === "strip")
  assert.equal(modelStrip.tips[0], "#1 model-b  #2 model-b")
  assert.equal(renderMini(modelModel, 4, { packing: 2, modelColor: "strip", agentColor: "off" })
    .rows.find((row) => row.kind === "strip").tips[0], "#1 model-b  #2 model-b")
  // A one-request cell keeps its single name on both channels.
  const one = buildStatsModel([{
    id: "c0", type: "assistant", agent: "build", model: { id: "model-a" }, cost: 1,
    time: { created: 1, completed: 2 },
  }])
  assert.equal(renderMini(one, 4, { agentColor: "strip" }).rows.find((row) => row.kind === "strip").tips[0],
    "#1 build")
  assert.equal(renderMini(one, 4, { modelColor: "strip" }).rows.find((row) => row.kind === "strip").tips[0],
    "#1 model-a")
})

test("renderMini: the separate subagent plot colors by the child agent, strip stays parent", () => {
  const messages = [
    user("u1", T, "one"),
    assistant("a1", T + 1000, {
      completed: T + 2000, agent: "general", model: { id: "model-a" }, cost: 1, tokens: tokens(10, 10),
    }),
    user("u2", T + 3000, "two"),
    assistant("a2", T + 4000, {
      completed: T + 5000, agent: "general", model: { id: "model-b" }, cost: 1, tokens: tokens(10, 10),
    }),
    user("u3", T + 6000, "three"),
    assistant("a3", T + 7000, {
      completed: T + 8000, agent: "general", model: { id: "model-a" }, cost: 1, tokens: tokens(10, 10),
    }),
  ]
  const model = buildStatsModel(messages, T + 10_000)
  const snapshot = { complete: true, countComplete: true, usageComplete: true, count: 3, cost: 6,
    tin: 0, tout: 0, unattributed: 0,
    byRequest: [{ id: "a1", cost: 2 }, { id: "a2", cost: 3 }, { id: "a3", cost: 1 }],
    records: [
      { id: "c1", cost: 2, tin: 0, tout: 0, usageKnown: true, owner: "a1", ancestors: [], agent: "explore" },
      { id: "c2", cost: 3, tin: 0, tout: 0, usageKnown: true, owner: "a2", ancestors: [], agent: "review" },
      { id: "c3", cost: 1, tin: 0, tout: 0, usageKnown: true, owner: "a3", ancestors: [] },
    ] }
  assert.equal(applyAttribution(model, snapshot), true)
  const rows = renderMini(model, 20, { agentColor: "bar", costDisplay: "separate" }).rows
  // Default 2-row plots: cost 0-1, subagent 2-3, then context/tps/hit/duration.
  const sub = rows.filter((row) => row.plot === 1)
  assert.deepEqual([...new Set(sub.flatMap((row) => row.parts.map((part) => part.tone)))].sort(),
    ["m:0", "m:1", "m:2", "muted"])
  // Parent plots keep the parent agent channel.
  for (const plot of [0, 2]) {
    assert.ok(rows.filter((row) => row.plot === plot)
      .every((row) => row.parts.every((part) => part.tone === "m:0" || part.tone === "muted")))
  }
  // The ONE strip row stays the PARENT history channel (agent names too).
  const strip = renderMini(model, 20, { agentColor: "strip", costDisplay: "separate" })
    .rows.find((row) => row.kind === "strip")
  assert.deepEqual([...new Set(strip.parts.map((part) => part.tone))].sort(), ["m:0", "muted"])
  assert.deepEqual(strip.tips.slice(0, 3), ["#1 general", "#2 general", "#3 general"])
  // Agent history off is byte-identical to omitting the option.
  for (const costMode of ["per-request", "cumulative"]) {
    assert.deepEqual(
      renderMini(model, 20, { costDisplay: "separate", costMode, agentColor: "off" }),
      renderMini(model, 20, { costDisplay: "separate", costMode }))
  }
})

test("renderMini: the opt-in blocks glyph set draws eighth bars", () => {
  const model = buildStatsModel(SCENARIO(), T)
  const blocks = renderMini(model, 10, { glyphs: "blocks" }).rows
  // hits [66.7%, 75%, 0%] on 16 eighths over the window's min..max: 15
  // and 16 units -> top 7/8, bottom full 8 (EIGHTHS: U+2581..U+2588).
  assert.equal(blocks[6].text, "\u2587\u2588" + " ".repeat(8))
  assert.equal(blocks[7].text, "\u2588\u2588" + " ".repeat(8))
  // Full bars in blocks fill both cells (16 of 16 eighths) with no cap.
  const requests = Array.from({ length: 4 }, (_, i) => ({
    index: i + 1, modelSlot: 0, cost: 1, context: 1, tps: 1, hit: 100,
  }))
  const full = renderMini({ requests }, 4, { glyphs: "blocks" }).rows
  assert.equal(full[0].text, "\u2588".repeat(4))
  assert.equal(full[1].text, "\u2588".repeat(4))
})

test("renderMini: 1 row with stats reads out each plot under it", () => {
  const model = buildStatsModel(SCENARIO(), T)
  const { rows, idle } = renderMini(model, 30, { separator: "stats" })
  assert.equal(rows.length, 15) // 10 bar rows + 5 stats rows (one per plot)
  assert.equal(idle, "") // the wire field stays empty - the rows carry it
  // Cost plot: costs 25/50/0 cents -> "3 req, [0,50] ~25" (bare cents).
  assert.equal(rows[2].text.trimEnd(), "3 req, [0,50] ~25")
  assert.equal(rows[2].kind, "gap")
  assert.deepEqual(rows[2].parts.map((p) => p.tone), ["muted"])
  assert.ok(rows[5].text.trimEnd().startsWith("3 req, ["), rows[5].text) // context
  assert.equal(rows[11].text.trimEnd(), "3 req, [0,75] ~47") // hits 66.7/75/0
  assert.equal(rows[0].rule, false) // gap rows separate, not the rule
})

test("renderMini: the stats line falls back to decimals and a unit when whole numbers collapse", () => {
  const model = buildStatsModel(
    [assistant("a0", T + 1000, { cost: 0.002 }), assistant("a1", T + 2000, { cost: 0.004 })],
    T,
  )
  const opts = { separator: "stats", yRange: "window", plotContext: false, plotTps: false, plotHit: false, plotDuration: false }
  const { rows } = renderMini(model, 30, opts)
  assert.equal(rows.length, 3) // two bar rows + the cost plot's stats row
  // Sub-cent costs would all round to "0" whole cents -> decimals + the \u00a2 unit.
  assert.equal(rows[2].text.trimEnd(), "2 req, [0.2\u00a2,0.4\u00a2] ~0.3\u00a2")
})

test("renderMini: the cost plot can show cumulative cost", () => {
  const model = buildStatsModel(
    [0, 1, 2, 3].map((i) => assistant(`a${i}`, T + (i + 1) * 1000, { cost: 0.25 })),
    T,
  )
  const opts = { rowsPerPlot: 1, plotContext: false, plotTps: false, plotHit: false, plotDuration: false }
  const base = renderMiniRows(model, 4, opts)
  assert.equal(base.length, 1) // the cost plot alone, one row
  assert.equal(base[0].text, "\u28ff\u28ff\u28ff\u28ff") // flat per-request cost
  assert.deepEqual(base[0].tips, ["#1 25\u00a2", "#2 25\u00a2", "#3 25\u00a2", "#4 25\u00a2"])
  const cum = renderMiniRows(model, 4, { ...opts, costMode: "cumulative" })
  // $0.25..$1.00 running total over the window's min..max: 0, 2, 3, 4 of
  // 4 dot rows.
  assert.equal(cum[0].text, " \u28e4\u28f6\u28ff")
  assert.deepEqual(cum[0].tips, ["#1 25\u00a2", "#2 50\u00a2", "#3 75\u00a2", "#4 $1.00"])
})

test("miniOptions: the cost values knob clamps like the rest", () => {
  assert.equal(miniOptions().costMode, "per-request")
  assert.equal(miniOptions({ costMode: "cumulative" }).costMode, "cumulative")
  assert.equal(miniOptions({ costMode: "bogus" }).costMode, "per-request")
})

test("renderMini: the wheel zoom halves the window right-anchored and floors at the whole session", () => {
  const model = buildStatsModel(
    Array.from({ length: 16 }, (_, i) => assistant(`a${i}`, T + (i + 1) * 1000, { cost: (i + 1) / 10 })),
    T,
  )
  const opts = { rowsPerPlot: 1, plotContext: false, plotTps: false, plotHit: false }
  // Zoom 0 = the x-axis window option's window: the most recent `width`
  // requests (#9..#16), one per cell.
  const base = renderMini(model, 8, opts)
  assert.deepEqual(base.rows[0].tips, [
    "#9 90\u00a2", "#10 $1.00", "#11 $1.10", "#12 $1.20",
    "#13 $1.30", "#14 $1.40", "#15 $1.50", "#16 $1.60",
  ])
  // Zoom +1 halves the window (#13..#16) and spreads its four bins over
  // the eight columns — each tip repeats across its bin's columns.
  const zoom1 = renderMini(model, 8, opts, 1)
  assert.deepEqual(zoom1.rows[0].tips, [
    "#13 $1.30", "#13 $1.30", "#14 $1.40", "#14 $1.40",
    "#15 $1.50", "#15 $1.50", "#16 $1.60", "#16 $1.60",
  ])
  // Zoom -3 doubles three times (window 64) -> floors at the whole
  // session: 16 requests folded two per bin, and -4 sees the same window.
  const out3 = renderMini(model, 8, opts, -3)
  const out4 = renderMini(model, 8, opts, -4)
  assert.equal(out3.rows[0].tips[0], "#1\u20132 [10,20] ~15\u00a2")
  assert.deepEqual(out4.rows[0].tips, out3.rows[0].tips)
})

test("renderMini: a zoomed-in window spreads its bins over every column", () => {
  const model = buildStatsModel(
    Array.from({ length: 16 }, (_, i) => assistant(`a${i}`, T + (i + 1) * 1000, { cost: (i + 1) / 10 })),
    T,
  )
  const { rows } = renderMini(model, 8, { rowsPerPlot: 1, plotContext: false, plotTps: false, plotHit: false }, 1)
  // Bins #13..#16 map to 0, 2, 3, 4 of the four dot rows (min..max
  // scaling, sharpen 0.8) and each bin repeats over two columns.
  assert.equal(rows[0].text, "  \u28e4\u28e4\u28f6\u28f6\u28ff\u28ff")
})

test("renderMini: the zoom note sits in the idle tip while zoomed", () => {
  const model = buildStatsModel(
    Array.from({ length: 16 }, (_, i) => assistant(`a${i}`, T + (i + 1) * 1000, { cost: (i + 1) / 10 })),
    T,
  )
  const opts = { rowsPerPlot: 1, plotContext: false, plotTps: false, plotHit: false }
  assert.equal(renderMini(model, 8, opts).idle, "")
  assert.equal(renderMini(model, 8, opts, 1).idle, "zoom +1 \u00b7 4 of 16 req")
  assert.equal(renderMini(model, 8, opts, -1).idle, "zoom -1 \u00b7 16 of 16 req")
})

test("StatsRpc: the mini input declares zoom (additionalProperties false)", () => {
  assert.equal(StatsRpc.methods.mini.input.properties.zoom?.type, "number")
  assert.equal(StatsRpc.methods.mini.input.additionalProperties, false)
})

test("mergeMessages keeps stored history, prefers fresher copies, keeps id-less records", () => {
  const stored = [{ id: "a", v: 1 }, { id: "b", v: 1 }]
  const fresh = [{ id: "b", v: 2 }, { id: "c", v: 1 }, { v: 9 }]
  assert.deepEqual(mergeMessages(stored, fresh), [
    { id: "a", v: 1 }, { id: "b", v: 2 }, { id: "c", v: 1 }, { v: 9 },
  ])
  assert.deepEqual(mergeMessages([], []), [])
})

test("history store round-trips per session under the temp directory", () => {
  const dir = join(tmpdir(), "opencode", `sess-stats-test-${process.pid}`)
  const file = historyFile("ses_abc/../x", dir)
  assert.ok(file.startsWith(dir))
  assert.ok(!file.includes(".."))
  writeHistory(file, [{ id: "m1" }])
  assert.deepEqual(readHistory(file), [{ id: "m1" }])
  assert.deepEqual(readHistory(join(dir, "missing.json")), [])
  rmSync(dir, { recursive: true, force: true })
})
