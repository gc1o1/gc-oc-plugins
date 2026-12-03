// auto-permission-unstuck (TUI half) — declares this client's permission mode
// to the server half so the watchdog only ever acts when the client itself
// would have auto-approved.  The mode comes from the launch argv (--auto and
// its hidden aliases --yolo / --dangerously-skip-permissions).
//
// The declaration is heartbeated: if this half dies or the server restarts,
// declarations expire (clientTtlMs) and the watchdog goes inert — silence is
// always the safe answer.

import { randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { ApuRpc, argModeFromArgv, normalizeMode } from "./shared.js"

const Plugin = { define: (def) => def }

const LOG = join(tmpdir(), "opencode", "auto-permission-unstuck.log")
function dbg(stage, detail) {
  try {
    mkdirSync(dirname(LOG), { recursive: true })
    appendFileSync(LOG, `${new Date().toISOString()} ${stage} ${JSON.stringify(detail)}\n`)
  } catch {}
}

const HEARTBEAT_MS = 30_000

export default Plugin.define({
  id: "auto-permission-unstuck-tui",
  name: "auto-permission-unstuck-tui",
  async setup(context) {
    const mode = normalizeMode(argModeFromArgv(process.argv))
    const clientID = `tui-${randomUUID()}`
    dbg("tui.setup", { clientID, mode, argv: process.argv.slice(1).filter((a) => String(a).startsWith("--")) })

    let disposed = false
    let timer = null
    const declare = async () => {
      if (disposed) return
      try {
        const client = context.client.rpc(ApuRpc)
        await client.declare({ clientID, mode })
        dbg("tui.declared", { clientID, mode })
      } catch (e) {
        // Server without our RPC half, or a restarting service: keep trying —
        // until a declaration lands the watchdog stays inert (fail-safe).
        dbg("tui.declare.err", { clientID, mode, error: String(e?.message ?? e) })
      } finally {
        if (!disposed) timer = setTimeout(() => void declare(), HEARTBEAT_MS)
      }
    }
    void declare()

    return () => {
      disposed = true
      if (timer) clearTimeout(timer)
      timer = null
    }
  },
})
