// Self-contained direct-model client (src/digest-llm.mjs): model-reference
// parsing, provider catalog merging, request/response shaping, and the
// completion runner (fetch injected). Module imports, no source extraction.
import { test } from "node:test"
import assert from "node:assert/strict"

import {
  buildProviderConfig,
  configHeaderMap,
  directCompletion,
  directModelOutputLimit,
  directRequestBody,
  directRequestEffort,
  directRequestPath,
  directResponseText,
  directResponseTruncated,
  directTransportForNpm,
  gatewayModelID,
  modelCatalogEntry,
  normalizeProviderNpm,
  parseModelReference,
  resolveConfigValue,
  resolveDirectModel,
  responsesInput,
  runTextJob,
} from "../src/digest-llm.mjs"

test("parseModelReference splits provider/model[:effort]", () => {
  assert.deepEqual(parseModelReference("acme/model-a"), {
    providerID: "acme", modelID: "model-a", effort: null,
  })
  assert.deepEqual(parseModelReference("p/m:high"), { providerID: "p", modelID: "m", effort: "high" })
  assert.deepEqual(parseModelReference(" p/m "), { providerID: "p", modelID: "m", effort: null })
  assert.deepEqual(parseModelReference({ providerID: "p", modelID: "m", effort: "low" }),
    { providerID: "p", modelID: "m", effort: "low" })
  assert.deepEqual(parseModelReference({ providerID: "p", modelID: "m" }),
    { providerID: "p", modelID: "m", effort: null })
  // Anything that is not provider/model is null (the chain walks on).
  assert.equal(parseModelReference("m"), null)
  assert.equal(parseModelReference("/m"), null)
  assert.equal(parseModelReference("p/"), null)
  assert.equal(parseModelReference("p/m:bad suffix!"), null)
  assert.equal(parseModelReference(42), null)
  assert.equal(parseModelReference(undefined), null)
})

// Hand-made pc fixture: alias key "fast" carries its operating point, the
// entries carry no npm (provider-level npm applies), as with sparse metadata.
function pcFixture() {
  return {
    provider: {
      acme: {
        npm: "@ai-sdk/openai-compatible",
        models: {
          "model-a": { id: "model-a", limit: { output: 2048 }, options: {} },
          "fast": { id: "model-b", limit: { output: 1024 }, options: { effort: "low" } },
          "no-limit": { id: "no-limit", options: {} },
        },
        options: { baseURL: "https://gateway.example/api/", apiKey: "k" },
      },
    },
    smallModel: { providerID: "acme", modelID: "model-a", effort: null },
    smallModelRef: "acme/model-a",
  }
}

test("gatewayModelID resolves alias keys and passes real models through", () => {
  const pc = pcFixture()
  assert.equal(gatewayModelID(pc.provider.acme, "fast"), "model-b")
  assert.equal(gatewayModelID(pc.provider.acme, "model-a"), "model-a")
  assert.equal(gatewayModelID(pc.provider.acme, "unknown"), "unknown")
  assert.equal(gatewayModelID(null, "x"), "x")
})

test("directRequestEffort keeps alias operating points only", () => {
  const pc = pcFixture()
  // Explicit :effort wins over everything.
  assert.equal(directRequestEffort(pc.provider.acme, "fast", "high"), "high")
  // A config alias's baked effort survives the direct path…
  assert.equal(directRequestEffort(pc.provider.acme, "fast", null), "low")
  // …but a real model's baked default must not leak into direct calls.
  assert.equal(directRequestEffort(pc.provider.acme, "model-a", null), null)
})

test("directModelOutputLimit reads the advertised limit or null", () => {
  const pc = pcFixture()
  assert.equal(directModelOutputLimit(pc.provider.acme, "model-a"), 2048)
  assert.equal(directModelOutputLimit(pc.provider.acme, "no-limit"), null)
  assert.equal(directModelOutputLimit(pc.provider.acme, "absent"), null)
  assert.equal(directModelOutputLimit(null, "x"), null)
})

