// Model-facing request/response tests for msg-summary/index.js.
//
// These exercise the real RPC handler (not a copy of its prompt text): the
// TUI-shaped input goes in, the fake server returns the message list, the
// captured ctx.generate.text call is the exact model request, and the handler's
// return value is the exact response the TUI receives.  Everything is
// invented and lives in a temporary directory; no real config or session data
// is read.
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Isolate OpenCode's config/state/log paths BEFORE importing index.js: its
// debug log path is computed from os.tmpdir() at module load.
const root = mkdtempSync(join(tmpdir(), "msgsum-server-test-"))
process.env.TMPDIR = join(root, "tmp")
process.env.HOME = join(root, "home")
process.env.XDG_CONFIG_HOME = join(root, "config")
process.env.XDG_STATE_HOME = join(root, "state")
for (const dir of [process.env.TMPDIR, process.env.HOME, process.env.XDG_CONFIG_HOME, process.env.XDG_STATE_HOME]) {
  mkdirSync(dir, { recursive: true })
}
// Write an isolated user options file.  Without it, readOptionsFile() would
// fall back to the adjacent options.json — i.e. the developer's real
// configuration — even though HOME/XDG point at the temp tree.
const isolatedOptionsDir = join(process.env.XDG_CONFIG_HOME, "opencode", "plugin-options")
mkdirSync(isolatedOptionsDir, { recursive: true })
writeFileSync(join(isolatedOptionsDir, "msg-summary.json"), "{}\n")
process.on("exit", () => {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {}
})

const { default: plugin } = await import("../index.js")
const { readOptionsFile } = await import("../shared.js")
// Prove the isolated file is what the server sees: an empty config dir would
// silently fall back to the adjacent options.json (real user configuration).
assert.deepEqual(readOptionsFile(), {})

const errorFactory = (code, message) => {
  const e = new Error(String(message ?? code))
  e.code = code
  return e
}

function harness({ messages, options = {}, reply = "SUMMARY TEXT" } = {}) {
  const calls = []
  let handler
  const ctx = {
    options,
    rpc: {
      register: (_contract, impl) => {
        handler = impl.summarize
        return { unregister() {} }
      },
    },
    session: {
      context: async ({ sessionID }) => ({ sessionID, messages }),
    },
    generate: {
      text: async (args) => {
        calls.push(args)
        if (reply instanceof Error) throw reply
        return reply
      },
    },
  }
  plugin.setup(ctx)
  return {
    calls,
    run: (input) => handler(input, { error: errorFactory }),
  }
}

const baseOptions = { model: "acme/model-a", context: 0 }

const bothParts = {
  id: "msg_a",
  type: "assistant",
  content: [
    { type: "reasoning", text: "I need to produce a reply next. This note is procedural only." },
    { type: "text", text: "The cache is invalidated when the writer commits version 7." },
  ],
}

test("RPC message target sends only visible text and returns kind", async () => {
  const h = harness({
    messages: [
      { id: "msg_u", type: "user", text: "Explain the cache invalidation." },
      bothParts,
    ],
    options: { ...baseOptions, context: 2 },
  })
  const out = await h.run({
    sessionID: "ses_test",
    messageID: "msg_a",
    kind: "message",
    text: bothParts.content[1].text,
    role: "assistant",
    verbosity: "normal",
  })
  assert.deepEqual(out, { text: "SUMMARY TEXT", kind: "message" })
  assert.equal(h.calls.length, 1)
  const { model, prompt } = h.calls[0]
  assert.deepEqual(model, { providerID: "acme", id: "model-a" })
  assert.ok(prompt.includes("Target: assistant message"), prompt)
  assert.ok(prompt.includes("The cache is invalidated when the writer commits version 7."))
  assert.ok(!prompt.includes("produce a reply next"))
  assert.ok(prompt.includes("substantive claims, conclusions, decisions and outcomes"))
  assert.ok(prompt.includes("Do not invent facts"))
  // Reference context rides along but is marked as not-to-summarize.
  assert.ok(prompt.includes("Preceding exchange"))
  assert.ok(prompt.includes("Explain the cache invalidation."))
  assert.ok(prompt.includes("never summarize it"))
  // Instruction after quoted data (anti-injection).
  assert.ok(prompt.indexOf("Message text:") < prompt.indexOf("Target: assistant message"))
})

test("RPC model variant selects a configured low-effort variant", async () => {
  const h = harness({
    messages: [
      { id: "msg_u", type: "user", text: "Explain the cache invalidation." },
      bothParts,
    ],
    options: { ...baseOptions, context: 0, variant: "low" },
  })
  await h.run({
    sessionID: "ses_test",
    messageID: "msg_a",
    kind: "message",
    text: bothParts.content[1].text,
    role: "assistant",
    verbosity: "normal",
  })
  assert.deepEqual(h.calls[0].model, { providerID: "acme", id: "model-a", variant: "low" })
})

