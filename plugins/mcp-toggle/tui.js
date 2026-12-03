// mcp-toggle — per-session MCP visibility toggling for the OpenCode V2 TUI.
//
// Ported from the V1 TUI plugin.
// V2 API mapping applied:
//   api.kv                      -> context.storage.store()
//   api.client.mcp.status()     -> context.data.location.mcp.server.list() (reactive cache)
//   api.client.mcp.connect/     -> context.client.mcp.connect/disconnect (experimental routes)
//     disconnect
//   api.client.session.get      -> context.client.session.get  (Session.Info.permissions)
//   api.client.session.update   -> context.client.session.update (replaces session rules)
//   api.client.session.prompt   -> dropped (V1 tools-map hack; V2 rules express everything)
//     ({noReply, tools})
//   api.client.app.log          -> dbg() debug sink (no app.log in V2; gated behind options.debug)
//   api.slots.register          -> context.ui.slot()
//     (sidebar_content, home_bottom)   (sidebar.content; app slot + route/width guard)
//   api.ui.dialog.replace(      -> await context.ui.dialog.select() loop
//     DialogSelect)
//   api.ui.toast()              -> context.ui.toast.show()
//   api.keymap.registerLayer    -> context.keymap.layer()
//   api.event.on("session.created") -> context.data.on("session.created", ...)
//   api.lifecycle.onDispose     -> cleanup function returned by setup
//   api.route.current           -> context.ui.router.current()
//   api.state.mcp()/session.get -> context.data.location.mcp.server.list()/data.session.get()
//   api.renderer.terminalWidth  -> useTerminalDimensions() (best effort)
//
// V1 permission rules {permission, pattern, action} become V2 rules
// {action, resource, effect}; an MCP server "foo" is hidden by denying the
// tool-permission actions "foo_*" with resource "*".

import { readOptionsFile, writeOptionsFile } from "./config.js"
import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin/tui"
import { jsx } from "@opentui/solid/jsx-runtime"
import { Show, For, Switch, Match, createMemo, createSignal } from "solid-js"
import {
  DEFAULT_TIMEOUT_MS,
  GLYPHS,
  applyDecisionModelChoice,
  buildPerm as buildPermFor,
  cycleState,
  cycleTimeoutMs,
  createConnectionTracker,
  createDecisionClock,
  decisionModelRowFor,
  decisionModelRows,
  denyRule,
  descriptionsToText,
  effortChoices,
  eventNameFromEvent,
  formatTimeoutMs,
  isHidden,
  isPairedRelease,
  mcpActionPatterns,
  mcpState,
  normalizeChoice,
  normalizeServers,
  normalizeState,
  normalizeTimeoutMs,
  normalizeUnhideMode,
  parseDescriptionsText,
  pickDecisionModel,
  sessionIDFromEvent,
  sessionInfoFromEvent,
  sessionPermissions,
  slotSessionID,
  stripMcpDenies as stripMcpDeniesFor,
  unwrapSession,
  withDescription,
} from "./shared.js"

// Toast suffix for a manual change made inside a session that ALSO became the
// default for new sessions (the learning behavior: a manual choice is the
// user's standing preference — user direction 2026-10-08).
const defaultTooLabel = "new-session default"

function h(type, props, ...children) {
  const p = {}
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (typeof v === "function" && !k.startsWith("on") && k !== "children" && k !== "ref") {
        Object.defineProperty(p, k, { get: v, enumerable: true, configurable: true })
      } else {
        p[k] = v
      }
    }
  }
  if (children.length >= 1) p.children = children.length === 1 ? children[0] : children
  return jsx(type, p)
}

// Dialog geometry (/btw dialog idiom, scheduler plugin): core hard-caps
// dialog widths (medium 60 / large 88 / xlarge 116 columns) and Yoga does
// not shrink a text below its intrinsic width, so every text is clipped to
// the interior column budget before it is rendered.
// DIALOG_SIZE drives the descriptions editor, which still uses the host
// dialog ("large" is the middle preset: medium was too small, xlarge too
// wide). The options surface cannot use the host dialog: 70 columns is not a
// preset and its height follows the content, so OptionsOverlay draws it in
// the app slot at 70x36 (user direction 2026-11-05).
const DIALOG_SIZE = "large"
const DIALOG_COLS = 70
const OPTIONS_COLS = 70
const OPTIONS_ROWS = 36

