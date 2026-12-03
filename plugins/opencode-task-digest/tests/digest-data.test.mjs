import test from "node:test"
import assert from "node:assert/strict"
import {
  DIGEST_SYSTEM_PROMPT,
  clipText,
  digestCoverage,
  digestDisplayLines,
  digestMessageRole,
  digestMessageText,
  digestOutlineRows,
  digestStatusText,
  eventLine,
  hasDigestToolCallMarkup,
  isGenuinePrompt,
  keyedWindows,
  latestPromptIndex,
  mergeSeen,
  normalizeDigestText,
  pendingEvents,
  promptGoal,
  redactErrorText,
  selectDigestBatch,
  splitEventText,
  taskKey,
  taskWindows,
  toolDigestLine,
} from "../src/digest-data.mjs"

test("detects structured tool-call markup without rejecting prose or ordinary code", () => {
  const block = "<tool_call>\n<function=example>\n<parameter=arg>invented command</parameter>\n</function>\n</tool_call>"
  const variants = [
    block,
    "< TOOL_CALL >\n< FUNCTION = example >\n< PARAMETER = arg >value</parameter>\n</function>\n</ TOOL_CALL >",
    `\`\`\`xml\n${block}\n\`\`\``,
    `- Normal outline\n${block}\n- More text`,
    "<function=example><parameter=arg>value</parameter></function>",
    "<tool_call>\nunfinished",
    '<tool_call name="example"><arguments>value</arguments></tool_call>',
    '< TOOL_CALL name="example" >\n< FUNCTION = example >\n< PARAMETER = arg >value</parameter>\n</function>\n</ TOOL_CALL >',
    '- Update\n```xml\n<tool_call name="example">\n<arguments>value</arguments>\n</tool_call>\n```',
    '<tool_call name="example">value</tool_call>',
  ]
  for (const text of variants) assert.equal(hasDigestToolCallMarkup(text), true, text)
  for (const text of [
    "- The literal <tool_call> tag is documented",
    "- Mention <function=example> as a tag",
    "- Document <tool_call> and <function=example> tags",
    "- Compare <function=example> with <parameter=arg> in the documentation",
    "- Describe `<tool_call>` and `</tool_call>` as literal tags",
    "- Discuss <tool_call name=example> and <arguments> in prose",
    "- Compare values < 4 and > 2\n  - Nested finding",
    "Plain prose is still valid.",
    "```xml\n<widget><parameter>value</parameter></widget>\n```",
  ]) assert.equal(hasDigestToolCallMarkup(text), false, text)
  assert.match(DIGEST_SYSTEM_PROMPT, /never invoke tools or emit tool invocations/i)
})

test("distinguishes inline structured calls from literal adjacent tag pairs", () => {
  const call = 'Result: <tool_call id="x">{"name":"bash","arguments":{"command":"pwd"}}</tool_call>'
  const prose = "- Document the <tool_call></tool_call> tags"
  assert.equal(hasDigestToolCallMarkup(call), true)
  assert.equal(hasDigestToolCallMarkup(prose), false)
  for (const text of [
    'Result: < TOOL_CALL id="x" >  {"name":"example"}</ TOOL_CALL >',
    '- Finding\n```xml\nResult: <tool_call id="x">{"name":"example"}</tool_call>\n```',
    '- Finding <tool_call id="x"><function=example><parameter=arg>value</parameter></function></tool_call>',
    'Result: <tool_call id="x">\n{"name":"example"}\n</tool_call>',
    'Result: <tool_call id="x">{"name":"example"}',
  ]) assert.equal(hasDigestToolCallMarkup(text), true, text)
  for (const text of [
    "- Explain <tool_call> </tool_call> and <function=example> tags",
    '- Describe <tool_call id="x"></tool_call> as a literal pair',
    "Plain prose mentions <tool_call></tool_call> syntax.",
    "- Document `<tool_call></tool_call>` and other tags",
    "```xml\n<tool_call></tool_call>\n```",
  ]) assert.equal(hasDigestToolCallMarkup(text), false, text)
})

