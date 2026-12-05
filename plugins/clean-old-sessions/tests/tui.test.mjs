import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import serverPlugin from "../index.js"

const source = readFileSync(new URL("../tui.js", import.meta.url), "utf8")
const hostImport = 'import { Plugin } from "@opencode/plugin/tui"'

test("TUI wiring uses only the host for confirmation and removal", () => {
  for (const text of [
    hostImport, 'slash: { name: "clean-old-sessions", arguments: true }',
    'title: "Clean old sessions"', 'group: "Session"', 'id: "clean-old-sessions.run"',
    'context.client.session.remove', 'context.ui.dialog.confirm', 'context.ui.dialog.set',
    'context.ui.tabs', 'readPinned(pinsFile(), { strict: true })', 'context.data.session.status',
  ]) assert.ok(source.includes(text), text)
  assert.doesNotMatch(source, /child_process|node:sqlite|sqlite3|\bexec\(|\bspawn\(/)
  assert.ok(source.indexOf('context.ui.dialog.confirm({') < source.indexOf('context.client.session.remove(args)'))
  assert.equal(serverPlugin.id, "clean-old-sessions")
  assert.equal(serverPlugin.setup(), undefined)
})

// Load the real TUI entry with the host's plugin and JSX runtime stubbed.
// No live plugin loader, client, session store or UI is involved.
const stubbed = source.replace(hostImport, 'const Plugin = { define: (def) => def }')
  .replace('await import("@opentui/solid/jsx-runtime")', '({ jsx: (type, props) => ({ type, props }) })')
  .replace('"./shared.js"', JSON.stringify(new URL("../shared.js", import.meta.url).href))
async function fakeHost(t) {
  const base = mkdtempSync(join(tmpdir(), "clean-old-sessions-tui-"))
  for (const [key, value] of Object.entries({ HOME: base, XDG_CONFIG_HOME: base, XDG_STATE_HOME: base })) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous })
  }
  t.after(() => rmSync(base, { recursive: true, force: true }))
  t.mock.method(Date, "now", () => 100 * 86400_000)
  const state = join(base, "opencode")
  const log = { toasts: [], confirms: [], removed: [], order: [], status: [],
    selects: [], prompts: [], shows: [], layers: [], disposedLayers: [],
  }
  const choices = []
  const answers = []
  let onDismiss
  log.onShow = (component) => {
    component()
    log.layers.at(-1).commands.find(({ bind }) => bind === "escape").run()
  }
  const context = {
    options: { minCandidates: 1 },
    client: { session: {
      list: async () => [{ id: "sample", title: "Old example", time: { updated: 1 } }],
      remove: async ({ sessionID }) => { log.order.push("remove"); log.removed.push(sessionID) },
    } },
    data: { session: { status: () => "idle" } },
    ui: {
      toast: { show: (toast) => log.toasts.push(toast) },
      tabs: { enabled: () => false },
      router: { current: () => ({ type: "home" }) },
      dialog: {
        select: async (dialog) => {
          log.selects.push(dialog)
          assert.deepEqual(Object.keys(dialog).sort(), ["hint", "options", "title"])
          for (const { title, value } of dialog.options) {
            assert.equal(typeof title, "string")
            assert.equal(typeof value, "string")
          }
          return choices.shift()
        },
        prompt: async (dialog) => { log.prompts.push(dialog); return answers.shift() },
        confirm: async (dialog) => { log.order.push("confirm"); log.confirms.push(dialog); return true },
        show: (...args) => {
          assert.ok(args.length === 1 || args.length === 2)
          if (args.length === 2) assert.equal(typeof args[1], "function")
          onDismiss = args[1]
          log.order.push("show")
          log.shows.push(args[0])
          queueMicrotask(() => log.onShow(args[0]))
        },
        clear: () => {
          log.order.push("clear")
          const dismissed = onDismiss
          onDismiss = undefined
          dismissed?.()
        },
        set: (options) => { log.order.push("resize"); assert.deepEqual(options, { size: "xlarge", centered: true }) },
      },
    },
    keymap: { layer: (factory) => {
      const layer = factory()
      assert.equal(layer.mode, "global")
      assert.deepEqual(layer.bindings, [])
      log.layers.push(layer)
      if (!log.run) log.run = layer.commands[0].run
      return () => { log.disposedLayers.push(layer) }
    } },
  }
  // A new TUI runtime per fixture, with shared module state across its runs.
  const { default: plugin } = await import(`data:text/javascript,${encodeURIComponent(stubbed)}#${encodeURIComponent(base)}`)
  t.after(plugin.setup(context))
  return { context, log, state, choices, answers }
}

