
// context-zip — server plugin entrypoint (OpenCode v2).
// Session hooks run the request pipeline; the compress and context_retrieve
// tools operate on the pre-prune conversation snapshot the pipeline records.

import { Plugin } from "@opencode/plugin"
import { breadcrumb } from "./src/dbg.js"
import * as nodeChild from "node:child_process"
import * as nodePath from "node:path"
import * as nodeUrl from "node:url"
import { COMPRESS_TOOL, RETRIEVE_TOOL, readConfig as readConfigBase, writeGlobalConfigValue } from "./src/config.js"
import {
  isThresholdKind,
  parseLimitInput,
  parseShrinkInput,
  summarizeThresholds,
  thresholdKeyPath,
} from "./src/ui/thresholds.js"
import { findEntry, getArchiveContent } from "./src/store/archive.js"
import { buildItemDetail } from "./src/ui/snapshot.js"
import { getSession, saveSession, cachedSessionIds } from "./src/store/sessions.js"
import { listStateSessionIds, loadState } from "./src/store/persistence.js"
import { absorbedIds, listActiveTargets } from "./src/store/state.js"
import { searchArchive } from "./src/store/archive.js"
import { isSessionNotFound, sweepCandidateIds, sweepOrphans } from "./src/store/retention.js"
import { collectCalls } from "./src/core/toolmeta.js"
import { isToolCallPart, isToolResultPart, type Message } from "./src/core/messages.js"
import { childReportFromEntries, childSessionId } from "./src/core/child.js"
import { scrubResidue } from "./src/view/strip.js"
import { wrapLanguageModel } from "./src/core/languagewrap.js"
import { guardHttpResponse } from "./src/core/httpwrap.js"
import type { GuardEvents, StripDetail } from "./src/core/outputguard.js"
import { isDeadTurn, isIntentionalSilence } from "./src/core/salvage.js"
import type { SessionData } from "./src/store/state.js"
import { findSupersessions, liveSupersessions } from "./src/core/staleness.js"
import { buildRequestView, type EconomicFacts } from "./src/view/pipeline.js"
import { cacheHitRateOf, pricingFor, type CostTier } from "./src/core/economics.js"
import { runCompress, type CompressArgs } from "./src/tools/compress.js"
import { noteCompression } from "./src/view/nudges.js"
import { runRetrieve, type RetrieveArgs } from "./src/tools/retrieve.js"
import { reportedMeasurement, type UsageEntry } from "./src/core/tokens.js"
import { handleCommand, parseCommandText } from "./src/ui/commands.js"
import { contextBreakdown, type AllTimeStats } from "./src/ui/format.js"
import { buildRpcSnapshot } from "./src/ui/snapshot.js"
import { parseSettingInput, settingRow, settingValue } from "./src/ui/settingsmap.js"
import { notifyCompression, configWarningToast, type Notification } from "./src/ui/notify.js"
import { rpcDefinition, type RpcNotifyData } from "./src/rpc.js"

interface WireSystemPart {
  type: "text"
  text: string
  [key: string]: unknown
}

interface WireModelRef {
  providerID: string
  id: string
}

interface SessionRequestEvent {
  sessionID: string
  model?: WireModelRef
  system: WireSystemPart[]
  messages: Parameters<typeof buildRequestView>[0]["messages"]
  tools?: Record<string, unknown>
  options?: { maxTokens?: number }
}

// The aisdk.language hook carries no session id. Remember which session the
// wire is currently serving so guard events recover the RIGHT turn.
let wireSession: { id: string; at: number } | undefined
function resolveWireSession(): string | undefined {
  return wireSession !== undefined && Date.now() - wireSession.at < 120_000 ? wireSession.id : undefined
}

function pickDirectory(ctx: unknown): string {
  const anyCtx = ctx as Record<string, unknown>
  const location = anyCtx?.location as { directory?: string } | undefined
  return location?.directory ?? (anyCtx?.directory as string | undefined) ?? process.cwd()
}

async function isSubAgentSession(ctx: unknown, sessionID: string): Promise<boolean> {
  const domain = (ctx as { session?: { get?: (arg: unknown) => unknown } }).session
  if (!domain?.get) return false
  for (const argument of [{ sessionID }, sessionID]) {
    try {
      const record = (await domain.get(argument)) as Record<string, unknown> | undefined
      const session = (record?.session ?? record) as Record<string, unknown> | undefined
      if (session && "parentID" in session) return Boolean(session.parentID)
    } catch {
      // Try the next argument shape.
    }
  }
  return false
}

