// timeline/tui.js — TUI half of the timeline plugin: the task timeline in a
// full-screen session panel (session.panel slot; the host owns sizing and
// presentation).
//
// Triggers:
//   /tline        (also palette "Task timeline") — fetch the
//                  session's task timeline over the "tline" RPC and show
//                  it in a native scrollbox panel: colored rows (task
//                  headers, prompt anchors, ruler, LLM request lanes with T0,
//                  tool rows, unattributed time), wheel + scrollbar included.
//
// Dialog widths are hard-capped by core (medium 60 / large 88 / xlarge 116
// columns — A$(size) in the binary), which is why this uses the session
// panel API instead: panels render at full terminal width/height.
//
// The panel auto-refreshes while it is visible (mounted): every 2s while a
// task is in flight, every 5s while idle; the timeline rows are plain text,
// clipped to the measured panel width so the bars never wrap mid-art.

import { appendFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Plugin } from "@opencode/plugin/tui"
import { jsx } from "@opentui/solid/jsx-runtime"
import { Show, createEffect, createSignal, onCleanup } from "solid-js"
import { TimelineRpc, clampWidth } from "./shared.js"

// Breadcrumb trail (pinned-sessions idiom) — one TUI reload shows which
// stages ran and where they failed.
const LOG = join(tmpdir(), "opencode", "timeline.log")
function dbg(stage, detail) {
  try {
    mkdirSync(dirname(LOG), { recursive: true })
    appendFileSync(LOG, `${new Date().toISOString()} ${stage}${detail ? " " + JSON.stringify(detail) : ""}\n`)
  } catch {}
}
dbg("module")

function h(type, props, ...children) {
  const p = {}
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      // "ref" must stay a plain prop: the runtime calls it with the new
      // renderable (getter-wrapping would invoke it with no args).
      if (typeof value === "function" && !key.startsWith("on") && key !== "children" && key !== "ref") {
        Object.defineProperty(p, key, { get: value, enumerable: true, configurable: true })
      } else {
        p[key] = value
      }
    }
  }
  if (children.length >= 1) p.children = children.length === 1 ? children[0] : children
  return jsx(type, p)
}

function safe(fn) {
  try {
    return fn()
  } catch {
    return undefined
  }
}

// Session-panel selection name (shared value, plugin-prefixed so no other
// plugin claims it — see the session.panel docs).
const PANEL_NAME = "tline"
const REFRESH_MS = 2000
// While auto-refresh is on, idle sessions tick slower but keep watching: a
// new prompt opens the next task and should appear without a manual refresh.
const REFRESH_IDLE_MS = 5000

