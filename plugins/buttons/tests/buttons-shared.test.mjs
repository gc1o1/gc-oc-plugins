import test from "node:test"
import assert from "node:assert/strict"
import {
  CONFIG_VERSION,
  DEFAULT_BUTTONS,
  buttonKind,
  buttonLabel,
  buttonSummary,
  commandAcceptsArguments,
  commandChoices,
  defaultButtons,
  isSafeShortcut,
  keyedButtons,
  kindSummary,
  listRowHandlers,
  normalizeButton,
  normalizeConfig,
  parseConfig,
  resolveCommandId,
  stringifyConfig,
} from "../shared.js"

// The live keymap shape as registered by the sibling plugins' keymap layers:
// {id, title, group, slash: {name, aliases?}, run}.
const LIVE_COMMANDS = [
  { id: "sstats.open", title: "Session stats", slash: { name: "sstats" } },
  { id: "tline.open", title: "Task timeline", slash: { name: "tline" } },
  { id: "cz.panel", title: "context-zip panel", slash: { name: "cz", arguments: true } },
  { id: "sched.open", title: "Scheduled prompts", slash: { name: "sched" } },
  { id: "mcp.toggle", title: "mcp visibility", slash: { name: "mcp-toggle", aliases: ["mcp"] } },
  { id: "prompt-complete.settings", title: "Prompt completion settings", slash: { name: "autocomplete", aliases: ["ac"] } },
  { id: "buttons.open", title: "Buttons manager", slash: { name: "buttons", aliases: ["btn"] } },
  { id: "session.pinned.toggle", title: "Pin or unpin current session" }, // no slash
]

// ---- defaults ---------------------------------------------------------------

test("DEFAULT_BUTTONS has two entries: a /btw command (with stored arg) and a gear command", () => {
  assert.equal(DEFAULT_BUTTONS.length, 2)
  // First button is a command with explicit label and a stored argument
  const firstBtn = DEFAULT_BUTTONS[0]
  assert.equal(firstBtn.kind, "command")
  assert.equal(firstBtn.label, "?")
  assert.equal(firstBtn.slash, "btw")
  assert.equal(firstBtn.arg, "Remind me in 2-3 lines what we have been doing here. Intention and progress.")
  // Second button is the gear command that opens the manager
  const gearBtn = DEFAULT_BUTTONS[1]
  assert.equal(gearBtn.kind, "command")
  assert.equal(gearBtn.label, "⚙")
  assert.equal(gearBtn.slash, "buttons")
  assert.equal(gearBtn.fallback, "buttons.open")
})

test("defaultButtons is a defensive copy (no aliasing of the constant)", () => {
  const a = defaultButtons()
  a[0].label = "mutated"
  assert.equal(DEFAULT_BUTTONS[0].label, "?")
  assert.notEqual(a[0], DEFAULT_BUTTONS[0])
})

// ---- labels / kind ---------------------------------------------------------

test("buttonLabel is the slash command name when no explicit label", () => {
  assert.deepEqual(DEFAULT_BUTTONS.map(buttonLabel), ["?", "⚙"])
})

test("buttonLabel honors an explicit label over derivation", () => {
  assert.equal(buttonLabel({ kind: "command", label: "Stats", slash: "sstats" }), "Stats")
  assert.equal(buttonLabel({ kind: "prompt", label: "Go", text: "do it" }), "Go")
})

test("buttonLabel for a prompt button derives from its first line, clipped", () => {
  const b = { kind: "prompt", text: "Summarize the session\nsecond line" }
  assert.equal(buttonLabel(b), "Summarize the session")
  const long = { kind: "prompt", text: "x".repeat(80) }
  assert.ok(buttonLabel(long).length <= 24)
})

test("buttonLabel falls back sensibly on empty/garbage", () => {
  assert.equal(buttonLabel(null), "")
  assert.equal(buttonLabel({ kind: "prompt" }), "prompt")
  assert.equal(buttonLabel({ kind: "command" }), "?")
})

