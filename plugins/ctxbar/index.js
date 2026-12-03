// ctxbar/index.js — server half of the ctxbar plugin: the "ctxbar" RPC,
// method "render", a context-hook fallback, and an HTTP request observer.
// The latter sees the actual post-transform request, including DCP's retained
// messages and injected reminders. The transcript supplies exact usage only.
// Captures retain category totals, never prompts or credentials.

import { appendFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  CtxBarRpc,
  barRuns,
  buildContextReport,
  buildHistorySeries,
  clampBarWidth,
  clampWidth,
  entryPlans,
  findAnchor,
  normalizeEntries,
  renderCaption,
  renderDetailRows,
  snapshotFromHookEvent,
  usableContext,
} from "./shared.js"
import { reasoningTokenGroups, RequestSnapshots, snapshotFromRequestBody } from "./request.js"

// The server runtime resolves no @opencode/plugin* import (same as
// buttons/index.js) — a local passthrough stands in for Plugin.define.
const Plugin = { define: (def) => def }

// Breadcrumb trail (pinned-sessions idiom) so one TUI reload shows which
// stages ran and where they failed.
const LOG = join(tmpdir(), "opencode", "ctxbar.log")
function dbg(stage, detail) {
  try {
    mkdirSync(dirname(LOG), { recursive: true })
    appendFileSync(LOG, `${new Date().toISOString()} ${stage}${detail ? " " + JSON.stringify(detail) : ""}\n`)
  } catch {}
}

// The capture store: sessionID -> snapshotFromHookEvent output.  The hook
// fires on every agent-loop request, so a session's entry is its NEXT
// request's assembled shape (or the last one seen).  Bounded: oldest entries
// drop first.
const MAX_SNAPSHOTS = 256
const snapshots = new Map()

function rememberSnapshot(sessionID, snapshot) {
  if (!sessionID) return
  snapshots.delete(sessionID)
  snapshots.set(sessionID, snapshot)
  while (snapshots.size > MAX_SNAPSHOTS) {
    const oldest = snapshots.keys().next().value
    snapshots.delete(oldest)
  }
}