test("RPC thought target sends the pinned reasoning passage, never the answer", async () => {
  const message = {
    id: "msg_b",
    type: "assistant",
    content: [
      { type: "text", text: "FINAL ANSWER: commit version 7." },
      { type: "reasoning", text: "FIRST THOUGHT: check the header." },
      { type: "tool", tool: "read", state: { output: "ok" } },
      { type: "reasoning", text: "SECOND THOUGHT: the writer owns invalidation." },
    ],
  }
  const h = harness({ messages: [message], options: baseOptions })
  const out = await h.run({
    sessionID: "ses_test",
    messageID: "msg_b",
    kind: "thought",
    thoughtIndex: 1,
    verbosity: "detailed",
  })
  assert.deepEqual(out, { text: "SUMMARY TEXT", kind: "thought" })
  const { prompt } = h.calls[0]
  assert.ok(prompt.includes("Target: assistant reasoning passage"))
  assert.ok(prompt.includes("SECOND THOUGHT: the writer owns invalidation."))
  assert.ok(!prompt.includes("FIRST THOUGHT"))
  assert.ok(!prompt.includes("FINAL ANSWER"))
  assert.ok(prompt.includes("Do not present the reasoning as the final"))
  assert.ok(prompt.includes("Reasoning passage:"))
})

test("RPC auto target never infers reasoning from a bare message id", async () => {
  const reasoningOnly = {
    id: "msg_c",
    type: "assistant",
    content: [{ type: "reasoning", text: "ONLY REASONING: compare the two indexes." }],
  }
  const h = harness({ messages: [bothParts, reasoningOnly], options: baseOptions })
  const asMessage = await h.run({
    sessionID: "ses_test",
    messageID: "msg_a",
    kind: "auto",
    verbosity: "brief",
  })
  assert.equal(asMessage.kind, "message")
  assert.ok(h.calls[0].prompt.includes("The cache is invalidated"))
  assert.ok(!h.calls[0].prompt.includes("produce a reply next"))

  // A bare id on a message with no visible text must NOT silently swap to
  // private reasoning: report the missing text instead.
  await assert.rejects(
    () => h.run({ sessionID: "ses_test", messageID: "msg_c", kind: "auto", verbosity: "brief" }),
    (e) => e.code === "no_message" && /no text/.test(e.message),
  )
  assert.equal(h.calls.length, 1)
})

test("RPC rejects empty targets and missing messages with no_message", async () => {
  const empty = {
    id: "msg_empty",
    type: "assistant",
    content: [{ type: "tool", tool: "bash", state: { output: "done" } }],
  }
  const h = harness({ messages: [empty], options: baseOptions })
  await assert.rejects(
    () => h.run({ sessionID: "ses_test", messageID: "msg_empty", kind: "message" }),
    (e) => e.code === "no_message" && /no text/.test(e.message),
  )
  await assert.rejects(
    () => h.run({ sessionID: "ses_test", messageID: "msg_empty", kind: "thought" }),
    (e) => e.code === "no_message" && /no reasoning/.test(e.message),
  )
  await assert.rejects(
    () => h.run({ sessionID: "ses_test", messageID: "msg_missing", kind: "message" }),
    (e) => e.code === "no_message" && /not found/.test(e.message),
  )
  assert.equal(h.calls.length, 0)
})

test("RPC keeps the single pinned model and reports model errors", async () => {
  const noModel = harness({
    messages: [bothParts],
    options: { model: "", models: [], context: 0 },
  })
  await assert.rejects(
    () => noModel.run({ sessionID: "ses_test", messageID: "msg_a", kind: "message" }),
    (e) => e.code === "no_model",
  )
  assert.equal(noModel.calls.length, 0)

  const failing = harness({
    messages: [bothParts],
    options: baseOptions,
    reply: new Error("upstream unavailable"),
  })
  await assert.rejects(
    () => failing.run({ sessionID: "ses_test", messageID: "msg_a", kind: "message" }),
    (e) => e.code === "model_error" && /upstream unavailable/.test(e.message),
  )
  assert.equal(failing.calls.length, 1)
  assert.deepEqual(failing.calls[0].model, { providerID: "acme", id: "model-a" })
})

test("RPC auto preserves user→task resolution for an unloaded prompt", async () => {
  const user = { id: "msg_userprompt", type: "user", text: "Fix the queue drain." }
  const assistant = { id: "msg_reply", type: "assistant", content: [{ type: "text", text: "Drains in batches of eight." }] }
  const h = harness({ messages: [user, assistant], options: baseOptions })
  const out = await h.run({
    sessionID: "ses_test",
    messageID: "msg_userprompt",
    kind: "auto",
    verbosity: "brief",
  })
  assert.deepEqual(out, { text: "SUMMARY TEXT", kind: "task" })
  const { prompt } = h.calls[0]
  assert.ok(prompt.includes("Digest this turn as a task digest"), prompt)
  assert.ok(prompt.includes("User: Fix the queue drain."))
})

test("RPC view target uses only the on-screen text", async () => {
  const h = harness({ messages: [], options: baseOptions })
  const out = await h.run({
    sessionID: "ses_test",
    kind: "view",
    text: "diff --git a/x b/x\n+fixed",
    verbosity: "brief",
  })
  assert.deepEqual(out, { text: "SUMMARY TEXT", kind: "view" })
  const { prompt } = h.calls[0]
  assert.ok(prompt.includes("On-screen content:"))
  assert.ok(prompt.includes("+fixed"))
  assert.match(prompt, /never\s+invent facts or results/)
})
