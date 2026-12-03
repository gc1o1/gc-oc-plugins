import test from "node:test"
import assert from "node:assert/strict"

import {
  ROW_TONES,
  TimelineRpc,
  buildTimelineModel,
  clampWidth,
  extractMessages,
  fmtCost,
  fmtTokens,
  formatTimelineDuration,
  formatTimelineOffset,
  messageID,
  messageRole,
  messageText,
  normalizeMessages,
  renderTimelineRows,
  requestPhases,
  timelineBar,
  timelineCell,
  timelineLabeledCells,
  timelineLayout,
  timelineRequestBar,
  timelineRequestSummary,
  timelineRuler,
  timelineSegmentBar,
  timelineTaskPrompt,
  timelineUnattributed,
  truncate,
} from "../shared.js"

// ---- fixtures --------------------------------------------------------------

const T = 1_700_000_000_000

const user = (id, created, text) => ({ id, type: "user", time: { created }, text })

const assistant = (id, created, opts = {}) => ({
  id,
  type: "assistant",
  time: { created, streamed: opts.streamed, completed: opts.completed },
  model: opts.model ?? { id: "m1", providerID: "p1" },
  agent: opts.agent ?? "build",
  cost: opts.cost ?? 0.42,
  tokens: { input: opts.tin ?? 1500, output: opts.tout ?? 300 },
  content: opts.content ?? [],
})

const idle = (id, created) => ({ id, type: "idle", time: { created }, outcome: "succeeded" })

const reasoning = (text, created, completed) =>
  ({ type: "reasoning", text, time: { created, completed } })
const answer = (text, created, completed) =>
  ({ type: "text", text, time: { created, completed } })
const tool = (name, ran, completed, status = "completed") =>
  ({ type: "tool", name, state: { status }, time: { ran, created: ran, completed } })

const SCENARIO = () => [
  user("u1", T, "fix the bug"),
  assistant("a1", T + 1000, {
    streamed: T + 9000,
    completed: T + 10000,
    content: [
      reasoning("hmm", T + 1500, T + 4000),
      answer("done", T + 5000, T + 8000),
      tool("bash", T + 8200, T + 8800),
    ],
  }),
  idle("i1", T + 11000),
  user("u2", T + 20000, "now tests"),
  assistant("a2", T + 21000, {
    content: [answer("running", T + 21500, undefined)],
  }),
]

// ---- message accessors -----------------------------------------------------

test("messageID/messageRole handle flat and wrapped shapes", () => {
  assert.equal(messageID({ id: "m1" }), "m1")
  assert.equal(messageID({ info: { id: "m2" } }), "m2")
  assert.equal(messageRole({ type: "assistant" }), "assistant")
  assert.equal(messageRole({ info: { role: "user" } }), "user")
  assert.equal(messageRole({}), "")
})

test("messageText handles flat text, content arrays and parts", () => {
  assert.equal(messageText({ type: "user", text: "hi" }), "hi")
  // Only text-type parts count as the human text (reasoning is not prose).
  assert.equal(messageText({ type: "assistant", content: [{ type: "text", text: "a" }, { type: "reasoning", text: "r" }] }), "a")
  assert.equal(messageText({ info: { role: "user" }, parts: [{ type: "text", text: "p" }] }), "p")
  assert.equal(messageText({ type: "user", text: "   " }), "")
})

test("extractMessages unwraps arrays, messages and data envelopes", () => {
  const list = [{ id: "m1" }]
  assert.equal(extractMessages(list), list)
  assert.equal(extractMessages({ messages: list }), list)
  assert.equal(extractMessages({ data: { messages: list } }), list)
  assert.equal(extractMessages({ data: list }), list)
  assert.deepEqual(extractMessages({ data: {} }), [])
})

// ---- normalizeMessages -----------------------------------------------------

