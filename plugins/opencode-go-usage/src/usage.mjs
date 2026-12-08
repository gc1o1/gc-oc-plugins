// Pure data helpers for the Go usage panel. No credential is ever stored here
// and no response body is logged: a key is used only for the single request it
// authorises. The transport injection points make the whole module testable
// without network access.

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const GO_PROVIDER_ID = "opencode-go"
export const USAGE_URL = "https://opencode.ai/zen/go/v1/usage"
export const MODELS_URL = "https://opencode.ai/inference/go/v1/models"
// `/connect` stores the OpenCode sign-in as `opencode` (oauth); older setups
// and key-based installs use `opencode-go`. Both are valid Go credentials.
export const GO_INTEGRATION_IDS = [GO_PROVIDER_ID, "opencode"]

export const WINDOWS = ["rolling", "weekly", "monthly"]
export const WINDOW_LABELS = { rolling: "5h", weekly: "wk", monthly: "mo" }
// Go publishes a rolling window worth 20% of the monthly allowance, a weekly
// window worth 50%, and the monthly window itself. These fractions are only
// used to convert a shared-dollar cap into an exclusive-use estimate.
export const WINDOW_FRACTIONS = { rolling: 0.2, weekly: 0.5, monthly: 1 }
export const PLANS = ["go", "go-plus", "go-teams"]
export const REFERENCE_REQUEST = { inputTokens: 10_000, outputTokens: 2_000 }

export function clampPercent(value) {
  if (value == null || value === "") return null
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(100, n))
}

function toMillis(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

/** Normalise the Go usage response into the three windows the TUI renders. */
export function parseUsage(payload) {
  const root = payload?.usage ?? payload?.data?.usage ?? payload?.data ?? payload ?? {}
  const result = {}
  for (const key of WINDOWS) {
    const raw = root[key]
    if (!raw || typeof raw !== "object") continue
    result[key] = {
      percent: clampPercent(raw.percent ?? raw.percentage ?? raw.usedPercent),
      status: String(raw.status ?? "").trim(),
      resetsAt: toMillis(raw.resetsAt ?? raw.resetAt ?? raw.resets_at),
    }
  }
  return result
}

/**
 * Find the active Go credential in a `credential.list()` response. The host
 * stores OpenCode sign-ins as an `opencode` oauth credential; key-based Go
 * connections use `opencode-go`. Either access token is accepted as a Bearer
 * token by the Go usage endpoint. No value is retained or logged here.
 */
export function goKeyFromCredentials(entries) {
  const list = Array.isArray(entries) ? entries : Array.isArray(entries?.data) ? entries.data : []
  for (const entry of list) {
    const integration = entry?.integrationID ?? entry?.integration ?? entry?.providerID
    if (!GO_INTEGRATION_IDS.includes(integration)) continue
    if (entry.active === false) continue
    const value = entry?.value ?? entry?.credential ?? entry
    const type = value?.type
    if (type && type !== "key" && type !== "oauth") continue
    const key = type === "oauth"
      ? value?.access ?? value?.accessToken ?? value?.token
      : value?.key ?? value?.apiKey ?? value?.token ?? value?.value
    if (typeof key === "string" && key.trim()) return key.trim()
  }
  return ""
}

export function authFilePath(env = process.env, home = homedir()) {
  const base = typeof env?.XDG_DATA_HOME === "string" && env.XDG_DATA_HOME.trim()
    ? env.XDG_DATA_HOME.trim()
    : join(home, ".local", "share")
  return join(base, "opencode", "auth.json")
}

/**
 * Last-resort credential lookup in the auth file OpenCode writes on connect.
 * Covers both integration ids and the oauth access token shape. The credential
 * is returned to the caller and never logged.
 */
export function readGoKeyFromAuthFile(env = process.env, home = homedir()) {
  try {
    const path = authFilePath(env, home)
    if (!existsSync(path)) return ""
    const auth = JSON.parse(readFileSync(path, "utf8"))
    for (const integration of GO_INTEGRATION_IDS) {
      const value = auth?.[integration] ?? auth?.integrations?.[integration]
      const key = typeof value === "string"
        ? value
        : value?.key ?? value?.apiKey ?? (value?.type === "oauth" ? value?.access : undefined)
      if (typeof key === "string" && key.trim()) return key.trim()
    }
    return ""
  } catch {
    return ""
  }
}

/** Resolve the Go key from the host credential API, then the auth file. */
export async function resolveGoKey(context) {
  try {
    const list = context?.client?.credential?.list
    if (typeof list === "function") {
      const result = await list()
      const key = goKeyFromCredentials(result)
      if (key) return key
    }
  } catch {
    // A failed RPC is not fatal: the local auth file may still hold the key.
  }
  return readGoKeyFromAuthFile()
}

async function requestJson(url, { fetchImpl, signal, timeoutMs, headers }) {
  const fetcher = fetchImpl ?? globalThis.fetch
  if (typeof fetcher !== "function") throw new Error("fetch is unavailable")
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const relay = () => controller.abort()
  if (signal?.aborted) controller.abort()
  else if (signal && typeof signal.addEventListener === "function") signal.addEventListener("abort", relay, { once: true })
  try {
    const response = await fetcher(url, { headers, signal: controller.signal })
    if (!response?.ok) throw new Error(`HTTP ${response?.status ?? "error"}`)
    return await response.json()
  } finally {
    clearTimeout(timer)
    if (signal && typeof signal.removeEventListener === "function") signal.removeEventListener("abort", relay)
  }
}

/** Fetch the authenticated Go meters. `key` is used for this call only. */
export async function fetchUsage(key, { fetchImpl, signal, url = USAGE_URL, timeoutMs = 10000 } = {}) {
  if (typeof key !== "string" || !key.trim()) throw new Error("no Go credential")
  const payload = await requestJson(url, {
    fetchImpl,
    signal,
    timeoutMs,
    headers: { Authorization: `Bearer ${key.trim()}`, Accept: "application/json" },
  })
  return parseUsage(payload)
}

/** Fetch the public model catalogue (no credential involved). */
export async function fetchModels({ fetchImpl, signal, url = MODELS_URL, timeoutMs = 10000 } = {}) {
  const payload = await requestJson(url, { fetchImpl, signal, timeoutMs, headers: { Accept: "application/json" } })
  const list = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.models)
      ? payload.models
      : Array.isArray(payload)
        ? payload
        : []
  return list.filter((model) => model && typeof model === "object" && typeof model.id === "string")
}

