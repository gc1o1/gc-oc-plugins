import test from "node:test"
import assert from "node:assert/strict"
import { buildDigestRows } from "../src/view-rows.mjs"
import { cellWidth } from "../src/text-cells.mjs"

const COLORS = {
  base: "base",
  muted: "muted",
  accent: "accent",
  red: "red",
  green: "green",
  yellow: "yellow",
  orange: "orange",
  cyan: "cyan",
  blue: "blue",
  purple: "purple",
}

function digestView(overrides = {}) {
  return {
    shownKey: "ses:u1",
    index: 0,
    total: 1,
    position: 1,
    followingLatest: true,
    hasPrevious: false,
    hasNext: false,
    running: false,
    tasks: [{ key: "ses:u1", promptID: "u1", goal: "Fix the parser", time: 1, eventCount: 2, position: 1 }],
    entry: {
      key: "ses:u1",
      text: "- Parser bug\n  - tests fail",
      promptText: "Fix the parser",
      goal: "Fix the parser",
      model: "acme/model-a",
      pending: false,
      failed: false,
      noModel: false,
      error: "",
      attempts: 0,
      calls: 1,
      updatedAt: 2,
      truncated: false,
      cancelled: false,
      limitReached: false,
      resetReason: "",
      pendingEvents: 0,
      totalEvents: 2,
    },
    visible: true,
    ...overrides,
  }
}

function texts(rows) {
  return rows.map((row) => row.text)
}

test("rebuild status is discoverable without a second footer in the body", () => {
  const view = digestView({ entry: { ...digestView().entry, rebuilding: true, pendingEvents: 2 } })
  const lines = texts(buildDigestRows(view, 120, COLORS, ""))
  assert.ok(lines.some(line => line.includes("Rebuilding from scratch · showing previous outline")))
  assert.ok(!lines.some(line => line.includes("outline current")))
  // Key hints live only in digestFooter, the view's single footer.
  assert.ok(!lines.some(line => line.includes("g generate again")))
  assert.ok(!lines.some(line => line.includes("r refresh/retry")))
  assert.ok(!lines.some(line => line.includes("esc close")))
})

test("the outline shows the requested nesting depth", () => {
  const text = "- Parser bug\n  - tests fail\n    - missing fixture\n- Second thread\n  - rerun"
  const view = digestView({ entry: { ...digestView().entry, text } })
  const level1 = texts(buildDigestRows(view, 80, COLORS, ""))
  assert.ok(level1.some((line) => line.includes("Parser bug")))
  assert.ok(level1.some((line) => line.includes("Second thread")))
  assert.ok(!level1.some((line) => line.includes("tests fail")))
  assert.ok(!level1.some((line) => line.includes("missing fixture")))

  const level2 = texts(buildDigestRows(view, 80, COLORS, "", false, 2))
  assert.ok(level2.some((line) => line.includes("tests fail")))
  assert.ok(level2.some((line) => line.includes("rerun")))
  assert.ok(!level2.some((line) => line.includes("missing fixture")))

  const level3 = texts(buildDigestRows(view, 80, COLORS, "", false, 3))
  assert.ok(level3.some((line) => line.includes("missing fixture")))
})

test("rows expose disclosure metadata for clickable parents", () => {
  const rows = buildDigestRows(digestView(), 80, COLORS, "", false, 1)
  const parent = rows.find((row) => row.text.includes("Parser bug"))
  assert.ok(parent, "the top-level item is visible")
  assert.equal(parent.hasChildren, true)
  assert.equal(parent.childrenVisible, false, "depth 1 hides the sublist")
  assert.ok(parent.nodeKey, "the row carries a disclosure key")
  assert.equal(rows.some((row) => row.text.includes("tests fail")), false)

  const expanded = buildDigestRows(digestView(), 80, COLORS, "", false, 1, {
    expanded: new Set([parent.nodeKey]),
    collapsed: new Set(),
  })
  const reopened = expanded.find((row) => row.text.includes("Parser bug"))
  const child = expanded.find((row) => row.text.includes("tests fail"))
  assert.equal(reopened.hasChildren, true)
  assert.equal(reopened.childrenVisible, true, "the clicked item is expanded")
  assert.ok(child, "its direct child is visible")
  assert.equal(child.hasChildren, false)
  assert.ok(child.nodeKey.startsWith(parent.nodeKey), "the child key is namespaced under its parent")
})