test("normalizeMessages maps wire content to timeline items", () => {
  const [entry] = normalizeMessages([
    assistant("a1", T, {
      completed: T + 10000,
      streamed: T + 9000,
      content: [
        reasoning("hmm", T + 1500, T + 4000),
        answer("done", T + 5000, T + 8000),
        tool("bash", T + 8200, T + 8800),
        tool("task", T + 9000, T + 9500),
        { type: "structured", junk: true },
      ],
    }),
  ], T)
  assert.equal(entry.role, "assistant")
  assert.equal(entry.model, "m1")
  assert.equal(entry.agent, "build")
  assert.equal(entry.cost, 0.42)
  assert.equal(entry.tokensIn, 1500)
  assert.equal(entry.complete, true)
  assert.equal(entry.live, false)
  assert.deepEqual(entry.items.map((i) => i.kind), ["thoughts", "agent", "tools", "subagent"])
  assert.equal(entry.items[2].tool, "bash")
  assert.equal(entry.items[2].rawStart, T + 8200)
  assert.equal(entry.items[2].error, false)
  assert.equal(entry.items[3].kind, "subagent")
})

test("normalizeMessages: open parts stay open in unsettled messages", () => {
  const [entry] = normalizeMessages([
    assistant("a1", T, {
      content: [answer("streaming", T + 500, undefined), tool("bash", T + 600, undefined, "running")],
    }),
  ], T)
  assert.equal(entry.live, true)
  assert.equal(entry.complete, false)
  assert.equal(entry.items[0].end, null)
  assert.equal(entry.items[0].live, true)
  assert.equal(entry.items[1].end, null)
})

test("normalizeMessages: part fallbacks per timelineActionTimes semantics", () => {
  const [entry] = normalizeMessages([{
    info: { role: "assistant", time: { created: T, completed: T + 5000 } },
    parts: [
      { type: "text", text: "x", time: { start: T + 100 } }, // start, no end, settled msg -> event
      { type: "tool", tool: "bash", state: { status: "completed", time: { start: T + 200, end: T + 300 } } }, // state.time
      { type: "text", text: "y" }, // no times -> event at message time
    ],
  }], T)
  assert.equal(entry.items[0].start, T + 100)
  assert.equal(entry.items[0].end, T + 100)
  assert.equal(entry.items[1].start, T + 200)
  assert.equal(entry.items[1].end, T + 300)
  assert.equal(entry.items[2].start, T)
  assert.equal(entry.items[2].end, T)
})

test("normalizeMessages: user entries carry text and no items", () => {
  const [entry] = normalizeMessages([user("u1", T, "hello")], T)
  assert.equal(entry.role, "user")
  assert.equal(entry.text, "hello")
  assert.deepEqual(entry.items, [])
})

// ---- buildTimelineModel ----------------------------------------------------

test("buildTimelineModel groups tasks, metrics and requests", () => {
  const now = T + 30000
  const model = buildTimelineModel(normalizeMessages(SCENARIO(), now), now)
  assert.equal(model.windows.length, 2)
  assert.equal(model.live, true)

  const [w1, w2] = model.windows
  assert.equal(w1.index, 1)
  assert.equal(w1.start, T)
  assert.equal(w1.end, T + 11000) // idle marker closes the window
  assert.equal(w1.live, false)
  assert.equal(w1.metrics.requests, 1)
  assert.equal(w1.metrics.calls, 1)
  assert.equal(w1.metrics.cost, 0.42)
  assert.equal(w1.metrics.tin, 1500)
  assert.equal(w1.metrics.model, "m1")

  const req1 = w1.actions.find((a) => a.kind === "request")
  assert.equal(req1.seq, 1)
  assert.equal(req1.start, T + 1000)
  assert.equal(req1.end, T + 10000)
  assert.equal(req1.latency, 500) // first recorded content start - created
  assert.deepEqual(req1.phases.map((p) => p.kind), ["thoughts", "agent", "tools"])
  assert.equal(req1.phases[0].label, "thnk")
  assert.equal(req1.phases[2].label, "bash")

  assert.equal(w2.index, 2)
  assert.equal(w2.start, T + 20000)
  assert.equal(w2.live, true)
  assert.equal(w2.end, now) // live window reaches now
  const req2 = w2.actions.find((a) => a.kind === "request")
  assert.equal(req2.live, true)
  assert.equal(req2.end, now)
})