test("disabled, dry, below minimum, missing remove/confirm and cancellation never remove", async (t) => {
  const { context, log, state } = await fakeHost(t)
  const config = join(state, "plugin-options")
  mkdirSync(config, { recursive: true })
  writeFileSync(join(config, "clean-old-sessions.json"), '{"enabled":false}')
  await log.run()
  assert.equal(log.toasts.at(-1).message, "clean-old-sessions is disabled")
  assert.deepEqual(log.selects, [])
  assert.deepEqual(log.removed, [])
  rmSync(join(config, "clean-old-sessions.json"))
  context.options.enabled = true
  await log.run("dry 45")
  assert.match(log.toasts.at(-1).message, /Dry run: 1.*45 days.*cutoff.*\nOldest activity: .*newest:/)
  context.options.minCandidates = 2
  await log.run("30")
  assert.match(log.toasts.at(-1).message, /minimum of 2 not met/)
  context.options.minCandidates = 1
  const { remove } = context.client.session
  delete context.client.session.remove
  await log.run("30")
  assert.equal(log.toasts.at(-1).variant, "error")
  context.client.session.remove = remove
  const { confirm } = context.ui.dialog
  delete context.ui.dialog.confirm
  await log.run("30")
  assert.equal(log.toasts.at(-1).variant, "error")
  assert.deepEqual(log.order, [])
  context.ui.dialog.confirm = async (dialog) => { await confirm(dialog); return false }
  await log.run("30")
  assert.deepEqual(log.order, ["confirm", "resize"])
  assert.deepEqual(log.selects, [])
  assert.deepEqual(log.removed, [])
  assert.equal(existsSync(join(state, "clean-old-sessions")), false)
})

test("live protections include busy descendants and only confirmed candidates are removed", async (t) => {
  const { context, log, state } = await fakeHost(t)
  const ids = ["a", "current", "tab", "pinned", "root", "running", "retry", "busy", "b"]
  const sessions = ids.map((id, i) => ({ id, title: "T".repeat(100), time: { updated: i + 1 } }))
  for (const id of ["running", "retry", "busy"]) sessions.find((row) => row.id === id).parentID = "root"
  context.client.session.list = async () => sessions
  context.ui.tabs = { enabled: () => true, list: () => [{ sessionID: "tab" }] }
  context.ui.router = { current: () => ({ type: "session", params: { sessionID: "current" } }) }
  context.data = { session: { status: (id) => {
    log.status.push(id)
    return { running: "running", retry: { type: "retry" }, busy: "busy" }[id] ?? "idle"
  } } }
  mkdirSync(state, { recursive: true })
  const pins = join(state, "session.json")
  writeFileSync(pins, '{"pinned":["pinned"]}')

  await log.run("30")
  assert.deepEqual(log.status, [...ids, ...ids])
  assert.deepEqual(log.order, ["confirm", "resize", "remove", "remove"])
  assert.deepEqual(log.removed, ["a", "b"])
  assert.deepEqual(log.confirms[0].label, { confirm: "Delete 2", cancel: "Cancel" })
  assert.match(log.confirms[0].message, /irreversible/)
  assert.ok(log.confirms[0].message.includes(`${"T".repeat(57)}...`))
  assert.equal(readFileSync(pins, "utf8"), '{"pinned":["pinned"]}')
  const manifests = join(state, "clean-old-sessions")
  const [file] = readdirSync(manifests)
  assert.deepEqual(JSON.parse(readFileSync(join(manifests, file), "utf8")).deleted, ["a", "b"])
})

