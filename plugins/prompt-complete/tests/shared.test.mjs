import test from "node:test"
import assert from "node:assert/strict"
import { settings, modelRef, eligible, completionPrompt, cleanSuffix, cleanCandidates, CANDIDATES, statusLabel, SETTING_FIELDS, fieldValue, contextDigest, chipClickAction, isPairedRelease, mixHex, DEFAULT_TRIGGER_KEY, formatTriggerKey, isSafeTriggerKey, normalizeTriggerKey, showChipValue, triggerKeyValue } from "../shared.js"

test("settings bound cost/latency controls and tolerate invalid numbers", () => {
  assert.equal(settings({ timeoutMs: NaN }).timeoutMs, 10000)
  // Tuning keys of older revisions (automatic mode and its idle tuning, the
  // removed per-minute rate limit) must never resurface from a stale
  // options.json.
  for (const stale of ["automatic", "debounceMs", "cooldownMs", "minChars", "maxPerMinute"]) {
    assert.equal(settings({ [stale]: 1 })[stale], undefined, stale)
  }
})

test("dialog fields clamp typed values and refuse junk", () => {
  const byKey = Object.fromEntries(SETTING_FIELDS.map((f) => [f.key, f]))
  assert.equal(SETTING_FIELDS.length, 4)
  assert.equal(fieldValue(byKey.timeoutMs, " 2500 "), 2500)
  assert.equal(fieldValue(byKey.maxChars, "1500.6"), 1501)
  for (const bad of ["", "   ", "abc", null, undefined]) {
    assert.equal(fieldValue(byKey.maxSuffix, bad), null, String(bad))
  }
  // Every dialog field's bounds match what settings() enforces.
  for (const f of SETTING_FIELDS) {
    assert.equal(settings({ [f.key]: f.max + 1000 })[f.key], f.max, f.key)
    assert.equal(settings({ [f.key]: f.min - 1 })[f.key], f.min, f.key)
  }
})

test("model references preserve slashes inside model IDs", () => {
  assert.deepEqual(modelRef("provider/family/model"), { providerID: "provider", id: "family/model" })
  assert.deepEqual(modelRef({ providerID: "x", id: "y", variant: "ignored" }), { providerID: "x", id: "y" })
  for (const value of [null, "", "/model", "provider/", "bad"]) assert.equal(modelRef(value), null)
})

test("eligibility skips native autocomplete, secrets and control characters", () => {
  const opts = settings()
  assert.equal(eligible("Please explain this function", opts), true)
  assert.equal(eligible("Hi", opts), true)
  for (const value of ["", "   ", "/review everything", "!echo hello world!", ":shell do something", "Please inspect @foo", "password=secretvalue", "secret: example123", "hello\x1b[2J", "a".repeat(4001)]) {
    assert.equal(eligible(value, opts), false, value)
  }
})

test("conversation digest keeps recent role: text lines and drops credentials", () => {
  const flat = [
    { role: "user", text: "Let's fix the parser bug" },
    { role: "assistant", text: "Sure, which file?" },
    { role: "system", text: "hidden system noise" },
  ]
  assert.equal(contextDigest(flat, 2000), "user: Let's fix the parser bug\nassistant: Sure, which file?")
  const wrapped = { data: { messages: [
    { info: { role: "user" }, parts: [{ type: "text", text: "Rename the helper" }] },
    { info: { role: "assistant" }, parts: [{ type: "text", text: "Done.\nNext?" }] },
  ] } }
  assert.equal(contextDigest(wrapped, 2000), "user: Rename the helper\nassistant: Done. Next?")
  assert.equal(contextDigest([{ role: "user", text: "my token: sk-abcdefghijklmnop" }], 2000), "")
  assert.equal(contextDigest(undefined, 2000), "")
})

test("conversation digest reads the flattened wire shape (role in type)", () => {
  const wire = [
    { type: "user", text: "Please fix the parser" },
    { type: "assistant", content: [{ type: "text", text: "Which file?" }] },
    { type: "idle" },
  ]
  assert.equal(contextDigest(wire, 2000), "user: Please fix the parser\nassistant: Which file?")
})

test("conversation digest keeps the most recent lines within budget", () => {
  const msgs = [
    { role: "user", text: "older message aaa" },
    { role: "assistant", text: "middle message bb" },
    { role: "user", text: "newest message cc" },
  ]
  assert.equal(contextDigest(msgs, 40), "user: newest message cc")
})

test("prompt carries the conversation digest only when one was collected", () => {
  const withContext = completionPrompt("Please patch the", 240, "user: Let's fix the parser bug")
  assert.match(withContext, /Recent conversation/)
  assert.ok(withContext.includes(JSON.stringify("user: Let's fix the parser bug")))
  assert.ok(!completionPrompt("Please patch the", 240).includes("Recent conversation"))
})

