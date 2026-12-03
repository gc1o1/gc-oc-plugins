// auto-permission-unstuck (server half) — replays the TUI client's own --auto
// approval when a permission.asked event got lost in transit to it.
//
// Mechanism (all pieces proven on opencode 2.0.28 before this was written):
//   * detect : ctx.permission.list({sessionID}) polling, plus permission hook
//              callbacks as a fast path when they fire;
//   * learn  : session ids from ctx.session.hook("prompt"/"model.request"),
//              session hints from the TUI half over RPC, seeded sessions from
//              options.json;
//   * declare: TUI halves announce {clientID, mode} via ApuRpc.declare;
//   * release: ctx.permission.reply({sessionID, requestID, decision:"once"}).
//
// Safety contract (shared.js decideRelease): zero declarations => inert;
// any "normal" declaration => inert; asks younger than graceMs => inert.
// The decision is always "once": no persistent rules are ever written.

import { readFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { appendFileSync, mkdirSync } from "node:fs"
import {
  ApuRpc,
  DEFAULT_CLIENT_TTL_MS,
  DEFAULT_GRACE_MS,
  DEFAULT_POLL_MS,
  decideRelease,
  normalizeMode,
  requestFromArgs,
  sessionIDFromAnything,
  sessionsFromList,
} from "./shared.js"

const Plugin = { define: (def) => def }

const LOG = join(tmpdir(), "opencode", "auto-permission-unstuck.log")
function dbg(stage, detail) {
  try {
    mkdirSync(dirname(LOG), { recursive: true })
    appendFileSync(LOG, `${new Date().toISOString()} ${stage}${detail ? " " + JSON.stringify(detail) : ""}\n`)
  } catch {}
}

function optionsPath(env = process.env, home = homedir()) {
  const base = env.XDG_CONFIG_HOME?.trim() || join(home, ".config")
  return join(base, "opencode", "plugin-options", "auto-permission-unstuck.json")
}

function readObject(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"))
    return value && typeof value === "object" && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

function loadOptions(env = process.env, home = homedir()) {
  return readObject(optionsPath(env, home)) ?? readObject(new URL("./options.json", import.meta.url)) ?? {}
}

// Permission hook names have never been validated by the host (ctx.permission
// .hook accepts ANY name silently), so register every plausible spelling and
// treat any callback as "an ask may exist for this session".
const PERM_HOOK_NAMES = [
  "asked", "ask", "request", "created", "before", "reply", "replied",
  "permission.asked", "permission.v2.asked", "permission.request", "resolve",
]

export default Plugin.define({
  id: "auto-permission-unstuck",
  name: "auto-permission-unstuck",
  async setup(ctx) {
    const opts = loadOptions()
    const graceMs = Number.isFinite(opts.graceMs) ? opts.graceMs : DEFAULT_GRACE_MS
    const pollMs = Math.max(250, Number.isFinite(opts.pollMs) ? opts.pollMs : DEFAULT_POLL_MS)
    const clientTtlMs = Number.isFinite(opts.clientTtlMs) ? opts.clientTtlMs : DEFAULT_CLIENT_TTL_MS

    const clients = new Map() // clientID -> {mode, seen}
    const watch = new Map()   // sessionID -> firstSeen
    const asks = new Map()    // requestID -> {sessionID, firstSeen}
    for (const c of opts.seedClients ?? []) {
      if (c?.clientID) clients.set(c.clientID, { mode: normalizeMode(c.mode), seen: Date.now(), seeded: true })
    }
    dbg("setup", { graceMs, pollMs, clientTtlMs, seeded: clients.size })

    const noteSession = (raw) => {
      const sessionID = sessionIDFromAnything(raw)
      if (typeof sessionID === "string" && sessionID.startsWith("ses_") && !watch.has(sessionID)) {
        watch.set(sessionID, Date.now())
        dbg("watch", { sessionID })
      }
    }

    // --- session discovery backstop ----------------------------------------
    // Hooks only see sessions that start a generation AFTER setup; a plugin
    // reload mid-stall would otherwise leave the parked ask undiscovered.
    // Enumerate sessions over the loopback API instead (auth: the serve
    // process's own OPENCODE_PASSWORD; port: --port argv or the default).
    const port = (() => {
      const a = process.argv.map(String)
      const i = a.indexOf("--port")
      if (i >= 0 && /^\d+$/.test(a[i + 1] ?? "")) return Number(a[i + 1])
      const m = a.map((x) => /^--port=(\d+)$/.exec(x)).find(Boolean)
      return m ? Number(m[1]) : 4096
    })()
    const auth = process.env.OPENCODE_PASSWORD
      ? "Basic " + Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD}`).toString("base64")
      : null
    let listWarned = false
    const refreshSessions = async () => {
      if (!auth) return
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/session?limit=200`, {
          headers: { authorization: auth },
        })
        const json = await res.json()
        for (const id of sessionsFromList(json)) noteSession({ sessionID: id })
      } catch (e) {
        if (!listWarned) { listWarned = true; dbg("session.list.err", { port, error: String(e?.message ?? e) }) }
      }
    }

    // --- learn session ids at prompt admission (mcp-toggle-proven hooks) ---
    const hookCleanups = []
    try {
      await ctx.session.hook("prompt", async (event) => { noteSession(event) })
      await ctx.session.hook("model.request", async (req) => { noteSession(req) })
    } catch (e) {
      dbg("session.hook.err", { error: String(e?.message ?? e) })
    }

    // --- permission hooks: fast path when they fire (names unverified) -----
    for (const name of PERM_HOOK_NAMES) {
      try {
        const r = ctx.permission.hook(name, (...args) => {
          const found = requestFromArgs(args)
          if (found) {
            const known = asks.get(found.requestID)
            asks.set(found.requestID, { ...found, firstSeen: known?.firstSeen ?? Date.now() })
            noteSession(found)
            dbg("perm.hook", { name, ...found })
          }
        })
        if (r?.dispose) hookCleanups.push(() => r.dispose())
      } catch (e) {
        dbg("perm.hook.err", { name, error: String(e?.message ?? e) })
      }
    }

    // --- TUI half declarations --------------------------------------------
    let registration
    try {
      registration = await ctx.rpc.register(ApuRpc, {
        declare: async (input) => {
          const clientID = typeof input?.clientID === "string" ? input.clientID : ""
          if (!clientID) throw new Error("clientID required")
          const mode = normalizeMode(input?.mode)
          clients.set(clientID, { mode, seen: Date.now() })
          for (const s of input?.sessions ?? []) noteSession(s)
          dbg("declare", { clientID, mode, sessions: input?.sessions?.length ?? 0 })
          return { ok: true }
        },
      })
      dbg("rpc.register.ok")
    } catch (e) {
      dbg("rpc.register.err", { error: String(e?.message ?? e) })
    }

    // --- the watchdog ------------------------------------------------------
    let running = false
    let ticks = 0
    const tick = async () => {
      if (running) return
      running = true
      try {
        const now = Date.now()
        if (ticks++ % 10 === 0) await refreshSessions()
        for (const [id, c] of clients) {
          if (!c.seeded && now - c.seen > clientTtlMs) {
            clients.delete(id)
            dbg("client.expired", { clientID: id })
          }
        }
        const live = [...clients.values()].map((c) => ({ mode: c.mode }))
        for (const sessionID of watch.keys()) {
          let list
          try {
            list = await ctx.permission.list({ sessionID })
          } catch (e) {
            dbg("list.err", { sessionID, error: String(e?.message ?? e) })
            continue
          }
          const pending = new Map()
          for (const r of Array.isArray(list) ? list : []) {
            if (!r?.id) continue
            pending.set(r.id, r)
            const known = asks.get(r.id)
            if (!known) {
              asks.set(r.id, { sessionID, firstSeen: now })
              dbg("ask.seen", { sessionID, requestID: r.id, action: r.action, resources: r.resources })
            }
          }
          const firstSeen = new Map([...asks].map(([id, v]) => [id, v.firstSeen]))
          for (const r of pending.values()) firstSeen.set(r.id, asks.get(r.id)?.firstSeen ?? now)
          const releases = decideRelease({
            requests: [...pending.values()],
            firstSeen,
            clients: live,
            now,
            graceMs,
            decision: opts.decision,
          })
          for (const rel of releases) {
            try {
              await ctx.permission.reply({ sessionID: rel.sessionID, requestID: rel.requestID, decision: rel.decision })
              asks.delete(rel.requestID)
              dbg("released", { ...rel, ageMs: now - (firstSeen.get(rel.requestID) ?? now) })
            } catch (e) {
              dbg("reply.err", { ...rel, error: String(e?.message ?? e) })
            }
          }
          // prune our bookkeeping for asks that no longer exist
          for (const id of [...asks.keys()]) {
            if (asks.get(id)?.sessionID === sessionID && !pending.has(id)) asks.delete(id)
          }
        }
      } catch (e) {
        dbg("tick.err", { error: String(e?.message ?? e) })
      } finally {
        running = false
      }
    }
    const timer = setInterval(() => void tick(), pollMs)
    void tick()

    return () => {
      clearInterval(timer)
      for (const c of hookCleanups) { try { c() } catch {} }
      Promise.resolve(registration).then((reg) => reg?.unregister?.()).catch(() => {})
    }
  },
})
