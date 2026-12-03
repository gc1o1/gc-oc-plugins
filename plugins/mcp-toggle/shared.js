// Pure helpers shared by the server entry (index.js) and the TUI entry
// (tui.js). Keep this module dependency-free: it loads in both the OpenCode
// server runtime and the TUI runtime.

// Rendered symbols, ASCII ONLY (user direction 2026-10-20: "symbols that can
// be rendered even in an old terminal like PuTTY" — no fancy Unicode glyphs,
// which mojibake on non-UTF-8 fonts/code pages). Every character the TUI
// draws comes from this table; tests/mcp-toggle-glyphs.test.mjs asserts each
// one stays plain ASCII and one column wide.
export const GLYPHS = {
  spin: ["|", "/", "-", "\\"], // spinner frames beside the "MCP" title
  visible: "*", // tri-state bullet: always on (was U+25CF "●")
  auto: "o", // tri-state bullet: decision-managed (was U+25D0 "◐")
  hidden: "-", // tri-state bullet: always off (was U+25CB "○")
  chosen: "+", // "just chosen" flash mark (was U+2713 "✓")
  rule: "-", // dialog horizontal rule (was U+2500 "─")
  cursor: ">", // dialog selection marker (was U+25B8 "▸")
  open: "v", // sidebar disclosure, expanded (was U+25BC "▼")
  closed: ">", // sidebar disclosure, collapsed (was U+25B6 "▶")
}

// Minimum time the decision spinner stays visible: a fast decision (~0.6s)
// can start and end between two 100ms frames, so once a decision is seen the
// wheel keeps turning for this long. The clock owns the per-session deadlines
// as well as the frame counter, so the display contract can be tested without
// a TUI host (tests/mcp-toggle-spinner.test.mjs).
export const DECISION_DWELL_MS = 700

export function createDecisionClock({
  dwellMs = DECISION_DWELL_MS,
  frames = GLYPHS.spin,
  now = () => Date.now(),
} = {}) {
  if (!Array.isArray(frames) || frames.length === 0) throw new Error("frames must not be empty")
  const deciding = new Map()
  const dwellUntil = new Map()
  let frame = 0

  // Record a decision's in-flight flag. Returns true only when the flag itself
  // changed, so the caller can invalidate its render memo once per transition
  // instead of on every ~330ms metadata refresh. Observing true again extends
  // the dwell window, which therefore starts at the LAST running observation.
  function markDeciding(sessionID, value, at = now()) {
    if (!sessionID) return false
    const next = value === true
    if (next) dwellUntil.set(sessionID, at + dwellMs)
    const changed = (deciding.get(sessionID) === true) !== next
    if (changed) deciding.set(sessionID, next)
    return changed
  }

  function isDeciding(sessionID, at = now()) {
    return deciding.get(sessionID) === true || at < (dwellUntil.get(sessionID) ?? 0)
  }

  function feedbackActive(at = now()) {
    for (const active of deciding.values()) if (active) return true
    for (const until of dwellUntil.values()) if (at < until) return true
    return false
  }

  function expiredDwell(at) {
    for (const until of dwellUntil.values()) if (until <= at) return true
    return false
  }

  // Advance the frame while any session is deciding or inside its dwell,
  // otherwise park it at frame 0. `wake` reports a dwell deadline that expired
  // while the frame was ALREADY 0: no frame value changes then, so a memo that
  // only reads spinFrame() would never re-run and the pipe frame would stay on
  // screen forever. Callers must invalidate their memo on both changed/wake.
  function tick(at = now()) {
    const active = feedbackActive(at)
    let changed = false
    let wake = false
    if (active) {
      frame = (frame + 1) % frames.length
      changed = true
    } else if (frame !== 0) {
      frame = 0
      changed = true
    } else if (expiredDwell(at)) {
      wake = true
    }
    // Drop deadlines that have passed: isDeciding() already reports them as
    // expired, and keeping them would report a wake on every later idle tick.
    for (const [sessionID, until] of dwellUntil) {
      if (until <= at) dwellUntil.delete(sessionID)
    }
    return { active, frame, changed, wake }
  }

  function currentFrame() {
    return frame
  }

  return { markDeciding, isDeciding, feedbackActive, tick, currentFrame }
}