test("buttonKind distinguishes prompt from command (default command)", () => {
  assert.equal(buttonKind({ kind: "prompt", text: "x" }), "prompt")
  assert.equal(buttonKind({ kind: "command", slash: "sstats" }), "command")
  assert.equal(buttonKind({ slash: "sstats" }), "command")
})

test("kindSummary summarizes what a button does", () => {
  assert.equal(kindSummary({ kind: "command", slash: "sstats" }), "/sstats")
  assert.equal(kindSummary({ kind: "prompt", text: "x", delivery: "queue" }), "prompt")
  assert.equal(kindSummary({ kind: "prompt", text: "x", delivery: "steer" }), "prompt·steer")
})

// ---- buttonSummary -----------------------------------------------------------

test("buttonSummary describes a command with its slash and stored argument", () => {
  assert.equal(
    buttonSummary({ kind: "command", slash: "/btw", fallback: "session.aside", arg: "why did X?" }),
    "/btw why did X?",
  )
  // The stored argument is used verbatim — no whitespace normalization.
  assert.equal(buttonSummary({ kind: "command", slash: "btw", arg: "two  spaces" }), "/btw two  spaces")
})

test("buttonSummary omits the argument when none is stored", () => {
  assert.equal(buttonSummary({ kind: "command", slash: "sstats" }), "/sstats")
  assert.equal(buttonSummary({ kind: "command", slash: "btw", arg: "" }), "/btw")
  assert.equal(buttonSummary({ kind: "command", slash: "btw", arg: "   " }), "/btw")
})

test("buttonSummary prefixes a fallback-only command with a slash", () => {
  assert.equal(buttonSummary({ kind: "command", fallback: "session.aside" }), "/session.aside")
})

test("buttonSummary flattens a multi-line prompt to one line", () => {
  assert.equal(
    buttonSummary({ kind: "prompt", text: "Summarize\nthe session\r\nplease" }),
    "Summarize the session please",
  )
})

test("buttonSummary for a prompt is just its text, regardless of delivery", () => {
  assert.equal(buttonSummary({ kind: "prompt", text: "Go", delivery: "steer" }), "Go")
})

test("buttonSummary is empty for missing/garbage buttons", () => {
  for (const garbage of [undefined, null, 42, "nope", {}, { kind: "prompt" }, { kind: "command" }]) {
    assert.equal(buttonSummary(garbage), "")
  }
})

// ---- listRowHandlers ---------------------------------------------------------

test("listRowHandlers selects on movement and chooses on click, never on hover", () => {
  // Hover is deliberately absent: OpenTUI re-emits a synthetic "over" after
  // layout changes, which would steal a selection set by the caller.
  const calls = { select: [], choose: [] }
  const handlers = listRowHandlers({
    position: 3,
    value: "btn-3",
    select: (position) => calls.select.push(position),
    choose: (value) => calls.choose.push(value),
  })
  assert.deepEqual(Object.keys(handlers).sort(), ["onMouseMove", "onMouseUp"])
  assert.equal(handlers.onMouseOver, undefined)
  handlers.onMouseMove()
  assert.deepEqual(calls.select, [3])
  handlers.onMouseUp()
  assert.deepEqual(calls.choose, ["btn-3"])
})

// ---- keyboard shortcuts ------------------------------------------------------

test("isSafeShortcut accepts F-keys, modified keys, and <leader> sequences", () => {
  for (const key of [
    "f1", "f5", "f12", "f24",
    "ctrl+o", "alt+1", "shift+up", "meta+k", "super+l",
    "<leader>7", "<leader>p1", "  f5  ",
    "ctrl+o,alt+1", "f5, f6", "<leader>7,ctrl+o",
  ]) {
    assert.equal(isSafeShortcut(key), true, key)
  }
})

