import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

// The host compiles the TSX entry point, so the pure suite cannot import it.
// These assertions guard the wiring decisions that are easy to regress: the
// slash command opens a full-screen panel that renders only the digest, the
// digest stays lazy while the panel is closed, and the option gate is
// authoritative.
const source = readFileSync(new URL("../src/tui.tsx", import.meta.url), "utf8")
const viewerStart = source.indexOf("function DigestViewer")
const pluginStart = source.indexOf("export default Plugin.define")
const viewer = source.slice(viewerStart, pluginStart)
const setup = source.slice(pluginStart)

test("the /taskdigest command is a palette command with no default keybind", () => {
  assert.ok(setup.includes('slash: { name: "taskdigest" }'))
  assert.ok(setup.includes("palette: true"))
  assert.ok(setup.includes('id: "task-digest.open"'))
  assert.ok(!setup.includes("bind:"), "the command has no default keybind")
  assert.ok(setup.includes('context.ui.panel.open(VIEWER_NAME, { presentation: "fullscreen" })'))
})

test("the panel is a full-screen digest view with no todo list", () => {
  assert.ok(source.includes('const VIEWER_NAME = "task-digest.viewer"'))
  assert.ok(viewerStart >= 0 && pluginStart > viewerStart, "DigestViewer component is present")
  assert.ok(viewer.includes("buildDigestRows"))
  assert.ok(!viewer.includes("buildRows"), "there is no todo row builder")
  assert.ok(!/todo/i.test(viewer), "the viewer contains no todo UI")
  assert.ok(!viewer.includes("splitWidths"), "there is no split pane")
  assert.ok(!viewer.includes("setFocus"), "there is no pane focus")
})

test("the digest is lazy and the option gate is authoritative", () => {
  assert.ok(viewer.includes("props.digest.setVisible(props.digestEnabled === true)"))
  assert.ok(viewer.includes("onCleanup(() => props.digest.setVisible(false))"))
  assert.ok(!viewer.includes("digestHidden"), "there is no persisted hide preference")
  assert.ok(!viewer.includes("toggleDigest"), "there is no hide control")
})

test("the digest follows the session messages and the revert cutoff", () => {
  assert.ok(viewer.includes("sessionSnapshot(props.state(), props.sessionID)"))
  assert.ok(viewer.includes("props.digest.setSource({"))
  assert.ok(viewer.includes("messages: state.messages"))
  assert.ok(viewer.includes("revert: state.revert"))
  assert.ok(viewer.includes("running"))
})

test("digit keys select the visible nesting depth", () => {
  assert.ok(viewer.includes("const [depth, setDepth] = createSignal(1)"))
  assert.ok(viewer.includes("Array.from({ length: 9 }"))
  assert.ok(viewer.includes("bind: String(index + 1)"))
  assert.ok(viewer.includes("run: () => selectDepth(index + 1)"))
  assert.ok(
    viewer.includes("props.digestEnabled !== true,\n      depth(),\n      overrides(),"),
    "the row builder receives the selected depth and item overrides",
  )
  assert.ok(
    viewer.includes("digestFooter(footerWidth(), digestView().entry?.pendingEvents ?? 0, depth())"),
    "the footer shows the selected depth",
  )
})

test("left and right arrows step the visible nesting depth", () => {
  assert.ok(
    source.includes('import { digestFooter, paneWindow, scrollbarCells, shouldAutoRefresh, stepDepth } from "./viewer-layout.mjs"'),
    "stepDepth is imported from the pure layout module",
  )
  assert.ok(viewer.includes("const changeDepth = (delta: number)"))
  assert.ok(viewer.includes("const next = stepDepth(depth(), delta)"))
  assert.ok(viewer.includes("if (next !== depth()) selectDepth(next)"))
  assert.ok(
    viewer.includes('id: "task-digest.viewer.deeper", title: "Show one more nesting level", bind: "right", run: () => changeDepth(1)'),
    "right steps the level up",
  )
  assert.ok(
    viewer.includes('id: "task-digest.viewer.shallower", title: "Show one fewer nesting level", bind: "left", run: () => changeDepth(-1)'),
    "left steps the level down",
  )
  const layerBindings = viewer.slice(viewer.indexOf("bindings: ["))
  const bindings = layerBindings.slice(0, layerBindings.indexOf("]"))
  assert.ok(bindings.includes('"task-digest.viewer.deeper"'), "the deeper command is listed in bindings")
  assert.ok(bindings.includes('"task-digest.viewer.shallower"'), "the shallower command is listed in bindings")
})

test("scroll position is a scrollbar, not footer text", () => {
  assert.ok(
    viewer.includes("scrollbarCells(scrollWindow().start, page(), rows().length, colors)"),
    "the scrollbar follows the same window as the rows",
  )
  assert.ok(viewer.includes("<For each={scrollbar()}>"))
  assert.ok(viewer.includes("width={1}"))
  assert.ok(!viewer.includes("↑ "), "no textual position marker")
  assert.ok(!/\$\{[^}]*\}\/\$\{/.test(viewer), "no N/M position format")
})

