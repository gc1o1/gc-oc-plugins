import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { menuLaunch, miniOptions, resolveMenuOrigin } from "../shared.js"
import { createMenuState, menuPage, menuReduce } from "../settings-menu.js"

// The TUI's launch protocol, with the REAL shared helpers at its core:
//   openMiniMenu(): wantMenu = true; launch.external(); openPanel() must
//                   return true or both the flag and the latch are dropped;
//   panel mount:    resolveMenuOrigin(wantMenu, launch); wantMenu = false.
// `state` is only the setup-level want-menu flag; all origin state lives in
// the helper under test.
function miniOpen(launch, openPanel) {
  const state = { wantMenu: false }
  state.wantMenu = true
  launch.external()
  if (openPanel() !== true) {
    state.wantMenu = false
    launch.clear()
  }
  return state
}
function mount(launch, state) {
  const external = resolveMenuOrigin(state.wantMenu, launch)
  if (state.wantMenu) state.wantMenu = false
  return external
}

test("menuLaunch: the external origin is one pending boolean, taken once", () => {
  const launch = menuLaunch()
  assert.equal(launch.pending(), false)
  assert.equal(launch.take(), false)
  launch.external()
  assert.equal(launch.pending(), true)
  assert.equal(launch.take(), true)
  assert.equal(launch.pending(), false)
  assert.equal(launch.take(), false, "a second take never repeats the origin")
  launch.external()
  launch.clear()
  assert.equal(launch.pending(), false)
})

test("failed external open leaves no latch; the next plain open is internal", () => {
  // openPanel() normalizes a thrown host call to false; false and undefined
  // are both non-true results the reset must cover.
  for (const openPanel of [() => false, () => undefined]) {
    const launch = menuLaunch()
    const state = miniOpen(launch, openPanel)
    assert.equal(state.wantMenu, false)
    assert.equal(launch.pending(), false, "no external origin survives the failure")
  }

  // A later /sstats (no menu) mount reports internal, not the failed origin.
  const launch = menuLaunch()
  miniOpen(launch, () => false)
  assert.equal(mount(launch, { wantMenu: false }), false)
  assert.equal(launch.pending(), false)
})

test("successful external open is external exactly once; re-mounts stay internal", () => {
  const launch = menuLaunch()
  const state = miniOpen(launch, () => true)
  assert.equal(state.wantMenu, true)
  assert.equal(launch.pending(), true)
  assert.equal(mount(launch, state), true)
  assert.equal(state.wantMenu, false)
  assert.equal(launch.pending(), false)
  // A repeated mount/open must not inherit the origin.
  assert.equal(mount(launch, state), false)
  assert.equal(mount(launch, { wantMenu: false }), false)
  // A fresh external open still works, and a plain open stays internal.
  assert.equal(mount(launch, miniOpen(launch, () => true)), true)
  assert.equal(mount(launch, { wantMenu: false }), false)
})

test("a stale pending external origin is cleared by a plain mount", () => {
  const launch = menuLaunch()
  launch.external()
  assert.equal(launch.pending(), true)
  assert.equal(mount(launch, { wantMenu: false }), false)
  assert.equal(launch.pending(), false)
})

// The origin only decides what a root close DOES; the reducer still owns when
// a close happens (root only).  This pairing uses the real reducer.
const closeOutcome = (state, action, external) => {
  const result = menuReduce(state, action, miniOptions({}))
  if (!result.close) return "menu"
  return external ? "panel" : "charts"
}

const subpage = (options) => {
  let state = createMenuState()
  const rows = menuPage(state, options).rows
  const i = rows.findIndex((row) => row.page === "shared")
  assert.ok(i >= 0, "the root has a Shared page row")
  state = menuReduce({ ...state, cursor: i }, "enter", options).state
  assert.equal(state.page, "shared")
  return state
}

test("menu origin: only a root close acts, and it exits the panel only when external", () => {
  const options = miniOptions({})
  assert.equal(closeOutcome(createMenuState(), "back", false), "charts")
  assert.equal(closeOutcome(createMenuState(), "back", true), "panel")
  // A subpage escape returns to the parent page whichever way it was opened.
  assert.equal(closeOutcome(subpage(options), "back", false), "menu")
  assert.equal(closeOutcome(subpage(options), "back", true), "menu")
})

