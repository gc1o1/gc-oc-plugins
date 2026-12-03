import test from "node:test"
import assert from "node:assert/strict"
import plugin from "../index.js"
import { isMissingSession, pendingRequestID, reasoningTokenGroups, RequestSnapshots, snapshotFromRequestBody } from "../request.js"
import { buildContextReport, buildHistorySeries, estTokensOf, normalizeEntries } from "../shared.js"

const size = (snapshot, id) => snapshot.buckets.get(id)?.tokens || 0
const usage = (input, output = 0, reasoning = 0) => ({ input, output, reasoning, cache: { read: 0, write: 0 } })
const answer = (id, input, content = []) => ({ id, type: "assistant", content, tokens: usage(input, 8, 3) })
function memoryStorage() {
  const data = new Map()
  return {
    data,
    async get(k) { return data.get(k) },
    async set(k, v) { data.set(k, structuredClone(v)) },
    async remove(k) { data.delete(k) },
    async scan({ prefix, after, limit }) {
      const keys = [...data.keys()].filter((k) => k.startsWith(prefix) && (!after || k > after)).sort()
      const page = keys.slice(0, limit)
      return { entries: page.map((key) => ({ key, value: data.get(key) })), ...(keys.length > limit ? { next: page.at(-1) } : {}) }
    },
  }
}

test("serialized chat captures include retained older messages, reminders, schemas and actual calls", () => {
  const reminder = "<dcp-system-reminder>request-only metadata</dcp-system-reminder>"
  const argumentsText = '{"content":[{"summary":"still in the call"}]}'
  const tools = [{ type: "function", function: { name: "read", parameters: { type: "object" } } }]
  const snapshot = snapshotFromRequestBody({ tools, messages: [
    { role: "system", content: "Instructions from: /repo/AGENTS.md\nbe brief" },
    { role: "user", content: "retained earlier user prompt" },
    { role: "user", content: reminder },
    { role: "assistant", content: "earlier response", tool_calls: [{ id: "c", function: { name: "compress", arguments: argumentsText } }] },
    { role: "tool", tool_call_id: "c", content: "compress result" },
  ] }, {}, 123)
  assert.equal(snapshot.at, 123)
  assert.equal(snapshot.format, "chat")
  assert.equal(size(snapshot, "input"), estTokensOf("retained earlier user prompt"))
  assert.equal(size(snapshot, "reminders"), estTokensOf(reminder))
  assert.equal(size(snapshot, "tool-calls"), estTokensOf(argumentsText), "count compress if it really is sent")
  assert.equal(size(snapshot, "tool-results"), estTokensOf("compress result"))
  assert.equal(size(snapshot, "tool-schemas"), estTokensOf(JSON.stringify(tools)))
  assert.ok(size(snapshot, "instructions") > 0)
  assert.equal(size(snapshot, "framing"), 0, "no invented 295-token dressing on top of actual reminders")
})