test("buildTimelineModel: a prompt during a response is a steer", () => {
  const now = T + 20000
  const messages = [
    user("u1", T, "go"),
    assistant("a1", T + 1000, { content: [answer("x", T + 1500)] }), // no completed -> live
    user("u2", T + 5000, "also this"),
  ]
  const model = buildTimelineModel(normalizeMessages(messages, now), now)
  assert.equal(model.windows.length, 1)
  assert.equal(model.windows[0].prompts.length, 2)
})

test("buildTimelineModel: only a real prompt after a settled response opens a task", () => {
  const now = T + 40000
  const messages = [
    user("u1", T, "one"),
    assistant("a1", T + 1000, { completed: T + 5000 }),
    idle("i1", T + 6000),
    user("u2", T + 7000, "two"),
    assistant("a2", T + 8000, { completed: T + 9000 }),
  ]
  const model = buildTimelineModel(normalizeMessages(messages, now), now)
  assert.equal(model.windows.length, 2)
  assert.equal(model.windows[1].start, T + 7000)
})

test("buildTimelineModel: textless user entries never open a task mid-stream", () => {
  const now = T + 20000
  const messages = [
    user("u1", T, "go"),
    assistant("a1", T + 1000, { completed: T + 5000 }),
    user("u2", T + 6000, "   "),
  ]
  const model = buildTimelineModel(normalizeMessages(messages, now), now)
  assert.equal(model.windows.length, 1)
})

// ---- bar geometry ----------------------------------------------------------

test("timelineCell clamps to the axis", () => {
  assert.equal(timelineCell(50, 0, 100, 11), 5)
  assert.equal(timelineCell(-5, 0, 100, 11), 0)
  assert.equal(timelineCell(500, 0, 100, 11), 10)
  assert.equal(timelineCell(50, 50, 50, 11), 0)
})

test("timelineBar draws spans and instant events", () => {
  assert.equal(timelineBar(0, 100, 20, 60, 5, "█"), " ██  ")
  assert.equal(timelineBar(0, 100, 50, 50, 5, "█"), "  █  ") // an event fills one cell
})

test("timelineLabeledCells floats the label before its bar", () => {
  const layout = timelineLayout(40, true)
  const bar = timelineBar(0, 100, 30, 80, layout.axis, "█")
  const out = timelineLabeledCells(bar, layout, "prompt", 6)
  assert.match(out, /prompt /)
  assert.ok(out.indexOf("prompt") < out.indexOf("█"))
  assert.equal(timelineLabeledCells(bar, layout, "", 0), layout.prefix + bar)
})

test("timelineLayout reserves only the summary text the rows trail", () => {
  // A measured gutter is exactly what the rows trail past their bars (the
  // floor is the duration column), capped at the historical 48.
  const tight = timelineLayout(100, true, 12)
  assert.equal(tight.summary, 12)
  assert.equal(tight.axis, 100 - 16 - 12 - 1)
  const capped = timelineLayout(100, true, 60)
  assert.equal(capped.summary, 48)
  assert.equal(capped.axis, 100 - 16 - 48 - 1)
  assert.equal(timelineLayout(100, true, 0).summary, 8) // never narrower than durations
  // Unmeasured callers keep the historical proportional gutter.
  assert.equal(timelineLayout(100, true).summary, 41)
})

test("timelineRuler brackets the axis with labels and ticks", () => {
  const ruler = timelineRuler(0, 60_000, 20)
  assert.equal(ruler.ticks.length, 20)
  assert.equal(ruler.labels.length, 20)
  assert.equal(ruler.ticks[0], "┬")
  assert.equal(ruler.ticks[19], "┬")
  assert.equal(ruler.labels[0], "0")
})

test("timelineSegmentBar keeps sub-cell gaps visible", () => {
  const out = timelineSegmentBar({ start: 0, end: 10 }, [{ start: 1, end: 2 }], 10)
  assert.match(out, /█/)
})

// ---- unattributed ----------------------------------------------------------

