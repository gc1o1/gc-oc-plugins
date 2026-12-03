import test from "node:test"
import assert from "node:assert/strict"

import {
  CtxBarRpc,
  apportion,
  assignTasks,
  barRuns,
  barSegments,
  buildContextReport,
  buildHistorySeries,
  clampBarWidth,
  clampHeight,
  clampWidth,
  classifyItem,
  compactionBoundary,
  entryPlans,
  estTokensOf,
  extractMessages,
  findAnchor,
  compressionSummaries,
  findCompressMarks,
  fmtCompact,
  FRAMING_PER_MESSAGE,
  mcpServerFor,
  normalizeEntries,
  renderCaption,
  renderDetailRows,
  renderHistoryChart,
  snapshotFromHookEvent,
  splitTextSections,
  toneHex,
  usageOf,
  usableContext,
  wrapperPairs,
  zoomFrom,
} from "../shared.js"

// ---- fixtures --------------------------------------------------------------

const tokens = (input, opts = {}) => ({
  input,
  output: opts.output ?? 0,
  reasoning: opts.reasoning ?? 0,
  cache: { read: opts.cacheRead ?? 0, write: opts.cacheWrite ?? 0 },
})

// A v2 wire payload (docs/V2-CONTRACTS.md): user -> assistant(tool) -> idle.
function wirePayload() {
  return {
    data: [
      { id: "msg_u", type: "user", text: "hello there", time: { created: 1 } },
      {
        id: "msg_a",
        type: "assistant",
        agent: "build",
        model: { id: "claude-x", providerID: "anthropic" },
        content: [
          { type: "reasoning", text: "thinking hard" },
          { type: "text", text: "working on it" },
          {
            type: "tool",
            name: "read",
            state: { input: { filePath: "/a/b.txt" }, output: "file body here", title: "b.txt" },
          },
        ],
        cost: 0.5,
        finish: "stop",
        tokens: tokens(100, { output: 7, reasoning: 3, cacheRead: 50 }),
      },
      { id: "msg_idle", type: "idle", outcome: "succeeded", time: { created: 3 } },
    ],
  }
}

// The older {info, parts} wrapper with step metadata.
function legacyPayload() {
  return [
    { info: { id: "m1", role: "user" }, parts: [{ id: "p1", type: "text", text: "do it" }] },
    {
      info: { id: "m2", role: "assistant", model: { providerID: "openai", modelID: "gpt-x" } },
      parts: [
        { id: "p2", type: "step-start" },
        { id: "p3", type: "text", text: "first step output" },
        { id: "p4", type: "step-finish", tokens: tokens(20, { output: 5 }) },
        { id: "p5", type: "step-start" },
        { id: "p6", type: "text", text: "final step output" },
        { id: "p7", type: "step-finish", tokens: tokens(20, { output: 5, cacheRead: 10 }) },
      ],
    },
  ]
}

// ---- basics ---------------------------------------------------------------

test("estTokensOf is bytes/4 ceiling and safe on garbage", () => {
  assert.equal(estTokensOf("abcd"), 1)
  assert.equal(estTokensOf("abcde"), 2)
  assert.equal(estTokensOf(""), 0)
  assert.equal(estTokensOf(null), 0)
})

test("usageOf mirrors the ctxPromptTokens contract (input + cache.read + cache.write)", () => {
  const usage = usageOf(tokens(10, { output: 2, reasoning: 3, cacheRead: 40, cacheWrite: 5 }))
  assert.equal(usage.prompt, 55)
  assert.equal(usage.total, 55)
  assert.equal(usage.output, 2)
  assert.equal(usage.reasoning, 3)
})

test("usableContext reserves output (or the compaction buffer with explicit limit.input)", () => {
  assert.equal(usableContext({ limit: { context: 200000, output: 64000 } }), 200000 - 32000)
  assert.equal(usableContext({ limit: { context: 200000, output: 8000, input: 100000 } }), 100000 - 8000)
  assert.equal(usableContext(null), 0)
  assert.equal(usableContext({ limit: {} }), 0)
})

test("clampWidth / clampBarWidth bound bogus sizes", () => {
  assert.equal(clampWidth(2), 36)
  assert.equal(clampWidth(1000), 512)
  assert.equal(clampWidth(undefined), 100)
  assert.equal(clampBarWidth(3), 12)
  assert.equal(clampBarWidth(100), 60)
  assert.equal(clampBarWidth(24), 24)
})

// ---- text sections --------------------------------------------------------

test("splitTextSections separates reminders, instructions, skills and env blocks", () => {
  const text = [
    "Please fix the bug.",
    "<system-reminder>do not show this</system-reminder>",
    "Instructions from: /repo/AGENTS.md",
    "",
    "Be brief.",
    "Skills provide specialized instructions",
    "<available_skills><skill id=x /></available_skills>",
    "Here is some useful information about the environment:",
    "<env>cwd=/repo</env>",
  ].join("\n")
  const kinds = splitTextSections(text).map((s) => s.kind)
  assert.ok(kinds.includes("reminder"))
  assert.ok(kinds.includes("instructions"))
  assert.ok(kinds.includes("skills"))
  assert.ok(kinds.includes("environment"))
  // The plain prologue survives as ordinary text.
  const plain = splitTextSections(text).filter((s) => s.kind === "")
  assert.ok(plain.some((s) => s.text.includes("Please fix the bug.")))
})

test("splitTextSections ignores empty input and dcp-variant reminders", () => {
  assert.deepEqual(splitTextSections(""), [])
  const s = splitTextSections("<dcp-system-reminder>quiet</dcp-system-reminder>")
  assert.equal(s.length, 1)
  assert.equal(s[0].kind, "reminder")
})

test("splitTextSections keeps sections non-overlapping and ordered by position", () => {
  const text = "tail\nInstructions from: A.md\nbody\nHere is some useful information about the environment:\nenv body"
  const sections = splitTextSections(text)
  const joined = sections.map((s) => s.text).join("")
  assert.equal(joined.replace(/\s+/g, ""), text.replace(/\s+/g, ""))
  const kinds = sections.map((s) => s.kind)
  assert.deepEqual(kinds.slice(-2), ["instructions", "environment"])
})

// ---- normalization --------------------------------------------------------

test("extractMessages tolerates bare arrays and envelopes", () => {
  assert.equal(extractMessages([1]).length, 1)
  assert.equal(extractMessages({ data: [1, 2] }).length, 2)
  assert.equal(extractMessages({ messages: [1] }).length, 1)
  assert.equal(extractMessages({ data: { messages: [1, 2, 3] } }).length, 3)
  assert.deepEqual(extractMessages(null), [])
})

test("normalizeEntries reads the v2 wire shape (user text, content items, idle)", () => {
  const entries = normalizeEntries(wirePayload())
  assert.equal(entries.length, 3)
  assert.equal(entries[0].kind, "user")
  assert.equal(entries[0].items[0].text, "hello there")
  assert.equal(entries[1].kind, "assistant")
  assert.equal(entries[1].model.providerID, "anthropic")
  assert.equal(entries[1].model.modelID, "claude-x")
  assert.equal(entries[1].tokens.prompt, 150)
  assert.deepEqual(entries[1].items.map((i) => i.type), ["reasoning", "text", "tool"])
  assert.equal(entries[2].kind, "idle")
})

test("normalizeEntries reads the older {info, parts} wrapper with step parts", () => {
  const entries = normalizeEntries(legacyPayload())
  assert.equal(entries.length, 2)
  assert.equal(entries[1].items.filter((i) => i.type === "step-finish").length, 2)
  assert.equal(entries[1].items.find((i) => i.type === "step-finish").tokens.prompt, 20)
})

test("normalizeEntries survives garbage", () => {
  assert.deepEqual(normalizeEntries(null), [])
  assert.deepEqual(normalizeEntries({}), [])
  assert.deepEqual(normalizeEntries({ data: [null, 42, "x"] }), [])
})

// ---- anchor ---------------------------------------------------------------

test("findAnchor prefers the last step-finish and pins its contextEnd at the step-start", () => {
  const anchor = findAnchor(normalizeEntries(legacyPayload()))
  assert.equal(anchor.basis, "step")
  assert.equal(anchor.usage.prompt, 30) // 20 + 10 cacheRead
  assert.equal(anchor.messageID, "m2")
  assert.equal(anchor.contextEnd, 3) // items[3] is the final step's step-start
})

test("findAnchor falls back to message-level usage (basis message)", () => {
  const anchor = findAnchor(normalizeEntries(wirePayload()))
  assert.equal(anchor.basis, "message")
  assert.equal(anchor.usage.prompt, 150)
  assert.equal(anchor.messageID, "msg_a")
})

test("findAnchor skips zeroed and errored assistant records", () => {
  const entries = normalizeEntries([
    { id: "z", type: "assistant", content: [{ type: "text", text: "x" }], tokens: tokens(0) },
    { id: "e", type: "assistant", error: "boom", content: [], tokens: tokens(99) },
  ])
  assert.equal(findAnchor(entries), null)
  assert.equal(findAnchor([]), null)
})