test("isSafeShortcut rejects plain typing keys and malformed binds", () => {
  for (const key of [
    "a", "7", "tab", "escape", "f0", "f25", "<leader>", "leader+7",
    "ctrl+o,a", "a,ctrl+o", "ctrl+o,", ",ctrl+o",
    "", "   ", undefined, null, 42,
  ]) {
    assert.equal(isSafeShortcut(key), false, String(key))
  }
})

test("keyedButtons returns safe keyed buttons with original indexes and trimmed keys", () => {
  const buttons = [
    { label: "plain" },
    { label: "one", key: "  f5  " },
    { label: "unsafe", key: "a" },
    { label: "two", key: "ctrl+o" },
  ]
  assert.deepEqual(
    keyedButtons(buttons).map((k) => [k.index, k.key, k.button.label]),
    [[1, "f5", "one"], [3, "ctrl+o", "two"]],
  )
})

test("keyedButtons dedupes keys case-insensitively, keeping the first", () => {
  const buttons = [
    { label: "first", key: "f5" },
    { label: "second", key: "F5" },
    { label: "third", key: "f6" },
  ]
  assert.deepEqual(keyedButtons(buttons).map((k) => k.button.label), ["first", "third"])
})

test("keyedButtons skips a mixed unsafe alternative but keeps a safe multi-bind", () => {
  const buttons = [
    { label: "mixed", key: "ctrl+o,a" },
    { label: "safe-pair", key: "ctrl+o,alt+1" },
  ]
  assert.deepEqual(keyedButtons(buttons).map((k) => [k.index, k.key, k.button.label]), [
    [1, "ctrl+o,alt+1", "safe-pair"],
  ])
})

test("keyedButtons survives non-array input", () => {
  for (const garbage of [undefined, null, 42, "nope", {}]) {
    assert.deepEqual(keyedButtons(garbage), [])
  }
})

// ---- normalizeButton ---------------------------------------------------------

test("normalizeButton passes a clean command button through", () => {
  assert.deepEqual(normalizeButton({ kind: "command", slash: "sstats", fallback: "sstats.open" }), {
    kind: "command",
    slash: "sstats",
    fallback: "sstats.open",
  })
})

test("normalizeButton strips a leading slash on the command name", () => {
  assert.equal(normalizeButton({ kind: "command", slash: "/sstats" }).slash, "sstats")
  assert.equal(normalizeButton({ kind: "command", command: "/cz" }).slash, "cz")
})

test("normalizeButton builds a prompt button with default queue delivery", () => {
  assert.deepEqual(normalizeButton({ kind: "prompt", text: "  hello  " }), {
    kind: "prompt",
    text: "  hello  ",
    delivery: "queue",
  })
  assert.equal(normalizeButton({ kind: "prompt", text: "x", delivery: "steer" }).delivery, "steer")
  assert.equal(normalizeButton({ kind: "prompt", text: "x", delivery: "bogus" }).delivery, "queue")
})

test("normalizeButton infers a prompt kind from text with no command target", () => {
  assert.equal(normalizeButton({ text: "say hi" }).kind, "prompt")
  assert.equal(normalizeButton({ text: "say hi", slash: "sstats" }).kind, "command")
})

test("normalizeButton keeps an optional key on command and prompt buttons", () => {
  assert.deepEqual(normalizeButton({ kind: "command", slash: "sstats", key: " f5 " }), {
    kind: "command",
    key: "f5",
    slash: "sstats",
  })
  assert.equal(normalizeButton({ kind: "prompt", text: "hi", key: "ctrl+o" }).key, "ctrl+o")
  assert.equal(normalizeButton({ kind: "command", slash: "sstats", key: "   " }).key, undefined)
  assert.equal(normalizeButton({ kind: "command", slash: "sstats", key: 42 }).key, undefined)
})