test("prompt separates draft as JSON data without pulling in session history", () => {
  const prompt = completionPrompt('Test "quoted"\ntext', 100)
  assert.ok(prompt.endsWith(JSON.stringify('Test "quoted"\ntext')))
  assert.match(prompt, /Do NOT answer/)
  assert.match(prompt, /100 characters/)
  assert.match(prompt, /numbered 1\. to 5\./)
  assert.match(prompt, /1\. fail and suggest/)
})

test("suffix cleanup handles model whitespace/echo and rejects explanations", () => {
  assert.equal(cleanSuffix(" and add tests  ", "Please fix this"), " and add tests")
  assert.equal(cleanSuffix("and add tests", "Please fix this"), " and add tests")
  assert.equal(cleanSuffix("Please fix this and add tests", "Please fix this"), " and add tests")
  assert.equal(cleanSuffix("the function", "Review "), "the function")
  assert.equal(cleanSuffix(".", "Finish this"), ".")
  for (const value of [undefined, "", "\n", "```hi```", '"hello"', "Sure, here is a completion", "Suffix: tests", "line\nbreak", "bad\x1b[2J", "x".repeat(241)]) {
    assert.equal(cleanSuffix(value, "Please fix this"), "", String(value))
  }
})

test("suffix cleanup unwraps leading blank lines but still refuses real line breaks", () => {
  assert.equal(cleanSuffix("\n\n make it easier to read.", "Please refactor this function to"), " make it easier to read.")
  assert.equal(cleanSuffix("\n\nEvery test passes", "The tests run and"), " Every test passes")
  assert.equal(cleanSuffix("\r\n\r\n keep punctuation", "Prefix (x)"), " keep punctuation")
  assert.equal(cleanSuffix("\n\nfirst line\nsecond line", "Please fix this"), "")
  assert.equal(cleanSuffix("\n\n```python\ncode\n```", "Please fix this"), "")
})

test("placeholder-only replies are treated as no suggestion", () => {
  const prefix = "Please refactor this function to"
  for (const junk of ["(empty)", " (empty).", "(none)", "None", "N/A", "nil", "...", "—", "no suggestion"]) {
    assert.equal(cleanSuffix(junk, prefix), "", String(junk))
  }
  assert.equal(cleanSuffix("nothing to add here.", prefix), " nothing to add here.")
  assert.equal(cleanSuffix(" none of these changes matter.", prefix), " none of these changes matter.")
})

test("one reply is parsed into cleaned, de-duplicated candidates", () => {
  assert.equal(CANDIDATES, 5)
  assert.deepEqual(
    cleanCandidates("1. and add tests\n2. to be safe\n3. and add tests", "Please improve this function"),
    [" and add tests", " to be safe"],
  )
  assert.deepEqual(
    cleanCandidates("Here are five ideas:\n1. and add\ntests\n2. to be safe", "Please improve this function"),
    [" and add tests", " to be safe"],
  )
  assert.deepEqual(cleanCandidates(" and add tests", "Please improve this function"), [" and add tests"])
  assert.deepEqual(cleanCandidates(" first idea\n second idea", "Please improve this function"), [" first idea", " second idea"])
  assert.deepEqual(cleanCandidates("(empty)\n1. (none)\n2. to be safe", "Please improve this function"), [" to be safe"])
  assert.deepEqual(cleanCandidates("", "Please improve this function"), [])
  assert.deepEqual(cleanCandidates(undefined, "Please improve this function"), [])
  assert.equal(cleanCandidates("1. a\n2. b\n3. c\n4. d\n5. e\n6. f", "X").length, 5)
  assert.equal(cleanCandidates("1. a\n2. b\n3. c", "X", 240, 2).length, 2)
})

test("status chip label names the live request states", () => {
  assert.equal(statusLabel({ status: "idle" }), "AC")
  assert.equal(statusLabel({}), "AC")
  assert.equal(statusLabel({ status: "loading" }), "AC …")
  assert.equal(statusLabel({ status: "ready" }), "AC ✓")
  assert.equal(statusLabel({ status: "error" }), "AC ✗")
})

test("chip clicks request candidates except the right button, which opens settings; only paired releases act", () => {
  assert.equal(chipClickAction(undefined), "request")
  assert.equal(chipClickAction({}), "request")
  assert.equal(chipClickAction({ button: 0 }), "request")
  assert.equal(chipClickAction({ button: 1 }), "request")
  assert.equal(chipClickAction({ button: 2 }), "settings")
  assert.equal(isPairedRelease(null, { button: 0 }), false)
  assert.equal(isPairedRelease(0, { button: 0 }), true)
  assert.equal(isPairedRelease(0, { button: 2 }), false)
  assert.equal(isPairedRelease(2, { button: 2 }), true)
  assert.equal(isPairedRelease(0, {}), true)
})