test("recognizes named inline plain text calls but permits placeholder examples", () => {
  for (const text of [
    'Result: \u003ctool_call name="bash"\u003epwd\u003c/tool_call\u003e',
    '- Finding: <TOOL_CALL NAME="example">PRIVATE_COMMAND_123</TOOL_CALL>',
    'Result: <tool_call>pwd</tool_call>',
    'Result: <tool_call><function=example><parameter=arg>[args]</parameter></function><arguments>real</arguments></tool_call>',
    'Result: <tool_call id="x">{"name":"bash","arguments":{"command":"pwd"}}</tool_call>',
    '- Before\n```xml\n<tool_call>\n<function=example>\n<parameter=arg>real argument</parameter>\n</function>\n</tool_call>\n```\n- After',
    'Result: <tool_call>[{"name":"example"}]</tool_call>',
  ]) assert.equal(hasDigestToolCallMarkup(text), true, text)
  for (const text of [
    '- Document \u003ctool_call\u003e[args]\u003c/tool_call\u003e syntax',
    '- Document the \u003ctool_call\u003e\u003c/tool_call\u003e tags',
    '- Describe <tool_call name="example">[arguments]</tool_call> syntax',
    '- Show <tool_call>{payload}</tool_call> as a placeholder',
    '- Explain <tool_call><function=example><parameter=arg>[args]</parameter></function></tool_call> syntax',
  ]) assert.equal(hasDigestToolCallMarkup(text), false, text)
})

test("distinguishes opening and closing tag prose from incomplete unwrapped calls", () => {
  for (const text of [
    '\u003cfunction=Bash\u003e\u003cparameter=command\u003epwd',
    '- Finding\n<function=example><parameter=arg>PRIVATE_COMMAND_123',
    '- Finding: < FUNCTION = example >\n< PARAMETER = arg >value',
    '```xml\n<function=example><parameter=arg>value\n```',
    '- Before\n```xml\n<function=example><parameter=arg>value\n```\n- After',
    '<function=example><parameter=arg>',
    '<function=example><parameter=arg>value</function>',
    '<tool_call>\nunfinished',
    '- opening <tool_call>pwd and closing </tool_call> is a payload',
  ]) assert.equal(hasDigestToolCallMarkup(text), true, text)
  for (const text of [
    '- Document opening \u003ctool_call\u003e and closing \u003c/tool_call\u003e tags',
    '- Describe the opening <tool_call> tag and the corresponding closing </tool_call> tag',
    '- The opening <tool_call> marks the start and the closing </tool_call> marks the end',
    '- Explain <tool_call> as the opening tag and </tool_call> as the closing tag',
    '- Compare opening `<tool_call>` and closing `</tool_call>` tags',
    '- Compare <function=example> with <parameter=arg> in the docs',
    '- Explain `<function=example><parameter=arg>` as opening tags',
    '- Show `<function=example><parameter=arg>[args]</parameter></function>` syntax',
    '```js\nconst value = "<widget><parameter>value</parameter></widget>"\n```',
  ]) assert.equal(hasDigestToolCallMarkup(text), false, text)
})

function wrappedUser(id, text, extra = {}) {
  return {
    id,
    info: { id, role: "user", time: { created: 1_700_000_000 + Number(id.replace(/\D/g, "") || 0) } },
    parts: [{ id: `${id}-text`, type: "text", text }],
    ...extra,
  }
}

function flatUser(id, text, extra = {}) {
  return { id, type: "user", text, time: { created: 1_700_000_000 }, ...extra }
}

function wrappedAssistant(id, parts) {
  return { id, info: { id, role: "assistant" }, parts }
}

function flatAssistant(id, parts) {
  return { id, type: "assistant", content: parts }
}

function toolPart(id, tool, input, output = "", status = "completed") {
  return { id, type: "tool", tool, state: { status, input, output } }
}

