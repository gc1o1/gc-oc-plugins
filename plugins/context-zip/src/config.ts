// Layered configuration: defaults → legacy/user file → project → registration.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { applyEdits, modify, parse as parseJsonc } from "jsonc-parser"

export type PermissionMode = "ask" | "allow" | "deny"
export type LimitValue = number | string
export type NotificationLevel = "off" | "minimal" | "detailed"
export type NotificationChannel = "chat" | "toast"
export type CompressTrigger = "threshold" | "economic"
export type CompactionMode = "off" | "nuclear" | "only"
export type CompactionDelivery = "steer" | "queue"

export interface CompactionConfig {
  /** off: never. nuclear: folds as usual plus auto-compaction. only: no
   *  compressions at all — auto-compaction is the only reducer. */
  mode: CompactionMode
  /** Auto-compact once the provider-reported window crosses this size (tokens). */
  threshold: number
  /** Consecutive completed readings above threshold before one compaction fires. */
  sustained: number
  /** steer: compact into the running turn. queue: wait for the turn to end. */
  delivery: CompactionDelivery
  /** In "only" mode, keep the lossless pruning passes running. */
  prune: boolean
}

export interface StrategyConfig {
  enabled: boolean
  protectedTools: string[]
}

export interface ScrubErrorsConfig extends StrategyConfig {
  turns: number
}

export interface CompressConfig {
  permission: PermissionMode
  echoSummaries: boolean
  nudgeCeiling: LimitValue | undefined
  nudgeFloor: LimitValue | undefined
  /** Hard cap on one fully rendered stored summary, in tokens (0 = no cap). */
  summaryMaxTokens: number
  nudgeCeilingByModel: Record<string, LimitValue>
  nudgeFloorByModel: Record<string, LimitValue>
  shrinkFloor: number
  minSpanTokens: number
  /** Minimum net tokens one compress call must free, in tokens (0 = no floor). */
  minFreeTokens: number
  /** Completed provider responses between periodic reminders. */
  nudgeInterval: number
  trigger: CompressTrigger
  economicHorizon: number
  economicMargin: number
  economicSummaryPercent: number
  cacheTtlMinutes: number
  protectedTools: string[]
  keepProtectTags: boolean
  keepUserMessages: boolean
  supersessionHints: boolean
  /** Drop later byte-identical copies of large pure-text notices. */
  dedupeNotices: boolean
  /** Minimum notice size (chars) before an exact duplicate is dropped. */
  dedupeNoticesMinChars: number
  archiveSupersededReads: boolean
  archiveDryRun: boolean
}

export interface Config {
  enabled: boolean
  debug: boolean
  debugNotifications: boolean
  /** Strip fold-status narration sentences from visible replies (opt-in). */
  scrubNarration: boolean
  notification: NotificationLevel
  notificationType: NotificationChannel
  commands: { enabled: boolean; protectedTools: string[] }
  manual: { enabled: boolean; autoStrategies: boolean }
  turnGuard: { enabled: boolean; turns: number }
  experimental: { subagents: boolean }
  protectedPaths: string[]
  compress: CompressConfig
  compaction: CompactionConfig
  store: { capChars: number; minChars: number }
  strategies: {
    dedupe: StrategyConfig
    scrubErrors: ScrubErrorsConfig
    ageOut: { enabled: boolean; turns: number; protectedTools: string[] }
  }
}

export const COMPRESS_TOOL = "compress"
export const RETRIEVE_TOOL = "context_retrieve"

const PROTECTED_DEFAULTS = [
  "task",
  "subagent",
  "skill",
  "todowrite",
  "todoread",
  COMPRESS_TOOL,
  RETRIEVE_TOOL,
  "batch",
  "plan_enter",
  "plan_exit",
  "write",
  "edit",
]