test("a current outline has no status line and one blank row before the result", () => {
  const lines = texts(buildDigestRows(digestView(), 80, COLORS, ""))
  assert.ok(!lines.some((line) => line.includes("outline current")))
  const goal = lines.findIndex((line) => line.startsWith("\u25b6"))
  assert.ok(goal >= 0, "the goal header is present")
  assert.equal(lines[goal + 1].trim(), "", "one empty row after the header block")
  assert.match(lines[goal + 2], /[\u25b8\u25be\u2022]/, "the outline starts after the gap")
  assert.notEqual(lines[goal + 3]?.trim(), "", "only one empty row")
})

test("the digest is the whole view and has no todo heading", () => {
  const lines = texts(buildDigestRows(digestView(), 80, COLORS, ""))
  assert.ok(lines[0].startsWith("Digest"))
  assert.ok(lines.includes("\u25b6 Fix the parser"))
  assert.ok(lines.some((line) => line.includes("Parser bug")))
  assert.ok(!lines.some((line) => line.includes("No todos recorded in this session.")))
  assert.ok(!lines.includes("Todo"))
})

test("a disabled digest explains the option instead of rendering a task", () => {
  const lines = texts(buildDigestRows(digestView(), 80, COLORS, "", true))
  assert.deepEqual(lines.slice(0, 2), [
    "Digest disabled",
    "digestEnabled is false in the plugin options.",
  ])
  assert.ok(!lines.includes("\u25b6 Fix the parser"))
})

test("no task yet is explained rather than shown as an empty outline", () => {
  const view = digestView({ shownKey: null, index: -1, total: 0, position: 0, tasks: [], entry: null })
  const lines = texts(buildDigestRows(view, 80, COLORS, ""))
  assert.ok(lines.some((line) => line.includes("No task yet")))
  assert.ok(lines.some((line) => line.includes("Each user prompt starts a new task")))
})

test("a prompt with no activity waits instead of calling the model", () => {
  const view = digestView({
    entry: {
      ...digestView().entry,
      text: "",
      pendingEvents: 0,
      totalEvents: 0,
    },
  })
  const lines = texts(buildDigestRows(view, 80, COLORS, ""))
  assert.ok(lines.includes("Waiting for activity in this task\u2026"))
})

test("queued events and generating state are distinguished", () => {
  const queued = digestView({ entry: { ...digestView().entry, text: "", pendingEvents: 2, totalEvents: 2 } })
  assert.ok(texts(buildDigestRows(queued, 80, COLORS, "")).includes("Outline queued\u2026"))

  const generating = digestView({
    entry: { ...digestView().entry, text: "", pending: true, pendingEvents: 2, totalEvents: 2 },
  })
  assert.ok(texts(buildDigestRows(generating, 80, COLORS, "")).some((line) => line.includes("generating outline")))
})

test("failures keep a previous outline visible and explain the next action", () => {
  const view = digestView({
    entry: { ...digestView().entry, failed: true, error: "HTTP 500", attempts: 2 },
  })
  const lines = texts(buildDigestRows(view, 80, COLORS, ""))
  assert.ok(lines.some((line) => line.includes("update unavailable \u00b7 HTTP 500")))
  assert.ok(lines.includes("Showing the previous outline \u00b7 r retries."))
  assert.ok(lines.some((line) => line.includes("Parser bug")))
})

test("truncated replies are failures that keep the previous outline and queue events", () => {
  const withText = digestView({
    entry: {
      ...digestView().entry,
      failed: true,
      truncated: true,
      error: "model reply truncated from acme/model-a",
      pendingEvents: 2,
    },
  })
  const textLines = texts(buildDigestRows(withText, 80, COLORS, ""))
  assert.ok(textLines.some((line) => line.includes("truncated batch stays queued")))
  assert.ok(textLines.some((line) => line.includes("Parser bug")))

  const withoutText = digestView({
    entry: {
      ...digestView().entry,
      text: "",
      failed: true,
      truncated: true,
      error: "model reply truncated from acme/model-a",
      pendingEvents: 2,
    },
  })
  const emptyLines = texts(buildDigestRows(withoutText, 80, COLORS, ""))
  assert.ok(emptyLines.some((line) => line.includes("The model reply was truncated")))
})