test("latest prompt honours the exclusive revert cutoff", () => {
  const list = [{ content: "one", status: "pending" }]
  const messages = [
    flatUser("u1", "First"),
    flatAssistant("a1", [toolPart("t1", "todowrite", { todos: list })]),
    flatUser("sys-note", "synthetic"),
    flatUser("queued", "queued", { queuedFlag: true }),
    flatUser("synthetic", "ignored", { synthetic: true }),
    flatUser("empty", "  "),
    flatAssistant("a2", [{ type: "text", text: "response" }]),
    flatUser("u2", "Second"),
    flatAssistant("a3", [toolPart("t2", "todowrite", { todos: list })]),
  ]
  assert.equal(latestPromptIndex(messages.slice(0, 7)), 0)
  assert.equal(latestPromptIndex(messages), 7)
  assert.equal(latestPromptIndex(messages, { messageID: "u2" }), 0)
  assert.equal(latestPromptIndex(messages, "a3"), 7)
  assert.equal(latestPromptIndex(messages, "u1"), -1)
  assert.equal(latestPromptIndex(messages, "missing"), 7)
  assert.equal(latestPromptIndex(null), -1)
})

test("extracts realistic wrapped task windows and events", () => {
  const messages = [
    wrappedUser("u1", "Fix the parser\nand rerun the suite"),
    wrappedAssistant("a1", [
      { id: "r1", type: "reasoning", text: "The parser fails on empty input. Check the tokenizer." },
      toolPart("t1", "bash", { command: "pnpm test" }, "3 tests failed"),
      { id: "x1", type: "text", text: "The tokenizer drops an empty token." },
    ]),
  ]
  const windows = taskWindows(messages)
  assert.equal(windows.length, 1)
  assert.equal(windows[0].promptID, "u1")
  assert.equal(windows[0].goal, "Fix the parser")
  // Reasoning is excluded from digest input unless explicitly requested.
  assert.deepEqual(windows[0].events.map((event) => event.kind), ["tool", "output"])
  assert.match(windows[0].events[0].text, /bash/)
  assert.match(windows[0].events[0].text, /pnpm test/)
  assert.match(windows[0].events[0].text, /3 tests failed/)

  const withThoughts = taskWindows(messages, undefined, { includeThoughts: true })
  assert.deepEqual(withThoughts[0].events.map((event) => event.kind), ["thought", "tool", "output"])
  assert.match(withThoughts[0].events[0].text, /tokenizer/)

  const keyed = keyedWindows("ses_test", messages, undefined, { includeThoughts: true })
  assert.deepEqual(keyed[0].events.map((event) => event.kind), ["thought", "tool", "output"])
})

test("extracts realistic flat v2 task windows", () => {
  const messages = [
    flatUser("u1", "Add a cache"),
    flatAssistant("a1", [
      toolPart("t1", "edit", { filePath: "src/cache.ts" }),
      { id: "x1", type: "text", text: "Cache added; tests pass." },
    ]),
  ]
  const windows = taskWindows(messages)
  assert.equal(windows.length, 1)
  assert.equal(windows[0].promptText, "Add a cache")
  assert.deepEqual(windows[0].events.map((event) => event.kind), ["tool", "output"])
  assert.equal(digestMessageRole(messages[0]), "user")
  assert.equal(digestMessageText(messages[1]), "Cache added; tests pass.")
})

test("each genuine prompt starts a task and events belong to the latest one", () => {
  const messages = [
    wrappedAssistant("a0", [{ id: "pre", type: "text", text: "before any prompt" }]),
    wrappedUser("u1", "First task"),
    wrappedAssistant("a1", [{ id: "x1", type: "text", text: "first result" }]),
    wrappedUser("u2", "Second task"),
    wrappedAssistant("a2", [{ id: "x2", type: "text", text: "second result" }]),
  ]
  const windows = keyedWindows("ses_test", messages)
  assert.equal(windows.length, 2)
  assert.equal(windows[0].key, taskKey("ses_test", "u1"))
  assert.deepEqual(windows[0].events.map((event) => event.text), ["first result"])
  assert.deepEqual(windows[1].events.map((event) => event.text), ["second result"])
})