test("provider packages map to the wire transports", () => {
  assert.equal(normalizeProviderNpm("@opencode/ai/providers/openai-compatible"), "@ai-sdk/openai-compatible")
  assert.equal(normalizeProviderNpm("@opencode/ai/providers/openai"), "@ai-sdk/openai")
  assert.equal(normalizeProviderNpm("vendor-anthropic-ai"), "@ai-sdk/anthropic")
  assert.equal(normalizeProviderNpm(""), null)
  assert.equal(directTransportForNpm("@ai-sdk/openai-compatible"), "chat")
  assert.equal(directTransportForNpm("@ai-sdk/openai"), "responses")
  assert.equal(directTransportForNpm("@ai-sdk/anthropic"), null)
  assert.equal(directTransportForNpm(undefined), null)
})

test("modelCatalogEntry projects the gateway name and never the apiKey", () => {
  const entry = modelCatalogEntry({
    id: "alias-key", modelID: "gateway-name",
    settings: { reasoningEffort: "high", apiKey: "SECRET" },
    limit: { context: 100000, output: 4096 },
  }, "@ai-sdk/openai-compatible")
  assert.equal(entry.id, "gateway-name")
  assert.deepEqual(entry.limit, { context: 100000, output: 4096 })
  assert.deepEqual(entry.options, { reasoningEffort: "high" })
  assert.equal(entry.provider.npm, "@ai-sdk/openai-compatible")
  assert.equal(JSON.stringify(entry).includes("SECRET"), false)
  // Client-normalized models keep the raw catalog entry under `raw`.
  assert.equal(modelCatalogEntry({ raw: { id: "x" } }).id, "x")
})

test("buildProviderConfig merges catalogs and the default model", () => {
  const pc = buildProviderConfig({
    providers: [{
      id: "acme", name: "Acme", package: "@opencode/ai/providers/openai-compatible",
      settings: { apiKey: "from-provider", baseURL: "https://a/" },
    }],
    configDocuments: [{ info: { providers: { acme: { settings: { apiKey: "from-config", baseURL: "https://gateway.example" } } } } }],
    models: [{
      id: "model-a", providerID: "acme", package: "@opencode/ai/providers/openai-compatible",
      limit: { output: 2048 },
    }],
    defaultModel: { id: "model-a", providerID: "acme", settings: { reasoningEffort: "medium" } },
  })
  // Config documents carry the authoritative provider settings.
  assert.equal(pc.provider.acme.options.apiKey, "from-config")
  assert.equal(pc.provider.acme.options.baseURL, "https://gateway.example")
  assert.equal(pc.provider.acme.npm, "@ai-sdk/openai-compatible")
  assert.equal(pc.provider.acme.models["model-a"].limit.output, 2048)
  assert.deepEqual(pc.smallModel, { providerID: "acme", modelID: "model-a", effort: "medium" })
  assert.equal(pc.smallModelRef, "acme/model-a")
  const empty = buildProviderConfig({})
  assert.deepEqual(empty.provider, {})
  assert.equal(empty.smallModel, undefined)
  assert.equal(empty.smallModelRef, undefined)
})