test("a family that becomes busy during confirmation stops the run", async (t) => {
  const { context, log } = await fakeHost(t)
  let busy = false
  context.data = { session: { status: () => busy ? "busy" : "idle" } }
  context.ui.dialog.confirm = async () => { busy = true; return true }
  await log.run("30")
  assert.deepEqual(log.removed, [])
  assert.match(log.toasts.at(-1).message, /Candidates changed.*Nothing deleted/)
})

for (const [name, breakSource, message] of [
  ["malformed pin JSON", ({ state }) => {
    mkdirSync(state, { recursive: true })
    writeFileSync(join(state, "session.json"), '{"pinned":["sample"]')
  }, /pinned sessions protection/],
  ["malformed pin IDs", ({ state }) => {
    mkdirSync(state, { recursive: true })
    writeFileSync(join(state, "session.json"), '{"pinned":[42]}')
  }, /pinned sessions protection/],
  ["unreadable pin file", ({ state }) => mkdirSync(join(state, "session.json"), { recursive: true }), /pinned sessions protection/],
  ["missing tabs API", ({ context }) => { delete context.ui.tabs }, /tabs protection/],
  ["throwing tabs API", ({ context }) => { context.ui.tabs.enabled = () => { throw new Error("tabs unavailable") } }, /tabs protection/],
  ["missing router API", ({ context }) => { delete context.ui.router }, /current session protection/],
  ["throwing router API", ({ context }) => { context.ui.router.current = () => { throw new Error("route unavailable") } }, /current session protection/],
]) {
  test(`${name} aborts deletion and dry runs`, async (t) => {
    const host = await fakeHost(t)
    breakSource(host)
    for (const input of ["30", "dry"]) {
      await host.log.run(input)
      assert.equal(host.log.toasts.at(-1).variant, "error")
      assert.match(host.log.toasts.at(-1).message, message)
    }
    assert.deepEqual(host.log.confirms, [])
    assert.deepEqual(host.log.removed, [])
  })
}

test("a busy-status read that throws after confirmation aborts with no removals", async (t) => {
  const { context, log } = await fakeHost(t)
  let confirmed = false
  context.data.session.status = () => {
    if (confirmed) throw new Error("status unavailable")
    return "idle"
  }
  context.ui.dialog.confirm = async () => { confirmed = true; return true }
  await log.run("30")
  assert.equal(confirmed, true)
  assert.deepEqual(log.removed, [])
  assert.equal(log.toasts.at(-1).variant, "error")
  assert.match(log.toasts.at(-1).message, /busy sessions protection: status unavailable/)
  await log.run("dry")
  assert.equal(log.toasts.at(-1).variant, "error")
  assert.deepEqual(log.removed, [])
})

test("a missing pin file and disabled tabs do not prevent cleanup", async (t) => {
  const { context, log, state } = await fakeHost(t)
  assert.equal(existsSync(join(state, "session.json")), false)
  let enabledCalls = 0
  context.ui.tabs.enabled = () => { enabledCalls++; return false }
  await log.run("30")
  assert.equal(enabledCalls, 2)
  assert.deepEqual(log.removed, ["sample"])
})

test("a fresh candidate superset aborts with no removals", async (t) => {
  const { context, log } = await fakeHost(t)
  const initialListing = context.client.session.list
  let confirmed = false
  context.ui.dialog.confirm = async () => { confirmed = true; return true }
  context.client.session.list = async () => [
    ...await initialListing(),
    ...(confirmed ? [{ id: "additional", time: { updated: 1 } }] : []),
  ]
  await log.run("30")
  assert.equal(confirmed, true)
  assert.deepEqual(log.removed, [])
  assert.match(log.toasts.at(-1).message, /Candidates changed.*Nothing deleted/)
})

const menuRow = (dialog, value) => dialog.options.find((option) => option.value === value)

const children = (node) => [node.props.children].flat()
const childTexts = (node) => children(node).map(({ props }) => props.children)

