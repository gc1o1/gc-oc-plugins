// Workspaces are a separate ctrl+w submenu; the session switcher must not mix
// directory rows into its searchable list.  These slices assert the wiring
// without booting the TUI dialog host.
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const source = readFileSync(new URL("../tui.js", import.meta.url), "utf8")

function slice(startText, endText) {
  const start = source.indexOf(startText)
  const end = source.indexOf(endText, start + startText.length)
  assert.ok(start >= 0, `missing start marker: ${startText}`)
  assert.ok(end > start, `missing end marker: ${endText}`)
  return source.slice(start, end)
}

const workspaceOptions = slice("    function workspaceOptions(now, titleWidth) {", "    async function showWorkspaceSwitcher(")
const workspaceDialog = slice("    async function showWorkspaceSwitcher(workspaceRows) {", "    async function showSwitcher() {")
const switcher = slice("    async function showSwitcher() {", "    function PinnedSidebarView() {")

test("workspace rows are built only for the submenu", () => {
  assert.match(workspaceOptions, /context\.data\.project\.list\(\)/)
  assert.match(workspaceOptions, /category: "Workspaces"/)
  assert.match(workspaceOptions, /value: `prj:\$\{directory\}`/)
  assert.doesNotMatch(switcher, /for \(const p of context\.data\.project\.list\(\)\)/)
  assert.doesNotMatch(switcher, /category: "Projects"/)
})

test("the session switcher opens workspaces with ctrl+w", () => {
  assert.match(switcher, /title: "Workspaces"/)
  assert.match(switcher, /bind: "ctrl\+w"/)
  assert.match(switcher, /showWorkspaceSwitcher\(workspaceRows\)/)
  assert.match(switcher, /type: "home"/)
  assert.match(switcher, /placeholder: "Search sessions\.\.\."/)
})

test("the workspace submenu can go back or close", () => {
  assert.match(workspaceDialog, /title: "Workspaces"/)
  assert.match(workspaceDialog, /placeholder: "Search workspaces\.\.\."/)
  assert.match(workspaceDialog, /title: "Sessions"/)
  assert.match(workspaceDialog, /bind: "ctrl\+w"/)
  assert.match(workspaceDialog, /title: "Close"/)
  assert.match(workspaceDialog, /bind: "ctrl\+o"/)
  assert.match(workspaceDialog, /directory: value\.slice\(4\)/)
})
