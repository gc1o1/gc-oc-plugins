// Server-side half of mcp-toggle: dynamic auto-unhide of MCP servers.
//
// The TUI entry (tui.js) owns the UI and the per-session / default toggles.
// This entry runs on the OpenCode server and implements TASK-SCOPED MCP
// visibility (user direction 2026-10-08): every fresh prompt starts a new
// task with ALL auto-managed servers hidden ("hidden again, before the new
// task decides what to unhide"), then a small LLM decision ADDS the servers
// the task at hand needs — before the turn starts, so the chosen tools are
// present for the very first model call. Mid-task re-decisions are
// additive-only: a server un-hidden during a task stays on until the task
// ends (idle); the next prompt's reset hides it again before that task
// decides. Manual "visible" pins (TUI) are always on and never managed here;
// "hidden" is always off.
//
// Options (registration options, or this plugin's user config file):
//   enabled: false           disable the plugin
//   unhideMode: "request"    when to decide: "prompt" (once at task start) or
//                            "request" (also before every LLM request; the
//                            verdict is awaited, so requests pause ~1-2s).
//                            Default "request" (user direction 2026-10-08).
//   model: "provider/id"     the single decision model (the only one used)
//   models: ["provider/id"]  accepted spelling; only models[0] is used
//   decideTimeoutMs: 4000    give up waiting for a decision reply after this
//                            many ms (250..120000). Per-session
//                            metadata.mcpToggle.timeoutMs and the learned
//                            settings.defaultTimeoutMs (TUI "Timeout:" row)
//                            win over this; DEFAULT_TIMEOUT_MS is the
//                            fallback.
//   debug: true              verbose decision logging
//
// Decision model: exactly ONE model — the pin in the user's plugin config or
// the adjacent options.json fallback.
// User direction 2026-10-07: "try only the model specified... don't try the
// fallback model" — there is NO fallback chain. If that single model errors,
// times out (the decision timeout), or answers non-conformantly, a mid-task call
// leaves visibility unchanged and a task-start call leaves the reset standing
// (the task then starts with every auto-managed server hidden). Decisions run
// at prompt admission AND re-run between LLM requests within a turn
// (session.hook "model.request"), so the agent can pick up an MCP it realizes
// mid-task that it needs (additive-only: once on, on until the task ends).
// Directory plugins receive no ctx.options, so the model is read from the
// user's plugin config file.
//
// Decision contract: {"needed": [...]} with zero, one, or more unique names
// from the candidate set (none, one, or many) and nothing else.  The JSON
// Schema (shared.js buildDecisionSchema) is stated in the prompt and
// enforced by shared.js validateDecision — the gateway accepts but IGNORES
// response_format json_schema (probed 2026-10-07: non-conformant reply), so
// enforcement is ours.

// `@opencode/plugin` does not resolve from a discovered plugin directory in
// the server runtime (the TUI runtime resolves `@opencode/plugin/tui`, the
// server one resolves nothing). Plugin.define is the identity function, so a
// local passthrough keeps the documented shape without the import.
const Plugin = { define: (def) => def }
import { appendFileSync } from "node:fs"
import { readOptionsFile } from "./config.js"
import {
  DEFAULT_TIMEOUT_MS,
  buildDecisionSchema,
  buildPerm,
  candidateLine,
  classifyDecisionFailure,
  hiddenNames,
  isHidden,
  mcpActionPatterns,
  mcpState,
  mergePatch,
  normalizeServers,
  normalizeState,
  normalizeTimeoutMs,
  normalizeUnhideMode,
  pickDecisionModel,
  planVisibility,
  serverDescription,
  validateDecision,
} from "./shared.js"