test("ignores synthetic, system and queued user records as task boundaries", () => {
  const messages = [
    wrappedUser("u1", "Real task"),
    { id: "sys-1", type: "user", text: "system injection" },
    wrappedUser("note", "advisor note", { info: { role: "user" }, synthetic: true }),
    flatUser("queued", "later", { queuedFlag: true }),
    wrappedUser("empty", "   "),
    wrappedAssistant("a1", [{ id: "x1", type: "text", text: "done" }]),
    wrappedUser("u2", "Next task"),
  ]
  const windows = taskWindows(messages)
  assert.equal(windows.length, 2)
  assert.equal(windows[0].promptID, "u1")
  assert.equal(windows[0].events.length, 1)
  assert.equal(windows[1].promptID, "u2")
  assert.equal(isGenuinePrompt(messages[1]), false)
  assert.equal(isGenuinePrompt(messages[4]), false)
})

test("honours the native V2 revert cutoff (exclusive) and unknown ids", () => {
  const messages = [
    wrappedUser("u1", "First"),
    wrappedAssistant("a1", [{ id: "x1", type: "text", text: "old" }]),
    wrappedUser("u2", "Second"),
    wrappedAssistant("a2", [{ id: "x2", type: "text", text: "new" }]),
  ]
  // Native V2 renders only messages before session.revert.messageID: the
  // reverted message and everything after it are undone.
  const beforeSecondPrompt = taskWindows(messages, "u2")
  assert.equal(beforeSecondPrompt.length, 1)
  assert.equal(beforeSecondPrompt[0].promptID, "u1")
  assert.deepEqual(beforeSecondPrompt[0].events.map((event) => event.text), ["old"])

  const beforeSecondAnswer = taskWindows(messages, "a2")
  assert.equal(beforeSecondAnswer.length, 2)
  assert.equal(beforeSecondAnswer[1].promptID, "u2")
  assert.equal(beforeSecondAnswer[1].events.length, 0)
  assert.deepEqual(beforeSecondAnswer[0].events.map((event) => event.text), ["old"])

  const beforeFirstAnswer = taskWindows(messages, "a1")
  assert.equal(beforeFirstAnswer.length, 1)
  assert.equal(beforeFirstAnswer[0].promptID, "u1")
  assert.equal(beforeFirstAnswer[0].events.length, 0)

  // An unknown revert id means "no cutoff" in the native view; it must not
  // hide the whole session.
  const unknown = taskWindows(messages, "missing")
  assert.equal(unknown.length, 2)
  assert.deepEqual(unknown[1].events.map((event) => event.text), ["new"])
})

test("tool lines carry the full gist/output and chunk without losing appended output", () => {
  const part = toolPart(
    "t1",
    "bash",
    { command: "run the very long command ".repeat(40) },
    "output ".repeat(100),
    "error",
  )
  part.state.error = "exit 1: boom"
  const line = toolDigestLine(part)
  assert.match(line, /^bash: run the very long command/)
  assert.match(line, /\[error\]/)
  assert.match(line, /! exit 1: boom/)
  assert.match(line, /-> output/)
  assert.ok(line.length > 900, "the source line is chunked later, not clipped here")

  const messages = [wrappedUser("u1", "Tool task"), wrappedAssistant("a1", [part])]
  const events = taskWindows(messages)[0].events
  assert.ok(events.length > 1)
  assert.ok(events.every((event) => event.text.length <= 900))
  assert.match(events.map((event) => event.text).join(" "), /output output/)

  // Appended tool output is a real change and its tail must appear in the
  // event stream rather than being hidden by a fixed output clip.
  part.state.output = `${part.state.output} TAIL_APPENDED`
  const grown = taskWindows(messages)[0].events
  assert.ok(grown.length >= events.length)
  assert.match(grown.map((event) => event.text).join(" "), /TAIL_APPENDED/)
  assert.equal(pendingEvents(grown, mergeSeen({}, events)).length >= 1, true)
})

test("event keys are stable and text revisions are pending again", () => {
  const messages = [
    wrappedUser("u1", "Stream"),
    wrappedAssistant("a1", [{ id: "x1", type: "text", text: "part" }]),
  ]
  const first = taskWindows(messages)[0].events[0]
  messages[1].parts[0].text = "part grows"
  const second = taskWindows(messages)[0].events[0]
  assert.equal(second.key, first.key)
  assert.notEqual(second.hash, first.hash)
  const seen = mergeSeen({}, [first])
  assert.equal(pendingEvents([second], seen).length, 1)
  const coverage = digestCoverage([second], seen)
  assert.equal(coverage.changed, 1)
  assert.equal(coverage.gone, 0)
  assert.equal(coverage.upToDate, false)
})