test("Anthropic request blocks split reasoning, skill results, summaries and opaque media", () => {
  const summary = "[Compressed conversation section]\nretained summary"
  const snapshot = snapshotFromRequestBody({ system: [{ type: "text", text: "system" }], messages: [
    { role: "user", content: summary },
    { role: "assistant", content: [{ type: "thinking", thinking: "thoughts" }, { type: "tool_use", id: "s", name: "skill", input: { id: "abc" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "s", content: "skill body" }, { type: "image", source: { data: "x".repeat(10000) } }] },
  ] })
  assert.equal(snapshot.format, "anthropic")
  assert.equal(size(snapshot, "compaction"), estTokensOf(summary))
  assert.equal(size(snapshot, "thoughts"), estTokensOf("thoughts"))
  assert.equal(size(snapshot, "skill"), estTokensOf('{"id":"abc"}') + estTokensOf("skill body"))
  assert.equal(snapshot.unpricedParts, 1)
  assert.equal(size(snapshot, "attachments"), 0, "base64 is not a token estimator")
})

test("Responses input captures tool traffic without counting generation settings or encrypted reasoning", () => {
  const snapshot = snapshotFromRequestBody({ instructions: "system", max_output_tokens: 5000, input: [
    { role: "user", content: [{ type: "input_text", text: "question" }] },
    { type: "function_call", call_id: "c", name: "read", arguments: '{"path":"a"}' },
    { type: "function_call_output", call_id: "c", output: "body" },
    { type: "reasoning", summary: [{ type: "summary_text", text: "visible summary" }], encrypted_content: "opaque".repeat(1000) },
  ] })
  assert.equal(snapshot.format, "responses")
  assert.equal(size(snapshot, "system-prompt"), estTokensOf("system"))
  assert.equal(size(snapshot, "tool-calls"), estTokensOf('{"path":"a"}'))
  assert.equal(size(snapshot, "tool-results"), estTokensOf("body"))
  assert.equal(size(snapshot, "thoughts"), estTokensOf("visible summary"))
  assert.equal(snapshot.unpricedParts, 1)
})

test("Gemini captures parts, function traffic and function declaration schemas", () => {
  const snapshot = snapshotFromRequestBody({
    systemInstruction: { parts: [{ text: "system" }] },
    tools: [{ functionDeclarations: [{ name: "read" }, { name: "write" }] }],
    contents: [
      { role: "user", parts: [{ text: "question" }] },
      { role: "model", parts: [{ functionCall: { name: "read", args: { path: "a" } } }] },
      { role: "user", parts: [{ functionResponse: { name: "read", response: { result: "body" } } }] },
    ],
  })
  assert.equal(snapshot.format, "gemini")
  assert.equal(snapshot.toolCount, 2)
  assert.ok(size(snapshot, "tool-calls") > 0)
  assert.ok(size(snapshot, "tool-results") > 0)
})

test("retained encrypted reasoning uses original usage only when the whole response is represented", () => {
  const reasoning = (id) => ({ type: "reasoning", text: "", state: { itemId: id, reasoningEncryptedContent: "opaque" } })
  const groups = reasoningTokenGroups([
    { ...answer("earlier", 1000, [reasoning("r1"), reasoning("r2")]), tokens: usage(1000, 50, 300) },
    { ...answer("mixed", 2000, [reasoning("r3"), { type: "reasoning", text: "visible" }]), tokens: usage(2000, 50, 100) },
    answer("unknown", 0, []),
  ])
  assert.deepEqual(groups, [{ ids: ["r1", "r2"], tokens: 300 }])
  const item = (id) => ({ id, type: "reasoning", summary: [], encrypted_content: "ciphertext".repeat(1000) })
  const all = snapshotFromRequestBody({ input: [item("r1"), item("r2"), item("unknown")] }, { reasoning: groups })
  assert.equal(size(all, "thoughts"), 300, "original usage, never ciphertext bytes")
  assert.equal(all.unpricedParts, 1, "unidentified reasoning stays unknown")
  const partial = snapshotFromRequestBody({ input: [item("r1")] }, { reasoning: groups })
  assert.equal(size(partial, "thoughts"), 0, "cannot assign half of a response's aggregate reasoning")
  assert.equal(partial.unpricedParts, 1)
  const visible = snapshotFromRequestBody({ input: [{ ...item("r1"), summary: [{ type: "summary_text", text: "visible" }] }, item("r2")] }, { reasoning: groups })
  assert.equal(size(visible, "thoughts"), estTokensOf("visible"), "never double-count visible and opaque reasoning")
  assert.equal(visible.unpricedParts, 2)
})

test("partial provider-state requests and unknown protocols never masquerade as a full capture", () => {
  assert.equal(snapshotFromRequestBody(null), null)
  assert.equal(snapshotFromRequestBody({ temperature: 1 }), null)
  assert.equal(snapshotFromRequestBody({ previous_response_id: "remote", input: [] }), null)
})

test("pending request binding rejects completed, mismatched and non-assistant records", () => {
  const pending = { id: "new", type: "assistant", model: { id: "m", providerID: "p" }, time: { created: 10 } }
  assert.equal(pendingRequestID([pending], { id: "m", providerID: "p" }), "new")
  assert.equal(pendingRequestID([pending], { id: "other", providerID: "p" }), null)
  assert.equal(pendingRequestID([answer("old", 300)]), null)
  assert.equal(pendingRequestID([{ ...pending, time: { completed: 20 } }]), null)
  assert.equal(pendingRequestID([pending, { id: "u", type: "user", text: "new prompt" }]), null)
})

test("request aggregates persist across reloads, contain no body text, and are bounded", async () => {
  const storage = memoryStorage()
  const captures = new RequestSnapshots(storage, 2, 1)
  const snapshot = snapshotFromRequestBody({ messages: [{ role: "user", content: "secret prompt" }] })
  for (const id of ["a", "b", "c"]) await captures.set("session", id, snapshot)
  const reloaded = await new RequestSnapshots(storage).get("session")
  assert.deepEqual([...reloaded.keys()], ["b", "c"])
  assert.equal(size(reloaded.get("c"), "input"), estTokensOf("secret prompt"))
  assert.ok(!JSON.stringify([...storage.data.values()]).includes("secret prompt"))
  await captures.get("another")
  assert.equal(captures.sessions.size, 1)
})

test("capture storage failures leave in-memory accounting usable", async () => {
  const captures = new RequestSnapshots({ async get() { throw Error("offline") }, async set() { throw Error("offline") } })
  await captures.set("s", "a", snapshotFromRequestBody({ input: "q" }))
  assert.ok((await captures.get("s")).get("a"))
})

test("session liveness rejects transport, permission and server errors as deletion evidence", () => {
  for (const error of [{ status: 404 }, { response: { status: 404 } }, { _tag: "NotFoundError" }, Error("Session ses_old not found"), Error("Not found"), Error("unknown session")]) {
    assert.equal(isMissingSession(error), true)
  }
  for (const error of [Error("DNS host not found"), Error("offline"), { status: 401 }, { status: 403, message: "Session not found" }, { status: 500, message: "Session not found" }]) {
    assert.equal(isMissingSession(error), false)
  }
})

test("orphan sweeping paginates all durable keys, including evicted sessions, without touching other stores", async () => {
  const storage = memoryStorage()
  const captures = new RequestSnapshots(storage, 2, 1)
  const snapshot = snapshotFromRequestBody({ input: "q" })
  for (let i = 0; i < 205; i++) await captures.set(`ses_${String(i).padStart(3, "0")}`, "a", snapshot)
  storage.data.set("settings", { enabled: true })
  assert.equal(captures.sessions.size, 1)
  const probed = []
  const removed = []
  const result = await captures.sweep(async (id) => {
    probed.push(id)
    if (id !== "ses_000") throw { status: 404 }
  }, (id) => removed.push(id))
  assert.equal(result.removed, 204)
  assert.equal(probed.length, 205)
  assert.equal(removed.length, 204)
  assert.deepEqual([...storage.data.keys()], ["requests-v1/ses_000", "settings"])
  assert.equal(captures.sessions.size, 0)
  assert.equal(captures.deleting.size, 0)
})

test("orphan sweeping preserves live sessions and all unproven failures", async () => {
  const storage = memoryStorage()
  for (const id of ["live", "offline", "forbidden", "server", "gone"]) storage.data.set("requests-v1/" + id, { requests: [] })
  const errors = { offline: Error("DNS host not found"), forbidden: { status: 403 }, server: { status: 503, message: "Session not found" }, gone: { statusCode: 404 } }
  const result = await new RequestSnapshots(storage).sweep(async (id) => { if (errors[id]) throw errors[id] })
  assert.equal(result.removed, 1)
  assert.equal(storage.data.size, 4)
  assert.ok(!storage.data.has("requests-v1/gone"))
})

test("unsupported APIs and failed scans cannot delete data; failed removals are retried", async () => {
  const storage = memoryStorage()
  storage.data.set("requests-v1/gone", { requests: [] })
  const captures = new RequestSnapshots(storage)
  assert.deepEqual(await captures.sweep(undefined), { removed: 0 })
  assert.deepEqual(await new RequestSnapshots({ get: storage.get, set: storage.set }).sweep(async () => { throw { status: 404 } }), { removed: 0 })
  const scan = storage.scan
  storage.scan = async () => { throw Error("storage offline") }
  await assert.rejects(captures.sweep(async () => { throw { status: 404 } }))
  assert.equal(storage.data.size, 1)
  storage.scan = scan
  const remove = storage.remove
  storage.remove = async () => { throw Error("storage offline") }
  await assert.rejects(captures.sweep(async () => { throw { status: 404 } }))
  assert.equal(storage.data.size, 1)
  assert.equal(captures.deleting.size, 0)
  storage.remove = remove
  assert.deepEqual(await captures.sweep(async () => { throw { status: 404 } }), { removed: 1 })
})

test("removal waits for queued writes and suppresses captures during deletion", async () => {
  const storage = memoryStorage()
  const captures = new RequestSnapshots(storage)
  const snapshot = snapshotFromRequestBody({ input: "q" })
  await captures.capture("s", [], null, snapshot)
  let release
  let started
  const writing = new Promise((resolve) => { started = resolve })
  const barrier = new Promise((resolve) => { release = resolve })
  const set = storage.set
  storage.set = async (...args) => { started(); await barrier; await set(...args) }
  const save = captures.set("s", "a", snapshot)
  await writing
  const removal = captures.remove("s")
  await captures.capture("s", [{ id: "b", type: "assistant" }], null, snapshot)
  await captures.set("s", "b", snapshot)
  release()
  await Promise.all([save, removal])
  assert.equal(storage.data.size, 0)
  assert.equal(captures.pending.size, 0)
  assert.equal(captures.sessions.size, 0)
  assert.equal(captures.writing.size, 0)
})

test("removal waits for in-flight loads and overlapping sweeps coalesce", async () => {
  const storage = memoryStorage()
  let release
  const barrier = new Promise((resolve) => { release = resolve })
  storage.get = async () => { await barrier; return { requests: [] } }
  const captures = new RequestSnapshots(storage)
  const load = captures.get("s")
  const remove = captures.remove("s")
  release()
  await Promise.all([load, remove])
  assert.equal(captures.sessions.size, 0)
  storage.data.set("requests-v1/s", { requests: [] })
  let resume
  const probeBarrier = new Promise((resolve) => { resume = resolve })
  let calls = 0
  const probe = async () => { calls++; await probeBarrier; throw { status: 404 } }
  const first = captures.sweep(probe)
  const second = captures.sweep(probe)
  resume()
  assert.deepEqual(await Promise.all([first, second]), [{ removed: 1 }, { removed: 1 }])
  assert.equal(calls, 1)
})

test("server sweeps on startup and hourly, then cancels its timer on unload", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const storage = memoryStorage()
  storage.data.set("requests-v1/startup", { requests: [] })
  const probes = []
  const ctx = {
    storage,
    session: {
      async get({ sessionID }) { probes.push(sessionID); throw { status: 404 } },
      async hook() { return { dispose() {} } },
    },
    rpc: { register() { return { unregister() {} } } },
  }
  const dispose = await plugin.setup(ctx)
  assert.equal(storage.data.size, 0)
  storage.data.set("requests-v1/hourly", { requests: [] })
  t.mock.timers.tick(60 * 60 * 1000)
  await new Promise(setImmediate)
  assert.equal(storage.data.size, 0)
  dispose()
  storage.data.set("requests-v1/after-unload", { requests: [] })
  t.mock.timers.tick(60 * 60 * 1000)
  await new Promise(setImmediate)
  assert.deepEqual(probes, ["startup", "hourly"])
  assert.equal(storage.data.size, 1)
})

