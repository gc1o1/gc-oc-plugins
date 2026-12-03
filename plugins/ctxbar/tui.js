// ctxbar/tui.js — TUI half of the ctxbar plugin:
//
//   * a little colored bar (filled block characters) in the sidebar
//     (sidebar.content slot) — one cell per slice of the current context,
//     each category in its own color, with a compact caption
//     (`57.2k/200k · 28.6%`).  Clicking it (mouse-UP, buttons/tui.js click
//     mechanics) opens the full-screen detail view.
//   * the detail view (session.panel slot, name "ctxbar"): the /context-style
//     breakdown of the companion TUI (totals, window, colored bar + legend,
//     per-category table with ctx/win shares and part counts, generation
//     readout and honest footnotes — minus auto-compaction, which has no
//     native-TUI meaning here).
//   * /ctxbar (alias /ctx) + palette "Context composition" to open the view
//     without the mouse.
//
// Mirrors sess-stats/tui.js and timeline/tui.js throughout: rows are plain
// text renderables whose colored spans run inline (`style: { fg }` — the
// @opentui/solid setProperty silently drops other span props), the panel
// auto-refreshes while visible (2s while a request is in flight, 5s idle)
// and refits to the measured width so the bar never wraps.

import { appendFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Plugin } from "@opencode/plugin/tui"
import { jsx } from "@opentui/solid/jsx-runtime"
import { Show, createEffect, createSignal, onCleanup } from "solid-js"
import { BAR_WIDTH, CtxBarRpc, bucketLabel, clampBarWidth, clampHeight, clampWidth, toneHex } from "./shared.js"

// Breadcrumb trail (pinned-sessions idiom) — one TUI reload shows which
// stages ran and where they failed.
const LOG = join(tmpdir(), "opencode", "ctxbar.log")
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

// Session-panel selection name (plugin-prefixed so no other plugin claims it
// — see the session.panel docs).
const PANEL_NAME = "ctxbar"
const REFRESH_MS = 2000
// Idle sessions tick slower but keep watching: a new prompt opens the next
// request and should appear without a manual refresh.
const REFRESH_IDLE_MS = 5000