// An MCP tool's permission action is "<server>_<tool>" with unsupported
// characters normalized to "_". Cover both the raw and the normalized server
// name so hiding works whatever the normalizer keeps.
export function mcpActionPatterns(mcpName) {
  const normalized = mcpName.replace(/[^A-Za-z0-9]/g, "_")
  const patterns = [`${mcpName}_*`]
  if (normalized !== mcpName) patterns.push(`${normalized}_*`)
  return patterns
}

export function denyRule(action) {
  return { action, resource: "*", effect: "deny" }
}

export function isHidden(perm, mcpName) {
  const rules = perm ?? []
  return mcpActionPatterns(mcpName).some((pat) =>
    rules.some((r) => r.action === pat && r.effect === "deny"),
  )
}

export function hiddenNames(perm, names) {
  return names.filter((n) => isHidden(perm, n))
}

// Mcp.Server is {name, status} where status is a discriminated object
// ({status:"connected"} | {status:"failed", error} | ...). Normalize to a
// flat {name, status, error} shape and accept arrays, {data: ...} envelopes,
// or name-keyed maps.
export function normalizeServers(raw) {
  if (!raw) return []
  const source = raw.data ?? raw
  const entries = Array.isArray(source)
    ? source
    : Object.entries(source).map(([name, item]) => ({ name, ...(item ?? {}) }))
  return entries.map((item) => {
    const status = item.status
    if (typeof status === "string") {
      return { name: item.name, status, error: status === "failed" ? item.error : undefined }
    }
    return {
      name: item.name,
      status: status?.status ?? "pending",
      error: status?.status === "failed" || status?.status === "needs_auth" ? status?.error : undefined,
    }
  })
}

// Share connection attempts across UI surfaces and ignore duplicate clicks.
// notify receives a fresh snapshot so reactive consumers update immediately.
export function createConnectionTracker(notify) {
  const active = new Set()
  const key = (location, name) => JSON.stringify([location?.directory ?? null, name])
  const publish = () => notify(new Set(active))
  return {
    key,
    async run(location, name, work) {
      const id = key(location, name)
      if (active.has(id)) return false
      active.add(id)
      publish()
      try {
        await work()
        return true
      } finally {
        active.delete(id)
        publish()
      }
    },
  }
}

// Session.Info from a session.* event (shape-robust, 2026-10-08 fix). The V2
// "data" family wraps the payload: {id, type, data: {sessionID, info}} (docs:
// `data.on("permission.asked", e => e.data.id)`); the global-bus envelope
// carries it in `properties`; the sync layer wraps it again as
// {type:"sync", syncEvent:{type:"session.updated.1", data:{sessionID, info}}};
// data.listen callbacks hand over {details: <any of the above>}; some builds
// flatten {sessionID, info} onto the event or deliver a bare Session. Prefer
// the nested info; a bare Session is recognized by its required `time` block
// (an event envelope has no `time`). NOTE: never read event.id here — that is
// the event's own id.
export function sessionInfoFromEvent(event) {
  const nested = [
    event?.details?.data?.info,
    event?.details?.info,
    event?.data?.syncEvent?.data?.info,
    event?.syncEvent?.data?.info,
    event?.data?.info,
    event?.properties?.info,
    event?.info,
  ]
  for (const info of nested) {
    if (info && typeof info === "object") return info
  }
  const payloads = [
    event?.details?.data,
    event?.details,
    event?.data?.syncEvent?.data,
    event?.syncEvent?.data,
    event?.data,
    event?.properties,
    event,
  ]
  for (const payload of payloads) {
    if (payload && typeof payload === "object" && payload.time !== undefined) return payload
  }
  return undefined
}