// Decision budget (user direction 2026-10-07: the old 1500ms was "too strict" —
// allow a reasonable amount of time). Measured on a small decision model
// (2026-10-07 probes): ~0.7s for a blind/tiny prompt, 1.0-2.3s for realistic
// task prompts — including the correct {"needed":["example-server"]} answer at
// 1.76s that the old 1500ms budget cut off. 4000ms is ~2x the worst observed:
// a healthy decision lands well inside it, while a hung one is still cut off
// quickly and visibility is left unchanged. The DEFAULT only — the effective
// budget is user-adjustable (shared.js DEFAULT_TIMEOUT_MS / TIMEOUT_STEPS_MS):
// session metadata.mcpToggle.timeoutMs (TUI "Timeout:" row) > learned
// settings.defaultTimeoutMs > options decideTimeoutMs > this.
// Recursion guard (the decision's own ctx.generate.text fires "model.request"
// again) + cooldown so a just-run decision is not immediately repeated.
const inFlight = new Set()
const lastDecisionAt = new Map()
const REDECIDE_COOLDOWN_MS = 1500

export default Plugin.define({
  id: "mcp-toggle",
  async setup(ctx) {
    if (pluginOptions(ctx).enabled === false) return

    try {
      dbg(ctx, "setup.settings", {
        options: pluginOptions(ctx),
        settings: await ctx.storage.get("settings"),
      })
    } catch (e) {
      dbg(ctx, "setup.settings.error", { error: String(e) })
    }

    await ctx.session.hook("prompt", async (event) => {
      // A failing or slow decision must never block prompt admission.
      try {
        await autoUnhide(ctx, event)
      } catch (e) {
        console.log(`[mcp-toggle] auto-unhide failed: ${e?.message ?? e}`)
        dbg(ctx, "auto-unhide.error", { error: String(e) })
      }
    })

    // Between-request re-decisions (user direction 2026-10-07): re-evaluate
    // MCP visibility before each LLM request WITHIN a turn so the agent can
    // pick up a server it realizes mid-task it needs. Only unhideMode
    // "request" gets here (autoUnhide returns immediately in "prompt" mode).
    //
    // The verdict is AWAITED: plugin hook handlers are awaited by the request
    // path, so the chosen tools land before THIS request goes out. That is the
    // "delays between requests" tradeoff of "request" mode (user direction
    // 2026-10-07); the pause is bounded by the decision timeout (timeoutMs in
    // autoUnhide — user-adjustable, default DEFAULT_TIMEOUT_MS). Guarded: skip
    // the decision's own generate call (inFlight — checked before any await so
    // the recursion cannot deadlock), and skip a just-decided cooldown (so the
    // prompt-hook decision is not immediately repeated). Non-conversation
    // requests (title/summary/compaction) are skipped by kind. Subagents are
    // skipped inside autoUnhide (parentID).
    await ctx.session.hook("model.request", async (req) => {
      const sessionID = req?.sessionID
      if (!sessionID || inFlight.has(sessionID)) return
      if (/title|summ|compact/i.test(String(req?.kind ?? ""))) return
      if (Date.now() - (lastDecisionAt.get(sessionID) ?? 0) < REDECIDE_COOLDOWN_MS) return
      try {
        await autoUnhide(ctx, { sessionID, prompt: { text: "" } }, { mid: true })
      } catch (e) {
        console.log(`[mcp-toggle] auto-unhide mid-task failed: ${e?.message ?? e}`)
        dbg(ctx, "auto-unhide.mid.error", { sessionID, error: String(e) })
      }
    })
  },
})

