import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  baseConfig,
  readConfig,
  reloadThresholds,
  resolveLimit,
  thresholdsFor,
  writeGlobalConfigValue,
} from "../src/config.ts"

const TEST_TMP = path.join(os.tmpdir(), "opencode")
fs.mkdirSync(TEST_TMP, { recursive: true })

function withConfigDirs(t: Parameters<typeof test>[0] extends never ? never : any, fn: (projectDir: string) => void): void {
  const root = fs.mkdtempSync(path.join(TEST_TMP, "cz-cfg-"))
  const xdg = path.join(root, "xdg")
  fs.mkdirSync(path.join(xdg, "opencode"), { recursive: true })
  const projectDir = path.join(root, "project", "sub")
  fs.mkdirSync(projectDir, { recursive: true })
  const prev = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = xdg
  try {
    fn(projectDir)
  } finally {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = prev
    fs.rmSync(root, { recursive: true, force: true })
  }
  void t
}

function writeGlobal(text: string): void {
  fs.writeFileSync(path.join(process.env.XDG_CONFIG_HOME!, "opencode", "context-zip.jsonc"), text, "utf8")
}

function writeProject(projectDir: string, text: string): void {
  const dir = path.join(path.dirname(path.dirname(projectDir)), ".opencode")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "context-zip.jsonc"), text, "utf8")
}

test("defaults apply when no config files exist", () => {
  withConfigDirs(null, (projectDir) => {
    const { config, warnings } = readConfig(projectDir)
    assert.deepEqual(config, baseConfig())
    assert.equal(warnings.length, 0)
  })
})

test("project layer overrides global layer", () => {
  withConfigDirs(null, (projectDir) => {
    writeGlobal(`{ "compress": { "shrinkFloor": 25 }, "notification": "minimal" }`)
    writeProject(projectDir, `{ "compress": { "shrinkFloor": 40 } }`)
    const { config } = readConfig(projectDir)
    assert.equal(config.compress.shrinkFloor, 40)
    assert.equal(config.notification, "minimal")
  })
})

test("protected tool lists merge as set unions across layers", () => {
  withConfigDirs(null, (projectDir) => {
    writeGlobal(`{ "compress": { "protectedTools": ["alpha"] } }`)
    writeProject(projectDir, `{ "compress": { "protectedTools": ["beta"] }, "protectedPaths": ["docs/*"] }`)
    const { config } = readConfig(projectDir)
    assert.ok(config.compress.protectedTools.includes("alpha"))
    assert.ok(config.compress.protectedTools.includes("beta"))
    assert.ok(config.compress.protectedTools.includes("context_retrieve"))
    assert.deepEqual(config.protectedPaths, ["docs/*"])
  })
})

test("unknown keys and type errors produce warnings", () => {
  withConfigDirs(null, (projectDir) => {
    writeGlobal(`{ "nonsense": 1, "debug": "yes", "compress": { "nudgeAnchor": "hard" } }`)
    const { config, warnings } = readConfig(projectDir)
    assert.equal(config.debug, false)
    assert.ok(warnings.some((w) => w.message.includes("nonsense")))
    assert.ok(warnings.some((w) => w.message.includes("debug")))
    assert.ok(warnings.some((w) => w.message.includes("nudgeAnchor")))
  })
})

test("legacy cadence migrates per layer, explicit interval wins, retired keys warn", () => {
  withConfigDirs(null, (projectDir) => {
    writeGlobal(`{ "compress": { "nudgeSpacing": 3, "nudgeBias": "strong", "nudgeAnchor": "user", "iterationGap": 5, "bufferSummaryTokens": true } }`)
    const { config, warnings } = readConfig(projectDir)
    assert.equal(config.compress.nudgeInterval, 3)
    for (const key of ["nudgeSpacing", "nudgeBias", "nudgeAnchor", "iterationGap", "bufferSummaryTokens"]) {
      assert.equal(key in config.compress, false)
      assert.ok(warnings.some((w) => w.message.includes(key)))
    }

    writeGlobal(`{ "compress": { "nudgeSpacing": 3, "nudgeInterval": 7 } }`)
    const merged = readConfig(projectDir)
    assert.equal(merged.config.compress.nudgeInterval, 7)
    writeProject(projectDir, `{ "compress": { "nudgeSpacing": 2 } }`)
    assert.equal(readConfig(projectDir).config.compress.nudgeInterval, 2, "project legacy alias still overrides user layer")
  })
})

