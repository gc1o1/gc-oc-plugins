// Database-wide descriptive statistics. Read-only; no history files or model calls.
import { buildStatsModel, messageID, parseMessageCost, plotEntries } from "./shared.js"

export const METRICS = [
  ["cost", "Cost ($)"], ["durationSec", "Duration (s)"],
  ["context", "Context (tokens)"], ["tin", "Input (tokens)"],
  ["tout", "Output (tokens)"], ["tps", "Output tokens/s"],
  ["hit", "Cache hit (%)"],
]
const TASK_METRICS = [...METRICS, ["requestCount", "Requests/task"]]

// Welford's population standard deviation; exact, linearly interpolated quantiles.
export function describe(values) {
  const xs = values.filter((x) => typeof x === "number" && Number.isFinite(x))
  let mean = 0, m2 = 0, n = 0, sum = 0
  for (const x of xs) {
    n++; sum += x
    const delta = x - mean
    mean += delta / n
    m2 += delta * (x - mean)
  }
  xs.sort((a, b) => a - b)
  const quantile = (p) => {
    if (!n) return null
    const i = (n - 1) * p, lo = Math.floor(i), hi = Math.ceil(i)
    return xs[lo] + (xs[hi] - xs[lo]) * (i - lo)
  }
  return { n, sum, mean: n ? mean : null, sd: n ? Math.sqrt(Math.max(0, m2 / n)) : null,
    median: quantile(0.5), p90: quantile(0.9) }
}

const EMPTY_CATALOG = { byKey: new Map(), byID: new Map() }

/** Index a model catalog (GET /api/model) by provider+id and bare id. `id`
 *  is the selectable name (possibly an alias) and `modelID` the underlying
 *  model; `settings.effort` is the alias's configured default effort. */
export function indexModelCatalog(catalog) {
  const byKey = new Map(), byID = new Map(), ambiguous = new Set()
  for (const row of Array.isArray(catalog) ? catalog : []) {
    if (!row || typeof row !== "object") continue
    const id = typeof row.id === "string" && row.id ? row.id : null
    const modelID = typeof row.modelID === "string" && row.modelID ? row.modelID : id
    if (!id || !modelID) continue
    const providerID = typeof row.providerID === "string" && row.providerID ? row.providerID : null
    const effort = typeof row.settings?.effort === "string" && row.settings.effort.trim()
      ? row.settings.effort.trim() : null
    const entry = { id, modelID, providerID, effort }
    if (providerID) byKey.set(`${providerID}/${id}`, entry)
    const previous = byID.get(id)
    if (previous && previous.modelID !== modelID) ambiguous.add(id)
    else byID.set(id, entry)
  }
  for (const id of ambiguous) byID.delete(id)
  return { byKey, byID }
}

// One report bin: provider/actual model · effective effort.  An explicit
// message variant wins; "default" falls back to the alias's configured effort.
function modelBin(r, provider, catalog) {
  const entry = (provider ? catalog.byKey.get(`${provider}/${r.model}`) : null)
    ?? catalog.byID.get(r.model)
  const actual = entry?.modelID ?? r.model
  const explicit = r.effort && r.effort !== "default" ? r.effort : null
  const effort = explicit ?? entry?.effort ?? "default"
  return { model: `${provider ? `${provider}/` : ""}${actual} · ${effort}`,
    effort, modelResolved: Boolean(entry) }
}

export function reportEntries(messages, catalog) {
  const byID = new Map(messages.map((m) => [messageID(m), m]))
  const model = buildStatsModel(messages)
  const index = catalog?.byKey ? catalog : indexModelCatalog(catalog)
  const requests = model.requests.map((r) => {
    const msg = byID.get(r.id), info = msg?.info ?? msg
    const tokens = info?.tokens
    const ref = info?.model
    const provider = info?.providerID ?? ref?.providerID
    return { ...r, ...modelBin(r, provider, index),
      cost: parseMessageCost(info?.cost),
      tin: tokens ? r.usage.prompt : null,
      tout: tokens ? r.usage.output + r.usage.reasoning : null,
    }
  })
  const groups = new Map()
  for (const r of requests) {
    if (!groups.has(r.task)) groups.set(r.task, [])
    groups.get(r.task).push(r)
  }
  const strictSum = (rs, key) => rs.every((r) => Number.isFinite(r[key]))
    ? rs.reduce((a, r) => a + r[key], 0) : null
  const tasks = plotEntries({ requests }, "tasks").map((t) => {
    const rs = groups.get(t.task)
    const models = new Set(rs.map((r) => r.model))
    return { ...t, model: models.size === 1 ? rs[0].model : "[mixed models]",
      cost: strictSum(rs, "cost"),
      durationSec: t.live ? null : strictSum(rs, "durationSec"),
      tin: strictSum(rs, "tin"), tout: strictSum(rs, "tout"),
    }
  })
  return { requests, tasks }
}

