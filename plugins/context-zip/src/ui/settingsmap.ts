// Settings rows for the TUI Settings submenu: one row per tunable config key
// that has no dedicated control. The table carries labels, categories and
// input parsing so tui.tsx renders and edits rows generically; the schema
// leaves are the contract — tests/context-zip-settings.test.ts pins that the
// table covers every key of context-zip.schema.json that lacks a dedicated
// control, so no parameter can silently become untunable again.

import type { Config } from "../config.js"
import type { RpcSettingInfo } from "../rpc.js"

export type SettingKind = "boolean" | "number" | "string" | "list" | "choice"

export interface SettingRow {
  key: string
  label: string
  description: string
  kind: SettingKind
  category: string
  options?: readonly string[]
}

// Menu categories — the first three are the user's own grouping ("How often
// compression triggers / How much each sweep removes / What survives").
const TRIGGERS = "how often compression triggers"
const SWEEPS = "how much each sweep removes"
const SURVIVES = "what survives compression"
const GLOBAL = "the plugin · all sessions"
const DIAG = "diagnostics"

const NO_TOUCH = "Extra tools this strategy must never touch (merged with the built-in defaults)."

export const SETTING_ROWS: readonly SettingRow[] = [
  // ---- how often compression triggers ------------------------------------
  {
    key: "compress.nudgeInterval",
    label: "Reminder interval",
    description: "Completed provider responses between periodic reminders (including tool continuations). Above the ceiling: two urgent reminders first. Model-capacity warnings always bypass this cadence.",
    kind: "number",
    category: TRIGGERS,
  },
  {
    key: "compress.trigger",
    label: "Trigger mode",
    description: "threshold: nudge above the floor. economic: nudge only when the saving beats the cost of invalidating the prompt cache (uses model prices; the ceiling still applies).",
    kind: "choice",
    options: ["threshold", "economic"],
    category: TRIGGERS,
  },
  {
    key: "compress.economicHorizon",
    label: "Economic horizon",
    description: "Future requests a compression's saving is counted over. 0 = automatic (requests so far, 5..200).",
    kind: "number",
    category: TRIGGERS,
  },
  {
    key: "compress.economicMargin",
    label: "Economic margin",
    description: "Compress when saving >= margin x one-time cost. Above 1 favors keeping the cache.",
    kind: "number",
    category: TRIGGERS,
  },
  {
    key: "compress.economicSummaryPercent",
    label: "Expected summary size %",
    description: "Expected summary size as a percent of what it replaces, for economic estimates.",
    kind: "number",
    category: TRIGGERS,
  },
  {
    key: "compress.cacheTtlMinutes",
    label: "Cache lifetime (min)",
    description: "Provider prompt-cache lifetime; after this long idle, compressing costs no cache. 0 = never assume expiry.",
    kind: "number",
    category: TRIGGERS,
  },
  {
    key: "compaction.mode",
    label: "Auto-compact mode",
    description: "The nuclear option: host compaction at a size threshold. off: never. nuclear: the normal compression flow plus auto-compaction. only: no compressions at all — the compress tool is withheld and fold reminders are silenced.",
    kind: "choice",
    options: ["off", "nuclear", "only"],
    category: TRIGGERS,
  },
  {
    key: "compaction.threshold",
    label: "Auto-compact at (tokens)",
    description: "Provider-reported window size that arms one automatic compaction (default 200000). Re-arms when a reading falls below it; retries every 3 completed responses if a fired compaction never lands.",
    kind: "number",
    category: TRIGGERS,
  },
  {
    key: "compaction.sustained",
    label: "Auto-compact after N readings",
    description: "Consecutive completed responses above the threshold before one compaction fires (default 2). 1 fires on the first reading over the threshold; a dip below it resets the streak.",
    kind: "number",
    category: TRIGGERS,
  },
  {
    key: "compaction.delivery",
    label: "Compaction delivery",
    description: "steer: compact into the running turn, interrupting an in-flight chain of tool calls (a stalled chain is re-prompted to continue). queue: after the current turn — never interrupts, but a runaway chain can reach the hard limit first.",
    kind: "choice",
    options: ["steer", "queue"],
    category: TRIGGERS,
  },
  {
    key: "compaction.prune",
    label: "Keep lossless pruning",
    description: "In compactions-only mode, keep the lossless pruning passes running with each request (everything they remove stays retrievable, and compaction fires less often). Off: only compaction shrinks the window. Ignored in the other modes.",
    kind: "boolean",
    category: TRIGGERS,
  },
  // ---- how much each sweep removes ---------------------------------------
  {
    key: "compress.summaryMaxTokens",
    label: "Summary token cap",
    description: "Hard cap on one fully rendered stored summary, including expanded block placeholders and protected text carried verbatim. 0 disables the cap. An over-cap entry is rejected before anything is stored.",
    kind: "number",
    category: SWEEPS,
  },
  {
    key: "compress.minSpanTokens",
    label: "Smallest foldable span",
    description: "Smallest span worth summarizing (tokens). Lower to ~200 so small stretches also get folded.",
    kind: "number",
    category: SWEEPS,
  },
  {
    key: "compress.minFreeTokens",
    label: "Smallest fold saving",
    description: "Minimum net tokens one compress call must free (replaced tokens minus the new summaries). 0 disables the floor; sessions smaller than twice this value are exempt.",
    kind: "number",
    category: SWEEPS,
  },
  {
    key: "store.minChars",
    label: "Stub threshold",
    description: "Only tool outputs at least this large become retrievable stubs. Lower to ~512 to stub more.",
    kind: "number",
    category: SWEEPS,
  },
  {
    key: "store.capChars",
    label: "Archive size cap",
    description: "Per-session archive size cap in characters; oldest items are dropped beyond it (stubs stay).",
    kind: "number",
    category: SWEEPS,
  },
  {
    key: "strategies.dedupe.enabled",
    label: "Dedupe repeated calls",
    description: "Archive repeated tool calls with identical arguments, keeping the newest output live.",
    kind: "boolean",
    category: SWEEPS,
  },
  {
    key: "strategies.scrubErrors.enabled",
    label: "Scrub failed-call inputs",
    description: "Scrub the inputs of failed tool calls once they are a few turns old (outputs stay).",
    kind: "boolean",
    category: SWEEPS,
  },
  {
    key: "strategies.scrubErrors.turns",
    label: "Scrub after (turns)",
    description: "How old a failed call must be before its inputs are scrubbed. 2 is more aggressive.",
    kind: "number",
    category: SWEEPS,
  },
  {
    key: "strategies.ageOut.enabled",
    label: "Age out tool outputs",
    description: "Archive and stub completed tool outputs once they age out, so raw tool traffic keeps shrinking.",
    kind: "boolean",
    category: SWEEPS,
  },
  {
    key: "strategies.ageOut.turns",
    label: "Age out after (turns)",
    description: "How old (in turns) a tool output must be before the age-out sweep archives it.",
    kind: "number",
    category: SWEEPS,
  },
  {
    key: "compress.dedupeNotices",
    label: "Drop duplicate notices",
    description: "Keep the first copy of a large pure-text notice and drop later byte-identical copies. Near-duplicates are never touched.",
    kind: "boolean",
    category: SWEEPS,
  },
  {
    key: "compress.dedupeNoticesMinChars",
    label: "Duplicate notice size (chars)",
    description: "How long a pure-text notice must be before an exact duplicate of it is dropped.",
    kind: "number",
    category: SWEEPS,
  },
  // ---- what survives compression -----------------------------------------
  {
    key: "compress.protectedTools",
    label: "Verbatim in summaries",
    description:
      "Tools whose outputs are preserved verbatim inside summaries. Merged with the built-in defaults (task, subagent, todowrite, todoread, context_retrieve).",
    kind: "list",
    category: SURVIVES,
  },
  {
    key: "compress.keepUserMessages",
    label: "Keep user text",
    description: "Never lose user text: ranges carry it verbatim, and single-message compression refuses user messages.",
    kind: "boolean",
    category: SURVIVES,
  },
  {
    key: "compress.keepProtectTags",
    label: "Keep protect tags",
    description: "Copy <protect>…</protect> prompt content verbatim into summaries.",
    kind: "boolean",
    category: SURVIVES,
  },
  {
    key: "turnGuard.enabled",
    label: "Shield newest turns",
    description: "Shield tool calls of the newest turns from every automatic pruning strategy.",
    kind: "boolean",
    category: SURVIVES,
  },
  {
    key: "turnGuard.turns",
    label: "Shield depth (turns)",
    description: "How many turns back the protection reaches.",
    kind: "number",
    category: SURVIVES,
  },
  {
    key: "protectedPaths",
    label: "Protected path globs",
    description: "Glob patterns of file paths whose tool outputs are never pruned. Usually kept empty.",
    kind: "list",
    category: SURVIVES,
  },
  {
    key: "commands.protectedTools",
    label: "Sweep-protected tools",
    description: "Tools the manual sweep command must never prune (merged with the built-in defaults).",
    kind: "list",
    category: SURVIVES,
  },
  {
    key: "strategies.dedupe.protectedTools",
    label: "Dedupe exceptions",
    description: NO_TOUCH,
    kind: "list",
    category: SURVIVES,
  },
  {
    key: "strategies.scrubErrors.protectedTools",
    label: "Scrub exceptions",
    description: NO_TOUCH,
    kind: "list",
    category: SURVIVES,
  },
  {
    key: "strategies.ageOut.protectedTools",
    label: "Age-out exceptions",
    description: NO_TOUCH,
    kind: "list",
    category: SURVIVES,
  },
  // ---- the plugin · all sessions -----------------------------------------
  {
    key: "compress.permission",
    label: "Compress permission",
    description: "How the compress tool may run without an explicit approval.",
    kind: "choice",
    options: ["allow", "ask", "deny"],
    category: GLOBAL,
  },
  {
    key: "manual.enabled",
    label: "Manual by default",
    description: "Default mode for new sessions: the model compresses only after an explicit trigger. Manual mode holds back just the summarizing fold — lossless pruning can still run (see Auto strategies in manual).",
    kind: "boolean",
    category: GLOBAL,
  },
  {
    key: "manual.autoStrategies",
    label: "Auto strategies in manual",
    description: "Keep the lossless pruning passes (dedupe duplicate outputs, scrub failed inputs, age out old outputs) active in manual mode: they run with each compression you trigger and archive everything they remove — still retrievable. Off: a trigger folds only what it was asked to and touches nothing else.",
    kind: "boolean",
    category: GLOBAL,
  },
  {
    key: "commands.enabled",
    label: "Slash commands",
    description: "Register the /cz and /cz-compress commands (takes effect after a reload).",
    kind: "boolean",
    category: GLOBAL,
  },
  {
    key: "experimental.subagents",
    label: "Subagent sessions",
    description: "Enable context-zip inside subagent sessions and protect subagent transcripts.",
    kind: "boolean",
    category: GLOBAL,
  },
  {
    key: "scrubNarration",
    label: "Scrub fold narration",
    description: "Strip fold-status and decision narration sentences (like 'Compressed … into a summary block — context is back near target.' or 'Window is near the fold target … I'll continue') from visible replies. Explanatory prose and code quotes keep their bytes. On by default.",
    kind: "boolean",
    category: GLOBAL,
  },
  // ---- diagnostics --------------------------------------------------------
  {
    key: "debug",
    label: "Debug logging",
    description: "Write diagnostic logs under the context-zip log directory.",
    kind: "boolean",
    category: DIAG,
  },
  {
    key: "debugNotifications",
    label: "Debug notifications",
    description: "Notify about debugging events too, e.g. the output guard stripping a tool call the model wrote as text.",
    kind: "boolean",
    category: DIAG,
  },
  {
    key: "compress.echoSummaries",
    label: "Echo summaries",
    description: "Include produced summary text in detailed compression notifications.",
    kind: "boolean",
    category: DIAG,
  },
  {
    key: "compress.archiveDryRun",
    label: "Archive dry run",
    description: "Dry-run mode: log candidates for retrievable omission without changing the request view.",
    kind: "boolean",
    category: DIAG,
  },
]