test("a capture made before record creation binds to the next record, even after plugin reload", async () => {
  const storage = memoryStorage()
  const captures = new RequestSnapshots(storage)
  const previous = answer("old", 500)
  const snapshot = snapshotFromRequestBody({ input: "new request" }, {}, 1000)
  assert.equal(await captures.capture("s", [previous], null, snapshot), null)
  assert.equal((await captures.get("s")).size, 0, "not assigned to old usage")
  const next = { ...answer("next", 600), time: { created: 999 } }
  const reloaded = new RequestSnapshots(storage)
  const bound = await reloaded.reconcile("s", [previous, next])
  assert.ok(bound.has("next"))
  assert.ok(!bound.has("old"))
  assert.equal(reloaded.pending.size, 0)
})

test("retries replace the pending aggregate and requests never bind across a model mismatch", async () => {
  const captures = new RequestSnapshots(memoryStorage())
  const prior = answer("old", 500)
  await captures.capture("s", [prior], { id: "m", providerID: "p" }, snapshotFromRequestBody({ input: "first try" }, {}, 100))
  await captures.capture("s", [prior], { id: "m", providerID: "p" }, snapshotFromRequestBody({ input: "retried" }, {}, 101))
  const next = { ...answer("new", 600), time: { created: 102 }, model: { providerID: "p", id: "m" } }
  const bound = await captures.reconcile("s", [prior, next])
  assert.equal(size(bound.get("new"), "input"), estTokensOf("retried"))
  await captures.capture("s", [prior, next], { id: "m", providerID: "p" }, snapshotFromRequestBody({ input: "later" }, {}, 103))
  await captures.reconcile("s", [prior, next, { ...answer("wrong-model", 1000), time: { created: 104 }, model: { providerID: "p", id: "other" } }])
  assert.ok(!bound.has("wrong-model"))
})