test("long streaming text is chunked and every chunk change is detectable", () => {
  const prefix = "a".repeat(950)
  const suffix = "b".repeat(950)
  const messages = [
    wrappedUser("u1", "Long stream"),
    wrappedAssistant("a1", [{ id: "x1", type: "text", text: `${prefix} AAAAAA ${suffix}` }]),
  ]
  const events = taskWindows(messages)[0].events
  assert.ok(events.length >= 3, `expected chunks, got ${events.length}`)
  assert.ok(events.every((event) => event.text.length <= 900))
  assert.equal(events.map((event) => event.text).join(" ").includes("AAAAAA"), true)

  // A middle-chunk change lies beyond the old 900-character prefix. It must
  // change a chunk hash and be offered as a revision, not be invisible.
  const seen = mergeSeen({}, events)
  messages[1].parts[0].text = `${prefix} ZZZZZZ ${suffix}`
  const revised = taskWindows(messages)[0].events
  const pending = pendingEvents(revised, seen)
  assert.equal(pending.length >= 1, true)
  assert.equal(pending.map((event) => event.text).join(" ").includes("ZZZZZZ"), true)
  assert.equal(digestCoverage(revised, seen).changed >= 1, true)

  // Appending beyond the chunk boundary creates new chainable chunks, so the
  // appended content is present in a later batch rather than hidden behind
  // the already-covered prefix.
  const appended = "c".repeat(1200)
  messages[1].parts[0].text = `${prefix} AAAAAA ${suffix} ${appended}`
  const grown = taskWindows(messages)[0].events
  assert.ok(grown.length > revised.length)
  assert.ok(grown.map((event) => event.text).join(" ").includes("c".repeat(500)))

  let covered = mergeSeen({}, events)
  let previous = ""
  let rounds = 0
  while (rounds < 30) {
    const batch = selectDigestBatch(grown, covered, previous, 5000)
    if (!batch.batch.length) break
    covered = batch.seen
    previous = `${previous}\n- batch ${rounds}`
    rounds += 1
  }
  const finalCoverage = digestCoverage(grown, covered)
  assert.equal(finalCoverage.pending, 0)
  assert.equal(finalCoverage.gone, 0)
})

test("splitEventText preserves every code point in order", () => {
  const text = "alpha ".repeat(400)
  const chunks = splitEventText(text, 100)
  assert.equal(chunks.join(""), text.replace(/\s+/g, " ").trim())
  assert.ok(chunks.every((chunk) => chunk.length <= 100))
  assert.deepEqual(splitEventText("   "), [])
})

test("coverage reports events that disappeared", () => {
  const messages = [
    wrappedUser("u1", "Task"),
    wrappedAssistant("a1", [
      { id: "x1", type: "text", text: "one" },
      { id: "x2", type: "text", text: "two" },
    ]),
  ]
  const before = taskWindows(messages)[0].events
  const seen = mergeSeen({}, before)
  messages[1].parts.pop()
  const after = taskWindows(messages)[0].events
  const coverage = digestCoverage(after, seen)
  assert.equal(coverage.gone, 1)
  assert.equal(coverage.upToDate, false)
})

test("batch selection never drops events when input is oversized", () => {
  const events = Array.from({ length: 12 }, (_, index) => ({
    key: `m:p${index}:output`,
    kind: "output",
    text: `event ${index} ` + "x".repeat(240),
    hash: `h${index}`,
  }))
  let seen = {}
  let previous = ""
  let calls = 0
  const sent = new Set()
  while (true) {
    const batch = selectDigestBatch(events, seen, previous, 1400)
    if (!batch.batch.length) break
    calls += 1
    for (const event of batch.batch) sent.add(event.key)
    // Simulate the model returning a compact outline that grows slowly.
    previous = `${previous}\n- thread ${calls}\n  - finding ${calls}`
    seen = batch.seen
    assert.ok(calls < 50)
  }
  assert.equal(sent.size, events.length)
  assert.ok(calls > 1)
  assert.deepEqual(Object.keys(seen).sort(), events.map((event) => event.key).sort())
})