test("timelineUnattributed subtracts merged measured spans", () => {
  const gaps = timelineUnattributed({ start: 0, end: 100 }, [
    { start: 10, end: 20 },
    { start: 15, end: 30 }, // overlap merges
  ])
  assert.deepEqual(gaps, [{ start: 0, end: 10 }, { start: 30, end: 100 }])
  assert.deepEqual(timelineUnattributed({ start: 0, end: 100 }, [{ start: 0, end: 100 }]), [])
})

// ---- request lanes ---------------------------------------------------------

test("timelineRequestBar draws T0, phases and completion marks", () => {
  const task = { start: 0, end: 10_000 }
  const request = { start: 1000, requestStart: 1000, end: 9000, latency: 2000, live: false }
  const phases = [
    { kind: "thoughts", start: 3000, end: 4000, live: false },
    { kind: "tools", start: 5000, end: 6000, live: false },
    { kind: "agent", start: null, end: null, live: false }, // unmeasured stays unmeasured
  ]
  const bar = timelineRequestBar(task, request, phases, 10)
  assert.match(bar, /·/) // before T0
  assert.match(bar, /├/) // T0 marker
  assert.match(bar, /█/) // thnk overlay
  assert.match(bar, /⣿/) // tool overlay
  assert.match(bar, /┤ ?$/) // request end (the axis keeps its trailing cell)
  const live = timelineRequestBar(task, { ...request, live: true }, [], 10)
  assert.match(live, /› ?$/)
})

test("timelineRequestSummary only prints measured values", () => {
  const request = { start: 0, end: 4000, requestStart: 0, latency: 1200, live: false }
  const phases = [
    { kind: "thoughts", label: "thnk", start: 200, end: 2200, live: false },
    { kind: "thoughts", label: "thnk", start: 500, end: 1500, live: false }, // overlap merges
    { kind: "tools", label: "bash", start: 2000, end: 3000, live: false }, // tools stay on rows
  ]
  assert.equal(timelineRequestSummary(request, phases), "4s T0=1s thnk=2s")
  assert.equal(timelineRequestSummary({ start: 0, end: 400, latency: 100, live: false }, []), "")
  assert.equal(timelineRequestSummary({ start: 0, end: 4000, requestStart: 0, latency: null, live: true }, []), "4s+")
  const unknown = timelineRequestSummary(request, [
    { kind: "agent", label: "ans", start: null, end: null, live: false },
  ])
  assert.doesNotMatch(unknown, /ans=/)
})

test("requestPhases leaves unmeasured phases unknown", () => {
  const request = { start: T, end: T + 5000, live: true }
  const items = [
    { kind: "thoughts", start: T + 100, end: null, rawStart: T + 100, rawEnd: null, live: true },
    { kind: "agent", start: T + 200, end: T + 300, rawStart: null, rawEnd: T + 300, live: false },
    { kind: "tools", tool: "bash", start: T, end: T, rawStart: null, rawEnd: null, live: false },
  ]
  const phases = requestPhases(request, items)
  assert.equal(phases[0].start, T + 100)
  assert.equal(phases[0].end, T + 5000) // open phase of a live request runs to its end
  assert.equal(phases[0].live, true)
  assert.equal(phases[1].start, null) // never recorded a start -> unknown
  assert.equal(phases[2].label, "bash")
})

// ---- prompt anchor ---------------------------------------------------------

test("timelineTaskPrompt anchors and 'continued from' fallback", () => {
  const task = { start: 10_000, end: 20_000 }
  const inside = timelineTaskPrompt(task, [{ created: 12_000, text: "in" }])
  assert.equal(inside.continued, false)
  assert.equal(inside.prompt.text, "in")
  const before = timelineTaskPrompt(task, [{ created: 1_000, text: "before" }])
  assert.equal(before.continued, true)
  assert.equal(before.prompt.text, "before")
  assert.equal(timelineTaskPrompt(task, []).prompt, null)
})

// ---- formatting ------------------------------------------------------------

