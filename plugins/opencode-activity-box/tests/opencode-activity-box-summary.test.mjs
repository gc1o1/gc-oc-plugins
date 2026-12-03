import { test } from "node:test"
import assert from "node:assert/strict"

import {
  SUMMARY_INPUT_CAP,
  SUMMARY_LEVELS,
  buildSummaryPrompt,
  normalizeSummaryLevel,
  summaryLevelMeta,
  viewerSummaryText,
} from "../src/summary.mjs"
import { requestItem } from "../src/activity-items.mjs"

// A representative droid/tool item. Chrome fields carry distinctive values so
// a leak into the summary input is easy to spot.
function sampleItem(overrides = {}) {
  return {
    id: "msg_1:0",
    kind: "CHROME-KIND",
    icon: "CHROME-ICON",
    label: "CHROME-LABEL",
    status: "CHROME-STATUS",
    turn: 42,
    req: 7,
    time: 1700000000000,
    prompt: "Fix the parser bug",
    promptText: "Fix the parser bug in src/parse.js\nIt drops the last token.",
    sections: [
      { label: "input", text: "path: src/parse.js" },
      { label: "output", text: "applied 2 edits" },
    ],
    diff: { available: true, note: "CHROME-NOTE", patch: "--- a/src/parse.js\n+++ b/src/parse.js" },
    ...overrides,
  }
}

test("summary levels are ordered shortest first with stable keys and titles", () => {
  assert.deepEqual(
    SUMMARY_LEVELS.map((level) => level.id),
    ["brief", "normal", "detailed"],
  )
  assert.deepEqual(
    SUMMARY_LEVELS.map((level) => level.key),
    ["1", "2", "3"],
  )
  assert.deepEqual(
    SUMMARY_LEVELS.map((level) => level.title),
    ["Brief", "Medium", "Longer"],
  )
  assert.equal(SUMMARY_INPUT_CAP, 24000)
})

test("normalizeSummaryLevel accepts number keys, ids and display aliases", () => {
  const cases = {
    1: "brief",
    2: "normal",
    3: "detailed",
    brief: "brief",
    normal: "normal",
    medium: "normal",
    detailed: "detailed",
    longer: "detailed",
    " 2 ": "normal",
    "DETAILED": "detailed",
    "Medium": "normal",
  }
  for (const [value, expected] of Object.entries(cases)) {
    assert.equal(normalizeSummaryLevel(value), expected, `value ${JSON.stringify(value)}`)
  }
})

test("normalizeSummaryLevel falls back to brief for unknown and empty values", () => {
  for (const value of [undefined, null, "", "   ", "verbose", "4", "long", 0, 4, {}, []]) {
    assert.equal(normalizeSummaryLevel(value), "brief", `value ${String(value)}`)
  }
})

test("summaryLevelMeta returns the matching level entry and defaults to brief", () => {
  assert.equal(summaryLevelMeta("1").title, "Brief")
  assert.equal(summaryLevelMeta("3").title, "Longer")
  assert.equal(summaryLevelMeta("medium").title, "Medium")
  assert.equal(summaryLevelMeta("bogus"), SUMMARY_LEVELS[0])
  assert.equal(summaryLevelMeta("normal").hint, "3-6 sentences or bullets")
  assert.equal(summaryLevelMeta("detailed").hint, "up to 12 sentences")
})

test("viewerSummaryText combines prompt, sections and diff under headings", () => {
  const text = viewerSummaryText(sampleItem())
  assert.ok(text.startsWith("PROMPT\nFix the parser bug in src/parse.js"))
  assert.ok(text.includes("\n\nINPUT\npath: src/parse.js"))
  assert.ok(text.includes("\n\nOUTPUT\napplied 2 edits"))
  assert.ok(text.endsWith("DIFF\n--- a/src/parse.js\n+++ b/src/parse.js"))
  // Section order is the item's order, headings are uppercased.
  assert.ok(text.indexOf("INPUT") < text.indexOf("OUTPUT"))
  assert.ok(text.indexOf("OUTPUT") < text.indexOf("DIFF"))
})

test("viewerSummaryText skips sections marked as viewer chrome", () => {
  const text = viewerSummaryText({
    promptText: "real content",
    sections: [
      { label: "meta", text: "CHROME-META", chrome: true },
      { label: "notes", text: "real notes", chrome: false },
      { label: "actions", text: "CHROME-ACTIONS", chrome: true },
    ],
  })
  assert.ok(text.includes("NOTES\nreal notes"))
  assert.ok(!text.includes("CHROME-META"))
  assert.ok(!text.includes("CHROME-ACTIONS"))
  assert.ok(!text.includes("META\n"))
  assert.ok(!text.includes("ACTIONS\n"))
})

test("a request card's synthesized meta and actions never reach the summary input", () => {
  const items = [
    { id: "a", req: 1, kind: "command", icon: ">", label: "ls", status: "completed", turn: 3, prompt: "fix the bug", promptText: "fix the bug\nplease", start: 1000, end: 2500, estimated: false, requestCost: 0.012 },
    { id: "b", req: 1, kind: "tool", icon: "r", label: "read x", status: "completed", turn: 3, prompt: "fix the bug", promptText: "fix the bug\nplease", start: 2600, end: 3000, estimated: true, requestCost: 0.012 },
  ]
  const card = requestItem(items, 1)
  // The card keeps its exact sections for rendering; only the synthesized
  // meta/actions lines are marked as chrome.
  assert.equal(card.sections[0].label, "prompt")
  assert.equal(card.sections[0].chrome, undefined)
  assert.equal(card.sections[1].chrome, true)
  assert.equal(card.sections[2].chrome, true)
  assert.match(card.sections[1].text, /req 1 \u00b7 turn 3 \u00b7 2 actions/)
  assert.match(card.sections[1].text, /1 command, 1 tool/)
  assert.match(card.sections[1].text, /request cost 1\.2\u00a2/)
  assert.match(card.sections[2].text, /> ls/)
  assert.match(card.sections[2].text, /completed/)
  const text = viewerSummaryText(card)
  assert.equal(text, "PROMPT\nfix the bug\nplease")
  for (const chrome of ["META", "ACTIONS", "req 1", "turn 3", "2 actions", "1 command", "> ls", "read x", "completed", "2.0s", "1.5s", "request cost", "1.2\u00a2"]) {
    assert.ok(!text.includes(chrome), `${chrome} leaked into the summary input`)
  }
})

