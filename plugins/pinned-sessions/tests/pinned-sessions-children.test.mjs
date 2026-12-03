// Subagent (child-session) tree helpers: indentation, active/completed
// markers, direct-child filtering, and stable ordering.  Pure helpers only;
// the live TUI rendering is covered by the sidebar harness.
import test from "node:test"
import assert from "node:assert/strict"
import {
  GLYPHS,
  buildChildSessionRows,
  childRowTitle,
  matchesQuery,
  rowTitle,
  subagentColorOf,
} from "../shared.js"

test("GLYPHS.done is the ASCII completed-subagent marker", () => {
  assert.equal(GLYPHS.done, "=")
  assert.notEqual(GLYPHS.done, GLYPHS.running)
})

test("subagentColorOf prefers the semantic info color", () => {
  assert.equal(subagentColorOf({ text: { feedback: { info: { base: "#123456" } } } }), "#123456")
})

test("subagentColorOf prefers info over the accent ramp when both are present", () => {
  // Both candidates present: the semantic info color must win, so reordering
  // the fallback chain would fail this.
  assert.equal(
    subagentColorOf({
      text: { feedback: { info: { base: "#123456" } } },
      hue: { accent: { 300: "#abcdef" } },
    }),
    "#123456",
  )
})

test("subagentColorOf falls back to the accent ramp", () => {
  assert.equal(subagentColorOf({ hue: { accent: { 300: "#300" } } }), "#300")
})

test("subagentColorOf falls back to muted text", () => {
  assert.equal(subagentColorOf({ text: { muted: "#888888" } }), "#888888")
})

test("subagentColorOf defaults to white without a theme", () => {
  assert.equal(subagentColorOf(undefined), "white")
})

test("childRowTitle keeps titles on a fixed column per depth", () => {
  assert.equal(childRowTitle(false, "=", "A"), "      = A")
  assert.equal(childRowTitle(false, ">", "A"), "      > A")
  assert.equal(childRowTitle(true, "=", "A"), `${GLYPHS.unread}     = A`)
  assert.equal(childRowTitle(false, "", "A"), "        A")
  // depth 1 puts the marker under the parent's title column (6) and the title
  // at 8; depth 2 adds two spaces, depth 0 removes two.
  assert.equal(childRowTitle(false, "=", "A").indexOf("="), 6)
  assert.equal(childRowTitle(false, "=", "A").indexOf("A"), 8)
  assert.equal(childRowTitle(false, "=", "A", 2).indexOf("A"), 10)
  assert.equal(childRowTitle(false, "=", "A", 0).indexOf("A"), 6)
})

test("rowTitle output is unchanged by the subagent helpers", () => {
  assert.equal(rowTitle(false, "", "A"), "      A")
  assert.equal(rowTitle(true, "", "A"), `${GLYPHS.unread}     A`)
  assert.equal(rowTitle(false, "!", "A"), "  !   A")
  assert.equal(rowTitle(true, ">", "A"), `${GLYPHS.unread} >   A`)
  assert.equal(rowTitle(false, "", "A", true), "    F A")
})

test("buildChildSessionRows keeps only direct children with string ids", () => {
  const parent = { id: "ses_parent", title: "Parent" }
  const children = [
    { id: "ses_one", parentID: "ses_parent", title: "One" },
    { id: "ses_two", title: "Two" }, // parentID omitted: accepted
    { id: "ses_other", parentID: "ses_elsewhere", title: "Other" },
    { id: 7, parentID: "ses_parent", title: "Bad id" },
    null,
    "nope",
  ]
  const rows = buildChildSessionRows(children, { parent })
  assert.deepEqual(rows.map((r) => r.id), ["ses_one", "ses_two"])
  for (const row of rows) {
    assert.equal(row.parentID, "ses_parent")
    assert.equal(row.depth, 1)
  }
})

test("buildChildSessionRows marks active children and completed ones", () => {
  const parent = { id: "ses_parent", title: "Parent" }
  const rows = buildChildSessionRows(
    [
      { id: "ses_active", parentID: "ses_parent", title: "Active" },
      { id: "ses_done", parentID: "ses_parent", title: "Done" },
    ],
    { parent, flags: new Map([["ses_active", { running: true }]]) },
  )
  const byID = Object.fromEntries(rows.map((r) => [r.id, r]))
  assert.equal(byID.ses_active.marker, GLYPHS.running)
  assert.equal(byID.ses_active.marked, true)
  assert.equal(byID.ses_done.marker, GLYPHS.done)
  assert.equal(byID.ses_done.marked, true)
})

test("buildChildSessionRows orders active first, then newest updated", () => {
  const parent = { id: "ses_parent", title: "Parent" }
  const children = [
    { id: "ses_old", parentID: "ses_parent", title: "Old", time: { updated: 100 } },
    { id: "ses_new", parentID: "ses_parent", title: "New", time: { updated: 300 } },
    { id: "ses_run_old", parentID: "ses_parent", title: "Run old", time: { updated: 50 } },
    { id: "ses_run_new", parentID: "ses_parent", title: "Run new", time: { updated: 200 } },
  ]
  const rows = buildChildSessionRows(children, {
    parent,
    flags: new Map([
      ["ses_run_old", { running: true }],
      ["ses_run_new", { running: true }],
    ]),
  })
  assert.deepEqual(rows.map((r) => r.id), ["ses_run_new", "ses_run_old", "ses_new", "ses_old"])
  // Input order is never mutated by the sort.
  assert.deepEqual(children.map((r) => r.id), ["ses_old", "ses_new", "ses_run_old", "ses_run_new"])
})

test("buildChildSessionRows carries unseen, title fallback, and search text", () => {
  const parent = { id: "ses_parent", title: "Fix Parser" }
  const rows = buildChildSessionRows(
    [
      { id: "ses_child_abcdef", parentID: "ses_parent", time: { idle: 10, viewed: 5 } },
      { id: "ses_child_seen", parentID: "ses_parent", title: "Seen", time: { idle: 5, viewed: 5 } },
    ],
    { parent },
  )
  const byID = Object.fromEntries(rows.map((r) => [r.id, r]))
  assert.equal(byID.ses_child_abcdef.title, "abcdef")
  assert.equal(byID.ses_child_abcdef.unseen, true, "idle newer than viewed")
  assert.equal(byID.ses_child_seen.unseen, false)
  // Search reaches the child by its own title/id, its parent's title, or the
  // word "subagent".
  assert.ok(matchesQuery(byID.ses_child_seen.searchText, "seen"))
  assert.ok(matchesQuery(byID.ses_child_seen.searchText, "ses_child_seen"))
  assert.ok(matchesQuery(byID.ses_child_seen.searchText, "fix parser"))
  assert.ok(matchesQuery(byID.ses_child_seen.searchText, "subagent"))
})

test("buildChildSessionRows honors an explicit unseen flag", () => {
  const parent = { id: "ses_parent", title: "Parent" }
  const rows = buildChildSessionRows(
    [{ id: "ses_child", parentID: "ses_parent", time: { idle: 10, viewed: 20 } }],
    { parent, flags: new Map([["ses_child", { unseen: true }]]) },
  )
  assert.equal(rows[0].unseen, true)
})

test("buildChildSessionRows tolerates missing arguments", () => {
  assert.deepEqual(buildChildSessionRows(undefined), [])
  assert.deepEqual(buildChildSessionRows([], {}), [])
})
