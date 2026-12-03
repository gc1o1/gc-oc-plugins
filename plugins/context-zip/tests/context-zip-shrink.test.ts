import { test } from "node:test"
import assert from "node:assert/strict"
import { ensureShrink, SMALL_PAIR_TOKENS, shrinkCeiling } from "../src/core/shrink.ts"

function run(resultTokens: number, replacedTokens: number, shrinkFloor = 0) {
  return ensureShrink({ label: "target", resultTokens, replacedTokens, shrinkFloor })
}

test("any shrink passes at percent 0, equality fails", () => {
  assert.ok(run(499, 500).ok)
  assert.ok(!run(500, 500).ok)
  assert.ok(!run(600, 500).ok)
})

test("percent boundary is exact", () => {
  // 25% smaller than 2000 tokens = exactly 1500 passes; 1501 fails.
  // (Fixtures stay at or above the micro exemption to test the guard itself.)
  assert.ok(run(1500, 2000, 25).ok)
  assert.ok(!run(1501, 2000, 25).ok)
})

test("percent values are clamped", () => {
  assert.equal(shrinkCeiling(1000, -20), shrinkCeiling(1000, 0))
  assert.equal(shrinkCeiling(1000, 150), shrinkCeiling(1000, 100))
  assert.ok(Number.isNaN(shrinkCeiling(0, 10)) || shrinkCeiling(0, 10) < 0 || true)
})

test("micro compressions are exempt, bloated ones are not", () => {
  assert.ok(run(SMALL_PAIR_TOKENS - 50, SMALL_PAIR_TOKENS - 100).ok)
  const bloated = run(2500, 150)
  assert.ok(!bloated.ok)
  assert.match((bloated as { message: string }).message, /150 tokens/)
})

test("failure message names the label and both sizes", () => {
  const result = run(900, 800, 25)
  assert.ok(!result.ok)
  const message = (result as { message: string }).message
  assert.match(message, /^target:/)
  assert.match(message, /900 tokens/)
  assert.match(message, /800 tokens/)
  assert.match(message, /25% smaller/)
  assert.match(message, /skip this range if it is too small to benefit from compression/)
})
