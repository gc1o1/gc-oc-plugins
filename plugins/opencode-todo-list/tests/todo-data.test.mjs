import test from "node:test"
import assert from "node:assert/strict"
import {
  cellWidth,
  createSidebarCollapseState,
  dayClock,
  normalizePriority,
  normalizeStatus,
  orderedTodos,
  partTime,
  progressBar,
  sidebarRowText,
  sidebarIdentities,
  sidebarItemLines,
  sidebarRows,
  todoGroups,
  todoCutoff,
  todoMarker,
  todoProgress,
  todoSnapshots,
  truncateCells,
  wrapCells,
} from "../src/todo-data.mjs"

test("sidebar item lines wrap at cell boundaries and keep a fixed hover gutter", () => {
  const todo = { content: "alpha beta supercalifragilistic 界界 done", status: "pending", priority: "high" }
  for (const width of [8, 12, 20, 60]) {
    const idle = sidebarItemLines(todo, width)
    const hover = sidebarItemLines(todo, width, false, true)
    assert.equal(idle[0].slice(1), hover[0].slice(1))
    assert.deepEqual(idle.slice(1), hover.slice(1))
    assert.ok(idle.every((line) => cellWidth(line) <= width))
    assert.equal(idle.map((line, i) => line.slice(i ? 6 : 6).trim()).join("").replace(/ /g, ""), todo.content.replace(/ /g, ""))
    if (idle.length > 1) assert.ok(idle.slice(1).every((line) => line.startsWith("      ")))
    const collapsed = sidebarItemLines(todo, width, true)
    assert.equal(collapsed.length, 1)
    assert.ok(cellWidth(collapsed[0]) <= width)
    if (width < cellWidth(` [ ] !${todo.content}`)) assert.ok(collapsed[0].endsWith("…"))
  }
  assert.deepEqual(sidebarItemLines({ content: "short", status: "pending" }, 20), [" [ ] short"])
})

test("ordinary wide emoji wrap and truncate without splitting terminal cells", () => {
  assert.equal(cellWidth("🇺🇸"), 2, "regional indicator pairs retain their existing width")
  for (const emoji of ["🚀", "🧪", "🫠", "😀"]) {
    assert.equal(cellWidth(emoji), 2)
    const todo = { content: `abcd${emoji}XY`, status: "pending", priority: "medium" }
    const idle = sidebarItemLines(todo, 10)
    const hover = sidebarItemLines(todo, 10, false, true)
    assert.deepEqual(idle, [" [ ] abcd", `     ${emoji}XY`])
    assert.equal(hover[0].slice(1), idle[0].slice(1))
    assert.deepEqual(hover.slice(1), idle.slice(1))
    assert.deepEqual(sidebarItemLines(todo, 10, true), [" [ ] abcd…"])
    assert.deepEqual(sidebarItemLines(todo, 12, true), [` [ ] abcd${emoji}…`])
    assert.equal(truncateCells(`abcd${emoji}XY`, 5), "abcd…")
  }
})

test("graphemes remain intact across wrapping and ellipsis in both width modes", () => {
  for (const [cluster, unicode, wcwidth] of [["👍🏽", 2, 4], ["e\u0301", 1, 1], ["🇺🇸", 2, 2], ["👩‍💻", 2, 4], ["🚀", 2, 2], ["❤️", 2, 1], ["1️⃣", 2, 1]]) {
    for (const [mode, width] of [["unicode", unicode], ["wcwidth", wcwidth]]) {
      assert.equal(cellWidth(cluster, mode), width, `${cluster} ${mode}`)
      const text = `abcdefghijklmnop${cluster}Z`
      const lines = wrapCells(text, 17, mode)
      assert.equal(lines.join(""), text)
      assert.ok(lines.every((line) => cellWidth(line, mode) <= 17))
      assert.ok(lines.some((line) => line.includes(cluster)))
      const cut = truncateCells(text, 18, mode)
      assert.ok(cut === `abcdefghijklmnop${cluster}Z` || cut === "abcdefghijklmnop…" || cut === `abcdefghijklmnop${cluster}…`)
      assert.ok(cellWidth(cut, mode) <= 18)
    }
  }
  const todo = { content: "abcdefghijklmnop👍🏽", status: "pending" }
  assert.deepEqual(sidebarItemLines(todo, 24), [" [ ] abcdefghijklmnop👍🏽"])
  assert.deepEqual(sidebarItemLines(todo, 22), [" [ ] abcdefghijklmnop", "     👍🏽"])
  assert.deepEqual(sidebarItemLines(todo, 22, true), [" [ ] abcdefghijklmnop…"])
})