test("Show matches is read-only, themed and wide; Escape returns to settings", async (t) => {
    const { context, log, choices } = await fakeHost(t)
    context.theme = { text: { base: "#abcdef", muted: "#999999" }, hue: { accent: { 200: "#123456" } } }
    let scans = 0
    context.client.session.list = async () => ++scans === 1 ? [
      { id: "newer", title: "X".repeat(120), time: { updated: 2 * 86400_000, viewed: 5 * 86400_000 } },
      { id: "older", title: "First\r\n\n session", directory: "/example", time: { updated: 1 } },
    ] : []
    choices.push("matches", "close")
    const shown = new Promise((resolve) => { log.onShow = resolve })
    const pending = log.run()
    const component = await shown
    const [title, cutoff, header, viewport, footer] = children(component())
    assert.equal(log.selects[0].title, "Clean old sessions")
    assert.equal(log.selects[0].hint, "enter choose - esc close")
    assert.equal(menuRow(log.selects[0], "matches").title, "Show matches (2)")
    assert.ok(log.selects[0].options.every(({ title }) => !title.includes("Dry run")))
    assert.equal(log.selects.length, 1)
    assert.deepEqual(log.order, ["show", "resize"])
    assert.equal(title.props.children, "Matching sessions (2)")
    assert.equal(cutoff.props.children, "older than 30 days - cutoff 1970-03-12 UTC")
    assert.deepEqual(childTexts(header), ["Title", "Workspace", "Visited", "Modified"])
    assert.equal(title.props.style.fg, "#123456")
    assert.equal(children(header)[0].props.style.fg, "#123456")
    assert.equal(viewport.type, "scrollbox")
    assert.equal(viewport.props.height, 6)
    assert.deepEqual(children(viewport).map(childTexts), [
      ["First session", "/example", "never", "99d ago"],
      [`${"X".repeat(57)}...`, "-", "95d ago", "98d ago"],
    ])
    assert.deepEqual(children(children(viewport)[0]).map(({ type, props }) => [type, props.style.fg]), [
      ["text", "#abcdef"], ["text", "#999999"], ["text", "#999999"], ["text", "#999999"],
    ])
    assert.equal(footer.props.children, "esc back | up/down or j/k scroll | pageup/pagedown page | home/end ends")
    const layer = log.layers.at(-1)
    assert.ok(layer.commands.every(({ bind }) => bind !== "enter" && bind !== "q"))
    const close = layer.commands.find(({ bind }) => bind === "escape").run
    close()
    close()
    await pending
    assert.deepEqual(log.order, ["show", "resize", "clear"])
    assert.deepEqual(log.disposedLayers, [layer])
    assert.equal(log.selects.length, 2)
    assert.equal(log.selects[1].title, "Clean old sessions")
    assert.equal(menuRow(log.selects[1], "matches").title, "Show matches (0)")
    assert.equal(scans, 2)
    assert.deepEqual(log.confirms, [])
    assert.deepEqual(log.removed, [])
})

test("host dismissal closes matches once and releases the running command", async (t) => {
  const { context, log, choices } = await fakeHost(t)
  choices.push("matches", "close")
  const shown = new Promise((resolve) => { log.onShow = resolve })
  const pending = log.run()
  let settled = false
  pending.then(() => { settled = true })
  const view = await shown
  view()
  const layer = log.layers.at(-1)
  context.ui.dialog.clear()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(settled, true)
  assert.deepEqual(log.disposedLayers, [layer])
  assert.deepEqual(log.order, ["show", "resize", "clear"])
  assert.equal(log.selects.length, 2)
  assert.deepEqual(log.confirms, [])
  assert.deepEqual(log.removed, [])

  choices.push("close")
  await log.run()
  assert.equal(log.selects.length, 3)
  assert.ok(!log.toasts.some(({ message }) => message.includes("already in progress")))
})

