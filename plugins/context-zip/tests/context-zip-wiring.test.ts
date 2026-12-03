import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import plugin from "../index.ts"
import { POST_COMPRESS_SEAL, POST_RETRIEVE_SEAL } from "../src/prompts.ts"

type Hook = (event: any) => unknown

const TEST_TMP = path.join(tmpdir(), "opencode")
mkdirSync(TEST_TMP, { recursive: true })

async function loadPlugin() {
  const root = mkdtempSync(path.join(TEST_TMP, "cz-wiring-"))
  const prev = process.env.CONTEXT_ZIP_STORAGE_DIR
  const prevConfig = process.env.XDG_CONFIG_HOME
  const prevState = process.env.XDG_STATE_HOME
  const prevHome = process.env.HOME
  process.env.CONTEXT_ZIP_STORAGE_DIR = root
  process.env.XDG_CONFIG_HOME = path.join(root, "config")
  process.env.XDG_STATE_HOME = path.join(root, "state")
  process.env.HOME = path.join(root, "home")
  const session = new Map<string, Hook>()
  const aisdk = new Map<string, Hook>()
  const registration = { dispose: async () => {} }
  const providerTransforms: ((editor: any) => void)[] = []
  const notifications: { message: string }[] = []
  const host: { entries: any[]; models: any[] } = { entries: [], models: [] }
  const tools = new Map<string, any>()
  const ctx = {
    location: { directory: root, project: { id: "p", directory: root, canonical: root } },
    session: {
      hook: async (name: string, fn: Hook) => (session.set(name, fn), registration),
      get: async () => ({}),
      context: async () => host.entries,
    },
    aisdk: { hook: async (name: string, fn: Hook) => (aisdk.set(name, fn), registration) },
    model: { list: async () => host.models },
    provider: { transform: async (fn: (editor: any) => void) => (providerTransforms.push(fn), registration) },
    tool: { transform: async (fn: (editor: any) => void) => {
      fn({ add: (tool: any) => tools.set(tool.name, tool) })
      return registration
    } },
    rpc: {
      register: async () => ({
        events: {
          emit: async (_event: string, data: { message: string }) => {
            notifications.push(data)
          },
        },
        dispose: async () => {},
      }),
    },
  }
  await (plugin as any).setup(ctx)
  const cleanup = () => {
    if (prev === undefined) delete process.env.CONTEXT_ZIP_STORAGE_DIR
    else process.env.CONTEXT_ZIP_STORAGE_DIR = prev
    if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = prevConfig
    if (prevState === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = prevState
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
  const configure = (compress: Record<string, unknown>) => {
    mkdirSync(path.join(root, ".opencode"), { recursive: true })
    writeFileSync(path.join(root, ".opencode", "context-zip.jsonc"), JSON.stringify({ compress }))
  }
  return { session, aisdk, providerTransforms, notifications, tools, host, root, configure, cleanup }
}

const leak = readFileSync(new URL("./fixtures/leaked-call.txt", import.meta.url), "utf8")

test("setup registers every output boundary", async () => {
  const { session, aisdk, cleanup } = await loadPlugin()
  try {
    assert.ok(session.has("http.response"))
    assert.ok(session.has("experimental.ws.handshake"))
    assert.ok(aisdk.has("language"))
  } finally {
    cleanup()
  }
})

test("the registered http.response hook scrubs a native chat stream", async () => {
  const { session, cleanup } = await loadPlugin()
  try {
    const frames = [
      { choices: [{ index: 0, delta: { content: "Done. " + leak }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ]
    const body = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n"
    const event = {
      request: new Request("https://llm.example/v1/chat/completions", { method: "POST" }),
      response: new Response(body, { headers: { "content-type": "text/event-stream" } }),
    }
    await session.get("http.response")!(event)
    const text = await event.response.text()
    assert.match(text, /Done\./)
    // The visible text carries no call syntax at all. The leaked compress call
    // is not spilled either: it is REPLAYED as a real tool_calls entry (its
    // arguments are structural, not visible text).
    const parsed = text
      .split("\n\n")
      .map((frame) => frame.replace(/^data: /, ""))
      .filter((data) => data.startsWith("{"))
      .map((data) => JSON.parse(data))
    const contents = parsed
      .flatMap((frame) => (frame.choices ?? []).map((choice: { delta?: { content?: string } }) => choice.delta?.content ?? ""))
      .join("")
    assert.doesNotMatch(contents, /invoke|parameter|startId|summary/)
    assert.ok(
      parsed.some((frame) => frame.choices?.[0]?.delta?.tool_calls?.length > 0),
      "the leaked own call is replayed as a real tool call",
    )
  } finally {
    cleanup()
  }
})

test("the stripped-call notification is debug-only (debugNotifications)", async () => {
  const { session, notifications, root, cleanup } = await loadPlugin()
  try {
    const fireStrip = async () => {
      const frame = { choices: [{ index: 0, delta: { content: "Done. " + leak }, finish_reason: null }] }
      const body = `data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`
      const event = {
        sessionID: "ses_guard",
        kind: "primary",
        request: new Request("https://llm.example/v1/chat/completions", { method: "POST" }),
        response: new Response(body, { headers: { "content-type": "text/event-stream" } }),
      }
      await session.get("http.response")!(event)
      await event.response.text()
    }
    await fireStrip()
    assert.equal(notifications.length, 0, "silent by default")
    mkdirSync(path.join(root, ".opencode"), { recursive: true })
    writeFileSync(
      path.join(root, ".opencode", "context-zip.jsonc"),
      '{ "debugNotifications": true }\n',
      "utf8",
    )
    await fireStrip()
    assert.equal(notifications.length, 1, "toasted once the user opts into debugging info")
    assert.match(notifications[0]!.message, /output guard removed a tool call/)
  } finally {
    cleanup()
  }
})

test("every provider is pinned to HTTP transport", async () => {
  const { providerTransforms, cleanup } = await loadPlugin()
  try {
    const providers: Record<string, any> = {
      openai: { id: "openai", settings: { transport: "websocket", baseURL: "u" } },
      acme: { id: "acme" },
    }
    const editor = {
      list: () => Object.values(providers).map((provider) => ({ provider, models: new Map() })),
      update: (id: string, fn: (provider: any) => void) => fn(providers[id]),
    }
    assert.equal(providerTransforms.length, 1)
    providerTransforms[0](editor)
    assert.deepEqual(providers.openai.settings, { transport: "http", baseURL: "u" })
    assert.deepEqual(providers.acme.settings, { transport: "http" })
  } finally {
    cleanup()
  }
})

test("the registered WebSocket handshake hook refuses the unguarded transport", async () => {
  const { session, cleanup } = await loadPlugin()
  try {
    assert.throws(() => session.get("experimental.ws.handshake")!({ url: "wss://x", headers: {} }), /HTTP transport/)
  } finally {
    cleanup()
  }
})

test("the registered aisdk.language hook wraps the model", async () => {
  const { aisdk, cleanup } = await loadPlugin()
  try {
    const language = {
      specificationVersion: "v3",
      doGenerate: async () => ({ content: [{ type: "text", text: "ok " + leak }], finishReason: "stop" }),
    }
    const input: any = { model: { id: "m" }, language }
    await aisdk.get("language")!(input)
    assert.notEqual(input.language, language)
    const result = await input.language.doGenerate({})
    assert.equal(result.content[0].text, "ok")
  } finally {
    cleanup()
  }
})

function request(sessionID: string, messages: any[] = [{ id: "u1", role: "user", content: [{ type: "text", text: "continue" }] }], maxTokens?: number) {
  return { sessionID, system: [], messages, tools: {}, model: { providerID: "p", id: "m" }, options: { maxTokens } }
}

const measured = (n: number, tokens = 120000) => ({ id: `r${n}`, type: "assistant", time: { completed: n }, tokens: { input: tokens } })
const textOf = (event: ReturnType<typeof request>) => JSON.stringify(event.messages)

test("registered primary/compaction hooks use the identified provider clock, not raw metadata", async () => {
  const { session, host, configure, root, cleanup } = await loadPlugin()
  const sid = "ses_clock_wiring"
  try {
    configure({ nudgeFloor: 50000, nudgeCeiling: 100000, nudgeInterval: 5 })
    host.entries = [measured(1)]
    const send = async (kind = "context") => {
      const event = request(sid)
      await session.get(kind)!(event)
      return event
    }
    const first = textOf(await send())
    assert.match(first, /configured context ceiling is exceeded/)
    assert.doesNotMatch(first, /Configured context ceiling \(including summaries\)|Usable model capacity|Last completed request|Fold target/)
    assert.match(textOf(await send()), /configured context ceiling is exceeded/)
    host.entries.push(measured(2))
    assert.doesNotMatch(textOf(await send("compaction")), /configured context ceiling is exceeded/)
    assert.match(textOf(await send()), /configured context ceiling is exceeded/)
    host.entries.push(measured(3))
    assert.doesNotMatch(textOf(await send()), /configured context ceiling is exceeded/)
    const disk = JSON.parse(readFileSync(path.join(root, `${sid}.json`), "utf8"))
    assert.equal(disk.nudges.ceilingNudges, 2)
    assert.equal(disk.nudges.since, 1)

    // A local metadata count is not a replacement for provider evidence.
    host.entries = []
    const event = request("ses_no_meter_wiring", [{ id: "a1", role: "assistant", metadata: { tokens: { input: 900000 } }, content: [{ type: "text", text: "done" }] }])
    await session.get("context")!(event)
    assert.doesNotMatch(textOf(event), /MODEL CAPACITY WARNING|configured context ceiling is exceeded/)
  } finally { cleanup() }
})

test("registered capacity check reserves configured output, honors overrides and input caps", async () => {
  const { session, host, configure, cleanup } = await loadPlugin()
  try {
    configure({ nudgeFloor: 500000, nudgeCeiling: 500000 })
    host.entries = [measured(1, 180000)]
    host.models = [{ providerID: "p", id: "m", limit: { context: 200000, output: 32000 } }]
    const send = async (maxTokens?: number) => {
      const event = request("ses_capacity_wiring", undefined, maxTokens)
      await session.get("context")!(event)
      return textOf(event)
    }
    assert.match(await send(), /MODEL CAPACITY WARNING/)
    assert.doesNotMatch(await send(8000), /MODEL CAPACITY WARNING/)
    assert.match(await send(64000), /MODEL CAPACITY WARNING/, "override cannot exceed the model's output limit")
    host.models[0].limit.input = 150000
    assert.match(await send(8000), /MODEL CAPACITY WARNING/, "separate input cap remains binding")
    host.models = []
    assert.doesNotMatch(await send(), /MODEL CAPACITY WARNING/, "unknown capacity is not guessed")
  } finally { cleanup() }
})

test("only the real successful compress executor marks pre-fold evidence", async () => {
  const { session, tools, host, root, configure, cleanup } = await loadPlugin()
  const sid = "ses_compress_wiring"
  try {
    configure({ nudgeFloor: 50000, nudgeCeiling: 100000, minSpanTokens: 0 })
    host.entries = [measured(1)]
    const event = request(sid, [
      { id: "old", role: "assistant", content: [{ type: "text", text: "Closed research result. ".repeat(400) }] },
      { id: "latest", role: "user", content: [{ type: "text", text: "Next task" }] },
    ])
    await session.get("context")!(event)
    const state = () => JSON.parse(readFileSync(path.join(root, `${sid}.json`), "utf8"))
    const execute = tools.get("compress").execute
    await assert.rejects(execute({ topic: "bad", content: [{ messageId: "@999@", summary: "bad" }] }, { sessionID: sid, messageID: "r2", id: "bad-call" }))
    assert.equal(state().nudges.compressionResponseId, undefined)
    assert.equal(state().nudges.ceilingNudges, 1)
    await execute({ topic: "closed research", content: [{ messageId: "@1@", summary: "The prior research is complete." }] }, { sessionID: sid, messageID: "r2", id: "good-call" })
    assert.equal(state().nudges.compressionResponseId, "r2")
    assert.equal(state().nudges.ceilingNudges, 1, "a successful call also cannot replenish the burst")
  } finally { cleanup() }
})

test("tool results carry the silence seal and record the housekeeping mark", async () => {
  const { session, tools, host, root, configure, cleanup } = await loadPlugin()
  const sid = "ses_seal_wiring"
  // Injected message refs are built here: the literal token would be collapsed
  // as hidden housekeeping metadata in transit (the tests' AT/A() convention).
  const REF1 = String.fromCharCode(64) + "1" + String.fromCharCode(64)
  try {
    configure({ nudgeFloor: 50000, nudgeCeiling: 100000, minSpanTokens: 0 })
    host.entries = [measured(1)]
    const event = request(sid, [
      { id: "old", role: "assistant", content: [{ type: "text", text: "Closed research result. ".repeat(400) }] },
      { id: "latest", role: "user", content: [{ type: "text", text: "Next task" }] },
    ])
    await session.get("context")!(event)
    const state = () => JSON.parse(readFileSync(path.join(root, `${sid}.json`), "utf8"))
    const compressed = await tools.get("compress").execute(
      { topic: "closed research", content: [{ messageId: REF1, summary: "The prior research is complete." }] },
      { sessionID: sid, messageID: "r2", id: "seal-call" },
    )
    assert.ok(compressed.output.endsWith(POST_COMPRESS_SEAL), "compress output ends with the seal")
    assert.match(compressed.output, /NO message text at all/)
    assert.equal(state().lastHousekeeping.messageID, "r2")
    const retrieved = await tools.get("context_retrieve").execute({ list: true }, { sessionID: sid, messageID: "r3", id: "seal-retrieve" })
    assert.ok(retrieved.output.endsWith(POST_RETRIEVE_SEAL), "retrieve output ends with the seal")
    assert.equal(state().lastHousekeeping.messageID, "r3")
  } finally { cleanup() }
})

test("the registered retrieve tool restores one block per response and the next view shows it", async () => {
  const { session, tools, host, root, configure, cleanup } = await loadPlugin()
  const sid = "ses_restore_wiring"
  const REF1 = String.fromCharCode(64) + "1" + String.fromCharCode(64)
  const REF2 = String.fromCharCode(64) + "2" + String.fromCharCode(64)
  try {
    configure({ nudgeFloor: 50000, nudgeCeiling: 500000, minSpanTokens: 0 })
    host.entries = [measured(1, 120000)]
    const messages = [
      { id: "old", role: "assistant", content: [{ type: "text", text: "RESTORE-ME old result. ".repeat(200) }] },
      { id: "old2", role: "assistant", content: [{ type: "text", text: "SECOND-BLOCK old result. ".repeat(200) }] },
      { id: "latest", role: "user", content: [{ type: "text", text: "Next task" }] },
    ]
    const event = request(sid, messages)
    await session.get("context")!(event)
    await tools.get("compress").execute(
      {
        topic: "first old result",
        content: [{ messageId: REF1, summary: "First old result." }],
      },
      { sessionID: sid, messageID: "old", id: "restore-compress-1" },
    )
    await tools.get("compress").execute(
      {
        topic: "second old result",
        content: [{ messageId: REF2, summary: "Second old result." }],
      },
      { sessionID: sid, messageID: "old2", id: "restore-compress-2" },
    )
    const state = () => JSON.parse(readFileSync(path.join(root, `${sid}.json`), "utf8"))
    const first = await tools.get("context_retrieve").execute(
      { restore: 1 },
      { sessionID: sid, messageID: "r3", id: "restore-1" },
    )
    assert.match(first.output, /Restored block @b1@/)
    assert.ok(first.output.endsWith(POST_RETRIEVE_SEAL))
    const second = await tools.get("context_retrieve").execute(
      { restore: 2 },
      { sessionID: sid, messageID: "r3", id: "restore-2" },
    )
    assert.match(second.output, /Only one block may be restored per assistant response/)
    assert.equal(state().prune.blocks["2"].active, true)
    assert.equal(state().restore.blockNo, 1)

    const next = request(sid, messages)
    await session.get("context")!(next)
    assert.match(textOf(next), /RESTORE-ME/)
    assert.doesNotMatch(textOf(next), /SECOND-BLOCK/)
    assert.equal(state().prune.blocks["1"].userReleased, true)
  } finally { cleanup() }
})

test("the registered retrieve tool exports a block to managed XDG state, not a caller path", async () => {
  const { session, tools, host, root, configure, cleanup } = await loadPlugin()
  const sid = "ses_export_wiring"
  const REF1 = String.fromCharCode(64) + "1" + String.fromCharCode(64)
  try {
    configure({ nudgeFloor: 50000, nudgeCeiling: 100000, minSpanTokens: 0 })
    host.entries = [measured(1, 60000)]
    const messages = [
      { id: "old", role: "assistant", content: [{ type: "text", text: "EXPORT-ME closed research. ".repeat(200) }] },
      { id: "latest", role: "user", content: [{ type: "text", text: "Next task" }] },
    ]
    await session.get("context")!(request(sid, messages))
    await tools.get("compress").execute(
      { topic: "closed research", content: [{ messageId: REF1, summary: "The prior research is complete." }] },
      { sessionID: sid, messageID: "r2", id: "export-compress" },
    )
    const exported = await tools.get("context_retrieve").execute(
      { restore: 1, mode: "file" },
      { sessionID: sid, messageID: "r3", id: "export-1" },
    )
    assert.match(exported.output, /rendered text snapshots, not guaranteed original bytes/)
    assert.doesNotMatch(exported.output, /EXPORT-ME/)
    const at = /to (\S+) \(/.exec(exported.output)
    assert.ok(at)
    const dir = path.join(root, "state", "opencode", "context-zip", "exports")
    assert.equal(path.dirname(path.resolve(at[1] as string)), path.resolve(dir))
    const state = JSON.parse(readFileSync(path.join(root, `${sid}.json`), "utf8"))
    assert.equal(state.prune.blocks["1"].active, true)
    assert.equal(state.lastExport.blockNo, 1)
  } finally { cleanup() }
})