test("sidebar collapse identities survive changes and are bounded by session and current items", () => {
  const state = createSidebarCollapseState(2)
  const list = [{ content: "a" }, { content: "b" }, { content: "a" }]
  const [a, b, duplicate] = sidebarIdentities(list)
  assert.notEqual(a, duplicate)
  state.toggle("one", a)
  state.toggle("one", duplicate)
  const [newB, newA, newDuplicate] = sidebarIdentities([{ content: "b" }, { content: "a", status: "completed" }, { content: "a" }])
  assert.deepEqual([newB, newA, newDuplicate], [b, a, duplicate])
  state.reconcile("one", [newA, newB])
  assert.ok(state.has("one", a))
  assert.ok(!state.has("one", duplicate))
  assert.ok(!state.has("two", a))
  state.toggle("two", a)
  state.toggle("three", a)
  assert.ok(!state.has("one", a))
})

function messagesWith(lists, extra = {}) {
  return lists.map((todos, index) => ({
    id: `msg_${index}`,
    parts: [{ id: `part_${index}`, type: "tool", tool: "todowrite", state: { input: { todos }, time: { end: 1000 + index } } }],
    ...(extra[index] ?? {}),
  }))
}

test("normalizes status spellings", () => {
  assert.equal(normalizeStatus("in-progress"), "in_progress")
  assert.equal(normalizeStatus("In Progress"), "in_progress")
  assert.equal(normalizeStatus("done"), "completed")
  assert.equal(normalizeStatus("canceled"), "cancelled")
  assert.equal(normalizeStatus("whatever"), "pending")
})

test("normalizes priority", () => {
  assert.equal(normalizePriority("HIGH"), "high")
  assert.equal(normalizePriority("p1"), "high")
  assert.equal(normalizePriority("low"), "low")
  assert.equal(normalizePriority(""), "medium")
})

test("takes the latest snapshot and collapses repeated item sets", () => {
  const messages = messagesWith([
    [{ content: "a", status: "pending", priority: "high" }, { content: "b", status: "pending" }],
    [{ content: "a", status: "completed", priority: "high" }, { content: "b", status: "in_progress" }],
    [{ content: "a", status: "completed", priority: "high" }, { content: "b", status: "completed" }],
  ])
  const { snapshots, current } = todoSnapshots(messages)
  assert.equal(snapshots.length, 1)
  assert.equal(current.todos[0].status, "completed")
  assert.equal(current.todos[1].status, "completed")
  assert.equal(current.messageIndex, 2)
  assert.equal(todoSnapshots(messages, "msg_2").current.messageIndex, 1)
})

test("keeps distinct item sets as separate snapshots", () => {
  const messages = messagesWith([
    [{ content: "a", status: "pending" }],
    [{ content: "b", status: "pending" }],
  ])
  const { snapshots } = todoSnapshots(messages)
  assert.equal(snapshots.length, 2)
  assert.equal(snapshots[1].todos[0].content, "b")
})

test("honours the native exclusive revert message cutoff", () => {
  const messages = messagesWith([
    [{ content: "a", status: "pending" }],
    [{ content: "b", status: "pending" }],
  ])
  // Native V2 excludes the reverted message itself and everything after it.
  assert.equal(todoSnapshots(messages, "msg_0").current, null)
  const { current } = todoSnapshots(messages, "msg_1")
  assert.equal(current.todos[0].content, "a")
  // An unknown revert id means no cutoff.
  assert.equal(todoSnapshots(messages, "missing").current.todos[0].content, "b")
  assert.equal(todoCutoff(messages, { messageId: "msg_1" }).cutoff, 0)
  assert.equal(todoCutoff(messages, { id: "msg_0" }).cutoff, -1)
  assert.equal(todoCutoff(null, "missing").cutoff, -1)
})

test("groups active work before completed and cancelled", () => {
  const groups = todoGroups([
    { content: "done", status: "completed" },
    { content: "later", status: "pending" },
    { content: "now", status: "in_progress" },
    { content: "gone", status: "cancelled" },
  ])
  assert.deepEqual(groups.map((group) => group.status), ["in_progress", "pending", "completed", "cancelled"])
  assert.equal(todoGroups([{ content: "done", status: "completed" }], true).length, 0)
})