test("single-argument fallback releases the command but keeps Escape available", async (t) => {
  const { context, log, choices } = await fakeHost(t)
  const show = context.ui.dialog.show
  const arities = []
  context.ui.dialog.show = (...args) => {
    arities.push(args.length)
    if (args.length === 2) throw new Error("Unsupported dismissal callback")
    return show(...args)
  }
  const shown = new Promise((resolve) => { log.onShow = resolve })
  choices.push("matches")
  const active = log.run()
  let settled = 0
  active.then(() => { settled++ })
  const view = await shown
  view()
  const layer = log.layers.at(-1)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(settled, 1)
  assert.deepEqual(arities, [2, 1])
  assert.equal(log.selects.length, 1)
  assert.deepEqual(log.order, ["show", "resize"])
  assert.deepEqual(log.disposedLayers, [])

  choices.push("close")
  await log.run()
  assert.equal(log.selects.length, 2)
  assert.ok(!log.toasts.some(({ message }) => message.includes("already in progress")))

  const close = layer.commands.find(({ bind }) => bind === "escape").run
  close()
  close()
  await active
  assert.equal(settled, 1)
  assert.deepEqual(log.order, ["show", "resize", "clear"])
  assert.deepEqual(log.disposedLayers, [layer])
  assert.deepEqual(log.confirms, [])
  assert.deepEqual(log.removed, [])
})

test("matches scroll by rows, pages and endpoints without taking Enter", async (t) => {
  const { context, log, choices } = await fakeHost(t)
  context.renderer = { height: 20 }
  context.client.session.list = async () => Array.from({ length: 25 }, (_, i) => ({ id: `row-${i}`, time: { updated: i + 1 } }))
  choices.push("matches", "close")
  const shown = new Promise((resolve) => { log.onShow = resolve })
  const pending = log.run()
  const component = await shown
  const [title, , , viewport] = children(component())
  assert.equal(Object.hasOwn(title.props, "style"), false)
  assert.equal(viewport.props.height, 12)
  assert.equal(children(viewport).length, 25)
  const deltas = []
  const scroller = { scrollTop: 5, scrollHeight: 25, scrollBy: (delta) => deltas.push(delta) }
  viewport.props.ref(scroller)
  const keys = Object.fromEntries(log.layers.at(-1).commands.map(({ bind, run }) => [bind, run]))
  assert.equal(keys.enter, undefined)
  for (const key of ["up", "down", "k", "j", "pageup", "pagedown"]) assert.doesNotThrow(keys[key])
  assert.deepEqual(deltas, [-1, 1, -1, 1, -12, 12])
  keys.home()
  assert.equal(scroller.scrollTop, 0)
  keys.end()
  assert.equal(scroller.scrollTop, 25)
  keys.escape()
  await pending
})

test("Show matches with no candidates toasts without opening a list", async (t) => {
  const { context, log, choices } = await fakeHost(t)
  context.client.session.list = async () => []
  choices.push("matches", "close")
  await log.run()
  assert.deepEqual(log.selects.map(({ title }) => title), ["Clean old sessions", "Clean old sessions"])
  assert.equal(menuRow(log.selects[0], "matches").title, "Show matches (0)")
  assert.equal(log.toasts.at(-1).message, "No matching sessions.")
  assert.deepEqual(log.shows, [])
  assert.deepEqual(log.confirms, [])
  assert.deepEqual(log.removed, [])
})

test("row-object selections can persist a day preset and open Show matches", async (t) => {
  const { log, choices, state } = await fakeHost(t)
  choices.push({ value: "days" }, { value: "60" }, { value: "matches" }, { value: "close" })
  await log.run()
  assert.deepEqual(log.selects.map(({ title }) => title), [
    "Clean old sessions", "Days", "Clean old sessions", "Clean old sessions",
  ])
  assert.equal(menuRow(log.selects[2], "days").title, "Days: 60")
  assert.equal(log.shows.length, 1)
  const target = join(state, "plugin-options", "clean-old-sessions.json")
  assert.equal(JSON.parse(readFileSync(target, "utf8")).days, 60)
  assert.deepEqual(log.confirms, [])
  assert.deepEqual(log.removed, [])
})

