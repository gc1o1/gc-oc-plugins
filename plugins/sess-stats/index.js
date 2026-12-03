// sess-stats/index.js — server half of the sess-stats plugin: the "sstats"
// RPC, methods "render" (panel) and "mini" (sidebar).  The session's messages
// go through ctx.session.context
// and pure per-request statistics (shared.js) into the histogram rows the
// TUI paints in a full-screen session panel — cumulative cost, context
// window size, tokens/sec and cache hit rate per LLM request, bars colored
// by model, plus duration in seconds: five or six plots on ONE screen evenly tall (options.json — the
// same display knobs as the mini; each plot's "[+]"/"[-]" title button, or
// input.focus, maximizes it to the full height) and a zoomable x axis
// (input.zoom) —
// or into the text-free mini for the sidebar (the "mini" method:
// per-request cost, context, tokens/sec, cache rate over the recent
// requests — options.json shapes the layout, see shared.js MINI_OPTIONS
// and the /sstats-mini menu) —
// no model call, no session creation, no history (the /btw spirit, like
// the timeline plugin).

import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { abortable } from "./attribution.js"
import {
  StatsRpc,
  anchorRequestBase,
  applyAttribution,
  applyRequestNumbers,
  buildStatsModel,
  clampHeight,
  clampMiniWidth,
  clampWidth,
  extractMessages,
  historyFile,
  loadOptions,
  logPath,
  mergeMessages,
  messageID,
  parseMessageCost,
  readHistory,
  renderMini,
  renderStatsRows,
  sumSubagents,
  writeHistory,
} from "./shared.js"

// The server runtime resolves no @opencode/plugin* import (same as
// msg-summary/index.js) — a local passthrough stands in for Plugin.define.
const Plugin = { define: (def) => def }

// Breadcrumb trail (pinned-sessions idiom) so one session shows what the RPC
// received and how it failed.
const LOG = logPath()
function dbg(stage, detail) {
  try {
    mkdirSync(dirname(LOG), { recursive: true })
    appendFileSync(LOG, `${new Date().toISOString()} ${stage}${detail ? " " + JSON.stringify(detail) : ""}\n`)
  } catch {}
}