test("report uses the matching request, not the latest system snapshot or compression-cutoff guess", () => {
  const entries = normalizeEntries([
    { id: "u", type: "user", text: "old retained prompt" },
    answer("old", 100),
    answer("compress", 100, [{ type: "tool", name: "compress", state: { status: "completed", input: { content: [{ summary: "superseded summary" }] } } }]),
    answer("a", 1000, [{ type: "text", text: "output" }]),
  ])
  const capture = snapshotFromRequestBody({ messages: [
    { role: "system", content: "actual system" },
    { role: "user", content: "old retained prompt" },
    { role: "user", content: "[Compressed conversation section]\nactual current summary" },
  ] })
  const report = buildContextReport({ entries, requests: new Map([["a", capture]]), snapshot: { buckets: new Map([["fake", { id: "system-prompt", tokens: 5000, count: 1 }]]) } })
  const row = (id) => report.rows.find((r) => r.id === id)?.tokens || 0
  assert.equal(report.accounting, "request")
  assert.equal(row("system-prompt"), estTokensOf("actual system"))
  assert.equal(row("input"), estTokensOf("old retained prompt"))
  assert.equal(row("compaction"), estTokensOf("[Compressed conversation section]\nactual current summary"))
  assert.equal(row("framing"), 0)
  assert.equal(row("output"), 8)
  assert.equal(row("thoughts"), 3)
  assert.equal(report.total, 1011)
  assert.ok(row("unaccounted") > 900, "a genuine unknown stays unknown, never proportionally spread away")
})