export function baseConfig(): Config {
  return {
    enabled: true,
    debug: false,
    debugNotifications: false,
  scrubNarration: true,
    notification: "minimal",
    notificationType: "toast",
    commands: { enabled: true, protectedTools: [...PROTECTED_DEFAULTS] },
    manual: { enabled: false, autoStrategies: true },
    turnGuard: { enabled: false, turns: 4 },
    experimental: { subagents: false },
    protectedPaths: [],
    compress: {
      permission: "allow",
      echoSummaries: false,
      nudgeCeiling: 150000,
      nudgeFloor: 50000,
      summaryMaxTokens: 4000,
      nudgeCeilingByModel: {},
      nudgeFloorByModel: {},
      shrinkFloor: 0,
      minSpanTokens: 1000,
      minFreeTokens: 1000,
      nudgeInterval: 5,
      trigger: "threshold",
      economicHorizon: 0,
      economicMargin: 1.5,
      economicSummaryPercent: 10,
      cacheTtlMinutes: 5,
      protectedTools: ["task", "subagent", "todowrite", "todoread", RETRIEVE_TOOL],
      keepProtectTags: false,
      keepUserMessages: false,
      supersessionHints: true,
      dedupeNotices: true,
      dedupeNoticesMinChars: 1024,
      archiveSupersededReads: true,
      archiveDryRun: false,
    },
    compaction: {
      mode: "off",
      threshold: 200000,
      sustained: 2,
      delivery: "steer",
      prune: true,
    },
    store: { capChars: 2000000, minChars: 2048 },
    strategies: {
      dedupe: { enabled: true, protectedTools: [] },
      scrubErrors: { enabled: true, turns: 4, protectedTools: [] },
      ageOut: { enabled: true, turns: 8, protectedTools: [] },
    },
  }
}

export interface ConfigWarning {
  layer: string
  file: string
  message: string
}

export interface LoadedConfig {
  config: Config
  warnings: ConfigWarning[]
}

/** Keys whose values merge as set-unions across layers instead of replacing. */
const UNION_KEYS = new Set([
  "commands.protectedTools",
  "compress.protectedTools",
  "strategies.dedupe.protectedTools",
  "strategies.scrubErrors.protectedTools",
  "strategies.ageOut.protectedTools",
  "protectedPaths",
])

export function configDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME
  return path.join(xdg && xdg.length > 0 ? xdg : path.join(os.homedir(), ".config"), "opencode")
}

export function userConfigPath(): { file: string; exists: boolean } {
  const file = path.join(configDir(), "plugin-options", "context-zip.json")
  return { file, exists: fs.existsSync(file) }
}

function legacyUserConfigPath(): { file: string; exists: boolean } {
  const dir = configDir()
  const jc = path.join(dir, "context-zip.jsonc")
  if (fs.existsSync(jc)) return { file: jc, exists: true }
  const j = path.join(dir, "context-zip.json")
  if (fs.existsSync(j)) return { file: j, exists: true }
  return { file: jc, exists: false }
}