test("compactionBoundary starts the walk at the newest compaction marker", () => {
  const entries = normalizeEntries([
    { id: "a", type: "user", text: "old" },
    { id: "b", type: "compaction", status: "completed", summary: "we did things" },
    { id: "c", type: "user", text: "new" },
  ])
  assert.equal(compactionBoundary(entries), 1)
  assert.equal(compactionBoundary(normalizeEntries(wirePayload())), 0)
})

// ---- classification -------------------------------------------------------

test("classifyItem routes synthetic text to attachments and reminders out of input", () => {
  const synthetic = classifyItem({ type: "text", text: "Called Read…", synthetic: true }, "user", {})
  assert.equal(synthetic[0].id, "attachments")
  const mixedText = "hi <system-reminder>shhh</system-reminder> there"
  const mixed = classifyItem({ type: "text", text: mixedText }, "user", {})
  const ids = mixed.map((c) => c.id)
  assert.ok(ids.includes("reminders"))
  assert.ok(ids.includes("input"))
  const total = mixed.reduce((sum, c) => sum + c.tokens, 0)
  assert.equal(total, splitTextSections(mixedText).reduce((sum, s) => sum + estTokensOf(s.text), 0))
})

test("classifyItem splits tool calls from results and honors skill + MCP attribution", () => {
  const tool = {
    type: "tool",
    tool: "read",
    state: { input: { filePath: "/x" }, output: "body", title: "x" },
  }
  const parts = classifyItem(tool, "assistant", {})
  assert.deepEqual(parts.map((p) => p.id).sort(), ["tool-calls", "tool-results"])
  assert.equal(classifyItem({ ...tool, tool: "skill" }, "assistant", {})[0].id, "skill")
  assert.equal(
    classifyItem({ ...tool, tool: "mcp-outlook_x" }, "assistant", { mcpServers: ["mcp-outlook"] })[0].id,
    "mcp:mcp-outlook",
  )
  assert.equal(
    classifyItem({ ...tool, tool: "bare_lookup" }, "assistant", { mcpToolPatterns: { refdata: ["bare_"] } })[0].id,
    "mcp:refdata",
  )
})

test("classifyItem counts v2 wire tool results (state.content / state.error), not just legacy output", () => {
  // On the v2 wire every tool result arrives as state.content text blocks;
  // state.output is undefined there.  Missing it is what blew up "unaccounted".
  const text = "x".repeat(400)
  const withContent = classifyItem(
    {
      type: "tool",
      tool: "read",
      state: { input: { filePath: "/big" }, status: "completed", content: [{ type: "text", text }] },
    },
    "assistant",
    {},
  )
  assert.equal(withContent.find((p) => p.id === "tool-results").tokens, estTokensOf(text))

  const errored = classifyItem(
    {
      type: "tool",
      tool: "bash",
      state: { input: { cmd: "y" }, status: "error", error: "command failed spectacularly" },
    },
    "assistant",
    {},
  )
  assert.equal(errored.find((p) => p.id === "tool-results").tokens, estTokensOf("command failed spectacularly"))

  const block = { type: "resource", uri: "/a" }
  const jsonBlocks = classifyItem(
    { type: "tool", tool: "bash", state: { input: {}, status: "completed", content: [block] } },
    "assistant",
    {},
  )
  assert.equal(jsonBlocks.find((p) => p.id === "tool-results").tokens, estTokensOf(JSON.stringify(block)))
})

test("classifyItem counts reasoning as thoughts, files as attachments, steps as nothing", () => {
  assert.equal(classifyItem({ type: "reasoning", text: "hm" }, "assistant", {})[0].id, "thoughts")
  assert.equal(classifyItem({ type: "file", filename: "a.txt", mime: "text/plain" }, "user", {})[0].id, "attachments")
  assert.deepEqual(classifyItem({ type: "step-start" }, "assistant", {}), [])
  assert.deepEqual(classifyItem({ type: "patch", diff: "x" }, "assistant", {}), [])
})

test("mcpServerFor needs the underscore prefix and consults patterns first", () => {
  assert.equal(mcpServerFor("mcp-out_x", ["mcp-out"]), "mcp-out")
  assert.equal(mcpServerFor("mcp-outlook_x", ["mcp-out"]), null)
  assert.equal(mcpServerFor("bare", null, { s: ["bare"] }), "s")
  assert.equal(mcpServerFor("plain_tool", ["mcp-out"]), null)
})

// ---- snapshot (the server hook) -------------------------------------------

test("snapshotFromHookEvent itemizes system sections and counts tool schemas", () => {
  const snapshot = snapshotFromHookEvent({
    sessionID: "ses_1",
    agent: "build",
    model: { id: "claude-x", providerID: "anthropic" },
    system: [
      { type: "text", text: "You are OpenCode." },
      { type: "text", text: "Instructions from: /repo/AGENTS.md\n\nBe brief." },
      { type: "text", text: "Skills provide specialized instructions\n<available_skills>x</available_skills>" },
      { type: "text", text: "Here is some useful information about the environment:\n<env>cwd</env>" },
    ],
    tools: { read: { description: "Read", input: { type: "object" } }, write: { description: "Write", input: {} } },
  })
  const ids = [...snapshot.buckets.keys()]
  assert.ok(ids.includes("system-prompt"))
  assert.ok(ids.includes("instructions"))
  assert.ok(ids.includes("skills-catalog"))
  assert.ok(ids.includes("environment"))
  assert.equal(snapshot.toolCount, 2)
  assert.ok(snapshot.buckets.get("tool-schemas").tokens > 0)
  assert.equal(snapshot.model.modelID, "claude-x")
})

// ---- the report -----------------------------------------------------------

test("buildContextReport answers ok:false without a completed request", () => {
  const report = buildContextReport({ entries: normalizeEntries([{ id: "u", type: "user", text: "hi" }]) })
  assert.equal(report.ok, false)
  assert.equal(report.reason, "no-completed-call")
})

test("buildContextReport totals prompt + generated + trailing and keeps unaccounted >= 0", () => {
  const payload = wirePayload()
  payload.data.push({ id: "msg_u2", type: "user", text: "and now?" })
  const report = buildContextReport({ entries: normalizeEntries(payload) })
  assert.equal(report.ok, true)
  assert.equal(report.prompt, 150)
  assert.equal(report.generated, 10)
  assert.equal(report.trailing, estTokensOf("and now?") + FRAMING_PER_MESSAGE) // its serialization rides along
  assert.equal(report.total, 150 + 10 + estTokensOf("and now?") + FRAMING_PER_MESSAGE)
  const residual = report.rows.find((row) => row.group === "residual")
  const sum = report.rows.reduce((s, row) => s + row.tokens, 0)
  const visible = sum - residual.tokens
  // residual absorbs the shortfall and clamps at 0 — tiny fixtures now overshoot
  // the exact total (framing alone is 295/message), so the rows may sum above it.
  assert.equal(residual.tokens, Math.max(0, report.total - visible))
  assert.equal(sum, Math.max(report.total, visible))
})

test("buildContextReport shows request-side rows only with a snapshot (else hidden)", () => {
  const withSnap = buildContextReport({
    entries: normalizeEntries(wirePayload()),
    snapshot: snapshotFromHookEvent({
      system: [{ type: "text", text: "You are OpenCode." }],
      tools: { read: { description: "r", input: {} } },
    }),
  })
  const ids = withSnap.rows.map((row) => row.id)
  assert.ok(ids.includes("system-prompt"))
  assert.ok(ids.includes("tool-schemas"))
  assert.ok(ids.includes("unaccounted"))
  assert.equal(withSnap.snapshot.toolCount, 1)

  const noSnap = buildContextReport({ entries: normalizeEntries(wirePayload()) })
  assert.ok(!noSnap.rows.map((row) => row.id).includes("system-prompt"))
  assert.ok(noSnap.rows.some((row) => row.id === "hidden"))
  assert.equal(noSnap.snapshot, null)
})

test("buildContextReport flags message-level usage and the overshoot case", () => {
  const report = buildContextReport({ entries: normalizeEntries(wirePayload()) })
  assert.equal(report.anchor.basis, "message")
  // Force an overshoot: estimates above the reported totals must clamp the
  // residual to 0 and report the excess instead of negative hidden.
  const big = buildContextReport({
    entries: normalizeEntries([
      {
        id: "a",
        type: "assistant",
        content: [{ type: "text", text: "x".repeat(4000) }], // ~1000 est tokens
        tokens: tokens(10, { output: 5 }),
      },
    ]),
  })
  assert.equal(big.rows.find((row) => row.group === "residual").tokens, 0)
  assert.ok(big.overshoot > 0)
  assert.ok(big.overshootPct > 0)
})