test("menu protection and day preset update the next scan and Delete uses the same pipeline", async (t) => {
  const { context, log, choices, state } = await fakeHost(t)
  context.options.days = 31
  context.ui.router.current = () => ({ type: "session", sessionID: "protected" })
  const row = (id, age) => ({ id, time: { updated: Date.now() - age * 86400_000 } })
  context.client.session.list = async () => [row("protected", 50), row("middle", 20)]
  choices.push("protectCurrent", "days", "14", "delete")
  await log.run(" \t")
  assert.equal(menuRow(log.selects[0], "protectCurrent").title, "Protect current session: on")
  assert.equal(menuRow(log.selects[0], "delete").title, "Delete 0 session(s)...")
  assert.equal(menuRow(log.selects[1], "protectCurrent").title, "Protect current session: off")
  assert.equal(menuRow(log.selects[1], "delete").title, "Delete 1 session(s)...")
  assert.deepEqual(log.selects[2].options.map(({ value }) => value), ["7", "14", "30", "31", "60", "90", "180", "365", "custom"])
  assert.equal(menuRow(log.selects[3], "days").title, "Days: 14")
  assert.equal(menuRow(log.selects[3], "delete").title, "Delete 2 session(s)...")
  assert.equal(log.selects.length, 4)
  assert.match(log.confirms[0].message, /2 top-level session\(s\) older than 14 days/)
  assert.deepEqual(log.order, ["confirm", "resize", "remove", "remove"])
  assert.deepEqual(log.removed, ["protected", "middle"])
  assert.deepEqual(context.options, { days: 31, minCandidates: 1 })
  const saved = JSON.parse(readFileSync(join(state, "plugin-options", "clean-old-sessions.json"), "utf8"))
  assert.equal(saved.days, 14)
  assert.equal(saved.protectCurrent, false)
})

test("selecting Delete below minimum toasts and leaves the menu open", async (t) => {
  const { context, log, choices } = await fakeHost(t)
  context.options.minCandidates = 10
  choices.push("delete", "close")
  await log.run()
  assert.equal(log.selects.length, 2)
  assert.match(log.toasts.at(-1).message, /minimum of 10 not met/)
  assert.deepEqual(log.order, [])
})

test("escape from the menu does nothing", async (t) => {
  const { log, choices } = await fakeHost(t)
  choices.push(null)
  await log.run()
  assert.equal(log.selects.length, 1)
  assert.deepEqual(log.order, [])
  assert.deepEqual(log.toasts, [])
})

for (const [which, row, custom, cancel] of [
  ["Days preset picker", "days", false, null],
  ["Days custom prompt", "days", true, undefined],
  ["Minimum preset picker", "minCandidates", false, undefined],
  ["Minimum custom prompt", "minCandidates", true, null],
]) {
  test(`nested Escape: ${which} closes without another scan`, async (t) => {
    const { context, log, choices, answers } = await fakeHost(t)
    const list = context.client.session.list
    let scans = 0
    context.client.session.list = async (...args) => { scans++; return list(...args) }
    choices.push(row, custom ? "custom" : cancel)
    if (custom) answers.push(cancel)
    await log.run()
    assert.equal(scans, 1)
    assert.equal(log.selects.length, 2)
    assert.equal(log.prompts.length, custom ? 1 : 0)
    assert.deepEqual(log.confirms, [])
    assert.deepEqual(log.removed, [])
    assert.deepEqual(log.toasts, [])
  })
}

test("custom minimum rejects 0", async (t) => {
  const { context, log, choices, answers, state } = await fakeHost(t)
  const target = join(state, "plugin-options", "clean-old-sessions.json")
  context.options.minCandidates = 50
  choices.push("minCandidates", "custom", "delete", "close")
  answers.push("0")
  await log.run()
  assert.equal(menuRow(log.selects[2], "minCandidates").title, "Minimum candidates: 50")
  assert.equal(log.toasts[0].variant, "error")
  assert.match(log.toasts[0].message, /Minimum candidates: enter a positive integer/)
  assert.match(log.toasts[1].message, /minimum of 50 not met/)
  assert.deepEqual(log.confirms, [])
  assert.deepEqual(log.removed, [])
  assert.equal(existsSync(target), false)

  const confirm = context.ui.dialog.confirm
  context.ui.dialog.confirm = async (dialog) => { await confirm(dialog); return false }
  choices.push("minCandidates", "0", "delete")
  await log.run()
  assert.equal(menuRow(log.selects.at(-1), "minCandidates").title, "Minimum candidates: 0")
  assert.equal(log.confirms.length, 1)
  assert.equal(log.confirms[0].label.confirm, "Delete 1")
  assert.deepEqual(log.removed, [])
  assert.equal(JSON.parse(readFileSync(target, "utf8")).minCandidates, 0)
  choices.push("close")
  await log.run()
  assert.equal(menuRow(log.selects.at(-1), "minCandidates").title, "Minimum candidates: 0")
})