/** Nearest `.opencode` directory above `directory` holding a config file. */
export function projectConfigPath(directory: string): { file: string; exists: boolean } | undefined {
  let dir = path.resolve(directory || os.homedir())
  for (;;) {
    const candidate = path.join(dir, ".opencode")
    const jc = path.join(candidate, "context-zip.jsonc")
    if (fs.existsSync(jc)) return { file: jc, exists: true }
    const j = path.join(candidate, "context-zip.json")
    if (fs.existsSync(j)) return { file: j, exists: true }
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

function readLayer(file: string, layer: string, warnings: ConfigWarning[]): Record<string, unknown> | undefined {
  let text: string
  try {
    text = fs.readFileSync(file, "utf8")
  } catch {
    return undefined
  }
  const errors: { error: number; offset: number; length: number }[] = []
  const raw = parseJsonc(text, errors, { allowTrailingComma: true }) as Record<string, unknown> | undefined
  if (errors.length > 0 || raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push({ layer, file, message: "file could not be parsed; earlier values are kept" })
    return undefined
  }
  migrateLegacyKeys(raw, layer, file, warnings)
  validateLayer(raw, layer, file, warnings)
  return raw
}

/** Renamed keys: map the old name onto the new one and warn. Runs before validation. */
function migrateLegacyKeys(raw: Record<string, unknown>, layer: string, file: string, warnings: ConfigWarning[]): void {
  const compress = raw.compress
  if (compress === null || typeof compress !== "object" || Array.isArray(compress)) return
  const c = compress as Record<string, unknown>
  if ("nudgeSpacing" in c) {
    if (!("nudgeInterval" in c)) c.nudgeInterval = c.nudgeSpacing
    delete c.nudgeSpacing
    warnings.push({ layer, file, message: "compress.nudgeSpacing is deprecated: use compress.nudgeInterval (now counts completed provider responses, not message positions)" })
  }
  for (const key of ["iterationGap", "nudgeAnchor", "nudgeBias", "bufferSummaryTokens"]) {
    if (!(key in c)) continue
    delete c[key]
    warnings.push({ layer, file, message: `compress.${key} is retired and ignored; reminders use one request cadence and the ceiling includes summaries` })
  }
  if ("compressTarget" in c) {
    delete c.compressTarget
    warnings.push({
      layer,
      file,
      message:
        "compress.compressTarget is retired and ignored: automatic reminders now list candidate spans and never prescribe a numeric window target",
    })
  }
}

const ENUMS: Record<string, readonly string[]> = {
  notification: ["off", "minimal", "detailed"],
  notificationType: ["chat", "toast"],
  "compress.permission": ["ask", "allow", "deny"],
  "compress.trigger": ["threshold", "economic"],
  "compaction.mode": ["off", "nuclear", "only"],
  "compaction.delivery": ["steer", "queue"],
}

const BOOLEANS = [
  "enabled",
  "debug",
  "debugNotifications",
  "scrubNarration",
  "commands.enabled",
  "manual.enabled",
  "manual.autoStrategies",
  "turnGuard.enabled",
  "experimental.subagents",
  "compress.echoSummaries",
  "compress.keepProtectTags",
  "compress.keepUserMessages",
  "compress.supersessionHints",
  "compress.dedupeNotices",
  "compress.archiveSupersededReads",
  "compress.archiveDryRun",
  "compaction.prune",
  "strategies.dedupe.enabled",
  "strategies.scrubErrors.enabled",
  "strategies.ageOut.enabled",
]

const STRING_ARRAYS = [
  "commands.protectedTools",
  "compress.protectedTools",
  "strategies.dedupe.protectedTools",
  "strategies.scrubErrors.protectedTools",
  "strategies.ageOut.protectedTools",
  "protectedPaths",
]

const NUMBERS = [
  "turnGuard.turns",
  "compress.shrinkFloor",
  "compress.summaryMaxTokens",
  "compress.minSpanTokens",
  "compress.minFreeTokens",
  "compress.nudgeInterval",
  "compress.economicHorizon",
  "compress.economicMargin",
  "compress.economicSummaryPercent",
  "compress.cacheTtlMinutes",
  "compress.dedupeNoticesMinChars",
  "compaction.threshold",
  "compaction.sustained",
  "strategies.scrubErrors.turns",
  "strategies.ageOut.turns",
  "store.capChars",
  "store.minChars",
]

/** Number keys where values below 1 are meaningful (0 = off/auto, fractions). */
const ZERO_OK = new Set([
  "compress.shrinkFloor",
  "compress.summaryMaxTokens",
  "compress.minSpanTokens",
  "compress.minFreeTokens",
  "compress.economicHorizon",
  "compress.economicMargin",
  "compress.cacheTtlMinutes",
])

const LIMITS = ["compress.nudgeCeiling", "compress.nudgeFloor"]
const PERCENT_RE = /^\d+(?:\.\d+)?%$/

function lookup(raw: Record<string, unknown>, dotted: string): { present: boolean; value: unknown } {
  let cur: unknown = raw
  for (const part of dotted.split(".")) {
    if (cur === null || typeof cur !== "object") return { present: false, value: undefined }
    if (!(part in (cur as Record<string, unknown>))) return { present: false, value: undefined }
    cur = (cur as Record<string, unknown>)[part]
  }
  return { present: true, value: cur }
}

function typeName(v: unknown): string {
  if (v === null) return "null"
  if (Array.isArray(v)) return "array"
  return typeof v
}

function validateLayer(raw: Record<string, unknown>, layer: string, file: string, warnings: ConfigWarning[]): void {
  const known = new Set<string>([
    ...BOOLEANS,
    ...STRING_ARRAYS,
    ...NUMBERS,
    ...LIMITS,
    ...Object.keys(ENUMS),
    "compress.nudgeCeilingByModel",
    "compress.nudgeFloorByModel",
  ])
  const unknown = Object.keys(raw).filter((k) => k !== "$schema" && !known.has(k) && ![...known].some((kk) => kk.split(".")[0] === k))
  if (unknown.length > 0) {
    const shown = unknown.slice(0, 3).join(", ")
    const more = unknown.length > 3 ? ` (+${unknown.length - 3} more)` : ""
    warnings.push({ layer, file, message: `unknown keys: ${shown}${more}` })
  }
  const issues: string[] = []
  for (const key of BOOLEANS) {
    const { present, value } = lookup(raw, key)
    if (present && typeof value !== "boolean") issues.push(`${key}: expected boolean, got ${typeName(value)}`)
  }
  for (const key of STRING_ARRAYS) {
    const { present, value } = lookup(raw, key)
    if (present && (!Array.isArray(value) || value.some((v) => typeof v !== "string"))) {
      issues.push(`${key}: expected string array`)
    }
  }
  for (const key of NUMBERS) {
    const { present, value } = lookup(raw, key)
    if (present) {
      if (typeof value !== "number" || !Number.isFinite(value)) issues.push(`${key}: expected number, got ${typeName(value)}`)
      else if (value < 0 && ZERO_OK.has(key)) issues.push(`${key}: ${value} (will be clamped to 0)`)
      else if (value < 1 && !ZERO_OK.has(key)) issues.push(`${key}: ${value} (will be clamped to 1)`)
    }
  }
  for (const [key, allowed] of Object.entries(ENUMS)) {
    const { present, value } = lookup(raw, key)
    if (present && (typeof value !== "string" || !allowed.includes(value))) {
      issues.push(`${key}: expected one of ${allowed.join("|")}, got ${JSON.stringify(value)}`)
    }
  }
  for (const key of LIMITS) {
    const { present, value } = lookup(raw, key)
    if (present && typeof value !== "number" && !(typeof value === "string" && PERCENT_RE.test(value))) {
      issues.push(`${key}: expected token count or percent like "50%"`)
    }
  }
  for (const key of ["compress.nudgeCeilingByModel", "compress.nudgeFloorByModel"]) {
    const { present, value } = lookup(raw, key)
    if (present) {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        issues.push(`${key}: expected object`)
      } else {
        for (const [model, v] of Object.entries(value as Record<string, unknown>)) {
          if (typeof v !== "number" && !(typeof v === "string" && PERCENT_RE.test(v))) {
            issues.push(`${key}.${model}: expected token count or percent`)
          }
        }
      }
    }
  }
  for (const issue of issues.slice(0, 2)) warnings.push({ layer, file, message: issue })
  if (issues.length > 2) warnings.push({ layer, file, message: `+${issues.length - 2} more type errors` })
}

function validFor(key: string, value: unknown): boolean {
  if (BOOLEANS.includes(key)) return typeof value === "boolean"
  if (STRING_ARRAYS.includes(key)) return Array.isArray(value) && value.every((v) => typeof v === "string")
  if (NUMBERS.includes(key)) return typeof value === "number" && Number.isFinite(value)
  if (key in ENUMS) return typeof value === "string" && (ENUMS[key] as readonly string[]).includes(value)
  if (LIMITS.includes(key)) return typeof value === "number" || (typeof value === "string" && PERCENT_RE.test(value))
  return true
}

function unionMerge(base: Record<string, unknown>, patch: Record<string, unknown>, prefix = ""): void {
  for (const [key, value] of Object.entries(patch)) {
    const dotted = prefix ? `${prefix}.${key}` : key
    if (UNION_KEYS.has(dotted)) {
      if (!Array.isArray(value)) continue
      const current = base[key]
      const list = Array.isArray(current) ? (current as unknown[]) : []
      base[key] = [...new Set([...list, ...(value as unknown[]).filter((v) => typeof v === "string")])]
      continue
    }
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const current = base[key]
      if (current === null || typeof current !== "object" || Array.isArray(current)) base[key] = {}
      unionMerge(base[key] as Record<string, unknown>, value as Record<string, unknown>, dotted)
      continue
    }
    if (!validFor(dotted, value)) continue // invalid values never override
    base[key] = value
  }
}