test("buildContextReport window percentages are null (never 0) while the window is unknown", () => {
  const report = buildContextReport({ entries: normalizeEntries(wirePayload()) })
  assert.equal(report.contextWindow, 0)
  assert.equal(report.windowUsedPct, null)
  for (const row of report.rows) assert.equal(row.windowPct, null)

  const windowed = buildContextReport({ entries: normalizeEntries(wirePayload()), contextWindow: 1000 })
  assert.equal(windowed.windowUsedPct, 16) // 160 of 1000
  assert.ok(windowed.rows.every((row) => row.windowPct != null))
})

test("buildContextReport rows run biggest to smallest (bar follows)", () => {
  const report = buildContextReport({
    entries: normalizeEntries(wirePayload()),
    snapshot: snapshotFromHookEvent({
      system: [{ type: "text", text: "You are OpenCode." }],
      tools: { read: { description: "r", input: {} } },
    }),
  })
  const tokens = report.rows.map((row) => row.tokens)
  assert.deepEqual(tokens, [...tokens].sort((a, b) => b - a))
  // The bar is the same order (it and the table share report.rows).
  const segTokens = barSegments(report, 30).map((segment) => segment.tokens)
  assert.deepEqual(segTokens, [...segTokens].sort((a, b) => b - a))
})

test("buildContextReport walks only the post-compaction context", () => {
  const report = buildContextReport({
    entries: normalizeEntries([
      { id: "old", type: "user", text: "y".repeat(400) }, // ~100 est, before the boundary
      { id: "c", type: "compaction", status: "completed", summary: "zzz" },
      { id: "new", type: "user", text: "after" },
      { id: "a", type: "assistant", content: [{ type: "text", text: "ok" }], tokens: tokens(50) },
    ]),
  })
  const input = report.rows.find((row) => row.id === "input")
  assert.equal(input.tokens, estTokensOf("after"))
  assert.ok(report.rows.some((row) => row.id === "compaction"))
})

// ---- bar geometry ---------------------------------------------------------

test("apportion always sums to width and never zeroes a real slice", () => {
  const cells = apportion([10, 10, 1], 7)
  assert.equal(cells.reduce((a, b) => a + b, 0), 7)
  assert.ok(cells[2] >= 1)
  assert.deepEqual(apportion([0, 0], 5), [0, 0])
  assert.deepEqual(apportion([1, 2], 0), [0, 0])
})

test("barSegments / barRuns cover the width in block characters", () => {
  const report = buildContextReport({ entries: normalizeEntries(wirePayload()) })
  const segments = barSegments(report, 20)
  assert.equal(segments.reduce((sum, s) => sum + s.cells, 0), 20)
  const runs = barRuns(report, 20)
  assert.ok(runs.every((run) => /^█+$/.test(run.text)))
  assert.equal(runs.reduce((sum, run) => sum + run.text.length, 0), 20)
  assert.deepEqual(barSegments({ ok: false }, 20), [])
})

test("barRuns carries hover hints naming the category and its size", () => {
  const report = {
    ok: true,
    rows: [
      { id: "thoughts", label: "thoughts", tokens: 30, pct: 75, windowPct: null, count: 1 },
      { id: "input", label: "input (your prompts)", tokens: 10, pct: 25, windowPct: null, count: 1 },
    ],
    total: 40,
  }
  const runs = barRuns(report, 20)
  assert.equal(runs.length, 2)
  assert.deepEqual(runs[0].meta, { id: "thoughts", hint: "thoughts 30" })
  assert.deepEqual(runs[1].meta, { id: "input", hint: "input (your prompts) 10" })
  assert.ok(runs.every((run) => /^█+$/.test(run.text)))
})

test("bar hover hints shorten the token count with k and drop the percentage", () => {
  const report = {
    ok: true,
    rows: [
      { id: "thoughts", label: "thoughts", tokens: 57200, pct: 28.6, windowPct: null, count: 3 },
      { id: "input", label: "input (your prompts)", tokens: 1500, pct: 0.8, windowPct: null, count: 1 },
    ],
    total: 58700,
  }
  const runs = barRuns(report, 20)
  assert.deepEqual(runs.map((run) => run.meta.hint), [
    "thoughts 57.2k",
    "input (your prompts) 1.5k",
  ])
  assert.ok(runs.every((run) => !run.meta.hint.includes("%")), "no percentage in bar hints")
})

test("toneHex returns stable distinct colors and rotates MCP servers", () => {
  assert.equal(toneHex("input"), toneHex("input"))
  assert.notEqual(toneHex("input"), toneHex("output"))
  assert.notEqual(toneHex("mcp:alpha"), toneHex("mcp:beta"))
  assert.equal(toneHex("nonsense"), null)
})

test("toneHex gives every fixed category its own color", () => {
  // unaccounted/hidden deliberately share one muted gray; everything else
  // must be pairwise distinct (tool-calls vs instructions once collided).
  const ids = [
    "input", "reminders", "attachments", "thoughts", "output", "compaction",
    "framing",
    "skill", "tool-calls", "tool-results", "agent", "other", "system-prompt",
    "instructions", "environment", "skills-catalog", "tool-schemas",
    "unaccounted",
  ]
  assert.equal(new Set(ids.map(toneHex)).size, ids.length)
})

test("normalizeEntries keeps v2 synthetic/system records and skips pure events", () => {
  const entries = normalizeEntries([
    { id: "s1", type: "synthetic", text: "Instructions from: agent/AGENTS.md", time: { created: 1000 } },
    { id: "n1", type: "system", text: "New skills are available: foo", metadata: { notice: "instructions" }, time: { created: 1100 } },
    { id: "e1", type: "model-switched", model: { id: "m" }, previous: { id: "p" } },
  ])
  assert.deepEqual(
    entries.map((e) => [e.id, e.kind, e.role, e.items]),
    [
      ["s1", "synthetic", "synthetic", [{ type: "text", text: "Instructions from: agent/AGENTS.md" }]],
      ["n1", "system", "system", [{ type: "text", text: "New skills are available: foo" }]],
    ],
  )
})

test("classifyItem routes injected record text by role and section", () => {
  assert.equal(classifyItem({ type: "text", text: "plain notice" }, "system", {})[0].id, "reminders")
  assert.equal(classifyItem({ type: "text", text: "plain attachment" }, "synthetic", {})[0].id, "attachments")
  assert.equal(classifyItem({ type: "text", text: "New skills are available: foo" }, "system", {})[0].id, "skills-catalog")
  assert.equal(classifyItem({ type: "text", text: "Instructions from: agent/AGENTS.md" }, "synthetic", {})[0].id, "instructions")
})

test("buildContextReport counts per-message framing on every sent message", () => {
  const entries = [
    { id: "m0", kind: "user", role: "user", error: false, tokens: {}, model: null, time: {}, items: [{ type: "text", text: "q".repeat(400) }] },
    { id: "m1", kind: "assistant", role: "assistant", error: false, tokens: { prompt: 400, output: 10, reasoning: 0 }, model: null, time: {}, items: [] },
  ]
  const report = buildContextReport({ entries })
  const framing = report.rows.find((row) => row.id === "framing")
  assert.ok(framing, "framing row present")
  assert.equal(framing.tokens, 2 * FRAMING_PER_MESSAGE)
  assert.equal(framing.count, 2)
})

// ---- rendering ------------------------------------------------------------

test("detail bar labels start at section boundaries and truncate long names to their section", () => {
  const report = buildContextReport({ entries: normalizeEntries(wirePayload()) })
  report.rows = [
    { id: "thoughts", label: "thoughts", tokens: 30, pct: 50 },
    { id: "tool-calls", label: "tool calls (arguments)", tokens: 10, pct: 16.7 },
    { id: "compaction", label: "compaction summary", tokens: 20, pct: 33.3 },
  ]
  const rows = renderDetailRows(report, 60)
  const barIndex = rows.findIndex((row) => row.parts.some((p) => /^█+$/.test(p.text)))
  const labels = rows[barIndex + 1].parts
  assert.deepEqual(labels, [
    { text: "thoughts".padEnd(30), tone: "thoughts", meta: { id: "thoughts", hint: "thoughts 30" } },
    { text: "tool calls".padEnd(10), tone: "tool-calls", meta: { id: "tool-calls", hint: "tool calls (arguments) 10" } },
    { text: "compaction summary".padEnd(20), tone: "compaction", meta: { id: "compaction", hint: "compaction summary 20" } },
  ])
  const text = labels.map((p) => p.text).join("")
  assert.equal(text.length, 60)
  assert.equal(text.indexOf("compaction summary"), 40)
  assert.ok(!text.includes("█"), "no redundant legend swatches")
})

test("detail bar labels fit exactly without truncation", () => {
  const report = buildContextReport({ entries: normalizeEntries(wirePayload()) })
  report.rows = [
    { id: "thoughts", label: "thoughts", tokens: 8 },
    { id: "input", label: "input (your prompts)", tokens: 28 },
  ]
  const rows = renderDetailRows(report, 36)
  const barIndex = rows.findIndex((row) => row.parts.some((p) => /^█+$/.test(p.text)))
  assert.equal(rows[barIndex + 1].parts[0].text, "thoughts")
  assert.equal(rows[barIndex + 1].parts[1].text, "input (your prompts)".padEnd(28))
})