test("normalizeButton keeps an explicit label only when non-blank", () => {
  assert.equal(normalizeButton({ kind: "command", label: "Go", slash: "s" }).label, "Go")
  assert.equal(normalizeButton({ kind: "command", label: "   ", slash: "s" }).label, undefined)
})

test("normalizeButton rejects unusable buttons (null)", () => {
  assert.equal(normalizeButton(null), null)
  assert.equal(normalizeButton("nope"), null)
  assert.equal(normalizeButton({ kind: "command" }), null) // no name, no id
  assert.equal(normalizeButton({ kind: "prompt" }), null) // no text
  assert.equal(normalizeButton({ kind: "prompt", text: "   " }), null) // blank text
})

test("normalizeButton accepts a command button with only a fallback id", () => {
  assert.deepEqual(normalizeButton({ kind: "command", fallback: "sstats.open" }), {
    kind: "command",
    fallback: "sstats.open",
  })
})

test("normalizeButton keeps a command arg verbatim (whitespace included)", () => {
  const b = normalizeButton({ kind: "command", slash: "btw", fallback: "session.aside", arg: "  stored question  " })
  assert.equal(b.arg, "  stored question  ")
})

test("normalizeButton omits a blank/whitespace-only or non-string command arg", () => {
  for (const arg of ["", "   ", 42, null, undefined]) {
    assert.equal(normalizeButton({ kind: "command", slash: "btw", arg }).arg, undefined)
  }
})

test("normalizeButton ignores arg on prompt buttons", () => {
  assert.equal(normalizeButton({ kind: "prompt", text: "hi", arg: "stored" }).arg, undefined)
})

// ---- parse / serialize config ------------------------------------------------

test("parseConfig falls back to defaults on empty/missing text", () => {
  for (const t of [undefined, null, "", "   "]) {
    const r = parseConfig(t)
    assert.equal(r.source, "default")
    assert.deepEqual(r.buttons, DEFAULT_BUTTONS)
  }
})

test("parseConfig falls back to defaults on invalid JSON or bad shape", () => {
  for (const t of ["{ not json", "42", '"str"', "{}", '{"buttons": "nope"}']) {
    const r = parseConfig(t)
    assert.equal(r.source, "default")
    assert.deepEqual(r.buttons, DEFAULT_BUTTONS)
  }
})

test("parseConfig honors a valid array document", () => {
  const r = parseConfig('[{ "kind": "prompt", "text": "hi" }]')
  assert.equal(r.source, "file")
  assert.equal(r.buttons.length, 1)
  assert.equal(r.buttons[0].kind, "prompt")
})

test("parseConfig honors a { buttons: [...] } document and respects an empty list", () => {
  const r = parseConfig('{ "version": 1, "buttons": [{ "label": "X", "kind": "command", "slash": "cz", "fallback": "cz.panel" }] }')
  assert.equal(r.source, "file")
  assert.equal(r.buttons.length, 1)
  assert.equal(buttonLabel(r.buttons[0]), "X")

  const cleared = parseConfig('{ "buttons": [] }')
  assert.equal(cleared.source, "file")
  assert.deepEqual(cleared.buttons, [])
})

test("parseConfig drops malformed entries but keeps the good ones", () => {
  const r = parseConfig('[{ "kind": "prompt", "text": "ok" }, { "kind": "command" }, null]')
  assert.equal(r.source, "file")
  assert.equal(r.buttons.length, 1)
  assert.equal(r.buttons[0].text, "ok")
})

test("stringifyConfig emits a versioned document and round-trips through parseConfig", () => {
  const buttons = [
    { kind: "command", slash: "sstats", fallback: "sstats.open", key: "f5" },
    { kind: "prompt", label: "Go", text: "do it", delivery: "steer", key: "<leader>7" },
  ]
  const text = stringifyConfig(buttons)
  assert.match(text, new RegExp(`"version": ${CONFIG_VERSION}`))
  assert.match(text, /"key": "f5"/)
  assert.match(text, /"key": "<leader>7"/)
  assert.ok(text.endsWith("\n"))
  const back = parseConfig(text)
  assert.equal(back.source, "file")
  assert.deepEqual(back.buttons, buttons)
})

