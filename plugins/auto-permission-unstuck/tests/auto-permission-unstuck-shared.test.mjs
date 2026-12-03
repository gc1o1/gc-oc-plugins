import test from "node:test"
import assert from "node:assert/strict"
import {
  ApuRpc,
  DEFAULT_DECISION,
  argModeFromArgv,
  askAgeMs,
  decideRelease,
  normalizeMode,
  requestCreated,
  requestFromArgs,
  sessionIDFromAnything,
  sessionsFromList,
} from "../shared.js"

// ---- RPC contract ----------------------------------------------------------

test("ApuRpc contract shape is complete", () => {
  assert.equal(ApuRpc.id, "apu-unstuck")
  assert.ok(ApuRpc.methods.declare.input.properties.clientID)
  assert.ok(ApuRpc.methods.declare.input.properties.mode)
  assert.deepEqual(ApuRpc.methods.declare.input.required, ["clientID", "mode"])
  assert.ok(ApuRpc.methods.declare.output.properties.ok)
})

// ---- mode detection --------------------------------------------------------

test("argModeFromArgv sees --auto and its hidden aliases", () => {
  for (const flag of ["--auto", "--yolo", "--dangerously-skip-permissions", "--auto=true", "--auto=1"]) {
    assert.equal(argModeFromArgv(["opencode", "--server", "http://127.0.0.1:4096", flag]), "auto", flag)
  }
})

test("argModeFromArgv defaults to normal and rejects --auto=false", () => {
  assert.equal(argModeFromArgv(["opencode"]), "normal")
  assert.equal(argModeFromArgv([]), "normal")
  assert.equal(argModeFromArgv(undefined), "normal")
  assert.equal(argModeFromArgv(["opencode", "--auto=false"]), "normal")
  assert.equal(argModeFromArgv(["opencode", "--automate"]), "normal")
})

test("normalizeMode folds everything unknown to normal", () => {
  assert.equal(normalizeMode("auto"), "auto")
  assert.equal(normalizeMode("normal"), "normal")
  assert.equal(normalizeMode(undefined), "normal")
  assert.equal(normalizeMode("AUTO"), "normal")
})

// ---- request-age estimation -----------------------------------------------
// Calibration pairs from the live 2.0.28 forensics (base16 ms<<12|random12
// time ids carry only the low 36 bits of the epoch millisecond):
//   evt_15f0dd017001...  event.created = 1792596103191 (2026-10-21T15:21:43.191Z)
//   per_15f24a465001...  created 2026-10-21T15:46:39Z (tool start, second granularity)

test("requestCreated decodes the forensics calibration pairs", () => {
  const t1 = 1792596103191
  const d1 = requestCreated("evt_15f0dd017001ctz57985V4VmgF", t1 + 3_600_000)
  assert.ok(d1 !== null, "pair 1 decoded")
  assert.ok(Math.abs(d1 - t1) <= 1000, `pair 1 ${d1} vs ${t1}`)

  const t2 = Date.parse("2026-10-21T15:46:39Z")
  const d2 = requestCreated("per_15f24a465001ctz57985V4VmgF", t2 + 3_600_000)
  assert.ok(d2 !== null, "pair 2 decoded")
  assert.ok(Math.abs(d2 - t2) <= 1000, `pair 2 ${d2} vs ${t2}`)
})

test("requestCreated survives the 36-bit wrap and rejects garbage", () => {
  const t = Date.parse("2026-10-21T19:14:35Z")
  assert.equal(requestCreated("not-an-id", t), null)
  assert.equal(requestCreated("", t), null)
  // ask from minutes ago survives wrap reconstruction
  const recent = requestCreated("per_15fe3008d001y4zRQ6iqFgcRsM", Date.parse("2026-10-21T19:14:36Z"))
  assert.ok(recent !== null && Math.abs(recent - Date.parse("2026-10-21T19:14:35Z")) <= 2000, String(recent))
})

test("askAgeMs takes the larger of first-seen and id-derived age", () => {
  const now = 1_800_000_000_000
  // parked 1h before the plugin ever saw it: id age wins
  const id = "per_15f24a465001ctz57985V4VmgF"
  const created = requestCreated(id, Date.parse("2026-10-21T15:46:39Z") + 3_600_000)
  const age = askAgeMs(id, created + 3_000_000, created + 3_600_000)
  assert.equal(age, 3_600_000)
  // unknown id shape: first-seen still works
  assert.equal(askAgeMs("weird", now - 5000, now), 5000)
  assert.equal(askAgeMs("weird", undefined, now), 0)
})

