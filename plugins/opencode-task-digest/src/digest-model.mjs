// Pure model/effort picker helpers for opencode-task-digest. The view's `m`
// key shows a native two-step select: the model, then its reasoning effort.
//
// The digest calls the provider DIRECTLY (src/digest-llm.mjs), so a model may
// be listed by the host and still be unusable here: no baseURL, an
// unsupported provider transport, or a reference the resolver does not map
// back to the same provider/model key. Such a pick would silently fall back
// to the server default model, so the picker offers only candidates whose
// reference resolves to the SAME providerID/modelID. A config alias key
// resolves to itself here: the alias is the selectable key, and its gateway
// name is resolved later by the request builder.
//
// No TUI or runtime imports: tests exercise every helper without a host.

import { parseModelReference, resolveDirectModel } from "./digest-llm.mjs"
import { DIGEST_EFFORT_NAMES } from "./options.mjs"

// The effort charset is the ref parser's suffix rule in src/digest-llm.mjs:
// a variant outside it would compose into a string parseModelReference reads
// as a bare model name, so the picker must not offer it.
export const DIGEST_EFFORT_RE = /^[a-z0-9_-]+$/i

/** The model key already pinned on a select row (or read from a parsed ref);
 *  `id` is accepted too for scheduler-style {id} refs. */
function rowModelID(model) {
  return String(model?.modelID || model?.id || "").trim()
}

/** The selectable provider id, trimmed; empty when the entry has none. */
function rowProviderID(model) {
  return String(model?.providerID ?? "").trim()
}

function foldCompare(a, b) {
  const x = String(a ?? "").toLowerCase()
  const y = String(b ?? "").toLowerCase()
  return x < y ? -1 : x > y ? 1 : 0
}

/** True when "provider/model" resolves through the direct client to exactly
 *  that provider and model key. Anything else (unknown model, missing
 *  baseURL, unsupported transport, or a fallback to the server default) is
 *  unsafe to offer: the saved pin would be ignored at request time. */
function callableReference(pc, providerID, modelID) {
  const ref = `${providerID}/${modelID}`
  const resolved = resolveDirectModel(pc, [ref])
  return resolved?.model?.providerID === providerID && resolved?.model?.modelID === modelID
}

/** The selectable key for one catalog entry. A host catalog may carry BOTH
 *  `modelID` and `id`, in either role: the provider config builder indexes
 *  `pc.provider[pid].models[m.id]`, so `id` can be the selectable alias key
 *  while `modelID` is the gateway/wire name. Try both (trimmed, non-empty,
 *  deduped) and keep the first that resolves to exactly that provider/model
 *  key; a ref that resolves elsewhere is never safe to offer. */
function selectableModelID(pc, providerID, entry) {
  const candidates = []
  for (const value of [entry?.modelID, entry?.id]) {
    const key = String(value ?? "").trim()
    if (key && !candidates.includes(key)) candidates.push(key)
  }
  return candidates.find((key) => callableReference(pc, providerID, key)) ?? null
}

/** One select row, or null when the catalog record is not callable. */
function rowForCatalogEntry(pc, entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null
  if (entry.enabled === false) return null
  const providerID = rowProviderID(entry)
  if (!providerID) return null
  const modelID = selectableModelID(pc, providerID, entry)
  if (!modelID) return null
  const name = typeof entry.name === "string" ? entry.name.trim() : ""
  return {
    providerID,
    modelID,
    title: name || modelID,
    // Keep the catalog record for variants, but pin the selectable key so an
    // alias can never be replaced by its gateway model id.
    model: {
      ...entry,
      providerID,
      modelID,
      variants: Array.isArray(entry.variants) ? entry.variants : [],
    },
  }
}

/** Fallback rows from the provider catalog the direct client already holds
 *  (pc.provider[*].models keys). Titles are the model ids: this source has no
 *  display names and no named effort variants. */