function applyLayer(base: Config, patch: Record<string, unknown>): void {
  unionMerge(base as unknown as Record<string, unknown>, patch)
}

export function readConfig(directory: string, options?: unknown): LoadedConfig {
  const warnings: ConfigWarning[] = []
  const config = baseConfig()
  const user = userConfigPath()
  const rawUser = user.exists ? readLayer(user.file, "user config", warnings) : undefined
  if (rawUser) applyLayer(config, rawUser)
  else {
    const legacy = legacyUserConfigPath()
    if (legacy.exists) {
      const raw = readLayer(legacy.file, "legacy user config", warnings)
      if (raw) applyLayer(config, raw)
    }
  }
  const project = projectConfigPath(directory)
  if (project?.exists) {
    const raw = readLayer(project.file, "project config", warnings)
    if (raw) applyLayer(config, raw)
  }
  if (options && typeof options === "object" && !Array.isArray(options)) {
    const raw = structuredClone(options as Record<string, unknown>)
    migrateLegacyKeys(raw, "registration options", "plugin options", warnings)
    validateLayer(raw, "registration options", "plugin options", warnings)
    applyLayer(config, raw)
  }
  normalizeConfig(config)
  return { config, warnings }
}

function normalizeConfig(config: Config): void {
  config.turnGuard.turns = Math.max(1, Math.floor(config.turnGuard.turns))
  config.compress.shrinkFloor = Math.min(100, Math.max(0, config.compress.shrinkFloor))
  config.compress.summaryMaxTokens = Math.max(0, Math.floor(config.compress.summaryMaxTokens))
  config.compress.minSpanTokens = Math.max(0, Math.floor(config.compress.minSpanTokens))
  config.compress.minFreeTokens = Math.max(0, Math.floor(config.compress.minFreeTokens))
  config.compress.nudgeInterval = Math.max(1, Math.floor(config.compress.nudgeInterval))
  config.compress.economicHorizon = Math.max(0, Math.floor(config.compress.economicHorizon))
  config.compress.economicMargin = Math.max(0, config.compress.economicMargin)
  config.compress.economicSummaryPercent = Math.min(100, Math.max(1, config.compress.economicSummaryPercent))
  config.compress.cacheTtlMinutes = Math.max(0, config.compress.cacheTtlMinutes)
  config.compress.dedupeNoticesMinChars = Math.max(1, Math.floor(config.compress.dedupeNoticesMinChars))
  config.compaction.threshold = Math.max(1, Math.floor(config.compaction.threshold))
  config.compaction.sustained = Math.max(1, Math.floor(config.compaction.sustained))
  config.strategies.scrubErrors.turns = Math.max(1, Math.floor(config.strategies.scrubErrors.turns))
  config.strategies.ageOut.turns = Math.max(1, Math.floor(config.strategies.ageOut.turns))
}