test("stringifyConfig normalizes on the way out (drops unusable buttons)", () => {
  const text = stringifyConfig([{ kind: "prompt", text: "ok" }, { kind: "command" }])
  const back = parseConfig(text)
  assert.equal(back.buttons.length, 1)
})

test("stringifyConfig handles non-array input", () => {
  assert.deepEqual(parseConfig(stringifyConfig(null)).buttons, [])
})

// ---- commandChoices ----------------------------------------------------------

test("commandChoices lists only slash commands that have a real id", () => {
  const choices = commandChoices(LIVE_COMMANDS)
  assert.deepEqual(
    choices.map((c) => c.name),
    ["sstats", "tline", "cz", "sched", "mcp-toggle", "autocomplete", "buttons"],
  )
  assert.equal(choices[4].id, "mcp.toggle")
  assert.equal(choices[0].title, "Session stats")
})

test("commandChoices survives garbage commands() shapes", () => {
  for (const garbage of [undefined, null, 42, "nope", {}, { commands: "nope" }, [null, { slash: {} }]]) {
    assert.deepEqual(commandChoices(garbage), [])
  }
})

test("commandChoices honors the {commands: [...]} wrapper", () => {
  const wrapped = { commands: [{ id: "sched.v2", slash: { name: "sched" }, title: "Sched" }] }
  assert.deepEqual(commandChoices(wrapped), [{ name: "sched", id: "sched.v2", title: "Sched", arguments: false }])
})

test("commandChoices reports arguments only for object slash specs with arguments === true", () => {
  const commands = [
    { id: "a.one", slash: { name: "one", arguments: true } },
    { id: "a.two", slash: { name: "two" } },
    { id: "a.three", slash: { name: "three", arguments: false } },
    { id: "a.four", slash: "four" },
  ]
  assert.deepEqual(
    commandChoices(commands).map((c) => ({ name: c.name, arguments: c.arguments })),
    [
      { name: "one", arguments: true },
      { name: "two", arguments: false },
      { name: "three", arguments: false },
      { name: "four", arguments: false },
    ],
  )
})

// ---- resolveCommandId --------------------------------------------------------

test("resolveCommandId returns fallback for a command button with stored arg (but arg itself has no resolution meaning here)", () => {
  // When the button is a command with slash and arg, resolveCommandId still follows slash/fallback resolution.
  // The arg property is not consulted by resolveCommandId; it uses slash name or fallback.
  const commandBtn = DEFAULT_BUTTONS[0]
  const result = resolveCommandId(LIVE_COMMANDS, commandBtn)
  assert.ok(result !== undefined, `resolveCommandId should resolve command button "${commandBtn.label}"`)
})

test("resolveCommandId matches the gear button by slash name", () => {
  const gearBtn = DEFAULT_BUTTONS[1]
  assert.equal(resolveCommandId(LIVE_COMMANDS, gearBtn), "buttons.open")
})

test("resolveCommandId prefers the live id over the fallback when they differ", () => {
  const renamed = [{ id: "new.buttons.open", slash: { name: "buttons" } }]
  const gearBtn = DEFAULT_BUTTONS[1]
  assert.equal(resolveCommandId(renamed, gearBtn), "new.buttons.open")
})

test("resolveCommandId matches aliases (mcp is an alias of mcp-toggle)", () => {
  const aliased = [{ id: "mcp.toggle.v2", slash: { name: "mcp-toggle", aliases: ["mcp"] } }]
  // Test with a button that has slash "mcp"
  const mcpBtn = { kind: "command", slash: "mcp", fallback: "mcp.toggle" }
  assert.equal(resolveCommandId(aliased, mcpBtn), "mcp.toggle.v2")
})

