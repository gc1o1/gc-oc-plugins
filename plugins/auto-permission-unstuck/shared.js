// auto-permission-unstuck/shared.js — pure logic, no runtime imports.
//
// The plugin never makes a permission decision of its own.  It only REPLAYS
// the decision the TUI client would have made instantly in --auto mode when
// that decision got lost in event transit (the "background session stalls on
// an unanswered ask" bug).  In normal mode it is completely inert.

// ---- the RPC contract (timeline/shared.js idiom: this literal IS the
// definition; ctx.rpc.register / context.client.rpc do the runtime work) ----
export const ApuRpc = {
  id: "apu-unstuck",
  methods: {
    declare: {
      input: {
        type: "object",
        properties: {
          clientID: { type: "string" },
          mode: { type: "string" },            // "auto" | "normal"
          sessions: { type: "array", items: { type: "string" } },
        },
        required: ["clientID", "mode"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
      },
      errors: {
        bad_mode: { description: "mode must be \"auto\" or \"normal\"" },
      },
    },
  },
  events: {},
}

export const MODES = ["auto", "normal"]
export const DEFAULT_DECISION = "once"
export const DEFAULT_GRACE_MS = 10_000
export const DEFAULT_POLL_MS = 3_000
export const DEFAULT_CLIENT_TTL_MS = 180_000

// ---- mode detection -------------------------------------------------------
// The TUI half reads the launch argv: --auto (aliases --yolo and
// --dangerously-skip-permissions) is what puts the client's auto-approver in
// charge.  A palette toggle to "normal" later in the run is NOT observable
// from plugin space (the mode store is TUI-private); the grace period plus
// "never touch the session the user is looking at" is the hedge, and
// behavioral calibration is the documented extension point.
export function argModeFromArgv(argv) {
  const args = (Array.isArray(argv) ? argv : []).map((a) => String(a))
  for (const a of args) {
    if (a === "--auto" || a === "--yolo" || a === "--dangerously-skip-permissions") return "auto"
    if (/^--(auto|yolo|dangerously-skip-permissions)=(1|true|yes)$/i.test(a)) return "auto"
  }
  return "normal"
}

export function normalizeMode(mode) {
  return mode === "auto" ? "auto" : "normal"
}

// ---- request-age estimation ----------------------------------------------
// Request ids are Te.create() time ids: value = (ms << 12 | random12) hex,
// carrying only the LOW 36 bits of the epoch millisecond.  Reconstruct the
// absolute creation time by modular distance from "now" (valid while the ask
// is younger than ~34 days; anything older is treated as infinitely old).
const MASK36 = (1n << 36n) - 1n
const HALF36 = 1n << 35n
const ID_HEX = /^(?:[a-z]+_)?([0-9a-f]{12})/i

export function requestCreated(id, now) {
  const m = ID_HEX.exec(String(id ?? ""))
  if (!m) return null
  const low = BigInt("0x" + m[1]) >> 12n
  const nowLow = BigInt(Math.floor(now)) & MASK36
  const delta = (nowLow - low) & MASK36
  if (delta > HALF36) return null
  return now - Number(delta)
}

// Age = the larger of (when we first saw it, when it was created): a plugin
// that starts while an ask is already parked must still honor the grace
// period against the TRUE age, and a clock-skewed id must not shrink the
// first-seen age.
export function askAgeMs(id, firstSeen, now) {
  const created = requestCreated(id, now)
  let age = firstSeen ? now - firstSeen : 0
  if (created !== null) age = Math.max(age, now - created)
  return Math.max(0, age)
}

// ---- the release policy ---------------------------------------------------
// inputs:
//   requests    [{id, sessionID}] pending asks of one session
//   firstSeen   Map requestID -> ms timestamp the watchdog first saw it
//   clients     [{clientID, mode}] live declarations (already TTL-filtered)
//   now, graceMs, decision
// output: [{sessionID, requestID, decision}] — empty when in doubt.
//
// Contract: replay the client's own --auto answer, never invent one.
//   * zero live declarations            -> inert (unknown mode => wait)
//   * ANY live declaration says normal  -> inert (a human may be answering)
//   * all say auto but ask younger than graceMs -> inert (the client's real
//     auto-approver answers in single-digit ms when delivery works; anything
//     still pending past the grace period is provably lost in transit)
export function decideRelease({ requests, firstSeen, clients, now, graceMs, decision }) {
  const live = Array.isArray(clients) ? clients : []
  if (live.length === 0) return []
  if (!live.every((c) => normalizeMode(c?.mode) === "auto")) return []
  const grace = Number.isFinite(graceMs) ? graceMs : DEFAULT_GRACE_MS
  const reply = typeof decision === "string" && decision ? decision : DEFAULT_DECISION
  const out = []
  for (const r of requests ?? []) {
    const age = askAgeMs(r?.id, firstSeen?.get?.(r?.id), now)
    if (age < grace) continue
    out.push({ sessionID: r.sessionID, requestID: r.id, decision: reply })
  }
  return out
}

// Session ids out of GET /api/session responses (paged {data:[...]} shapes or
// bare arrays; ids may also hide under info/session keys).
export function sessionsFromList(json) {
  const rows = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : []
  const out = []
  for (const r of rows) {
    const id = r?.id ?? r?.sessionID ?? r?.info?.id
    if (typeof id === "string" && id.startsWith("ses_")) out.push(id)
  }
  return out
}

// Shape-robust sessionID extraction (mcp-toggle/shared.js idiom: plugin hook
// payloads have drifted between builds).
export function sessionIDFromAnything(x) {
  return (
    x?.sessionID ?? x?.session?.id ?? x?.data?.sessionID ?? x?.info?.sessionID ??
    x?.properties?.sessionID ?? x?.payload?.sessionID ?? (typeof x === "string" && x.startsWith("ses_") ? x : undefined)
  )
}

// Shape-robust {sessionID, requestID} extraction from permission hook args.
export function requestFromArgs(args) {
  const flat = (Array.isArray(args) ? args : [args]).filter((a) => a !== null && typeof a === "object")
  for (const a of flat) {
    const requestID = a.requestID ?? a.id ?? a.permissionID ?? a.data?.id ?? a.data?.requestID
    const sessionID = sessionIDFromAnything(a) ?? a.data?.sessionID
    if (typeof requestID === "string" && requestID.startsWith("per_") && typeof sessionID === "string") {
      return { sessionID, requestID }
    }
  }
  return null
}