export default Plugin.define({
  id: "sess-stats",
  setup(ctx) {
    dbg("server.setup")

    // Subagent (child) sessions under `rootID`, flattened breadth-first,
    // oldest first at each level.  The walk recurses through the parentID
    // filter. This is only a best-effort count for older RPC clients; session
    // totals are not enough to deduplicate requests. A `seen` set guards
    // cycles, and depth/pages are bounded. Failures are shown as incomplete.
    const MAX_DEPTH = 4
    const MAX_PAGES = 20
    const pendingLists = new Set()
    const listChildren = (args, signal) => {
      if (pendingLists.size >= 2) throw Error("child listing circuit open")
      const pending = Promise.resolve(ctx.session.list(args, { signal }))
      pendingLists.add(pending)
      pending.then(() => pendingLists.delete(pending), () => pendingLists.delete(pending))
      return pending
    }
    const subagentSessions = async (rootID) => {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 1000)
      const out = []
      let complete = true
      try {
      const seen = new Set([rootID])
      const queue = [{ id: rootID, depth: 0 }]
      while (queue.length) {
        const { id, depth } = queue.shift()
        if (depth >= MAX_DEPTH) { complete = false; continue }
        let cursor
        const cursors = new Set()
        for (let page = 0; page < MAX_PAGES; page++) {
          const res = await abortable(listChildren({
            limit: 100,
            order: "asc",
            parentID: id,
            ...(cursor ? { cursor } : {}),
          }, controller.signal), controller.signal)
          const body = res?.data ?? res
          if (!Array.isArray(body) || res?.error) throw new Error("invalid child list")
          const list = body
          for (const child of list) {
            const cid = typeof child?.id === "string" ? child.id : ""
            if (!cid || child.parentID !== id) { complete = false; continue }
            if (seen.has(cid)) { complete = false; continue }
            seen.add(cid)
            out.push(child)
            queue.push({ id: cid, depth: depth + 1 })
          }
          cursor = res?.cursor?.next
          if (res?.cursor != null && (typeof res.cursor !== "object" || (cursor != null && typeof cursor !== "string"))) throw new Error("invalid child cursor")
          if (cursor && (!list.length || cursors.has(cursor))) throw new Error("child pagination did not advance")
          if (cursor) cursors.add(cursor)
          if (!cursor || !list.length) break
          if (page === MAX_PAGES - 1) complete = false
        }
      }
      } catch { complete = false }
      finally { clearTimeout(timeout) }
      return { children: out, complete, circuitOpen: pendingLists.size >= 2 }
    }

    // Both methods share the fetch + model step; only the row rendering
    // differs (panel histograms vs the sidebar mini).  `subagents: true`
    // (the panel) also walks the session tree for the children's spend; the
    // mini keeps its fetch lean.
    const loadModel = async (input, error, { subagents = false, lean = false } = {}) => {
      const sessionID = typeof input.sessionID === "string" ? input.sessionID : ""
      if (!sessionID) {
        throw error("no_session", "no sessionID given", {})
      }
      let data
      try {
        data = await ctx.session.context({ sessionID })
      } catch (e) {
        dbg("context.err", { sessionID, error: String(e?.message ?? e) })
        throw error("fetch_failed", String(e?.message ?? e), {})
      }
      const fresh = extractMessages(data)
      const file = historyFile(sessionID)
      let messages = fresh
      try {
        messages = mergeMessages(readHistory(file), fresh)
        writeHistory(file, messages)
      } catch (e) {
        dbg("history.err", { sessionID, error: String(e?.message ?? e) })
      }
      const now = Date.now()
      const model = buildStatsModel(messages, now)
      // The active context can start after a compaction, so its own numbering
      // would restart mid-session, and a persisted history can have gaps.
      // The TUI pages the full history and sends the whole-session number of
      // every request it saw; applying that renumbers only the indices (the
      // window and every plotted value stay as they are).  The older scalar
      // anchor/base path remains for callers without the aligned array.  An
      // absent or stale anchor leaves the numbering alone.
      const numbered = applyRequestNumbers(model, input.requestNumbersAnchor, input.requestNumbers, messages)
      const requestBase = numbered ? 0 : anchorRequestBase(model, input.requestAnchor, input.requestBase)
      if (numbered || requestBase) dbg("requestBase", { sessionID, numbered, applied: requestBase, firstRequestID: model.requests[0]?.id })
      const parentIDs = messages.map(messageID)
      const parentIDsKnown = parentIDs.every((id) => typeof id === "string" && id)
      if (subagents && !(parentIDsKnown && applyAttribution(model, input.attribution, parentIDs))) {
        // The sidebar mini stays lean: without a TUI attribution snapshot it
        // cannot use child spend, and scanning the tree on every always-on
        // mini fetch would be wasteful.  The first response still carries
        // parentIDs, so the TUI can start its own scan and supply attribution
        // on the next call.
        if (input.childScanPending === true || lean) {
          model.subagents = { ...sumSubagents([]), complete: false, usageComplete: false, countKnown: false, costKnown: false }
          return { sessionID, model, messages, now }
        }
        try {
          const { children, complete, circuitOpen } = await subagentSessions(sessionID)
          // Session totals alone cannot rule out inherited/duplicate request
          // IDs. Keep the count, but do not present their sum as known spend.
          model.subagents = sumSubagents([])
          model.subagents.count = children.length
          model.subagents.countComplete = complete
          model.subagents.circuitOpen = circuitOpen
          if (children.length || !complete) Object.assign(model.subagents, { complete: false, usageComplete: false, costKnown: false, unattributed: 0 })
          // Session summaries can overlap each other or the parent. Keep their
          // best-effort sum separate from the deduplicated total and charts.
          const costs = children.map((s) => parseMessageCost(s.cost ?? s.info?.cost)).filter((v) => v != null && v >= 0)
          if (costs.length) {
            model.subagents.estimateCost = costs.reduce((a, b) => a + b, 0)
            model.subagents.estimatePartial = !complete || costs.length !== children.length
          }
          if (children.length && children.every((s) => {
            const t = s.tokens ?? s.info?.tokens
            return [t?.input, t?.output, t?.reasoning, t?.cache?.read, t?.cache?.write]
              .every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0)
          })) {
            const estimated = sumSubagents(children)
            model.subagents.estimateTin = estimated.tin
            model.subagents.estimateTout = estimated.tout
          }
          dbg("subagents", {
            sessionID, sessions: children.length,
            cost: model.subagents.cost, tin: model.subagents.tin, tout: model.subagents.tout,
          })
        } catch (e) {
          // A session list that is unavailable (older server, transient RPC
          // failure) must not take the panel down: the charts are the main
          // session's and render fine without the children's spend.
          model.subagents = sumSubagents([])
          model.subagents.complete = false
          model.subagents.usageComplete = false
          model.subagents.countKnown = false
          model.subagents.costKnown = false
          dbg("subagents.err", { sessionID, error: String(e?.message ?? e) })
        }
      }
      return { sessionID, model, messages, now }
    }

    const envelope = (model, rows, now, messages) => ({
      rows,
      generatedAt: now,
      live: model.live,
      requests: model.requests.length,
      tasks: model.tasks,
      cost: model.totals.cost,
      // What the session really cost: its own spend plus every subagent's.
      totalCost: model.totals.cost + (model.subagents?.cost ?? 0),
      ...(messages?.every((m) => typeof messageID(m) === "string" && messageID(m))
        ? { parentIDs: messages.map(messageID) } : {}),
      // The first request of the visible window.  The TUI anchors its
      // full-history base on this id, so later calls can number from the
      // session start without resending the whole index.
      ...(typeof model.requests[0]?.id === "string" && model.requests[0].id
        ? { firstRequestID: model.requests[0].id } : {}),
      // Advertise the gap-safe aligned numbering; the TUI sends it only to a
      // server that accepts it (older schemas reject unknown input fields).
      requestNumbering: true,
      subagents: model.subagents ?? { count: 0, cost: 0, tin: 0, tout: 0 },
      context: model.totals.context,
    })

    const registration = ctx.rpc.register(StatsRpc, {
      render: async (input, { error }) => {
        const width = clampWidth(input.width)
        const height = clampHeight(input.height)
        const { sessionID, model, messages, now } = await loadModel(input, error, { subagents: true })
        const opts = loadOptions()
        const rows = renderStatsRows(model, width, height, now, { ...opts, zoom: input.zoom, focus: input.focus })
        dbg("render", {
          sessionID, width, height, zoom: input.zoom, focus: input.focus,
          plotsPerScreen: opts.plotsPerScreen,
          messages: messages.length,
          requests: model.requests.length,
          tasks: model.tasks,
          subagents: model.subagents?.count ?? 0,
          rows: rows.length,
          live: model.live,
        })
        return envelope(model, rows, now, messages)
      },
      // The sidebar mini: text-free rows over the recent requests, one per
      // cell (shared.js renderMini).  options.json (the /sstats-mini menu)
      // shapes the block on every call — a menu change lands on the next
      // fetch.
      mini: async (input, { error }) => {
        const width = clampMiniWidth(input.width)
        // The mini follows the same subagent-cost option as the panel, so it
        // needs the same attributed child records; the TUI passes them in.
        const { sessionID, model, messages, now } = await loadModel(input, error, { subagents: true, lean: true })
        const opts = loadOptions()
        const { rows, idle } = renderMini(model, width, opts, input.zoom)
        dbg("mini", {
          sessionID, width, zoom: input.zoom, opts,
          requests: model.requests.length,
          rows: rows.length,
          live: model.live,
        })
        return { ...envelope(model, rows, now, messages), idle }
      },
    })
    // Breadcrumb after register: if this line is ever missing below a
    // "server.setup", ctx.rpc.register threw and no RPC got registered.
    dbg("rpc.register.ok")
    return () => {
      Promise.resolve(registration)
        .then((reg) => reg?.unregister?.())
        .catch(() => {})
    }
  },
})