test("computes progress without promoting a pending item", () => {
  const todos = [
    { content: "a", status: "completed" },
    { content: "b", status: "in_progress" },
    { content: "c", status: "pending" },
    { content: "d", status: "cancelled" },
  ]
  const progress = todoProgress(todos)
  assert.equal(progress.total, 4)
  assert.equal(progress.done, 1)
  assert.equal(progress.remaining, 2)
  assert.equal(progress.percent, 33)
})

test("uses the native V2 todo markers, with the native ASCII fallbacks", () => {
  assert.equal(todoMarker("pending"), "[ ]")
  assert.equal(todoMarker("in_progress"), "[\u2022]")
  assert.equal(todoMarker("completed"), "[\u2713]")
  assert.equal(todoMarker("cancelled"), "[-]")
  assert.equal(todoMarker("completed", true), "[x]")
  assert.equal(todoMarker("in_progress", true), "[>]")
  assert.equal(todoMarker("cancelled", true), "[-]")
  assert.equal(todoMarker("pending", true), "[ ]")
  // An unknown status stays pending, matching the native parser's default.
  assert.equal(todoMarker("weird"), "[ ]")

  const row = sidebarRowText({ content: "later", status: "pending", priority: "high" })
  assert.equal(row, " [ ] !later")
  assert.ok(!row.includes("\u25b6"))
  assert.equal(sidebarRowText({ content: "now", status: "in_progress" }, true), "\u25b8[\u2022] now")
  // Status truth is preserved: no pending item is promoted to in-progress.
  assert.equal(sidebarRowText({ content: "first", status: "pending" }), " [ ] first")
})

test("the one-cell hover gutter keeps markers and content in the same columns", () => {
  const cases = [
    { content: "later", status: "pending", priority: "high" },
    { content: "now", status: "in_progress", priority: "medium" },
    { content: "done", status: "completed", priority: "low" },
    { content: "gone", status: "cancelled", priority: "high" },
  ]
  for (const todo of cases) {
    const plain = truncateCells(sidebarRowText(todo), 40)
    const hover = truncateCells(sidebarRowText(todo, true), 40)
    const marker = todoMarker(todo.status)
    assert.equal(plain[0], " ", "the idle gutter is one blank cell")
    assert.equal(hover[0], "\u25b8", "the hover gutter holds the arrow")
    assert.equal(plain.slice(1), hover.slice(1), "hover changes only the gutter")
    assert.equal(plain.indexOf(marker), 1, "the marker starts in the first content cell")
    assert.equal(hover.indexOf(marker), 1, "hover does not move the marker")
    assert.equal(cellWidth(plain), cellWidth(hover), "both states occupy the same width")
  }

  // Truncation applies after the fixed gutter, so narrow rows keep the marker
  // at the same column and ellipsize the content in both states.
  const long = { content: "a long todo that needs truncating", status: "pending", priority: "high" }
  const plain = truncateCells(sidebarRowText(long), 14)
  const hover = truncateCells(sidebarRowText(long, true), 14)
  assert.equal(plain.indexOf("[ ]"), 1)
  assert.equal(hover.indexOf("[ ]"), 1)
  assert.equal(plain.slice(1), hover.slice(1))
  assert.ok(plain.endsWith("\u2026"))
})

test("sidebar rows keep ordering, priorities, the limit and overflow", () => {
  const todos = [
    { content: "done", status: "completed" },
    { content: "later", status: "pending", priority: "low" },
    { content: "now", status: "in_progress", priority: "high" },
    { content: "gone", status: "cancelled" },
  ]
  const { rows, overflow } = sidebarRows(todos, 3)
  assert.deepEqual(
    rows.map((todo) => todo.content),
    ["done", "later", "now"],
  )
  assert.equal(overflow, 1)
  assert.equal(sidebarRowText(rows[1]), " [ ] \u00b7later")
  assert.deepEqual(sidebarRows(todos, 8), { rows: [...rows, todos[3]], overflow: 0 })
})