async function autoUnhide(ctx, event, opts = {}) {
  const mid = opts.mid === true
  const sessionID = event?.sessionID ?? event?.session?.id
  if (!sessionID) return

  let session = await ctx.session.get({ sessionID })
  // Subagent sessions keep the rules they inherited; only root sessions are
  // auto-managed (the TUI tags only roots at session.created).
  if (!session || session.parentID) return

  // The first prompt of a session can beat the TUI's metadata write, so give
  // the tag a moment to land before deciding.
  let meta = session.metadata?.mcpToggle
  for (let i = 0; i < 6 && meta === undefined; i += 1) {
    await sleep(250)
    session = await ctx.session.get({ sessionID })
    meta = session?.metadata?.mcpToggle
  }
  if (meta === undefined) meta = {}
  // The old global auto-unhide on/off is gone (user direction 2026-10-08):
  // eligibility is per server (tri-state "auto" — see shared.js mcpState), so
  // there is no session-level gate here.
  dbg(ctx, "auto-unhide.enter", { sessionID, meta })

  // Re-decide scope (per-session meta.mode -> plugin settings -> options ->
  // "request"): "prompt" = decide only at prompt admission; "request" = also
  // before every LLM request within a turn (mid), at the price of a pause.
  const mode = normalizeUnhideMode(meta.mode) ?? (await defaultUnhideMode(ctx))
  if (mid && mode !== "request") {
    dbg(ctx, "auto-unhide.skip", { sessionID, reason: `unhideMode ${mode}` })
    return
  }

  // Decision budget: the user's per-session "Timeout:" choice (TUI dialog),
  // else the learned standing default (defaultDecideTimeoutMs), else
  // DEFAULT_TIMEOUT_MS. Applied to every decision below.
  const timeoutMs = normalizeTimeoutMs(meta.timeoutMs) ?? (await defaultDecideTimeoutMs(ctx))

  const servers = normalizeServers(await ctx.mcp.list())
  const allNames = servers.map((s) => s.name)
  const connected = servers.filter((s) => s.status === "connected").map((s) => s.name)

  const perm = session.permissions ?? []
  // EVERY hidden name, connected or not: buildPerm rewrites the whole MCP
  // ruleset, so a hidden-but-disconnected server must stay in the plan or its
  // hide rules would be stripped on the next write.
  const hiddenAll = hiddenNames(perm, allNames)
  const hidden = hiddenAll.filter((n) => connected.includes(n))
  const autoNow = new Set(Array.isArray(meta.auto) ? meta.auto : [])
  // Manual "visible" pins (explicit tri-state) are outside plugin management:
  // never reset, never decided. Everything else is task-scoped (user direction
  // 2026-10-08) — see shared.js planVisibility.
  const pinned = allNames.filter((n) => normalizeState(meta?.states?.[n]) === "visible")
  // Auto-managed servers currently enabled: the decision markers (meta.auto),
  // independent of connection so one that dropped mid-task cannot leak past
  // the next task-start reset.
  const enabled = allNames.filter((n) => autoNow.has(n) && !isHidden(perm, n))
  const autoHidden = hidden.filter((n) => mcpState(n, perm, meta) === "auto")
  const autoVisible = connected.filter((n) => autoNow.has(n) && !isHidden(perm, n))
  // Candidate pool (tri-state, user direction 2026-10-08): only "auto" servers
  // may be touched — "hidden" is always off, "visible" always on. That is the
  // hidden "auto" ones (may be enabled) plus auto-managed enabled ones (a new
  // task must re-list them to keep them on).
  const candidates = [...new Set([...autoHidden, ...autoVisible])]
  dbg(ctx, "auto-unhide.state", { sessionID, connected, hiddenAll, autoHidden, autoVisible, enabled, pinned, candidates })

  // TASK-START RESET (user direction 2026-10-08): every fresh prompt begins a
  // new task with ALL auto-managed servers hidden — applied BEFORE the new
  // task's decision ("hidden again, before the new task decides what to unhide
  // again") and unconditionally: even when no decision follows (no candidates,
  // no model, or a failed decision), the reset stands and the task starts
  // with no MCPs. Mid-task calls never reset: a server un-hidden during the
  // task stays on until the task ends (idle).
  let curPerm = perm ?? []
  let curAuto = [...autoNow].sort()
  if (!mid) {
    const reset = planVisibility({ hidden: hiddenAll, enabled, autoNow, pinned, needed: [], mid: false })
    const resetPerm = buildPerm(perm, reset.targetHidden, allNames)
    if (JSON.stringify(resetPerm) !== JSON.stringify(curPerm)) {
      await ctx.session.update({ sessionID, permissions: resetPerm })
      curPerm = resetPerm
    }
    if (JSON.stringify(reset.nextAuto) !== JSON.stringify(curAuto)) {
      await patchMcpToggleMeta(ctx, sessionID, { auto: reset.nextAuto })
      curAuto = reset.nextAuto
    }
    dbg(ctx, "auto-unhide.reset", { sessionID, hidden: reset.targetHidden, auto: reset.nextAuto })
  }

  if (connected.length === 0) {
    dbg(ctx, "auto-unhide.skip", { sessionID, reason: "no connected servers", allNames })
    return
  }
  if (candidates.length === 0) return

  const model = await resolveDecisionModel(ctx)
  if (!model) {
    dbg(ctx, "auto-unhide.skip", { sessionID, reason: "no decision model" })
    return
  }
  const label = `${model.providerID}/${model.id}`

  const tools = await describeTools(ctx, allNames)
  const { task: ctxTask, history } = await sessionContext(ctx, sessionID)
  const task = String(event?.prompt?.text ?? "").trim().slice(0, 2000) || ctxTask
  // The task-start prompt describes the post-reset state (everything hidden);
  // a mid-task prompt shows what is on so far.
  const prompt = buildPrompt({
    task,
    candidates,
    enabled: mid ? enabled : [],
    tools,
    history,
    mid,
    // Curated one-line purposes (options.json `descriptions`) — the decision
    // model's only prose about each server. Tool names alone mislead it.
    descriptions: pluginOptions(ctx).descriptions,
  })

  // Single decision model, no fallback (user direction 2026-10-07). Mark the
  // session "deciding" (the TUI spins a Braille wheel) around the call and
  // clear any earlier failure flag. On error, timeout (the resolved timeoutMs), or
  // a non-conformant reply, a mid-task call changes nothing and a task-start
  // call leaves the reset standing; either way the failure is recorded in
  // metadata.mcpToggle.error ({kind, at}) — the TUI flashes the MCP title
  // red and pins a failure icon where the spinner was. inFlight guards the
  // decision's own generate from re-triggering "model.request";
  // lastDecisionAt debounces repeated calls.
  inFlight.add(sessionID)
  await patchMcpToggleMeta(ctx, sessionID, { deciding: true, error: null })
  let needed = null
  let genError = null
  let reply
  let failure = "error"
  try {
    const gen = ctx.generate.text({ model, prompt }).catch((e) => {
      genError = String(e)
      return undefined
    })
    reply = await withTimeout(gen, timeoutMs)
    needed = validateDecision(reply?.text ?? "", candidates)
    failure = needed === null ? classifyDecisionFailure(genError, reply) : null
    dbg(ctx, "auto-unhide.decision", {
      sessionID,
      model: label,
      raw: String(reply?.text ?? "").slice(0, 300),
      parsed: needed,
      error: genError ?? undefined,
      hidden,
      autoVisible,
    })
  } finally {
    inFlight.delete(sessionID)
    lastDecisionAt.set(sessionID, Date.now())
    // deciding: null DELETES the key (fix 3a) — no deciding:false residue.
    await patchMcpToggleMeta(ctx, sessionID, {
      deciding: null,
      error: failure ? { kind: failure, at: Date.now() } : null,
    })
  }
  if (needed === null) {
    console.log(
      `[mcp-toggle] auto-unhide ${sessionID} (${label}): decision failed (${failureDetail(failure, genError, timeoutMs)})` +
        (mid ? ", visibility unchanged" : "; the task starts with all auto MCPs hidden"),
    )
    dbg(ctx, "auto-unhide.nodecision", { sessionID, model: label, failure, error: genError ?? undefined })
    return
  }
  // validateDecision already restricted the reply to the candidate set.
  const neededSet = new Set(needed)

  // Task-scoped plan (shared.js planVisibility): prompt admission ADDS on top
  // of the reset (only `needed` is on for this task); mid-task is
  // additive-only — an un-hidden server stays on until the task ends.
  const plan = planVisibility({ hidden: hiddenAll, enabled, autoNow, pinned, needed: [...neededSet], mid })
  const newPerm = buildPerm(curPerm, plan.targetHidden, allNames)
  const rulesChanged = JSON.stringify(newPerm) !== JSON.stringify(curPerm)
  const autoChanged = JSON.stringify(plan.nextAuto) !== JSON.stringify(curAuto)

  if (rulesChanged) {
    // ctx.permission.rules is documented but absent in 2.0.22; session.update
    // carries the same session-scoped ruleset replacement.
    await ctx.session.update({ sessionID, permissions: newPerm })
  }
  // Record the decision's pick for the TUI "just chosen" flash (fix 5) —
  // ALWAYS, including "chose nothing" (names: []) and no-change verdicts, so
  // the user sees what the request goes out with. One FRESH merged metadata
  // write (fix 3b) also carrying `auto` when it changed — never a stale
  // snapshot, so the deciding/error keys written around the decision survive.
  await patchMcpToggleMeta(ctx, sessionID, {
    chosen: { names: [...neededSet], at: Date.now() },
    ...(autoChanged ? { auto: plan.nextAuto } : {}),
  })
  const enabledNow = [...neededSet].filter((n) => !enabled.includes(n))
  const disabledNow = mid ? [] : enabled.filter((n) => !neededSet.has(n))
  // Log EVERY completed decision — including no-change verdicts — so the
  // per-request re-decisions in "request" mode are visible in the server log.
  console.log(
    `[mcp-toggle] auto-unhide ${sessionID} (${label}):` +
      (enabledNow.length ? ` +${enabledNow.join(",")}` : "") +
      (disabledNow.length ? ` -${disabledNow.join(",")}` : "") +
      (!enabledNow.length && !disabledNow.length ? " (no change)" : ""),
  )
  dbg(ctx, "auto-unhide.detail", {
    sessionID,
    hiddenAll,
    enabled,
    needed: [...neededSet],
    plan,
    model: label,
  })
}