function rowsFromProviderConfig(pc) {
  const rows = []
  const providers = pc?.provider && typeof pc.provider === "object" ? pc.provider : {}
  for (const [providerID, provider] of Object.entries(providers)) {
    const models = provider?.models && typeof provider.models === "object" ? provider.models : {}
    for (const modelID of Object.keys(models)) {
      const pid = String(providerID ?? "").trim()
      const mid = String(modelID ?? "").trim()
      if (!pid || !mid) continue
      if (!callableReference(pc, pid, mid)) continue
      rows.push({ providerID: pid, modelID: mid, title: mid, model: { providerID: pid, modelID: mid, variants: [] } })
    }
  }
  return rows
}

/** Build the model select's options from the host location catalog, falling
 *  back to the provider catalog when that catalog is absent or empty.
 *  `value` is the stable string index into the returned array, so a filtered
 *  native select hands the same value back for lookup. Rows are sorted by
 *  provider, then title, then model id (case-insensitive) and deduplicated. */
export function digestModelRows(pc, catalog) {
  const source = Array.isArray(catalog) && catalog.length
    ? catalog.map((entry) => rowForCatalogEntry(pc, entry))
    : rowsFromProviderConfig(pc)
  const list = source.filter(Boolean)
  list.sort((a, b) =>
    foldCompare(a.providerID, b.providerID) ||
    foldCompare(a.title, b.title) ||
    foldCompare(a.modelID, b.modelID),
  )
  const seen = new Set()
  const rows = []
  for (const row of list) {
    const key = `${row.providerID}/${row.modelID}`
    if (seen.has(key)) continue
    seen.add(key)
    rows.push({
      value: String(rows.length),
      title: row.title,
      description: `${row.providerID}/${row.modelID}`,
      model: row.model,
    })
  }
  return rows
}

/** The catalog row matching a reference, if any. `ref` may be a parsed
 *  {providerID, modelID|id, effort} object or a raw
 *  "provider/model[:effort]" string. */
export function digestModelRowFor(rows, ref) {
  const parsed = typeof ref === "string" ? parseModelReference(ref) : ref
  const providerID = String(parsed?.providerID ?? "").trim()
  const modelID = String(parsed?.modelID ?? parsed?.id ?? "").trim()
  if (!providerID || !modelID) return undefined
  return (Array.isArray(rows) ? rows : []).find(
    (row) => row?.model?.providerID === providerID && rowModelID(row.model) === modelID,
  )
}

/** The effort select for one model: "default (no effort)" first, then the
 *  model's non-empty named variants, or — when it advertises none — the fixed
 *  names the direct client accepts. Blank ids are ignored. */
export function digestEffortChoices(model) {
  const choices = [{ value: "", title: "default (no effort)" }]
  const named = []
  for (const variant of Array.isArray(model?.variants) ? model.variants : []) {
    const id = typeof variant?.id === "string" ? variant.id.trim() : ""
    if (id && DIGEST_EFFORT_RE.test(id)) named.push({ value: id, title: id })
  }
  if (named.length) return [...choices, ...named]
  return [...choices, ...DIGEST_EFFORT_NAMES.map((id) => ({ value: id, title: id }))]
}

/** Compose the stored `digestModel` string: "provider/model" with an optional
 *  ":effort" suffix. Empty provider/model or an effort outside
 *  [A-Za-z0-9._-] throws (the picker surfaces that as an error toast). */
export function composeDigestModel(providerID, modelID, effort) {
  const provider = String(providerID ?? "").trim()
  const model = String(modelID ?? "").trim()
  if (!provider || !model) throw new TypeError("digest model is missing a providerID or model id")
  const suffix = String(effort ?? "").trim()
  if (suffix && !DIGEST_EFFORT_RE.test(suffix)) throw new TypeError(`invalid digest effort: ${suffix}`)
  return suffix ? `${provider}/${model}:${suffix}` : `${provider}/${model}`
}