function clip(text, max) {
  const s = String(text ?? "")
  return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 3))}...`
}

// Section header line: a plain clipped label (the call site styles it bold
// accent and puts a blank line above). No rule fill -- the spacing and the
// styling separate the bands (user direction 2026-10-22).
function sectionLine(label, cols) {
  return clip(String(label ?? ""), Math.max(4, cols - 4))
}

// Try/catch wrapper (scheduler plugin idiom): theme lookups and widget
// calls must never throw through a render or a key handler.
function safe(fn) {
  try {
    return fn()
  } catch {
    return undefined
  }
}

export default Plugin.define({
  id: "mcp-toggle",
  async setup(context) {
    if (readOptionsFile(process.env, homedir()).enabled === false) return

    // ---------------------------------------------------------------- storage
    const [persist, updatePersist] = context.storage.store("settings", {
      initial: {
        sidebarOpen: true,
        defaultHidden: [],
        defaultAutoUnhide: false,
        defaultUnhideMode: "request",
        defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
        hideOff: false,
      },
    })

    // useTerminalDimensions lives in one of the OpenTUI runtime modules; both
    // are importable from plugin code. Resolve it best effort for the wide-
    // terminal gate on the home overlay.
    let useTerminalDimensions = null
    for (const spec of ["@opentui/solid", "@opentui/core"]) {
      try {
        const mod = await import(spec)
        if (typeof mod.useTerminalDimensions === "function") {
          useTerminalDimensions = mod.useTerminalDimensions
          break
        }
      } catch {}
    }

    function dbg(msg, extra) {
      // V1 wrote to the app log via api.client.app.log. V2 has no log-write
      // endpoint; emit only when options.debug is set so the TUI stays clean.
      if (readOptionsFile(process.env, homedir()).debug) {
        try {
          console.error(`[mcp-toggle] ${msg}`, JSON.stringify(extra ?? {}))
        } catch {}
      }
    }

    // Trace file (diagnostics, 2026-10-08): set MCP_TOGGLE_TRACE=/path/file to
    // timestamp every state-mirroring transition (events vs cache reads) and
    // measure the delivery latency behind the spinner/X/" +N" feedback. Inert
    // when the env var is unset; deduped per (label, session) unless `always`.
    let traceFs = null
    const traceFile = typeof process !== "undefined" ? process.env.MCP_TOGGLE_TRACE : undefined
    if (traceFile) {
      try {
        traceFs = await import("node:fs")
      } catch {}
    }
    const traceSeen = new Map()
    function trace(label, sessionID, data, always = false) {
      if (!traceFs || !traceFile) return
      try {
        const key = `${label}|${sessionID ?? "-"}`
        const payload = JSON.stringify(data ?? {})
        if (!always && traceSeen.get(key) === payload) return
        traceSeen.set(key, payload)
        traceFs.appendFileSync(
          traceFile,
          `${new Date().toISOString()} ${label} ${sessionID ?? "-"} ${payload}\n`,
        )
      } catch {}
    }

    // ------------------------------------------------------------------ state
    const [open, setOpen] = createSignal(persist.sidebarOpen !== false)
    function toggleOpen() {
      const next = !open()
      setOpen(next)
      updatePersist((draft) => {
        draft.sidebarOpen = next
      })
    }

    // Sidebar row filter (user direction 2026-11-10): "hide off servers"
    // drops every server whose connection switch reads off, so a long list of
    // inactive servers does not cost rows. Persisted with the panel's other
    // settings and toggled from the options dialog's Sidebar section; the
    // panel's title row (with its config chip) always stays, so the setting is
    // reachable again even when every server is filtered out.
    const [hideOff, setHideOff] = createSignal(persist.hideOff === true)
    const [pendingConnections, setPendingConnections] = createSignal(new Set())
    const connectionTracker = createConnectionTracker(setPendingConnections)
    const connectionPending = (loc, name) => pendingConnections().has(connectionTracker.key(loc, name))
    const pendingColor = () =>
      context.theme.text.feedback?.warning?.base ?? context.theme.hue?.accent?.[200] ?? context.theme.text.base
    function toggleHideOff() {
      const next = !hideOff()
      setHideOff(next)
      updatePersist((draft) => {
        draft.hideOff = next
      })
      return next
    }

    const [permCache, setPermCache] = createSignal({})
    // Mirror of session metadata.mcpToggle: the reactive cache lags server
    // writes by ~5.5s and session.updated never reaches TUI plugins (2.0.22),
    // so the sidebar's Visible/Auto/Hidden buttons read THIS cache first (fed
    // by the ~330ms live sync, manual patches, and session.created seeding) --
    // otherwise "auto" rows show hidden/visible/auto fallbacks at startup.
    const [metaCache, setMetaCache] = createSignal({})

    // ASCII spinner: animated next to the "MCP" sidebar title while a
    // decision is in flight (index.js sets session metadata
    // mcpToggle.deciding around each decision call; the session.updated
    // handler below mirrors it into the decision clock). One interval drives
    // the frame and only advances (re-renders) while a session is deciding.
    const SPIN = GLYPHS.spin
    const [spinFrame, setSpinFrame] = createSignal(0)
    // Bumped on a deciding start/end and when a 700ms dwell deadline expires
    // with the frame already at 0 (no frame value changes then).
    const [spinEpoch, setSpinEpoch] = createSignal(0)
    const decisionClock = createDecisionClock({ frames: SPIN })
    function markDeciding(sessionID, deciding) {
      if (decisionClock.markDeciding(sessionID, deciding)) setSpinEpoch((n) => n + 1)
    }

    // Decision-failure state (index.js writes metadata.mcpToggle.error =
    // {kind, at} when a decision fails and clears it when a decision starts or
    // succeeds). errorSessions mirrors it; the sidebar shows an ASCII "X" next
    // to the title (where the spinner was) until the next decision attempt —
    // the title itself never changes color (user direction 2026-10-08).
    const [errorSessions, setErrorSessions] = createSignal({})
    function noteDecisionError(sessionID, err) {
      trace("note.error", sessionID, { kind: err?.kind ?? null })
      setErrorSessions((prev) => (Boolean(prev[sessionID]) === Boolean(err) ? prev : { ...prev, [sessionID]: err ?? null }))
    }

    // "Just chosen" flash (user direction 2026-10-08, "Apply 1-5" #5): index.js
    // records every decision's pick in metadata.mcpToggle.chosen = {names, at}
    // — exactly the servers the request goes out with, empty names = "chose
    // nothing". A NEWER choice flashes ~2.5s: the title shows " +N". The same
    // names stay highlighted in the sidebar for Auto servers, so a row keeps
    // saying "the current decision picked me" after the flash ends (user
    // direction 2026-11-05: "I don't know if an auto MCP is still active
    // following that decision"); the mark is cleared when the next decision
    // starts.
    const [choiceFlash, setChoiceFlash] = createSignal({})
    const [lastChoice, setLastChoice] = createSignal({})
    const seenChoiceAt = new Map()
    function noteChoice(sessionID, choice) {
      if (!choice || typeof choice.at !== "number") return
      if (choice.at <= (seenChoiceAt.get(sessionID) ?? 0)) return
      trace("note.choice", sessionID, choice, true)
      seenChoiceAt.set(sessionID, choice.at)
      setChoiceFlash((prev) => ({ ...prev, [sessionID]: choice }))
      // The same record outlives the flash: Auto rows use it to keep their
      // green name until the next decision starts.
      setLastChoice((prev) => ({ ...prev, [sessionID]: choice }))
      setTimeout(() => {
        setChoiceFlash((prev) => {
          // Only clear OUR flash: when decisions chain, an older timer must
          // not wipe a newer flash (that truncated every " +N" to ~0.3s and
          // made it nearly invisible).
          if (prev[sessionID]?.at !== choice.at) return prev
          const next = { ...prev }
          delete next[sessionID]
          return next
        })
      }, 2500)
    }

    // Cache -> signal sync (2026-10-08): deciding/error/chosen/perm state is
    // mirrored into signals from session.updated events. Feed the same
    // signals from the reactive session cache too, so the spinner, X and
    // " +N" flash still render when an event is missed and regardless of
    // payload shape.
    function applyToggleState(sessionID, session, src = "cache") {
      if (!sessionID || !session) return
      const toggle = session.metadata?.mcpToggle
      // Keep the metadata mirror fresh (see metaCache) — this runs with a full
      // session from context.client.session.get every ~330ms.
      setMetaCache((prev) =>
        JSON.stringify(prev[sessionID] ?? null) === JSON.stringify(toggle ?? null)
          ? prev
          : { ...prev, [sessionID]: toggle ?? {} },
      )
      const deciding = toggle?.deciding === true
      trace("state", sessionID, {
        src,
        deciding,
        err: toggle?.error?.kind ?? null,
        chosenAt: toggle?.chosen?.at ?? null,
        has: Boolean(toggle),
      })
      markDeciding(sessionID, deciding)
      if (deciding) {
        // A new decision supersedes the previous pick: drop the persistent
        // Auto-row mark until this decision records its own choice.
        setLastChoice((prev) => {
          if (!(sessionID in prev)) return prev
          const next = { ...prev }
          delete next[sessionID]
          return next
        })
      }
      noteDecisionError(sessionID, toggle?.error ?? null)
      noteChoice(sessionID, normalizeChoice(toggle?.chosen))
      const fresh = sessionPermissions(session)
      setPermCache((prev) =>
        JSON.stringify(prev[sessionID] ?? null) === JSON.stringify(fresh)
          ? prev
          : { ...prev, [sessionID]: fresh },
      )
    }

    // The reactive cache (context.data.session.get) lags server-side metadata
    // writes by ~5.5s in this build (measured 2026-10-08 with MCP_TOGGLE_TRACE:
    // a verdict stamped chosen.at=T surfaced at T+5455ms) and session.updated
    // never reaches TUI plugins at all — so transient state like `deciding`
    // was never visible and X/" +N" arrived seconds late ("only see the X at
    // the end"). Keep the cheap cache sync as a fallback and refresh from the
    // server directly (context.client.session.get reads fresh state).
    function syncToggleStateFromCache(sessionID) {
      if (!sessionID) return
      applyToggleState(sessionID, context.data.session.get(sessionID), "cache")
    }

    let liveSyncBusy = false
    async function syncToggleStateLive(sessionID) {
      if (!sessionID || liveSyncBusy) return
      liveSyncBusy = true
      try {
        const session = unwrapSession(await context.client.session.get({ sessionID }))
        applyToggleState(sessionID, session, "live")
      } catch {
        syncToggleStateFromCache(sessionID)
      } finally {
        liveSyncBusy = false
      }
    }

    // One interval drives the spinner frame and the live sync — but only at
    // full rate while feedback can change quickly (a decision in flight or
    // within its 700ms dwell).  Idle, the frame clock stops (no spinner is
    // visible) and the live sync drops to one backstop fetch per 3s.  The old
    // unconditional ~330ms session.get polling cost ~3 fetches/second for the
    // whole session (2026-10-14 perf pass).
    let spinTick = 0
    const spinTimer = setInterval(() => {
      const sid = getSessionID()
      const spin = decisionClock.tick()
      const active = spin.active
      // Fast live sync every 3rd tick (~330ms) while a decision can flip
      // between renders.  Deliberately NOT mirroring the reactive cache here:
      // it serves stale, oscillating snapshots (trace showed it alternating a
      // frozen {deciding:true, chosen:null} against live truth), which churns
      // the spinner.  Cache stays as the network-failure fallback inside
      // syncToggleStateLive.
      if (spinTick % (active ? 3 : 30) === 0) void syncToggleStateLive(sid)
      spinTick += 1
      // The gate is computed by the clock from the raw deciding flags + dwell
      // deadlines, NOT from isDeciding: that memo must keep re-evaluating on
      // frame ticks to expire its 700ms dwell, and reading the memo as the
      // gate froze its last value (the spinner stuck on).  A decision start
      // still renders immediately — markDeciding bumps spinEpoch directly.
      // `wake` covers the deadline expiring while the frame is already 0:
      // nothing else changes then, so without it the pipe stays on screen.
      if (spin.changed) setSpinFrame(spin.frame)
      if (spin.wake) setSpinEpoch((n) => n + 1)
    }, 100)

    // ----------------------------------------------------------- data helpers
    function defaultLocation() {
      return context.location ?? context.data.location.default()
    }

    function sessionLocation(sessionID) {
      const session = sessionID ? context.data.session.get(sessionID) : undefined
      return session?.location ?? defaultLocation()
    }

    function locParam(loc) {
      return loc ? { directory: loc.directory } : undefined
    }

    function serverList(loc) {
      return normalizeServers(context.data.location.mcp.server.list(locParam(loc)) ?? [])
    }

    async function refreshMcpStatus(loc) {
      try {
        const where = locParam(loc ?? defaultLocation())
        context.data.location.mcp.server.invalidate(where)
        await context.data.location.mcp.server.sync(where)
      } catch {}
    }

    function getSessionID() {
      const route = context.ui.router.current()
      if (route && route.type === "session" && route.sessionID) return route.sessionID
      return null
    }

    function getMcpNames() {
      return serverList(defaultLocation()).map((m) => m.name)
    }

    // ------------------------------------------------------- permission rules
    // Rule helpers live in shared.js (the server entry, index.js, imports the
    // same ones so auto-unhide and manual toggles agree on what "hidden" is).
    function stripMcpDenies(perm) {
      return stripMcpDeniesFor(perm, getMcpNames())
    }

    function buildPerm(base, hiddenMcps) {
      return buildPermFor(base, hiddenMcps, getMcpNames())
    }

    function getHidden(perm) {
      return getMcpNames().filter((n) => isHidden(perm, n))
    }

    async function getPermission(sessionID) {
      try {
        // session.get answers {data: Session.Info} over the wire (V2 API
        // wraps); some client layers unwrap. shared.js sessionPermissions
        // tolerates both shapes and the legacy singular `permission` spelling,
        // so the active state buttons always track the real ruleset (fix 2).
        const res = await context.client.session.get({ sessionID })
        return sessionPermissions(res)
      } catch {
        return []
      }
    }

    async function setPermission(sessionID, perm) {
      dbg("setPermission.sending", { sessionID, count: perm.length, perm, mcpNames: getMcpNames() })
      try {
        await context.client.session.update({ sessionID, permissions: perm })
      } catch (e) {
        dbg("setPermission.error", { sessionID, error: String(e) })
        throw e
      }
      const fresh = await getPermission(sessionID)
      setPermCache((prev) => ({ ...prev, [sessionID]: fresh }))
      dbg("setPermission.freshRead", { sessionID, count: fresh.length, perm: fresh })
    }

    // Apply one server's tri-state (user direction 2026-10-08: hidden, visible,
    // auto): "visible" removes the deny rules, "hidden"/"auto" add them ("auto"
    // keeps the server eligible for the auto-unhide decision). Manual changes
    // win over auto-unhide, so the name is dropped from meta.auto in the same
    // metadata write that records the state.
    async function applyMcpState(sessionID, mcpName, next, perm) {
      const hiddenSet = new Set(getHidden(perm))
      if (next === "visible") hiddenSet.delete(mcpName)
      else hiddenSet.add(mcpName)
      const newPerm = buildPerm(perm, [...hiddenSet])
      await setPermission(sessionID, newPerm)
      await patchMcpMeta(sessionID, (m) => {
        m.states = { ...(m.states ?? {}), [mcpName]: next }
        const auto = new Set(Array.isArray(m.auto) ? m.auto : [])
        auto.delete(mcpName)
        m.auto = [...auto]
      })
      return newPerm
    }

    async function hideAll(sessionID, perm) {
      const newPerm = buildPerm(perm, getMcpNames())
      await setPermission(sessionID, newPerm)
      await patchMcpMeta(sessionID, (m) => {
        m.states = Object.fromEntries(getMcpNames().map((n) => [n, "hidden"]))
        m.auto = []
      })
      return newPerm
    }

    // Bulk "auto": same permission layout as hideAll (everything denied) but
    // every server stays eligible for the auto-unhide decision.
    async function autoAll(sessionID, perm) {
      const newPerm = buildPerm(perm, getMcpNames())
      await setPermission(sessionID, newPerm)
      await patchMcpMeta(sessionID, (m) => {
        m.states = Object.fromEntries(getMcpNames().map((n) => [n, "auto"]))
        m.auto = []
      })
      return newPerm
    }

    async function showAll(sessionID, perm) {
      const newPerm = stripMcpDenies(perm)
      await setPermission(sessionID, newPerm)
      await patchMcpMeta(sessionID, (m) => {
        m.states = Object.fromEntries(getMcpNames().map((n) => [n, "visible"]))
        m.auto = []
      })
      return newPerm
    }

    function getDefaultHidden() {
      return persist.defaultHidden ?? []
    }

    // updatePersist applies the draft asynchronously; await these setters
    // before reading persist again or the UI shows stale state.
    function setDefaultHidden(names) {
      return updatePersist((draft) => {
        draft.defaultHidden = names
      })
    }

    function getDefaultAutoUnhide() {
      // Legacy (pre-tri-state) default toggle: kept only so defaultStates()
      // can migrate old settings ("hidden" + toggle on were the candidates).
      return persist.defaultAutoUnhide === true
    }

    // Re-decide scope (per-session meta.mode, or this default): "prompt" =
    // auto-unhide is decided only at task start; "request" = also before every
    // LLM request within a task (the verdict is awaited, so requests pause
    // between each other — user direction 2026-10-07). The DEFAULT starts as
    // "request" (user direction 2026-10-08, "Apply 1-5" #4) but LEARNS from
    // manual changes: every "When:" toggle — in a session or on the defaults
    // dialog — stores the choice here, so "every task" chosen once is assumed
    // for the sessions after it instead of reverting (user direction
    // 2026-10-08).
    function getDefaultUnhideMode() {
      return normalizeUnhideMode(persist.defaultUnhideMode) ?? "request"
    }

    function setDefaultUnhideMode(next) {
      return updatePersist((draft) => {
        draft.defaultUnhideMode = next
      })
    }

    function toggleUnhideMode(current) {
      return current === "request" ? "prompt" : "request"
    }

    // Decision timeout default for new sessions (shared.js DEFAULT_TIMEOUT_MS /
    // TIMEOUT_STEPS_MS): how long the server entry (index.js) waits for the
    // decision model's reply before giving up. LEARNING, like "When:" (user
    // direction 2026-10-08): every manual "Timeout:" change — in a session or
    // on the defaults dialog — records itself here, so the next new session
    // starts where the user last left it.
    function getDefaultTimeoutMs() {
      return normalizeTimeoutMs(persist.defaultTimeoutMs) ?? DEFAULT_TIMEOUT_MS
    }

    function setDefaultTimeoutMs(next) {
      return updatePersist((draft) => {
        draft.defaultTimeoutMs = next
      })
    }

    // Per-MCP default tri-state for new sessions (user direction 2026-10-08):
    // "hidden" (always off) | "visible" (always on) | "auto" (the auto-unhide
    // decision may enable it). defaultStates() migrates the legacy pair on
    // read (defaultHidden list + defaultAutoUnhide flag): hidden with the old
    // toggle on were the auto-unhide candidates, so they map to "auto".
    // LEARNING (user direction 2026-10-08): every MANUAL tri-state change —
    // in a session (dialog row, bulk row, sidebar click) or on the defaults
    // dialog — also records itself here, so what the user last set is what the
    // next new session starts with ("same logic ... to know, for the next new
    // session, what to be visible/hidden/auto"). Auto-unhide DECISION picks
    // (metadata.mcpToggle.auto) are task-scoped guesses and never touch this.
    function defaultStates() {
      const explicit = persist.defaultStates ?? {}
      const legacyHidden = getDefaultHidden()
      const legacyAuto = getDefaultAutoUnhide()
      const out = {}
      for (const name of getMcpNames()) {
        const st = normalizeState(explicit[name])
        if (st) out[name] = st
        else if (legacyHidden.includes(name)) out[name] = legacyAuto ? "auto" : "hidden"
        else out[name] = "visible"
      }
      return out
    }

    function setDefaultState(name, state) {
      const next = { ...defaultStates(), [name]: state }
      return updatePersist((draft) => {
        draft.defaultStates = next
      })
    }

    function setDefaultStatesAll(state) {
      const next = {}
      for (const name of getMcpNames()) next[name] = state
      return updatePersist((draft) => {
        draft.defaultStates = next
      })
    }

    // Per-session auto-unhide state lives in session metadata
    // (metadata.mcpToggle = {states, mode, timeoutMs, auto}) so the server entry
    // (index.js)
    // can read it at prompt-admission time. `states` is the tri-state map
    // (hidden/visible/auto), `auto` lists the servers made visible by
    // auto-unhide; manual toggles drop names from it (manual wins).
    async function getMcpMeta(sessionID) {
      try {
        const session = unwrapSession(await context.client.session.get({ sessionID }))
        return { ...(session?.metadata?.mcpToggle ?? {}) }
      } catch (e) {
        dbg("getMcpMeta.error", { sessionID, error: String(e) })
        return {}
      }
    }

    async function patchMcpMeta(sessionID, mutate) {
      try {
        // unwrapSession: tolerate the {data: Session.Info} wire shape (fix 2),
        // so the read-modify-write merges into the real current metadata.
        const session = unwrapSession(await context.client.session.get({ sessionID }))
        const meta = { ...(session?.metadata ?? {}) }
        const mcp = { ...(meta.mcpToggle ?? {}) }
        mutate(mcp)
        meta.mcpToggle = mcp
        await context.client.session.update({ sessionID, metadata: meta })
        setMetaCache((prev) => ({ ...prev, [sessionID]: mcp }))
        return mcp
      } catch (e) {
        dbg("patchMcpMeta.error", { sessionID, error: String(e) })
        return null
      }
    }

    // --------------------------------------------------------------- dialogs
    // Full-word state labels for the dialog. The sidebar abbreviates these to
    // Vis/Auto/Hide because its column is narrow; the dialog has room, so its
    // server rows spell the states out. Both surfaces drop square brackets to
    // keep the rows calm (user direction 2026-11-05).
    function stateLabel(state) {
      return state === "visible" ? "Visible" : state === "auto" ? "Auto" : "Hidden"
    }

    // ---------------------------------------------- config descriptions
    // The curated one-line purpose texts (`descriptions` in the user's plugin
    // config) get their UI here: the editor shows them as `name: description`
    // lines and writes them back to the user config file (which index.js
    // re-reads before every decision), preserving its other keys. Set
    // MCP_TOGGLE_OPTIONS_MIRROR to also write a copy elsewhere.

    function readPluginOptions() {
      return readOptionsFile(process.env, homedir())
    }

    function writeDescriptions(descriptions) {
      const options = readPluginOptions()
      if (Object.keys(descriptions).length) options.descriptions = descriptions
      else delete options.descriptions
      writeOptionsFile(options, process.env, homedir())
    }

    // Two-step decision model/effort picker behind the options dialog's `m`
    // key: load the enabled model catalog, preselect the configured model and
    // -- for that model -- its effort variant, then persist the choice as a
    // string `model: "provider/id"` plus the top-level `variant` (deleted for
    // the default effort).  Every other option key is preserved.  Returns
    // {title, variant} on success and null on cancel/failure.  This helper
    // deliberately does NOT open or close the options surface: the caller owns
    // presentation (close, run, reopen in a finally).
    async function chooseDecisionModel() {
      const toastError = (message) =>
        context.ui.toast.show({ title: "mcp-toggle", message, variant: "error", duration: 8000 })
      let rows
      try {
        const location = defaultLocation()
        await context.data.location.model.sync(location)
        rows = decisionModelRows(context.data.location.model.list(location) ?? [])
      } catch (e) {
        toastError(`Model list failed: ${String(e?.message ?? e).slice(0, 200)}`)
        return null
      }
      if (!rows.length) {
        toastError("No models available for the MCP decision")
        return null
      }
      const before = readPluginOptions()
      const current = pickDecisionModel({
        model: before.model,
        models: before.models,
        variant: before.variant,
      })
      const currentRow = decisionModelRowFor(rows, current)
      try {
        const picked = await context.ui.dialog.select({
          title: "Decision model",
          placeholder: "Filter models…",
          options: rows,
          current: currentRow?.value,
        })
        if (picked == null) return null
        const value = picked?.value ?? picked
        const row = rows.find((r) => r.value === String(value))
        if (!row) {
          toastError("Could not map that pick to a model")
          return null
        }
        const effort = await context.ui.dialog.select({
          title: `Effort for ${row.title}`,
          options: effortChoices(row.model),
          current: row === currentRow ? (current?.variant ?? "") : "",
        })
        if (effort == null) return null
        const variant = String(effort?.value ?? effort)
        // Fresh read right before the write so a concurrent edit survives.
        const next = applyDecisionModelChoice(
          readPluginOptions(),
          row.model.providerID,
          row.model.modelID || row.model.id,
          variant,
        )
        writeOptionsFile(next, process.env, homedir())
        context.ui.toast.show({
          title: "mcp-toggle",
          message: `MCP decision model: ${row.title}${variant ? "@" + variant : " (default)"}`,
          duration: 6000,
        })
        return { title: row.title, variant }
      } catch (e) {
        toastError(`Could not set the MCP decision model: ${String(e?.message ?? e).slice(0, 200)}`)
        return null
      }
    }

    // Growing multi-line text editor (the scheduler plugin's prompt-editor
    // idiom): a textarea opening 4 rows tall and growing with the wrapped
    // text up to 12. It behaves like a normal text box: enter (also
    // shift+enter) inserts a newline and escape exits SAVING the current
    // text. Enter needs the dialog's keymap layer -- the key arrives as
    // "enter", while the widget's own default map only binds
    // return/kpenter/linefeed. Resolves the edited text.
    function editorText({ title, value, placeholder }) {
      const show = safe(() => context.ui.dialog.show)
      if (typeof show !== "function") {
        return Promise.resolve(context.ui.dialog.prompt({ title, placeholder: placeholder ?? "" }))
      }
      return new Promise((resolve) => {
        let settled = false
        let editor
        // Paired-click state for the "esc save" hint (shared.js isPairedRelease).
        let savePress = null
        // Last non-empty text seen -- belt for the exit read below.
        let shadow = typeof value === "string" ? value : ""
        const finish = (text) => {
          if (settled) return
          settled = true
          resolve(text)
          safe(() => context.ui.dialog.clear())
        }
        // Exit reads the live element first (plainText is the edit widget's
        // documented text getter) and falls back to the onContentChange
        // shadow -- the dialog may tear the element down around us.  Empty is
        // never a useful save, so a blank read falls through the chain
        // instead of committing "" (scheduler editor contract).
        const readText = () => {
          const live = safe(() => editor?.plainText)
          return typeof live === "string" && live.length ? live : shadow
        }
        const save = () => finish(readText())
        // Insert a newline -- the "normal text box" enter behaviour.  The
        // widget's "newline" action target is newLine(); insertText keeps
        // "\n" on this widget (only the one-line input strips it).
        const newline = () => {
          safe(() => {
            const el = editor
            if (!el || el.isDestroyed) return
            if (typeof el.newLine === "function") el.newLine()
            else el.insertText?.("\n")
          })
        }
        const theme = () => context.theme
        const dlg = () => safe(() => theme().surface?.("dialog")) ?? theme()
        const accent = () => theme().hue?.accent?.[200] ?? theme().text.base
        const muted = () => dlg().text?.muted ?? theme().text.muted ?? theme().text.base
        const raised = () => theme().background?.raised?.high
        const termCols = () => safe(() => context.renderer.width) ?? 80
        const cols = () => Math.max(24, Math.min(DIALOG_COLS - 6, termCols() - 8))
        const EditorView = () => {
          // Primary exit: the keymap layer is the proven key channel on this
          // host (element onKeyDown props are unreliable). The textarea's
          // onKeyDown below is the belt for escape only (save is idempotent;
          // a newline is not, so enter flavours are handled here or by the
          // widget keyBindings -- whichever matches handles the key alone).
          context.keymap.layer(() => ({
            mode: "global",
            priority: 20,
            commands: [
              // Escape saves and exits -- the exit contract.
              { id: "mcp.editor.save", title: "Save descriptions", bind: "escape", run: save },
              // Enter flavours -> newline. "enter" is the bind name this host
              // delivers; "return" covers the legacy name (the toggle dialog
              // binds "return").
              { id: "mcp.editor.newline", title: "New line", bind: "enter", run: newline },
              { id: "mcp.editor.newline.return", title: "New line", bind: "return", run: newline },
              { id: "mcp.editor.newline.shift", title: "New line", bind: "shift+enter", run: newline },
            ],
          }))
          return h(
            "box",
            { flexDirection: "column", gap: 1, paddingBottom: 1 },
            // Header row: title | ... | "esc save".
            h(
              "box",
              { flexDirection: "row", gap: 2, paddingLeft: 2, paddingRight: 2, height: 1 },
              h(
                "text",
                { style: () => ({ fg: accent() }), height: 1, flexShrink: 0 },
                h("b", {}, () => clip(title, Math.max(12, cols() - 12))),
              ),
              h("text", { style: () => ({ fg: muted() }), height: 1, flexGrow: 1 }),
              h(
                "text",
                {
                  style: () => ({ fg: muted() }),
                  height: 1,
                  flexShrink: 0,
                  // Completed click on this hint only (shared.js
                  // isPairedRelease): a stray release must not save/close.
                  onMouseDown: (event) => {
                    savePress = event?.button ?? 0
                  },
                  onMouseUp: (event) => {
                    if (!isPairedRelease(savePress, event)) return
                    savePress = null
                    save()
                  },
                },
                "esc save",
              ),
            ),
            // The editor: opens 4 rows tall, grows with the wrapped text to 12.
            h(
              "box",
              { flexDirection: "column", paddingLeft: 2, paddingRight: 2 },
              h("textarea", {
                ref: (el) => {
                  editor = el
                  queueMicrotask(() => {
                    if (!el || el.isDestroyed) return
                    safe(() => {
                      const want = value ?? ""
                      if (typeof el.plainText === "string" && el.plainText !== want) {
                        el.setText?.(want)
                      }
                      el.gotoLineEnd?.()
                      el.focus?.()
                    })
                  })
                },
                width: cols(),
                minHeight: 4,
                maxHeight: 12,
                wrapMode: "word",
                focused: true,
                focusable: true,
                placeholder: placeholder ?? "",
                backgroundColor: () => raised(),
                onMouseDown: () => safe(() => editor?.focus?.()),
                // Widget-level belt for enter flavours: the map's own defaults
                // cover only return/kpenter/linefeed -- not the "enter" name
                // this host actually delivers.
                keyBindings: [
                  { name: "enter", action: "newline" },
                  { name: "return", action: "newline" },
                  { name: "kpenter", action: "newline" },
                  { name: "linefeed", action: "newline" },
                  { name: "enter", shift: true, action: "newline" },
                  { name: "return", shift: true, action: "newline" },
                ],
                onContentChange: () => {
                  const t = safe(() => editor?.plainText)
                  if (typeof t === "string" && t.length) shadow = t
                },
                // Escape belt for the keymap save binding (the settled guard
                // keeps a double fire harmless). Enter flavours are NOT
                // handled here: unlike save(), a newline is not idempotent.
                onKeyDown: (ev) => {
                  if (ev?.name === "escape") {
                    ev.preventDefault?.()
                    save()
                  }
                },
              }),
            ),
          )
        }
        safe(() => context.ui.dialog.show(() => h(EditorView, {})))
        // Size AFTER show (set-before-show renders at medium).
        safe(() => context.ui.dialog.set?.({ size: DIALOG_SIZE, centered: true }))
      })
    }

    // Edit the descriptions map as `name: description` lines (shared.js
    // descriptionsToText/parseDescriptionsText own the format). Returns
    // after the editor closes; an empty edit keeps the previous map.
    async function editDescriptions() {
      const toast = (message, duration = 1600) =>
        context.ui.toast.show({ variant: "info", message, duration })
      const before = readPluginOptions().descriptions ?? {}
      const text = await editorText({
        title: "MCP descriptions - one 'name: purpose' per line",
        value: descriptionsToText(before),
        placeholder: "server-name: One-line purpose -- what it is for, and what it is NOT for.",
      })
      if (text == null) return
      if (!text.trim()) {
        toast("Descriptions unchanged (empty edit)")
        return
      }
      const { descriptions, skipped } = parseDescriptionsText(text)
      writeDescriptions(descriptions)
      toast(
        `Saved ${Object.keys(descriptions).length} descriptions` +
          (skipped.length ? `, ${skipped.length} unparsable line(s) skipped` : ""),
        skipped.length ? 2600 : 1600,
      )
    }

    // One server's own purpose line (the `e` shortcut on a server row): the
    // same editor with just the text (no `name:` prefix -- the name is the
    // row's). Blank text drops the entry (shared.js withDescription).
    async function editServerDescription(name) {
      const toast = (message, duration = 1400) =>
        context.ui.toast.show({ variant: "info", message, duration })
      const before = readPluginOptions().descriptions ?? {}
      const text = await editorText({
        title: `Description - ${name}`,
        value: String(before[name] ?? ""),
        placeholder: "One-line purpose -- what it is for, and what it is NOT for.",
      })
      if (text == null) return
      writeDescriptions(withDescription(before, name, text))
      toast(`Saved ${name}`)
    }

    // Sectioned row list (2026-10-22 restyle, /btw dialog idiom):
    // non-selectable {header} rows separate the bands -- the behaviors, the
    // bulk actions, and the server rows (no Visible/Hidden grouping). Server
    // rows carry their live connection status and visibility state so the
    // view can draw the same on/off switch and Visible/Auto/Hidden chips as
    // the sidebar (user direction 2026-11-05). The descriptions editor is
    // bound to `e`, not to a row (user direction 2026-10-22).
    function buildOptions(mcps, stateOf, statusOf, mode, timeoutMs) {
      const opts = []
      opts.push({ header: "Auto-unhide decision options" })
      opts.push({
        title: `When: ${mode === "request" ? "Each request" : "Task start"}`,
        value: "__mode__",
      })
      opts.push({ title: `Timeout: ${formatTimeoutMs(timeoutMs)}`, value: "__timeout__" })
      // Sidebar view preference (user direction 2026-11-10): the panel can
      // drop off servers to save rows. The dialog itself always lists every
      // server, so the switch can be turned back off from here.
      opts.push({ header: "Sidebar" })
      opts.push({
        title: `Hide off servers: ${hideOff() ? "On" : "Off"}`,
        value: "__hide_off__",
      })
      opts.push({ header: `Servers (${mcps.length})` })
      // All-server actions sit in one row of buttons under the Servers
      // header, aligned with the per-server chips underneath -- there is no
      // separate Bulk section (user direction 2026-11-05). The row is never
      // selected; its chips act directly.
      opts.push({ bulkRow: true })
      for (const mcp of mcps) {
        opts.push({
          title: mcp.name,
          value: mcp.name,
          state: stateOf(mcp.name),
          status: statusOf(mcp.name),
        })
      }
      return opts
    }

    // The options surface is rendered by OptionsOverlay in the app slot, not
    // by context.ui.dialog: the host frame hard-caps its width at 60/88/116
    // columns and lets the content decide the height, so the requested 70x36
    // (0.8x as wide, 1.5x as tall as the large dialog) is unreachable there
    // (user direction 2026-11-05). optionsView holds the render function and
    // the key handler of the open surface; null means closed.
    const [optionsView, setOptionsView] = createSignal(null)
    function closeOptions() {
      setOptionsView(null)
    }

    function OptionsOverlay() {
      const dialogBg = () =>
        safe(() => context.theme.surface?.("dialog")?.background?.base) ??
        context.theme.background?.raised?.low ??
        context.theme.background?.panel ??
        "#000000"
      const termW = () => safe(() => context.renderer.width) ?? 999
      const termH = () => safe(() => context.renderer.height) ?? 999
      return h(
        Show,
        { when: () => optionsView() != null },
        () => {
          const view = optionsView()
          if (!view) return null
          return h(
            "box",
            {
              position: "absolute",
              left: 0,
              top: 0,
              width: "100%",
              height: "100%",
              zIndex: 4000,
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              // No backdrop fill: the surface floats over the live session UI
              // (user direction 2026-11-05 -- nothing behind the dialog should
              // be hidden, and an rgba() fill is not parsed by this renderer).
              // Swallow backdrop clicks: the overlay is modal and must not
              // let a click reach the session UI underneath.
              onMouseDown: () => {},
              onMouseUp: () => {},
            },
            h(
              "box",
              {
                width: OPTIONS_COLS,
                maxWidth: () => Math.max(20, termW() - 2),
                height: OPTIONS_ROWS,
                maxHeight: () => Math.max(12, termH() - 2),
                flexDirection: "column",
                paddingTop: 1,
                backgroundColor: () => dialogBg(),
              },
              view.render(),
            ),
          )
        },
      )
    }

    // A keymap layer only receives keys while a plugin surface has focus, and
    // an app-slot overlay cannot claim focus; renderer.keyInput runs before
    // the renderable handlers (canvas plugin idiom), so it is the reliable
    // modal channel here. Printable keys are swallowed so the composer
    // underneath never sees what is typed into the options surface.
    const modalKeys = safe(() => context.renderer?.keyInput)
    if (modalKeys?.on) {
      modalKeys.on("keypress", (event) => {
        const view = optionsView()
        if (view == null) return
        if (event?.ctrl || event?.meta || event?.alt) return
        event.preventDefault?.()
        event.stopPropagation?.()
        view.onKey?.(event?.name)
      })
    }

    // Left/right arrows cycle the two-valued rows (Auto-unhide ON/OFF, When:).
    // OpenCode 2.0.22's dialog.select() ignores the documented `actions` field
    // (its wrapper forwards only title/placeholder/options/current/onSelect),
    // so this is a custom surface driven by renderer.keyInput for the
    // arrows/enter/escape keys.
    async function openToggleDialog(title, sessionID, perm) {
      const meta = sessionID ? ((await getMcpMeta(sessionID)) ?? {}) : { states: defaultStates() }
      const mcps = serverList(sessionID ? sessionLocation(sessionID) : defaultLocation())
      const state = {
        perm,
        mcps,
        // Tri-state mirror for instant relabeling; the sources of truth are
        // the session permission rules + metadata.mcpToggle.states (or the
        // settings defaultStates map for the defaults dialog).
        states: Object.fromEntries(
          mcps.map((m) => [m.name, mcpState(m.name, sessionID ? perm : null, meta)]),
        ),
        // Live connection status per server, mirrored for the row switch.
        // Seeded from the server list and updated when a connect/disconnect
        // succeeds (refreshMcpStatus then syncs the real store).
        conn: Object.fromEntries(mcps.map((m) => [m.name, m.status ?? "disconnected"])),
        mode: (sessionID ? normalizeUnhideMode(meta.mode) : undefined) ?? getDefaultUnhideMode(),
        timeout:
          normalizeTimeoutMs(sessionID ? meta.timeoutMs : undefined) ?? getDefaultTimeoutMs(),
        sel: 0,
      }
      const [rev, setRev] = createSignal(0)

      function rows() {
        rev()
        return buildOptions(
          state.mcps,
          (name) => state.states[name] ?? "hidden",
          (name) => state.conn[name] ?? "disconnected",
          state.mode,
          state.timeout,
        )
      }

      // Display rows that are selectable (section {header} rows are not); the
      // selection cursor walks these and move() skips the headers entirely.
      function itemsOf() {
        const items = []
        rows().forEach((o, i) => {
          if (!o.header && !o.bulkRow) items.push(i)
        })
        return items
      }

      function currentRow() {
        const opts = rows()
        const items = itemsOf()
        return opts[items[Math.min(state.sel, items.length - 1)]]
      }

      function bump() {
        setRev((n) => n + 1)
      }

      if (sessionID) {
        const meta = (await getMcpMeta(sessionID)) ?? {}
        state.autoOn = meta.autoUnhide === true
        state.mode = normalizeUnhideMode(meta.mode) ?? getDefaultUnhideMode()
        state.timeout = normalizeTimeoutMs(meta.timeoutMs) ?? getDefaultTimeoutMs()
      }

      const toast = (message, duration = 1400) =>
        context.ui.toast.show({ variant: "info", message, duration })

      // Apply one action and relabel in place. announce=false keeps it quiet
      // (arrow cycling); true is the Enter/click path (toasts). step<0 cycles
      // MCP states backwards (left arrow). Returns true when the dialog should
      // close.
      async function activate(value, announce, step = 1) {
        try {
          if (value === "__mode__") {
            state.mode = toggleUnhideMode(state.mode)
            if (sessionID) {
              void patchMcpMeta(sessionID, (m) => {
                m.mode = state.mode
              })
            }
            // A manual choice is the user's STANDING preference and becomes the
            // default for NEW sessions too (user direction 2026-10-08: "if
            // previously I had set it to 'every task' while I was starting a
            // new session, then it should assume that as default for new
            // sessions"). Always, in or out of a session.
            void setDefaultUnhideMode(state.mode)
            if (announce) {
              toast(
                `When: ${state.mode === "request" ? "Each request" : "Task start"} (${sessionID ? defaultTooLabel : "default"})`,
              )
            }
          } else if (value === "__timeout__") {
            // Left/right step through the shared.js TIMEOUT_STEPS_MS presets.
            // Same per-session + learned-default writes as the "When:" row.
            state.timeout = cycleTimeoutMs(state.timeout, step)
            if (sessionID) {
              void patchMcpMeta(sessionID, (m) => {
                m.timeoutMs = state.timeout
              })
            }
            void setDefaultTimeoutMs(state.timeout)
            if (announce) {
              toast(
                `Timeout: ${formatTimeoutMs(state.timeout)} (${sessionID ? defaultTooLabel : "default"})`,
              )
            }
          } else if (value === "__hide_off__") {
            // Sidebar-only view preference: persisted globally, not a session
            // permission (the dialog's own list keeps every server, so the
            // switch can always be turned back off).
            const next = toggleHideOff()
            if (announce) {
              toast(next ? "Off servers hidden in sidebar" : "All servers shown in sidebar")
            }
          } else if (value === "__hide_all__" || value === "__show_all__" || value === "__auto_all__") {
            const next =
              value === "__hide_all__" ? "hidden" : value === "__auto_all__" ? "auto" : "visible"
            for (const name of Object.keys(state.states)) state.states[name] = next
            if (sessionID) {
              state.perm =
                next === "visible"
                  ? await showAll(sessionID, state.perm)
                  : next === "auto"
                    ? await autoAll(sessionID, state.perm)
                    : await hideAll(sessionID, state.perm)
            }
            // Standing preference -> new-session default (same learning as
            // every manual change; auto-unhide decisions never learn).
            await setDefaultStatesAll(next)
            if (announce) {
              const msgs = {
                hidden: ["Hidden all MCPs", "All MCPs hidden by default"],
                auto: ["Auto-unhide all MCPs", "Auto-unhide all MCPs (default)"],
                visible: ["Restored all MCPs", "All MCPs visible by default"],
              }
              toast(`${msgs[next][sessionID ? 0 : 1]}${sessionID ? ` (${defaultTooLabel})` : ""}`)
            }
          } else {
            const next = cycleState(state.states[value], step)
            state.states[value] = next
            if (sessionID) {
              state.perm = await applyMcpState(sessionID, value, next, state.perm)
            }
            // Standing preference -> new-session default (see __mode__ above).
            await setDefaultState(value, next)
            if (announce) {
              toast(`${stateLabel(next)} ${value} (${sessionID ? defaultTooLabel : "default"})`)
            }
          }
          bump()
          return false
        } catch (e) {
          context.ui.toast.show({
            variant: "error",
            message: `MCP toggle failed: ${e?.message ?? e}`,
            duration: 3000,
          })
          return true
        }
      }

      // Direct state buttons (2026-11-05, the sidebar's chips spelled out):
      // set the state instead of cycling. Learns the default and rewrites the
      // session permission like activate's else branch; works whether or not
      // the server is connected (visibility is a routing rule, not a link).
      async function setStateDirect(value, next) {
        if (!value || state.states[value] === next) return
        try {
          state.states[value] = next
          if (sessionID) {
            state.perm = await applyMcpState(sessionID, value, next, state.perm)
          }
          await setDefaultState(value, next)
          toast(`${stateLabel(next)} ${value} (${sessionID ? defaultTooLabel : "default"})`)
          bump()
        } catch (e) {
          context.ui.toast.show({
            variant: "error",
            message: `MCP toggle failed: ${e?.message ?? e}`,
            duration: 3000,
          })
        }
      }

      // Row switch (2026-11-05): the dialog mirrors the sidebar's on/off
      // and connects/disconnects for real. state.conn is optimistic on
      // success; refreshMcpStatus then pulls the authoritative list.
      async function toggleConnection(name) {
        if (!name) return
        const isConnected = state.conn[name] === "connected"
        const verb = isConnected ? "disconnect" : "connect"
        const loc = sessionLocation(sessionID)
        try {
          await connectionTracker.run(loc, name, async () => {
            toast(`${isConnected ? "Disconnecting" : "Connecting"} ${name}`, 2000)
            await context.client.mcp[verb]({ server: name, location: locParam(loc) })
            state.conn[name] = isConnected ? "disconnected" : "connected"
            bump()
            await refreshMcpStatus(loc)
          })
        } catch (e) {
          context.ui.toast.show({
            variant: "error",
            message: `MCP ${verb} failed: ${e?.message ?? e}`,
            duration: 3000,
          })
        }
      }

      // Header-row switch (2026-11-05): one on/off for every server --
      // disconnect all when they are all connected, otherwise connect the
      // ones that are off. Statuses are optimistic on success, like the
      // per-server switch.
      async function toggleAllConnections() {
        const names = state.mcps.map((m) => m.name)
        if (names.length === 0) return
        const allOn = names.every((name) => state.conn[name] === "connected")
        const verb = allOn ? "disconnect" : "connect"
        const loc = sessionLocation(sessionID)
        const targets = names.filter((name) =>
          !connectionPending(loc, name) && (allOn ? state.conn[name] === "connected" : state.conn[name] !== "connected"),
        )
        if (targets.length === 0) return
        toast(
          `${verb === "connect" ? "Connecting" : "Disconnecting"} ${targets.length} MCP${targets.length === 1 ? "" : "s"}`,
          2000,
        )
        try {
          const results = await Promise.allSettled(
            targets.map((server) => connectionTracker.run(loc, server, async () => {
              await context.client.mcp[verb]({ server, location: locParam(loc) })
              state.conn[server] = verb === "connect" ? "connected" : "disconnected"
              bump()
              await refreshMcpStatus(loc)
            })),
          )
          const failed = results.find((result) => result.status === "rejected")
          if (failed) throw failed.reason
        } catch (e) {
          context.ui.toast.show({
            variant: "error",
            message: `MCP ${verb} failed: ${e?.message ?? e}`,
            duration: 3000,
          })
        }
      }

      // Paired press/release per chip (as in the sidebar): a click must start
      // and finish on the same chip, so a drag or a second chip cannot fire it.
      let chipPress = null
      function chipHandlers(id, run) {
        return {
          onMouseDown: (e) => {
            chipPress = { id, button: e?.button ?? 0 }
          },
          onMouseUp: (e) => {
            if (chipPress?.id !== id || !isPairedRelease(chipPress.button, e)) return
            chipPress = null
            run()
          },
        }
      }

      // `m` opens the two-step decision model/effort picker (model, then
      // effort) and persists the choice to the user options file.  The
      // options surface is single, so it is CLOSED first, the selects run,
      // and the same surface reopens in `finally` -- cancel and errors
      // included, so the user is never left with no dialog.  The guard blocks
      // a second invocation while the async flow is in flight.
      let choosingModel = false
      function chooseModelAndReopen() {
        if (choosingModel) return
        choosingModel = true
        closeOptions()
        void (async () => {
          try {
            await chooseDecisionModel()
          } finally {
            try {
              if (sessionID) await openDialog(sessionID, await getPermission(sessionID))
              else await openDefaultDialog()
            } finally {
              choosingModel = false
            }
          }
        })().catch((e) => dbg("chooseModel.reopen.error", { error: String(e) }))
      }

      // "Edit descriptions..." row or `e`: close this surface first (the
      // host dialog surface is single), run the descriptions editor -- the
      // selected server's own description on a server row, the whole
      // `name: purpose` map elsewhere -- then reopen the same surface.
      function editAndReopen() {
        const row = currentRow()
        const name =
          row && !row.header && row.value && !String(row.value).startsWith("__")
            ? String(row.value)
            : ""
        closeOptions()
        void (async () => {
          if (name) await editServerDescription(name)
          else await editDescriptions()
          if (sessionID) openDialog(sessionID, await getPermission(sessionID))
          else void openDefaultDialog()
        })()
      }

      async function pick() {
        const row = currentRow()
        if (!row) return
        if (await activate(row.value, true)) closeOptions()
      }

      // Quiet in-place flip via left/right: the "When:" / "Timeout:" rows,
      // the sidebar "Hide off servers" switch and every MCP row cycle their
      // value (left = backwards); Enter on the same row confirms with a toast.
      function cycle(step) {
        const row = currentRow()
        if (!row) return
        if (
          row.value === "__mode__" ||
          row.value === "__timeout__" ||
          row.value === "__hide_off__" ||
          state.states[row.value] !== undefined
        ) {
          void activate(row.value, false, step)
        }
      }

      // Scroll geometry for the /btw row band inside the fixed 36-row
      // surface: scrolling under the fixed section chrome.
      let scroller
      // Paired-click state for the "esc close" hint (shared.js isPairedRelease).
      let escClosePress = null
      const termCols = () => safe(() => context.renderer.width) ?? 80
      const termRows = () => safe(() => context.renderer.height) ?? 40
      const cols = () => Math.max(24, Math.min(DIALOG_COLS - 6, termCols() - 8))
      // Visible row count inside the fixed 36-row surface: subtract the six
      // chrome rows (paddingTop, header, two gaps, footer, paddingBottom) and
      // the band's own one-row padding top/bottom.
      const listRows = () =>
        Math.max(5, Math.min(rows().length, Math.min(OPTIONS_ROWS, termRows() - 2) - 8))

      // Keep the selected row inside the visible band after moves.
      function keepVisible() {
        const items = itemsOf()
        const pos = items[Math.min(state.sel, items.length - 1)]
        if (pos == null || !scroller) return
        const top = Number(safe(() => scroller.scrollTop)) || 0
        if (pos < top) safe(() => (scroller.scrollTop = pos))
        else if (pos >= top + listRows()) safe(() => (scroller.scrollTop = pos - listRows() + 1))
      }

      function move(delta) {
        const items = itemsOf()
        if (!items.length) return
        state.sel = (state.sel + delta + items.length) % items.length
        bump()
        keepVisible()
      }

      function DialogView() {
        const theme = () => context.theme
        // /btw dialog chrome: the dialog surface palette, a constant accent
        // for the title and the selection, muted for hints, and the raised
        // background behind the row band.
        const dlg = () => safe(() => theme().surface?.("dialog")) ?? theme()
        const accent = () => theme().hue?.accent?.[200] ?? theme().text.base
        const muted = () => dlg().text?.muted ?? theme().text.muted ?? theme().text.base
        const base = () => dlg().text?.base ?? theme().text.base
        const raised = () => theme().background?.raised?.high
        // Keys are dispatched by optionsView.onKey via renderer.keyInput (see
        // the modalKeys listener): an app-slot overlay has no focus of its own,
        // so a keymap layer here would never run.

        return h(
          "box",
          { flexDirection: "column", gap: 1, paddingBottom: 1, height: "100%" },
          // Header row: title | ... | "esc close".
          h(
            "box",
            { flexDirection: "row", gap: 2, paddingLeft: 2, paddingRight: 2, height: 1 },
            h(
              "text",
              { style: () => ({ fg: accent() }), height: 1, flexShrink: 0 },
              h("b", {}, () => clip(title, Math.max(12, cols() - 12))),
            ),
            h("text", { style: () => ({ fg: muted() }), height: 1, flexGrow: 1 }),
            h(
              "text",
              {
                style: () => ({ fg: muted() }),
                height: 1,
                flexShrink: 0,
                // Close on a COMPLETED click on this hint only (shared.js
                // isPairedRelease): a stray release -- the leftover of the
                // click that opened the dialog, or a captured drag ending
                // here -- must not close.
                onMouseDown: (event) => {
                  escClosePress = event?.button ?? 0
                },
                onMouseUp: (event) => {
                  if (!isPairedRelease(escClosePress, event)) return
                  escClosePress = null
                  closeOptions()
                },
              },
              "esc close",
            ),
          ),
          // Row band over the raised background, filling the fixed 36-row
          // surface and scrolling. Section {header} rows are non-selectable
          // labels; every other row carries the selection. Server rows end in
          // clickable chips: the on/off connection switch and the
          // Visible/Auto/Hidden state buttons (the active one
          // accent-colored), bracket-free to reduce clutter (user direction
          // 2026-11-05).
          h(
            "scrollbox",
            {
              ref: (r) => {
                scroller = r
              },
              contentOptions: { minHeight: 0 },
              scrollbarOptions: { visible: false },
              // Fill the fixed-height overlay surface; listRows() still
              // drives keepVisible's scroll arithmetic.
              flexGrow: 1,
              flexShrink: 1,
              minHeight: 0,
              backgroundColor: () => raised(),
            },
            h(
              "box",
              {
                flexDirection: "column",
                paddingLeft: 2,
                paddingRight: 2,
                paddingTop: 1,
                paddingBottom: 1,
              },
              h(
                For,
                { each: () => rows() },
                (row, i) => {
                  if (row.header) {
                    // Plain accent label with a blank line above -- sections
                    // separate without rule fills (user direction 2026-10-22).
                    return h(
                      "box",
                      { flexDirection: "column", height: 2 },
                      h("text", { height: 1 }),
                      h(
                        "text",
                        { style: () => ({ fg: accent() }), height: 1, wrapMode: "none", truncate: true },
                        h("b", {}, () => sectionLine(row.header, cols())),
                      ),
                    )
                  }
                  // All-server row under the Servers header: the same chips
                  // as a server row, applied to every server (user direction
                  // 2026-11-05, replacing the old Bulk section). It is never
                  // selected, but its chips act directly.
                  if (row.bulkRow) {
                    const allOn = () =>
                      state.mcps.length > 0 &&
                      state.mcps.every((m) => state.conn[m.name] === "connected")
                    const sharedState = () => {
                      const names = state.mcps.map((m) => m.name)
                      if (names.length === 0) return null
                      const first = state.states[names[0]] ?? "hidden"
                      return names.every((n) => (state.states[n] ?? "hidden") === first) ? first : null
                    }
                    const labels = { visible: "Visible", auto: "Auto", hidden: "Hidden" }
                    const bulkValues = {
                      visible: "__show_all__",
                      auto: "__auto_all__",
                      hidden: "__hide_all__",
                    }
                    return h(
                      "box",
                      { flexDirection: "row", gap: 1, height: 1 },
                      h(
                        "box",
                        { width: 16, flexShrink: 0, height: 1 },
                        h(
                          "text",
                          { style: () => ({ fg: muted() }), height: 1, wrapMode: "none", truncate: true },
                          "All servers",
                        ),
                      ),
                      h(
                        "text",
                        {
                          style: () => ({
                            fg: state.mcps.some((m) => connectionPending(sessionLocation(sessionID), m.name))
                              ? pendingColor()
                              : allOn() ? theme().text.feedback.success.base : muted(),
                          }),
                          height: 1,
                          flexShrink: 0,
                          wrapMode: "none",
                          ...chipHandlers("__all__:conn", () => void toggleAllConnections()),
                        },
                        () => (allOn() ? " on" : "off"),
                      ),
                      ...["visible", "auto", "hidden"].map((s) =>
                        h(
                          "text",
                          {
                            style: () => (sharedState() === s ? { fg: accent() } : { fg: muted() }),
                            height: 1,
                            flexShrink: 0,
                            wrapMode: "none",
                            ...chipHandlers(`__all__:${s}`, () =>
                              void activate(bulkValues[s], true),
                            ),
                          },
                          labels[s],
                        ),
                      ),
                    )
                  }
                  const pos = () => itemsOf().indexOf(i())
                  const active = () => pos() >= 0 && state.sel === pos()
                  // Server rows carry their current state and connection status
                  // as chips right next to the name, matching the sidebar (user
                  // direction 2026-11-05), but spelled out because the dialog
                  // has room: on/off then Visible Auto Hidden. Bulk
                  // and behavior rows have no state and get no chips.
                  const chips = () => {
                    if (row.state == null) return []
                    const connected = row.status === "connected"
                    const labels = { visible: "Visible", auto: "Auto", hidden: "Hidden" }
                    return [
                      h(
                        "text",
                        {
                          style: () => ({
                            fg: connectionPending(sessionLocation(sessionID), row.value)
                              ? pendingColor()
                              : connected ? theme().text.feedback.success.base : muted(),
                          }),
                          height: 1,
                          flexShrink: 0,
                          wrapMode: "none",
                          ...chipHandlers(`${row.value}:conn`, () => toggleConnection(row.value)),
                        },
                        connected ? " on" : "off",
                      ),
                      ...["visible", "auto", "hidden"].map((s) =>
                        h(
                          "text",
                          {
                            // The active chip is accent-colored text. A filled
                            // background proved unreliable in this renderer: it
                            // bled onto the following chip (user direction
                            // 2026-11-05), so the highlight is foreground-only
                            // in both the dialog and the sidebar.
                            style: () => (row.state === s ? { fg: accent() } : { fg: muted() }),
                            height: 1,
                            flexShrink: 0,
                            wrapMode: "none",
                            ...chipHandlers(`${row.value}:${s}`, () => void setStateDirect(row.value, s)),
                          },
                          labels[s],
                        ),
                      ),
                    ]
                  }
                  return h(
                    "box",
                    {
                      flexDirection: "row",
                      gap: 1,
                      height: 1,
                      onMouseOver: () => {
                        const p = pos()
                        if (p >= 0 && state.sel !== p) {
                          state.sel = p
                          bump()
                        }
                      },
                    },
                    // The name area owns the select-or-cycle click, so the
                    // sibling chips can act on their own without the row also
                    // toggling. It is a fixed 16 columns (cursor included) so
                    // the chips sit right next to the names instead of at the
                    // far edge (user direction 2026-11-05); longer names clip.
                    h(
                      "box",
                      {
                        // Behavior rows (When:/Timeout:) have no chips, so
                        // they take the full row: the old fixed 16-column name
                        // slot clipped them to "Each ..." / "Task ..." (user
                        // direction 2026-11-05). Server rows keep the fixed
                        // column so their chips stay aligned.
                        width: () => (row.state == null ? cols() : 16),
                        flexShrink: 0,
                        height: 1,
                        onMouseDown: () => {
                          const p = pos()
                          if (p < 0) return
                          if (state.sel === p) void pick()
                          else {
                            state.sel = p
                            bump()
                          }
                        },
                      },
                      h(
                        "text",
                        {
                          style: () => ({ fg: active() ? accent() : base() }),
                          height: 1,
                          wrapMode: "none",
                          truncate: true,
                        },
                        () =>
                          `${active() ? GLYPHS.cursor + " " : "  "}${clip(
                            row.title,
                            row.state == null ? cols() : 14,
                          )}`,
                      ),
                    ),
                    ...chips(),
                  )
                },
              ),
            ),
          ),
          // Footer row: key hints.
          h(
            "box",
            { flexDirection: "row", gap: 3, paddingLeft: 2, paddingRight: 2, height: 1 },
            ...["up/down move", "left/right cycle", "enter toggle", "e edit", "m model", "esc close"].map(
              (t) => h("text", { style: () => ({ fg: muted() }), height: 1, wrapMode: "none", truncate: true }, t),
            ),
          ),
        )
      }

      setOptionsView({
        render: () => h(DialogView, {}),
        onKey: (name) => {
          if (name === "escape") closeOptions()
          else if (name === "up") move(-1)
          else if (name === "down") move(1)
          else if (name === "left") cycle(-1)
          else if (name === "right") cycle(1)
          else if (name === "enter" || name === "return") void pick()
          else if (name === "e") editAndReopen()
          else if (name === "m") chooseModelAndReopen()
        },
      })
    }

    function openDialog(sessionID, perm) {
      return openToggleDialog("Toggle MCP Visibility", sessionID, perm)
    }

    function openDefaultDialog() {
      return openToggleDialog("MCP Defaults (applies to new sessions)", null, null)
    }

    function cmdToggle() {
      const sid = getSessionID()
      if (!sid) {
        void openDefaultDialog()
        return
      }
      getPermission(sid)
        .then((perm) => openDialog(sid, perm))
        .catch((e) => {
          context.ui.toast.show({
            variant: "error",
            message: `MCP toggle failed: ${e?.message ?? e}`,
            duration: 3000,
          })
        })
    }

    // -------------------------------------------------------------- sidebar
    function McpSidebarView(props) {
      const theme = () => context.theme

      const perm = createMemo(() => {
        const cached = permCache()[props.session_id]
        if (cached) return cached
        if (!props.session_id) {
          return Object.entries(defaultStates())
            .filter(([, st]) => st !== "visible")
            .map(([name]) => name)
            .flatMap((name) => mcpActionPatterns(name).map(denyRule))
        }
        return sessionPermissions(context.data.session.get(props.session_id))
      })

      // Tri-state source (user direction 2026-10-08): explicit
      // metadata.mcpToggle.states, or the defaults map on the home overlay;
      // legacy sessions derive from the deny rules (shared.js mcpState).
      const metaOf = () => {
        if (!props.session_id) return { states: defaultStates() }
        const mirrored = metaCache()[props.session_id]
        if (mirrored) return mirrored
        return context.data.session.get(props.session_id)?.metadata?.mcpToggle ?? {}
      }
      const stateOf = (item) => mcpState(item.name, perm(), metaOf())

      const list = createMemo(() => {
        perm() // re-evaluate when visibility changes
        return serverList(sessionLocation(props.session_id))
      })
      // Rows the panel actually draws: with "hide off servers" enabled, drop
      // every server whose connection switch would read off (anything but
      // connected), saving a row each (user direction 2026-11-10). The
      // dialog's own list stays complete, so the filter can be turned off
      // again from there even when the panel shows no rows.
      const sidebarList = createMemo(() =>
        hideOff() ? list().filter((item) => item.status === "connected") : list(),
      )
      const visible = createMemo(
        () => list().filter((item) => item.status === "connected" && !isHidden(perm(), item.name)).length,
      )
      // Only rows that are on screen count in the collapsed summary: a failed
      // server the filter hides should not advertise an error above an empty
      // panel (the dialog still lists it).
      const bad = createMemo(
        () =>
          sidebarList().filter((item) => item.status === "failed" || item.status === "needs_auth").length,
      )
      const isDeciding = createMemo(() => {
        spinFrame() // re-evaluate every animated frame
        spinEpoch() // deciding start/end, and dwell expiry at frame 0
        return decisionClock.isDeciding(props.session_id)
      })
      const decideError = createMemo(() => errorSessions()[props.session_id] ?? null)
      // A failed-decision mark only means something while a decision is still
      // possible: at least one CONNECTED server in the "Auto" state is exactly
      // the candidate pool index.js decides on. With none (everything Hidden,
      // Visible or Disabled), no retry will ever clear the recorded failure, so
      // the title would pin " X" forever though nothing is auto-managed
      // (user direction 2026-11-04).
      const hasCandidates = createMemo(() =>
        list().some((item) => item.status === "connected" && stateOf(item) === "auto"),
      )
      const chosenFlash = createMemo(() => choiceFlash()[props.session_id] ?? null)
      const isChosen = (item) => chosenFlash()?.names?.includes(item.name) === true
      // An Auto server included in the latest decision stays green after the
      // short flash, so the panel still says which Auto MCPs the current
      // request actually unhid (user direction 2026-11-05). Cleared when the
      // next decision starts; the title's " +N" count remains transient.
      const lastChosen = createMemo(() => lastChoice()[props.session_id] ?? null)
      const isCurrent = (item) =>
        stateOf(item) === "auto" && lastChosen()?.names?.includes(item.name) === true

      function dotColor(status) {
        if (status === "connected") return theme().text.feedback.success.base
        if (status === "failed") return theme().text.feedback.error.base
        if (status === "disabled") return theme().text.muted
        if (status === "needs_auth") return theme().text.feedback.warning.base
        return theme().text.muted
      }

      // A failed or half-authenticated server gets a muted detail line under
      // it instead of stealing room from the controls (user direction
      // 2026-11-05). Disabled servers stay on one line: their inert off
      // chip already says it, so another row would be wasted (user direction
      // 2026-11-05).
      function rowDetail(item) {
        if (item.status === "failed") return `failed: ${String(item.error ?? "").trim() || "unknown error"}`
        if (item.status === "needs_auth") return "Needs auth"
        return null
      }

      async function toggleConnection(item) {
        const isConnected = item.status === "connected"
        const verb = isConnected ? "disconnect" : "connect"
        const loc = sessionLocation(props.session_id)
        try {
          await connectionTracker.run(loc, item.name, async () => {
            context.ui.toast.show({
              variant: "info",
              message: `${isConnected ? "Disconnecting" : "Connecting"} ${item.name}`,
              duration: 2000,
            })
            await context.client.mcp[verb]({ server: item.name, location: locParam(loc) })
            await refreshMcpStatus(loc)
          })
        } catch (e) {
          context.ui.toast.show({
            variant: "error",
            message: `MCP ${verb} failed: ${e?.message ?? e}`,
            duration: 3000,
          })
        }
      }

      // The options UI for this panel: the session's toggle dialog, or the
      // defaults dialog on the home overlay (no session). Launched by the
      // config chip on the "MCP" title row.
      function openOptions() {
        const sid = props.session_id
        if (!sid) {
          void openDefaultDialog()
          return
        }
        getPermission(sid)
          .then((perm) => openDialog(sid, perm))
          .catch((e) => {
            context.ui.toast.show({
              variant: "error",
              message: `MCP toggle failed: ${e?.message ?? e}`,
              duration: 3000,
            })
          })
      }

      // State buttons set a state directly (user direction 2026-11-05):
      // Visible / Auto / Hidden are three explicit choices instead of a
      // guessy left-click cycle. This also works while the server is
      // disconnected: what is stored is the permission rule (and the learned
      // default) that the next connection will use.
      function setItemState(item, next) {
        const announce = () =>
          context.ui.toast.show({
            variant: "info",
            message: `${stateLabel(next)} ${item.name} (${props.session_id ? defaultTooLabel : "default"})`,
            duration: 1200,
          })
        const failed = (e) =>
          context.ui.toast.show({
            variant: "error",
            message: `MCP toggle failed: ${e?.message ?? e}`,
            duration: 3000,
          })
        if (!props.session_id) {
          setDefaultState(item.name, next).then(announce).catch(failed)
          return
        }
        getPermission(props.session_id)
          .then((p) => applyMcpState(props.session_id, item.name, next, p))
          // Standing preference -> new-session default (same learning as the
          // dialog; auto-unhide decision picks never learn).
          .then(() => setDefaultState(item.name, next))
          .then(announce)
          .catch(failed)
      }

      // Every sidebar control is its own click target (user direction
      // 2026-11-05): the press and the release must land on the same chip, so
      // a stray release -- e.g. the leftover of the click that opened the
      // options dialog -- cannot flip a server's state.
      let chipPress = null
      function chipHandlers(id, run) {
        return {
          onMouseDown: (event) => {
            chipPress = { id, button: event?.button ?? 0 }
          },
          onMouseUp: (event) => {
            if (chipPress?.id !== id || !isPairedRelease(chipPress.button, event)) return
            chipPress = null
            run()
          },
        }
      }

      function actionChip(id, label, style, run) {
        return h(
          "text",
          {
            height: 1,
            flexShrink: 0,
            wrapMode: "none",
            style,
            ...chipHandlers(id, run),
          },
          label,
        )
      }

      function connectionChip(item) {
        // Clickable in every state, including config-disabled servers: if the
        // connection is refused, toggleConnection's error toast explains why.
        const isOn = () => item.status === "connected"
        return actionChip(
          `${item.name}:conn`,
          () => (isOn() ? " on" : "off"),
          () => ({ fg: connectionPending(sessionLocation(props.session_id), item.name)
            ? pendingColor()
            : isOn() ? dotColor("connected") : theme().text.muted }),
          () => toggleConnection(item),
        )
      }

      // Short sidebar labels keep every row the same width and the control
      // columns aligned (user direction 2026-11-05); the dialog keeps the
      // full Visible/Auto/Hidden labels. Neither surface uses brackets any
      // more (user direction 2026-11-05).
      const SHORT_STATE = { visible: "Vis", auto: "Auto", hidden: "Hide" }

      function stateChip(item, state) {
        return actionChip(
          `${item.name}:${state}`,
          SHORT_STATE[state] ?? state,
          () =>
            // Foreground-only highlight: a filled background bled onto the
            // following chip in this renderer (user direction 2026-11-05).
            stateOf(item) === state
              ? { fg: theme().hue?.accent?.[200] ?? theme().text.base }
              : { fg: theme().text.muted },
          () => setItemState(item, state),
        )
      }

      // Paired-click state for the title row (shared.js isPairedRelease).
      let headerPress = null
      return h(
        Show,
        { when: () => list().length > 0 },
        () =>
          h(
            "box",
            {},
            h(
              "box",
              { flexDirection: "row", gap: 1, width: "100%" },
              h(
                "box",
                {
                  flexDirection: "row",
                  gap: 1,
                  flexShrink: 0,
                  // A completed click on the disclosure/title toggles the
                  // panel (shared.js isPairedRelease: press and release of one
                  // button on this row). Options are NOT hidden behind a
                  // right-click any more (user direction 2026-11-05): the
                  // config chip at the right is the visible control.
                  onMouseDown: (event) => {
                    headerPress = event?.button ?? 0
                  },
                  onMouseUp: (event) => {
                    if (!isPairedRelease(headerPress, event)) return
                    headerPress = null
                    if (sidebarList().length > 2) toggleOpen()
                  },
                },
                h(Show, { when: () => sidebarList().length > 2 }, () =>
                  h("text", { fg: () => theme().text.base }, () => (open() ? GLYPHS.open : GLYPHS.closed)),
                ),
                h(
                  "text",
                  // The title uses the theme's default foreground; status
                  // marks are separate from the right-aligned config chip.
                  { fg: () => theme().text.base },
                  h("b", {}, "MCP"),
                ),
              ),
              // Status marks stay to the left of the right-aligned chip.
              h(Show, { when: () => isDeciding() }, () =>
                h(
                  "text",
                  {
                    height: 1,
                    flexShrink: 0,
                    wrapMode: "none",
                    style: () => ({ fg: theme().text.feedback?.info?.base ?? theme().text.base }),
                  },
                  () => SPIN[spinFrame()],
                ),
              ),
              h(Show, { when: () => !isDeciding() && decideError() != null && hasCandidates() }, () =>
                h(
                  "text",
                  {
                    height: 1,
                    flexShrink: 0,
                    wrapMode: "none",
                    style: () => ({ fg: theme().text.feedback?.error?.base ?? theme().text.base }),
                  },
                  "X",
                ),
              ),
              // "Just chosen" count (fix 5): "+N" while the flash runs —
              // green when the decision picked N servers, muted "+0" for
              // "chose nothing".
              h(Show, { when: () => chosenFlash() != null }, () =>
                h(
                  "text",
                  {
                    height: 1,
                    flexShrink: 0,
                    wrapMode: "none",
                    style: () => ({
                      fg:
                        (chosenFlash()?.names?.length ?? 0) > 0
                          ? theme().text.feedback?.success?.base ?? theme().text.base
                          : theme().text.muted,
                    }),
                  },
                  () => `+${chosenFlash()?.names?.length ?? 0}`,
                ),
              ),
              // The collapsed summary can shrink without displacing config.
              h(Show, { when: () => !open() }, () =>
                h(
                  "text",
                  { height: 1, flexShrink: 1, minWidth: 0, wrapMode: "none", truncate: true, style: () => ({ fg: theme().text.muted }) },
                  () => `(${visible()} active${bad() > 0 ? `, ${bad()} error${bad() > 1 ? "s" : ""}` : ""})`,
                ),
              ),
              h("box", { flexGrow: 1, minWidth: 0 }),
              h(
                "text",
                {
                  height: 1,
                  flexShrink: 0,
                  wrapMode: "none",
                  style: () => ({ fg: theme().text.base, underline: true }),
                  ...chipHandlers("config", openOptions),
                },
                "config",
              ),
            ),
            h(Show, { when: () => sidebarList().length <= 2 || open() }, () =>
              h(
                For,
                { each: () => sidebarList() },
                // One row per server (user direction 2026-11-05): the name
                // takes the left, the explicit controls are right-aligned in
                // a fixed-width box so their columns line up down the panel.
                // Disabled servers have no visibility state to manage, so they
                // show only their clickable off switch (no state buttons).
                (item) =>
                  h(
                    "box",
                    { flexDirection: "column" },
                    h(
                      "box",
                      { flexDirection: "row", gap: 1 },
                      h(
                        "text",
                        {
                          height: 1,
                          flexGrow: 1,
                          flexShrink: 1,
                          minWidth: 0,
                          wrapMode: "none",
                          truncate: true,
                          style: () => ({
                            fg:
                              isChosen(item) || isCurrent(item)
                                ? theme().text.feedback.success.base
                                : theme().text.base,
                          }),
                        },
                        () => item.name,
                      ),
                      h(
                        "box",
                        { flexDirection: "row", gap: 1, width: 17, flexShrink: 0 },
                        h("box", { width: 3, flexShrink: 0 }, connectionChip(item)),
                        h(Show, { when: () => item.status !== "disabled" }, () =>
                          h(
                            "box",
                            { flexDirection: "row", gap: 1 },
                            stateChip(item, "visible"),
                            stateChip(item, "auto"),
                            stateChip(item, "hidden"),
                          ),
                        ),
                      ),
                    ),
                    h(Show, { when: () => rowDetail(item) != null }, () =>
                      h(
                        "box",
                        { paddingLeft: 2 },
                        h(
                          "text",
                          {
                            height: 1,
                            wrapMode: "none",
                            truncate: true,
                            style: () => ({
                              fg: dotColor(item.status),
                              italic: item.status === "failed",
                            }),
                          },
                          () => clip(String(rowDetail(item) ?? ""), 38),
                        ),
                      ),
                    ),
                  ),
              ),
            ),
            // With the filter on and nothing connected, the panel would be a
            // lone title row. Say why (and how many rows are hidden) instead
            // of looking broken; the config chip above still opens the dialog.
            h(Show, { when: () => sidebarList().length === 0 && list().length > 0 }, () =>
              h(
                "text",
                { height: 1, wrapMode: "none", truncate: true, style: () => ({ fg: theme().text.muted }) },
                () =>
                  list().length === 1 ? "1 off server hidden" : `${list().length} off servers hidden`,
              ),
            ),
          )
        )
    }

    function HomeOverlay() {
      // Keymap layers resolve the Keymap through Solid context (Keymap.Provider),
      // so registration must happen from a mounted component, not from setup().
      context.keymap.layer(() => ({
        mode: "global",
        commands: [
          {
            id: "mcp.toggle",
            title: "Toggle MCP visibility",
            group: "Plugin",
            // No default chord (bind: false disables automatic binding): the
            // command is reachable via /mcp and the command palette.
            bind: false,
            palette: true,
            slash: { name: "mcp-toggle", aliases: ["mcp"] },
            run: cmdToggle,
          },
        ],
      }))

      const dims = useTerminalDimensions ? useTerminalDimensions() : () => ({ width: Infinity })
      return h(
        Show,
        {
          when: () => dims().width > 120 && context.ui.router.current()?.type === "home",
        },
        () =>
          h(
            "box",
            {
              position: "absolute",
              right: 0,
              top: 0,
              width: 42,
              flexDirection: "column",
              alignItems: "flex-end",
              paddingTop: 1,
              paddingRight: 1,
            },
            h(McpSidebarView, { session_id: () => null }),
          ),
      )
    }

    // Mount under the dotted slot spelling only: the 2.0.24 runtime binary
    // registers dotted slot names exclusively ('sidebar_content' has zero
    // hits there, and an unknown slot name throws — it used to abort setup
    // before the real registration ever ran).
    // The render prop is likewise spelled session_id or sessionID — read
    // every spelling, falling back to the active session, so the panel's
    // state lookups (spinner, X, " +N", active state) can never miss again.
    const sidebarRender = (props) =>
      h(McpSidebarView, { session_id: () => slotSessionID(props) ?? getSessionID() })
    context.ui.slot({ append: "sidebar.content", render: sidebarRender })

    context.ui.slot({
      append: "app",
      render: () => h(HomeOverlay, {}),
    })

    // The options surface rides the app slot as a full-screen modal overlay:
    // 70x36 is not one of the host dialog presets (user direction 2026-11-05).
    context.ui.slot({
      append: "app",
      render: () => h(OptionsOverlay, {}),
    })

    // ------------------------------------------------- defaults for new sessions
    const defaultsApplied = new Set()
    function onSessionCreated(event) {
      // Shape-robust extraction (fix 1): the payload may ride in `data` as
      // {sessionID, info}, in `properties`, or flattened — shared.js unwraps
      // them all. Never fall back to event.id: that is the event's own id.
      const info = sessionInfoFromEvent(event)
      const sessionID = sessionIDFromEvent(event, info)
      trace("evt.created", sessionID ?? "-", { type: eventNameFromEvent(event) }, true)
      if (!sessionID) return
      if (info?.parentID) return
      if (defaultsApplied.has(sessionID)) return
      defaultsApplied.add(sessionID)

      const states = defaultStates()
      const defaults = Object.entries(states)
        .filter(([, st]) => st !== "visible")
        .map(([name]) => name)
      const perm = defaults.flatMap((name) => mcpActionPatterns(name).map(denyRule))
      const update = {
        sessionID,
        // Tag the session for the server entry (index.js). Only root sessions
        // get mcpToggle metadata, so subagent sessions keep the rules they
        // inherited and are never auto-managed.
        metadata: {
          ...(info?.metadata ?? {}),
          mcpToggle: {
            mode: getDefaultUnhideMode(),
            timeoutMs: getDefaultTimeoutMs(),
            states,
            auto: [],
          },
        },
      }
      // Seed the metadata mirror so the sidebar's first paint already shows
      // the right Visible/Auto/Hidden state instead of the reactive-cache fallbacks.
      setMetaCache((prev) => ({
        ...prev,
        [sessionID]: { mode: getDefaultUnhideMode(), timeoutMs: getDefaultTimeoutMs(), states, auto: [] },
      }))
      if (defaults.length) update.permissions = perm

      context.client.session
        .update(update)
        .then(() => {
          if (defaults.length) setPermCache((prev) => ({ ...prev, [sessionID]: perm }))
          dbg("session.created.applyDefaults", {
            sessionID,
            sentCount: perm.length,
            states,
          })
        })
        .catch((e) => {
          dbg("session.created.applyDefaults.error", { sessionID, error: String(e) })
        })
    }
    const offSessionCreated = context.data.on("session.created", onSessionCreated)

    // Auto-unhide (index.js) rewrites permission rules server-side and never
    // touches permCache; session.updated is the signal to refetch, so the
    // sidebar's state buttons track every state change live.
    function onSessionChanged(event) {
      // Shape-robust extraction (fix 1): event.data is the {sessionID, info}
      // WRAPPER (the old `event?.properties?.info ?? event?.data ?? event` bound
      // `info` to that wrapper, so metadata.mcpToggle.deciding/error were never
      // seen and the spinner and X could not render). shared.js unwraps every
      // payload shape and keeps event.id (the EVENT id) out of sessionID.
      const info = sessionInfoFromEvent(event)
      const sessionID = sessionIDFromEvent(event, info)
      const toggle = info?.metadata?.mcpToggle
      trace("evt.updated", sessionID ?? "-", {
        type: eventNameFromEvent(event),
        deciding: toggle?.deciding === true,
        err: toggle?.error?.kind ?? null,
        chosenAt: toggle?.chosen?.at ?? null,
      }, true)
      if (!sessionID || info?.parentID) return
      // Mirror the "decision in flight" flag (metadata.mcpToggle.deciding) into
      // the decision clock so the sidebar spins next to the MCP title while a
      // decision runs.
      const deciding = info?.metadata?.mcpToggle?.deciding === true
      markDeciding(sessionID, deciding)
      noteDecisionError(sessionID, info?.metadata?.mcpToggle?.error ?? null)
      noteChoice(sessionID, normalizeChoice(info?.metadata?.mcpToggle?.chosen))
      getPermission(sessionID)
        .then((fresh) => setPermCache((prev) => ({ ...prev, [sessionID]: fresh })))
        .catch((e) => {
          dbg("session.updated.refreshPermissions.error", { sessionID, error: String(e) })
        })
    }
    const offSessionUpdated = context.data.on("session.updated", onSessionChanged)

    // Catch-all subscription (2026-10-08): builds disagree on event names —
    // the sync layer emits "session.updated.1" — and on envelope shape.
    // data.listen sees every event; route the session.* ones through the same
    // idempotent handlers (their guards make double delivery harmless).
    let offListen = null
    if (typeof context.data.listen === "function") {
      try {
        offListen = context.data.listen(({ details } = {}) => {
          const type = String(eventNameFromEvent(details) ?? "")
          if (/session\.created/.test(type)) onSessionCreated(details)
          else if (/session\.updated/.test(type)) onSessionChanged(details)
        })
      } catch (e) {
        dbg("data.listen.unavailable", { error: String(e) })
      }
    }

    // NOTE (user direction 2026-10-08): the old one-time
    // migrateUnhideModeToRequest() — which force-flipped every session and the
    // default back to "request" — is gone. It directly caused "always revert
    // to auto-hide being checked on every request": manual "every task"
    // choices were stomped at startup. The default now follows the user's
    // last explicit choice (see setDefaultUnhideMode / setDefaultState), and
    // genuinely fresh installs still start at "request" via the store initial.

    return () => {
      clearInterval(spinTimer)
      offSessionCreated()
      offSessionUpdated()
      if (typeof offListen === "function") offListen()
    }
  },
})