export function aggregateReport(entries) {
  const summarize = (rows, metrics) => ({ count: rows.length,
    metrics: Object.fromEntries(metrics.map(([key]) => [key, describe(rows.map((r) => r[key]))])) })
  const section = (rows, metrics) => {
    const models = new Map()
    for (const r of rows) {
      if (!models.has(r.model)) models.set(r.model, [])
      models.get(r.model).push(r)
    }
    return { overall: summarize(rows, metrics), byModel: [...models].sort(([a], [b]) => a.localeCompare(b))
      .map(([model, rs]) => ({ model, ...summarize(rs, metrics) })) }
  }
  return { requests: section(entries.requests, METRICS), tasks: section(entries.tasks, TASK_METRICS) }
}

// The generated client exposes the full projected timeline, including records
// before compaction; ctx.session.context would silently omit those records.
export async function scanReport(client, { signal, progress = () => {} } = {}) {
  if (typeof client.message?.list !== "function") {
    throw new Error("Full-message API unavailable: expected client.message.list")
  }
  const check = () => { if (signal?.aborted) throw new Error("Scan cancelled") }
  // Alias resolution is best-effort: an older server or a failed catalog call
  // still reports the recorded ids instead of abandoning the scan.
  let catalog = EMPTY_CATALOG, catalogState = "unavailable"
  if (typeof client.model?.list === "function") {
    try {
      check()
      const res = await client.model.list({})
      check()
      const body = res?.data ?? res
      const rows = Array.isArray(body) ? body : body?.data
      if (!Array.isArray(rows)) throw new Error("Invalid model list response")
      catalog = indexModelCatalog(rows)
      catalogState = "ok"
    } catch {
      check()
    }
  }
  const pageList = async (call, base, each) => {
    let cursor
    const cursors = new Set()
    for (let page = 0; page < 10000; page++) {
      check()
      const res = await call({ ...base, limit: 100, ...(cursor ? { cursor } : { order: "asc" }) })
      check()
      const body = res?.data ?? res
      if (!Array.isArray(body)) throw new Error("Invalid list response")
      await each(body)
      const next = res?.cursor?.next
      if (!next) return
      if (!body.length || cursors.has(next)) throw new Error("Pagination did not advance")
      cursors.add(next); cursor = next
    }
    throw new Error("Scan page limit reached")
  }
  const sessions = new Map()
  await pageList((args) => client.session.list(args), {}, (rows) => {
    for (const s of rows) if (s?.id) sessions.set(s.id, s)
    progress(`Listing sessions: ${sessions.size}`)
  })
  const entries = { requests: [], tasks: [] }
  let scanned = 0, failed = 0, empty = 0, duplicates = 0, messages = 0
  let resolved = 0, unresolved = 0
  const errors = []
  const seen = new Set()
  for (const sessionID of sessions.keys()) {
    check()
    try {
      const rows = [], local = new Set()
      await pageList((args) => client.message.list(args), { sessionID }, (batch) => {
        for (const m of batch) {
          const id = messageID(m)
          if (id && local.has(id)) continue
          if (id) local.add(id)
          rows.push(m)
        }
      })
      const data = reportEntries(rows, catalog)
      // A fork can project inherited assistant IDs. Count each request once;
      // exclude overlapping tasks rather than misattribute a partial task.
      const duplicate = new Set(data.requests.filter((r) => r.id && seen.has(r.id)).map((r) => r.task))
      duplicates += data.requests.filter((r) => r.id && seen.has(r.id)).length
      entries.tasks.push(...data.tasks.filter((t) => !duplicate.has(t.task)))
      for (const r of data.requests) {
        if (r.id && seen.has(r.id)) continue
        entries.requests.push(r)
        if (catalogState === "ok") {
          if (r.modelResolved) resolved++
          else unresolved++
        }
        if (r.id) seen.add(r.id)
      }
      messages += rows.length
      if (!data.requests.length) empty++
      scanned++
    } catch (e) {
      check()
      failed++
      // Bounded diagnostics: show the reason, not conversation content or IDs.
      const reason = String(e?.message ?? e).replace(/[\r\n]/g, " ").slice(0, 200)
      if (errors.length < 3 && !errors.includes(reason)) errors.push(reason)
    }
    progress(`Scanning sessions: ${scanned + failed}/${sessions.size} · ${failed} failed`)
  }
  check()
  return { ...aggregateReport(entries), generatedAt: Date.now(), coverage: {
    sessions: sessions.size, scanned, failed, empty, duplicates, messages, errors,
    live: entries.requests.filter((r) => r.live).length,
    catalog: catalogState, resolved, unresolved,
  } }
}