test("no model and exhausted budgets produce actionable states", () => {
  const noModel = digestView({
    entry: {
      ...digestView().entry,
      text: "",
      noModel: true,
      failed: true,
      error: "no model resolved \u00b7 set digestModel or a default model",
    },
  })
  const noModelLines = texts(buildDigestRows(noModel, 80, COLORS, ""))
  assert.ok(noModelLines.some((line) => line.includes("no model resolved")))
  assert.ok(noModelLines.includes("Set digestModel in the plugin options or a default model, then press r."))

  const limited = digestView({ entry: { ...digestView().entry, limitReached: true } })
  assert.ok(
    texts(buildDigestRows(limited, 80, COLORS, "")).includes(
      "Press r to reset this task's update budget.",
    ),
  )
})

test("a reset caused by removed events is explained", () => {
  const view = digestView({
    entry: { ...digestView().entry, text: "", resetReason: "2 event(s) removed", pendingEvents: 0, totalEvents: 0 },
  })
  const lines = texts(buildDigestRows(view, 80, COLORS, ""))
  assert.ok(lines.includes("Outline reset \u00b7 2 event(s) removed"))
})

test("task position, model and navigation state are visible", () => {
  const view = digestView({
    index: 1,
    total: 3,
    position: 2,
    followingLatest: false,
    hasPrevious: true,
    hasNext: true,
    entry: { ...digestView().entry, pendingEvents: 4, model: "" },
  })
  const lines = texts(buildDigestRows(view, 100, COLORS, "acme/model-b"))
  assert.ok(lines[0].includes("task 2/3"))
  assert.ok(lines[0].includes("acme/model-b"))
  assert.ok(lines.some((line) => line.includes("pinned older task")))
  // The pending count belongs to the single footer, not the body.
  assert.ok(!lines.some((line) => line.includes("event(s) queued")))
})

test("latest task shows session activity without labeling older tasks as working", () => {
  const latest = digestView({ total: 2, position: 2, index: 1, running: true })
  assert.match(texts(buildDigestRows(latest, 20, COLORS, ""))[0], /^Digest · working/)
  const idle = { ...latest, running: false }
  assert.match(texts(buildDigestRows(idle, 20, COLORS, ""))[0], /^Digest · idle/)
  const older = { ...latest, position: 1, index: 0, followingLatest: false }
  assert.doesNotMatch(texts(buildDigestRows(older, 80, COLORS, ""))[0], /working|idle/)
  const empty = digestView({ shownKey: null, total: 0, position: 0, running: true })
  assert.doesNotMatch(texts(buildDigestRows(empty, 80, COLORS, ""))[0], /working|idle/)
})

test("a pending update rides the header instead of shifting the outline", () => {
  // With several tasks, the note joins the navigation line.
  const two = { index: 1, total: 2, position: 2, followingLatest: true }
  const idle = digestView({ ...two, entry: { ...digestView().entry, pending: false } })
  const busy = digestView({ ...two, entry: { ...digestView().entry, pending: true } })
  const idleLines = texts(buildDigestRows(idle, 100, COLORS, ""))
  const busyLines = texts(buildDigestRows(busy, 100, COLORS, ""))
  assert.ok(busyLines.includes("following latest \u00b7 updating outline\u2026"))
  assert.ok(!busyLines.includes("updating outline\u2026"))
  assert.equal(
    busyLines.findIndex((line) => line.includes("Parser bug")),
    idleLines.findIndex((line) => line.includes("Parser bug")),
    "the outline does not move while a call is pending",
  )

  // With a single task there is no navigation line, so the header carries it.
  const single = digestView({ entry: { ...digestView().entry, pending: true } })
  const singleLines = texts(buildDigestRows(single, 100, COLORS, ""))
  assert.ok(singleLines[0].includes("updating outline\u2026"))
  assert.ok(!singleLines.includes("updating outline\u2026"))
})

test("rows respect the available width and the view has no hide control", () => {
  const longGoal = "Investigate why the parser drops empty tokens under load and rerun the suite"
  const view = digestView({
    tasks: [{ key: "ses:u1", promptID: "u1", goal: longGoal, time: 1, eventCount: 1, position: 1 }],
    entry: { ...digestView().entry, goal: longGoal },
  })
  const lines = texts(buildDigestRows(view, 36, COLORS, ""))
  for (const line of lines) assert.ok(cellWidth(line) <= 36, `row fits 36 cells: ${JSON.stringify(line)}`)
  assert.ok(lines.some((line) => line.includes("\u25b6")))
  assert.ok(!lines.some((line) => line.includes("d hide")))
  assert.ok(!lines.some((line) => line.includes("show \u00b7")))
})
