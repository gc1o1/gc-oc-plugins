import { test } from "node:test"
import assert from "node:assert/strict"

import { viewerKeysEnabled } from "../src/viewer-keys.mjs"

test("viewer keys stay enabled outside a host dialog", () => {
  for (const mode of ["base", "composer", "menu", "autocomplete", undefined, null, ""]) {
    assert.equal(viewerKeysEnabled(mode), true, `mode ${String(mode)}`)
  }
})

test("viewer keys are disabled while a host dialog owns the terminal", () => {
  assert.equal(viewerKeysEnabled("modal"), false)
})