export default Plugin.define({
  id: "ctxbar",
  async setup(ctx) {
    dbg("server.setup")
    const cleanups = []
    const requests = new RequestSnapshots(ctx.storage)

    // Sessions may be deleted by an external maintenance script, with no
    // session event. Scan durable keys on load and hourly; never infer death
    // from a transient probe failure. Unload cancels future sweeps.
    async function sweepRequests() {
      try {
        const probe = typeof ctx.session?.get === "function"
          ? (sessionID) => ctx.session.get({ sessionID }) : undefined
        const result = await requests.sweep(probe, (sessionID) => snapshots.delete(sessionID))
        if (result.removed) dbg("requests.sweep", result)
      } catch {
        dbg("requests.sweep.err")
      }
    }
    await sweepRequests()
    const sweepTimer = setInterval(() => void sweepRequests(), 60 * 60 * 1000)
    sweepTimer.unref?.()
    cleanups.push(() => clearInterval(sweepTimer))

    // ---- the request snapshot capture -------------------------------------
    // Registered for the agent-loop "context" hook (kind "primary"); the
    // callback must never throw into the dispatch path, so everything is
    // wrapped.  It mutates nothing — a pure observer.
    try {
      const hookRegistration = await ctx.session.hook("context", (event) => {
        try {
          const snapshot = snapshotFromHookEvent(event)
          rememberSnapshot(event && event.sessionID, snapshot)
          dbg("hook.capture", {
            sessionID: event && event.sessionID,
            system: snapshot.buckets.size,
            tools: snapshot.toolCount,
          })
        } catch (e) {
          dbg("hook.err", { error: String(e?.message ?? e) })
        }
      })
      if (hookRegistration && typeof hookRegistration.dispose === "function") {
        cleanups.push(() => Promise.resolve(hookRegistration).then((reg) => reg.dispose?.()).catch(() => {}))
      }
      dbg("hook.ok")
    } catch (e) {
      // An unavailable hook API degrades to transcript-only accounting (the
      // "hidden" row covers system + tools, like the companion TUI).
      dbg("hook.err", { error: String(e?.message ?? e) })
    }

    try {
      const reg = await ctx.session.hook("http.request", async (event) => {
        if (event?.kind !== "primary" || !event.sessionID) return
        const captureStart = Date.now()
        try {
          // Clone: reading the original body would break the provider call.
          const body = await event.request.clone().json()
          const payload = await ctx.session.context({ sessionID: event.sessionID })
          const snapshot = snapshotFromRequestBody(body, { reasoning: reasoningTokenGroups(payload) })
          if (!snapshot) {
            dbg("request.unsupported", { sessionID: event.sessionID })
            return
          }
          const messageID = await requests.capture(event.sessionID, payload, event.model, snapshot)
          dbg("request.capture", { sessionID: event.sessionID, messageID, ms: Date.now() - captureStart, format: snapshot.format, buckets: [...snapshot.buckets.values()], unpricedParts: snapshot.unpricedParts })
        } catch {
          // No request/error-body dumps: errors can contain secrets or prompts.
          dbg("request.err", { sessionID: event.sessionID })
        }
      })
      if (reg?.dispose) cleanups.push(() => Promise.resolve(reg.dispose()).catch(() => {}))
      dbg("request.hook.ok")
    } catch {
      dbg("request.hook.unavailable")
    }

    // ---- model -> usable window -------------------------------------------
    // Model.Info carries limit {context, output, input?}; usableContext is
    // the shared opencode-compaction math.  Read fresh per render — registry
    // reads are cheap and MCP toggles change the tool set at any time.
    async function windowFor(modelRef) {
      if (!modelRef || !modelRef.providerID || !modelRef.modelID) return 0
      let models
      try {
        models = await ctx.model.list()
      } catch (e) {
        dbg("model.err", { error: String(e?.message ?? e) })
        return 0
      }
      const found = (Array.isArray(models) ? models : []).find((m) => {
        const providerID = m && (m.providerID || m.provider)
        const modelID = m && (m.modelID || m.id)
        return providerID === modelRef.providerID && modelID === modelRef.modelID
      })
      return found ? usableContext(found) : 0
    }

    // ---- the RPC -----------------------------------------------------------
    const registration = ctx.rpc.register(CtxBarRpc, {
      render: async (input, { error }) => {
        const renderStart = Date.now()
        const sessionID = typeof input.sessionID === "string" ? input.sessionID : ""
        if (!sessionID) {
          throw error("no_session", "no sessionID given", {})
        }
        const width = clampWidth(input.width)
        // The bar follows the CALLER's width (the sidebar passes its measured
        // column), not the clamped detail width.
        const barWidth = clampBarWidth(input.width)
        let data
        try {
          data = await ctx.session.context({ sessionID })
        } catch (e) {
          dbg("context.err", { sessionID, error: String(e?.message ?? e) })
          throw error("fetch_failed", String(e?.message ?? e), {})
        }
        const entries = normalizeEntries(data)
        const snapshot = snapshots.get(sessionID)
        const requestSnapshots = await requests.reconcile(sessionID, data)
        const anchor = findAnchor(entries)
        const contextWindow = await windowFor(anchor && anchor.model)
        const now = Date.now()
        // One classification pass feeds both views — the report and the
        // per-request histogram walk the same entries.
        const plans = entryPlans(entries)
        const report = buildContextReport({
          entries,
          snapshot,
          requests: requestSnapshots,
          contextWindow,
          topN: input.topN,
          plans,
        })
        const history = buildHistorySeries({ entries, snapshot, plans, requests: requestSnapshots })
        // height/zoom drive the histogram at the bottom: it fills the view's
        // vertical space and windows its x axis onto recent requests.
        const rows = renderDetailRows(report, width, {
          history,
          height: input.height,
          zoom: input.zoom,
          pin: input.pin,
        })
        const bar = report.ok ? barRuns(report, barWidth) : []
        const caption = renderCaption(report)
        const live = entries.length === 0 ? false : entries[entries.length - 1].kind !== "idle"
        const status = (report.ok ? caption : report.reason || "")
          + (live ? " · live" : "")
          + ` · ${new Date(now).toLocaleTimeString()}`
        dbg("render", {
          sessionID, width, barWidth,
          ms: Date.now() - renderStart,
          height: input.height, zoom: input.zoom, pin: input.pin,
          ok: report.ok,
          rows: rows.length,
          total: report.ok ? report.total : 0,
          snapshot: Boolean(snapshot),
          accounting: report.accounting || "transcript",
          unaccounted: report.rows?.find((row) => row.id === "unaccounted" || row.id === "hidden")?.tokens || 0,
          overshoot: report.overshoot || 0,
          live,
        })
        return {
          rows,
          bar,
          caption,
          status,
          ok: report.ok !== false,
          ...(report.ok ? {} : { reason: report.reason }),
          live,
          generatedAt: now,
        }
      },
    })
    // Breadcrumb after register: if this line is ever missing below a
    // "server.setup", ctx.rpc.register threw and no RPC got registered.
    dbg("rpc.register.ok")
    cleanups.push(() => {
      Promise.resolve(registration)
        .then((reg) => reg?.unregister?.())
        .catch(() => {})
    })
    dbg("server.setup.done")
    return () => {
      for (const off of cleanups) {
        try {
          off()
        } catch {}
      }
    }
  },
})