/** Threshold keys re-read every request so panel edits apply without a restart. */
export function reloadThresholds(config: Config, directory: string): void {
  const keys = [
    "compress.nudgeCeiling",
    "compress.nudgeFloor",
    "compress.summaryMaxTokens",
    "compress.nudgeInterval",
    "compress.shrinkFloor",
    "compress.minSpanTokens",
    "compress.minFreeTokens",
    "compress.nudgeCeilingByModel",
    "compress.nudgeFloorByModel",
    "compress.trigger",
    "compress.economicHorizon",
    "compress.economicMargin",
    "compress.economicSummaryPercent",
    "compress.cacheTtlMinutes",
    "compaction.mode",
    "compaction.threshold",
    "compaction.sustained",
    "compaction.delivery",
    "compaction.prune",
  ] as const
  const fresh = readConfig(directory).config
  for (const key of keys) {
    const [group, name] = key.split(".") as [keyof Config, string]
    if (group === "compress") {
      ;(config.compress as unknown as Record<string, unknown>)[name] = (fresh.compress as unknown as Record<string, unknown>)[name]
    } else if (group === "compaction") {
      ;(config.compaction as unknown as Record<string, unknown>)[name] = (fresh.compaction as unknown as Record<string, unknown>)[name]
    }
  }
}

