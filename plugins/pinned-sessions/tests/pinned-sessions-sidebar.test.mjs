import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import { GLYPHS } from "../shared.js"

// Exercise the actual sidebar component and its storage-backed toggle with a
// small render harness; no OpenCode installation or user state is needed.
const source = readFileSync(new URL("../tui.js", import.meta.url), "utf8")
const stateSource = source.slice(source.indexOf('    const [persist, updatePersist] = context.storage.store("settings"'), source.indexOf("    let watchedDirectory"))
const viewSource = source.slice(source.indexOf("    function PinnedSidebarView()"), source.indexOf("    function HomeOverlay()"))

function panel(ids, initial = {}, options = {}) {
  const saved = { sidebarOpen: true, ...initial }
  const writes = []
  const navigations = []
  const switchers = []
  const Show = Symbol("Show")
  const For = Symbol("For")
  const signal = (value) => [() => value, (next) => { value = typeof next === "function" ? next(value) : next }]
  const context = {
    storage: { store: () => [saved, (fn) => { fn(saved); writes.push(saved.sidebarOpen); return Promise.resolve() }] },
    theme: {
      text: { base: "white", muted: "gray", feedback: { info: { base: "cyan" } } },
      hue: { accent: { 200: "blue" } },
    },
    data: { session: { status: options.status ?? (() => "idle") } },
    ui: { router: { navigate: (route) => navigations.push(route) } },
  }
  function h(type, props, ...children) {
    if (type === Show) return props.when() ? children[0]() : props.fallback ? props.fallback() : null
    if (type === For) return props.each().map(children[0])
    return { type, props: props ?? {}, children }
  }
  const sandbox = {
    context, h, Show, For, GLYPHS, createSignal: signal, createMemo: (fn) => fn,
    currentSessionID: () => "current", availablePinnedIDs: () => ids,
    pinnedIDs: () => ids, sessionInfo: () => options.info ?? new Map(ids.map((id) => [id, { title: `Title ${id}` }])),
    uiUnseen: () => false,
    openSwitcher: () => { switchers.push(1) },
  }
  const render = runInNewContext(`${stateSource}\n${viewSource}\nPinnedSidebarView`, sandbox)
  return { render, saved, writes, navigations, switchers }
}

function text(node) {
  if (typeof node === "function") return text(node())
  if (Array.isArray(node)) return node.map(text).join("")
  if (node == null) return ""
  if (typeof node !== "object") return String(node)
  return text(node.children)
}

for (const count of [1, 2, 3]) {
  test(`sidebar toggles and persists with ${count} pinned session(s)`, () => {
    const ids = Array.from({ length: count }, (_, i) => `session-${i + 1}`)
    const p = panel(ids)
    let view = p.render()
    // The title row is [left group, spacer, "show" chip]; only the left
    // group collapses, so a chip click can never fold the panel.
    const row = view.children[0]
    const titleGroup = row.children[0]
    const chip = row.children[2]
    assert.match(text(titleGroup), new RegExp(`^vPinned \\(${count}\\)$`))
    assert.equal(text(chip), "show")
    for (const id of ids) assert.match(text(view), new RegExp(`Title ${id}`))

    titleGroup.props.onMouseDown()
    view = p.render()
    assert.equal(text(view.children[0].children[0]), `>Pinned (${count})`)
    assert.equal(text(view.children[0].children[2]), "show")
    for (const id of ids) assert.doesNotMatch(text(view), new RegExp(`Title ${id}`))
    assert.equal(p.saved.sidebarOpen, false)

    view.children[0].children[0].props.onMouseDown()
    view = p.render()
    assert.match(text(view.children[0]), /^vPinned/)
    assert.match(text(view), /Title session-1/)
    assert.deepEqual(p.writes, [false, true])
    const rows = view.children[1]
    rows[0].props.onMouseDown()
    assert.equal(p.navigations[0].sessionID, ids[0])
    assert.deepEqual(p.writes, [false, true])
  })
}

test("show chip opens the switcher on a paired click only", () => {
  const p = panel(["session-1"])
  const view = p.render()
  const chip = view.children[0].children[2]
  assert.equal(text(chip), "show")

  // Unpaired release: left press, right release -> no action.
  chip.props.onMouseDown({ button: 0 })
  chip.props.onMouseUp({ button: 2 })
  assert.equal(p.switchers.length, 0)
  // A release with no press at all -> no action.
  chip.props.onMouseUp({ button: 0 })
  assert.equal(p.switchers.length, 0)

  // A completed left press+release fires exactly once and never collapses.
  chip.props.onMouseDown({ button: 0 })
  chip.props.onMouseUp({ button: 0 })
  assert.equal(p.switchers.length, 1)
  assert.equal(p.saved.sidebarOpen, true)
  assert.deepEqual(p.writes, [])
  assert.deepEqual(p.navigations, [])
  assert.match(text(p.render().children[0].children[0]), /^vPinned/)
})

test("restores collapsed state and hides the panel when empty", () => {
  const p = panel(["session-1"], { sidebarOpen: false })
  const view = p.render()
  assert.equal(text(view.children[0].children[0]), ">Pinned (1)")
  assert.equal(text(view.children[0].children[2]), "show")
  assert.equal(panel([]).render(), null)
})

test("panel never shows child rows, even with the tree on", () => {
  const children = new Map([
    [
      "session-1",
      [
        { id: "child-run", parentID: "session-1", title: "Runner", time: { updated: 2 } },
        { id: "child-done", parentID: "session-1", title: "Done child", time: { updated: 1 } },
      ],
    ],
  ])
  const p = panel(["session-1"], {}, {
    subagents: true,
    children,
    status: (id) => (id === "child-run" ? "busy" : "idle"),
  })
  const view = p.render()
  const rows = view.children[1]
  assert.equal(rows.length, 1)
  const row = rows[0]
  assert.equal(row.props.flexDirection, "row")
  assert.match(text(row), /Title session-1/)
  assert.doesNotMatch(text(row), /Runner/)
  assert.doesNotMatch(text(row), /Done child/)
})

test("child pinned id is hidden and numbering stays contiguous", () => {
  const info = new Map([
    ["session-1", { title: "Title session-1" }],
    ["child", { title: "Child title", parentID: "session-1" }],
    ["session-2", { title: "Title session-2" }],
  ])
  const p = panel(["session-1", "child", "session-2"], {}, { info })
  const view = p.render()
  assert.match(text(view), /Pinned \(2\)/)
  assert.doesNotMatch(text(view), /Child title/)
  const rows = view.children[1]
  assert.equal(rows.length, 2)
  assert.match(text(rows[0]), /^1/)
  assert.match(text(rows[1]), /^2/)
})

test("busy parent rows render no busy glyph and no title shift", () => {
  const busy = panel(["session-1"], {}, { status: () => "busy" }).render()
  const idle = panel(["session-1"], {}, { status: () => "idle" }).render()
  // Rows are view.children[1]; each has one parent row at index 0.
  const busyRow = text(busy.children[1][0])
  assert.equal(busyRow, text(idle.children[1][0]))
  assert.doesNotMatch(busyRow, /[|*]/)
})
