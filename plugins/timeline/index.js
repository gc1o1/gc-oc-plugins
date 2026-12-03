// timeline/index.js — server half of the timeline plugin: the "tline" RPC,
// method "render" (named apart from core's own /timeline command).  The session's messages go through ctx.session.context and pure
// transcript geometry (shared.js) into the task timeline rows the TUI paints
// in a full-screen session panel — no model call, no session creation, no
// history (the /btw spirit).
//
// One request lane per assistant message: start = message created, end =
// completion (or "now" while in flight), T0 = first recorded content start,
// phases = its content items.  See shared.js for the shape handling.

import { appendFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  TimelineRpc,
  buildTimelineModel,
  clampWidth,
  extractMessages,
  normalizeMessages,
  renderTimelineRows,
} from "./shared.js"

// The server runtime resolves no @opencode/plugin* import (same as
// msg-summary/index.js) — a local passthrough stands in for Plugin.define.
const Plugin = { define: (def) => def }

// Breadcrumb trail (pinned-sessions idiom) so one session shows what the RPC
// received and how it failed.
const LOG = join(tmpdir(), "opencode", "timeline.log")
function dbg(stage, detail) {
  try {
    mkdirSync(dirname(LOG), { recursive: true })
    appendFileSync(LOG, `${new Date().toISOString()} ${stage}${detail ? " " + JSON.stringify(detail) : ""}\n`)
  } catch {}
}

export default Plugin.define({
  id: "timeline",
  setup(ctx) {
    dbg("server.setup")
    const registration = ctx.rpc.register(TimelineRpc, {
      render: async (input, { error }) => {
        const sessionID = typeof input.sessionID === "string" ? input.sessionID : ""
        if (!sessionID) {
          throw error("no_session", "no sessionID given", {})
        }
        const width = clampWidth(input.width)
        let data
        try {
          data = await ctx.session.context({ sessionID })
        } catch (e) {
          dbg("context.err", { sessionID, error: String(e?.message ?? e) })
          throw error("fetch_failed", String(e?.message ?? e), {})
        }
        const messages = extractMessages(data)
        const now = Date.now()
        const model = buildTimelineModel(normalizeMessages(messages, now), now)
        const rows = renderTimelineRows(model, width, now)
        dbg("render", {
          sessionID, width,
          messages: messages.length,
          tasks: model.windows.length,
          rows: rows.length,
          live: model.live,
        })
        return {
          rows,
          generatedAt: now,
          live: model.live,
          tasks: model.windows.length,
        }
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