// Re-decide scope fallback (per-session meta.mode wins; see unhideMode in the
// header). The plugin's persisted settings first (the TUI store shares the
// plugin storage scope), then plugin options, then "request" — the default
// since user direction 2026-10-08 ("Apply 1-5" #4): decide before each LLM
// request so the chosen tools are fresh at every request. settings.
// defaultUnhideMode LEARNS the user's last manual "When:" choice (tui.js), so
// "every task" set once is not lost in the next session.
async function defaultUnhideMode(ctx) {
  try {
    const settings = await ctx.storage.get("settings")
    const fromSettings = normalizeUnhideMode(settings?.defaultUnhideMode)
    if (fromSettings) return fromSettings
  } catch {}
  return normalizeUnhideMode(pluginOptions(ctx).unhideMode) ?? "request"
}

// Decision-budget fallback (shared.js DEFAULT_TIMEOUT_MS / TIMEOUT_STEPS_MS):
// the learned settings.defaultTimeoutMs first (the TUI "Timeout:" row stores
// the user's last manual choice there — same learning as "When:"), then the
// explicit decideTimeoutMs option (user config, adjacent options.json, or
// registration options), then DEFAULT_TIMEOUT_MS. Per-session
// metadata.mcpToggle.timeoutMs wins over all of this (see autoUnhide).
async function defaultDecideTimeoutMs(ctx) {
  try {
    const settings = await ctx.storage.get("settings")
    const fromSettings = normalizeTimeoutMs(settings?.defaultTimeoutMs)
    if (fromSettings) return fromSettings
  } catch {}
  const opts = pluginOptions(ctx)
  return normalizeTimeoutMs(opts.decideTimeoutMs) ?? DEFAULT_TIMEOUT_MS
}