test("detail bar labels stay empty when at most 3 characters fit", () => {
  const report = buildContextReport({ entries: normalizeEntries(wirePayload()) })
  report.rows = [
    { id: "thoughts", label: "thoughts", tokens: 8, pct: 22.2 },
    { id: "input", label: "input (your prompts)", tokens: 25, pct: 69.4 },
    { id: "tool-calls", label: "tool calls (arguments)", tokens: 3, pct: 8.3 },
  ]
  const rows = renderDetailRows(report, 36)
  const barIndex = rows.findIndex((row) => row.parts.some((p) => /^█+$/.test(p.text)))
  assert.deepEqual(rows[barIndex + 1].parts, [
    { text: "thoughts".padEnd(8), tone: "thoughts", meta: { id: "thoughts", hint: "thoughts 8" } },
    { text: "input (your prompts)".padEnd(25), tone: "input", meta: { id: "input", hint: "input (your prompts) 25" } },
    { text: " ".repeat(3), tone: "tool-calls", meta: { id: "tool-calls", hint: "tool calls (arguments) 3" } },
  ])
})

test("detail table packs several categories per line at wide widths", () => {
  const report = buildContextReport({ entries: normalizeEntries(wirePayload()) })
  const mk = (id, label, tokens, count) => ({ id, label, tokens, pct: 1, windowPct: 1, count })
  report.rows = [
    mk("thoughts", "thoughts", 12345, 7),
    mk("tool-calls", "tool calls (arguments)", 4321, 2),
    mk("compaction", "compaction summary", 999, 3),
    mk("input", "input (your prompts)", 88, 1),
    mk("output", "assistant output", 77, 1),
    mk("framing", "message framing (serialization)", 590, 2),
  ]
  const chips = (row) => row.parts.filter((p) => p.text.startsWith("█ ")).length
  const wide = renderDetailRows(report, 160)
  const wideTable = wide.filter((row) => chips(row) > 0)
  assert.ok(wideTable.length >= 2 && wideTable.length < 6, `packed (got ${wideTable.length} lines for 6 categories)`)
  assert.ok(wideTable.some((row) => chips(row) >= 2), "at least two categories share a line")
  const all = wideTable.map((row) => row.parts.map((p) => p.text).join("")).join("\n")
  // Labels cap at the table's 24-char field (unchanged from the old table):
  // "message framing (serialization)" shows as its first 24 characters.
  for (const want of ["thoughts", "tool calls (arguments)", "message framing", "12,345", "7 parts"]) {
    assert.ok(all.includes(want), `packed table keeps ${want}`)
  }
  for (const row of wideTable) assert.ok(row.parts.map((p) => p.text).join("").length <= 160)
  // Narrow widths fall back to one category per line (6 rows + a header).
  const narrow = renderDetailRows(report, 60).filter((row) => chips(row) > 0)
  assert.equal(narrow.length, 6)
  assert.ok(narrow.every((row) => chips(row) === 1))
})

test("full-screen bar and label runs carry the sidebar hover hints", () => {
  const report = buildContextReport({ entries: normalizeEntries(wirePayload()) })
  report.rows = [
    { id: "thoughts", label: "thoughts", tokens: 30, pct: 75, windowPct: null, count: 1 },
    { id: "input", label: "input (your prompts)", tokens: 10, pct: 25, windowPct: null, count: 1 },
  ]
  const rows = renderDetailRows(report, 60)
  const barIndex = rows.findIndex((row) => row.parts.length > 0 && row.parts.every((p) => /^█+$/.test(p.text)))
  assert.ok(barIndex > 0, "the full-width bar row exists")
  const bar = rows[barIndex]
  assert.deepEqual(bar.parts.map((p) => p.meta), [
    { id: "thoughts", hint: "thoughts 30" },
    { id: "input", hint: "input (your prompts) 10" },
  ])
  // The label row under the bar answers with the same hints, one span per
  // section — hovering the name works as well as hovering the color.
  const labels = rows[barIndex + 1]
  assert.deepEqual(labels.parts.map((p) => p.meta.hint), ["thoughts 30", "input (your prompts) 10"])
  assert.ok(labels.parts.every((p, i) => p.meta.id === bar.parts[i].tone), "label runs match the bar's colors")
})

test("histogram runs carry hover hints naming category, size and request", () => {
  const points = [
    { request: 1, messageIndex: 1, total: 200, generated: 0, compressions: 0, task: 1, taskStart: true,
      segments: [{ id: "thoughts", tokens: 120 }, { id: "input", tokens: 80 }] },
    { request: 2, messageIndex: 3, total: 400, generated: 0, compressions: 0, task: 2, taskStart: true,
      segments: [{ id: "thoughts", tokens: 300 }, { id: "input", tokens: 100 }] },
    // A taller same-task request keeps request 2's bar from topping out: the
    // boundary separator lives in the cells above the bar (a full-height bar
    // leaves it no room at all).
    { request: 3, messageIndex: 5, total: 800, generated: 0, compressions: 0, task: 2, taskStart: false,
      segments: [{ id: "thoughts", tokens: 600 }, { id: "input", tokens: 200 }] },
  ]
  const rows = renderHistoryChart({ ok: true, points }, 36, 16)
  const metas = rows.flatMap((row) => (row.parts ?? []).filter((p) => p.meta).map((p) => p.meta))
  for (const m of metas) assert.equal(typeof m.hint, "string")
  assert.ok(metas.some((m) => m.id === "thoughts" && /thoughts/.test(m.hint) && /request 2/.test(m.hint) && /300/.test(m.hint)),
    "segment hint names category, size and request")
  assert.ok(metas.some((m) => m.id === "input" && /input \(your prompts\)/.test(m.hint) && /request 1/.test(m.hint)))
  assert.ok(metas.some((m) => m.id === "task" && /task 2 starts here \(request 2\)/.test(m.hint)),
    "task boundary cells above the bar hint too")
  assert.ok(metas.some((m) => m.id === "task" && /task 1 starts here \(request 1\)/.test(m.hint)))
})

test("the history block is marked so the TUI can wheel-zoom it", () => {
  const points = [
    { request: 1, messageIndex: 1, total: 200, generated: 0, compressions: 0, task: 1, taskStart: true,
      segments: [{ id: "thoughts", tokens: 120 }, { id: "input", tokens: 80 }] },
    { request: 2, messageIndex: 3, total: 400, generated: 0, compressions: 0, task: 1, taskStart: false,
      segments: [{ id: "thoughts", tokens: 300 }, { id: "input", tokens: 100 }] },
  ]
  const chart = renderHistoryChart({ ok: true, points }, 40, 16)
  assert.ok(chart.length > 0)
  assert.ok(chart.every((row) => row.history === true), "every chart row is a zoom surface")
  // An empty history has nothing to zoom, so its lone placeholder stays out.
  assert.ok(renderHistoryChart({ ok: true, points: [] }, 40, 16)
    .every((row) => row.history !== true))

  const report = buildContextReport({ entries: normalizeEntries(wirePayload()) })
  const rows = renderDetailRows(report, 80, { history: { ok: true, points }, height: 40 })
  const marked = rows.filter((row) => row.history === true)
  assert.ok(marked.length > 0, "history rows survive detail rendering with their marker")
  assert.ok(marked.some((row) => row.parts.some((p) => /^history/.test(p.text))))
  assert.ok(rows.some((row) => row.history !== true), "the rest of the view keeps wheel scrolling")
})

test("renderCaption is compact and honest about an unknown window", () => {
  const report = buildContextReport({ entries: normalizeEntries(wirePayload()) })
  assert.equal(renderCaption(report), "160")
  const windowed = buildContextReport({ entries: normalizeEntries(wirePayload()), contextWindow: 1000 })
  assert.equal(renderCaption(windowed), "160/1,000 · 16.0%")
  assert.equal(renderCaption({ ok: false }), "")
})

test("fmtCompact rounds into k/m bands", () => {
  assert.equal(fmtCompact(943), "943")
  assert.equal(fmtCompact(57200), "57.2k")
  assert.equal(fmtCompact(1200000), "1.2m")
})

