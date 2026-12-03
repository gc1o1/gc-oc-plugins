import test from "node:test"
import assert from "node:assert/strict"
import plugin from "../index.js"

async function harness({ generate = async () => ({ text: " and add tests" }), options = {}, session } = {}) {
  let handlers, removed = false
  const generations = []
  const contextCalls = []
  const cleanup = await plugin.setup({
    options: { model: "example/fast", ...options },
    rpc: { register(contract, h) { assert.equal(contract.id, "prompt-complete"); handlers = h; return { unregister() { removed = true } } } },
    generate: { async text(input, requestOptions) { generations.push({ input, requestOptions }); return generate(input, requestOptions) } },
    session: { async context(input) { contextCalls.push(input); if (session instanceof Error) throw session; return session } },
  })
  const rpc = { signal: new AbortController().signal, error(code, message, data) {
    assert.equal(typeof data, "string", "declared RPC error data must match its schema")
    return new Error(code + ": " + message)
  } }
  return {
    generations, cleanup, contextCalls,
    call: (prefix, signal = rpc.signal) => handlers.complete({ prefix }, { ...rpc, signal }),
    callContext: (prefix, sessionID) => handlers.complete({ prefix, sessionID }, rpc),
    get removed() { return removed },
  }
}

test("RPC generation is stateless, explicitly modeled, bounded and cleaned up", async () => {
  const h = await harness()
  const out = await h.call("Please improve this function")
  assert.deepEqual(out.suffixes, [" and add tests"])
  assert.equal(out.model, "example/fast")
  assert.equal(h.generations.length, 1)
  assert.deepEqual(h.generations[0].input.model, { providerID: "example", id: "fast" })
  assert.deepEqual(Object.keys(h.generations[0].input).sort(), ["model", "prompt"])
  assert.ok(h.generations[0].requestOptions.signal instanceof AbortSignal)
  await h.cleanup()
  assert.equal(h.removed, true)
})

test("a top-level variant is applied to the generation model ref", async () => {
  const h = await harness({ options: { variant: "high" } })
  const out = await h.call("Please improve this function")
  // The response model string stays "provider/id" (no variant folded into it).
  assert.equal(out.model, "example/fast")
  assert.deepEqual(h.generations[0].input.model, { providerID: "example", id: "fast", variant: "high" })
  await h.cleanup()
})

test("a trimmed variant is applied and whitespace-only is treated as no effort", async () => {
  const h = await harness({ options: { variant: "  low  " } })
  await h.call("Please improve this function")
  assert.deepEqual(h.generations[0].input.model, { providerID: "example", id: "fast", variant: "low" })
  const h2 = await harness({ options: { variant: "   " } })
  await h2.call("Please improve this function")
  assert.deepEqual(h2.generations[0].input.model, { providerID: "example", id: "fast" })
  assert.equal("variant" in h2.generations[0].input.model, false)
  await h.cleanup()
  await h2.cleanup()
})

test("one reply is parsed into cleaned, de-duplicated candidates", async () => {
  const h = await harness({ generate: async () => ({ text: "1. and add tests\n2. to be safe\n3. and add tests\n4. (empty)" }) })
  const out = await h.call("Please improve this function")
  assert.deepEqual(out.suffixes, [" and add tests", " to be safe"])
  await h.cleanup()
})

test("no accidental expensive default model", async () => {
  const h = await harness({ options: { model: "" } })
  await assert.rejects(h.call("Fix this"), /Configure a fast completion model/)
  assert.equal(h.generations.length, 0)
  await h.cleanup()
})

test("server rechecks eligibility independently of UI", async () => {
  const h = await harness()
  assert.deepEqual((await h.call("/review")).suffixes, [])
  assert.equal(h.generations.length, 0)
  await h.call("Fix this function")
  await h.call("Now do something else")
  await h.cleanup()
})

test("concurrent request is rejected, cancellation reaches generation", async () => {
  let resolve
  const h = await harness({ generate: () => new Promise(r => { resolve = r }) })
  const abort = new AbortController()
  const pending = h.call("Please fix this", abort.signal)
  await assert.rejects(h.call("Another prefix"), /already running/)
  abort.abort()
  assert.equal(h.generations[0].requestOptions.signal.aborted, true)
  resolve({ text: " should be ignored" })
  await assert.rejects(pending, /cancelled/)
  await h.cleanup()
})

test("provider error releases single-flight guard", async () => {
  let count = 0
  const h = await harness({ generate: async () => { if (++count === 1) throw new Error("provider down"); return { data: { text: " safely" } } } })
  await assert.rejects(h.call("Fix this"), /provider down/)
  assert.deepEqual((await h.call("Fix this again")).suffixes, [" safely"])
  await h.cleanup()
})

test("session context reaches the prompt when available", async () => {
  const h = await harness({ session: { data: { messages: [
    { role: "user", content: [{ type: "text", text: "Let's fix the parser bug" }] },
    { role: "assistant", content: [{ type: "text", text: "Sure, which file?" }] },
  ] } } })
  const out = await h.callContext("Please patch the", "ses_123")
  assert.deepEqual(out.suffixes, [" and add tests"])
  assert.deepEqual(h.contextCalls, [{ sessionID: "ses_123" }])
  assert.match(h.generations[0].input.prompt, /Recent conversation/)
  assert.match(h.generations[0].input.prompt, /user: Let's fix the parser bug/)
  await h.cleanup()
})

test("missing or failing session context degrades to a plain completion", async () => {
  const h = await harness({ session: new Error("no session api") })
  const out = await h.callContext("Please patch the", "ses_missing")
  assert.deepEqual(out.suffixes, [" and add tests"])
  assert.equal(h.generations[0].input.prompt.includes("Recent conversation"), false)
  await h.callContext("Please patch this too", "")
  await h.call("Plain call without a session")
  assert.equal(h.contextCalls.length, 1)
  await h.cleanup()
})

test("unload aborts active generation and unregisters RPC", async () => {
  let resolve
  const h = await harness({ generate: () => new Promise(r => { resolve = r }) })
  const pending = h.call("Please fix this")
  await h.cleanup()
  assert.equal(h.generations[0].requestOptions.signal.aborted, true)
  assert.equal(h.removed, true)
  resolve({ text: " should be ignored" })
  await assert.rejects(pending, /cancelled/)
})

test("setup awaits RPC registration, and propagates registration failures", async () => {
  await assert.rejects(plugin.setup({
    options: { model: "example/fast" },
    rpc: { register: async () => { throw new Error("registration failed") } },
  }), /registration failed/)
})
