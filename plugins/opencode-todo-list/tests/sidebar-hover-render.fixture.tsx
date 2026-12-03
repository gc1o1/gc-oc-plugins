/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { createSignal } from "solid-js"
import { measureEditText } from "@opentui/core"
import { TodoLine } from "../src/tui.tsx"
import { cellWidth, sidebarItemLines } from "../src/todo-data.mjs"

const colors = { base: "#d5c4a1", muted: "#928374", accent: "#83a598", red: "#fb4934", green: "#b8bb26", yellow: "#fabd2f", orange: "#fe8019", cyan: "#8ec07c", blue: "#83a598", purple: "#d3869b" }
const todo = { content: "Alpha beta gamma delta epsilon", status: "pending", priority: "high" }
let resize: (value: number) => void
let toggles = 0
function App() {
  const [collapsed, setCollapsed] = createSignal(false)
  const [width, setWidth] = createSignal(16)
  resize = setWidth
  return <TodoLine todo={todo} width={width()} colors={colors} collapsed={collapsed()} onToggle={() => { toggles++; setCollapsed(!collapsed()) }} />
}
const t = await testRender(() => <App />, { width: 20, height: 8 })
const frame = () => t.captureCharFrame().split("\n")
await t.renderOnce()
const initial = frame()
const color = () => Array.from(t.captureSpans().lines[0].spans[0].fg.buffer)
const initialColor = color()
// OpenTUI starts a selection on down, and delivers the drag and up to the text.
await t.mockMouse.pressDown(7, 0)
await t.mockMouse.emitMouseEvent("drag", 9, 1)
await t.mockMouse.release(9, 1)
await t.flush({ maxPasses: 5 })
const selected = t.renderer.getSelection()?.getSelectedText() ?? ""
const afterDrag = frame()
const dragToggles = toggles
t.renderer.clearSelection()
await t.mockMouse.pressDown(7, 0)
await t.mockMouse.emitMouseEvent("drag", 9, 0)
await t.mockMouse.emitMouseEvent("drag", 7, 0)
await t.mockMouse.release(7, 0)
await t.flush({ maxPasses: 5 })
const returnedDragToggles = toggles
t.renderer.clearSelection()
// Selection can finish outside the item without sending it a drag/up event.
await t.mockMouse.pressDown(7, 0)
await t.mockMouse.emitMouseEvent("drag", 19, 7)
await t.mockMouse.release(19, 7)
await t.mockMouse.pressDown(19, 7)
await t.mockMouse.release(7, 0)
await t.flush({ maxPasses: 5 })
const outsideDragToggles = toggles
t.renderer.clearSelection()
// A release without a preceding down on this item, and a right click, are inert.
await t.mockMouse.pressDown(19, 7)
await t.mockMouse.release(7, 0)
await t.mockMouse.click(7, 0, 2)
await t.flush({ maxPasses: 5 })
const unrelatedToggles = toggles
await t.mockMouse.moveTo(2, 1)
await t.flush({ maxPasses: 5 })
const hover = frame()
const hoverColor = color()
await t.mockMouse.click(2, 1)
await t.flush({ maxPasses: 5 })
const collapsed = frame()
await t.mockMouse.click(2, 0)
await t.flush({ maxPasses: 5 })
const expanded = frame()
resize(20)
await t.flush({ maxPasses: 5 })
const resized = frame()
t.renderer.destroy()

let emojiResize: (value: number) => void
function EmojiApp() {
  const [collapsed, setCollapsed] = createSignal(false)
  const [width, setWidth] = createSignal(10)
  emojiResize = setWidth
  return <TodoLine todo={{ content: "abcd🚀XY", status: "pending", priority: "medium" }} width={width()} colors={colors} collapsed={collapsed()} onToggle={() => setCollapsed(!collapsed())} />
}
const emoji = await testRender(() => <EmojiApp />, { width: 16, height: 5 })
const emojiFrame = () => emoji.captureCharFrame().split("\n")
await emoji.renderOnce()
const emojiInitial = emojiFrame()
await emoji.mockMouse.moveTo(1, 1)
await emoji.flush({ maxPasses: 5 })
const emojiHover = emojiFrame()
await emoji.mockMouse.click(1, 1)
await emoji.flush({ maxPasses: 5 })
const emojiCollapsed = emojiFrame()
emojiResize(12)
await emoji.flush({ maxPasses: 5 })
const emojiWiderCollapsed = emojiFrame()
await emoji.mockMouse.click(1, 0)
await emoji.flush({ maxPasses: 5 })
const emojiExpanded = emojiFrame()
emoji.renderer.destroy()

const clusters = ["👍🏽", "e\u0301", "🇺🇸", "👩‍💻", "🚀", "❤️", "1️⃣"]
const widths = clusters.map((cluster) => ({ cluster, modes: ["unicode", "wcwidth"].map((mode) => ({ mode, calculated: cellWidth(cluster, mode), native: measureEditText(cluster, { widthMethod: mode }) })) }))
const graphemeFrames = []
for (const cluster of clusters) {
  const item = { content: `abcdefghijklmnop${cluster}Z`, status: "pending", priority: "medium" }
  function GraphemeApp() {
    const [collapsed, setCollapsed] = createSignal(false)
    return <TodoLine todo={item} width={22} colors={colors} collapsed={collapsed()} onToggle={() => setCollapsed(!collapsed())} />
  }
  const g = await testRender(() => <GraphemeApp />, { width: 24, height: 4 })
  const capture = () => g.captureCharFrame().split("\n")
  await g.renderOnce()
  const before = capture()
  await g.mockMouse.moveTo(1, 1)
  await g.flush({ maxPasses: 5 })
  const hovered = capture()
  await g.mockMouse.click(1, 1)
  await g.flush({ maxPasses: 5 })
  const after = capture()
  graphemeFrames.push({ cluster, before, hovered, after, expected: sidebarItemLines(item, 22, true)[0], widthMethod: g.renderer.widthMethod })
  g.renderer.destroy()
}
console.log(JSON.stringify({ initial, hover, collapsed, expanded, resized, initialColor, hoverColor, selected, afterDrag, dragToggles, returnedDragToggles, outsideDragToggles, unrelatedToggles, emojiInitial, emojiHover, emojiCollapsed, emojiWiderCollapsed, emojiExpanded, widths, graphemeFrames }))
