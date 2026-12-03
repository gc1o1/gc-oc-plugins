// Threshold knobs (nudge floor / nudge ceiling / min compression %) shared by
// the RPC handlers and the TUI settings dialog. Pure.

import type { Config, LimitValue } from "../config.js"

export type ThresholdKind = "nudgeFloor" | "nudgeCeiling" | "shrinkFloor"

const THRESHOLD_KINDS: ReadonlySet<string> = new Set(["nudgeFloor", "nudgeCeiling", "shrinkFloor"])

export function isThresholdKind(kind: string): kind is ThresholdKind {
  return THRESHOLD_KINDS.has(kind)
}

export function formatLimit(value: LimitValue | undefined): string {
  if (value === undefined) return "global"
  return typeof value === "number" ? String(value) : value
}

export type LimitInput = { kind: "value"; value: number | string } | { kind: "remove" }

/** "50000" → 50000, "50%" → "50%", "" → remove (per-model only), else null. */
export function parseLimitInput(text: string): LimitInput | null {
  const trimmed = text.trim()
  if (trimmed.length === 0) return { kind: "remove" }
  if (/^\d+$/.test(trimmed)) return { kind: "value", value: Number.parseInt(trimmed, 10) }
  if (/^\d+(?:\.\d+)?%$/.test(trimmed)) return { kind: "value", value: trimmed }
  return null
}

/** "25" → 25 (0-100, clamped), anything else → null. */
export function parseShrinkInput(text: string): number | null {
  const trimmed = text.trim()
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return null
  const value = Number.parseFloat(trimmed)
  return Math.min(100, Math.max(0, value))
}

/** Global key ["compress","nudgeFloor"], or the per-model record key. */
export function thresholdKeyPath(kind: ThresholdKind, model?: string): string[] {
  if (model && model.length > 0 && kind !== "shrinkFloor") {
    return ["compress", `${kind}ByModel`, model]
  }
  return ["compress", kind]
}

export interface RpcModelThreshold {
  model: string
  nudgeFloor: string
  nudgeCeiling: string
}

export interface ThresholdSummary {
  nudgeFloor: string
  nudgeCeiling: string
  shrinkFloor: string
  models: RpcModelThreshold[]
}

/** Everything the settings dialog shows, in display strings ("global" gaps). */
export function summarizeThresholds(config: Config): ThresholdSummary {
  const { nudgeFloorByModel, nudgeCeilingByModel, shrinkFloor } = config.compress
  const keys = [...new Set([...Object.keys(nudgeFloorByModel), ...Object.keys(nudgeCeilingByModel)])].sort()
  return {
    nudgeFloor: formatLimit(config.compress.nudgeFloor),
    nudgeCeiling: formatLimit(config.compress.nudgeCeiling),
    shrinkFloor: String(shrinkFloor),
    models: keys.map((model) => ({
      model,
      nudgeFloor: formatLimit(nudgeFloorByModel[model]),
      nudgeCeiling: formatLimit(nudgeCeilingByModel[model]),
    })),
  }
}
