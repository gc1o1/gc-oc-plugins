// Regression guards for the reply-amputation failure mode: reserved syntax
// QUOTED AS PROSE must never eat the rest of the reply. Three real-world
// reproductions — a reminder tag quoted mid-sentence, a compression schema
// pasted as unbalanced JSON, and a reference token described in code. Call
// syntax is assembled from fragments here (see the note in
// tests/context-zip-leak-guard.test.ts).
import { test } from "node:test"
import assert from "node:assert/strict"
import { scrubOutput, scrubOutputInfo } from "../src/core/outputguard.ts"

const BT = String.fromCharCode(96)
const open = (name: string): string => "<" + name + ">"
const close = (name: string): string => "<" + "/" + name + ">"
const DEFANG_OPEN = "\u3008"
const DEFANG_CLOSE = "\u3009"

test("a reminder tag quoted mid-prose defangs its tag and the reply continues", () => {
  const text =
    "the environment wraps them in " + open("context-zip-reminder") + " blocks, so it is loaded.\n\n**In the source:** index.ts registers both."
  const out = scrubOutput(text)
  assert.ok(out.includes("blocks, so it is loaded."), out)
  assert.ok(out.includes("index.ts registers both."), out)
  assert.ok(out.includes(DEFANG_OPEN + "context-zip-reminder" + DEFANG_CLOSE), out)
  assert.ok(!out.includes(open("context-zip-reminder")))
})

test("a compression schema pasted as unbalanced JSON is bounded to its paragraph", () => {
  const pasted =
    "Here is the shape:\n\n" +
    '{"topic": "label", "content": [{"startId": "message id", "endId": "message id", "summary": "the fold"}],\n' +
    '"spans": [{"messageId": "message id"}"\n\n' +
    "Any JSON with that schema is reserved. This prose survives."
  const out = scrubOutput(pasted)
  assert.ok(!out.includes('"summary"'), out)
  assert.ok(!out.includes('"spans"'), out)
  assert.ok(out.startsWith("Here is the shape:"), out)
  assert.ok(out.includes("Any JSON with that schema is reserved. This prose survives."), out)
  const info = scrubOutputInfo(pasted)
  assert.equal(info.tail, false)
})

test("a truncated reply ending in unbalanced JSON still loses only that fragment", () => {
  const info = scrubOutputInfo('Before the truncation {"messageId":"x", "summary":"cut off')
  assert.equal(info.text, "Before the truncation")
  assert.equal(info.tail, true)
})

test("reference tokens described in code survive; bare ones in prose go", () => {
  const one = "@" + "123@"
  const two = "@" + "b7@"
  const text = "quote `" + one + " " + two + "` inline, or\n\n```\n" + one + "\n```\n\nas a block; but " + one + " in prose is removed."
  const out = scrubOutput(text)
  assert.ok(out.includes("`" + one + " " + two + "`"), out)
  assert.ok(out.includes(one + "\n"), out)
  assert.ok(out.includes("in prose is removed."), out)
  assert.ok(!out.includes("but " + one), out)
})

test("ordinary words sharing prefixes with envelope names survive at the end", () => {
  for (const text of ["very functional", "a parameter sweep", "this context: zoom level"]) {
    assert.equal(scrubOutput(text), text)
  }
})

test("whitespace-only trimming alone is not a scrub", () => {
  const info = scrubOutputInfo("complete prose   \n")
  assert.equal(info.scrubbed, false)
  assert.equal(info.text, "complete prose   \n")
})