// The SINGLE decision model (user direction 2026-10-07: "try only the model
// specified... don't try the fallback model"). It is the model from the
// user's plugin config (or adjacent options.json), or explicit registration
// options. No fallback chain —
// see shared.js pickDecisionModel. Returns one {providerID, id[, variant]} or undefined.
async function resolveDecisionModel(ctx) {
  const opts = pluginOptions(ctx)
  const model = pickDecisionModel({
    model: opts.model,
    models: opts.models,
    variant: opts.variant,
  })
  dbg(ctx, "resolveDecisionModel", {
    optModel: opts.model,
    optModels: opts.models,
    resolved: model ? `${model.providerID}/${model.id}` : undefined,
  })
  return model
}

// Update metadata.mcpToggle via a FRESH read-modify-write (fix 3b): always
// re-read the session first and merge the patch into the CURRENT mcpToggle
// object (shared.js mergePatch — a null patch value DELETES the key, fix 3a),
// so concurrent writers (deciding/error around a decision, auto/chosen after
// it) never clobber each other with a stale snapshot. The TUI reads (via
// session.updated):
//   mcpToggle.deciding  - "decision in flight": spin the Braille wheel next to
//                         the MCP sidebar title; absent/false = not deciding;
//   mcpToggle.error     - {kind: "timeout" | "error" | "non-conformant", at}
//                         after a failed decision: flash the title red and
//                         pin a failure icon; null clears it;
//   mcpToggle.chosen    - {names: [...], at} — the servers the request went
//                         out with (empty names = "chose nothing"): the TUI
//                         flashes " +N" and flash-marks the chosen rows.
// No-op writes are skipped so the TUI sees no spurious session.updated events.
async function patchMcpToggleMeta(ctx, sessionID, patch) {
  try {
    const session = await ctx.session.get({ sessionID })
    const prev = session?.metadata?.mcpToggle ?? {}
    const next = mergePatch(prev, patch)
    if (JSON.stringify(next) === JSON.stringify(prev)) return
    const metadata = { ...(session?.metadata ?? {}), mcpToggle: next }
    await ctx.session.update({ sessionID, metadata })
  } catch (e) {
    dbg(ctx, "patchMcpToggleMeta.error", { sessionID, error: String(e) })
  }
}

