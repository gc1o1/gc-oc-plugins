/**
 * Actual per-model spend, derived from local session summaries.
 *
 * The Go usage API exposes only shared allowance percentages. This module
 * reads the cost/model/time fields that the host already keeps locally and
 * buckets them into the same three windows. Nothing here is uploaded, and no
 * credential or personal information is involved.
 */

export const GO_PROVIDER_IDS = new Set(["opencode-go"])

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

export function windowStarts(now = Date.now()) {
  const weekly = new Date(now)
  const weeklyDay = (weekly.getUTCDay() + 6) % 7
  weekly.setUTCDate(weekly.getUTCDate() - weeklyDay)
  weekly.setUTCHours(0, 0, 0, 0)

  const monthlyDate = new Date(now)
  const monthly = Date.UTC(monthlyDate.getUTCFullYear(), monthlyDate.getUTCMonth(), 1)

  return {
    rolling: now - 5 * HOUR,
    weekly: weekly.getTime(),
    monthly,
  }
}

/** Keep only the fields needed for aggregation, never titles or session IDs. */
export function toSpendRecords(sessions) {
  const list = Array.isArray(sessions) ? sessions : sessions?.data
  if (!Array.isArray(list)) return []
  const records = []
  for (const session of list) {
    if (!session || typeof session !== "object") continue
    const model = session.model ?? {}
    const modelID = typeof model.id === "string" ? model.id : ""
    const providerID = typeof model.providerID === "string" ? model.providerID : ""
    const cost = Number(session.cost)
    const time = Number(session.time?.created ?? session.time?.updated ?? session.time?.idle ?? 0)
    if (!modelID || !Number.isFinite(cost) || !Number.isFinite(time) || time <= 0) continue
    const t = session.tokens ?? {}
    const cache = t.cache ?? {}
    const tokens = ["input", "output", "reasoning", "read", "write"].reduce((sum, key) => {
      const value = key === "read" || key === "write" ? cache[key] : t[key]
      const number = Number(value)
      return Number.isFinite(number) ? sum + number : sum
    }, 0)
    records.push({ modelID, providerID, cost, time, tokens })
  }
  return records
}

/**
 * Bucket records into rolling/weekly/monthly spend and session counts.
 * `knownIDs` optionally restricts the result to models in the Go catalogue.
 */
export function aggregateSpend(records, now = Date.now(), knownIDs = null) {
  const starts = windowStarts(now)
  const buckets = {
    rolling: { spend: new Map(), tokens: new Map(), count: new Map() },
    weekly: { spend: new Map(), tokens: new Map(), count: new Map() },
    monthly: { spend: new Map(), tokens: new Map(), count: new Map() },
  }

  for (const record of records) {
    if (!record || typeof record.modelID !== "string") continue
    const isGo = GO_PROVIDER_IDS.has(record.providerID)
    if (record.providerID && !isGo) continue
    if (!isGo && knownIDs && !knownIDs.has(record.modelID)) continue
    if (!isGo && !knownIDs) continue
    const cost = Number(record.cost) || 0
    const time = Number(record.time) || 0
    for (const window of Object.keys(buckets)) {
      if (time < starts[window] || time > now) continue
      const bucket = buckets[window]
      const tokens = Number(record.tokens) || 0
      bucket.spend.set(record.modelID, (bucket.spend.get(record.modelID) ?? 0) + cost)
      bucket.tokens.set(record.modelID, (bucket.tokens.get(record.modelID) ?? 0) + tokens)
      bucket.count.set(record.modelID, (bucket.count.get(record.modelID) ?? 0) + 1)
    }
  }
  return buckets
}

/**
 * Build table rows from actual local spend. Only models with recorded activity
 * are included, so the table never implies spend in unused models.
 */
export function buildActualModelRows(records, models = [], now = Date.now()) {
  const catalogue = Array.isArray(models) ? models : []
  const byID = new Map()
  for (const model of catalogue) {
    if (model?.id && !byID.has(model.id)) byID.set(model.id, model)
  }
  const buckets = aggregateSpend(records, now, byID.size ? byID : null)
  const ids = new Set()
  for (const window of Object.keys(buckets)) {
    for (const id of buckets[window].count.keys()) ids.add(id)
  }

  const rows = []
  for (const id of ids) {
    const model = byID.get(id)
    const value = (window, field) => buckets[window][field].get(id) ?? 0
    if (
      !value("rolling", "count") &&
      !value("weekly", "count") &&
      !value("monthly", "count")
    ) {
      continue
    }
    rows.push({
      id,
      name: model?.name || id,
      spent5h: value("rolling", "spend"),
      spentWeek: value("weekly", "spend"),
      spentMonth: value("monthly", "spend"),
      tokens5h: value("rolling", "tokens"),
      tokensWeek: value("weekly", "tokens"),
      tokensMonth: value("monthly", "tokens"),
      runs5h: value("rolling", "count"),
      runsWeek: value("weekly", "count"),
      runsMonth: value("monthly", "count"),
      cap: model?.go?.monthly_usage?.go ?? null,
      flags: modelFlags(model),
    })
  }

  const total = (row) => row.spentMonth + row.spentWeek + row.spent5h
  rows.sort((a, b) => total(b) - total(a) || a.name.localeCompare(b.name))
  return rows
}

export function modelFlags(model) {
  if (!model?.go) return ""
  const flags = []
  if (model.go.training) flags.push("training")
  if (model.go.zdr) flags.push("zdr")
  if (model.go.featured) flags.push("featured")
  if (model.go.limited_regions) flags.push("limited regions")
  return flags.join(", ")
}

/** Costs below one cent are shown in cents, e.g. `0.72¢`. */
export function formatCost(value) {
  const n = Number(value) || 0
  if (Math.abs(n) < 0.01 && n !== 0) return `${(n * 100).toFixed(2)}¢`
  return `$${n.toFixed(2)}`
}

/** Compact token count, e.g. `845`, `12.4k` or `1.2M`. */
export function formatTokens(value) {
  const n = Number(value) || 0
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

/**
 * A window cell: `—` for no activity, otherwise actual cost when recorded,
 * otherwise the recorded token count. Go subscription sessions have no local
 * dollar cost, so token counts are the meaningful usage signal there.
 */
export function spendCell(spent, runs, tokens = 0) {
  if (!runs) return "—"
  const cost = Number(spent) || 0
  const count = Number(tokens) || 0
  if (cost > 0) return formatCost(cost)
  if (count > 0) return `${formatTokens(count)} tok`
  return "0"
}

export const ACTUAL_WINDOWS = ["rolling", "weekly", "monthly"]
export const ACTUAL_LABELS = { rolling: "5h $", weekly: "wk $", monthly: "mo $" }
export const DAY_MS = DAY