test("scrolling and task navigation use the digest-only keys", () => {
  for (const bind of ["escape", "up", "down", "left", "right", "pageup", "pagedown", "home", "end", "p", "n", "l", "g", "r"]) {
    assert.ok(viewer.includes(`bind: "${bind}"`), `bind ${bind} is registered`)
  }
  assert.ok(viewer.includes('bind: "g", run: () => { setAutoPaused(false); props.digest.regenerate() }'))
  assert.ok(viewer.includes("props.digest.previousTask()"))
  assert.ok(viewer.includes("props.digest.nextTask()"))
  assert.ok(viewer.includes("props.digest.latestTask()"))
  assert.ok(viewer.includes("await props.refresh(props.sessionID)\n    props.digest.retry()"))
})

test("subtree markers and row clicks toggle one item", () => {
  assert.ok(viewer.includes("const [overrides, setOverrides] = createSignal({"))
  assert.ok(viewer.includes("const toggleNode = (row: any)"))
  assert.ok(viewer.includes("row.hasChildren ? rowClick(() => toggleNode(row)) : {}"))
  assert.ok(viewer.includes("next.collapsed.add(key)"))
  assert.ok(viewer.includes("next.expanded.add(key)"))
  assert.ok(viewer.includes("setOverrides({ expanded: new Set<string>(), collapsed: new Set<string>() })"))
})

test("an unchanged poll pauses auto-refresh", () => {
  assert.ok(viewer.includes("const [autoPaused, setAutoPaused] = createSignal(false)"))
  assert.ok(viewer.includes("const changed = await props.refresh(sessionID)"))
  assert.ok(viewer.includes("if (!changed && !entry?.pending && (entry?.pendingEvents ?? 0) === 0) setAutoPaused(true)"))
  assert.ok(viewer.includes("if (isDigestEvent(event)) setAutoPaused(false)"))
  assert.ok(viewer.includes("setAutoPaused(false)\n    await props.refresh(props.sessionID)"))
})

test("an unchanged refresh does not republish state", () => {
  assert.ok(source.includes("const next = sourceStateFor(previous, sessionID, messages, revert)"))
  assert.ok(source.includes("changed = next.changed"))
  assert.ok(source.includes("return changed"))
})

test("auto-refresh runs only while the latest task is live", () => {
  assert.ok(viewer.includes("shouldAutoRefresh(digestView())"))
  assert.ok(viewer.includes("setInterval(() => {"))
  assert.ok(viewer.includes("clearInterval(interval)"))
})

test("the viewer opens a two-step digest model and effort picker", () => {
  assert.ok(viewer.includes('id: "task-digest.viewer.model"'))
  assert.ok(viewer.includes('bind: "m"'))
  assert.ok(viewer.includes("run: () => void props.pickModel()"))
  assert.ok(viewer.includes("].map(guardViewerCommand)"), "every viewer key is guarded during the dialog")
  assert.ok(
    (source.match(/"task-digest\.viewer\.model"/g) ?? []).length >= 2,
    "the command is registered and listed in bindings",
  )
  assert.ok(source.includes("let modelPickerRunning = false"))
  assert.ok(source.includes("if (modelPickerRunning) return"))
  assert.ok(source.includes("digestModelRowFor(rows, currentRef)"))
  assert.ok(source.includes('title: "Digest model"'))
  assert.ok(source.includes("digestEffortChoices(row.model)"))
  assert.ok(source.includes("composeDigestModel(row.model.providerID"))
})

test("the viewer layer yields to host dialogs so Escape can cancel them", () => {
  assert.ok(
    source.includes('import { viewerKeysEnabled } from "./viewer-keys.mjs"'),
    "the viewer imports the host-mode gate from its own copy",
  )
  assert.ok(viewer.includes("mode: \"global\""))
  assert.ok(viewer.includes("priority: 100,"))
  assert.ok(viewer.includes("enabled: () => {"), "the keymap layer has an enabled predicate")
  assert.ok(
    viewer.includes("return viewerKeysEnabled(context.keymap?.mode?.current?.())"),
    "the predicate gates on the live host keymap mode",
  )
  assert.ok(
    viewer.indexOf("enabled: () => {") < viewer.indexOf("commands: ["),
    "the predicate is inside the keymap layer definition",
  )
  assert.ok(viewer.includes("].map(guardViewerCommand)"), "the per-command guard remains as the pre-modal belt")
})

test("the picker persists digestModel through the live options binding", () => {
  assert.ok(setup.includes("const registeredOptions = context.options ?? {}"))
  assert.ok(setup.includes("let options = resolveOptions(registeredOptions)"))
  assert.ok(setup.includes("digestModelChoices"))
  assert.ok(setup.includes("digestModelRows(pc, catalog)"))
  assert.ok(setup.includes("pickModel={() => chooseDigestModel(context"))
  assert.ok(setup.includes("rows: digestModelChoices"))
  assert.ok(setup.includes("current: () => options.digestModel"))
  assert.ok(setup.includes("save: (reference: string) => saveDigestModel(reference)"))
  assert.ok(setup.includes("applied: applyDigestModel"))
  assert.ok(setup.includes("options = resolveOptions(registeredOptions)"), "the pick applies without a reload")
  assert.ok(setup.includes("bumpDigest((value) => value + 1)"))
  assert.ok(setup.includes("digestModel={options.digestModel}"), "the header refreshes with the new pin")
})