// Human-readable decision failure for the log line and the dbg trace.
function failureDetail(kind, genError, timeoutMs) {
  if (kind === "timeout") return `no reply within ${timeoutMs}ms`
  if (kind === "error") return `model error: ${String(genError ?? "unknown").slice(0, 120)}`
  return "non-conformant reply"
}

// User config merged with explicit registration options (ctx.options win on
// key conflicts) — the one place the merged view is built.
function pluginOptions(ctx) {
  return { ...readOptionsFile(), ...(ctx.options ?? {}) }
}

// Map registered tools back to their MCP server ("<server>_<tool>").
async function describeTools(ctx, allNames) {
  const out = new Map()
  try {
    for (const tool of (await ctx.tool.list()) ?? []) {
      const id = tool.id ?? tool.name
      if (typeof id !== "string") continue
      const match = matchServer(id, allNames)
      if (!match) continue
      if (!out.has(match.name)) out.set(match.name, [])
      out.get(match.name).push(id.slice(match.prefix.length))
    }
  } catch {}
  return out
}

function matchServer(id, allNames) {
  let best = null
  for (const name of allNames) {
    for (const pat of mcpActionPatterns(name)) {
      const prefix = pat.slice(0, -1) // drop the trailing "*"
      if (id.startsWith(prefix) && (!best || prefix.length > best.prefix.length)) {
        best = { name, prefix }
      }
    }
  }
  return best
}