test("menu wiring: production close path and o-toggle are present and ordered", () => {
  const source = readFileSync(new URL("../tui.js", import.meta.url), "utf8")
  const block = (startMarker, endMarker) => {
    const start = source.indexOf(startMarker)
    assert.ok(start >= 0, `missing ${startMarker}`)
    const end = source.indexOf(endMarker, start + startMarker.length)
    assert.ok(end > start, `missing ${endMarker} after ${startMarker}`)
    return source.slice(start, end)
  }

  // menuAction must actually close the menu view when the reducer says the
  // current page's escape/back is a close (the root).  Deleting this call
  // leaves the reducer and helper tests green but breaks every exit path.
  const menuAction = block("const menuAction = (action) =>", "// The menu is sized")
  assert.match(menuAction, /if\s*\(\s*result\.close\s*\)\s*\{?\s*closeMenu\s*\(\s*\)/)

  // closeMenu has BOTH exits: external resets its latch and closes the whole
  // panel; internal just hides the menu view.
  const closeMenu = block("const closeMenu = () =>", "const menuAction =")
  assert.match(closeMenu,
    /if\s*\(\s*menuShownExternally\s*\)\s*\{[\s\S]*?menuShownExternally\s*=\s*false[\s\S]*?close\s*\(\s*\)[\s\S]*?return\b/,
    "the external branch resets the latch, closes the panel and returns")
  assert.match(closeMenu, /setMenu\s*\(\s*false\s*\)/,
    "the internal branch hides the menu view")

  // `o` closes through closeMenu whenever the menu is up, so the external
  // origin is honored for the keyboard toggle as well as escape.
  const optionsCommand = block('id: "sstats.options"', 'id: "sstats.all-sessions"')
  assert.match(optionsCommand, /if\s*\(\s*menu\s*\(\s*\)\s*\)\s*\{\s*closeMenu\s*\(\s*\)\s*;\s*return\s*\}/)

  // A non-true open (false, undefined, or the try/catch's false) clears both
  // the menu content flag and the external latch.
  const openMiniMenu = block("function openMiniMenu() {", "\n    }")
  assert.match(openMiniMenu,
    /if\s*\(\s*openPanel\s*\(\s*\)\s*!==\s*true\s*\)\s*\{[\s\S]*?wantMenu\s*=\s*false[\s\S]*?launch\.clear\s*\(\s*\)/)
})

test("menu origin source: openPanel fails false, TUI drives the real launch helpers", () => {
  const source = readFileSync(new URL("../tui.js", import.meta.url), "utf8")

  // Plain /sstats opens charts: no menu content and no external latch.
  const openPanel = source.match(/function openPanel\(\) \{[\s\S]*?\n    \}/)
  assert.ok(openPanel, "openPanel is present")
  assert.doesNotMatch(openPanel[0], /wantMenu|menuLaunch|launch\./)
  // The missing-panel-API path returns false, so the reset below always runs.
  assert.match(openPanel[0], /typeof api\?\.open !== "function"[\s\S]{0,140}return false/)
  assert.match(openPanel[0], /return ok !== false/)

  // Setup owns the launch helper; openMiniMenu latches external and clears it
  // on EVERY non-true open result (false, a throw normalized to false, or a
  // host that returns nothing).
  assert.match(source, /const launch = menuLaunch\(\)/)
  const openMiniMenu = source.match(/function openMiniMenu\(\) \{[\s\S]*?\n    \}/)
  assert.ok(openMiniMenu, "openMiniMenu is present")
  assert.match(openMiniMenu[0], /wantMenu = true/)
  assert.match(openMiniMenu[0], /launch\.external\(\)/)
  assert.match(openMiniMenu[0], /if \(openPanel\(\) !== true\) \{[\s\S]{0,120}wantMenu = false[\s\S]{0,80}launch\.clear\(\)/)
  assert.match(source, /slash: \{ name: "sstats-mini" \}[\s\S]{0,120}run: \(\) => openMiniMenu\(\)/)

  // The mount consumes the origin exactly once and retires the content flag.
  assert.match(source, /let menuShownExternally = resolveMenuOrigin\(wantMenu, launch\)/)
  assert.match(source, /if \(wantMenu\) wantMenu = false/)
  assert.doesNotMatch(source, /menuExternal/)

  // `o` opens an internal menu; `openMenu` enforces the same origin.
  const optionsCommand = source.match(/id: "sstats\.options"[\s\S]*?\n          \},/)
  assert.ok(optionsCommand, "the o command is present")
  assert.match(optionsCommand[0], /menuShownExternally = false/)
  assert.match(optionsCommand[0], /openMenu\(\)/)
  assert.match(source, /const openMenu = \(\) => \{\s*\n\s*menuShownExternally = false/)

  // Root close (escape's "back" and the o toggle) calls closeMenu, which
  // exits the panel only for an external menu.
  const closeMenu = source.match(/const closeMenu = \(\) => \{[\s\S]*?\n      \}/)
  assert.ok(closeMenu, "closeMenu is present")
  assert.match(closeMenu[0], /if \(menuShownExternally\) \{[\s\S]{0,120}close\(\)/)
  assert.match(closeMenu[0], /setMenu\(false\)/)
  assert.match(source, /bind: "escape"[\s\S]{0,320}menuAction\("back"\)/)
})
