// The Settings submenu must cover every tunable parameter of the plugin.
// The contract is context-zip.schema.json: each schema leaf either has a
// dedicated control or a settingsmap.ts row — never neither.

import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { baseConfig, type Config } from "../src/config.js"
import { parseSettingInput, settingRow, settingValue, settingsCatalog, SETTING_ROWS } from "../src/ui/settingsmap.js"

const here = path.dirname(fileURLToPath(import.meta.url))
const schema = JSON.parse(fs.readFileSync(path.join(here, "..", "context-zip.schema.json"), "utf8")) as {
  properties: Record<string, SchemaNode>
}
interface SchemaNode {
  type?: string
  enum?: string[]
  properties?: Record<string, SchemaNode>
  items?: SchemaNode
  default?: unknown
  description?: string
}

/** Keys with a dedicated control in the TUI (mode knob, threshold rows, ...). */
const HANDLED = new Set([
  "enabled",
  "notification",
  "notificationType",
  "compress.nudgeFloor",
  "compress.nudgeCeiling",
  "compress.nudgeFloorByModel",
  "compress.nudgeCeilingByModel",
  "compress.shrinkFloor",
  "compress.supersessionHints",
  "compress.archiveSupersededReads",
])

function leafKeys(node: SchemaNode, prefix: string, out: string[]): void {
  if (!node.properties) {
    out.push(prefix)
    return
  }
  for (const [name, child] of Object.entries(node.properties)) {
    leafKeys(child, prefix.length > 0 ? `${prefix}.${name}` : name, out)
  }
}

function schemaLeaves(): string[] {
  const out: string[] = []
  for (const [name, node] of Object.entries(schema.properties)) leafKeys(node, name, out)
  return out.filter((key) => !HANDLED.has(key))
}

test("every schema parameter without a dedicated control has a settings row", () => {
  const covered = new Set(SETTING_ROWS.map((row) => row.key))
  const missing = schemaLeaves().filter((key) => !covered.has(key))
  assert.deepEqual(missing, [], `untunable parameters: ${missing.join(", ")}`)
  const extra = [...covered].filter((key) => !schemaLeaves().includes(key))
  assert.deepEqual(extra, [], `rows without a schema key: ${extra.join(", ")}`)
})

test("every settings row is unique and fully described", () => {
  const seen = new Set<string>()
  for (const row of SETTING_ROWS) {
    assert.ok(!seen.has(row.key), `duplicate row ${row.key}`)
    seen.add(row.key)
    assert.ok(row.label.length > 0, `${row.key} has no label`)
    assert.ok(row.description.length > 0, `${row.key} has no description`)
    assert.ok(row.category.length > 0, `${row.key} has no category`)
  }
})

test("row kinds match the schema types and enums", () => {
  const walk = (node: SchemaNode, prefix: string, into: Map<string, SchemaNode>): void => {
    if (!node.properties) {
      into.set(prefix, node)
      return
    }
    for (const [name, child] of Object.entries(node.properties)) {
      walk(child, prefix.length > 0 ? `${prefix}.${name}` : name, into)
    }
  }
  const nodes = new Map<string, SchemaNode>()
  for (const [name, node] of Object.entries(schema.properties)) walk(node, name, nodes)
  for (const row of SETTING_ROWS) {
    const node = nodes.get(row.key)
    assert.ok(node, `${row.key} missing from the schema`)
    if (row.kind === "choice") {
      assert.deepEqual(node.enum, [...(row.options ?? [])], `${row.key} options must equal the schema enum`)
    } else {
      const expected =
        node.type === "array" ? "list" : node.type === "boolean" ? "boolean" : node.type === "integer" || node.type === "number" ? "number" : "string"
      assert.equal(row.kind, expected, `${row.key} kind mismatch`)
    }
  }
})

test("parseSettingInput accepts the documented forms and rejects junk", () => {
  const bool = settingRow("turnGuard.enabled")
  const num = settingRow("compress.minSpanTokens")
  const choice = settingRow("compress.trigger")
  const list = settingRow("protectedPaths")
  assert.ok(bool && num && choice && list)
  assert.deepEqual(parseSettingInput(bool, " on "), { value: true })
  assert.deepEqual(parseSettingInput(bool, "false"), { value: false })
  assert.ok("error" in parseSettingInput(bool, "maybe"))
  assert.deepEqual(parseSettingInput(num, "200"), { value: 200 })
  assert.ok("error" in parseSettingInput(num, "200x"))
  assert.deepEqual(parseSettingInput(choice, "ECONOMIC"), { value: "economic" })
  assert.ok("error" in parseSettingInput(choice, "loud"))
  assert.deepEqual(parseSettingInput(list, "src/**, docs/*"), { value: ["src/**", "docs/*"] })
  assert.deepEqual(parseSettingInput(list, "none"), { value: [] })
  assert.deepEqual(parseSettingInput(list, "  "), { value: undefined }) // empty restores the default
  assert.deepEqual(parseSettingInput(num, ""), { value: undefined })
})

test("settingsCatalog reports the live values with no undefined-valued keys", () => {
  const config: Config = baseConfig()
  config.compress.minSpanTokens = 250
  const rows = settingsCatalog(config)
  assert.equal(rows.length, SETTING_ROWS.length)
  for (const row of rows) {
    for (const [key, value] of Object.entries(row)) {
      assert.notEqual(value, undefined, `${row.key}.${key} is undefined`)
    }
  }
  assert.equal(settingValue(config, "compress.minSpanTokens"), "250")
  assert.equal(settingValue(config, "turnGuard.enabled"), "false")
  assert.equal(settingValue(config, "compress.protectedTools"), "task, subagent, todowrite, todoread, context_retrieve")
  const choice = rows.find((r) => r.key === "compress.trigger")
  assert.deepEqual(choice?.options, ["threshold", "economic"])
  assert.equal(settingValue(config, "compress.nudgeInterval"), "5")
  const bool = rows.find((r) => r.key === "debug")
  assert.equal(bool?.options, undefined)
})