test("the single cadence is validated and normalized", () => {
  withConfigDirs(null, (projectDir) => {
    writeGlobal(`{ "compress": { "nudgeInterval": "bad" } }`)
    const invalid = readConfig(projectDir)
    assert.equal(invalid.config.compress.nudgeInterval, 5)
    assert.ok(invalid.warnings.some((w) => w.message.includes("nudgeInterval")))
    writeGlobal(`{ "compress": { "nudgeInterval": 0.5 } }`)
    assert.equal(readConfig(projectDir).config.compress.nudgeInterval, 1)
    writeGlobal(`{ "compress": { "nudgeInterval": 2.9 } }`)
    assert.equal(readConfig(projectDir).config.compress.nudgeInterval, 2)
  })
})

test("percent limits resolve against the model context limit", () => {
  assert.equal(resolveLimit("50%", 200000), 100000)
  assert.equal(resolveLimit("50%", undefined), undefined)
  assert.equal(resolveLimit(12345, 200000), 12345)
  assert.equal(resolveLimit("12x", 200000), undefined)
  assert.equal(resolveLimit(undefined, 200000), undefined)
})

test("model-specific limits win outright; the ceiling is literal", () => {
  withConfigDirs(null, (projectDir) => {
    writeGlobal(
      `{ "compress": { "nudgeCeiling": 100000, "nudgeCeilingByModel": { "prov/model": "50%" }, "nudgeFloorByModel": { "prov/model": "bad" } } }`,
    )
    const { config } = readConfig(projectDir)
    const resolved = thresholdsFor(config, "prov/model", 200000)
    assert.equal(resolved.max, 100000)
    assert.equal(resolved.min, undefined) // model key present: global is not consulted
    const other = thresholdsFor(config, "prov/other", 200000)
    assert.equal(other.max, 100000)
    assert.equal(other.min, 50000)
  })
})

test("the per-entry summary cap is configurable, normalized and warns when retired", () => {
  withConfigDirs(null, (projectDir) => {
    const cfg = baseConfig()
    assert.equal(cfg.compress.summaryMaxTokens, 4000)
    writeGlobal(`{ "compress": { "summaryMaxTokens": 0 } }`)
    assert.equal(readConfig(projectDir).config.compress.summaryMaxTokens, 0)
    writeGlobal(`{ "compress": { "summaryMaxTokens": 12.9 } }`)
    assert.equal(readConfig(projectDir).config.compress.summaryMaxTokens, 12)
    writeGlobal(`{ "compress": { "summaryMaxTokens": -5 } }`)
    const negative = readConfig(projectDir)
    assert.equal(negative.config.compress.summaryMaxTokens, 0)
    assert.ok(negative.warnings.some((w) => w.message.includes("summaryMaxTokens")))
    writeGlobal(`{ "compress": { "summaryMaxTokens": "big", "compressTarget": 30000 } }`)
    const retired = readConfig(projectDir)
    assert.equal(retired.config.compress.summaryMaxTokens, 4000)
    assert.ok(retired.warnings.some((w) => w.message.includes("summaryMaxTokens")))
    assert.ok(retired.warnings.some((w) => w.message.includes("compressTarget")))
  })
})

test("the saving floor is configurable, normalized and defaults to 1000", () => {
  withConfigDirs(null, (projectDir) => {
    const cfg = baseConfig()
    assert.equal(cfg.compress.minFreeTokens, 1000)
    writeGlobal(`{ "compress": { "minFreeTokens": 0 } }`)
    assert.equal(readConfig(projectDir).config.compress.minFreeTokens, 0)
    writeGlobal(`{ "compress": { "minFreeTokens": 12.9 } }`)
    assert.equal(readConfig(projectDir).config.compress.minFreeTokens, 12)
    writeGlobal(`{ "compress": { "minFreeTokens": -5 } }`)
    const negative = readConfig(projectDir)
    assert.equal(negative.config.compress.minFreeTokens, 0)
    assert.ok(negative.warnings.some((w) => w.message.includes("minFreeTokens")))
  })
})