test("a single oversized event is sent alone instead of being skipped", () => {
  const events = [{
    key: "m:p1:output",
    kind: "output",
    text: "y".repeat(900),
    hash: "hash-large",
  }]
  const batch = selectDigestBatch(events, {}, "", 1000)
  assert.equal(batch.batch.length, 1)
  assert.equal(batch.remaining, 0)
  assert.equal(batch.inputOverTarget, true)
  assert.match(batch.messages[1].content, /y{100,}/)
})

test("input includes the previous outline and only pending events", () => {
  const events = [
    { key: "a", kind: "output", text: "old", hash: "1" },
    { key: "b", kind: "tool", text: "new", hash: "2" },
  ]
  const batch = selectDigestBatch(events, { a: "1" }, "- Existing thread", 4000)
  assert.equal(batch.batch.length, 1)
  assert.equal(batch.batch[0].key, "b")
  const content = batch.messages[1].content
  assert.match(content, /<outline so far>\n- Existing thread\n<\/outline so far>/)
  assert.match(content, /\[tool\] new/)
  assert.doesNotMatch(content, /\[output\] old/)
  assert.match(batch.messages[0].content, /Never reveal private reasoning/)
  assert.equal(DIGEST_SYSTEM_PROMPT, batch.messages[0].content)
})

test("the first request carries the task prompt, later ones do not", () => {
  const events = [{ key: "a", kind: "output", text: "first", hash: "1" }]
  const first = selectDigestBatch(events, {}, "", 4000, "Fix the parser\nand rerun the suite")
  assert.match(first.messages[1].content, /^<task>\nFix the parser and rerun the suite\n<\/task>/)
  const later = selectDigestBatch(events, { a: "1" }, "- existing outline", 4000, "Fix the parser")
  assert.doesNotMatch(later.messages[1].content, /<task>/)
})

test("event lines are one bounded line", () => {
  const line = eventLine({ kind: "thought", text: `a\nb ${"z".repeat(2000)}` })
  assert.match(line, /^- \[thought\] a b /)
  assert.ok(line.length <= 930)
})

test("output normalization strips fences and marks a clipped tail", () => {
  assert.equal(normalizeDigestText("```\n- A\n  - B\n```"), "- A\n  - B")
  assert.equal(normalizeDigestText("   "), "")
  const clipped = normalizeDigestText("- " + "x".repeat(5000), 100)
  assert.ok(clipped.length <= 100)
  assert.match(clipped, /\[outline truncated\]$/)
})

test("display rows preserve nesting and wrap by cells", () => {
  const lines = digestDisplayLines("- Main thread\n  - A finding\n    - consequence", 30)
  assert.deepEqual(lines, [
    "\u25be Main thread",
    "  \u25be A finding",
    "    \u2022 consequence",
  ])
  const wrapped = digestDisplayLines("- " + "word ".repeat(10), 12)
  assert.ok(wrapped.length > 1)
  assert.ok(wrapped.every((line) => line.length <= 12))
})

test("display rows can stop at a nesting level", () => {
  const text = "- Main thread\n  - A finding\n    - consequence\n- Second thread\n  - another finding"
  assert.deepEqual(digestDisplayLines(text, 40, 0), ["\u25b8 Main thread", "\u25b8 Second thread"])
  assert.deepEqual(digestDisplayLines(text, 40, 1), [
    "\u25be Main thread",
    "  \u25b8 A finding",
    "\u25be Second thread",
    "  \u2022 another finding",
  ])
  assert.deepEqual(digestDisplayLines(text, 40, 2), [
    "\u25be Main thread",
    "  \u25be A finding",
    "    \u2022 consequence",
    "\u25be Second thread",
    "  \u2022 another finding",
  ])
  // A hidden parent's continuation lines disappear with it, not on their own.
  const wrappedNested = digestDisplayLines("- top\n  - " + "word ".repeat(8), 16, 0)
  assert.deepEqual(wrappedNested, ["\u25b8 top"])
  assert.ok(digestDisplayLines("- top\n  - " + "word ".repeat(8), 16, 1).length > 2)
})

