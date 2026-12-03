/** @jsxImportSource @opentui/solid */
// Integration render of the real TodoSidebar with a stubbed host plugin
// context. It exercises the header and item controls through real OpenTUI
// mouse dispatch, so collapse targets, item toggles and the non-interactive
// overflow row are the production components. Run with:
//
//   bun --preload @opentui/solid/preload tests/sidebar-flow-render.fixture.tsx
//
// The package test runner supplies the test-only @opencode/plugin/tui stub on
// NODE_PATH and points HOME/XDG at a temporary tree.

import { testRender } from "@opentui/solid"
import { createMutable } from "solid-js/store"
import { createSignal } from "solid-js"
import { setPluginContext } from "@opencode/plugin/tui"
import { TodoSidebar } from "../src/tui.tsx"
import { cellWidth, todoMarker, todoSnapshots } from "../src/todo-data.mjs"

const colors = {
  base: "#d5c4a1",
  muted: "#928374",
  accent: "#83a598",
  red: "#fb4934",
  green: "#b8bb26",
  yellow: "#fabd2f",
  orange: "#fe8019",
  cyan: "#8ec07c",
  blue: "#83a598",
  purple: "#d3869b",
}

const defaultTodos = [
  { content: "Check hover rendering", status: "in_progress", priority: "medium" },
  { content: "Verify narrow sidebar", status: "pending", priority: "high" },
  { content: "Confirm overflow", status: "pending", priority: "medium" },
  { content: "Ship the compact header", status: "completed", priority: "low" },
  { content: "Drop row activation", status: "cancelled", priority: "medium" },
]
const twoDigitTodos = Array.from({ length: 10 }, (_, index) => ({
  content: `Completed item ${index + 1}`,
  status: "completed",
  priority: "medium",
}))
const completedTodos = (count) => Array.from({ length: count }, (_, index) => ({
  content: `Completed item ${index + 1}`,
  status: "completed",
  priority: "medium",
}))

function stateFor(todos) {
  const messages = [
    { id: "u1", type: "user", text: "Perform the task" },
    { id: "a1", type: "assistant", parts: [{ id: "t1", type: "tool", tool: "todowrite", state: { input: { todos } } }] },
  ]
  const { snapshots, current } = todoSnapshots(messages)
  return {
    sessionID: "ses_test",
    snapshots,
    current,
    messages,
    revert: null,
    loaded: true,
    error: null,
  }
}

const renderers = []
setPluginContext({ theme: colors })

async function mount(width, maxItems = 3, todos = defaultTodos) {
  const prefs = createMutable({ collapsed: false })
  const [state, setState] = createSignal(stateFor(todos))
  const [session, setSession] = createSignal("ses_test")
  const [status, setStatus] = createSignal(null)
  let prefsWrites = 0
  const app = () => (
    <TodoSidebar
      sessionID={session()}
      state={state}
      refresh={async () => {}}
      prefs={prefs}
      updatePrefs={(fn) => {
        prefsWrites += 1
        fn(prefs)
      }}
      maxItems={maxItems}
      statusVersion={() => status()}
      statusFor={() => status()}
      probeStatus={async () => null}
    />
  )
  const t = await testRender(app, { width, height: 24 })
  renderers.push(t)
  const lineAt = (y) => t.captureCharFrame().split("\n")[y] ?? ""
  await t.renderOnce()
  await t.flush({ maxPasses: 5 })
  const clickText = async (y, text) => {
    const x = lineAt(y).indexOf(text)
    if (x < 0) throw new Error(`cannot find ${JSON.stringify(text)} on row ${y}: ${JSON.stringify(lineAt(y))}`)
    await t.mockMouse.click(x, y)
    await t.flush({ maxPasses: 5 })
  }
  return {
    t,
    prefs,
    lineAt,
    clickText,
    setTodos: (items, id = session()) => setState({ ...stateFor(items), sessionID: id }),
    setState,
    setSession,
    setStatus,
    get prefsWrites() {
      return prefsWrites
    },
  }
}