// ---- the release policy ----------------------------------------------------

const REQ = { id: "per_15f24a465001ctz57985V4VmgF", sessionID: "ses_test" }

test("decideRelease is inert with zero or non-auto declarations", () => {
  const now = Date.parse("2026-10-21T20:00:00Z")
  const base = { requests: [REQ], firstSeen: new Map(), clients: [], now, graceMs: 0 }
  assert.deepEqual(decideRelease(base), [], "no declarations")
  assert.deepEqual(decideRelease({ ...base, clients: [{ mode: "normal" }] }), [], "normal client")
  assert.deepEqual(decideRelease({ ...base, clients: [{ mode: "auto" }, { mode: "normal" }] }), [], "mixed clients")
  assert.deepEqual(decideRelease({ ...base, clients: [{ mode: "auto" }, {}] }), [], "unknown-mode client")
})

test("decideRelease honors the grace period and releases after it", () => {
  const created = requestCreated(REQ.id, Date.parse("2026-10-21T15:46:39Z") + 1000)
  const firstSeen = new Map([[REQ.id, created]])
  const clients = [{ mode: "auto" }]
  const young = decideRelease({ requests: [REQ], firstSeen, clients, now: created + 5000, graceMs: 10_000 })
  assert.deepEqual(young, [], "younger than grace")
  const old = decideRelease({ requests: [REQ], firstSeen, clients, now: created + 10_000, graceMs: 10_000 })
  assert.deepEqual(old, [{ sessionID: "ses_test", requestID: REQ.id, decision: DEFAULT_DECISION }])
})

test("decideRelease uses true age when the plugin started after the ask", () => {
  const created = requestCreated(REQ.id, Date.parse("2026-10-21T15:46:39Z") + 1000)
  // firstSeen only 1s ago but the ask is an hour old (id says so)
  const firstSeen = new Map([[REQ.id, created + 3_599_000]])
  const out = decideRelease({
    requests: [REQ], firstSeen, clients: [{ mode: "auto" }],
    now: created + 3_600_000, graceMs: 10_000,
  })
  assert.equal(out.length, 1)
})

// ---- payload shape robustness ---------------------------------------------

test("sessionIDFromAnything covers the observed payload shapes", () => {
  assert.equal(sessionIDFromAnything({ sessionID: "ses_a" }), "ses_a")
  assert.equal(sessionIDFromAnything({ session: { id: "ses_b" } }), "ses_b")
  assert.equal(sessionIDFromAnything({ data: { sessionID: "ses_c" } }), "ses_c")
  assert.equal(sessionIDFromAnything("ses_d"), "ses_d")
  assert.equal(sessionIDFromAnything("hello"), undefined)
  assert.equal(sessionIDFromAnything(undefined), undefined)
})

test("requestFromArgs finds sessionID+requestID across hook shapes", () => {
  assert.deepEqual(
    requestFromArgs([{ sessionID: "ses_a", requestID: "per_x" }]),
    { sessionID: "ses_a", requestID: "per_x" })
  assert.deepEqual(
    requestFromArgs([null, { data: { id: "per_y", sessionID: "ses_b" } }]),
    { sessionID: "ses_b", requestID: "per_y" })
  assert.equal(requestFromArgs([{ sessionID: "ses_a" }]), null)
  assert.equal(requestFromArgs([]), null)
})

test("sessionsFromList handles paged, bare and wrapped session rows", () => {
  assert.deepEqual(sessionsFromList({ data: [{ id: "ses_a" }, { id: "ses_b" }] }), ["ses_a", "ses_b"])
  assert.deepEqual(sessionsFromList([{ id: "ses_c" }]), ["ses_c"])
  assert.deepEqual(sessionsFromList({ data: [{ info: { id: "ses_d" } }, { sessionID: "ses_e" }] }), ["ses_d", "ses_e"])
  assert.deepEqual(sessionsFromList({ data: [{ id: "nope" }] }), [])
  assert.deepEqual(sessionsFromList(undefined), [])
})