test("formatTimelineOffset/Duration humanize durations", () => {
  assert.equal(formatTimelineOffset(4500), "5s")
  assert.equal(formatTimelineOffset(90_000), "1m30s")
  assert.equal(formatTimelineOffset(3_720_000), "1h2m0s")
  assert.equal(formatTimelineOffset(-1), "—")
  assert.equal(formatTimelineDuration(400), "<1s")
  assert.equal(formatTimelineDuration(2000), "2s")
})

test("fmtCost/fmtTokens/truncate/clampWidth basics", () => {
  assert.equal(fmtCost(0), "0¢")
  assert.equal(fmtCost(0.42), "42¢")
  assert.equal(fmtCost(0.042), "4.2¢")
  assert.equal(fmtCost(1.5), "$1.50")
  assert.equal(fmtTokens(999), "999")
  assert.equal(fmtTokens(1500), "1.5k")
  assert.equal(fmtTokens(2_000_000), "2M")
  assert.equal(truncate("hello", 3), "he…")
  assert.equal(truncate("hi", 5), "hi")
  assert.equal(clampWidth(10), 36)
  assert.equal(clampWidth(500), 500) // wide panels render at their true width
  assert.equal(clampWidth(1200), 512) // one bogus value still cannot build absurd bars
  assert.equal(clampWidth("nope"), 100)
  assert.equal(clampWidth(80.6), 81)
})

// ---- rendering -------------------------------------------------------------

test("renderTimelineRows paints legend, newest task first, clipped rows", () => {
  const now = T + 30000
  const model = buildTimelineModel(normalizeMessages(SCENARIO(), now), now)
  const rows = renderTimelineRows(model, 90, now)
  const text = rows.map((r) => r.text)
  const joined = text.join("\n")

  assert.match(joined, /LLM row/)
  assert.match(joined, /task 2 ·/)
  assert.match(joined, /prompt: now tests/)
  assert.match(joined, /prompt: fix the bug/)
  assert.match(joined, /req1/)
  assert.match(joined, /unattributed/)
  assert.match(joined, /between tasks ·/)
  assert.ok(text.indexOf(text.find((l) => /task 2 ·/.test(l)))
    < text.indexOf(text.find((l) => /task 1 ·/.test(l))), "newest task first")
  for (const row of rows) {
    assert.ok(row.text.length <= 90, `row clipped: ${row.text.length} > 90`)
    assert.ok(ROW_TONES.includes(row.tone), `tone ${row.tone}`)
  }
  assert.equal(rows[0].text, "timeline · task axes: LLM requests, first-token latency, tools, unattributed time")
})

test("renderTimelineRows: metrics line and live state", () => {
  const now = T + 30000
  const model = buildTimelineModel(normalizeMessages(SCENARIO(), now), now)
  const joined = renderTimelineRows(model, 100, now).map((r) => r.text).join("\n")
  assert.match(joined, /42¢ · 1 request · 1 tool call · 1.5k in \/ 300 out · m1 · build/)
  assert.match(joined, /task 2 · .* in flight/)
})

test("renderTimelineRows gives the axis the columns the summaries do not need", () => {
  const now = T + 30000
  const model = buildTimelineModel(normalizeMessages(SCENARIO(), now), now)
  const rows = renderTimelineRows(model, 240, now).map((r) => r.text)
  // The ruler row spans prefix(17) + axis; the old fixed 48-column summary
  // gutter stopped it at 192 columns even at width 240.
  const ruler = rows.find((line) => line.includes("┬"))
  assert.ok(ruler.length > 192, `axis starved: ruler ${ruler.length} columns`)
})

test("renderTimelineRows: empty model explains itself", () => {
  const rows = renderTimelineRows({ windows: [], live: false }, 80, T)
  assert.match(rows.map((r) => r.text).join("\n"), /no task timeline yet/)
  for (const row of rows) assert.ok(ROW_TONES.includes(row.tone))
})

test("TimelineRpc contract shape is complete", () => {
  assert.equal(TimelineRpc.id, "tline")
  assert.ok(TimelineRpc.methods.render.input.properties.sessionID)
  assert.ok(TimelineRpc.methods.render.errors.no_session)
  assert.ok(TimelineRpc.methods.render.errors.fetch_failed)
})