export function renderReport(report, width = Infinity, sort = { column: "model", descending: false }) {
  const rows = []
  const add = (text = "", tone = "muted") => rows.push({ text, tone })
  const c = report.coverage
  add("ALL SESSIONS · requests and tasks", "title")
  add(`Snapshot ${new Date(report.generatedAt).toLocaleString()} · connected server; all projects`)
  add(`Sessions: ${c.scanned}/${c.sessions} scanned · ${c.failed} failed · ${c.empty} without requests`)
  add(`Messages: ${c.messages} · live requests: ${c.live} · duplicate requests skipped: ${c.duplicates}`)
  if (c.catalog === "ok" && c.unresolved)
    add(`Model catalog: ${c.resolved} requests resolved through it · ${c.unresolved} used ids absent from the current catalog (shown as recorded).`)
  else if (c.catalog && c.catalog !== "ok")
    add("Model catalog unavailable; models are shown as recorded and aliases are not resolved.")
  for (const reason of c.errors ?? []) add(`Scan error: ${reason}`, "error")
  add("Full retained message timelines, including pre-compaction history; not an atomic snapshot.")
  add("Deleted/unrecorded history and auxiliary title/generate calls are not included.")
  add("Each subagent session counted once. Fork-overlapping tasks excluded; requests deduplicated by ID.")
  add("SD = population standard deviation. n = known values; missing values are not zero.")
  add("Task cost/time/tokens sum requests; context = last; speed/cache = mean of known request rates.")
  add("Task duration requires ALL requests timed and finished; not prompt-to-prompt elapsed time.")
  add("Each bin is provider/actual model · effort. Mixed model+effort tasks have their own bin.")
  add("Effort is the message variant; default uses the alias's configured effort when known.")
  add("Input includes cache; output includes reasoning.")
  const fmt = (x, metric) => x == null ? "—"
    : ["context", "tin", "tout"].includes(metric) && Math.abs(x) >= 1000
      ? `${(x / 1000).toFixed(1)}k`
      : x.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 6 })
  const columns = [
    ["Tasks", "tasks", "count", 0], ["Reqs", "requests", "count", 0],
    ["$/task", "tasks", "cost", -1], ["$/request", "requests", "cost", -1],
    ["sec/task", "tasks", "durationSec", -1], ["sec/request", "requests", "durationSec", -1],
    ["context/req", "requests", "context", 0], ["input/req", "requests", "tin", 0],
    ["output/req", "requests", "tout", 0], ["tok/sec", "requests", "tps", 1],
    ["cache hit %", "requests", "hit", 1],
  ]
  const names = [...new Set([...report.requests.byModel, ...report.tasks.byModel].map((g) => g.model))]
    .sort((a, b) => a.localeCompare(b))
  const comparison = names.map((name) => ({ name, values: columns.map(([, key, metric]) =>
    metric === "count" ? report[key].byModel.find((g) => g.model === name)?.count ?? 0
      : report[key].byModel.find((g) => g.model === name)?.metrics[metric]?.mean ?? null) }))
  const extrema = columns.map(([, , , direction], i) => {
    const values = comparison.filter((r) => r.name !== "[mixed models]")
      .map((r) => r.values[i]).filter(Number.isFinite)
    return direction && values.length > 1 && Math.min(...values) !== Math.max(...values)
      ? { best: direction > 0 ? Math.max(...values) : Math.min(...values),
          worst: direction > 0 ? Math.min(...values) : Math.max(...values) } : null
  })
  comparison.sort((a, b) => {
    const direction = sort.descending ? -1 : 1
    if (sort.column === "model") return direction * a.name.localeCompare(b.name)
    const av = a.values[sort.column], bv = b.values[sort.column]
    if (!Number.isFinite(av)) return Number.isFinite(bv) ? 1 : a.name.localeCompare(b.name)
    if (!Number.isFinite(bv)) return -1
    return direction * (av - bv) || a.name.localeCompare(b.name)
  })
  add(); add("MODEL + EFFORT COMPARISON · means", "title")
  add("Click a column header to sort; click again to reverse. ALL MODELS stays last; missing values sort last.")
  add("Green = best; red = worst (ties included). Lower cost/time; higher speed/cache hit. Token sizes unranked.")
  add("Mixed model+effort tasks are separate and unranked. ALL MODELS pools all bins, not bin means.")
  // Split columns into readable blocks on narrow panels; never hide metrics.
  const nameWidth = Math.max("Model · effort".length, ...names.map((name) => name.length))
  const cellWidth = 14
  const perBlock = Math.max(1, Math.min(columns.length, Math.floor((width - nameWidth) / cellWidth)))
  for (let start = 0; start < columns.length; start += perBlock) {
    const subset = columns.slice(start, start + perBlock)
    const label = (text, column) => text + (sort.column === column ? sort.descending ? " ↓" : " ↑" : "")
    rows.push({ text: label("Model · effort", "model").padEnd(nameWidth)
      + subset.map(([text], j) => label(text, start + j).padStart(cellWidth)).join(""), tone: "title",
      sortHeaders: [{ from: 0, to: nameWidth, column: "model" },
        ...subset.map((_, j) => ({ from: nameWidth + j * cellWidth, to: nameWidth + (j + 1) * cellWidth, column: start + j }))] })
    const pooled = { name: "ALL MODELS", values: columns.map(([, key, metric]) =>
      metric === "count" ? report[key].overall.count : report[key].overall.metrics[metric].mean) }
    for (const row of [...comparison, pooled]) {
      const parts = [{ text: row.name.padEnd(nameWidth), tone: row === pooled ? "title" : "muted" }]
      for (let j = 0; j < subset.length; j++) {
        const i = start + j, value = row.values[i], range = extrema[i]
        const rank = row !== pooled && row.name !== "[mixed models]" && Number.isFinite(value) && range
        parts.push({ text: fmt(value, columns[i][2]).padStart(cellWidth), tone: rank && value === range.best ? "ok"
          : rank && value === range.worst ? "error" : row === pooled ? "title" : "muted" })
      }
      rows.push({ text: parts.map((p) => p.text).join(""), tone: "muted", parts })
    }
    add()
  }
  const table = (group, key) => {
    if (!group) return [{ text: `No ${key} in this model+effort bin`, tone: "muted" }]
    const lines = [{ text: `${group.count} ${key}`, tone: "title" },
      { text: "Metric                   n          Mean            SD        Median           P90", tone: "muted" }]
    for (const [metric, name] of key === "tasks" ? TASK_METRICS : METRICS) {
      const s = group.metrics[metric]
      lines.push({ text: `${name.padEnd(21)} ${String(s.n).padStart(5)} ${[s.mean, s.sd, s.median, s.p90].map((v) => fmt(v, metric).padStart(13)).join(" ")}`, tone: "muted" })
    }
    // Keep totals aligned even though only tasks have Requests/task.
    if (key === "requests") lines.push({ text: "", tone: "muted" })
    lines.push({ text: `Known cost total: $${fmt(group.metrics.cost.sum)}`, tone: "muted" })
    return lines
  }
  const bins = [
    ["ALL MODELS", report.requests.overall, report.tasks.overall],
    ...[...new Set([...report.requests.byModel, ...report.tasks.byModel].map((g) => g.model))]
      .sort((a, b) => a.localeCompare(b))
      .map((name) => [name, report.requests.byModel.find((g) => g.model === name), report.tasks.byModel.find((g) => g.model === name)]),
  ].map(([name, requests, tasks]) => ({ name, left: table(requests, "requests"), right: table(tasks, "tasks") }))
  const columnWidth = Math.max(82, ...bins.flatMap((bin) => [...bin.left, ...bin.right].map((r) => r.text.length)))
  if (width >= columnWidth * 2 + 3) {
    add(); add("REQUESTS".padEnd(columnWidth) + " │ TASKS", "title")
    for (const bin of bins) {
      add(); add(bin.name, "title")
      for (let i = 0; i < Math.max(bin.left.length, bin.right.length); i++) {
        const left = bin.left[i], right = bin.right[i]
        add((left?.text ?? "").padEnd(columnWidth) + " │ " + (right?.text ?? ""),
          left?.tone === "title" || right?.tone === "title" ? "title" : "muted")
      }
    }
  } else for (const [key, label] of [["requests", "REQUESTS"], ["tasks", "TASKS"]]) {
    const section = report[key]
    add(); add(`${label} · ${section.overall.count}`, "title")
    for (const group of [{ model: "ALL MODELS", ...section.overall }, ...section.byModel]) {
      add(); add(`${group.model} · ${group.count} ${key}`, "title")
      add("Metric                   n          Mean            SD        Median           P90")
      for (const [metric, name] of key === "tasks" ? TASK_METRICS : METRICS) {
        const s = group.metrics[metric]
        add(`${name.padEnd(21)} ${String(s.n).padStart(5)} ${[s.mean, s.sd, s.median, s.p90].map((v) => fmt(v, metric).padStart(13)).join(" ")}`)
      }
      add(`Known cost total: $${fmt(group.metrics.cost.sum)}`)
    }
  }
  if (c.failed) add("WARNING: unreadable sessions omitted. Press r to retry the scan.", "error")
  return rows
}