test("clicking disclosure state overrides the global depth for one item", () => {
  const text = "- top\n  - second\n    - third\n- other"
  const prefix = "ses:u1"
  const top = `${prefix}\u0000top`
  const second = `${top}\u0000second`
  const rows = (maxLevel, overrides = {}) =>
    digestOutlineRows(text, 40, { maxLevel, prefix, ...overrides }).map((row) => row.text)

  assert.deepEqual(rows(0), ["\u25b8 top", "\u2022 other"])
  assert.deepEqual(rows(0, { expanded: new Set([top]) }), [
    "\u25be top",
    "  \u25b8 second",
    "\u2022 other",
  ])
  assert.deepEqual(rows(0, { expanded: new Set([top, second]) }), [
    "\u25be top",
    "  \u25be second",
    "    \u2022 third",
    "\u2022 other",
  ])

  // Collapsing one item hides only its subtree, even when the global depth
  // would show every level.
  assert.deepEqual(rows(6), [
    "\u25be top",
    "  \u25be second",
    "    \u2022 third",
    "\u2022 other",
  ])
  assert.deepEqual(rows(6, { collapsed: new Set([top]) }), ["\u25b8 top", "\u2022 other"])
})

test("outline rows identify clickable parents for the viewer", () => {
  const rows = digestOutlineRows("- top\n  - second", 40, { maxLevel: 0, prefix: "t" })
  assert.equal(rows[0].nodeKey, "t\u0000top")
  assert.equal(rows[0].hasChildren, true)
  assert.equal(rows[0].childrenVisible, false)
  assert.equal(rows[0].text, "\u25b8 top")
  assert.equal(rows[1], undefined)
  const expanded = digestOutlineRows("- top\n  - second", 40, {
    maxLevel: 0,
    prefix: "t",
    expanded: new Set(["t\u0000top"]),
  })
  assert.equal(expanded[1].text, "  \u2022 second")
  assert.equal(expanded[1].nodeKey, "t\u0000top\u0000second")
  assert.equal(expanded[1].hasChildren, false)
})

test("status text distinguishes generation, failure, limit and readiness", () => {
  assert.deepEqual(digestStatusText(null), { tone: "muted", text: "no task yet \u00b7 submit a prompt" })
  assert.match(digestStatusText({ pending: true, text: "" }).text, /generating/)
  assert.match(digestStatusText({ pending: true, text: "x" }).text, /updating/)
  assert.match(digestStatusText({ error: "HTTP 500" }).text, /unavailable/)
  assert.match(digestStatusText({ text: "x", error: "HTTP 500" }).text, /update unavailable/)
  assert.match(digestStatusText({ text: "x", limitReached: true }).text, /limit reached/)
  assert.match(digestStatusText({ text: "- A" }).text, /current/)
  assert.deepEqual(digestStatusText({ text: "- A" }, { hideCurrent: true }), { tone: "muted", text: "" })
  assert.match(digestStatusText({ pending: true, text: "x" }, { hideCurrent: true }).text, /updating/)
})

test("redactErrorText removes transport URLs and auth fragments", () => {
  const redacted = redactErrorText(
    "connect https://internal.example/v1?key=x Bearer sk-secret_123 api_key=abc123 failed",
  )
  assert.doesNotMatch(redacted, /internal\.example/)
  assert.doesNotMatch(redacted, /sk-secret_123/)
  assert.doesNotMatch(redacted, /abc123/)
  assert.match(redacted, /redacted-url/)
  assert.match(redacted, /Bearer \[redacted\]/)
})

test("prompt goal and clipping helpers", () => {
  assert.equal(promptGoal("\n\n  Fix the parser  \nwith tests"), "Fix the parser")
  assert.equal(clipText("abcdef", 4), "abc\u2026")
  assert.equal(clipText("abc", 10), "abc")
})