test("writing threshold values preserves comments and unrelated keys", () => {
  withConfigDirs(null, () => {
    writeGlobal(`{
  // keep this comment
  "notification": "off"
}`)
    writeGlobalConfigValue(["compress", "nudgeCeiling"], "42%")
    writeGlobalConfigValue(["compress", "shrinkFloor"], 15)
    writeGlobalConfigValue(["compress", "nudgeCeiling"], undefined)
    const text = fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME!, "opencode", "plugin-options", "context-zip.json"), "utf8")
    assert.ok(text.includes("keep this comment"))
    assert.ok(text.includes('"notification": "off"'))
    assert.ok(text.includes('"shrinkFloor": 15'))
    assert.ok(!text.includes("nudgeCeiling"))
  })
})

test("standard user file wins over legacy, project and registration override it", () => {
  withConfigDirs(null, (projectDir) => {
    writeGlobal('{"notification":"off", "debug":true}')
    const dir = path.join(process.env.XDG_CONFIG_HOME!, "opencode", "plugin-options")
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "context-zip.json"), '{"notification":"minimal", "debug":false}')
    writeProject(projectDir, '{"notification":"detailed"}')
    const loaded = readConfig(projectDir, { notification: "off" })
    assert.equal(loaded.config.notification, "off")
    assert.equal(loaded.config.debug, false)
    assert.equal(readConfig(projectDir).config.notification, "detailed")
  })
})

test("corrupt standard config falls back to legacy without overwriting either file", () => {
  withConfigDirs(null, (projectDir) => {
    writeGlobal('{"debugNotifications":true}')
    const dir = path.join(process.env.XDG_CONFIG_HOME!, "opencode", "plugin-options")
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, "context-zip.json")
    fs.writeFileSync(file, '{broken')
    const result = readConfig(projectDir)
    assert.equal(result.config.debugNotifications, true)
    assert.ok(result.warnings.some((w) => w.file === file))
    assert.throws(() => writeGlobalConfigValue(["debug"], true), /invalid config/)
    assert.equal(fs.readFileSync(file, "utf8"), '{broken')
  })
})

test("first save migrates legacy content atomically, leaving legacy unchanged", () => {
  withConfigDirs(null, (projectDir) => {
    const legacy = '{ // retained\n "debugNotifications": true, "compress": { "nudgeFloor": 30000 }\n}'
    writeGlobal(legacy)
    writeGlobalConfigValue(["notification"], "off")
    assert.equal(fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME!, "opencode", "context-zip.jsonc"), "utf8"), legacy)
    assert.equal(readConfig(projectDir).config.debugNotifications, true)
    assert.equal(readConfig(projectDir).config.compress.nudgeFloor, 30000)
    assert.equal(readConfig(projectDir).config.notification, "off")
    assert.deepEqual(fs.readdirSync(path.join(process.env.XDG_CONFIG_HOME!, "opencode", "plugin-options")), ["context-zip.json"])
  })
})

test("saving through a config symlink updates its target without replacing the link", () => {
  withConfigDirs(null, (projectDir) => {
    const dir = path.join(process.env.XDG_CONFIG_HOME!, "opencode", "plugin-options")
    fs.mkdirSync(dir, { recursive: true })
    const target = path.join(path.dirname(dir), "linked.json")
    const link = path.join(dir, "context-zip.json")
    fs.writeFileSync(target, '{"debug":true}')
    fs.symlinkSync(target, link)
    writeGlobalConfigValue(["notification"], "off")
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true)
    assert.equal(readConfig(projectDir).config.debug, true)
    assert.equal(readConfig(projectDir).config.notification, "off")
  })
})

test("reloadThresholds picks up edited values without touching the rest", () => {
  withConfigDirs(null, (projectDir) => {
    const { config } = readConfig(projectDir)
    config.notification = "off"
    writeGlobal(`{ "compress": { "nudgeCeiling": "10%" } }`)
    reloadThresholds(config, projectDir)
    assert.equal(config.compress.nudgeCeiling, "10%")
    assert.equal(config.notification, "off")
  })
})