async function sessionContext(ctx, sessionID) {
  try {
    const raw = await ctx.session.context({ sessionID })
    const messages = Array.isArray(raw) ? raw : (raw?.data ?? [])
    const lines = []
    let task = ""
    for (const m of messages) {
      // OpenCode 2.0.22 context messages are {type:"user", text, ...} and
      // {type:"assistant", content:[{type:"text", text}, ...]} — role in
      // `type`, user text in `text`, parts in `content`. Older shapes used
      // {info:{role}, parts:[...]}; support both.
      const role = m?.type ?? m?.info?.role ?? m?.role ?? "message"
      const parts = m?.parts ?? m?.info?.parts ?? m?.content ?? []
      const joined = (Array.isArray(parts) ? parts : [])
        .filter((p) => p?.type === "text" && typeof p?.text === "string")
        .map((p) => p.text)
        .join("\n")
      const text = (typeof m?.text === "string" && m.text ? m.text : joined).slice(0, 400)
      if (text) {
        lines.push(`${role}: ${text}`)
        if (role === "user") task = text
      }
    }
    return { task, history: lines.slice(-6).join("\n") }
  } catch {
    return { task: "", history: "" }
  }
}

function buildPrompt({ task: taskText, candidates, enabled, tools, history, mid, descriptions }) {
  const onSet = new Set(enabled)
  const lines = candidates.map((name) =>
    candidateLine({
      name,
      state: onSet.has(name) ? "enabled" : "hidden",
      tools: tools.get(name) ?? [],
      description: serverDescription(name, descriptions),
    }),
  )
  const task = String(taskText ?? "").slice(0, 2000) || "(no text; see attachments)"

  return [
    "You route MCP tool servers for an AI coding agent. Below are CANDIDATE servers;",
    "decide which of them the user's task needs. Candidates are auto-managed and",
    "TASK-SCOPED: at the start of each task every one of them is hidden, and only",
    "what the task needs is enabled again — nothing carries over from earlier tasks.",
    mid
      ? "This is a WITHIN-TASK re-decide: [enabled] servers stay on; listing a [hidden]" +
        " one turns it on for the REST of the task. Nothing is ever disabled here."
      : "This is the TASK-START decide: all candidates are [hidden] right now; listing a" +
        " server turns it on for the WHOLE task, anything you omit stays hidden.",
    "",
    "Candidates (name [state] purpose; tools: ...):",
    ...lines,
    "",
    "User task:",
    `"""`,
    task,
    `"""`,
    history ? `\nRecent conversation (truncated):\n${history}` : "",
    "",
    "Rules:",
    "- List a server only if its tools are plausibly needed within the next few",
    "  minutes for THIS task. Fewer servers is better; prefer none over guesses.",
    "- The purpose text beats name similarity: look-alike names are DIFFERENT",
    "  systems. Pick by what the purpose says the server is for (and explicitly",
    "  not for), not by keyword overlap between the task and a server or tool name.",
    "- Use only candidate names verbatim.",
    '- Reply with ONLY compact JSON: {"needed":["candidate-name"]} — zero, one, or',
    "  more names (none, one, or many of the candidates).",
    "- The reply MUST validate against this JSON Schema:",
    JSON.stringify(buildDecisionSchema(candidates)),
  ].join("\n")
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function dbg(ctx, msg, extra) {
  // Server-side console output does not reach opencode.log; MCP_TOGGLE_DEBUG
  // names a file that receives the decision trace (also handy for auditing).
  const file = process.env.MCP_TOGGLE_DEBUG
  if (file) {
    try {
      appendFileSync(file, `${new Date().toISOString()} ${msg} ${JSON.stringify(extra ?? {})}\n`)
    } catch {}
  }
  if (!pluginOptions(ctx).debug) return
  try {
    console.log(`[mcp-toggle] ${msg}`, JSON.stringify(extra ?? {}))
  } catch {}
}
