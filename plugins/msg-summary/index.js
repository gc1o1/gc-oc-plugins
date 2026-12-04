// msg-summary/index.js — server half of the msg-summary plugin: the
// "summarize" RPC.  One picked transcript message goes through ONE pinned
// cheap model via ctx.generate.text, which answers without creating a
// session, invoking tools, or adding to session history (the /btw spirit).
//
// The model rides in the plugin config: the user config file, or an
// options.json placed next to this file.  Single model, no fallback chain
// (the session's current model is used only when none is configured),
// and a real model id (a config alias is not resolved by the gateway).

import { appendFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  CONTEXT_MESSAGES,
  MsgSummaryRpc,
  buildSummaryPrompt,
  buildSessionSummaryPrompt,
  buildTaskDigestPrompt,
  buildViewSummaryPrompt,
  messageID,
  messageRole,
  messageText,
  normalizeVerbosity,
  pickSummaryModel,
  precedingContext,
  toModelRef,
  readOptionsFile,
  sessionTranscriptText,
  taskTurnText,
  SESSION_CAP,
  TASK_TURN_CAP,
  thoughtText,
} from "./shared.js"

// The server runtime resolves no @opencode/plugin* import — a local
// passthrough stands in for Plugin.define.
const Plugin = { define: (def) => def }

// Breadcrumb trail so one session shows what the RPC received and how it
// failed.
const LOG = join(tmpdir(), "opencode", "msg-summary.log")
function dbg(stage, detail) {
  try {
    mkdirSync(dirname(LOG), { recursive: true })
    appendFileSync(LOG, `${new Date().toISOString()} ${stage}${detail ? " " + JSON.stringify(detail) : ""}\n`)
  } catch {}
}

const SUMMARY_TIMEOUT_MS = 60_000

function withTimeout(promise, ms, what) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

// No summary model configured: use the model of the session's latest assistant
// message, so the plugin works without a model set in options.
async function currentSessionModel(ctx, sessionID) {
  try {
    const data = await ctx.session.context({ sessionID })
    const all = data?.messages ?? data?.data?.messages ?? (Array.isArray(data) ? data : [])
    for (let i = all.length - 1; i >= 0; i--) {
      const info = all[i]?.info ?? all[i]
      if (info?.role !== "assistant" && info?.type !== "assistant") continue
      const ref = toModelRef({
        providerID: info.providerID ?? info.model?.providerID,
        id: info.modelID ?? info.model?.modelID ?? info.model?.id,
      })
      if (ref) return ref
    }
  } catch (e) {
    dbg("currentModel.err", { error: String(e?.message ?? e) })
  }
  return undefined
}

// Server-side message lookup.  The text may ride in from the TUI, but the
// PRECEDING messages live only here — they feed the digest's reference
// context — so this returns the message with its index and full list.
// Message shapes: {type, ...} and {info, parts} wrappers.
async function findMessage(ctx, sessionID, messageID_) {
  try {
    const data = await ctx.session.context({ sessionID })
    const all =
      data?.messages ?? data?.data?.messages ?? (Array.isArray(data) ? data : [])
    const messages = Array.isArray(all) ? all : []
    const index = messages.findIndex((m) => messageID(m) === messageID_)
    return index >= 0 ? { message: messages[index], index, messages } : undefined
  } catch (e) {
    dbg("find.err", { sessionID, messageID: messageID_, error: String(e?.message ?? e) })
    return undefined
  }
}