test("resolveDirectModel resolves alias-safe, effort-aware endpoints", () => {
  const pc = pcFixture()
  const plain = resolveDirectModel(pc, ["acme/model-a"])
  assert.equal(plain.model.gatewayModel, "model-a")
  assert.equal(plain.model.outputLimit, 2048)
  assert.equal(plain.transport, "chat")
  assert.equal(plain.baseURL, "https://gateway.example/api") // trailing slash stripped
  assert.equal(plain.apiKey, "k")
  assert.equal(plain.ref, "acme/model-a")
  assert.equal(plain.effort, null)

  const alias = resolveDirectModel(pc, ["acme/fast"])
  assert.equal(alias.model.gatewayModel, "model-b")
  assert.equal(alias.model.outputLimit, 1024)
  assert.equal(alias.effort, "low")

  const explicit = resolveDirectModel(pc, ["acme/model-a:high"])
  assert.equal(explicit.effort, "high")

  // An unknown model walks to the server default instead of 404ing.
  const fallback = resolveDirectModel(pc, ["typo/nope"])
  assert.equal(fallback.ref, "acme/model-a")
  const empty = resolveDirectModel(pc, [""])
  assert.equal(empty.ref, "acme/model-a")
  assert.equal(resolveDirectModel(null, ["acme/model-a"]), null)
})

test("resolveDirectModel refuses unsupported transports and missing base URLs", () => {
  const badNpm = pcFixture()
  badNpm.provider.acme.npm = "@ai-sdk/anthropic"
  assert.equal(resolveDirectModel(badNpm, ["acme/model-a"]), null)
  const noURL = pcFixture()
  delete noURL.provider.acme.options.baseURL
  assert.equal(resolveDirectModel(noURL, ["acme/model-a"]), null)
  const noModel = { provider: {} }
  assert.equal(resolveDirectModel(noModel, ["acme/model-a"]), null)
})

test("config values: {env:NAME} resolution and header filtering", () => {
  process.env.TEST_LLM_API_KEY = "s3cret"
  assert.equal(resolveConfigValue("{env:TEST_LLM_API_KEY}"), "s3cret")
  assert.equal(resolveConfigValue("{env:TEST_LLM_API_KEY_MISSING}"), "")
  assert.equal(resolveConfigValue("plain"), "plain")
  const pc = pcFixture()
  pc.provider.acme.options.apiKey = "{env:TEST_LLM_API_KEY}"
  assert.equal(resolveDirectModel(pc, ["acme/model-a"]).apiKey, "s3cret")
  delete process.env.TEST_LLM_API_KEY
  assert.deepEqual(configHeaderMap({ a: "1", b: 2, c: undefined }), { a: "1" })
  assert.deepEqual(configHeaderMap(null), {})
})

test("directRequestBody builds chat or responses bodies", () => {
  const chat = { transport: "chat", model: { modelID: "m", gatewayModel: "gm", outputLimit: null }, effort: null }
  assert.deepEqual(directRequestBody(chat, [{ role: "user", content: "hi" }], undefined), {
    model: "gm", messages: [{ role: "user", content: "hi" }],
  })
  // maxTokens is a runaway guard: kept below the advertised output limit…
  const capped = { ...chat, model: { ...chat.model, outputLimit: 4096 } }
  assert.equal(directRequestBody(capped, [], 1024).max_tokens, 1024)
  // …and dropped at it (some providers hard-reject an oversized cap).
  assert.equal("max_tokens" in directRequestBody(capped, [], 4096), false)
  // Effort rides in the provider-specific reasoning field, never the name.
  assert.equal(directRequestBody({ ...chat, effort: "high" }, [], undefined).reasoning_effort, "high")

  const responses = { transport: "responses", model: { modelID: "m", gatewayModel: "gm" }, effort: "low" }
  const body = directRequestBody(responses, [{ role: "system", content: "s" }], 100)
  assert.equal(body.model, "gm")
  // system → developer; a string body passes through (upstream semantics).
  assert.deepEqual(body.input, [{ role: "developer", content: "s" }])
  // Array content maps to input_text parts (non-text parts are dropped).
  assert.deepEqual(responsesInput([{ role: "user", content: [{ type: "text", text: "a" }, "b", { type: "image_url", image_url: "x" }] }]), [
    { role: "user", content: [{ type: "input_text", text: "a" }, { type: "input_text", text: "b" }] },
  ])
  assert.equal(body.stream, false)
  assert.equal(body.max_output_tokens, 100)
  assert.deepEqual(body.reasoning, { effort: "low" })
  assert.equal(directRequestPath(responses), "/responses")
  assert.equal(directRequestPath(chat), "/chat/completions")
})