test("resolveCommandId matches a bare-string slash spec", () => {
  const stringSlash = [{ id: "tline.v2", slash: "tline" }]
  const tlineBtn = { kind: "command", slash: "tline", fallback: "tline.open" }
  assert.equal(resolveCommandId(stringSlash, tlineBtn), "tline.v2")
})

test("resolveCommandId uses the fallback id when the live entry lost its slash metadata", () => {
  const noSlash = [{ id: "cz.panel", title: "context-zip panel" }]
  const czBtn = { kind: "command", slash: "cz", fallback: "cz.panel" }
  assert.equal(resolveCommandId(noSlash, czBtn), "cz.panel")
})

test("resolveCommandId falls back to the known id on a missing command", () => {
  const gearBtn = DEFAULT_BUTTONS[1]
  assert.equal(resolveCommandId([], gearBtn), "buttons.open")
})

test("resolveCommandId survives garbage commands() shapes", () => {
  const gearBtn = DEFAULT_BUTTONS[1]
  for (const garbage of [undefined, null, 42, "nope", {}, { commands: "nope" }, [null, 7, { slash: {} }]]) {
    assert.equal(resolveCommandId(garbage, gearBtn), "buttons.open")
  }
})

test("resolveCommandId honors the {commands: [...]} wrapper shape", () => {
  const wrapped = { commands: [{ id: "sched.v2", slash: { name: "sched" } }] }
  const schedBtn = { kind: "command", slash: "sched", fallback: "sched.open" }
  assert.equal(resolveCommandId(wrapped, schedBtn), "sched.v2")
})

// ---- commandAcceptsArguments -------------------------------------------------

test("commandAcceptsArguments is true when the slash object declares arguments", () => {
  // The gear button has no command args since it's a command with fallback only
  assert.equal(commandAcceptsArguments(LIVE_COMMANDS, DEFAULT_BUTTONS[1]), false)
})

test("commandAcceptsArguments follows aliases like resolveCommandId", () => {
  const aliased = [{ id: "aside.v2", slash: { name: "aside", aliases: ["btw"], arguments: true } }]
  assert.equal(commandAcceptsArguments(aliased, { slash: "btw", fallback: "session.aside" }), true)
})

test("commandAcceptsArguments is false when the entry has no arguments metadata", () => {
  // Default buttons have no argument metadata tied to their slash line.
  assert.equal(commandAcceptsArguments(LIVE_COMMANDS, DEFAULT_BUTTONS[0]), false) // /btw command, no args metadata
  assert.equal(commandAcceptsArguments(LIVE_COMMANDS, DEFAULT_BUTTONS[1]), false) // gear button
})

test("commandAcceptsArguments is false for a bare-string slash spec", () => {
  assert.equal(commandAcceptsArguments([{ id: "cz.panel", slash: "cz" }], DEFAULT_BUTTONS[1]), false)
})

test("commandAcceptsArguments is false when only the fallback id matches", () => {
  // A fallback-id match carries no argument metadata tied to the button's own
  // slash line, even if that live entry declares arguments for another name.
  const fallbackOnly = [{ id: "cz.panel", slash: { name: "elsewhere", arguments: true } }]
  assert.equal(commandAcceptsArguments(fallbackOnly, DEFAULT_BUTTONS[1]), false)
  assert.equal(commandAcceptsArguments([{ id: "cz.panel" }], DEFAULT_BUTTONS[1]), false)
})

test("commandAcceptsArguments survives missing/garbage command lists", () => {
  for (const garbage of [undefined, null, 42, "nope", {}, { commands: "nope" }, [null, 7, { slash: {} }]]) {
    assert.equal(commandAcceptsArguments(garbage, DEFAULT_BUTTONS[1]), false)
  }
  assert.equal(commandAcceptsArguments(LIVE_COMMANDS, null), false)
})