export default Plugin.define({
  id: "msg-summary",
  setup(ctx) {
    dbg("server.setup")
    const registration = ctx.rpc.register(MsgSummaryRpc, {
      summarize: async (input, { error }) => {
        // Explicit registration options win over the file-supplied config.
        const opts = { ...readOptionsFile(), ...(ctx.options ?? {}) }
        // kind "thought" summarizes one reasoning passage instead of the
        // message text (thoughtIndex pins which thought part).  kind "task"
        // (a USER PROMPT row) digests the whole task that ensued after the
        // prompt.  kind "auto" = the client could not load the message to
        // decide (bare message row of an unloaded message): settle it here
        // from the real role — user prompt → task, otherwise the visible
        // message.  Never infer reasoning from a bare id.
        // kind "session" digests the WHOLE target session (sidebar title
        // click) from its prompts + outputs thread.  kind "view" digests the
        // visible content of another plugin's full-screen view (the client
        // collects the on-screen text and sends it along).
        let kind = ["thought", "task", "auto", "session", "view"].includes(input.kind) ? input.kind : "message"
        const thoughtIndex = Number.isInteger(input.thoughtIndex) ? input.thoughtIndex : undefined
        let text = typeof input.text === "string" ? input.text : ""
        let role = typeof input.role === "string" ? input.role : ""
        const verbosity = normalizeVerbosity(input.verbosity)
        // Locate the message whenever we can: the text may ride in from the
        // client, but the turn / PRECEDING messages live only here (the
        // client may hold just a page of a big session).
        const located = input.messageID ? await findMessage(ctx, input.sessionID, input.messageID) : undefined
        const found = located?.message
        if (kind === "auto" && found) {
          // Conservative resolution for an id-only row the client could not
          // classify: a user prompt becomes a task digest, anything else is
          // the VISIBLE message.  Reasoning is never inferred here — a bare
          // message id is not proof that the user clicked a thought toggle
          // (the host also uses it for message/group containers).  If the
          // message has no text, the message branch below reports "no text",
          // which is honest; silently substituting private reasoning is not.
          kind = messageRole(found) === "user" ? "task" : "message"
        }
        let prompt
        let contextLen = 0
        let turnLen = 0
        if (kind === "session") {
          // Whole-session digest: assembled server-side from the TARGET
          // session's full message list (prompts + outputs only — thinking
          // and tool calls are omitted by design, see sessionTranscriptText).
          // config "sessionCap" overrides SESSION_CAP (0 falls back).
          const sessionCap = Number.isFinite(Number(opts.sessionCap)) && Number(opts.sessionCap) > 0
            ? Math.trunc(Number(opts.sessionCap))
            : SESSION_CAP
          const data = await ctx.session.context({ sessionID: input.sessionID })
          const all = data?.messages ?? data?.data?.messages ?? (Array.isArray(data) ? data : [])
          const thread = sessionTranscriptText(Array.isArray(all) ? all : [], { cap: sessionCap })
          turnLen = thread.length
          if (!thread.trim()) {
            throw error("no_message", "session has no prompts or outputs to summarize", {})
          }
          prompt = buildSessionSummaryPrompt({ text: thread, verbosity })
        } else if (kind === "task") {
          // Task digests always assemble the turn server-side from the full
          // list (client text would be just the prompt itself).
          if (!found) {
            throw error("no_message", `message ${input.messageID ?? "(none)"} not found in ${input.sessionID}`, {})
          }
          // config "taskCap" overrides TASK_TURN_CAP (0 falls back).
          const taskCap = Number.isFinite(Number(opts.taskCap)) && Number(opts.taskCap) > 0
            ? Math.trunc(Number(opts.taskCap))
            : TASK_TURN_CAP
          const turn = taskTurnText(located.messages, located.index, { cap: taskCap })
          turnLen = turn.length
          if (!turn.trim()) {
            throw error("no_message", "turn has no text to digest", {})
          }
          prompt = buildTaskDigestPrompt({ text: turn, verbosity })
        } else if (kind === "view") {
          // Full-screen view digest: the client sends the visible on-screen
          // text of the view (no message to look up — the view belongs to a
          // plugin, not to the transcript).
          if (!text.trim()) {
            throw error("no_message", "view has no visible text to summarize", {})
          }
          prompt = buildViewSummaryPrompt({ text, verbosity })
        } else {
          if (!text.trim()) {
            if (!found) {
              throw error("no_message", `message ${input.messageID ?? "(none)"} not found in ${input.sessionID}`, {})
            }
            text = kind === "thought" ? thoughtText(found, thoughtIndex) : messageText(found)
            role = role || (kind === "thought" ? "assistant reasoning" : messageRole(found))
          }
          if (kind === "auto") kind = "message"
          if (!text.trim()) {
            throw error(
              "no_message",
              kind === "thought" ? "message has no reasoning to summarize" : "message has no text to summarize",
              {},
            )
          }
          // Reference context: up to N preceding messages (config "context",
          // default CONTEXT_MESSAGES; 0 disables), quoted as data.
          const contextCount = Number.isFinite(Number(opts.context))
            ? Math.max(0, Math.trunc(Number(opts.context)))
            : CONTEXT_MESSAGES
          const context = located ? precedingContext(located.messages, located.index, { count: contextCount }) : []
          contextLen = context.length
          prompt = buildSummaryPrompt({ text, role, verbosity, kind, context })
        }
        const model = pickSummaryModel(opts) ?? (await currentSessionModel(ctx, input.sessionID))
        if (!model) {
          throw error("no_model", "no summary model in plugin config (model or models)", {})
        }
        dbg("summarize", {
          sessionID: input.sessionID,
          messageID: input.messageID,
          kind,
          verbosity,
          model,
          context: contextLen,
          turnLen,
          promptLen: prompt.length,
          role,
        })
        let out
        try {
          out = await withTimeout(
            ctx.generate.text({ model, prompt }),
            SUMMARY_TIMEOUT_MS,
            "summary generation",
          )
        } catch (e) {
          dbg("model.err", { error: String(e?.message ?? e) })
          throw error("model_error", String(e?.message ?? e), {})
        }
        const summary = typeof out === "string" ? out : (out?.text ?? out?.data?.text ?? "")
        if (!summary.trim()) {
          throw error("model_error", "model returned empty text", {})
        }
        return { text: summary, kind }
      },
    })
    return () => {
      Promise.resolve(registration)
        .then((reg) => reg?.unregister?.())
        .catch(() => {})
    }
  },
})