export function formatPercent(percent) {
  const value = clampPercent(percent)
  return value == null ? "—" : `${Math.round(value)}%`
}

export function usageLevel(percent, status = "") {
  const text = String(status ?? "").toLowerCase()
  if (text.includes("limit") || text.includes("exhaust") || text.includes("pause")) return "limit"
  const value = clampPercent(percent)
  if (value == null) return "unknown"
  if (value >= 90) return "limit"
  if (value >= 75) return "high"
  if (value >= 50) return "mid"
  return "low"
}

export function barCells(percent, width = 5) {
  const value = clampPercent(percent)
  if (value == null) return "·".repeat(Math.max(1, width))
  const size = Math.max(1, Math.floor(width))
  const filled = Math.min(size, Math.round((value / 100) * size))
  return "█".repeat(filled) + "░".repeat(size - filled)
}

export function formatReset(resetsAt, now = Date.now()) {
  const millis = toMillis(resetsAt)
  if (millis == null) return "—"
  const minutes = Math.max(0, Math.round((millis - now) / 60000))
  if (minutes === 0) return "now"
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ${minutes % 60}m`
  return `${Math.floor(hours / 24)}d ${hours % 24}h`
}

export function formatUSD(value) {
  if (value == null || value === "") return "free"
  const n = Number(value)
  if (!Number.isFinite(n)) return "free"
  return `$${n.toFixed(n < 10 ? 2 : 0)}`
}

/** Tighter dollar format for the per-window cells in the full-screen view. */
export function formatUSDCompact(value) {
  if (value == null || value === "") return "free"
  const n = Number(value)
  if (!Number.isFinite(n)) return "free"
  return `$${n.toFixed(n < 10 ? 1 : 0)}`
}

/** `$2.1/14%` style cell: spent estimate plus the shared allowance percent. */
export function formatUsageCell(used, percent) {
  if (used == null || percent == null) return "—"
  return `${formatUSDCompact(used)}/${formatPercent(percent)}`
}

export function estimateRequestsPerMonth(cap, inputPrice, outputPrice, ref = REFERENCE_REQUEST) {
  const budget = Number(cap)
  if (!Number.isFinite(budget) || budget <= 0) return null
  const inPrice = Number(inputPrice)
  const outPrice = Number(outputPrice)
  if (!Number.isFinite(inPrice) || !Number.isFinite(outPrice)) return null
  const perRequest = (ref.inputTokens / 1_000_000) * inPrice + (ref.outputTokens / 1_000_000) * outPrice
  if (!Number.isFinite(perRequest) || perRequest <= 0) return null
  return budget / perRequest
}

/**
 * Rank catalogue rows by estimated requests per month, most first. Rows with
 * no meaningful estimate (free or unpriced) go last; ties are alphabetical.
 */
export function compareCatalogRows(a, b) {
  const ar = Number.isFinite(a?.requests) ? a.requests : null
  const br = Number.isFinite(b?.requests) ? b.requests : null
  if (ar == null && br == null) return String(a?.name ?? "").localeCompare(String(b?.name ?? ""))
  if (ar == null) return 1
  if (br == null) return -1
  if (ar !== br) return br - ar
  return String(a?.name ?? "").localeCompare(String(b?.name ?? ""))
}

export function formatCount(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return "—"
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`
  return String(Math.round(n))
}