export function settingRow(key: string): SettingRow | undefined {
  return SETTING_ROWS.find((row) => row.key === key)
}

function atKey(config: Config, key: string): unknown {
  let cur: unknown = config as unknown as Record<string, unknown>
  for (const part of key.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

export function settingValue(config: Config, key: string): string {
  const value = atKey(config, key)
  if (Array.isArray(value)) return value.map((v) => String(v)).join(", ")
  if (typeof value === "boolean") return value ? "true" : "false"
  return String(value ?? "")
}

/**
 * Turn prompt/picker text into the value written to the config file.
 * Empty text means "remove the key" (back to the schema default); the list
 * kind additionally accepts "none" for an explicit empty list.
 */
export function parseSettingInput(row: SettingRow, text: string): { value: unknown } | { error: string } {
  const trimmed = text.trim()
  if (trimmed.length === 0) return { value: undefined }
  switch (row.kind) {
    case "boolean": {
      const lower = trimmed.toLowerCase()
      if (["true", "on", "yes", "1"].includes(lower)) return { value: true }
      if (["false", "off", "no", "0"].includes(lower)) return { value: false }
      return { error: `Expected true or false, got "${trimmed}".` }
    }
    case "number": {
      const n = Number(trimmed)
      if (!Number.isFinite(n)) return { error: `Expected a number, got "${trimmed}".` }
      return { value: n }
    }
    case "choice": {
      const options = row.options ?? []
      const hit = options.find((o) => o.toLowerCase() === trimmed.toLowerCase())
      if (!hit) return { error: `Expected one of ${options.join(", ")}, got "${trimmed}".` }
      return { value: hit }
    }
    case "list": {
      if (trimmed.toLowerCase() === "none") return { value: [] }
      return { value: trimmed.split(",").map((s) => s.trim()).filter((s) => s.length > 0) }
    }
    case "string":
      return { value: trimmed }
  }
}

/** Wire rows for the TUI Settings submenu (strict contract: no undefined keys). */
export function settingsCatalog(config: Config): RpcSettingInfo[] {
  return SETTING_ROWS.map((row) => {
    const item: RpcSettingInfo = {
      key: row.key,
      label: row.label,
      description: row.description,
      kind: row.kind,
      value: settingValue(config, row.key),
      category: row.category,
    }
    if (row.options) item.options = [...row.options]
    return item
  })
}
