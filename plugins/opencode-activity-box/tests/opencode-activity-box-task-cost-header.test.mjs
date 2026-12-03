import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

// OpenTUI is unavailable in unit tests (no renderer), so these source
// assertions pin the wiring: the viewer receives the per-turn summaries, the
// action header appends the owning task's recorded total after the timing,
// and request cards keep their own request-cost cell without a second total.
const source = readFileSync(new URL("../src/tui.tsx", import.meta.url), "utf8")
const viewerStart = source.indexOf("function ActivityViewer(props)")
const viewerEnd = source.indexOf("export default Plugin.define")
assert.ok(viewerStart >= 0 && viewerEnd > viewerStart, "viewer slice boundaries exist")
const viewer = source.slice(viewerStart, viewerEnd)
const setup = source.slice(viewerEnd)

test("the full-screen viewer receives the task summaries beside the items", () => {
  // Both come from the same messages page, so item.turn - 1 indexes them.
  assert.match(setup, /<ActivityViewer[\s\S]*?items=\{items\}[\s\S]*?summaries=\{summaries\}/)
  assert.match(viewer, /const amount = taskCostAmountText\(props\.summaries\?\.\(\)\?\.\[turn - 1\]\)/)
})

test("action headers append the owning task's total after the timing", () => {
  assert.match(
    viewer,
    /const timingCell = \(\) => \{\s*const parts = \[[\s\S]*?itemCostText\(item\(\)\),\s*taskCostCell\(\),/,
  )
  assert.match(viewer, /return amount \? `task cost \$\{amount\}` : ""/)
  // An unparseable or absent turn contributes no cell.
  assert.match(viewer, /const turn = Number\(item\(\)\.turn\)\s*if \(!Number\.isFinite\(turn\) \|\| turn <= 0\) return ""/)
  // The whole identity cell stays gray, and its width still bounds the
  // description truncation.
  assert.match(viewer, /<text fg=\{colors\.muted\}>\{timingCell\(\)\}<\/text>/)
  assert.match(viewer, /cellWidth\(timingCell\(\)\)/)
})

test("request cards keep their request cost and never repeat the task total", () => {
  // itemCostText already labels a request card's own charge; the task cell
  // must return early for it so a card cannot show both amounts.
  assert.match(viewer, /const taskCostCell = \(\) => \{\s*if \(item\(\)\.kind === "request"\) return ""/)
  // The timing cell still carries the request-card branch before the task one.
  const timing = viewer.slice(viewer.indexOf("const timingCell = () => {"), viewer.indexOf("const headerGlyph"))
  assert.ok(timing.indexOf("itemCostText(item()),") < timing.indexOf("taskCostCell(),"))
})

test("task/subagent actions show the recorded child session's cost", () => {
  // The child session id comes from the tool result metadata; the host
  // context looks that session up, and only an unavailable or unusable
  // child total falls back to the owning task total.
  assert.match(viewer, /const child = item\(\)\.childSessionID/)
  assert.match(viewer, /return subagentCostText\(item\(\), context\.data\.session\.get\?\.\(child\)\?\.cost\)/)
  const cell = viewer.slice(viewer.indexOf("const subagentCostCell"), viewer.indexOf("const taskCostCell"))
  assert.match(cell, /if \(!child\) return ""/)
  const task = viewer.slice(viewer.indexOf("const taskCostCell"), viewer.indexOf("const timingCell"))
  const request = task.indexOf('if (item().kind === "request") return ""')
  const sub = task.indexOf("const sub = subagentCostCell()")
  const turn = task.indexOf("const turn = Number(item().turn)")
  assert.ok(request >= 0 && request < sub && sub < turn, "request card, then subagent, then task total")
})