/** Percent or absolute token limit → absolute tokens (undefined when unresolvable). */
export function resolveLimit(value: LimitValue | undefined, modelLimit: number | undefined): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && PERCENT_RE.test(value)) {
    if (typeof modelLimit !== "number" || !Number.isFinite(modelLimit)) return undefined
    const pct = Math.min(100, Math.max(0, Math.round(parseFloat(value))))
    return Math.round((pct / 100) * modelLimit)
  }
  return undefined
}

/** Effective thresholds for one model; model-specific keys win outright when present. */
export function thresholdsFor(
  config: Config,
  modelKey: string,
  modelLimit: number | undefined,
): { min: number | undefined; max: number | undefined } {
  const maxRaw = Object.prototype.hasOwnProperty.call(config.compress.nudgeCeilingByModel, modelKey)
    ? config.compress.nudgeCeilingByModel[modelKey]
    : config.compress.nudgeCeiling
  const minRaw = Object.prototype.hasOwnProperty.call(config.compress.nudgeFloorByModel, modelKey)
    ? config.compress.nudgeFloorByModel[modelKey]
    : config.compress.nudgeFloor
  const max = resolveLimit(maxRaw, modelLimit)
  const min = resolveLimit(minRaw, modelLimit)
  return { min, max }
}

/** Persist into the standard user config, preserving legacy settings on first save. */
export function writeGlobalConfigValue(keyPath: string[], value: unknown): void {
  const { file } = userConfigPath()
  const source = fs.existsSync(file) ? file : legacyUserConfigPath().file
  let text = "{}"
  if (fs.existsSync(source)) {
    text = fs.readFileSync(source, "utf8")
    const errors: { error: number; offset: number; length: number }[] = []
    const raw = parseJsonc(text, errors, { allowTrailingComma: true })
    if (errors.length || !raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`cannot save settings: invalid config at ${source}`)
    }
  }
  const edits = modify(text, keyPath, value, { formattingOptions: { insertSpaces: true, tabSize: 2 } })
  const next = applyEdits(text, edits)
  // Follow a pre-existing symlink so atomic replacement preserves the link.
  const target = fs.existsSync(file) ? fs.realpathSync(file) : file
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const temp = path.join(path.dirname(target), `.context-zip.${randomUUID()}.tmp`)
  try {
    fs.writeFileSync(temp, next, { encoding: "utf8", mode: 0o600, flag: "wx" })
    fs.renameSync(temp, target)
  } finally {
    try { fs.unlinkSync(temp) } catch { /* already renamed or not created */ }
  }
}