export function sidebarLines(usage) {
  return WINDOWS.map((key) => {
    const meter = usage?.[key]
    const percent = meter?.percent
    return {
      key,
      level: usageLevel(percent, meter?.status),
      text: `${WINDOW_LABELS[key].padEnd(3)} ${formatPercent(percent)} ${barCells(percent)}`,
    }
  })
}

/** One-row sidebar summary, e.g. `5h:1% wk:9.5% mo:12%`. */
export function compactUsageLine(usage) {
  return WINDOWS.map((key) => `${WINDOW_LABELS[key]}:${compactPercent(usage?.[key]?.percent)}`).join(" ")
}

/**
 * Sidebar percentages below 10% show up to two decimals, but trailing zeros are
 * trimmed. The API reports whole percentages, so a value of 2 is shown as `2%`,
 * not the misleading `2.00%`; fractional values are kept if the API ever sends
 * them. Values at 10% and above stay whole, as before.
 */
export function compactPercent(percent) {
  const value = clampPercent(percent)
  if (value == null) return "—"
  if (value >= 10) return `${Math.round(value)}%`
  return `${Number(value.toFixed(2))}%`
}

/** Turn the public catalogue into full-screen rows for the selected plan. */
export function buildModelRows(models, plan = "go", usage = {}) {
  const list = Array.isArray(models) ? models : []
  const rows = list.map((model) => {
    const raw = model?.go?.monthly_usage?.[plan]
    const cap = Number(raw)
    const free = raw == null || raw === "" || !Number.isFinite(cap)
    const percent = (window) => (free ? null : usage?.[window]?.percent ?? null)
    const spent = (window) => {
      const value = percent(window)
      if (free || value == null) return null
      return cap * WINDOW_FRACTIONS[window] * value / 100
    }
    const left = (window) => {
      const value = percent(window)
      if (free || value == null) return null
      return cap * WINDOW_FRACTIONS[window] * (100 - value) / 100
    }
    const text = model?.cost?.text ?? {}
    const go = model?.go ?? {}
    return {
      id: String(model?.id ?? ""),
      name: String(model?.name ?? model?.id ?? "model"),
      type: String(model?.type ?? "chat"),
      cap: free ? null : cap,
      free,
      used5h: spent("rolling"),
      usedWeek: spent("weekly"),
      usedMonth: spent("monthly"),
      pct5h: percent("rolling"),
      pctWeek: percent("weekly"),
      pctMonth: percent("monthly"),
      left5h: left("rolling"),
      leftWeek: left("weekly"),
      leftMonth: left("monthly"),
      inputPrice: Number.isFinite(Number(text?.input?.price)) ? Number(text.input.price) : null,
      outputPrice: Number.isFinite(Number(text?.output?.price)) ? Number(text.output.price) : null,
      cacheReadPrice: Number.isFinite(Number(text?.input?.cache?.read)) ? Number(text.input.cache.read) : null,
      training: go.training === true,
      zdr: go.zdr === true,
      limitedRegions: go.limited_regions === true,
      featured: go.featured === true,
    }
  })
  // Free models have no dollar cap; list them last. Within paid models the
  // tightest cap first makes the most restrictive models easy to spot.
  rows.sort((a, b) => {
    if (a.free !== b.free) return a.free ? 1 : -1
    if (!a.free && !b.free && a.cap !== b.cap) return a.cap - b.cap
    return a.name.localeCompare(b.name)
  })
  return rows
}

export function modelFlags(row) {
  const flags = []
  if (row?.training) flags.push("trains")
  if (row?.zdr) flags.push("zdr")
  if (row?.limitedRegions) flags.push("limited regions")
  if (row?.featured) flags.push("featured")
  return flags.join(",")
}

/** Error text for the UI: keys and bearer tokens are redacted, never shown. */
export function safeError(error, key = "") {
  let message = String(error?.message ?? error ?? "unknown error")
  if (key) message = message.split(key).join("[redacted]")
  return message.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").slice(0, 160)
}
