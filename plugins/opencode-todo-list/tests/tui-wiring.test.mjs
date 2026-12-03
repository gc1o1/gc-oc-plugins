import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

// The host compiles the TSX entry point, so the pure suite cannot import it.
// These assertions guard the wiring decisions that are easy to regress:
// the sidebar hint must use the tracker snapshot (never the cached host
// status), the authoritative probe must receive the abortable options, and
// the plugin must remain a sidebar-only contribution.
const source = readFileSync(new URL("../src/tui.tsx", import.meta.url), "utf8")
const sidebarStart = source.indexOf("function TodoSidebar")
const pluginStart = source.indexOf("export default Plugin.define")
const sidebar = source.slice(sidebarStart, pluginStart)

test("the plugin is sidebar-only: no full-screen panel, command or digest", () => {
  assert.ok(sidebarStart >= 0 && pluginStart > sidebarStart, "TodoSidebar component is present")
  assert.ok(!source.includes("panel.open"), "no panel is opened")
  assert.ok(!source.includes('append: "session.panel"'), "no panel slot is claimed")
  assert.ok(!source.includes("slash:"), "no slash command is registered")
  assert.ok(!source.includes("digest"), "no digest code remains")
  assert.ok(!source.includes("keymap.layer"), "no key layer is registered")
})

test("the sidebar hint reads only the tracker snapshot, not the cached host status", () => {
  assert.ok(!/data\.session\?\.status/.test(sidebar), "the sidebar must not read the stale cached status")
  assert.ok(sidebar.includes("confirmedSessionStaleNotice"))
  assert.ok(sidebar.includes("props.statusFor("))
})

test("the sidebar uses the always-on status poller while it is mounted", () => {
  assert.ok(sidebar.includes("createSessionStatusPoller"))
  assert.ok(sidebar.includes("statusPoller.watch("))
  assert.ok(sidebar.includes("statusPoller.stop()"))
  assert.ok(sidebar.includes("statusPollingNeeded(todos())"))
})

test("the sidebar shows only the current task's list", () => {
  assert.ok(sidebar.includes("latestPromptIndex(viewState().messages, viewState().revert)"))
  assert.ok(sidebar.includes("current.todos.length > 0"))
  assert.ok(sidebar.includes('typeof current.messageIndex === "number" && current.messageIndex >= prompt'))
  assert.ok(sidebar.includes("staleNotice() === null"))
  assert.ok(sidebar.includes("<Show when={showList()}>"))
  assert.ok(!sidebar.includes("fallback="), "a hidden list renders nothing, not a fallback control")
})

test("a sidebar item is one clickable hover surface with a fixed gutter", () => {
  const start = source.indexOf("function TodoLine")
  const end = source.indexOf("function TodoSidebar")
  assert.ok(start >= 0 && end > start, "TodoLine component is present")
  const line = source.slice(start, end)
  // One text surface means the whole row is one hover region: crossing
  // between children cannot emit a spurious onMouseOut and flicker the arrow.
  assert.equal((line.match(/<text/g) ?? []).length, 1, "the row is a single text renderable")
  assert.ok(!line.includes("<box"), "the row does not split into child regions")
  assert.ok(line.includes("sidebarItemLines(props.todo, props.width, props.collapsed, hover(), props.widthMethod)"))
  for (const handler of ["onMouseOver", "onMouseOut"]) {
    assert.ok(line.includes(handler), `${handler} stays on the row text`)
  }
  assert.ok(line.includes("sidebarClick(() => props.onToggle())"))
  assert.ok(line.includes("{...click}"))
  assert.ok(!line.includes("onOpen"), "the row does not receive an open callback")
})

test("the header is one collapse target with no separate digest control", () => {
  assert.ok(sidebar.includes("const toggleCollapsed"), "the header has a named collapse toggle")
  assert.ok(sidebar.includes("sidebarClick(toggleCollapsed)"), "the title/count group toggles collapse")
  assert.ok(!sidebar.includes("digestClick"), "there is no digest click target")
  assert.ok(!sidebar.includes("openViewer"), "nothing opens a viewer")
  assert.ok(!sidebar.includes("[digest]"), "the digest label is gone")
})

test("the overflow row is informational and not clickable", () => {
  assert.ok(sidebar.includes("layout().overflow > 0"))
  const start = sidebar.indexOf("layout().overflow > 0")
  const end = sidebar.indexOf("</Show>", start)
  const overflow = sidebar.slice(start, end)
  assert.ok(overflow.includes("+${layout().overflow} more"), "the overflow count is still shown")
  assert.ok(!overflow.includes("sidebarClick"), "the overflow row has no click handler")
})

test("the authoritative probe receives the abortable request options", () => {
  assert.ok(source.includes("options?: { signal?: AbortSignal }"))
  assert.ok(source.includes("active.call(context.client.session, options)"))
  assert.ok(!source.includes("readStatus"), "the TUI must not pass a cached status to the tracker")
})
