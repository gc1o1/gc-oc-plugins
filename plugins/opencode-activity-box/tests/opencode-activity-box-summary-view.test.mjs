// Source wiring of the full-screen viewer's summary card (`s`, levels
// 1/2/3, `r`, Esc) into src/tui.tsx. The pure text/prompt helpers have their
// own suite (opencode-activity-box-summary.test.mjs); these checks cover the
// GUI side the JSX cannot be unit-rendered without the host: keys, body
// branch, footer, and the setup job that talks to the aux model.
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { SUMMARY_LEVELS } from "../src/summary.mjs"

const source = readFileSync(new URL("../src/tui.tsx", import.meta.url), "utf8")
const viewer = source.slice(
  source.indexOf("function ActivityViewer(props)"),
  source.indexOf("export default Plugin.define"),
)
const setup = source.slice(source.indexOf("setup(context)"), source.length)
const request = setup.slice(
  setup.indexOf("const requestSummary = async"),
  setup.indexOf("const [pin, setPin] = createSignal"),
)

test("viewer binds s and the three summary levels", () => {
  assert.deepEqual(SUMMARY_LEVELS.map((level) => level.key), ["1", "2", "3"])
  assert.deepEqual(SUMMARY_LEVELS.map((level) => level.title), ["Brief", "Medium", "Longer"])
  assert.match(viewer, /id: "activity-box\.viewer\.summary",[\s\S]*?bind: "s"/)
  assert.match(viewer, /SUMMARY_LEVELS\.map\(\(level\) => \(\{[\s\S]*?bind: level\.key/)
})

test("escape closes the summary card before the panel", () => {
  // Base command unchanged (Esc still backs out of the display menu and
  // closes the panel); the summary wrapper intercepts it while the card is
  // open, so it closes the card first.
  assert.match(viewer, /"activity-box\.viewer\.close": \(\) => closeSummary\(\)/)
  assert.match(
    viewer,
    /bind: "escape",\s*run: \(\) => \(menu\(\) \? menuAction\("back"\) : props\.panel\.close\(\)\)/,
  )
})

test("summary card renders inside the body before the menu, widget and document", () => {
  const card = viewer.indexOf("{summaryOpen() ? (")
  const menu = viewer.indexOf(") : menu() ? (", card)
  const widget = viewer.indexOf(") : widget() ? (", card)
  const doc = viewer.indexOf("doc()", card)
  assert.ok(card >= 0, "summary branch exists")
  assert.ok(menu > card, "summary branch precedes the display menu")
  assert.ok(widget > menu, "the native diff widget remains the second fallback")
  assert.ok(doc > widget, "the hand-rolled document remains the last fallback")
})

test("mount passes the shared summary store and the request job", () => {
  const start = source.indexOf("<ActivityViewer")
  const mount = source.slice(start, source.indexOf("</Show>", start))
  assert.match(mount, /summary=\{viewSummary\}/)
  assert.match(mount, /onSummary=\{requestSummary\}/)
})

test("requestSummary reuses the beautify/gist aux model path", () => {
  assert.match(setup, /const \[viewSummary, setViewSummary\] = createSignal\(\{\}\)/)
  assert.match(request, /beautifyModelPin\(\{/)
  assert.match(request, /registered: context\.options\?\.model/)
  assert.match(request, /env: process\.env\.ACTIVITY_BEAUTIFY_MODEL/)
  assert.match(request, /await providerConfig\(\)/)
  assert.match(request, /await runTextJob\(\{/)
  assert.match(request, /buildSummaryPrompt\(\{ text, level: keyLevel \}\)/)
  assert.match(request, /viewerSummaryText\(item\)/)
  assert.match(request, /maxTokens: undefined/)
  assert.match(request, /timeoutMs: 60000/)
})

test("an item with no summarizable content never reaches the model", () => {
  assert.match(request, /text\.trim\(\) === ""/)
  assert.match(request, /error: "no content to summarize"/)
  const emptyGuard = request.indexOf('text.trim() === ""')
  const pin = request.indexOf("beautifyModelPin")
  assert.ok(emptyGuard >= 0 && emptyGuard < pin, "blank-content guard runs before the model pin")
})

test("a stale run never overwrites newer state", () => {
  assert.match(request, /const run = \(summaryRuns\.get\(key\) \?\? 0\) \+ 1/)
  assert.match(request, /summaryRuns\.set\(key, run\)/)
  const guards = request.match(/summaryRuns\.get\(key\) !== run/g) ?? []
  assert.ok(guards.length >= 2, "success/empty and catch paths both check the run token")
})

test("reopening the card or switching levels retries an errored summary", () => {
  // An errored entry is `attempted: true`, so the setup job's
  // `attempted && !force` guard would swallow an unforced retry; the caller
  // must forward force when `state.error` is set.
  assert.match(
    viewer,
    /props\.onSummary\?\.\(item\(\), level, Boolean\(state\.error\)\)/,
  )
  assert.match(viewer, /if \(!state\.pending && \(!state\.attempted \|\| state\.error\)\)/)
})

test("the card explains pending, missing and unavailable summaries", () => {
  assert.match(viewer, /"re-summarizing\\u2026" : "summarizing\\u2026"/)
  assert.match(viewer, /`summary unavailable: \$\{state\.error\}`/)
  assert.match(viewer, /"no summary yet \\u2014 press 1, 2, or 3"/)
  // The card is the chrome-free item text while the first job runs, then
  // the model reply; wrapped and sliced, never a second panel.
  assert.match(viewer, /if \(state\.text\) return state\.text/)
  assert.match(viewer, /return state\.pending \? viewerSummaryText\(item\(\)\) : ""/)
  assert.match(viewer, /wrapLines\(text, Math\.max\(8, cols\(\)\)\)/)
  assert.match(viewer, /renderRow\(\{ text: line, role: "body" \}\)/)
})

test("the footer advertises the levels while open and s when closed", () => {
  const marker = "r re-run \\u00b7 Esc closes"
  const at = viewer.indexOf(marker)
  assert.ok(at >= 0, "summary footer exists")
  const footer = viewer.slice(Math.max(0, at - 600), at + 200)
  assert.match(footer, /SUMMARY_LEVELS\.map\(\(level\) => `\$\{level\.key\} \$\{level\.title\}`\)/)
  assert.match(footer, /r re-run/)
  assert.match(footer, /Esc closes/)
  assert.match(footer, /PgUp PgDn Home End scroll/)
  const hints = viewer.match(/s summary/g) ?? []
  assert.equal(hints.length, 2, "native-diff and normal footers both mention s summary")
})