try {
// The block appears only while the current task owns a non-empty list.
const visibility = await mount(24)
const captureVisibility = () => Array.from({ length: 8 }, (_, i) => visibility.lineAt(i).trimEnd())
const visibilityStates = {}
const flushVisibility = async (name) => { await visibility.t.flush({ maxPasses: 5 }); visibilityStates[name] = captureVisibility() }
visibility.setState({ ...stateFor([]), snapshots: [], current: null, messages: [] })
await flushVisibility("noSnapshot")
visibility.setTodos([])
await flushVisibility("empty")
const old = stateFor(defaultTodos)
visibility.setState({ ...old, messages: [...old.messages, { id: "u2", type: "user", text: "New task" }] })
await flushVisibility("oldTask")
visibility.setState({ ...stateFor([]), snapshots: [], current: null, messages: [{ id: "u2", type: "user", text: "New task" }] })
await flushVisibility("newPromptNoTodo")
visibility.setTodos(completedTodos(2).concat([{ content: "Cancelled item", status: "cancelled", priority: "medium" }]))
visibility.setStatus({ kind: "idle", confirmed: true })
await flushVisibility("completed")
visibility.setTodos(defaultTodos)
visibility.setStatus({ kind: "running", confirmed: true })
await flushVisibility("running")
visibility.setStatus({ kind: "idle", confirmed: true })
await flushVisibility("idle")
visibility.setStatus({ kind: "running", confirmed: true })
await flushVisibility("resumed")
const noIndex = stateFor(defaultTodos)
visibility.setState({ ...noIndex, current: { ...noIndex.current, messageIndex: undefined } })
await flushVisibility("missingIndex")
visibility.setState({ ...stateFor([]), snapshots: [], current: { ...noIndex.current, messageIndex: undefined }, messages: [] })
await flushVisibility("noPrompt")
visibility.setSession("")
await flushVisibility("noSession")

// An empty list renders nothing at any width.
const tiny = await mount(5, 3, [])
const tinyLine = tiny.lineAt(0).trimEnd()

// Releasing a selection over a different control must never activate it.
const guarded = await mount(24)
const guardInitial = Array.from({ length: 7 }, (_, i) => guarded.lineAt(i))
const dragResults = []
for (const [name, x, y] of [
  ["header", 2, 0],
  ["overflow", guarded.lineAt(6).indexOf("+2 more"), 6],
  ["other item", 8, 3],
]) {
  await guarded.t.mockMouse.pressDown(8, 1)
  await guarded.t.mockMouse.emitMouseEvent("drag", x, y)
  await guarded.t.mockMouse.release(x, y)
  await guarded.t.flush({ maxPasses: 5 })
  dragResults.push({ name, writes: guarded.prefsWrites,
    collapsed: guarded.prefs.collapsed, lines: Array.from({ length: 7 }, (_, i) => guarded.lineAt(i)),
    selected: guarded.t.renderer.getSelection()?.getSelectedText() ?? "" })
  guarded.t.renderer.clearSelection()
}
// Non-left and modified direct clicks must not activate any sidebar control.
for (const [x, y] of [[2, 0], [3, 6], [8, 3]]) {
  await guarded.t.mockMouse.click(x, y, 2)
  await guarded.t.mockMouse.click(x, y, 1)
  for (const modifiers of [{ shift: true }, { alt: true }, { ctrl: true }]) {
    await guarded.t.mockMouse.click(x, y, 0, { modifiers })
    await guarded.t.flush({ maxPasses: 5 })
    guarded.t.renderer.clearSelection()
  }
}
const guardedNonClicks = { writes: guarded.prefsWrites,
  lines: Array.from({ length: 7 }, (_, i) => guarded.lineAt(i)) }

const wide = await mount(24)
const wideInitial = {
  header: wide.lineAt(0),
  firstRow: wide.lineAt(1),
  secondRow: wide.lineAt(3),
  thirdRow: wide.lineAt(5),
  overflow: wide.lineAt(6),
}
const wideBase = wide.prefsWrites

// The title and count are one collapse target; the overflow row is inert.
await wide.clickText(0, "Todo")
const wideTitleCollapse = {
  header: wide.lineAt(0),
  prefsWrites: wide.prefsWrites,
  collapsed: wide.prefs.collapsed,
}
await wide.clickText(0, "1/5")
const wideCountExpand = {
  header: wide.lineAt(0),
  prefsWrites: wide.prefsWrites,
  collapsed: wide.prefs.collapsed,
}
await wide.clickText(5, "+2 more")
const wideOverflowClick = {
  header: wide.lineAt(0),
  prefsWrites: wide.prefsWrites,
  collapsed: wide.prefs.collapsed,
}

// Click the continuation line; only this item collapses.
await wide.clickText(2, "rendering")
const wideRowClick = {
  header: wide.lineAt(0),
  prefsWrites: wide.prefsWrites,
  collapsed: wide.prefs.collapsed,
  row: wide.lineAt(1),
}

// Item state survives reorder and status refresh, and is per session.
wide.setTodos([{ ...defaultTodos[1], status: "completed" }, { ...defaultTodos[0], status: "completed" }, ...defaultTodos.slice(2)])
await wide.t.flush({ maxPasses: 5 })
const reordered = Array.from({ length: 8 }, (_, i) => wide.lineAt(i))
await wide.clickText(3, "Check hover")
const reexpanded = Array.from({ length: 8 }, (_, i) => wide.lineAt(i))
await wide.clickText(4, "rendering")
wide.setSession("ses_other")
wide.setTodos(defaultTodos, "ses_other")
await wide.t.flush({ maxPasses: 5 })
const otherSession = Array.from({ length: 8 }, (_, i) => wide.lineAt(i))
wide.setSession("ses_test")
wide.setTodos(defaultTodos)
await wide.t.flush({ maxPasses: 5 })
const returned = Array.from({ length: 8 }, (_, i) => wide.lineAt(i))
await wide.clickText(3, "sidebar")
const bothCollapsed = Array.from({ length: 7 }, (_, i) => wide.lineAt(i))
await wide.clickText(1, "Check hover")
const firstExpanded = Array.from({ length: 7 }, (_, i) => wide.lineAt(i))

const narrow = await mount(18)
const narrowInitial = {
  header: narrow.lineAt(0),
  firstRow: narrow.lineAt(1),
  width: cellWidth(narrow.lineAt(0).trimEnd()),
}
const narrowBase = narrow.prefsWrites
await narrow.clickText(0, "Todo")
const narrowTitleCollapse = {
  header: narrow.lineAt(0),
  prefsWrites: narrow.prefsWrites,
  collapsed: narrow.prefs.collapsed,
}

// Two-digit done and total counts move the count onto its own line at 18 cells.
const narrowWideCount = await mount(18, 3, twoDigitTodos)
const narrowWideCountInitial = {
  header: narrowWideCount.lineAt(0),
  label: narrowWideCount.lineAt(1),
  width: Math.max(cellWidth(narrowWideCount.lineAt(0).trimEnd()), cellWidth(narrowWideCount.lineAt(1).trimEnd())),
}
const narrowWideCountBase = narrowWideCount.prefsWrites
await narrowWideCount.clickText(1, "10/10")
const narrowWideCountClick = {
  header: narrowWideCount.lineAt(0),
  prefsWrites: narrowWideCount.prefsWrites,
  collapsed: narrowWideCount.prefs.collapsed,
}

async function wrappedCase(width, count, countRow) {
  const sidebar = await mount(width, 3, completedTodos(count))
  const capture = () => ({
    lines: Array.from({ length: countRow + 1 }, (_, row) => sidebar.lineAt(row)),
    prefsWrites: sidebar.prefsWrites,
    collapsed: sidebar.prefs.collapsed,
  })
  const initial = capture()
  await sidebar.clickText(0, "▾")
  const arrow = capture()
  await sidebar.clickText(countRow, `${count}/${count}`)
  const countClick = capture()
  await sidebar.clickText(0, "Todo")
  const title = capture()
  return { width, count, countRow, initial, arrow, countClick, title }
}

const wrapped = [
  await wrappedCase(18, 100, 0),
  await wrappedCase(18, 1000, 0),
  await wrappedCase(12, 100, 1),
  await wrappedCase(10, 1000, 1),
]

console.log(
  JSON.stringify({
    markers: {
      inProgress: todoMarker("in_progress"),
      pending: todoMarker("pending"),
      completed: todoMarker("completed"),
      cancelled: todoMarker("cancelled"),
    },
    visibilityStates, tinyLine, tinyWidth: cellWidth(tinyLine),
    guardInitial, dragResults, guardedNonClicks,
    wideInitial, wideBase, wideTitleCollapse, wideCountExpand, wideOverflowClick, wideRowClick,
    reordered, reexpanded, otherSession, returned, bothCollapsed, firstExpanded,
    narrowInitial, narrowBase, narrowTitleCollapse,
    narrowWideCountInitial, narrowWideCountBase, narrowWideCountClick,
    wrapped,
  }),
)
} finally {
  for (const t of renderers) t.renderer.destroy()
}