test("a menu protection error toasts and exits without offering deletion", async (t) => {
  const { log, state } = await fakeHost(t)
  mkdirSync(state, { recursive: true })
  writeFileSync(join(state, "session.json"), "{")
  await log.run()
  assert.deepEqual(log.selects, [])
  assert.equal(log.toasts.at(-1).variant, "error")
  assert.match(log.toasts.at(-1).message, /pinned sessions protection/)
  assert.deepEqual(log.order, [])
})

test("menu validates custom numbers and offers zero as a per-run minimum", async (t) => {
  const { log, choices, answers } = await fakeHost(t)
  choices.push("days", "custom", "days", "custom", "minCandidates", "0", "close")
  answers.push("0", " 8 ")
  await log.run()
  assert.deepEqual(log.prompts, [{ title: "Days", placeholder: "30" }, { title: "Days", placeholder: "30" }])
  assert.match(log.toasts.at(-1).message, /positive integer/)
  assert.equal(menuRow(log.selects[2], "days").title, "Days: 30")
  assert.equal(menuRow(log.selects[4], "days").title, "Days: 8")
  assert.deepEqual(log.selects[5].options.map(({ value }) => value), ["0", "1", "10", "25", "50", "100", "250", "custom"])
  assert.equal(menuRow(log.selects[6], "minCandidates").title, "Minimum candidates: 0")
  assert.deepEqual(log.order, [])
})

test("menu closes after a cancelled confirmation", async (t) => {
  const { context, log, choices } = await fakeHost(t)
  const confirm = context.ui.dialog.confirm
  context.ui.dialog.confirm = async (dialog) => { await confirm(dialog); return false }
  choices.push("delete")
  await log.run()
  assert.equal(log.selects.length, 1)
  assert.deepEqual(log.order, ["confirm", "resize"])
  assert.deepEqual(log.removed, [])
})

test("menu closes if the confirmed candidates change during recheck", async (t) => {
  const { context, log, choices } = await fakeHost(t)
  const confirm = context.ui.dialog.confirm
  context.ui.dialog.confirm = async (dialog) => {
    context.client.session.list = async () => []
    return confirm(dialog)
  }
  choices.push("delete")
  await log.run()
  assert.equal(log.selects.length, 1)
  assert.match(log.toasts.at(-1).message, /Candidates changed.*Nothing deleted/)
  assert.deepEqual(log.order, ["confirm", "resize"])
})

test("configured dryRun still prevents confirmation when Delete is chosen", async (t) => {
  const { context, log, choices } = await fakeHost(t)
  context.options.dryRun = true
  choices.push("delete")
  await log.run()
  assert.equal(log.selects.length, 1)
  assert.match(log.toasts.at(-1).message, /^Dry run:/)
  assert.deepEqual(log.order, [])
})

test("missing select or prompt stops the menu, not a direct dry run", async (t) => {
  const { context, log } = await fakeHost(t)
  for (const method of ["select", "prompt"]) {
    const original = context.ui.dialog[method]
    delete context.ui.dialog[method]
    await log.run()
    assert.equal(log.toasts.at(-1).variant, "error")
    assert.match(log.toasts.at(-1).message, /select or prompt API is unavailable/)
    await log.run("dry")
    assert.match(log.toasts.at(-1).message, /^Dry run:/)
    context.ui.dialog[method] = original
  }
  assert.deepEqual(log.selects, [])
  assert.deepEqual(log.order, [])
})