test("response text and truncation read both wire shapes", () => {
  assert.equal(directResponseText({ choices: [{ message: { content: "hi" } }] }), "hi")
  assert.equal(directResponseText({ choices: [{ message: { content: [{ text: "a" }, { text: "b" }] } }] }), "ab")
  assert.equal(directResponseText({ choices: [{ text: "fallback" }] }), "fallback")
  assert.equal(directResponseText({ output_text: "rt" }, "responses"), "rt")
  assert.equal(directResponseText({ output: [{ content: [{ type: "output_text", text: "x" }] }] }, "responses"), "x")
  assert.equal(directResponseTruncated({ choices: [{ finish_reason: "length" }] }), true)
  assert.equal(directResponseTruncated({ choices: [{ finish_reason: "stop" }] }), false)
  assert.equal(directResponseTruncated({ status: "incomplete" }, "responses"), true)
})

test("directCompletion posts, authorizes, and extracts", async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: "pretty" } }] }) }
  }
  const out = await directCompletion(
    { transport: "chat", baseURL: "https://gateway.example", apiKey: "secret", model: { modelID: "m", gatewayModel: "gm" } },
    [{ role: "user", content: "hi" }], undefined, { fetchImpl })
  assert.equal(out.text, "pretty")
  assert.equal(out.truncated, false)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, "https://gateway.example/chat/completions")
  assert.equal(calls[0].init.headers.authorization, "Bearer secret")
  assert.equal(JSON.parse(calls[0].init.body).model, "gm")
})

test("direct completion rejects structured calls without executing or exposing them", async () => {
  const payloads = [
    { transport: "chat", result: { choices: [{ message: { content: "- apparently valid", tool_calls: [{ function: { arguments: "PRIVATE_COMMAND_123" } }] } }] } },
    { transport: "chat", result: { choices: [{ message: { content: null, function_call: { arguments: "PRIVATE_COMMAND_123" } } }] } },
    { transport: "responses", result: { output_text: "- apparently valid", output: [{ type: "function_call", arguments: "PRIVATE_COMMAND_123" }] } },
    ...["mcp_call", "web_search_call", "file_search_call", "computer_call", "code_interpreter_call", "image_generation_call", "local_shell_call", "shell_call", "apply_patch_call", "custom_tool_call"].map((type) => ({
      transport: "responses", result: { output_text: "- apparently valid", output: [{ type, arguments: "PRIVATE_COMMAND_123" }] },
    })),
  ]
  for (const { transport, result } of payloads) {
    let calls = 0
    const fetchImpl = async (url, init) => {
      calls += 1
      assert.equal("tools" in JSON.parse(init.body), false)
      return { ok: true, text: async () => JSON.stringify(result) }
    }
    await assert.rejects(
      () => directCompletion({ transport, baseURL: "https://gateway.example", model: { modelID: "m" } }, [], undefined, { fetchImpl }),
      (error) => /structured tool call/.test(error.message) && !error.message.includes("PRIVATE_COMMAND_123"),
    )
    assert.equal(calls, 1)
  }
  const empty = await directCompletion(
    { transport: "chat", baseURL: "https://gateway.example", model: { modelID: "m" } }, [], undefined,
    { fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: null } }] }) }) },
  )
  assert.equal(empty.text, "")
  const ordinary = await directCompletion(
    { transport: "responses", baseURL: "https://gateway.example", model: { modelID: "m" } }, [], undefined,
    { fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify({ output: [
      { type: "reasoning", summary: [] },
      { type: "message", content: [{ type: "output_text", text: "- Good outline" }] },
    ] }) }) },
  )
  assert.equal(ordinary.text, "- Good outline")
})

