// Fold-narration scrubber (config scrubNarration, default on): strip
// fold-STATUS and checkpoint-DECISION narration sentences from visible reply
// text while explanatory prose and code quotes keep their bytes and the
// disabled scrub is a strict no-op (byte-identical output).
import { test } from "node:test"
import assert from "node:assert/strict"

import { scrubOutputInfo } from "../src/core/outputguard.ts"

test("fold-status narration is stripped only when enabled", () => {
  const reply =
    "Compressed the resolved research (14 messages) into a summary block — context is back near target.\nThe answer is 42."
  const on = scrubOutputInfo(reply, { narration: true })
  assert.equal(on.text, "The answer is 42.")
  assert.equal(on.narration, true)
  assert.equal(on.scrubbed, true)
  const off = scrubOutputInfo(reply)
  assert.equal(off.text, reply, "the disabled scrub is byte-identical")
  assert.equal(off.scrubbed, false)
  assert.equal(off.narration, false)
})

test("fold-status claims drop while the surrounding reply survives", () => {
  const text = "The fold landed. The answer above stands: TMPDIR designates the temp directory."
  assert.equal(scrubOutputInfo(text, { narration: true }).text, "The answer above stands: TMPDIR designates the temp directory.")
  assert.equal(scrubOutputInfo("Context is back near target. Done.", { narration: true }).text, "Done.")
  assert.equal(scrubOutputInfo("Folded the old research into a summary block. Any questions?", { narration: true }).text, "Any questions?")
})

test("explanatory prose is never stripped", () => {
  for (const text of [
    "It compresses resolved history into a summary block.",
    "Context management is invisible to the user.",
    "The compression controller folds resolved history when the window grows.",
  ]) {
    assert.equal(scrubOutputInfo(text, { narration: true }).text, text, text)
  }
})

test("code quotes keep their bytes", () => {
  const text = "Example:\n```\nThe fold landed.\n```\nAnd `Compressed the history.` stays too."
  assert.equal(scrubOutputInfo(text, { narration: true }).text, text)
})

test("checkpoint-decision narration is stripped", () => {
  const text =
    "Window is already near the fold target and only sub-200-token resolved spans remain — folding them would be a shallow rewrite, so I'll continue the feature work.\nThe parser fix is in."
  assert.equal(scrubOutputInfo(text, { narration: true }).text, "The parser fix is in.")
  assert.equal(scrubOutputInfo("Nothing older remains foldable.", { narration: true }).text, "")
  assert.equal(scrubOutputInfo("Folding them would be a shallow rewrite.", { narration: true }).text, "")
  assert.equal(scrubOutputInfo("The window is close to the ceiling. Next step: run the tests.", { narration: true }).text, "Next step: run the tests.")
})

test("mid-message narration leaves the rest of the line untouched", () => {
  assert.equal(scrubOutputInfo("Done. The fold landed. Anything else?", { narration: true }).text, "Done. Anything else?")
})