/** Human-recognizable session name: the session title, or the ID when the
 *  session has no title yet. */
async function sessionTitle(ctx: unknown, sessionID: string): Promise<string> {
  const domain = (ctx as { session?: { get?: (arg: unknown) => unknown } }).session
  if (!domain?.get) return sessionID
  for (const argument of [{ sessionID }, sessionID]) {
    try {
      const record = (await domain.get(argument)) as Record<string, unknown> | undefined
      const session = (record?.session ?? record) as Record<string, unknown> | undefined
      const title = session?.title
      if (typeof title === "string" && title.trim().length > 0) return title.trim()
    } catch {
      // Try the next argument shape.
    }
  }
  return sessionID
}

async function modelFacts(
  ctx: unknown,
  ref: WireModelRef | undefined,
): Promise<{ limit?: number; input?: number; output?: number; cost?: CostTier[] }> {
  if (!ref) return {}
  const domain = (ctx as { model?: { list?: () => unknown } }).model
  if (!domain?.list) return {}
  try {
    const listed = (await domain.list()) as unknown
    const infos = Array.isArray(listed)
      ? listed
      : Object.values((listed ?? {}) as Record<string, unknown[]>).flat()
    for (const info of infos as Record<string, unknown>[]) {
      const providerID = (info.providerID ?? info.provider) as string | undefined
      const id = (info.id ?? info.modelID) as string | undefined
      if (providerID === ref.providerID && id === ref.id) {
        const limit = info.limit as { context?: number; input?: number; output?: number } | undefined
        const facts: { limit?: number; input?: number; output?: number; cost?: CostTier[] } = {}
        if (typeof limit?.context === "number") facts.limit = limit.context
        if (typeof limit?.input === "number") facts.input = limit.input
        if (typeof limit?.output === "number") facts.output = limit.output
        if (Array.isArray(info.cost)) facts.cost = info.cost as CostTier[]
        return facts
      }
    }
  } catch {
    // Unknown model: thresholds that need a limit stay unresolved.
  }
  return {}
}

/** Cache facts of the newest completed request, from the provider's books. */
function cacheFacts(rows: readonly unknown[]): { cacheHitRate?: number; lastCompletedAt?: number } {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i] as { type?: unknown; tokens?: { input?: unknown }; time?: { completed?: unknown } } | undefined
    if (row?.type === "compaction") return {}
    if (row?.type !== "assistant" || typeof row.tokens?.input !== "number") continue
    const out: { cacheHitRate?: number; lastCompletedAt?: number } = {}
    const rate = cacheHitRateOf(row.tokens)
    if (rate !== undefined) out.cacheHitRate = rate
    const done = row.time?.completed
    const at = typeof done === "number" ? done : typeof done === "string" ? Date.parse(done) : NaN
    if (Number.isFinite(at)) out.lastCompletedAt = at
    return out
  }
  return {}
}