test("directCompletion surfaces HTTP status without the provider body", async () => {
  const secret = "PROVIDER_SECRET_RESPONSE_BODY_42"
  const fetchImpl = async () => ({
    ok: false,
    status: 503,
    text: async () => JSON.stringify({ error: { message: secret }, echo: "user prompt contents" }),
  })
  await assert.rejects(
    () => directCompletion(
      { transport: "chat", baseURL: "https://gateway.example", model: { modelID: "m" } }, [], undefined, { fetchImpl }),
    (error) => {
      assert.equal(error.status, 503)
      assert.match(error.message, /HTTP 503/)
      assert.doesNotMatch(error.message, new RegExp(secret))
      assert.doesNotMatch(error.message, /user prompt contents/)
      return true
    })
})

test("directCompletion does not leak a malformed provider body", async () => {
  const secret = "MALFORMED_BODY_SECRET_99"
  const fetchImpl = async () => ({ ok: true, status: 200, text: async () => `<html>${secret}</html>` })
  await assert.rejects(
    () => directCompletion(
      { transport: "chat", baseURL: "https://gateway.example", model: { modelID: "m" } }, [], undefined, { fetchImpl }),
    (error) => {
      assert.match(error.message, /invalid JSON/)
      assert.doesNotMatch(error.message, new RegExp(secret))
      return true
    })
})

test("directCompletion's deadline covers a stalled connect and body", async () => {
  // Stalled connect: the fetch promise only settles through its signal.
  const stalledConnect = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(init.signal.reason ?? new Error("aborted")), { once: true })
  })
  await assert.rejects(
    () => directCompletion(
      { transport: "chat", baseURL: "https://gateway.example", model: { modelID: "m" } }, [], undefined,
      { fetchImpl: stalledConnect, timeoutMs: 30 }),
    /timeout/)
  // Stalled body: headers arrived, the read never finishes.
  const stalledBody = async () => ({ ok: true, status: 200, text: () => new Promise(() => {}) })
  await assert.rejects(
    () => directCompletion(
      { transport: "chat", baseURL: "https://gateway.example", model: { modelID: "m" } }, [], undefined,
      { fetchImpl: stalledBody, timeoutMs: 30 }),
    /timeout/)
})

test("runTextJob resolves tiers and degrades when nothing resolves", async () => {
  const fetchImpl = async () => ({
    ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: "p" } }] }),
  })
  const pc = pcFixture()
  const pinned = await runTextJob({ pc, ref: "acme/model-a", messages: [], fetchImpl })
  assert.equal(pinned.text, "p")
  assert.equal(pinned.disabled, false)
  assert.equal(pinned.source, "ref")
  assert.equal(pinned.model.gatewayModel, "model-a")

  const unpinned = await runTextJob({ pc, ref: "", messages: [], fetchImpl })
  assert.equal(unpinned.source, "small_model")
  assert.equal(unpinned.ref, "acme/model-a")

  const dead = await runTextJob({ pc: { provider: {} }, ref: "x/y", messages: [], fetchImpl })
  assert.equal(dead.disabled, true)
  assert.equal(dead.text, "")
  assert.equal(dead.source, null)

  // A fallbackRef lets the caller give the server-default model an effort
  // without pinning its name; an explicit effort on the primary ref wins.
  const bodies = []
  const capture = async (_url, init) => {
    bodies.push(JSON.parse(init.body))
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: "p" } }] }) }
  }
  const fallback = await runTextJob({ pc, ref: "", fallbackRef: "acme/model-a:low", messages: [], fetchImpl: capture })
  assert.equal(fallback.source, "small_model")
  assert.equal(bodies[0].reasoning_effort, "low")
  const explicit = await runTextJob({ pc, ref: "acme/model-a:high", fallbackRef: "acme/model-a:low", messages: [], fetchImpl: capture })
  assert.equal(explicit.source, "ref")
  assert.equal(bodies[1].reasoning_effort, "high")
})