test("generated tool calls and executed results are counted separately in current context", () => {
  const call = { type: "tool", name: "read", state: { input: { path: "a" }, content: [{ type: "text", text: "result".repeat(20) }] } }
  const entries = normalizeEntries([answer("a", 200, [call]), { id: "u", type: "user", text: "next" }])
  const capture = snapshotFromRequestBody({ input: "original" })
  const report = buildContextReport({ entries, requests: new Map([["a", capture]]) })
  const row = (id) => report.rows.find((r) => r.id === id)?.tokens || 0
  assert.equal(row("tool-calls"), 8, "the call belongs to exact generated output")
  assert.equal(row("tool-results"), estTokensOf("result".repeat(20)), "results aren't model-generated")
  assert.equal(report.trailing, estTokensOf("result".repeat(20)) + estTokensOf("next"))
  assert.equal(report.total, 211 + report.trailing)
})

test("histogram matches separate captures to their own requests and leaves uncaptured history alone", () => {
  const entries = normalizeEntries([answer("a", 1000), answer("b", 2000), answer("c", 3000)])
  const a = snapshotFromRequestBody({ messages: [{ role: "system", content: "small" }] })
  const b = snapshotFromRequestBody({ messages: [{ role: "system", content: "larger system" }] })
  const history = buildHistorySeries({ entries, requests: new Map([["a", a], ["b", b]]) })
  assert.deepEqual(history.points.map((p) => p.total), [1000, 2000, 3000])
  assert.deepEqual(history.points.map((p) => p.accounting), ["request", "request", "transcript"])
  for (const [i, capture] of [a, b].entries()) {
    assert.equal(history.points[i].segments.find((s) => s.id === "system-prompt").tokens, size(capture, "system-prompt"))
    assert.ok(!history.points[i].segments.some((s) => s.id === "framing"))
  }
})