// The session id for a session.* event: the payload wraps it as sessionID (or
// flattens it onto the event); a bare Session uses id. event.id is the EVENT
// id and must never leak in.
export function sessionIDFromEvent(event, info) {
  return (
    event?.details?.data?.sessionID ??
    event?.details?.sessionID ??
    event?.data?.syncEvent?.data?.sessionID ??
    event?.syncEvent?.data?.sessionID ??
    event?.data?.sessionID ??
    event?.properties?.sessionID ??
    event?.sessionID ??
    info?.sessionID ??
    info?.id
  )
}

// The event type name for an event (or a data.listen `details`): the sync
// layer nests it as syncEvent.type ("session.updated.1"), the plain families
// carry it as `type`. Subscribers match with /session\.(created|updated)/ so
// versioned names are covered too.
export function eventNameFromEvent(event) {
  return event?.details?.type ?? event?.syncEvent?.type ?? event?.data?.syncEvent?.type ?? event?.type
}

// The session id a UI slot's render props carry. The host slot map spells it
// `session_id` (TuiHostSlotMap.sidebar_content) while the V2 docs use
// `sessionID`; accept every spelling. Undefined when the slot carries no
// session (e.g. the home overlay's app slot).
export function slotSessionID(props) {
  return props?.session_id ?? props?.sessionID ?? props?.sessionId ?? undefined
}

// Tolerate both session.get response shapes: the V2 API wraps the body
// ({data: Session.Info}) while some client layers unwrap it.
export function unwrapSession(res) {
  return res?.data?.id !== undefined ? res.data : res
}

// Permission ruleset from a session.get result (or a Session.Info). Session.Info
// spells the ruleset `permissions`; older builds used `permission`.
export function sessionPermissions(res) {
  const info = unwrapSession(res)
  return info?.permissions ?? info?.permission ?? []
}

// Merge a metadata patch into the previous object: a null patch value DELETES
// the key (so "off" flags can disappear instead of lingering as false), other
// values overwrite. Pure — `prev` is never mutated.
export function mergePatch(prev, patch) {
  const next = { ...(prev ?? {}) }
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (v === null) delete next[k]
    else next[k] = v
  }
  return next
}