export default Plugin.define({
  id: "ctxbar",
  async setup(context) {
    dbg("setup.enter")
    if (context.options?.enabled === false) return

    const cleanups = []

    function toast(message, variant = "error") {
      safe(() => context.ui.toast.show({ title: "ctxbar", message, variant }))
    }

    function openPanel() {
      const api = safe(() => context.ui.panel)
      if (typeof api?.open !== "function") {
        toast("panel API unavailable — restart the TUI")
        return
      }
      let ok
      try {
        // Opening outside a session returns false.
        ok = api.open(PANEL_NAME, { presentation: "fullscreen" })
      } catch (e) {
        dbg("panel.err", { error: String(e?.message ?? e) })
        ok = false
      }
      if (ok === false) toast("No active session")
    }

    // Fire a beat after the bar's mouse-UP (buttons/tui.js click mechanics):
    // a dialog/panel opened while the activating click is still in flight can
    // catch that click's release — 50ms lands past it.  The 250ms debounce
    // swallows the second release of a double-click so one physical intent
    // opens once.
    let lastFireAt = 0
    function fire() {
      const now = Date.now()
      if (now - lastFireAt < 250) {
        dbg("fire.debounced")
        return
      }
      lastFireAt = now
      setTimeout(() => openPanel(), 50)
    }

    // Row tones -> colors: bucket tones are stable ids mapped by the shared
    // palette; display tones take theme colors.
    function toneColor(tone) {
      const t = context.theme
      const fallback = t?.text?.base
      const map = {
        title: t?.hue?.accent?.[200] ?? fallback,
        value: fallback,
        base: fallback,
        muted: t?.text?.muted ?? fallback,
        ok: t?.text?.feedback?.success?.base ?? fallback,
        warn: t?.text?.feedback?.warning?.base ?? fallback,
        error: t?.text?.feedback?.error?.base ?? fallback,
      }
      if (Object.prototype.hasOwnProperty.call(map, tone)) return map[tone] ?? fallback
      return toneHex(tone) ?? fallback
    }

    // The tone palette is fixed bright hex, so it has no theme-provided "on"
    // text colour.  Pick ink by luminance instead: black or white, whichever
    // reads on the segment the caption is currently painted with.
    function inkOn(color) {
      const m = /^#([0-9a-f]{6})$/i.exec(String(color ?? ""))
      if (!m) return context.theme?.background?.base ?? "#000000"
      const n = parseInt(m[1], 16)
      const luma = 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)
      return luma > 128 ? "#000000" : "#ffffff"
    }

    // One text renderable per row; its colored spans make each run pick up
    // its category's color inline (sess-stats rendering contract).
    const rowSpans = (row) => (row.parts ?? []).map((p) =>
      h("span", { style: { fg: toneColor(p.tone) } }, String(p.text ?? "")))

    async function fetchRender(sessionID, width, topN, extra) {
      const client = context.client.rpc(CtxBarRpc)
      const res = await client.render({
        sessionID,
        width,
        ...(topN ? { topN } : {}),
        ...(extra ?? {}),
      })
      const out = res?.data ?? res
      if (!Array.isArray(out?.rows)) {
        throw new Error(typeof out?.error === "string" ? out.error : "no rows returned")
      }
      return out
    }

    // ---- the sidebar bar ---------------------------------------------------
    const SidebarBar = (props) => {
      const theme = () => context.theme
      const muted = () => theme().text?.muted ?? theme().text.base
      const [bar, setBar] = createSignal([])
      const [caption, setCaption] = createSignal("ctx …")
      const [hovered, setHovered] = createSignal(false)
      // Segment hover: the bar's runs carry meta {id, hint}; trackBar adds the
      // run's tone, so while the mouse is over a colour its hint replaces the
      // total-context caption and the caption takes that colour as its bg.
      const [hoverInfo, setHoverInfo] = createSignal(null)
      const [width, setWidth] = createSignal(BAR_WIDTH)
      let box
      let disposed = false
      let timer = null
      onCleanup(() => {
        disposed = true
        if (timer) clearTimeout(timer)
        timer = null
      })

      // The slot's session: the sidebar.content render input (the host spells
      // it sessionID, older builds session_id), falling back to the routed
      // session (pinned-sessions idiom).
      const sid = () =>
        props?.slotProps?.sessionID ??
        props?.slotProps?.session_id ??
        safe(() => {
          const route = context.ui.router.current()
          return route?.type === "session" ? route.sessionID ?? route.params?.sessionID : undefined
        })

      // Idle backoff (2026-10-14 perf pass): an idle session's bar does not
      // change between fetches — stretch the idle cadence 5s → 10s → 15s and
      // snap back to the live cadence the moment a task streams again.
      const IDLE_MAX_MS = 15_000
      let idleSteps = 0
      const nextDelay = (live) => {
        if (live) {
          idleSteps = 0
          return REFRESH_MS
        }
        const delay = Math.min(REFRESH_IDLE_MS * 2 ** idleSteps, IDLE_MAX_MS)
        idleSteps = Math.min(idleSteps + 1, 3)
        return delay
      }

      const fetchBar = async () => {
        if (disposed) return
        if (timer) { clearTimeout(timer); timer = null }
        const sessionID = sid()
        if (!sessionID) {
          setBar([])
          setCaption("ctx —")
          timer = setTimeout(() => void fetchBar(), REFRESH_IDLE_MS)
          return
        }
        try {
          const out = await fetchRender(sessionID, width())
          if (disposed) return
          setBar(Array.isArray(out.bar) ? out.bar : [])
          setCaption(out.caption ? `ctx ${out.caption}` : "ctx —")
          dbg("bar.ok", { sessionID, width: width(), runs: (out.bar ?? []).length, caption: out.caption })
          timer = setTimeout(() => void fetchBar(), nextDelay(out.live))
        } catch (e) {
          dbg("bar.err", { sessionID, error: String(e?.message ?? e) })
          if (disposed) return
          setBar([])
          setCaption("ctx ?")
          timer = setTimeout(() => void fetchBar(), REFRESH_IDLE_MS)
        }
      }

      // Measure the sidebar column after mount and refit the bar to it (a
      // too-wide bar wraps mid-art).
      const measure = (attempt = 0) => {
        if (disposed) return
        const w = safe(() => box?.width)
        if (Number.isFinite(w) && w > 0) {
          const next = clampBarWidth(w)
          if (next !== width()) {
            dbg("bar.measure", { width: next })
            setWidth(next)
            void fetchBar()
          }
          return
        }
        if (attempt < 3) setTimeout(() => measure(attempt + 1), 120 * (attempt + 1))
      }

      // Re-fetch on session switches even when the host does not re-render
      // the slot reactively.
      createEffect(() => {
        void sid()
        void fetchBar()
      })
      setTimeout(() => measure(), 0)

      // Segment hit-testing, same contract as the histogram's (sess-stats'
      // trackHover): the mouse's absolute column minus the bar row's x
      // indexes the bar's runs directly.
      let barText
      const trackBar = (event) => {
        let left
        try { left = barText?.x } catch { left = undefined }
        if (!Number.isFinite(event?.x) || !Number.isFinite(left)) {
          setHoverInfo(null)
          return
        }
        const column = Math.floor(event.x - left)
        let at = 0
        let hit = null
        for (const run of bar()) {
          const len = String(run.text ?? "").length
          if (column >= at && column < at + len) {
            // Carry the run's tone so the caption can adopt its colour.
            hit = run.meta ? { ...run.meta, tone: run.tone } : null
            break
          }
          at += len
        }
        setHoverInfo(hit)
      }

      return h(
        "box",
        { ref: (r) => { box = r }, flexDirection: "column" },
        h(
          "text",
          {
            ref: (r) => { barText = r },
            onMouseOver: (event) => { setHovered(true); trackBar(event) },
            onMouseMove: trackBar,
            onMouseOut: () => { setHovered((prev) => (prev ? false : prev)); setHoverInfo(null) },
            onMouseUp: () => fire(),
          },
          () => (bar().length
            ? bar().map((run) => h("span", { style: { fg: toneColor(run.tone) } }, String(run.text ?? "")))
            // Plain solid blocks — the regular box character (█, like a block
            // cursor).  Shade glyphs (░▒▓) fall back to other fonts in some
            // terminals and render at the wrong height.
            : [h("span", { style: { fg: muted() } }, "█".repeat(width()))]),
        ),
        h(
          "text",
          {
            onMouseOver: () => setHovered(true),
            onMouseOut: () => setHovered((prev) => (prev ? false : prev)),
            onMouseUp: () => fire(),
            fg: () => {
              if (!hovered()) return muted()
              // On a segment the caption sits on that segment's own colour,
              // where the theme's on-primary text can wash out.
              const tone = hoverInfo()?.tone
              return tone
                ? inkOn(toneColor(tone))
                : theme().text?.action?.primary?.focused ?? theme().text.base
            },
            // Off draws NO background and inherits the sidebar's.  It must
            // still write an EXPLICIT value: the style record patches per key
            // and skips undefined — an omitted/undefined bg sticks forever
            // (sticky hover chip).  "transparent" parses to RGBA(0,0,0,0),
            // the same as a text renderable's default bg.
            //
            // Hovering a bar segment paints the caption with that segment's
            // colour, so the hint reads as a legend for the bar; hovering the
            // caption alone keeps the theme's action pill.
            bg: () => {
              if (!hovered()) return "transparent"
              const tone = hoverInfo()?.tone
              return tone
                ? toneColor(tone)
                : theme().background?.action?.primary?.focused ?? theme().background?.raised?.high
            },
            attributes: () => (hovered() ? 1 : 0),
          },
          // While a bar segment is hovered its share replaces the total.
          () => (hoverInfo() ? `${hoverInfo().hint}\u00A0` : `${caption()}\u00A0`),
        ),
      )
    }

    // ---- the detail panel --------------------------------------------------
    // `panel` is the session.panel slot input: reactive name / sessionID /
    // width / height / presentation / focused plus focus / close.
    const DetailPanel = (props) => {
      const panel = props.panel
      const sid = panel.sessionID
      const theme = () => context.theme
      const muted = () => theme().text.muted ?? theme().text.base
      const [rows, setRows] = createSignal(null) // null while first-loading
      const [busy, setBusy] = createSignal(false)
      const [status, setStatus] = createSignal("")
      // First size guess: the host-reported panel size minus the footer line
      // and the scrollbar column; the scrollbox measurement below replaces it
      // right after mount.
      const [width, setWidth] = createSignal(
        clampWidth((Number.isFinite(panel.width) && panel.width > 20 ? panel.width : 100) - 1))
      // The scrollbox viewport height: the history histogram fills the rest
      // of the view's last screen (shared.js renderDetailRows).
      const [height, setHeight] = createSignal(
        clampHeight(Number.isFinite(panel.height) && panel.height > 10 ? panel.height - 1 : undefined))
      // Histogram zoom (shared.js zoomFrom, the /sstats contract): level 0
      // shows every request back to #1, each right arrow — or wheel-up over
      // the chart — halves the window onto the recent requests, each left
      // arrow (wheel-down) walks it back.
      const [zoom, setZoom] = createSignal(0)
      // Clicked histogram category (bucket id) pinned to the bottom band of
      // the stacks — click the same color again to release it.
      const [pin, setPin] = createSignal("")
      // Histogram hover readout: chart runs carry part.meta {id, hint}; the
      // footer shows the hint of the run under the mouse.
      const [hover, setHover] = createSignal(null)

      // One text renderable per row with hover hit-testing — sess-stats'
      // trackHover contract: event.x is the cursor's absolute column and
      // text.x the row's, so the difference indexes the row's runs directly.
      const renderRow = (row) => {
        let text
        const hitAt = (event) => {
          let left
          try { left = text?.x } catch { left = undefined }
          if (!Number.isFinite(event?.x) || !Number.isFinite(left)) return null
          const column = Math.floor(event.x - left)
          let at = 0
          for (const p of row.parts ?? []) {
            const len = String(p.text ?? "").length
            if (column >= at && column < at + len) return p.meta ?? null
            at += len
          }
          return null
        }
        const trackHover = (event) => setHover(hitAt(event))
        // Click a color to pin its category to the bottom band of the
        // histogram stacks (the run's meta.id is its bucket id); clicking the
        // same color again releases it.  Task marks are not categories.
        const trackPin = (event) => {
          const hit = hitAt(event)
          const id = hit && typeof hit.id === "string" ? hit.id : ""
          if (!id || id === "task") return
          setPin((prev) => (prev === id ? "" : id))
          void fetchRows()
        }
        return h(
          "text",
          {
            ref: (r) => { text = r },
            onMouseOver: trackHover,
            onMouseMove: trackHover,
            onMouseOut: () => setHover(null),
            onMouseUp: trackPin,
            // The history block is the zoom surface (shared.js marks its rows
            // history:true); every other row keeps the scrollbox's native
            // wheel scrolling.
            onMouseScroll: row.history === true ? wheelZoom : undefined,
          },
          ...rowSpans(row),
        )
      }
      let scroller
      let disposed = false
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
      const zoomBy = (delta) => {
        const next = Math.max(0, Math.min(8, zoom() + delta))
        if (next === zoom()) return
        setZoom(next)
        void fetchRows()
      }
      // Wheel over the histogram mirrors the arrow keys (up = in, down = out).
      const wheelZoom = (event) => {
        const dir = event?.scroll?.direction ??
          (event?.button === 4 ? "up" : event?.button === 5 ? "down" : null)
        if (dir !== "up" && dir !== "down") return
        event?.stopPropagation?.()
        zoomBy(dir === "up" ? 1 : -1)
      }

      const fetchRows = async () => {
        if (disposed) return
        if (timer) { clearTimeout(timer); timer = null }
        setBusy(true)
        try {
          const out = await fetchRender(sid, width(), undefined, {
            height: height(), zoom: zoom(), pin: pin() || undefined,
          })
          if (disposed) return
          setRows(out.rows)
          setStatus((out.status ?? "")
            + (zoom() ? ` \u00b7 zoom \u00d7${2 ** zoom()}` : "")
            + (pin() ? ` \u00b7 pin ${bucketLabel(pin())}` : ""))
          dbg("detail.ok", {
            sessionID: sid, width: width(), height: height(), zoom: zoom(), pin: pin() || null,
            rows: out.rows.length, live: out.live,
          })
          if (!disposed)
            timer = setTimeout(() => void fetchRows(), out.live ? REFRESH_MS : REFRESH_IDLE_MS)
        } catch (e) {
          dbg("detail.err", { sessionID: sid, error: String(e?.message ?? e) })
          if (disposed) return
          setRows([{ parts: [{ text: `context breakdown failed: ${String(e?.message ?? e)}`, tone: "error" }] }])
          setStatus("error")
          // Keep watching through transient failures (plugin reloads, a
          // restarting service): they heal on the next tick.
          if (!disposed) timer = setTimeout(() => void fetchRows(), REFRESH_IDLE_MS)
        } finally {
          setBusy(false)
        }
      }

      // Host resize changes panel.width / panel.height — re-fetch so the
      // rows and histogram refit the new geometry.
      createEffect(() => {
        const pw = panel.width
        const ph = panel.height
        let dirty = false
        if (Number.isFinite(pw) && pw > 20) {
          const next = clampWidth(pw - 1)
          if (Math.abs(next - width()) > 2) { setWidth(next); dirty = true }
        }
        if (Number.isFinite(ph) && ph > 10) {
          const next = clampHeight(ph - 1)
          if (Math.abs(next - height()) > 1) { setHeight(next); dirty = true }
        }
        if (dirty) {
          dbg("resize", { width: width(), height: height() })
          void fetchRows()
        }
      })

      // Measure the scrollbox after mount and re-fetch at the real size so
      // the rows fit exactly (a too-wide guess wraps the art) and the
      // histogram fills the real height.  Reserve the scrollbar column.
      const measure = (attempt = 0) => {
        if (disposed) return
        const w = safe(() => scroller?.width)
        const hgt = safe(() => scroller?.height)
        const nextW = Number.isFinite(w) && w > 20 ? clampWidth(w - 1) : null
        const nextH = Number.isFinite(hgt) && hgt > 10 ? clampHeight(hgt) : null
        if (nextW != null && nextH != null) {
          const dirty = Math.abs(nextW - width()) > 2 || Math.abs(nextH - height()) > 1
          if (dirty) {
            dbg("measure", { width: nextW, height: nextH })
            setWidth(nextW)
            setHeight(nextH)
            void fetchRows()
          }
          return
        }
        if (attempt < 3) setTimeout(() => measure(attempt + 1), 120 * (attempt + 1))
      }

      // Keymap layers register from a mounted component and die with it
      // (mcp-toggle/tui.js) — these binds only exist while the panel owns
      // input.
      context.keymap.layer(() => ({
        mode: "global",
        priority: 20,
        commands: [
          { id: "ctxbar.scroll.down", title: "Scroll context view down", bind: "down", run: () => scrollRows(1) },
          { id: "ctxbar.scroll.up", title: "Scroll context view up", bind: "up", run: () => scrollRows(-1) },
          { id: "ctxbar.scroll.page-down", title: "Page context view down", bind: "pagedown", run: () => scrollPages(1) },
          { id: "ctxbar.scroll.page-up", title: "Page context view up", bind: "pageup", run: () => scrollPages(-1) },
          { id: "ctxbar.scroll.home", title: "Context view to top", bind: "home", run: scrollToTop },
          { id: "ctxbar.scroll.end", title: "Context view to bottom", bind: "end", run: scrollToBottom },
          {
            // Zoom in = slide the histogram's x axis onto the recent requests
            // (shared.js zoomFrom, the /sstats contract); a refetch redraws it.
            id: "ctxbar.zoom.in", title: "Zoom context history to recent requests", bind: "right",
            run: () => zoomBy(1),
          },
          {
            id: "ctxbar.zoom.out", title: "Zoom context history out to request #1", bind: "left",
            run: () => zoomBy(-1),
          },
          { id: "ctxbar.close", title: "Close context view", bind: "escape", run: close },
        ],
      }))

      setTimeout(() => measure(), 0)
      void fetchRows()

      return h(
        "box",
        { flexDirection: "column" },
        h(
          "scrollbox",
          { ref: (r) => { scroller = r }, flexGrow: 1 },
          h(
            "box",
            { flexDirection: "column" },
            h(Show, {
              when: () => rows() != null,
              fallback: () => h("text", { style: () => ({ fg: muted() }) }, "computing context composition\u2026"),
            }, () => (rows() ?? []).map(renderRow)),
          ),
        ),
        h(
          "text",
          { style: () => ({ fg: muted() }) },
          // The histogram hover readout first: what the color under the
          // mouse means, at the bottom as asked.
          () => `${hover() ? hover().hint + "  \u00b7  " : ""}`
            + `${busy() ? "refreshing\u2026 \u00b7 " : ""}`
            + "up/down scroll \u00b7 left/right or wheel zoom \u00b7 esc close"
            + (status() ? `  \u00b7  ${status()}` : ""),
        ),
      )
    }

    // ---- slots -------------------------------------------------------------
    try {
      const off = context.ui.slot({
        append: "sidebar.content",
        render: (slotProps) => h(SidebarBar, { slotProps }),
      })
      if (typeof off === "function") cleanups.push(off)
      dbg("slot.ok", { name: "sidebar.content" })
    } catch (e) {
      dbg("slot.err", { name: "sidebar.content", error: String(e) })
    }

    // The panel contribution: every panel invocation sees this slot, the
    // Show gate renders ours only (docs' session.panel pattern).
    cleanups.push(
      context.ui.slot({
        append: "session.panel",
        render: (panel) =>
          h(Show, { when: () => panel.name === PANEL_NAME }, () => h(DetailPanel, { panel })),
      }),
    )

    // The slash/palette command registers from a mounted component (layers
    // resolve the Keymap through Solid context, not setup() — sess-stats).
    cleanups.push(
      context.ui.slot({
        append: "app",
        render: () => {
          context.keymap.layer(() => ({
            mode: "global",
            priority: 10,
            commands: [
              {
                id: "ctxbar.open",
                title: "Context composition",
                group: "Stats",
                palette: true,
                slash: { name: "ctxbar", aliases: ["ctx"] },
                run: () => openPanel(),
              },
            ],
          }))
          return null
        },
      }),
    )

    dbg("setup.done")
    return () => {
      for (const off of cleanups) {
        try {
          off()
        } catch {}
      }
    }
  },
})