test("custom and protection edits survive nested Escape and direct runs do not write them", async (t) => {
  const { context, log, choices, answers, state } = await fakeHost(t)
  context.options.days = 31
  context.options.protectPinned = true
  const config = join(state, "plugin-options")
  const target = join(config, "clean-old-sessions.json")
  mkdirSync(config, { recursive: true })
  writeFileSync(target, '{"days":90,"protectPinned":true}')

  choices.push("days", "custom", "protectPinned", "days", null)
  answers.push("41")
  await log.run()
  assert.equal(menuRow(log.selects[0], "days").title, "Days: 90")
  assert.equal(menuRow(log.selects[0], "protectPinned").title, "Protect pinned: on")
  const saved = JSON.parse(readFileSync(target, "utf8"))
  assert.equal(saved.days, 41)
  assert.equal(saved.protectPinned, false)
  assert.deepEqual(context.options, { days: 31, protectPinned: true, minCandidates: 1 })
  assert.deepEqual(log.order, [])

  choices.push("close")
  await log.run()
  assert.equal(menuRow(log.selects.at(-1), "days").title, "Days: 41")
  assert.equal(menuRow(log.selects.at(-1), "protectPinned").title, "Protect pinned: off")

  const raw = JSON.stringify(saved) // Detect even a rewrite with the same values.
  writeFileSync(target, raw)
  const confirm = context.ui.dialog.confirm
  context.ui.dialog.confirm = async (dialog) => { await confirm(dialog); return false }
  await log.run("45")
  assert.match(log.confirms.at(-1).message, /older than 45 days/)
  await log.run("dry")
  assert.match(log.toasts.at(-1).message, /older than 41 days/)
  assert.equal(readFileSync(target, "utf8"), raw)
  assert.deepEqual(log.removed, [])
})

test("a later save on disk wins over stale startup options and protects pinned sessions", async (t) => {
  const { context, log, choices, state } = await fakeHost(t)
  context.options.days = 30
  context.options.protectPinned = false
  // This TUI saves its own defaults before a second TUI replaces them.
  choices.push("days", "60", "close")
  await log.run()
  const file = join(state, "plugin-options", "clean-old-sessions.json")
  assert.equal(JSON.parse(readFileSync(file, "utf8")).protectPinned, false)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).days, 60)

  writeFileSync(join(state, "session.json"), '{"pinned":["sample"]}')
  const latest = '{"days":45,"protectPinned":true}'
  writeFileSync(file, latest)
  const first = log.selects.length
  choices.push("delete", "close")
  await log.run()
  assert.equal(menuRow(log.selects[first], "days").title, "Days: 45")
  assert.equal(menuRow(log.selects[first], "protectPinned").title, "Protect pinned: on")
  assert.equal(menuRow(log.selects[first], "minCandidates").title, "Minimum candidates: 1")
  assert.equal(menuRow(log.selects[first], "delete").title, "Delete 0 session(s)...")
  assert.match(log.toasts.at(-1).message, /minimum of 1 not met/)

  await log.run("dry")
  assert.match(log.toasts.at(-1).message, /Dry run: 0.*45 days/)
  await log.run("30")
  assert.deepEqual(log.confirms, [])
  assert.deepEqual(log.removed, [])
  assert.equal(readFileSync(file, "utf8"), latest)
})

test("a save failure warns but keeps the new cutoff for scanning and confirmation", async (t) => {
  const { context, log, choices, state } = await fakeHost(t)
  mkdirSync(state, { recursive: true })
  writeFileSync(join(state, "plugin-options"), "not a directory")
  context.client.session.list = async () => [{ id: "example", time: { updated: Date.now() - 20 * 86400_000 } }]
  const confirm = context.ui.dialog.confirm
  context.ui.dialog.confirm = async (dialog) => { await confirm(dialog); return false }
  choices.push("days", "14", "matches", "delete")
  await log.run()
  assert.equal(menuRow(log.selects[0], "delete").title, "Delete 0 session(s)...")
  assert.equal(menuRow(log.selects[2], "delete").title, "Delete 1 session(s)...")
  assert.equal(log.toasts[0].variant, "warning")
  assert.match(log.toasts[0].message, /new settings for this run.*saving defaults failed/)
  assert.equal(log.shows.length, 1)
  assert.match(log.confirms[0].message, /1 top-level session\(s\) older than 14 days/)
  assert.deepEqual(log.removed, [])

  choices.push("close")
  await log.run()
  assert.equal(menuRow(log.selects.at(-1), "days").title, "Days: 30")
})