test("request captures remember exact prompt and generated totals so history survives compaction", async () => {
  const storage = memoryStorage()
  const capture = snapshotFromRequestBody({ input: "hello" })
  capture.prompt = 1234
  capture.generated = 11
  await new RequestSnapshots(storage).set("s", "a", capture)
  const reloaded = await new RequestSnapshots(storage).get("s")
  assert.equal(reloaded.get("a").prompt, 1234)
  assert.equal(reloaded.get("a").generated, 11)
})

test("reconcile annotates stored captures before their records leave the projected context", async () => {
  const storage = memoryStorage()
  const captures = new RequestSnapshots(storage)
  await captures.set("s", "a", snapshotFromRequestBody({ input: "p" }))
  const annotated = await captures.reconcile("s", [answer("a", 1234)])
  assert.equal(annotated.get("a").prompt, 1234)
  assert.equal(annotated.get("a").generated, 11)
  const reloaded = await new RequestSnapshots(storage).get("s")
  assert.equal(reloaded.get("a").prompt, 1234, "the annotation is persisted, not only cached")
})

test("binding a pending capture records the exact prompt of its record", async () => {
  const captures = new RequestSnapshots(memoryStorage())
  const prior = answer("prior", 500)
  await captures.capture("s", [prior], { id: "m", providerID: "p" }, snapshotFromRequestBody({ input: "pending" }, {}, 100))
  const next = { ...answer("next", 600), time: { created: 101 }, model: { providerID: "p", id: "m" } }
  const bound = await captures.reconcile("s", [prior, next])
  assert.equal(bound.get("next").prompt, 600)
  assert.equal(bound.get("next").generated, 11)
})

test("HTTP observer clones the body, skips auxiliary calls, and never throws into dispatch", async () => {
  const hooks = new Map()
  const storage = memoryStorage()
  const ctx = {
    storage,
    session: { async hook(name, fn) { hooks.set(name, fn); return { dispose() {} } }, async context() { return [{ id: "a", type: "assistant" }] } },
    rpc: { register() { return { unregister() {} } } },
  }
  const dispose = await plugin.setup(ctx)
  const request = new Request("https://example.invalid/generate", { method: "POST", body: JSON.stringify({ input: "private prompt" }) })
  await hooks.get("http.request")({ kind: "title", sessionID: "s", request })
  assert.equal(storage.data.size, 0)
  await hooks.get("http.request")({ kind: "primary", sessionID: "s", request })
  assert.equal(request.bodyUsed, false, "provider can still read its original body")
  assert.ok((await new RequestSnapshots(storage).get("s")).has("a"))
  await hooks.get("http.request")({ kind: "primary", sessionID: "s", request: new Request("https://example.invalid", { method: "POST", body: "not json" }) })
  assert.equal(storage.data.size, 1)
  dispose()
})