export default Plugin.define({
  id: "context-zip",
  async setup(ctx) {
    breadcrumb("setup", { at: "server" })
    const directory = pickDirectory(ctx)
    const readConfig = (dir: string) => readConfigBase(dir, ctx.options)

    type EmitNotify = (data: RpcNotifyData) => Promise<void>
    let emitNotify: EmitNotify | undefined
    let configWarned = false

    // Nothing is EVER posted into the session: a synthetic message is visible
    // ("◈context-zip") and starts a model turn. Reports return to their caller
    // (a TUI dialog or toast); notifications are toasts only.
    const deliver = async (sessionID: string, notification: Notification | undefined, channel: "chat" | "toast") => {
      if (!notification) return
      if (emitNotify) await emitNotify(notification.toast)
    }

    // Guard events (never-silent + dead-turn backstop): a strip is toasted
    // and logged; an emptied turn is verified once and re-prompted instead of
    // silently ending as one thought and a stop.
    const lastRetry = new Map<string, number>()
    const scheduleRetry = (sessionID: string) => {
      const last = lastRetry.get(sessionID) ?? 0
      if (Date.now() - last < 10 * 60_000) {
        breadcrumb("guard.retry.skip", { session: sessionID })
        return
      }
      lastRetry.set(sessionID, Date.now())
      setTimeout(() => {
        void (async () => {
          try {
            const rows = await (
              ctx as { session: { context: (input: { sessionID: string }) => Promise<unknown> } }
            ).session.context({ sessionID })
            const list = Array.isArray(rows) ? rows : []
            // Only a turn that is STILL dead gets the nudge; a late tool call
            // or a user message means the session recovered on its own.
            if (list.length === 0 || !isDeadTurn(list[list.length - 1])) {
              breadcrumb("guard.retry.recovered", { session: sessionID })
              return
            }
            // The approved silent ending: an empty turn right after a
            // successful housekeeping call, with the request already answered.
            // Silence is correct here — re-prompting would manufacture the
            // very narration the plugin exists to prevent.
            if (isIntentionalSilence(list, getSession(sessionID).lastHousekeeping)) {
              breadcrumb("guard.retry.silent", { session: sessionID })
              return
            }
            await (
              ctx as { session: { prompt: (input: { sessionID: string; text: string }) => Promise<unknown> } }
            ).session.prompt({ sessionID, text: DEAD_TURN_RETRY })
            breadcrumb("guard.retry.sent", { session: sessionID })
            void deliver(
              sessionID,
              {
                chat: "",
                toast: {
                  title: "context-zip",
                  message: "re-prompted after an empty turn",
                  variant: "warning",
                  duration: 6000,
                },
              },
              "toast",
            )
          } catch (error) {
            breadcrumb("guard.retry.failed", { session: sessionID, error: String(error) })
          }
        })()
      }, 1200)
    }

    let lastStripToast = 0
    const guardStrip = (data: { salvaged: boolean }, detail: StripDetail) => {
      breadcrumb("guard.strip", { salvaged: data.salvaged, cuts: detail.cuts, tail: detail.tail })
      // Debug-grade news: a call cut out of the visible output matters to the
      // person debugging the model, not to everyone. Only toasted when the
      // user opted into debugging notifications (debugNotifications).
      if (!readConfig(directory).config.debugNotifications) return
      const now = Date.now()
      if (now - lastStripToast < 60_000) return // max one toast per minute
      lastStripToast = now
      void emitNotify?.({
        title: "context-zip",
        message:
          "output guard removed a tool call written as text" +
          (data.salvaged ? " — replayed as a real tool call" : ""),
        variant: data.salvaged ? "success" : "warning",
        duration: 6000,
      })
    }
    const guardEmpty = (sessionID: string | undefined, kind: string) => {
      breadcrumb("guard.empty", { kind, session: sessionID })
      const id = sessionID ?? resolveWireSession()
      if (!id) {
        breadcrumb("guard.empty.no-session", { kind })
        return
      }
      scheduleRetry(id)
    }
    const guardEvents: GuardEvents = {
      strip: guardStrip,
      emptyTurn: (kind) => guardEmpty(undefined, kind),
    }

    const allTimeStats = (): AllTimeStats => {
      let freedTotal = 0
      let blocks = 0
      let archiveEntries = 0
      let sessions = 0
      for (const id of listStateSessionIds()) {
        const s = loadState(id)
        if (!s) continue
        sessions += 1
        freedTotal += s.stats.freedTotal
        blocks += Object.keys(s.blocks).length
        archiveEntries += s.archive.length
      }
      return { freedTotal, blocks, archiveEntries, sessions }
    }

    type ChildReporter = (callID: string) => string | undefined

    const cachedChildResolver = (state: SessionData): ChildReporter => {
      const cache = state.childReportCache
      return (callID) => {
        const value = cache?.get(callID)
        return value !== undefined && value.length > 0 ? value : undefined
      }
    }

    const collectChildReports = async (
      sessionState: SessionData,
      messages: Message[],
    ): Promise<ChildReporter> => {
      sessionState.childReportCache ??= new Map()
      const cache = sessionState.childReportCache
      const names = new Map<string, string>()
      for (const message of messages) {
        for (const part of message.content) {
          if (isToolCallPart(part)) names.set(part.id, typeof part.name === "string" ? part.name : "")
        }
      }
      for (const message of messages) {
        for (const part of message.content) {
          if (!isToolResultPart(part)) continue
          const name = names.get(part.id) ?? ""
          if (name !== "task" && name !== "subagent") continue
          if (cache.has(part.id)) continue
          cache.set(part.id, "")
          const childId = childSessionId(part.metadata)
          if (!childId) continue
          try {
            const result = await (
              ctx as {
                session: { context: (input: { sessionID: string }) => Promise<unknown> }
              }
            ).session.context({ sessionID: childId })
            const entries = Array.isArray(result)
              ? result
              : ((result as { entries?: unknown[] } | undefined)?.entries ?? [])
            const report = scrubResidue(childReportFromEntries(entries))
            if (report.length > 0) cache.set(part.id, report)
          } catch {
            // Child sessions can vanish between listing and fetch; keep the output as is.
          }
        }
      }
      return cachedChildResolver(sessionState)
    }

    // Orphan sweep (DCP-style): trust ONLY the server's session list, keep
    // every session held in memory plus the caller's own, fail safe when the
    // listing is missing or empty — never treat the in-memory cache as truth.
    // Orphan sweep (DCP-style).  DCP lists live sessions via
    // client.session.list(); the v2 plugin ctx has NO list call (ctx.session:
    // hook/create/get/remove/switch*/prompt/generate/command/compact/synthetic/
    // interrupt/update/move/wait/context — verified at the probe).  So probe
    // ctx.session.get per storage candidate instead: success = live, a
    // definite not-found = orphaned, ANY other failure = keep (fail-safe).
    const sessionExists = async (sessionId: string): Promise<"live" | "gone" | "unknown"> => {
      // Storage ids that cannot be real OpenCode session ids (test fixtures
      // like t-*) are "gone" by shape — never probe for them, so the sweep
      // reclaims their state files and archive dirs without waiting for a
      // probe verdict that would only ever be "unknown".
      if (!/^ses_/.test(sessionId)) return "gone"
      try {
        await (ctx as { session: { get: (input: { sessionID: string }) => Promise<unknown> } }).session.get({
          sessionID: sessionId,
        })
        return "live"
      } catch (error) {
        return isSessionNotFound(error) ? "gone" : "unknown"
      }
    }

    const sweepStorage = async (force: boolean, currentId?: string) => {
      const keep = new Set([...cachedSessionIds(), ...(currentId ? [currentId] : [])])
      const live = new Set<string>()
      for (const id of sweepCandidateIds()) {
        if (keep.has(id)) {
          live.add(id)
          continue
        }
        const verdict = await sessionExists(id)
        if (verdict !== "gone") live.add(id) // live or uncertain — keep
      }
      for (const id of keep) live.add(id)
      const result = sweepOrphans(live, { force, keep })
      breadcrumb("gc.sweep", result as unknown as Record<string, unknown>)
      return result
    }

    // Automatic runs: once at startup and (at most hourly) from the request
    // path, mirroring DCP's cadence. The in-memory gate keeps the hourly cost
    // at zero between runs; the on-disk marker throttles across restarts.
    let lastAutoSweep = 0
    const autoSweep = (currentId?: string): void => {
      const now = Date.now()
      if (now - lastAutoSweep < 60 * 60 * 1000) return
      lastAutoSweep = now
      void sweepStorage(false, currentId).catch(() => {})
    }

    const runPipeline = async (event: SessionRequestEvent, kind: "context" | "compaction") => {
      breadcrumb("pipeline.start", { kind, session: event.sessionID, in: event.messages.length })
      wireSession = { id: event.sessionID, at: Date.now() }
      autoSweep(event.sessionID)
      const { config } = readConfig(directory)
      guardEvents.scrubNarration = config.scrubNarration
      const state = getSession(event.sessionID, config.manual.enabled)
      const isSubAgent = await isSubAgentSession(ctx, event.sessionID)
      const modelKey = event.model ? `${event.model.providerID}/${event.model.id}` : ""
      const facts = await modelFacts(ctx, event.model)
      const limit = facts.limit
      // Window metering on provider-reported usage — the session history's own
      // token books (what DCP reads), never an estimate of this request.
      const rows = await ctx.session
        .context({ sessionID: event.sessionID })
        .then((list) => list as unknown as unknown[])
        .catch(() => [] as unknown[])
      const usage = reportedMeasurement(rows as UsageEntry[])
      const reported = usage?.tokens ?? 0
      const pricing = config.compress.trigger === "economic" ? pricingFor(facts.cost, reported) : undefined
      const economics: EconomicFacts | undefined = pricing ? { pricing, ...cacheFacts(rows) } : undefined
      const systemBefore = event.system.map((part) => part.text)
      const out = buildRequestView({
        sessionId: event.sessionID,
        messages: event.messages,
        system: systemBefore,
        tools: event.tools,
        config,
        state,
        modelKey,
        modelContextLimit: limit,
        usage,
        modelInputLimit: facts.input,
        modelOutputLimit: typeof event.options?.maxTokens === "number" && Number.isFinite(event.options.maxTokens) && event.options.maxTokens > 0
          ? Math.min(event.options.maxTokens, facts.output && facts.output > 0 ? facts.output : Infinity)
          : facts.output,
        economics,
        isSubAgent,
        childReports: config.experimental.subagents
          ? await collectChildReports(state, event.messages)
          : undefined,
        kind,
      })
      event.messages = out.messages as SessionRequestEvent["messages"]
      breadcrumb("pipeline.done", {
        kind,
        session: event.sessionID,
        out: out.messages.length,
        systemAdd: out.system.slice(systemBefore.length).length,
        toolsRemoved: out.toolsRemoved.length,
        usage: reported,
      })
      const appended = out.system.slice(systemBefore.length)
      for (const text of appended) event.system.push({ type: "text", text })
      if (event.tools) {
        for (const name of out.toolsRemoved) delete event.tools[name]
      }
      if (out.compactNow) {
        // Deferred one tick: never call back into the session inbox mid-hook.
        setTimeout(() => {
          void (
            ctx as unknown as {
              session: { compact: (input: { sessionID: string; delivery?: "steer" | "queue" }) => Promise<unknown> }
            }
          ).session
            .compact({ sessionID: event.sessionID, delivery: config.compaction.delivery })
            .then(() => breadcrumb("compact.fired", { session: event.sessionID, tokens: reported, delivery: config.compaction.delivery }))
            .catch((error: unknown) => breadcrumb("compact.failed", { session: event.sessionID, error: String(error) }))
        }, 0)
      }
      saveSession(state)
    }

    ctx.session.hook("context", (event) => runPipeline(event as unknown as SessionRequestEvent, "context"))
    ctx.session.hook("compaction", (event) =>
      runPipeline(event as unknown as SessionRequestEvent, "compaction"),
    )

    // Native routes do not call aisdk.language. Both boundaries are needed;
    // neither may fall back to raw output when validation fails.
    await ctx.session.hook("http.response", async (event) => {
      const sessionID = (event as { sessionID?: string }).sessionID
      const kind = (event as { kind?: string }).kind
      if (sessionID !== undefined && kind === "primary") {
        // The response belongs to this session: bind dead-turn recovery to it.
        wireSession = { id: sessionID, at: Date.now() }
        const events: GuardEvents = {
          strip: guardStrip,
          emptyTurn: (which) => guardEmpty(sessionID, which),
          scrubNarration: readConfig(directory).config.scrubNarration,
        }
        event.response = await guardHttpResponse(event.response, event.request.url, events)
      } else {
        event.response = await guardHttpResponse(event.response, event.request.url)
      }
    })
    // There is no protocol-neutral output hook and a WS receive hook cannot
    // defer/replay multiple frames. Pin every provider to HTTP (some built-in
    // providers default to WebSocket) and refuse any socket that still opens.
    await ctx.provider.transform((editor) => {
      for (const record of editor.list()) {
        editor.update(record.provider.id, (provider) => {
          provider.settings = { ...provider.settings, transport: "http" }
        })
      }
    })
    await ctx.session.hook("experimental.ws.handshake", () => {
      throw new Error("context-zip output guard requires HTTP transport; WebSocket generation is not supported")
    })
    await ctx.aisdk?.hook("language", (input) => {
      if (input.language) {
        input.language = wrapLanguageModel(input.language, guardEvents)
        breadcrumb("aisdk.language.wrap", { model: input.model.id })
      }
    })

    ctx.tool.transform((editor) => {
      editor.add({
        name: COMPRESS_TOOL,
        description: COMPRESS_TOOL_DESCRIPTION,
        input: COMPRESS_INPUT_SCHEMA,
        output: { type: "string" },
        options: { permission: "compress" },
        execute: async (input, toolContext) => {
          const { config, warnings } = readConfig(directory)
          if (config.compaction.mode === "only") {
            const output =
              'Compression is disabled: compaction.mode is "only" (compactions only, no compressions). The host compacts the session when the window crosses compaction.threshold.'
            return { output, content: output }
          }
          const state = getSession(toolContext.sessionID, config.manual.enabled)
          const snapshot = state.lastRaw
          if (!snapshot) {
            throw new Error(
              "No conversation snapshot is available yet. Send a message and try again.",
            )
          }
          const startedAt = Date.now()
          const args = input as CompressArgs
          const result = runCompress(args, {
            state,
            config,
            messages: snapshot.messages,
            rawIndexById: snapshot.rawIndexById,
            isSubAgent: await isSubAgentSession(ctx, toolContext.sessionID),
            originMessageId: toolContext.messageID,
            originCallId: toolContext.id,
            childReports: config.experimental.subagents ? cachedChildResolver(state) : undefined,
          })
          const durationMs = Date.now() - startedAt
          for (const block of result.blocks) {
            const stored = state.blocks[String(block.blockNo)]
            if (stored) stored.elapsedMs = Math.max(stored.elapsedMs ?? 0, durationMs)
          }
          // Only a successful actual call marks its producing response as
          // pre-fold evidence. Direct calls and Code Mode share this boundary.
          // Never reset the above-ceiling opportunity budget here.
          noteCompression(state, toolContext.messageID)
          // Housekeeping evidence for the dead-turn backstop: an empty turn
          // right after this message is a correct silent ending.
          state.lastHousekeeping = { messageID: toolContext.messageID, at: Date.now() }
          saveSession(state)
          void warnings
          const notification = notifyCompression(result, {
            level: config.notification,
            sessionLabel: await sessionTitle(ctx, toolContext.sessionID),
            batchTopic: typeof args.topic === "string" ? args.topic : undefined,
            echoSummaries: config.compress.echoSummaries,
          })
          await deliver(toolContext.sessionID, notification, config.notificationType)
          const output = `${result.text}\n\n${POST_COMPRESS_SEAL}`
          return { output, content: output }
        },
      })
      editor.add({
        name: RETRIEVE_TOOL,
        description: RETRIEVE_TOOL_DESCRIPTION,
        input: RETRIEVE_INPUT_SCHEMA,
        output: { type: "string" },
        options: { permission: "compress" },
        execute: async (input, toolContext) => {
          const state = getSession(toolContext.sessionID)
          const { config } = readConfig(directory)
          const snapshot = state.lastRaw
          const retrieveDeps: Parameters<typeof runRetrieve>[1] = {
            state,
            config,
            responseId: toolContext.messageID,
            childReports: cachedChildResolver(state),
          }
          if (snapshot) retrieveDeps.messages = snapshot.messages
          const output = `${runRetrieve(input as RetrieveArgs, retrieveDeps)}\n\n${POST_RETRIEVE_SEAL}`
          state.lastHousekeeping = { messageID: toolContext.messageID, at: Date.now() }
          saveSession(state)
          return { output, content: output }
        },
      })
      return editor
    })

    // Slash commands live in the TUI (tui.tsx keymap -> rpc.command -> toast or
    // dialog).  They used to be ctx.command entries whose reports were posted
    // into the chat as synthetic "◈context-zip" messages — visible AND
    // turn-triggering.

    const runCommand = async (
      name: "cz" | "cz-compress",
      input: { sessionID: string; prompt?: { text?: string } },
    ): Promise<string> => {
      const { config } = readConfig(directory)
      const state = getSession(input.sessionID, config.manual.enabled)
      const snapshot = state.lastRaw
      const { sub } = parseCommandText(name, input.prompt?.text ?? "")
      const gcOutcome = sub === "gc" ? await sweepStorage(true, input.sessionID) : undefined
      const result = handleCommand(
        { name, text: input.prompt?.text ?? "" },
        {
          state,
          config,
          messages: snapshot?.messages,
          liveMessageIds: new Set(snapshot?.rawIndexById.keys() ?? []),
          gc: (liveIds) =>
            liveIds && liveIds.length > 0
              ? sweepOrphans(new Set(liveIds), { force: true, keep: [input.sessionID] })
              : (gcOutcome ?? { removedSessions: 0, removedDirs: 0, skipped: true }),
          allTime: allTimeStats,
          writeConfig: writeGlobalConfigValue,
        },
      )
      saveSession(state)
      return result.report
    }

    // RPC for the TUI panel (snapshot, toggles, store browser, gc).
    const handlers = {
      snapshot: async (input: { sessionID: string }) => {
        const { config } = readConfig(directory)
        const state = getSession(input.sessionID, config.manual.enabled)
        return buildRpcSnapshot(state, config)
      },
      setManual: async (input: { sessionID: string; enabled: boolean }) => {
        const state = getSession(input.sessionID)
        state.manual = input.enabled ? "active" : false
        state.pendingTrigger = undefined
        saveSession(state)
        return { manual: input.enabled }
      },
      setSupersession: async (input: { sessionID: string; enabled: boolean }) => {
        const state = getSession(input.sessionID)
        state.supersessionOverride = input.enabled
        saveSession(state)
        return { supersessionHints: input.enabled }
      },
      setArchive: async (input: { sessionID: string; enabled: boolean }) => {
        const state = getSession(input.sessionID)
        state.archiveOverride = input.enabled
        saveSession(state)
        return { archiveSupersededReads: input.enabled }
      },
      setThreshold: async (input: { sessionID: string; kind: string; model?: string; value: string }) => {
        if (!isThresholdKind(input.kind)) throw new Error(`Unknown threshold "${input.kind}".`)
        const kind = input.kind
        const model = input.model && input.model.length > 0 ? input.model : undefined
        if (kind === "shrinkFloor" && model) {
          throw new Error("Minimum compression has no per-model overrides.")
        }
        const keyPath = thresholdKeyPath(kind, model)
        if (kind === "shrinkFloor") {
          const parsedShrink = parseShrinkInput(input.value)
          if (parsedShrink === null) throw new Error(`Expected 0-100, got "${input.value}".`)
          writeGlobalConfigValue(keyPath, parsedShrink)
        } else {
          const parsed = parseLimitInput(input.value)
          if (parsed === null) throw new Error(`Expected a token count or "50%", got "${input.value}".`)
          if (parsed.kind === "remove") {
            if (!model) throw new Error(`"${kind}" needs a value (token count or "50%").`)
            writeGlobalConfigValue(keyPath, undefined)
          } else {
            writeGlobalConfigValue(keyPath, parsed.value)
          }
        }
        return summarizeThresholds(readConfig(directory).config)
      },
      setSetting: async (input: { sessionID: string; key: string; value: string }) => {
        const row = settingRow(input.key)
        if (!row) throw new Error(`Unknown setting "${input.key}".`)
        const parsed = parseSettingInput(row, input.value)
        if ("error" in parsed) throw new Error(parsed.error)
        writeGlobalConfigValue(input.key.split("."), parsed.value)
        return { key: input.key, value: settingValue(readConfig(directory).config, input.key) }
      },
      storeList: async (input: { sessionID: string; query?: string }) => {
        const state = getSession(input.sessionID)
        const entries =
          input.query && input.query.length > 0
            ? searchArchive(state.sessionId, state.archive, input.query).map((m) => m.entry)
            : state.archive
        return {
          entries: entries.map((e) => {
            const item: Record<string, unknown> = {
              id: e.id,
              kind: e.kind,
              reason: e.reason,
              tool: e.tool,
              chars: e.chars,
              dropped: e.dropped === true,
            }
            if (typeof e.path === "string") item.path = e.path
            return item
          }),
        }
      },
      setNotification: async (input: { level: string; channel: string }) => {
        const levels = new Set(["off", "minimal", "detailed"])
        const channels = new Set(["chat", "toast"])
        const { config } = readConfig(directory)
        let level = config.notification
        let channel = config.notificationType
        if (levels.has(input.level)) {
          level = input.level as typeof level
          if (level !== config.notification) writeGlobalConfigValue(["notification"], level)
        }
        if (channels.has(input.channel)) {
          channel = input.channel as typeof channel
          if (channel !== config.notificationType) writeGlobalConfigValue(["notificationType"], channel)
        }
        return { notification: level, notificationType: channel }
      },
      command: async (input: { sessionID: string; name: "cz" | "cz-compress"; text: string }) => {
        const { config } = readConfig(directory)
        if (!config.commands.enabled) return { report: "context-zip commands are disabled." }
        return {
          report: await runCommand(input.name, { sessionID: input.sessionID, prompt: { text: input.text } }),
        }
      },
      storeGet: async (input: { sessionID: string; id: string }) => {
        const state = getSession(input.sessionID)
        const entry = findEntry(state.archive, input.id)
        const text = entry && !entry.dropped ? getArchiveContent(state.sessionId, entry.id) : undefined
        if (!entry || text === undefined) return { found: false }
        return buildItemDetail(state, entry, text)
      },
      gc: async (input: { liveIds?: string[] }) => {
        const outcome =
          input.liveIds && input.liveIds.length > 0
            ? sweepOrphans(new Set(input.liveIds), { force: true })
            : await sweepStorage(true)
        return {
          removedSessions: outcome.removedSessions,
          removedDirs: outcome.removedDirs,
          skipped: outcome.skipped,
        }
      },
    } as never
    const registration = await ctx.rpc.register(rpcDefinition() as never, handlers)
    emitNotify = ((data: RpcNotifyData) =>
      registration.events.emit("notify", data as never)) as EmitNotify

    // Startup orphan sweep: drop state of sessions OpenCode no longer has.
    autoSweep()

    // Surface config problems once per process.
    void (() => {
      const { warnings } = readConfig(directory)
      if (warnings.length > 0 && !configWarned) {
        configWarned = true
        const toast = configWarningToast(warnings)
        if (toast) void emitNotify?.(toast)
      }
    })()
  },
})

