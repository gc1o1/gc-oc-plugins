import { test } from "node:test"
import assert from "node:assert/strict"

import { baseConfig } from "../src/config.js"
import {
  formatLimit,
  isThresholdKind,
  parseLimitInput,
  parseShrinkInput,
  summarizeThresholds,
  thresholdKeyPath,
} from "../src/ui/thresholds.js"

test("limit input parses tokens, percents and removal, and rejects garbage", () => {
  assert.deepEqual(parseLimitInput("50000"), { kind: "value", value: 50000 })
  assert.deepEqual(parseLimitInput(" 50% "), { kind: "value", value: "50%" })
  assert.deepEqual(parseLimitInput("12.5%"), { kind: "value", value: "12.5%" })
  assert.deepEqual(parseLimitInput(""), { kind: "remove" })
  assert.equal(parseLimitInput("abc"), null)
  assert.equal(parseLimitInput("50 %"), null)
  assert.equal(parseLimitInput("-5"), null)
})

test("shrink input parses 0-100 and clamps", () => {
  assert.equal(parseShrinkInput("25"), 25)
  assert.equal(parseShrinkInput("0"), 0)
  assert.equal(parseShrinkInput("150"), 100)
  assert.equal(parseShrinkInput("-3"), 0)
  assert.equal(parseShrinkInput("25%"), null)
  assert.equal(parseShrinkInput(""), null)
})

test("threshold key paths address globals and per-model records", () => {
  assert.deepEqual(thresholdKeyPath("nudgeFloor"), ["compress", "nudgeFloor"])
  assert.deepEqual(thresholdKeyPath("shrinkFloor"), ["compress", "shrinkFloor"])
  assert.deepEqual(thresholdKeyPath("nudgeCeiling", "prov/model"), ["compress", "nudgeCeilingByModel", "prov/model"])
  // shrinkFloor has no per-model record — the global key wins.
  assert.deepEqual(thresholdKeyPath("shrinkFloor", "prov/model"), ["compress", "shrinkFloor"])
})

test("summarizeThresholds fills global gaps and sorts models", () => {
  const config = baseConfig()
  config.compress.nudgeFloor = "50%"
  config.compress.nudgeCeiling = 100000
  config.compress.shrinkFloor = 15
  config.compress.nudgeCeilingByModel = { "prov/b": "60%" }
  config.compress.nudgeFloorByModel = { "prov/a": 30000, "prov/b": "30%" }
  const summary = summarizeThresholds(config)
  assert.deepEqual(summary, {
    nudgeFloor: "50%",
    nudgeCeiling: "100000",
    shrinkFloor: "15",
    models: [
      { model: "prov/a", nudgeFloor: "30000", nudgeCeiling: "global" },
      { model: "prov/b", nudgeFloor: "30%", nudgeCeiling: "60%" },
    ],
  })
})

test("formatLimit renders numbers, strings and gaps", () => {
  assert.equal(formatLimit(50000), "50000")
  assert.equal(formatLimit("50%"), "50%")
  assert.equal(formatLimit(undefined), "global")
  assert.ok(isThresholdKind("nudgeFloor"))
  assert.ok(!isThresholdKind("nudgeMid"))
})