export default Plugin.define({
  id: "timeline",
  async setup(context) {
    dbg("setup.enter")
    if (context.options?.enabled === false) return

    const cleanups = []

    // ---- the timeline panel ------------------------------------------------
    // `panel` is the session.panel slot input: reactive name / sessionID /
    // width / presentation / focused plus focus / close.
    const TimelinePanel = (props) => {
      const panel = props.panel
      const sid = panel.sessionID
      const theme = () => context.theme
      const accent = () => theme().hue?.accent?.[200] ?? theme().text.base
      const muted = () => theme().text.muted ?? theme().text.base
      // Row tones -> theme colors, mirroring the /timeline palette: task
      // headers purple (accent), requests orange (warning), prompts and
      // subagents cyan (info), answers green (success), tools dim, failed
      // tools red (error).
      const toneColor = (tone) => {
        const t = theme()
        const fallback = t.text?.base
        const map = {
          title: t.hue?.accent?.[200] ?? fallback,
          accent: t.hue?.accent?.[200] ?? fallback,
          info: t.text?.feedback?.info?.base ?? t.hue?.accent?.[200] ?? fallback,
          ok: t.text?.feedback?.success?.base ?? fallback,
          warn: t.text?.feedback?.warning?.base ?? fallback,
          error: t.text?.feedback?.error?.base ?? fallback,
          muted: t.text?.muted ?? fallback,
          base: fallback,
        }
        return map[tone] ?? fallback
      }
      // Rules span the content width (a full-screen panel deserves more
      // than the old dialog's fixed 40-column dash line).
      const rule = () => "\u2500".repeat(Math.max(20, width() - 2))

      const [rows, setRows] = createSignal(null) // null while first-loading
      const [busy, setBusy] = createSignal(false)
      const [status, setStatus] = createSignal("")
      // First width guess: the host-reported panel width minus the panel
      // chrome (padding, scrollbar).  The scrollbox measurement below
      // replaces it right after mount.
      const [width, setWidth] = createSignal(
        clampWidth((Number.isFinite(panel.width) && panel.width > 20 ? panel.width : 100) - 3))
      let scroller
      let disposed = false
      // Auto-refresh always runs while the panel is visible: the component
      // lives and dies with the panel, so closing it stops the polling and no
      // refresh ever runs behind the viewer's back.
      let timer = null
      onCleanup(() => {
        disposed = true
        if (timer) clearTimeout(timer)
        timer = null
      })

      const scrollRows = (delta) => safe(() => scroller?.scrollBy(delta, "step"))
      const scrollPages = (delta) => safe(() => scroller?.scrollBy(delta, "viewport"))
      const scrollToTop = () => safe(() => { scroller.scrollTop = 0 })
      const scrollToBottom = () => safe(() => { scroller.scrollTop = scroller.scrollHeight })
      const close = () => safe(() => panel.close())

      const fetchRows = async () => {
        if (disposed) return
        if (timer) { clearTimeout(timer); timer = null }
        setBusy(true)
        try {
          const client = context.client.rpc(TimelineRpc)
          const res = await client.render({ sessionID: sid, width: width() })
          const out = res?.data ?? res
          if (!Array.isArray(out?.rows)) {
            throw new Error(typeof out?.error === "string" ? out.error : "no rows returned")
          }
          if (disposed) return
          setRows(out.rows)
          setStatus(`${out.tasks ?? 0} task${out.tasks === 1 ? "" : "s"}`
            + ` · ${new Date(out.generatedAt ?? Date.now()).toLocaleTimeString()}`
            + `${out.live ? " · live" : ""}`)
          dbg("fetch.ok", { sessionID: sid, width: width(), rows: out.rows.length, live: out.live })
          if (!disposed)
            timer = setTimeout(() => void fetchRows(), out.live ? REFRESH_MS : REFRESH_IDLE_MS)
        } catch (e) {
          dbg("fetch.err", { sessionID: sid, error: String(e?.message ?? e) })
          if (disposed) return
          setRows([{ text: `timeline failed: ${String(e?.message ?? e)}`, tone: "error" }])
          setStatus("error")
          // Keep watching through transient failures (plugin reloads, a
          // restarting service): they heal on the next tick.
          if (!disposed) timer = setTimeout(() => void fetchRows(), REFRESH_IDLE_MS)
        } finally {
          setBusy(false)
        }
      }

      // Host resize changes panel.width — re-fetch so the bar art refits the
      // new columns.
      createEffect(() => {
        const w = panel.width
        if (!Number.isFinite(w) || w <= 20) return
        const next = clampWidth(w - 3)
        if (Math.abs(next - width()) > 2) {
          dbg("resize", { from: width(), to: next })
          setWidth(next)
          void fetchRows()
        }
      })

      // Measure the scrollbox after mount and re-fetch at the real width so
      // the bars fit the panel exactly (a too-wide guess wraps the art).
      const measure = (attempt = 0) => {
        if (disposed) return
        const w = safe(() => scroller?.width)
        if (Number.isFinite(w) && w > 20) {
          const next = clampWidth(w)
          if (Math.abs(next - width()) > 2) {
            dbg("measure", { from: width(), to: next })
            setWidth(next)
            void fetchRows()
          }
          return
        }
        if (attempt < 3) setTimeout(() => measure(attempt + 1), 120 * (attempt + 1))
      }

      // Consecutive same-tone rows share one text renderable (fewer nodes,
      // identical colors).
      const grouped = () => {
        const out = []
        for (const row of rows() ?? []) {
          const last = out[out.length - 1]
          if (last && last.tone === row.tone) last.text += `\n${row.text}`
          else out.push({ tone: row.tone, text: row.text })
        }
        return out
      }

      // Keymap layers register from a mounted component (mcp-toggle/tui.js)
      // — and die with it, so these binds only exist while the panel owns
      // input.
      context.keymap.layer(() => ({
        mode: "global",
        priority: 20,
        commands: [
          { id: "tline.scroll.down", title: "Scroll timeline down", bind: "down", run: () => scrollRows(1) },
          { id: "tline.scroll.up", title: "Scroll timeline up", bind: "up", run: () => scrollRows(-1) },
          { id: "tline.scroll.page-down", title: "Page timeline down", bind: "pagedown", run: () => scrollPages(1) },
          { id: "tline.scroll.page-up", title: "Page timeline up", bind: "pageup", run: () => scrollPages(-1) },
          { id: "tline.scroll.home", title: "Timeline to top", bind: "home", run: scrollToTop },
          { id: "tline.scroll.end", title: "Timeline to bottom", bind: "end", run: scrollToBottom },
          { id: "tline.close", title: "Close timeline", bind: "escape", run: close },
        ],
      }))

      setTimeout(() => measure(), 0)
      void fetchRows()

      return h(
        "box",
        { flexDirection: "column", padding: 1 },
        h("text", { style: () => ({ fg: accent() }) }, "task timeline"),
        h("text", { style: () => ({ fg: muted() }) }, rule),
        // The timeline itself: plain monospace rows in a native scrollbox
        // (arrows, wheel, scrollbar) like /btw's window.
        h(
          "scrollbox",
          { ref: (r) => { scroller = r }, flexGrow: 1 },
          h(
            "box",
            { flexDirection: "column" },
            h(Show, {
              when: () => rows() != null,
              fallback: () => h("text", { style: () => ({ fg: muted() }) }, "computing timeline\u2026"),
            }, () =>
              grouped().map((group) =>
                h("text", { style: () => ({ fg: toneColor(group.tone) }) }, group.text)),
            ),
          ),
        ),
        h("text", { style: () => ({ fg: muted() }) }, rule),
        h(
          "text",
          { style: () => ({ fg: muted() }) },
          () => `up/down/pgup/pgdn${busy() ? " \u00b7 refreshing\u2026" : ""}`
            + " \u00b7 esc close"
            + (status() ? `  \u00b7  ${status()}` : ""),
        ),
      )
    }

    // The panel contribution: every panel invocation sees this slot, the
    // Show gate renders ours only (docs' session.panel pattern).
    cleanups.push(
      context.ui.slot({
        append: "session.panel",
        render: (panel) =>
          h(Show, { when: () => panel.name === PANEL_NAME }, () => h(TimelinePanel, { panel })),
      }),
    )

    // Commands register their keymap layer from a mounted component (layers
    // resolve the Keymap through Solid context, not setup() — mcp-toggle/tui.js).
    cleanups.push(
      context.ui.slot({
        append: "app",
        render: () => {
          context.keymap.layer(() => ({
            mode: "global",
            priority: 10,
            commands: [
              {
                id: "tline.open",
                title: "Task timeline",
                group: "Timeline",
                palette: true,
                slash: { name: "tline" },
                run: () => {
                  const api = safe(() => context.ui.panel)
                  if (typeof api?.open !== "function") {
                    context.ui.toast.show({ title: "timeline", message: "panel API unavailable \u2014 restart the TUI", variant: "error" })
                    return
                  }
                  // Opening outside a session returns false.
                  let ok
                  try {
                    ok = api.open(PANEL_NAME, { presentation: "fullscreen" })
                  } catch (e) {
                    dbg("panel.err", { error: String(e?.message ?? e) })
                    ok = false
                  }
                  if (ok === false) {
                    context.ui.toast.show({ title: "timeline", message: "No active session", variant: "error" })
                  }
                },
              },
            ],
          }))
          return null
        },
      }),
    )

    dbg("setup.ok")
    return () => {
      for (const fn of cleanups) {
        try {
          fn?.()
        } catch {}
      }
    }
  },
})