// Drop the MCP hide rules (and exact duplicates) while keeping every
// non-MCP rule intact. `names` are all configured server names.
export function stripMcpDenies(perm, names) {
  const patterns = new Set(names.flatMap(mcpActionPatterns))
  const seen = new Set()
  return (perm ?? [])
    .filter((r) => !(r.effect === "deny" && patterns.has(r.action)))
    .filter((r) => {
      const key = `${r.action}|${r.resource}|${r.effect}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
}

export function buildPerm(base, hiddenMcps, names) {
  const perm = stripMcpDenies(base, names)
  for (const n of hiddenMcps) {
    for (const pat of mcpActionPatterns(n)) perm.push(denyRule(pat))
  }
  return perm
}

// Task-scoped visibility plan (user direction 2026-10-08): every fresh prompt
// starts a new task with all auto-managed servers HIDDEN ("hidden again,
// before the new task decides what to unhide"), and a decision only ADDS what
// the task needs. Within a task a plan is additive-only, so a server un-hidden
// once stays on until the task ends (idle) — the next task's reset hides it
// again before that task decides.
//   hidden  - names hidden by the ruleset now (all of them, connected or not);
//   enabled - auto-managed names currently enabled (the decision markers);
//   autoNow - metadata.mcpToggle.auto (decision-enabled markers);
//   pinned  - manual "visible" pins: never managed, never hidden here;
//   needed  - the decision's picks; an empty list IS the task-start reset
//             itself (also the outcome of a failed / empty task decision);
//   mid     - true for within-task re-decisions (additive-only).
// Returns { targetHidden, nextAuto }: the names the ruleset must hide and the
// new marker list.
export function planVisibility({ hidden, enabled, autoNow, pinned, needed, mid } = {}) {
  const pin = new Set(pinned ?? [])
  const need = new Set(needed ?? [])
  // Task start resets to "everything managed is hidden" (hidden ∪ enabled);
  // mid-task plans touch only what is hidden — enabled servers are never
  // disabled mid-turn.
  const base = mid
    ? [...(hidden ?? [])]
    : [...new Set([...(hidden ?? []), ...(enabled ?? [])])]
  const targetHidden = base.filter((n) => !pin.has(n) && !need.has(n))
  const nextAuto = new Set()
  if (mid) for (const n of autoNow ?? []) if (!pin.has(n)) nextAuto.add(n)
  for (const n of need) if (!pin.has(n)) nextAuto.add(n)
  return { targetHidden, nextAuto: [...nextAuto].sort() }
}

// Normalize a model reference ("provider/id", {providerID, id}, or a
// {data: ...} envelope of either) to {providerID, id[, variant]}; undefined
// when unresolvable.  An optional variant carried by the reference is kept.
export function toModelRef(value) {
  value = value?.data ?? value
  if (!value) return undefined
  if (typeof value === "object") {
    if (!value.providerID || !value.id) return undefined
    const variant = typeof value.variant === "string" ? value.variant.trim() : ""
    return variant
      ? { providerID: value.providerID, id: value.id, variant }
      : { providerID: value.providerID, id: value.id }
  }
  const at = value.indexOf("/")
  if (at <= 0) return undefined
  return { providerID: value.slice(0, at), id: value.slice(at + 1) }
}

// The SINGLE decision model (user direction 2026-10-07: "try only the model
// specified... don't try the fallback model"). It is the configured model —
// `model`, or the first entry of `models` — and NOTHING else: no
// xor/title/default/
// session fallback chain. An optional top-level `variant` picks a configured
// model variant such as "low"; a variant already named by the model
// reference wins. Returns one {providerID, id[, variant]} or undefined.
export function pickDecisionModel({ model, models, variant } = {}) {
  const ref =
    toModelRef(model) ?? (Array.isArray(models) ? toModelRef(models[0]) : undefined)
  if (!ref) return undefined
  const name = typeof variant === "string" ? variant.trim() : ""
  return name && !ref.variant ? { ...ref, variant: name } : ref
}

// ---- decision-model picker (the options dialog's `m` key) ----------------
// These helpers are pure (no TUI/runtime imports): they turn the host model
// catalog into select rows and fold a chosen model + effort back into the raw
// options object.  The catalog records look like
//   { id, modelID, providerID, name, variants: [{ id, ... }], enabled }.
// A model id is the modelID when present, otherwise the record id.

function rowModelID(model) {
  return String(model?.modelID || model?.id || "")
}

function rowModelName(model) {
  const name = typeof model?.name === "string" ? model.name.trim() : ""
  return name || rowModelID(model)
}

function foldCompare(a, b) {
  const x = String(a ?? "").toLowerCase()
  const y = String(b ?? "").toLowerCase()
  return x < y ? -1 : x > y ? 1 : 0
}

// Enabled, usable models only (a provider and a model id are required),
// sorted by provider, then name, then model id (all case-insensitive).  The
// `value` is the stable string index into the returned array, so a filtered
// select can hand the same value back for lookup.
export function decisionModelRows(models) {
  const list = (Array.isArray(models) ? models : []).filter(
    (model) =>
      model &&
      typeof model === "object" &&
      !Array.isArray(model) &&
      model.enabled !== false &&
      String(model.providerID ?? "").trim() &&
      rowModelID(model).trim(),
  )
  list.sort(
    (a, b) =>
      foldCompare(a.providerID, b.providerID) ||
      foldCompare(rowModelName(a), rowModelName(b)) ||
      foldCompare(rowModelID(a), rowModelID(b)),
  )
  return list.map((model, i) => ({
    value: String(i),
    title: rowModelName(model),
    description: `${model.providerID ?? ""}/${rowModelID(model)}`,
    model,
  }))
}

// The catalog row matching a configured model ref ({providerID, id}), if any.
export function decisionModelRowFor(rows, ref) {
  const providerID = String(ref?.providerID ?? "").trim()
  const modelID = String(ref?.id ?? "").trim()
  if (!providerID || !modelID) return undefined
  return (Array.isArray(rows) ? rows : []).find(
    (row) => row?.model?.providerID === providerID && rowModelID(row.model) === modelID,
  )
}

// `default (no effort)` first, then every named variant of the model, with
// blank/whitespace ids ignored.
export function effortChoices(model) {
  const choices = [{ value: "", title: "default (no effort)" }]
  for (const variant of Array.isArray(model?.variants) ? model.variants : []) {
    const id = typeof variant?.id === "string" ? variant.id.trim() : ""
    if (id) choices.push({ value: id, title: id })
  }
  return choices
}

// Fold a chosen model + variant into the raw options object.  A string
// `model: "provider/model-id"` always wins over any object/array form, and
// the top-level `variant` is set (or deleted for the default).  Other fields
// (descriptions, caps, …) are preserved untouched.
export function applyDecisionModelChoice(raw, providerID, modelID, variant) {
  const provider = String(providerID ?? "").trim()
  const model = String(modelID ?? "").trim()
  if (!provider || !model) throw new TypeError("model is missing a providerID or model id")
  const name = String(variant ?? "").trim()
  const base = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  const next = { ...base, model: `${provider}/${model}` }
  if (name) next.variant = name
  else delete next.variant
  return next
}

// Build the JSON Schema for a decision reply: {"needed": [name, ...]} with
// zero, one, or more of the legal candidate names (none, one, or many), no
// duplicates, no extra keys.  Candidate names are enumerated (enum), so
// off-list choices are non-conformant by construction.
export function buildDecisionSchema(names) {
  const legal = [...names]
  return {
    type: "object",
    properties: {
      needed: {
        type: "array",
        items: legal.length > 0 ? { type: "string", enum: legal } : { type: "string" },
        uniqueItems: true,
        minItems: 0,
        maxItems: legal.length,
      },
    },
    required: ["needed"],
    additionalProperties: false,
  }
}

// Strict validator for a decision reply: it must conform to
// buildDecisionSchema(names) — exactly one "needed" key holding an array of
// unique, legal candidate names.  Returns the chosen names (possibly empty)
// or null when non-conformant (callers then leave visibility untouched).
export function validateDecision(text, names) {
  if (typeof text !== "string") return null
  const match = text.match(/\{[\s\S]*\}/)
  if (!match) return null
  let data
  try {
    data = JSON.parse(match[0])
  } catch {
    return null
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null
  const keys = Object.keys(data)
  if (keys.length !== 1 || keys[0] !== "needed") return null
  const needed = data.needed
  if (!Array.isArray(needed)) return null
  const legal = new Set(names)
  const out = []
  for (const item of needed) {
    if (typeof item !== "string" || !legal.has(item) || out.includes(item)) return null
    out.push(item)
  }
  return out
}

// Decision timeout (how long index.js waits for the decision model's reply
// before giving up and leaving visibility unchanged), in ms. The user adjusts
// it per session (tui.js dialog "Timeout:" row, metadata.mcpToggle.timeoutMs)
// or as a standing default (settings.defaultTimeoutMs / options
// decideTimeoutMs); DEFAULT_TIMEOUT_MS is the fallback and TIMEOUT_STEPS_MS
// the values the dialog's arrows walk through.
export const DEFAULT_TIMEOUT_MS = 4000
export const TIMEOUT_STEPS_MS = [1000, 2000, 3000, 4000, 6000, 8000, 12000]

// Normalize a stored/configured timeout to a sane positive ms count (250ms to
// 2min); undefined when absent or junk so the caller's default applies.
export function normalizeTimeoutMs(value) {
  const n = typeof value === "string" ? Number(value) : value
  if (typeof n !== "number" || !Number.isFinite(n)) return undefined
  const ms = Math.round(n)
  return ms >= 250 && ms <= 120000 ? ms : undefined
}

// Display form for the dialog row: "4s", "1.5s".
export function formatTimeoutMs(value) {
  const ms = normalizeTimeoutMs(value) ?? DEFAULT_TIMEOUT_MS
  return ms % 1000 === 0 ? `${ms / 1000}s` : `${(ms / 1000).toFixed(1)}s`
}

// Walk the dialog's timeout steps (step < 0 goes backwards, the left arrow).
// A value that is not itself a step enters at the nearest step at or below it
// (the bottom step when below the range) and then walks from there.
export function cycleTimeoutMs(current, step = 1) {
  const cur = normalizeTimeoutMs(current) ?? DEFAULT_TIMEOUT_MS
  let idx = TIMEOUT_STEPS_MS.indexOf(cur)
  if (idx < 0) {
    idx = 0
    for (let i = 0; i < TIMEOUT_STEPS_MS.length; i += 1) {
      if (TIMEOUT_STEPS_MS[i] <= cur) idx = i
    }
  }
  const n = TIMEOUT_STEPS_MS.length
  return TIMEOUT_STEPS_MS[(idx + (step < 0 ? n - ((-step) % n) : step % n)) % n]
}

// Re-decide scope for auto-unhide (user direction 2026-10-07):
//   "prompt"  - decide only at prompt admission (start of the task);
//   "request" - also re-decide before every LLM request within a task (the
//               verdict is awaited, so requests pause between each other).
// Returns "prompt" | "request" | undefined (the callers' default is "request"
// since user direction 2026-10-08).
export function normalizeUnhideMode(value) {
  return value === "prompt" || value === "request" ? value : undefined
}

// The decision's pick, for the "just chosen" flash (2026-10-08 fix 5):
// metadata.mcpToggle.chosen = {names: [...], at} — exactly the servers the
// request goes out with (empty names = "chose nothing"). Normalize whatever is
// stored to {names, at} or undefined when unusable.
export function normalizeChoice(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const names = Array.isArray(value.names) ? value.names.filter((n) => typeof n === "string") : []
  const at = typeof value.at === "number" ? value.at : 0
  return { names, at }
}

// Classify a failed decision from the generate outcome: `error` is the
// captured generate error (if any), `reply` the generate result (undefined
// when the timeoutMs race expired). "timeout" | "error" |
// "non-conformant".
export function classifyDecisionFailure(error, reply) {
  if (error) return "error"
  if (reply === undefined) return "timeout"
  return "non-conformant"
}

// Per-MCP tri-state (user direction 2026-10-08: "hidden, visible, auto"
// replaces the global auto-unhide on/off):
//   "hidden"  - always off; the auto-unhide decision may never enable it;
//   "visible" - always on;
//   "auto"    - hidden until the auto-unhide decision enables it.
// Returns "hidden" | "visible" | "auto" | undefined.
export function normalizeState(value) {
  return value === "hidden" || value === "visible" || value === "auto" ? value : undefined
}

// Manual cycle order for a click: hidden -> visible -> auto -> hidden.
// step < 0 walks the cycle backwards (the dialog's left arrow).
export function cycleState(current, step = 1) {
  const order = ["hidden", "visible", "auto"]
  const cur = normalizeState(current) ?? "hidden"
  const idx = order.indexOf(cur)
  return order[(idx + (step < 0 ? order.length - 1 : 1)) % order.length]
}

// Resolve one server's tri-state. Explicit entries in meta.states win;
// sessions from before the tri-state derive from the deny rules plus the old
// auto-unhide flag: hidden with the flag on were the old candidates ("auto").
export function mcpState(name, perm, meta) {
  const explicit = normalizeState(meta?.states?.[name])
  if (explicit) return explicit
  if (!isHidden(perm, name)) return "visible"
  return meta?.autoUnhide === true ? "auto" : "hidden"
}

// Click routing for the sidebar "MCP" title row (mouse): right-click opens
// the options UI (the toggle dialog), every other click toggles the panel's
// disclosure as before. Events without a button (synthetic callers) toggle.
export function headerClickAction(event) {
  return event?.button === 2 ? "options" : "toggle"
}

// Completed-click guard for mouse actions. OpenTUI delivers raw down/up
// pairs (no synthesized click) and hit-tests EACH event against whatever is
// under the pointer at that moment, so a release can land on a widget that
// never saw the press -- e.g. a dialog that opened under the cursor
// mid-click, or a captured drag ending on a hint. `press` is the button
// recorded from the matching onMouseDown (null when none was seen on this
// element); only a release of that same button may act.
export function isPairedRelease(press, event) {
  return press != null && press === (event?.button ?? 0)
}

// One-line purpose text per server for the decision prompt (config
// `descriptions`: {serverName: "Use for ...; not for ..."}). The decision
// model sees bare tool names otherwise, so these lines are what separates
// look-alike server names. Whitespace collapses to one line and the text is
// hard-capped so a huge entry can never bloat the prompt.
export function normalizeDescription(value) {
  if (typeof value !== "string") return ""
  const text = value.replace(/\s+/g, " ").trim()
  return text.length > 240 ? text.slice(0, 237) + "..." : text
}

// Purpose text for one server name from a descriptions map; "" when absent.
export function serverDescription(name, descriptions) {
  return normalizeDescription(descriptions?.[name])
}

// One decision-prompt line for a candidate. With a purpose:
// `- name [state] purpose text tools: a, b, c`; without one the legacy
// shape `- name [state] tools: a, b, c` is kept unchanged.
export function candidateLine({
  name,
  state,
  tools = [],
  description = "",
  maxTools = 8,
} = {}) {
  const list = Array.isArray(tools) ? tools : []
  const shown =
    list.slice(0, maxTools).join(", ") +
    (list.length > maxTools ? ` (+${list.length - maxTools} more)` : "")
  const purpose = normalizeDescription(description)
  return `- ${name} [${state}]${purpose ? " " + purpose : ""} tools: ${shown || "(unknown)"}`
}

// ---- descriptions editor text form ---------------------------------------
// The TUI descriptions editor edits config `descriptions` as plain
// text, one `name: description` per line (the name is everything before the
// FIRST colon -- server names never contain one; descriptions may). Blank
// lines and `#` comment lines are ignored; a line without a usable name is
// reported in `skipped` and kept out of the map; an empty description drops
// the entry (removing a line is how an entry is deleted -- the parsed map is
// written as a full replacement).
export function descriptionsToText(descriptions) {
  const lines = []
  for (const [name, description] of Object.entries(descriptions ?? {})) {
    const text = normalizeDescription(description)
    if (!text) continue
    lines.push(`${name}: ${text}`)
  }
  return lines.join("\n")
}

export function parseDescriptionsText(text) {
  const descriptions = {}
  const skipped = []
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.trim()
    if (!line || line.startsWith("#")) continue
    const at = line.indexOf(":")
    const name = at > 0 ? line.slice(0, at).trim() : ""
    if (!name || /\s/.test(name)) {
      skipped.push(raw)
      continue
    }
    const description = normalizeDescription(line.slice(at + 1))
    if (description) descriptions[name] = description
  }
  return { descriptions, skipped }
}

// Set ONE entry's description text (normalized); a blank result removes the
// entry. Returns a new map and never mutates the input (the TUI's per-server
// `e` editing writes through this).
export function withDescription(descriptions, name, text) {
  const key = String(name ?? "").trim()
  const next = { ...(descriptions ?? {}) }
  const value = normalizeDescription(text)
  if (key && value) next[key] = value
  else if (key) delete next[key]
  return next
}

// Bulk rows for the options dialog. A bulk action is offered unless EVERY
// server is already in its target state (then the action would be a no-op).
// In particular "hide all" and "show all" are both legitimate when every
// server is `auto` -- only "auto-unhide all" is redundant there.
const BULK_ACTIONS = [
  { value: "__hide_all__", title: "Hide All MCPs", target: "hidden" },
  { value: "__show_all__", title: "Show All MCPs", target: "visible" },
  { value: "__auto_all__", title: "Auto-unhide All MCPs", target: "auto" },
]

export function bulkActionRows(states = []) {
  return BULK_ACTIONS.filter((a) => !states.every((s) => s === a.target)).map((a) => ({
    title: a.title,
    value: a.value,
  }))
}