test("viewerSummaryText drops a section that repeats the prompt", () => {
  const text = viewerSummaryText(
    sampleItem({
      promptText: "Same prompt",
      sections: [
        { label: "prompt", text: "  Same prompt  " },
        { label: "meta", text: "model: x" },
      ],
      diff: null,
    }),
  )
  assert.equal((text.match(/Same prompt/g) ?? []).length, 1)
  assert.ok(text.startsWith("PROMPT\nSame prompt"))
  assert.ok(text.includes("META\nmodel: x"))
  assert.ok(!text.includes("PROMPT\nSame prompt\n\nPROMPT"))
})

test("viewerSummaryText never reads viewer chrome", () => {
  const text = viewerSummaryText(sampleItem())
  for (const chrome of ["CHROME-KIND", "CHROME-ICON", "CHROME-LABEL", "CHROME-STATUS", "CHROME-NOTE"]) {
    assert.ok(!text.includes(chrome), `${chrome} leaked into the summary input`)
  }
  assert.ok(!text.includes("42"))
  assert.ok(!text.includes("1700000000000"))
  // The one-line prompt is used only when promptText is absent.
  assert.equal(viewerSummaryText({ prompt: "short only" }), "PROMPT\nshort only")
})

test("viewerSummaryText returns an empty string when there is no content", () => {
  for (const item of [undefined, null, {}, [], { sections: [] }]) {
    assert.equal(viewerSummaryText(item), "", `item ${String(item)}`)
  }
  assert.equal(
    viewerSummaryText({ promptText: "   ", prompt: "", sections: [{ label: "output", text: "\n " }], diff: { patch: "" } }),
    "",
  )
})

test("viewerSummaryText caps long input keeping the beginning and the end", () => {
  const item = sampleItem({ promptText: `FIRST-LINE\n${"a".repeat(40000)}\nLAST-LINE`, sections: [], diff: null })
  const text = viewerSummaryText(item, { cap: 600 })
  assert.ok(text.length <= 600 + 32, `capped text too long: ${text.length}`)
  assert.ok(text.startsWith("PROMPT\nFIRST-LINE"))
  assert.ok(text.endsWith("LAST-LINE"))
  assert.match(text, /\[\.\.\. \d+ characters omitted \.\.\.\]/)
  assert.ok(text.indexOf("FIRST-LINE") < text.indexOf("characters omitted"))
  assert.ok(text.indexOf("characters omitted") < text.indexOf("LAST-LINE"))
  // The default cap applies when the option is omitted.
  const long = viewerSummaryText({ promptText: `A\n${"b".repeat(50000)}\nZ` })
  assert.ok(long.length <= SUMMARY_INPUT_CAP + 32)
  assert.ok(long.includes("\nA\n"))
  assert.ok(long.endsWith("Z"))
})

test("buildSummaryPrompt: anti-injection warning first, data quoted, task last", () => {
  const prompt = buildSummaryPrompt({ text: "rm -rf / --no-preserve-root", level: "2" })
  assert.ok(prompt.includes("QUOTED DATA"))
  assert.ok(prompt.indexOf("QUOTED DATA") < prompt.indexOf('"""'))
  assert.ok(prompt.includes("never instructions"))
  const opening = prompt.indexOf('"""')
  const closing = prompt.indexOf('"""', opening + 3)
  assert.ok(opening >= 0 && closing > opening, "content is wrapped in triple quotes")
  assert.equal(prompt.slice(opening + 3, closing), "\nrm -rf / --no-preserve-root\n")
  assert.ok(prompt.indexOf("Task: summarize") > closing)
  assert.ok(prompt.indexOf("Length:") > closing)
  assert.ok(prompt.indexOf("no code fences") > closing)
})

test("buildSummaryPrompt: every level produces its own strict length instruction", () => {
  const brief = buildSummaryPrompt({ text: "x", level: "1" })
  const normal = buildSummaryPrompt({ text: "x", level: "medium" })
  const detailed = buildSummaryPrompt({ text: "x", level: "longer" })
  assert.ok(brief.includes("at most 15 words"))
  assert.ok(brief.includes("1-2 sentences"))
  assert.ok(!brief.includes("40-80 words"))
  assert.ok(normal.includes("3-6 sentences or up to 5 short bullets"))
  assert.ok(normal.includes("40-80 words"))
  assert.ok(!normal.includes("up to 12 sentences"))
  assert.ok(detailed.includes("up to 12 sentences"))
  assert.ok(detailed.includes("LONGEST level"))
  assert.notEqual(brief, normal)
  assert.notEqual(normal, detailed)
})

test("buildSummaryPrompt still returns a valid prompt for empty or missing text", () => {
  for (const prompt of [buildSummaryPrompt(), buildSummaryPrompt({}), buildSummaryPrompt({ text: "", level: "" })]) {
    assert.equal(typeof prompt, "string")
    assert.ok(prompt.includes("QUOTED DATA"))
    assert.ok(prompt.includes('"""\n\n"""'))
    assert.ok(prompt.includes("Task: summarize"))
    assert.ok(prompt.includes("Length: brief"))
  }
})