test("sidebar and filter preserve supplied order without mutating duplicate items", () => {
  const todos = Object.freeze([
    Object.freeze({ content: "first", status: "completed", priority: "high" }),
    Object.freeze({ content: "duplicate", status: "pending", priority: "low" }),
    Object.freeze({ content: "gone", status: "cancelled" }),
    Object.freeze({ content: "duplicate", status: "pending", priority: "low" }),
    Object.freeze({ content: "active", status: "in_progress" }),
    Object.freeze({ content: "last", status: "completed" }),
  ])
  assert.deepEqual(sidebarRows(todos, 3), { rows: todos.slice(0, 3), overflow: 3 })
  assert.deepEqual(sidebarRows(todos, 0), { rows: [], overflow: 6 })
  assert.deepEqual(sidebarRows([], 3), { rows: [], overflow: 0 })
  assert.deepEqual(orderedTodos(todos, true), [todos[1], todos[2], todos[3], todos[4]])
  assert.deepEqual(orderedTodos(todos), [...todos])
  assert.notEqual(orderedTodos(todos), todos)
  assert.equal(sidebarRowText(todos[0]), " [\u2713] !first")
})

test("current snapshot order follows status updates and explicit agent reordering", () => {
  const first = [
    { content: "first", status: "completed" },
    { content: "second", status: "pending" },
    { content: "third", status: "cancelled" },
    { content: "fourth", status: "in_progress" },
  ]
  const updated = first.map((item, index) => ({ ...item, status: ["pending", "completed", "in_progress", "cancelled"][index] }))
  const reordered = [updated[2], updated[0], updated[3], updated[1]]
  const sameOrder = todoSnapshots(messagesWith([first, updated]))
  assert.equal(sameOrder.snapshots.length, 1)
  assert.deepEqual(sameOrder.current.todos.map((item) => item.content), first.map((item) => item.content))
  assert.deepEqual(sidebarRows(sameOrder.current.todos, 4).rows.map((item) => item.status), updated.map((item) => item.status))
  const changedOrder = todoSnapshots(messagesWith([first, updated, reordered]))
  assert.deepEqual(sidebarRows(changedOrder.current.todos, 4).rows.map((item) => item.content), reordered.map((item) => item.content))
})

test("reports a last-update time only when the part carries one", () => {
  assert.equal(partTime({}), null)
  assert.equal(partTime({ state: { input: {} } }), null)
  assert.equal(partTime({ state: { time: { end: 1234 } } }), 1234)
  assert.equal(partTime({ time: { start: 99 } }), 99)
  assert.equal(partTime({ state: { time: { end: "not-a-time" } } }), null)

  const { current } = todoSnapshots([
    { id: "m1", parts: [{ id: "p1", type: "tool", tool: "todowrite", state: { input: { todos: [{ content: "a" }] } } }] },
  ])
  assert.equal(current.time, null)
  assert.equal(dayClock(null), "")
  assert.match(dayClock(1700000000000), /^\d{2}-\d{2} \d{2}:\d{2}$/)
})

test("formats a width-bounded progress bar", () => {
  assert.equal(progressBar(50, 4), "\u2588\u2588\u2591\u2591")
  assert.equal(progressBar(0, 2), "\u2591\u2591")
  assert.equal(progressBar(100, 3), "\u2588\u2588\u2588")
})

test("truncates and wraps by terminal cells", () => {
  assert.equal(cellWidth("abc"), 3)
  assert.equal(truncateCells("abcdef", 4), "abc\u2026")
  assert.equal(truncateCells("abc", 10), "abc")
  assert.deepEqual(wrapCells("one two three", 7), ["one two", "three"])
})

test("wrapCells makes progress when a wide glyph exceeds a narrow pane", () => {
  // A one-cell pane cannot fit a 2-cell glyph. Emit it alone instead of
  // looping forever or dropping the character.
  assert.deepEqual(wrapCells("\u4efb\u52a1", 1), ["\u4efb", "\u52a1"])
  assert.deepEqual(wrapCells("a\u4efbb", 1), ["a", "\u4efb", "b"])
  assert.deepEqual(wrapCells("\u4efb\u52a1abc", 2), ["\u4efb", "\u52a1", "ab", "c"])
  // An oversized word after a short word must also be split, not emitted as
  // one over-wide line.
  assert.deepEqual(wrapCells("a bbbbbbbbbb", 4), ["a", "bbbb", "bbbb", "bb"])
  assert.deepEqual(wrapCells("abc defghij", 5), ["abc", "defgh", "ij"])
})

test("ignores malformed todowrite payloads", () => {
  const messages = [
    { id: "m1", parts: [{ type: "tool", tool: "todowrite", state: { input: {} } }] },
    { id: "m2", parts: [{ type: "tool", tool: "todowrite", state: { input: { todos: "not json" } } }] },
    { id: "m3", parts: [{ type: "text", text: "hello" }] },
  ]
  assert.equal(todoSnapshots(messages).current, null)
})