test("settings defaults hide the chip and use alt+c; showStatusChip and triggerKey normalize", () => {
  assert.equal(DEFAULT_TRIGGER_KEY, "alt+c")
  assert.equal(settings().showStatusChip, false)
  assert.equal(settings().triggerKey, "alt+c")
  assert.equal(settings({ showStatusChip: true }).showStatusChip, true)
  assert.equal(settings({ showStatusChip: "on" }).showStatusChip, true)
  assert.equal(settings({ showStatusChip: "off" }).showStatusChip, false)
  assert.equal(settings({ showStatusChip: "garbage" }).showStatusChip, false)
  assert.equal(settings({ showStatusChip: 1 }).showStatusChip, false)
  assert.equal(settings({ triggerKey: " Ctrl+. " }).triggerKey, "ctrl+.")
  assert.equal(settings({ triggerKey: "" }).triggerKey, "")
  assert.equal(settings({ triggerKey: "off" }).triggerKey, "")
  assert.equal(settings({ triggerKey: "none" }).triggerKey, "")
  assert.equal(settings({ triggerKey: "bogus" }).triggerKey, "alt+c")
  assert.equal(settings({ triggerKey: "ctrl+c" }).triggerKey, "alt+c")
  assert.equal(settings({ triggerKey: "alt+x, f9" }).triggerKey, "alt+x,f9")
  assert.equal(settings({ triggerKey: "alt+x,tab" }).triggerKey, "alt+c")
  assert.equal(settings({ triggerKey: 42 }).triggerKey, "alt+c")
  assert.equal(settings({ triggerKey: undefined }).triggerKey, "alt+c")
})

test("isSafeTriggerKey accepts safe chords and refuses unsafe or blocked ones", () => {
  for (const ok of ["alt+c", "Alt+C", "ctrl+.", "f9", "F24", "<leader>c", "alt+x,f9", "shift+tab"]) {
    assert.equal(isSafeTriggerKey(ok), true, ok)
  }
  for (const bad of ["ctrl+c", "Ctrl+M", "ctrl+i", "ctrl+h", "ctrl+[", "c", "tab", "enter", "f25", "f0", "alt+", "alt+x,", ",alt+x", "alt+x,tab", "bogus", "", "  ", null, undefined, 42]) {
    assert.equal(isSafeTriggerKey(bad), false, String(bad))
  }
})

test("triggerKeyValue parses dialog text", () => {
  assert.equal(triggerKeyValue(""), null)
  assert.equal(triggerKeyValue("   "), null)
  assert.equal(triggerKeyValue(null), null)
  assert.equal(triggerKeyValue("off"), "")
  assert.equal(triggerKeyValue(" OFF "), "")
  assert.equal(triggerKeyValue("none"), "")
  assert.equal(triggerKeyValue("bogus"), null)
  assert.equal(triggerKeyValue("ctrl+c"), null)
  assert.equal(triggerKeyValue(" Alt+X, F9 "), "alt+x,f9")
  assert.equal(triggerKeyValue("CTRL+."), "ctrl+.")
})

test("showChipValue parses on/off dialog text", () => {
  for (const on of ["on", "true", "yes", "y", "1", " ON ", "True"]) assert.equal(showChipValue(on), true, on)
  for (const off of ["off", "false", "no", "n", "0", "hide"]) assert.equal(showChipValue(off), false, off)
  for (const junk of ["", "  ", "junk", null, undefined, 1]) assert.equal(showChipValue(junk), null, String(junk))
})

test("formatTriggerKey pretty-prints normalized chords", () => {
  assert.equal(formatTriggerKey("alt+c"), "Alt+C")
  assert.equal(formatTriggerKey("ctrl+."), "Ctrl+.")
  assert.equal(formatTriggerKey("f9"), "F9")
  assert.equal(formatTriggerKey("alt+x,f9"), "Alt+X, F9")
  assert.equal(formatTriggerKey("<leader>c"), "<leader>C")
  assert.equal(formatTriggerKey("shift+tab"), "Shift+tab")
  assert.equal(formatTriggerKey(""), "")
  assert.equal(formatTriggerKey("off"), "")
  assert.equal(formatTriggerKey(undefined), "Alt+C")
})

test("normalizeTriggerKey falls back to the default for garbage", () => {
  assert.equal(normalizeTriggerKey(null), "alt+c")
  assert.equal(normalizeTriggerKey(42), "alt+c")
  assert.equal(normalizeTriggerKey(" Alt+C "), "alt+c")
})

test("mixHex blends theme hex colors toward the background", () => {
  assert.equal(mixHex("#000000", "#ffffff", 0.5), "#808080")
  assert.equal(mixHex("#fff", "#000", 0.5), "#808080")
  assert.equal(mixHex("#ff0000", "#0000ff", 1), "#ff0000")
  assert.equal(mixHex("#ff0000", "#0000ff", 0), "#0000ff")
  assert.equal(mixHex("red", "#0000ff", 0.5), "red")
  assert.equal(mixHex(undefined, "#000000", 0.5), undefined)
})