test("renderDetailRows carries the bar and the packed table", () => {
  const report = buildContextReport({
    entries: normalizeEntries(wirePayload()),
    contextWindow: 1000,
  })
  const rows = renderDetailRows(report, 80)
  const text = rows.map((row) => row.parts.map((p) => p.text).join("")).join("\n")
  assert.ok(text.includes("context composition"))
  assert.ok(text.includes("prompt (exact)"))
  assert.ok(text.includes("usable 1,000"))
  assert.ok(text.includes("input (your prompts)"))
  assert.ok(text.includes("message-level usage"))
  // The methodology notes were cut at the user's request — content rows only.
  assert.doesNotMatch(text, /bytes\/4 estimates|generation \(kept|compressed away|tool schemas & system rows|no request snapshot/)
  // Every row is spans, and the bar row is block characters only.
  for (const row of rows) assert.ok(Array.isArray(row.parts))
  const barRow = rows.find((row) => row.parts.some((p) => /^█+$/.test(p.text)))
  assert.ok(barRow)
  assert.equal(barRow.parts.map((p) => p.text).join("").length, clampWidth(80))
})

test("renderDetailRows degrades gracefully without a completed request", () => {
  const rows = renderDetailRows({ ok: false, reason: "no-completed-call" }, 80)
  assert.equal(rows.length, 1)
  assert.match(rows[0].parts[0].text, /no completed request/)
})

test("the RPC contract stays registerable (id, method and required fields)", () => {
  assert.equal(CtxBarRpc.id, "ctxbar")
  assert.ok(CtxBarRpc.methods.render.input.required.includes("sessionID"))
  assert.ok(CtxBarRpc.methods.render.output.required.includes("rows"))
  assert.equal(CtxBarRpc.methods.render.input.properties.height.type, "number")
  assert.equal(CtxBarRpc.methods.render.input.properties.zoom.type, "number")
  assert.ok(CtxBarRpc.methods.render.errors.no_session)
  assert.equal(CtxBarRpc.methods.render.output.properties.bar.items.properties.meta.type, "object")
})

// ---- harness compression (dcp `compress`): the sent view, not raw history --

const compressFixture = () => [
  {
    id: "m0", kind: "user", role: "user", error: false,
    tokens: null, model: null,
    items: [{ type: "text", text: "old question " + "x".repeat(400) }],
  },
  {
    id: "m1", kind: "assistant", role: "assistant", error: false,
    tokens: { prompt: 30, output: 5, reasoning: 0 }, model: null,
    items: [{ type: "reasoning", text: "old thinking " + "t".repeat(8000) }],
  },
  {
    id: "m2", kind: "assistant", role: "assistant", error: false,
    tokens: { prompt: 40, output: 5, reasoning: 0 }, model: null,
    items: [{
      type: "tool", tool: "compress",
      state: {
        status: "completed",
        input: { topic: "chapter", content: [{ startId: "", endId: "", summary: "chapter summary " + "s".repeat(400) }] },
      },
    }],
  },
  {
    id: "m3", kind: "assistant", role: "assistant", error: false,
    tokens: { prompt: 300, output: 60, reasoning: 20 }, model: null,
    items: [
      { type: "reasoning", text: "fresh thinking " + "f".repeat(300) },
      { type: "text", text: "fresh answer " + "a".repeat(200) },
    ],
  },
]

test("findCompressMarks finds completed compress calls and their summaries", () => {
  const entries = compressFixture()
  const errored = {
    id: "mE", kind: "assistant", role: "assistant", error: false,
    tokens: null, model: null,
    items: [{ type: "tool", tool: "compress", state: { status: "error", input: { content: "not-an-array" } } }],
  }
  const marks = findCompressMarks([entries[0], errored, entries[1], entries[2], entries[3]], 99)
  assert.equal(marks.boundary, 3) // the errored call does not count
  assert.equal(marks.summaries.length, 1)
  assert.match(marks.summaries[0], /^chapter summary/)
  // Scoped to what had run before the anchor's request was built.
  const scoped = findCompressMarks(entries, 1)
  assert.equal(scoped.boundary, -1)
  assert.deepEqual(scoped.summaries, [])
})

test("classifyItem treats compress as bookkeeping, not tool calls", () => {
  const item = compressFixture()[2].items[0]
  assert.deepEqual(classifyItem(item, "assistant"), [])
})

test("buildContextReport walks the sent view: summaries stand in for pruned history", () => {
  const report = buildContextReport({ entries: compressFixture() })
  assert.ok(report.ok)
  const thoughts = report.rows.find((row) => row.id === "thoughts")
  assert.ok(thoughts, "thoughts row exists")
  assert.ok(thoughts.tokens > 0 && thoughts.tokens < 400, `fresh thinking only, got ${thoughts.tokens}`)
  const compaction = report.rows.find((row) => row.id === "compaction")
  assert.ok(compaction && compaction.tokens > 100, "the summary stands in for the pruned range")
  assert.ok(report.pruned > 1500, `old thinking counts as pruned, got ${report.pruned}`)
  assert.equal(report.compressions, 1)
})

test("a compress after the last completed request does not touch that request's view", () => {
  const late = {
    id: "m4", kind: "assistant", role: "assistant", error: false,
    tokens: null, model: null,
    items: [{ type: "tool", tool: "compress", state: { status: "completed", input: { content: [{ summary: "late summary " + "l".repeat(400) }] } } }],
  }
  const report = buildContextReport({ entries: [...compressFixture(), late] })
  assert.ok(report.ok)
  const compaction = report.rows.find((row) => row.id === "compaction")
  assert.equal(compaction.count, 1) // only the pre-anchor summary
  assert.equal(report.compressions, 1)
})

test("renderDetailRows drops the methodology notes (user request)", () => {
  const report = buildContextReport({ entries: compressFixture() })
  assert.ok(report.pruned > 0) // the mass is still measured — just not narrated
  const rows = renderDetailRows(report, 100)
  const text = rows.map((row) => row.parts.map((p) => p.text).join("")).join("\n")
  assert.doesNotMatch(text, /compressed away|bytes\/4 estimates|generation \(kept|tool schemas & system rows|no request snapshot/)
})

// ---- per-request history (the bottom histogram) ----------------------------

test("histogram stacks the window's biggest component at the bottom", () => {
  // Eight input-heavy requests then two hidden-heavy ones.  The shared stack
  // order follows the biggest of the window shown — residual included, never
  // pinned to a capstone — so the bottom band flips when zoom zeroes in on
  // the recent requests.
  const points = []
  for (let i = 0; i < 10; i++) {
    const late = i >= 8
    points.push({
      request: i + 1,
      messageIndex: i + 1,
      total: 400,
      generated: 0,
      compressions: 0,
      task: 1,
      taskStart: i === 0,
      segments: late
        ? [{ id: "hidden", tokens: 300 }, { id: "input", tokens: 100 }]
        : [{ id: "input", tokens: 300 }, { id: "hidden", tokens: 100 }],
    })
  }
  const series = { ok: true, points }
  // rows: [header, h plot rows (top → bottom), x axis, notes]; h = 16 − 2.
  const band = (rows, index, id, other) => {
    assert.ok(rows[index].parts.some((p) => p.tone === id), `row ${index} carries ${id}`)
    assert.ok(!rows[index].parts.some((p) => p.tone === other), `row ${index} does not carry ${other}`)
  }
  const wide = renderHistoryChart(series, 36, 16)
  band(wide, 14, "input", "hidden") // biggest of the window at the base
  band(wide, 1, "hidden", "input")
  const zoomed = renderHistoryChart(series, 36, 16, { zoom: 3 }) // last 2 requests
  band(zoomed, 14, "hidden", "input") // the residual is now the biggest
  band(zoomed, 1, "input", "hidden")
})

const historyFixture = () => [
  {
    id: "h0", kind: "user", role: "user", error: false,
    tokens: null, model: null,
    items: [{ type: "text", text: "question " + "q".repeat(400) }],
  },
  {
    id: "h1", kind: "assistant", role: "assistant", error: false,
    tokens: { prompt: 200, output: 10, reasoning: 0 }, model: null,
    items: [
      { type: "reasoning", text: "thinking " + "t".repeat(8000) },
      { type: "text", text: "answer " + "a".repeat(200) },
    ],
  },
  {
    id: "h2", kind: "user", role: "user", error: false,
    tokens: null, model: null,
    items: [{ type: "text", text: "follow-up " + "f".repeat(100) }],
  },
  {
    id: "h3", kind: "assistant", role: "assistant", error: false,
    tokens: { prompt: 500, output: 20, reasoning: 5 }, model: null,
    items: [
      { type: "reasoning", text: "more thinking " + "m".repeat(400) },
      { type: "text", text: "more answer " + "n".repeat(100) },
    ],
  },
]

const segTokens = (point, id) =>
  ((point.segments || []).find((s) => s.id === id) || { tokens: 0 }).tokens

test("entryPlans is one classification pass both views can share", () => {
  const entries = compressFixture()
  const shared = buildContextReport({ entries, plans: entryPlans(entries) })
  const solo = buildContextReport({ entries })
  assert.deepEqual(
    shared.rows.map((row) => [row.id, row.tokens, row.count]),
    solo.rows.map((row) => [row.id, row.tokens, row.count]),
  )
})

test("buildHistorySeries: one exact point per request; a response lands in the next point", () => {
  const series = buildHistorySeries({ entries: historyFixture() })
  assert.equal(series.ok, true)
  assert.equal(series.points.length, 2)
  const [p1, p2] = series.points
  assert.equal(p1.request, 1)
  assert.equal(p1.messageIndex, 1)
  assert.equal(p1.total, 200) // exact prompt only — never prompt + generated
  assert.equal(p2.request, 2)
  assert.equal(p2.messageIndex, 3)
  assert.equal(p2.total, 500)
  assert.equal(p2.generated, 25)
  // Point 1 carried just the question; h1's own thinking is NOT in its view.
  assert.ok(segTokens(p1, "input") > 0, "the question is in the first view")
  assert.equal(segTokens(p1, "thoughts"), 0)
  assert.ok(p1.segments.some((s) => s.id === "framing"), "per-message framing is counted")
  assert.equal(segTokens(p1, "framing"), FRAMING_PER_MESSAGE)
  assert.ok(!p1.segments.some((s) => s.id === "hidden"), "framing fills the estimate past this tiny total")
  // Point 2 carries h1's generation and h2's follow-up, not its own.
  assert.equal(segTokens(p2, "thoughts"), estTokensOf("thinking " + "t".repeat(8000)))
  assert.ok(segTokens(p2, "input") > segTokens(p1, "input"), "the follow-up adds input")
  assert.ok(!p2.segments.some((s) => s.id === "hidden"), "overshoot leaves no residual")
})

test("buildHistorySeries follows the sent view: the compress drop lands in the next point", () => {
  const series = buildHistorySeries({ entries: compressFixture() })
  assert.equal(series.points.length, 3)
  const [p1, p2, p3] = series.points
  // m2's request predates its own compress call — old thinking still sent.
  assert.ok(segTokens(p2, "thoughts") > 1500, `got ${segTokens(p2, "thoughts")}`)
  assert.equal(p2.compressions, 0)
  // m3's request is built after the compress ran: pruned mass, summary instead.
  assert.equal(segTokens(p3, "thoughts"), 0)
  assert.ok(segTokens(p3, "compaction") > 100, "the summary stands in for the pruned range")
  assert.equal(p3.compressions, 1)
  assert.equal(p3.total, 300)
})

test("buildHistorySeries keeps an errored compress out of the boundary", () => {
  const entries = compressFixture()
  entries[2].items[0].state.status = "error"
  const series = buildHistorySeries({ entries })
  const p3 = series.points[2]
  assert.ok(segTokens(p3, "thoughts") > 1500, "old thinking is still in the view")
  assert.equal(segTokens(p3, "compaction"), 0)
  assert.equal(p3.compressions, 0)
})

test("renderHistoryChart stacks full-block columns with y labels and request numbers", () => {
  const points = Array.from({ length: 20 }, (_, i) => ({
    request: i + 1,
    messageIndex: i,
    total: (i + 1) * 100,
    generated: 0,
    compressions: 0,
    segments: [
      { id: "thoughts", tokens: (i + 1) * 60 },
      { id: "hidden", tokens: (i + 1) * 40 },
    ],
  }))
  const rows = renderHistoryChart({ ok: true, points }, 36, 8)
  assert.equal(rows.length, 8, "8 block rows: header + 6 chart rows + axis")
  const text = rows.map((row) => row.parts.map((p) => p.text).join("")).join("\n")
  const chartRows = rows.slice(1, -1).map((row) => row.parts.map((p) => p.text).join(""))
  for (const line of chartRows) assert.equal(line.length, 36, "rows never exceed the width")
  assert.match(chartRows[0], /█/, "the tallest column tops out")
  assert.match(rows[1].parts[0].text, /2,000/, "y label shows the peak")
  const axis = rows.at(-1).parts.map((p) => p.text).join("")
  assert.match(axis, /10/)
  assert.match(axis, /20/)
  assert.doesNotMatch(text, /note: each column|note: gray tops/)
  assert.match(text, /exact prompt/)
})

test("renderHistoryChart downsamples ranges to the width and reports it", () => {
  const points = Array.from({ length: 30 }, (_, i) => ({
    request: i + 1,
    messageIndex: i,
    total: i === 29 ? 5000 : 100 + i,
    generated: 0,
    compressions: 0,
    segments: [{ id: "input", tokens: 100 }],
  }))
  const rows = renderHistoryChart({ ok: true, points }, 36, 9)
  const text = rows.map((row) => row.parts.map((p) => p.text).join("")).join("\n")
  assert.match(text, /30 requests in 15 columns/)
  const chartRows = rows.slice(1, 5).map((row) => row.parts.map((p) => p.text).join(""))
  for (const line of chartRows) assert.equal(line.length, 36)
  assert.match(chartRows[0], /█/, "the peak request survives downsampling")
})

test("renderHistoryChart degrades without any completed request", () => {
  const rows = renderHistoryChart({ ok: false, points: [] }, 100)
  assert.equal(rows.length, 1)
  assert.match(rows[0].parts[0].text, /no completed requests/)
})

test("renderDetailRows appends the history block at the bottom", () => {
  const report = buildContextReport({ entries: historyFixture() })
  const series = buildHistorySeries({ entries: historyFixture() })
  const rows = renderDetailRows(report, 100, { history: series })
  const text = rows.map((row) => row.parts.map((p) => p.text).join("")).join("\n")
  assert.match(text, /context size per request/)
  assert.ok(
    text.indexOf("context size per request") > text.indexOf("category"),
    "the histogram closes the view, after the table",
  )
  const withoutHistory = renderDetailRows(report, 100)
  assert.ok(rows.length > withoutHistory.length)
})

// ---- zoom + vertical fill (the /sstats interaction contract) ----------------

test("zoomFrom slides the axis start towards the recent requests", () => {
  assert.equal(zoomFrom(30, 0), 0) // level 0 reaches back to request #1
  assert.equal(zoomFrom(30, 1), 15) // the last 15 of 30 requests
  assert.equal(zoomFrom(30, 2), 22) // ceil(30/4) = 8 kept
  assert.equal(zoomFrom(30, 99), 28) // level caps at 8, window at 2
  assert.equal(zoomFrom(30, -5), 0) // bogus levels are level 0
  assert.equal(zoomFrom(2, 3), 0) // tiny sessions never window
  assert.equal(zoomFrom(0, 3), 0)
})

test("clampHeight bounds the viewport", () => {
  assert.equal(clampHeight(50), 50)
  assert.equal(clampHeight(5), 16)
  assert.equal(clampHeight(5000), 200)
  assert.equal(clampHeight(undefined), 40)
  assert.equal(clampHeight("bogus"), 40)
})

const flatPoints = (n) => Array.from({ length: n }, (_, i) => ({
  request: i + 1,
  messageIndex: i,
  total: (i + 1) * 100,
  generated: 0,
  compressions: 0,
  segments: [{ id: "input", tokens: 40 }, { id: "hidden", tokens: 20 }],
}))

test("renderHistoryChart windows its x axis onto recent requests when zoomed", () => {
  const rowText = (rows) => rows.map((row) => row.parts.map((p) => p.text).join("")).join("\n")
  const rows = renderHistoryChart({ ok: true, points: flatPoints(20) }, 36, 8, { zoom: 1 })
  assert.match(rowText(rows), /showing 11\u201320/)
  const full = renderHistoryChart({ ok: true, points: flatPoints(20) }, 36, 8)
  assert.doesNotMatch(rowText(full), /showing/)
  const axis = rows.at(-1).parts.map((p) => p.text).join("")
  assert.match(axis, /11/, "dense mode labels the windowed columns")
  assert.match(axis, /20/, "the newest request is always labeled")
})

test("history axes hug full-width bars, with a zero baseline and unobtrusive grid", () => {
  const points = flatPoints(2)
  points[0].total = 100
  points[1].total = 2000
  const rows = renderHistoryChart({ ok: true, points }, 80, 16)
  assert.equal(rows.length, 16)
  const plot = rows.slice(1, -1)
  const texts = plot.map((row) => row.parts.map((p) => p.text).join(""))
  assert.equal(plot[0].parts[0].text, "2,000 +", "peak label immediately beside the axis")
  assert.ok(texts.some((line) => /^\s+\|/.test(line)), "continuous Y axis")
  assert.ok(texts.some((line) => /\+-+█/.test(line)), "horizontal grid visible in empty cells")
  assert.ok(texts.every((line) => line.length === 80), "plot spans the measured width")
  assert.match(texts.at(-1), /^\s+\|█+$/, "bars fill the width even with only two requests")
  const axis = rows.at(-1).parts.map((p) => p.text).join("")
  assert.match(axis, /^\s+0 \+1-+2-+$/, "connected X axis, zero baseline, request labels in the line")
  assert.equal(axis.length, 80)
  const fills = plot.flatMap((row) => row.parts).filter((p) => p.text.includes("█"))
  assert.ok(fills.every((p) => ["input", "hidden"].includes(p.tone)), "grid never overwrites colored bars")
})

test("renderDetailRows fills the view's vertical space with whole screens", () => {
  const report = buildContextReport({ entries: historyFixture() })
  const series = buildHistorySeries({ entries: historyFixture() })
  for (let vh = 16; vh <= 40; vh++) {
    const rows = renderDetailRows(report, 100, { history: series, height: vh })
    assert.equal(rows.length % vh, 0, `viewport ${vh} packs whole screens`)
    const head = rows.findIndex((row) => row.parts.map((p) => p.text).join("").startsWith("history"))
    assert.ok(head > 0, "the histogram block is present")
    assert.ok(rows.length - head >= 9, "the histogram stays at least minimally tall")
  }
})

test("renderDetailRows passes the zoom through to the histogram", () => {
  const report = buildContextReport({ entries: historyFixture() })
  const rows = renderDetailRows(report, 100, {
    history: { ok: true, points: flatPoints(20) },
    height: 30,
    zoom: 2,
  })
  const text = rows.map((row) => row.parts.map((p) => p.text).join("")).join("\n")
  assert.match(text, /showing 16\u201320/)
})

// ---- task indicators (the sess-stats busy-window contract) ----------------

const promptAt = (created) => ({
  kind: "user",
  items: [{ type: "text", text: "q" }],
  time: { created },
})
const answerAt = (created, completed) => ({
  kind: "assistant",
  items: [],
  time: { created, completed },
})

test("assignTasks tracks busy-window tasks like sess-stats", () => {
  const tasks = assignTasks([
    promptAt(1000),
    answerAt(1100, 2000),
    promptAt(3000),              // after the span ended → the next task
    answerAt(3100, 4000),
    promptAt(3500),              // before the span end → steer: same task
    answerAt(3600, 5000),
    { kind: "idle", time: {} },  // closes the turn
    promptAt(6000),
    answerAt(6100, 7000),
    { kind: "user", items: [{ type: "file" }], time: { created: 8000 } },
  ])
  assert.deepEqual(tasks, [0, 1, 0, 2, 0, 2, 0, 0, 3, 0])

  // Missing settle times read as live: the next prompt steers (same task).
  const live = assignTasks([
    promptAt(1000),
    { kind: "assistant", items: [], time: { created: 1100 } },
    promptAt(1200),
    answerAt(1300, 2000),
  ])
  assert.deepEqual(live, [0, 1, 0, 1])
})

test("buildHistorySeries attaches task and taskStart per request", () => {
  const usage = (prompt) => ({ prompt, output: 10, reasoning: 0, input: prompt, cache: { read: 0, write: 0 } })
  const entries = [
    promptAt(1000), { ...answerAt(1100, 2000), tokens: usage(200) },
    promptAt(3000), { ...answerAt(3100, 4000), tokens: usage(500) },
    promptAt(3500), { ...answerAt(3600, 5000), tokens: usage(300) },
  ]
  const series = buildHistorySeries({ entries })
  assert.equal(series.ok, true)
  assert.deepEqual(series.points.map((pt) => [pt.task, pt.taskStart]), [
    [1, true], [2, true], [2, false],
  ])
})

test("renderHistoryChart marks where each task begins, behind the bars", () => {
  const mk = (tasks, totals) => tasks.map((task, i) => ({
    request: i + 1,
    messageIndex: i,
    total: totals ? totals[i] : 2000,
    generated: 0,
    compressions: 0,
    task,
    taskStart: i === 0 ? task === 1 : task !== tasks[i - 1],
    segments: [{ id: "input", tokens: 1200 }, { id: "hidden", tokens: 800 }],
  }))
  // 4 columns in 29 cells: column 1 starts at x = 8, column 2 at x = 15.
  // Task 2 begins at column 2, whose request is small (500 of the 2,000 peak
  // = 4 of 14 plot rows): the "|" begins at the height its bar reaches to and
  // floats above it; the stacked bar keeps every cell.
  const rows = renderHistoryChart({ ok: true, points: mk([1, 1, 2, 2], [2000, 2000, 500, 2000]) }, 36, 16)
    .map((row) => row.parts.map((p) => p.text).join(""))
  assert.equal(rows.length, 16)
  const plot = rows.slice(1, -1) // top row (r = 13) down to the baseline (r = 0)
  for (const line of plot.slice(0, -4)) {
    assert.equal(line[22], "|", "the separator floats above the bar top")
    assert.equal(line[15], "█", "a same-task column boundary keeps its bar")
  }
  for (const line of plot.slice(-4)) {
    assert.equal(line[22], "█", "the separator never overwrites the stacked bar")
    assert.equal(line[15], "█", "a same-task column boundary keeps its bar")
  }
  // A full-height bar leaves the boundary no room — the bars win outright.
  const tall = renderHistoryChart({ ok: true, points: mk([1, 1, 2, 2]) }, 36, 16)
    .map((row) => row.parts.map((p) => p.text).join(""))
  for (const line of tall.slice(1, -1)) assert.equal(line[22], "█")
  // A window that opens mid-task gets no phantom mark at x = 0.
  const flat = renderHistoryChart({ ok: true, points: mk([2, 2, 2, 2]) }, 36, 16)
    .map((row) => row.parts.map((p) => p.text).join(""))
  for (const line of flat.slice(1, -1)) {
    assert.equal(line[7], "█")
  }
})

// ---- histogram pin: click a color to stack it first -------------------------

test("CtxBarRpc accepts a histogram pin bucket id", () => {
  assert.equal(CtxBarRpc.methods.render.input.properties.pin.type, "string")
})

const histPinPoints = () => [1, 2, 3].map((request) => ({
  request,
  messageIndex: request,
  total: 2000,
  generated: 0,
  compressions: 0,
  task: 1,
  taskStart: request === 1,
  segments: [
    { id: "input", tokens: 1200 },
    { id: "thoughts", tokens: 500 },
    { id: "tool-results", tokens: 300 },
  ],
}))

const histRowText = (row) => (row.parts ?? []).map((p) => p.text).join("")

// The bottom plot row's leading block run is the first band to stack.
const histBottomBand = (rows, h) => (rows[h].parts ?? []).find((p) => /^█+$/.test(p.text))

test("histogram pin moves a category to the bottom band of every stack", () => {
  const series = { ok: true, points: histPinPoints() }
  // renderHistoryChart(series, 40, 12): header + 10 plot rows + the axis.
  const rows = renderHistoryChart(series, 40, 12)
  assert.equal(rows.length, 12)
  assert.equal(histBottomBand(rows, 10).tone, "input") // biggest first, no pin
  const pinned = renderHistoryChart(series, 40, 12, { pin: "tool-results" })
  assert.equal(histBottomBand(pinned, 10).tone, "tool-results") // smallest, clicked
  assert.match(histRowText(pinned[0]), /tool results pinned to the bottom/)
  const swapped = renderHistoryChart(series, 40, 12, { pin: "thoughts" })
  assert.equal(histBottomBand(swapped, 10).tone, "thoughts")
  // An unknown id is inert; dropping the pin restores the size ranking.
  const unknown = renderHistoryChart(series, 40, 12, { pin: "nope" })
  assert.equal(histBottomBand(unknown, 10).tone, "input")
  assert.doesNotMatch(histRowText(unknown[0]), /pinned to the bottom/)
})

test("renderDetailRows hands the pin to its histogram block", () => {
  const report = buildContextReport({ entries: normalizeEntries(wirePayload()) })
  const rows = renderDetailRows(report, 80, { history: { ok: true, points: histPinPoints() }, pin: "thoughts" })
  const hi = rows.findIndex((row) => histRowText(row).includes("context size per request"))
  assert.ok(hi > 0, "the histogram closes the view")
  // The default block is 16 rows: header + 14 plot rows + the axis.
  assert.equal(histBottomBand(rows, hi + 14).tone, "thoughts")
  assert.match(histRowText(rows[hi]), /thoughts pinned to the bottom/)
})


test("splitTextSections classifies unknown wrappers as injected blocks", () => {
  const open = "<" + "zip-note>"
  const close = "</" + "zip-note>"
  const text = "before\n" + open + "\nhidden stuff\n" + close + "\nafter"
  const sections = splitTextSections(text)
  const reminder = sections.find((s) => s.kind === "reminder")
  assert.ok(reminder && reminder.text.includes("hidden stuff"))
  const plain = sections.filter((s) => s.kind === "").map((s) => s.text).join("|")
  assert.ok(plain.includes("before") && plain.includes("after"))
  assert.ok(!plain.includes("hidden stuff"))
})

test("wrappers in fenced code or on tool surfaces stay ordinary text", () => {
  const fence = String.fromCharCode(96).repeat(3)
  const open = "<" + "task_result>"
  const close = "</" + "task_result>"
  const fenced = [fence, open + "paste" + close, fence].join("\n")
  assert.deepEqual(splitTextSections(fenced).map((s) => s.kind), [""])
  assert.deepEqual(splitTextSections("x " + open + "y" + close, { wrappers: false }).map((s) => s.kind), [""])
})

test("checkpoint wrappers are never swallowed by the instructions marker", () => {
  const open = "<" + "conversation-checkpoint>"
  const close = "</" + "conversation-checkpoint>"
  const text = open + "RECORD" + close + "\nInstructions from: /repo/AGENTS.md\nbe brief"
  const sections = splitTextSections(text)
  const instructions = sections.find((s) => s.kind === "instructions")
  assert.ok(instructions && !instructions.text.includes("RECORD"))
  assert.ok(sections.some((s) => s.kind === "compaction" && s.text.includes("RECORD")))
})

test("bracket-header blocks classify as summary records on message surfaces", () => {
  const sections = splitTextSections("[Some summary record]\nthe body of it")
  assert.deepEqual(sections.map((s) => s.kind), ["compaction"])
  assert.deepEqual(splitTextSections("[Some summary record]\nbody", { wrappers: false }).map((s) => s.kind), [""])
})

test("compression bookkeeping is detected by input shape, not tool name", () => {
  const entries = [
    {
      items: [
        {
          type: "tool",
          tool: "zip_fold",
          state: { status: "completed", input: { content: [{ summary: "S1" }, { summary: "S2" }] } },
        },
      ],
    },
  ]
  const marks = findCompressMarks(entries)
  assert.equal(marks.boundary, 0)
  assert.deepEqual(marks.summaries, ["S1", "S2"])
  assert.deepEqual(compressionSummaries({ input: { content: [{ summary: "S" }] } }), ["S"])
  assert.deepEqual(compressionSummaries({ input: { content: [{ text: "no" }] } }), [])
})

// ---- wrapper pairing (the linear stand-in for the old lazy regex) ----------

// The exact regex wrapperPairs replaced — kept here as the reference oracle so
// any drift in the scanner is a test failure, not a silent accounting change.
const WRAPPER_RE = /<([a-z][\w-]*)\b[^<>]*>[\s\S]*?<\/\1\s*>/g
function regexPairs(src) {
  const out = []
  WRAPPER_RE.lastIndex = 0
  let m
  while ((m = WRAPPER_RE.exec(src))) {
    out.push({ start: m.index, end: m.index + m[0].length, name: m[1] })
  }
  return out
}

test("wrapperPairs matches the reference wrapper regex exactly", () => {
  const cases = [
    "",
    "no tags at all",
    "<system-reminder>quiet</system-reminder>",
    "<a>one</a> plain <a>two</a>",
    "<a><a>inner</a></a>",
    "<a>x<b>y</b>z</a>",
    "<a>never closed",
    "<a><b></b>", // the close belongs to b; a stays unpaired
    "<ab>deep</ab> <ab>short</a>", // name backtracking at \b cuts
    "<a-b>x</a-b>",
    "<a-b>x</a>",
    "<a->y</a>",
    "<zip-note>n</zip-note>tail",
    "<available_skills><skill id=x /></available_skills>",
    "</close-only>",
    "<1bad>x</1bad>",
    "<_x>y</_x>",
    "<a<b></b>",
    "<a >spaced</a >",
    "<a\n>multiline</a\n>",
    "before\n<checkpoint>RECORD</checkpoint>\nInstructions from: /repo/AGENTS.md",
    String.fromCharCode(96).repeat(3) + "\n<fenced>x</fenced>\n" + String.fromCharCode(96).repeat(3),
    "x < y and a > b but <tag>ok</tag>",
    "<dcp-system-reminder>quiet</dcp-system-reminder>",
    "<a><a></a>",
    "<conversation-checkpoint>c</conversation-checkpoint>",
  ]
  for (const src of cases) {
    assert.deepEqual(wrapperPairs(src), regexPairs(src), JSON.stringify(src))
  }
})

test("wrapperPairs matches the reference regex on randomized tag soup", () => {
  // Deterministic LCG — reproducible without a fixture file.
  let seed = 20261014
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
  const tags = ["a", "a-b", "ab", "zip-note", "system-reminder", "checkpoint", "1x", "_y", "env"]
  const bits = ["plain", " x ", "\n", "```", "</", "<", ">", "&&", "Instructions from: "]
  for (let i = 0; i < 3000; i++) {
    let src = ""
    const parts = 1 + Math.floor(rnd() * 8)
    for (let p = 0; p < parts; p++) {
      const r = rnd()
      const tag = tags[Math.floor(rnd() * tags.length)]
      src += r < 0.35 ? `<${tag}>` : r < 0.55 ? `</${tag}>` : r < 0.65 ? `<${tag} attr>` : bits[Math.floor(rnd() * bits.length)]
    }
    assert.deepEqual(wrapperPairs(src), regexPairs(src), JSON.stringify(src))
  }
})

test("splitTextSections stays fast on angle-bracket-heavy text (was quadratic)", () => {
  // Open tags with no matching close: the old lazy body scanned the whole
  // remainder per candidate (200KB ≈ 375ms, 400KB ≈ 1.5s).  400KB here runs
  // in single-digit ms now; the bound is ~3x the old quadratic cost so only a
  // real regression trips it.
  const code = "if (i<j && k>0) v.push_back(std::vector<int>{}); x = a<b ? c : d;\n"
  const text = code.repeat(Math.ceil(400_000 / code.length))
  const t0 = performance.now()
  const sections = splitTextSections(text)
  const ms = performance.now() - t0
  assert.equal(sections.reduce((sum, s) => sum + s.text.length, 0), text.length)
  assert.ok(ms < 1000, `splitTextSections took ${ms.toFixed(0)}ms on ${text.length} code chars`)
})

test("buildHistorySeries replays captures whose transcript records a compaction dropped", () => {
  const entries = historyFixture()
  const archivedCapture = {
    source: "request", at: 100, format: "chat", toolCount: 0, unpricedParts: 0,
    buckets: new Map([["system-prompt", { id: "system-prompt", tokens: 300, count: 1 }]]),
    prompt: 400, generated: 7,
  }
  const liveCapture = {
    source: "request", at: 101, format: "chat", toolCount: 0, unpricedParts: 0,
    buckets: new Map([["system-prompt", { id: "system-prompt", tokens: 50, count: 1 }]]),
    prompt: 200, generated: 10,
  }
  const series = buildHistorySeries({ entries, requests: new Map([["gone", archivedCapture], ["h1", liveCapture]]) })
  assert.equal(series.points.length, 3)
  const [archived, p1, p2] = series.points
  assert.equal(archived.request, 1)
  assert.equal(archived.messageIndex, -1)
  assert.equal(archived.total, 400)
  assert.equal(archived.generated, 7)
  assert.equal(archived.accounting, "request")
  assert.equal(archived.archived, true)
  assert.equal(archived.estimated, false)
  assert.equal(segTokens(archived, "system-prompt"), 300)
  assert.equal(segTokens(archived, "unaccounted"), 100)
  assert.equal(p1.request, 2)
  assert.equal(p1.messageIndex, 1)
  assert.equal(p1.total, 200)
  assert.equal(p2.request, 3)
  assert.equal(p2.total, 500)
  assert.equal(series.points.filter((p) => p.messageIndex === 1).length, 1, "a visible capture is not replayed twice")
})

test("buildHistorySeries estimates an archived height from its buckets when no prompt total was recorded", () => {
  const capture = {
    source: "request", at: 50, format: "chat", toolCount: 0, unpricedParts: 0,
    buckets: new Map([["system-prompt", { id: "system-prompt", tokens: 300, count: 1 }]]),
  }
  const series = buildHistorySeries({ entries: historyFixture(), requests: new Map([["gone", capture]]) })
  const archived = series.points[0]
  assert.equal(archived.total, 300)
  assert.equal(archived.estimated, true)
  assert.equal(segTokens(archived, "unaccounted"), 0)
  const text = renderHistoryChart(series, 60, 20)
    .map((row) => row.parts.map((part) => part.text).join("")).join("\n")
  assert.match(text, /rebuilt from stored captures/)
})

test("buildHistorySeries stays fast on long sessions (was O(requests × entries))", () => {
  const msgs = []
  let toks = 0
  for (let i = 0; i < 2500; i++) {
    msgs.push({ id: `u${i}`, type: "user", text: `prompt ${i}`, time: { created: i * 3 } })
    msgs.push({
      id: `a${i}`,
      type: "assistant",
      model: { id: "m", providerID: "p" },
      tokens: { input: (toks += 3000), output: 200, reasoning: 100, cache: { read: 0, write: 0 } },
      content: [
        { type: "text", text: `answer ${i}` },
        { type: "tool", tool: "read", state: { input: { path: "x" }, status: "completed", output: "result payload" } },
      ],
      time: { created: i * 3 + 1, completed: i * 3 + 2 },
    })
  }
  const entries = normalizeEntries({ data: msgs })
  const plans = entryPlans(entries)
  const t0 = performance.now()
  const history = buildHistorySeries({ entries, plans })
  const ms = performance.now() - t0
  assert.equal(history.points.length, 2500)
  assert.ok(ms < 1500, `buildHistorySeries took ${ms.toFixed(0)}ms over ${entries.length} entries`)
})
