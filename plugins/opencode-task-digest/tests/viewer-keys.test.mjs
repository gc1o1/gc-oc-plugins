import test from "node:test"
import assert from "node:assert/strict"
import { viewerKeysEnabled } from "../src/viewer-keys.mjs"

// The host pushes keymap mode "modal" while a dialog stack is non-empty; the
// viewer's global layer must stay silent then so the dialog gets typing and
// Escape. Every other host mode keeps the viewer keys enabled.
test("the viewer layer is disabled only in the host modal mode", () => {
  assert.equal(viewerKeysEnabled("modal"), false)
  for (const mode of ["base", "normal", "command", ""]) {
    assert.equal(viewerKeysEnabled(mode), true, `mode ${JSON.stringify(mode)} keeps viewer keys`)
  }
  assert.equal(viewerKeysEnabled(null), true)
  assert.equal(viewerKeysEnabled(undefined), true)
})