// Tool descriptions and input schemas are declared here (registration is the
// only consumer); prompt prose lives in src/prompts.ts.
import { COMPRESS_TOOL_DESCRIPTION, RETRIEVE_TOOL_DESCRIPTION, DEAD_TURN_RETRY, POST_COMPRESS_SEAL, POST_RETRIEVE_SEAL } from "./src/prompts.js"

const COMPRESS_INPUT_SCHEMA = {
  type: "object",
  properties: {
    topic: {
      type: "string",
      description: "Short label (3-5 words) for the whole batch, shown in notifications.",
    },
    content: {
      type: "array",
      minItems: 1,
      description:
        "Entries to compress. Range-style entry: {startId, endId, summary}. Message-style entry: {messageId, summary}. Sparse entry: {spans: [{startId, endId} | {messageId}, ...], summary} — ONE summary for several disjoint spans; the messages between the spans stay untouched. All styles may be mixed in one call; batch independent selections together.",
      items: {
        type: "object",
        properties: {
          startId: {
            type: "string",
            description:
              "Range start boundary: an injected message or block token copied verbatim from the reference index.",
          },
          endId: {
            type: "string",
            description: "Range end boundary (inclusive), same token format as startId.",
          },
          messageId: {
            type: "string",
            description:
              "A single injected message token (message-style entry). Block tokens are not accepted here.",
          },
          spans: {
            type: "array",
            description:
              "Sparse entry alternative to startId/endId/messageId: disjoint spans folded under this entry's single summary. Targets need not be adjacent — batch the scattered fat messages of one topic here. Items are {startId, endId} (inclusive; block tokens allowed) or {messageId} (single message).",
            items: {
              type: "object",
              properties: {
                startId: { type: "string", description: "Span start boundary (message or block token)." },
                endId: { type: "string", description: "Span end boundary (inclusive)." },
                messageId: { type: "string", description: "Single-message span (alternative to startId/endId)." },
              },
              additionalProperties: false,
            },
          },
          blocks: {
            type: "array",
            items: { type: "integer" },
            description:
              "Re-distill entry: block numbers of existing active summary blocks, rewritten tighter under one summary. LAST RESORT — accepted only when nothing older remains foldable raw — and the rewrite must weigh at most half of the replaced text. The replaced text stays retrievable in the archive.",
          },
          summary: {
            type: "string",
            description: "Complete technical summary replacing the selected content.",
          },
          topic: {
            type: "string",
            description: "Optional per-entry label (3-5 words) for this entry's block.",
          },
        },
        required: ["summary"],
      },
    },
  },
  required: ["topic", "content"],
}

const RETRIEVE_INPUT_SCHEMA = {
  type: "object",
  properties: {
    id: {
      type: "string",
      description: 'Archive id from a stub, e.g. "zip-0001". Returns the stored original.',
    },
    search: {
      type: "string",
      description:
        "Search stored originals: a case-insensitive substring, or /pattern/flags for a regular expression.",
    },
    list: {
      type: "boolean",
      description: "List all retrievable archive ids with tool, path and size.",
    },
    restore: {
      type: "integer",
      minimum: 1,
      description:
        "Restore ONE compressed summary block (or its whole message-mode group) by block number. Alone per call; combine with mode. Use a block number shown in the context, e.g. 2 for @b2@.",
    },
    mode: {
      type: "string",
      enum: ["context", "file"],
      description:
        'Where restore puts the block. "context" (default): release it back into the conversation view through the normal safe reconciliation path, provided the estimated view stays under the safety bound. "file": export the stored summary and archived source snapshots to a private local file and return its path and size instead of the raw text. File export leaves active summaries untouched.',
    },
  },
}
