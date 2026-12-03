// sess-stats/tui.js — TUI half: five request/task plots (including duration).
// histograms in a full-screen session panel (session.panel slot; the host
// owns sizing and presentation)
// plus a text-free mini in the sidebar (sidebar.content slot): per-request
// cost, context, tokens/sec, cache rate and duration over the recent
// requests.  Each plot carries its own style: TWO braille rows tall by
// default for "bar" (bar height = coarse level, cell background = fine
// level), or ONE row of solid value-colored blocks for "heat" — clicking the
// block opens the full panel;
// Double-LEFT-clicking the mini or a full-screen chart body flips the x axis
// between requests and tasks (the menu's shared x-axis knob, persisted);
// /sstats-mini opens the display menu: every display knob, organized as
// Shared (both views), Sidebar-only and a detail page per plot (style,
// height, glyphs, shading — the fine per-plot overrides), plus a confirmed
// reset-all.  Settings are stored in options.json and SHARED by the sidebar
// and the full screen so both views render uniformly from one set, the
// sidebar as the live preview.  A hover-tip
// row sits under the plots, reserved and blank until hover (or the idle
// cost readout) so it never flickers the block.
//
// Triggers:
//   /sstats       (also palette "Session stats") — fetch the session's
//                  per-request statistics over the "sstats" RPC and show
//                  them in a native scrollbox panel: cumulative-cost,
//                  context-window, tokens/sec and cache-hit-rate histograms
//                  as a function of request number, all four evenly tall on
//                  ONE screen (wheel + scrollbar included), every bar
//                  colored by the model that served the request (legend on
//                  top).  Each plot's title is a "[+]" button — a click, or
//                  keys 1-5 (0 restores) — that maximizes it over the
//                  whole screen.  Left/right zoom the x axes: out back to
//                  request #1 / in on the recent ones.
//   /sstats-mini  (also palette "Mini display options") — open the display
//                  menu at its root: Shared, Sidebar, Plots (per-plot
//                  style/height/glyphs/shading) and Reset all (confirmed);
//                  saved to options.json.
//
// Mirrors timeline/tui.js throughout: panels render at full terminal
// width/height (dialogs cap at 116 columns), the panel auto-refreshes while
// it is visible (every 2s while a task is in flight, 5s idle), and the chart
// rows are plain text clipped to the measured panel width so the bars never
// wrap mid-art.  Each
// row's colored spans run inside one text renderable, so per-model colors
// cost no extra layout.  The charts refit to the measured panel HEIGHT too —
// height is one SCREEN: all four histograms share it as evenly tall blocks
// (one maximized plot takes it whole), so nothing pages and no plot comes
// out taller than its siblings.
// Unlike timeline the layout is zero-chrome — no padding, title or rule
// rows: every line but the footer goes to the histograms.

import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { Plugin } from "@opencode/plugin/tui"
import { jsx } from "@opentui/solid/jsx-runtime"
import { Show, createEffect, createSignal, onCleanup } from "solid-js"
import { renderReport, scanReport } from "./report.js"
import { createMenuState, menuFrame, menuReduce } from "./settings-menu.js"
import { attributionCache, backgroundScanner, boundedPanelCall, latestRunner, PANEL_CHROME_ROWS, panelCostStatus, panelFooter, panelPresentation, renderLocalPanel,
  renderWithAttribution, selectRemotePanel, startServerFallback, unavailablePanel } from "./attribution.js"
import {
  HEAT_LEVELS,
  MINI_GLYPHS,
  StatsRpc,
  clampHeight,
  clampMiniWidth,
  clampWidth,
  clickHandlers,
  fetchEpoch,
  loadOptions,
  logPath,
  menuLaunch,
  miniHoverText,
  miniOptions,
  requestBaseFor,
  requestBaseIndex,
  requestNumbers,
  resolveMenuOrigin,
  saveOptions,
  toggleSidebarOpen,
  toggleXAxis,
} from "./shared.js"

// Breadcrumb trail (pinned-sessions idiom) — one TUI reload shows which
// stages ran and where they failed.
const LOG = logPath()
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

// Row tones -> theme colors: titles accent, chart fallbacks warning /
// info / accent, axes muted (the timeline palette).  "m:N" tones are
// model palette slots (shared.js modelTone): eight distinct colors,
// cycling — theme colors first, then fixed ANSI hues — so a model
// switch shows up as a color change across the bars' history.
const modelColor = (t, slot, o) => {
  // Fixed hues backstop every slot: a missing theme entry (e.g.
  // text.feedback.info) must never collapse two models into one
  // fallback color — the whole point is model-distinct bars.
  const fixed = ["#ffaf5f", "#5fff87", "#ffff5f", "#ff5f5f", "#5fafff", "#00d7ff", "#ff87d7", "#af87ff"]
  const palette = [
    t.hue?.accent?.[200],
    t.text?.feedback?.success?.base,
    t.text?.feedback?.warning?.base,
    t.text?.feedback?.error?.base,
    t.text?.feedback?.info?.base,
    fixed[5], // cyan
    fixed[6], // pink
    fixed[7], // violet
  ]
  const i = Math.abs(slot) % 8
  // The menu's "model palette" knob: "fixed" uses ONLY the eight
  // predetermined hues above — theme-independent, so two models can never
  // land on one washed-out theme color.  "theme" keeps the mix above.
  if (o?.modelPalette === "fixed") return fixed[i]
  return palette[i] ?? fixed[i]
}
// Value shades ("h:N" tones, shared.js heatTone): the mini cell BACKGROUND.
// Default ramp: a cold -> hot hue travel (blue -> green -> red) at CONSTANT
// perceived luminance — every level is equally bright and only the hue
// moves, so magnitude reads through the bar height and the hue's position
// on the ramp, never through brightness.  The /sstats-mini menu swaps the
// ramp (blue->magenta->red, one hue per plot, a single hue), the brightness
// policy (constant vs rising with the value) and the level (luma: 0.15
// dark .. 0.8 punchy), or turns the background into grayscale shades /
// nothing at all (background "gray" / "none").  Colored ramps gray-shift
// around the target luma (an additive shift keeps the chroma vector —
// hence the hue — exactly and pins luma; the vector scales down just
// enough to stay in gamut).  Cached per level + settings.
const HEAT_STOPS = {
  coldhot: [[22, 45, 120], [40, 170, 80], [245, 78, 52]],
  magenta: [[22, 45, 120], [150, 60, 180], [245, 78, 52]],
}
const PLOT_HUES = [[70, 130, 220], [52, 168, 110], [230, 90, 60], [150, 80, 200], [210, 150, 40]]
const SINGLE_HUE = [58, 124, 214]
// The settings the bare "h:" mapping (panel legend swatches) uses: the
// menu's defaults.
const MINI_COLOR_DEFAULTS = miniOptions()
const BAR_FG = "#0d0d0d"
const HEAT_CACHE = new Map()
const heatColor = (level, o = MINI_COLOR_DEFAULTS, plot = 0) => {
  const i = Math.max(0, Math.min(HEAT_LEVELS - 1, Math.round(Number(level) || 0)))
  const bg = o?.background ?? "hue"
  const ramp = o?.ramp ?? "coldhot"
  const brightness = o?.brightness ?? "constant"
  const lumaT = Math.min(0.8, Math.max(0.15, Number(o?.luma) || 0.5))
  const key = `${i}|${bg}|${ramp}|${brightness}|${lumaT}|${plot}`
  const hit = HEAT_CACHE.get(key)
  if (hit) return hit
  const t = i / (HEAT_LEVELS - 1)
  let hex
  if (bg === "gray") {
    // Grayscale: lightness alone encodes the value (dark -> light).
    const g = Math.min(255, Math.round(255 * lumaT * (0.5 + t)))
    hex = `#${[g, g, g].map((v) => v.toString(16).padStart(2, "0")).join("")}`
  } else {
    let hue
    let target // perceived-luminance target, 0..1
    const rising = () => Math.min(0.95, lumaT * (0.1 + 1.6 * t))
    if (ramp === "perplot") {
      hue = PLOT_HUES[plot % PLOT_HUES.length]
      target = rising()
    } else if (ramp === "single") {
      hue = SINGLE_HUE
      target = rising()
    } else {
      const stops = HEAT_STOPS[ramp] ?? HEAT_STOPS.coldhot
      const [a, b, f] = t < 0.5
        ? [stops[0], stops[1], t * 2]
        : [stops[1], stops[2], (t - 0.5) * 2]
      hue = a.map((v, k) => v + (b[k] - v) * f)
      target = brightness === "rising" ? rising() : lumaT
    }
    const gray = target * 255
    const luma = 0.2126 * hue[0] + 0.7152 * hue[1] + 0.0722 * hue[2]
    const chroma = hue.map((v) => v - luma)
    let s = 1
    for (const c of chroma) {
      if (c > 0) s = Math.min(s, (255 - gray) / c)
      else if (c < 0) s = Math.min(s, gray / -c)
    }
    hex = "#" + chroma.map((c) => Math.max(0, Math.min(255, Math.round(gray + c * s))))
      .map((v) => v.toString(16).padStart(2, "0")).join("")
  }
  HEAT_CACHE.set(key, hex)
  return hex
}
const toneColor = (t, tone, o) => {
  const fallback = t.text?.base
  if (typeof tone === "string" && tone.startsWith("m:"))
    return modelColor(t, Number(tone.slice(2)), o) ?? fallback
  if (typeof tone === "string" && tone.startsWith("h:"))
    return heatColor(Number(tone.slice(2)))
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

// Mini cell colors: the part's `shade` ("h:N" value shade) paints the cell
// BACKGROUND (the menu's ramp / grayscale / none) and its `tone` the
// braille dots' foreground — "m:N" is the MODEL palette (shared.js
// modelTone: the model switch history along every BAR plot), "base" the
// uniform bar tint (menu "bar color (no model)"): near-black by default,
// and "v:N" the value itself as the foreground of a heat row's solid block
// (heatColor with the same ramp/brightness/luma; the background setting is
// irrelevant there, so it still works with background "none").
// "muted" padding keeps the plain foreground mapping (no background of its
// own).
const miniToneStyle = (t, part, o, plot) => {
  if (typeof part.tone === "string" && part.tone.startsWith("v:"))
    return { fg: heatColor(Number(part.tone.slice(2)), o, plot) }
  const fg = typeof part.tone === "string" && part.tone.startsWith("m:")
    ? toneColor(t, part.tone, o)
    : part.tone === "base"
      ? (o?.barTint === "theme" ? t.text?.base : BAR_FG)
      : toneColor(t, part.tone) // "muted" + the panel's named tones pass through
  const shade = o?.background !== "none" && typeof part.shade === "string" && part.shade.startsWith("h:")
    ? heatColor(Number(part.shade.slice(2)), o, plot)
    : undefined
  return shade ? { fg, bg: shade } : { fg }
}

// One text renderable per row; its colored spans (the shared.js row
// `parts`) make each column run pick up its model's color inline, so a
// bar's color is its request's model.  Spans MUST take their colors as
// `style: { fg, bg }` — @opentui/solid's setProperty silently drops every
// other prop on text-node renderables (only "style" and "href" land),
// so a bare `fg:` renders in the default color.  toneStyle maps a part
// to that {fg[, bg]} (the mini paints heat backgrounds per cell).
// Optional `handlers` (mouse bindings) land on the text renderable itself.
// Optional styleOf decorates every span, including blank columns, without
// replacing the tone's fg/bg.
const rowRenderable = (row, toneStyle, handlers, styleOf) =>
  h("text", handlers ?? {},
    ...(Array.isArray(row.parts) && row.parts.length
      ? row.parts
      : [{ text: row.text, tone: row.tone }]
     ).map((part) => h("span", {
       style: () => ({ ...styleOf?.(), ...toneStyle(part) }),
     }, String(part.text ?? ""))))

// Session-panel selection name (shared value, plugin-prefixed so no other
// plugin claims it — see the session.panel docs).
const PANEL_NAME = "sstats"
// Double-click window for the shared axis-flip gesture: a double-left-click
// on a full-screen chart body (the sidebar mini plots are inert).
const DOUBLE_CLICK_MS = 300
const leftClick = (event) =>
  event?.button === 0 || event?.button === "left" || event?.left === true
const rightClick = (event) =>
  event?.button === 2 || event?.button === "right" || event?.right === true
const REFRESH_MS = 2000
// Idle sessions tick slower but keep watching: a new prompt opens the next
// request and should appear without a manual refresh.
const REFRESH_IDLE_MS = 5000

export default Plugin.define({
  id: "sess-stats",
  async setup(context) {
    dbg("setup.enter")
    if (context.options?.enabled === false) return

    const cleanups = []
    // One explicitly refreshed snapshot per connected client; never poll the DB.
    let reportCache = null

    // The display options (options.json; the /sstats-mini menu edits them
    // and every consumer — the sidebar mini, the panel, the menu rows —
    // reads through this signal).
    const [miniOpts, setMiniOpts] = createSignal(loadOptions())

    // A double-LEFT-click on a full-screen chart body flips the shared
    // x-axis knob between requests and tasks — persisted like a menu change,
    // so the open panel and the mini redraw together.
    function toggleAxis() {
      const next = toggleXAxis(miniOpts())
      saveOptions(next)
      setMiniOpts(next)
      dbg("opts.xAxis", { xAxis: next.xAxis })
    }

    function toast(message, variant = "error") {
      safe(() => context.ui.toast.show({ title: "sess-stats", message, variant }))
    }

    function openPanel() {
      const api = safe(() => context.ui.panel)
      if (typeof api?.open !== "function") {
        toast("panel API unavailable \u2014 restart the TUI")
        return false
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
      return ok !== false
    }

    // The mini display menu (the sidebar `config` chip or /sstats-mini) rides
    // the same panel machinery: it opens the panel with the menu as its
    // content.  wantMenu selects the menu content; the launch latch records
    // that the menu was opened from OUTSIDE the panel, so closing it at the
    // root exits the panel instead of revealing charts the viewer never asked
    // for.  Both are consumed by the panel mount (resolveMenuOrigin).
    let wantMenu = false
    const launch = menuLaunch()
    function openMiniMenu() {
      wantMenu = true
      launch.external()
      // A missing panel API or no active session fails the open: dropping the
      // menu content flag and the pending external origin keeps the next
      // plain /sstats open internal.
      if (openPanel() !== true) {
        wantMenu = false
        launch.clear()
      }
    }

    // ---- the statistics panel ----------------------------------------------
    // `panel` is the session.panel slot input: reactive name / sessionID /
    // width / presentation / focused plus focus / close.
    const StatsPanel = (props) => {
      const panel = props.panel
      const collect = attributionCache(context.client)
      const theme = () => context.theme
      const muted = () => theme().text.muted ?? theme().text.base
      const [rows, setRows] = createSignal(null) // null while first-loading
      const [, setBusy] = createSignal(false)
      const [status, setStatus] = createSignal("")
      const [notices, setNotices] = createSignal(Array(8).fill(" "))
      // First size guess: the host-reported panel size minus the one
      // footer line and the scrollbar column (the layout is zero-chrome
      // otherwise — every other line goes to the charts).  The scrollbox
      // measurement below replaces it right after mount.
      const [width, setWidth] = createSignal(
        clampWidth((Number.isFinite(panel.width) && panel.width > 20 ? panel.width : 100) - 1))
      const [height, setHeight] = createSignal(
        clampHeight(Number.isFinite(panel.height) && panel.height > 10 ? panel.height - PANEL_CHROME_ROWS : undefined))
      let scroller
      let disposed = false
      // Auto-refresh always runs while the panel is visible: the component
      // lives and dies with the panel, so closing it stops the polling and no
      // refresh ever runs behind the viewer's back.
      // Arrow-key and wheel x-axis zoom (shared.js zoomFrom): level 0 shows
      // the whole session back to request #1, each step in halves the window
      // onto the recent requests, each step out walks it back.
      const [zoom, setZoom] = createSignal(0)
      // The panel footer is reserved for status and warnings only: a
      // transient axis note here read as flashing text, so axis flips have
      // no footnote (the mini keeps its own tip row).
      // The "[+]" maximize button (or keys 1-5 / 0): the focused plot takes
      // the whole screen, -1 shows all plots.  Panel state only — the display
      // menu's options.json is not touched.
      const [focus, setFocus] = createSignal(-1)
      const [reportView, setReportView] = createSignal(false)
      const [reportRows, setReportRows] = createSignal([])
      const [reportData, setReportData] = createSignal(null)
      const [reportSort, setReportSort] = createSignal({ column: "model", descending: false })
      const [reportStatus, setReportStatus] = createSignal("")
      let scanController = null
      let timer = null
      let activeRoot = panel.sessionID
      // Parent IDs verified by the last server panel. Reusing them makes the
      // first local paint of a refresh identical to the reconciled one, so the
      // cost chart does not flash between main-only and stacked bars.
      let lastIDs = null
      // The last server panel's first request id: the remote fallback's
      // numbering is anchored through the same full-history base as the mini.
      let lastFirstRequestID = null
      let lastNumbers = null
      let remoteNumbering = false
      const scanner = backgroundScanner(collect, (id) => {
        if (!disposed && !reportView() && id === panel.sessionID) fetchRows()
      })
      onCleanup(() => {
        scanController?.abort()
        scanner.stop()
        disposed = true
        chartRefresh.stop()
        remoteRefresh.stop()
        if (timer) clearTimeout(timer)
        timer = null
      })

      const scrollRows = (delta) => safe(() => scroller?.scrollBy(delta, "step"))
      const scrollPages = (delta) => safe(() => scroller?.scrollBy(delta, "viewport"))
      const scrollToTop = () => safe(() => { scroller.scrollTop = 0 })
      const scrollToBottom = () => safe(() => { scroller.scrollTop = scroller.scrollHeight })
      const close = () => safe(() => panel.close())

      // ---- the display menu (mini-opts; /sstats-mini) ------------------------
      // The page tree lives in settings-menu.js (dependency-free and tested
      // on its own): Shared / Sidebar / a detail page per plot / a confirmed
      // reset.  This half maps key actions to the reducer, saves the returned
      // option bag (the same options.json schema as before) and renders the
      // cursor-visible window with theme tokens.  `o` closes from any page;
      // reopening starts at the root.  Every change keeps the sidebar mini as
      // its live preview.
      const [menu, setMenu] = createSignal(wantMenu)
      // Snapshot the origin for this mounted panel, then clear the pending
      // content flag so the next open starts internal.  A menu opened by the
      // sidebar `config` chip or /sstats-mini is external; `o` is internal.
      let menuShownExternally = resolveMenuOrigin(wantMenu, launch)
      if (wantMenu) wantMenu = false
      const [menuState, setMenuState] = createSignal(createMenuState())
      const [menuNote, setMenuNote] = createSignal("")
      const opts = () => miniOpts()
      const openMenu = () => {
        menuShownExternally = false
        setMenuState(createMenuState())
        setMenuNote("")
        setMenu(true)
      }
      const closeMenu = () => {
        // A menu opened from outside the panel has no charts behind it to
        // return to: closing it at the root exits the whole panel (escape and
        // `o` alike).  `o`-opened menus still just return to the charts.
        if (menuShownExternally) {
          menuShownExternally = false
          close()
          return
        }
        setMenu(false)
        setMenuState(createMenuState())
        setMenuNote("")
      }
      const menuAction = (action) => {
        const result = menuReduce(menuState(), action, opts())
        setMenuState(result.state)
        if (result.options) {
          const next = miniOptions(result.options)
          saveOptions(next)
          setMiniOpts(next)
          dbg("opts.set", { action })
        }
        setMenuNote(result.notice ?? "")
        if (result.close) closeMenu()
      }
      // The menu is sized from the RAW host panel, never from the chart
      // `width()`/`height()` signals: those are clamped to the chart canvas
      // floor (36x16), so a 30x12 panel would paint more page lines than it
      // has rows and wrap 36-column rows inside 30 columns.  menuFrame()
      // subtracts only the three rows it reserves (header, description,
      // footer), clips every line to the host width and keeps the selected
      // row inside the page window.  The chart geometry is the fallback for
      // the first paint, before the host has reported its size.
      const menuFrameNow = () => menuFrame(
        menuState(), opts(),
        { width: panel.width, height: panel.height },
        { width: width(), height: height() },
        menuNote(),
      )
      const menuBox = () => {
        const frame = menuFrameNow()
        const accent = () => theme().hue?.accent?.[200] ?? muted()
        const spanStyle = (role, selected) => {
          if (role === "indicator") return { fg: accent() }
          if (role === "value") return { fg: theme().text?.base }
          return selected ? { fg: accent() } : { fg: theme().text?.base }
        }
        return h(
          "box",
          { flexDirection: "column", flexGrow: 1 },
          h("text", { style: () => ({ fg: accent() }) }, frame.header),
          h("text", { style: () => ({ fg: muted() }) }, frame.description),
          ...frame.lines.map((line) => {
            if (line.type === "header" || line.type === "note")
              return h("text", { style: () => ({ fg: muted() }) }, line.text)
            return h(
              "text",
              {},
              ...line.spans.map((span) =>
                h("span", { style: () => spanStyle(span.role, line.selected) }, span.text)),
            )
          }),
        )
      }

      const display = (out, args) => {
          const view = panelPresentation(out, args.width)
          setRows(view.rows)
          setNotices(view.notices)
          setStatus(`${out.requests ?? 0} request${out.requests === 1 ? "" : "s"}`
            + ` \u00b7 ${out.tasks ?? 0} task${out.tasks === 1 ? "" : "s"}`
            + ` \u00b7 ${panelCostStatus(out)}`
            + `${out.subagents?.count ? ` \u00b7 ${out.subagents.countComplete === false ? "≥" : ""}${out.subagents.count} subagent${out.subagents.count === 1 ? "" : "s"}` : ""}`
            + `${out.live ? " \u00b7 live" : ""}`
            + `${args.zoom ? ` \u00b7 zoom \u00d7${2 ** args.zoom}` : ""}`)
      }
      const remoteRefresh = latestRunner(async ({ args, local, attribution }) => {
        const rpc = context.client.rpc(StatsRpc)
        // A zero-child snapshot is safe without message IDs. All other child
        // records stay local until the current server parent IDs arrive.
        const empty = attribution?.complete === true && attribution?.count === 0
          && Array.isArray(attribution?.records) && attribution.records.length === 0 ? attribution : null
        // Anchor the server fallback's request numbers like the mini: this
        // server sees only the trimmed active context, while the full-history
        // scan knows what came before it (and knows the gaps).
        const history = collect.parentHistory(args.sessionID)
        const requestBase = history && lastFirstRequestID
          ? requestBaseFor(history, lastFirstRequestID).base : 0
        const anchored = lastNumbers && remoteNumbering
          ? { requestNumbers: lastNumbers.numbers, requestNumbersAnchor: lastNumbers.anchor }
          : requestBase > 0
            ? { requestAnchor: lastFirstRequestID, requestBase } : {}
        const result = await boundedPanelCall(context.client, "panel", (signal) => renderWithAttribution(rpc,
          { ...args, childScanPending: true, ...anchored }, empty, { signal }))
        const raw = result?.data ?? result
        if (raw?.requestNumbering === true) remoteNumbering = true
        if (Array.isArray(raw?.parentIDs)) lastIDs = raw.parentIDs
        if (typeof raw?.firstRequestID === "string" && raw.firstRequestID) lastFirstRequestID = raw.firstRequestID
        if (remoteNumbering && history && Array.isArray(raw?.parentIDs) && raw.parentIDs.length) {
          lastNumbers = {
            anchor: raw.parentIDs[0],
            numbers: requestNumbers(raw.parentIDs, requestBaseIndex(history)),
          }
        }
        const panelOut = selectRemotePanel(result, local, args.width, attribution)
        if (collect.circuitOpen()) panelOut.rows = [...panelOut.rows, { text: "scan unavailable · circuit open", tone: "muted" }]
        return panelOut
      }, (error, out, job) => {
        if (disposed || reportView() || job.args.sessionID !== panel.sessionID) return
        if (error) {
          const text = String(error?.message ?? error).includes("circuit open")
            ? "server panel · circuit open" : "server panel unavailable"
          if (job.local) display({ ...job.local, rows: [...job.local.rows, { text, tone: "muted" }] }, job.args)
          else { setRows(unavailablePanel(job.attribution, text, job.args.width)); setNotices(Array(8).fill(" ")); setStatus("parent chart unavailable") }
        } else display(out, job.args)
      })
      const chartRefresh = latestRunner(async (args) => {
          const attribution = scanner.get(args.sessionID)
          const local = await renderLocalPanel(context.client, args, miniOpts(), attribution, collect.circuitOpen(), collect.parentHistory(args.sessionID), lastIDs ?? undefined)
          return { local, attribution }
      }, (error, result, args) => {
          if (disposed || reportView() || args.sessionID !== panel.sessionID) return
          if (error) {
            dbg("fetch.err", { sessionID: args.sessionID, error: String(error?.message ?? error) })
             setRows(unavailablePanel(scanner.get(args.sessionID), "context unavailable · trying server panel", args.width))
             setNotices(Array(8).fill(" "))
            setStatus("server fallback")
            startServerFallback(args, scanner, remoteRefresh)
            timer = setTimeout(() => void fetchRows(), REFRESH_IDLE_MS)
            return
          }
          const { local: out, attribution } = result
          display(out, args)
          dbg("fetch.ok", {
            sessionID: args.sessionID, width: args.width, height: args.height, zoom: args.zoom, focus: args.focus,
            rows: out.rows.length, requests: out.requests, tasks: out.tasks, live: out.live,
          })
          scanner.start(args.sessionID)
          remoteRefresh.request({ args, local: out, attribution })
          if (!disposed && !reportView())
            timer = setTimeout(() => void fetchRows(), out.live ? REFRESH_MS : REFRESH_IDLE_MS)
      }, setBusy)
      const fetchRows = () => {
        if (disposed || reportView()) return
        remoteRefresh.cancel()
        const sid = panel.sessionID
        if (sid !== activeRoot) { activeRoot = sid; lastIDs = null; lastFirstRequestID = null; lastNumbers = null; scanner.cancel(); chartRefresh.cancel() }
        if (timer) { clearTimeout(timer); timer = null }
        chartRefresh.request({ sessionID: sid, width: width(), height: height(), zoom: zoom(), focus: focus() })
      }

      const showReport = async (refresh = false) => {
        scanController?.abort()
        scanner.cancel()
        remoteRefresh.cancel()
        chartRefresh.cancel()
        const controller = new AbortController()
        scanController = controller
        setMenu(false)
        setMenuState(createMenuState())
        setMenuNote("")
        setReportView(true)
        if (timer) { clearTimeout(timer); timer = null }
        scrollToTop()
        const client = context.client
        if (!refresh && reportCache?.client === client) {
          setReportData(reportCache.report)
          setReportStatus("cached snapshot")
          return
        }
        setReportData(null)
        setReportRows([{ text: "Scanning all sessions on the connected server…", tone: "muted" }])
        setReportStatus("listing sessions…")
        try {
          const report = await scanReport(client, { signal: controller.signal,
            progress: (text) => { if (!disposed && !controller.signal.aborted) setReportStatus(text) },
          })
          if (disposed || controller.signal.aborted) return
          reportCache = { client, report }
          setReportData(report)
          setReportStatus("snapshot complete")
        } catch (e) {
          if (disposed || controller.signal.aborted) return
          setReportRows([{ text: `All-session scan failed: ${String(e?.message ?? e)}`, tone: "error" }])
          setReportStatus("scan failed")
        }
      }
      const leaveReport = () => {
        scanController?.abort()
        setReportView(false)
        scrollToTop()
        void fetchRows()
      }

      // Host resize changes panel.width / panel.height — re-fetch so the
      // charts refit the new geometry.
      createEffect(() => {
        const pw = panel.width
        const ph = panel.height
        let dirty = false
        if (Number.isFinite(pw) && pw > 20) {
          const next = clampWidth(pw - 1)
          if (Math.abs(next - width()) > 2) { setWidth(next); dirty = true }
        }
        if (Number.isFinite(ph) && ph > 10) {
          const next = clampHeight(ph - PANEL_CHROME_ROWS)
          if (Math.abs(next - height()) > 1) { setHeight(next); dirty = true }
        }
        if (dirty) {
          dbg("resize", { width: width(), height: height() })
          void fetchRows()
        }
      })

      // Measure the scrollbox after mount and re-fetch at the real size so
      // the charts fit the panel exactly (a too-wide guess wraps the art).
      const measure = (attempt = 0) => {
        if (disposed) return
        const w = safe(() => scroller?.width)
        const hgt = safe(() => scroller?.height)
        // Reserve the scrollbar column: the content is always taller than
        // the viewport (2 screens of plots), so the scrollbar is always on —
        // rows one character too wide wrap, and their one-char remnants
        // cost every other display line (and with it the plots' height).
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

      // One text renderable per row via the shared renderer (its span-color
      // contract lives with rowRenderable) — the SAME cell colors as the
      // sidebar mini (uniformity): model foregrounds over value-shade
      // backgrounds.  Like the mini, every chart-body row reacts to the
      // mouse: the wheel zooms the x window (up = in, down = out), and a
      // left double-click flips the shared requests/tasks axis.  Right-click
      // belongs to msg-summary in full-screen views, so the axis flip
      // deliberately uses the left button.  A plot's title row is its
      // maximize button: left-click toggles the full-screen height (like
      // keys 1-5 / 0) and stays out of the double-click so it stays
      // immediate.  Report rows keep their native wheel scrolling and sort
      // clicks untouched; non-plot rows (subagent/legend lines) keep their
      // native scrolling too.
      let lastPlotClick = { key: null, at: 0 }
      const isDoubleClick = (key) => {
        const now = Date.now()
        const hit = lastPlotClick.key === key && now - lastPlotClick.at <= DOUBLE_CLICK_MS
        lastPlotClick = hit ? { key: null, at: 0 } : { key, at: now }
        return hit
      }
      const flipAxis = () => {
        toggleAxis()
      }
      const wheelZoom = (event) => {
        const dir = event?.scroll?.direction ??
          (event?.button === 4 ? "up" : event?.button === 5 ? "down" : null)
        if (dir !== "up" && dir !== "down") return
        // Zoom instead of scrolling: the chart rows are the zoom surface,
        // exactly like the mini's rows.
        event?.stopPropagation?.()
        const next = Math.max(0, Math.min(8, zoom() + (dir === "up" ? 1 : -1)))
        if (next === zoom()) return
        setZoom(next)
        void fetchRows()
      }
      const renderRow = (row) => {
        const tone = (part) => miniToneStyle(theme(), part, miniOpts(), row.plot)
        if (reportView()) {
          let text
          return rowRenderable(row, tone, row.sortHeaders ? {
            ref: (r) => { text = r },
            onMouseUp: (event) => {
              if (rightClick(event)) return
              const left = safe(() => text?.x)
              if (!Number.isFinite(left) || !Number.isFinite(event?.x)) return
              const x = Math.floor(event.x - left)
              const header = row.sortHeaders.find((h) => x >= h.from && x < h.to)
              if (!header) return
              setReportSort((previous) => ({ column: header.column,
                descending: previous.column === header.column ? !previous.descending : header.column !== "model" }))
            },
          } : undefined)
        }
        const isPlot = row.plot !== undefined
        const handlers = !isPlot ? undefined : {
          onMouseScroll: wheelZoom,
          onMouseUp: (event) => {
            if (!leftClick(event) || !isDoubleClick(row.plot)) return
            event?.stopPropagation?.()
            flipAxis()
          },
        }
        if (isPlot && row.kind === "title") {
          handlers.onMouseUp = (event) => {
            if (!leftClick(event)) return
            // A fast second click on a title would maximize and then
            // immediately unmaximize it (the title often stays under the
            // pointer), so swallow it.  Only chart bodies flip the axis.
            if (isDoubleClick(`title:${row.plot}`)) return
            dbg("plot.maximize", { plot: row.plot, on: focus() !== row.plot })
            setFocus(focus() === row.plot ? -1 : row.plot)
            void fetchRows()
          }
        }
        return rowRenderable(row, tone, handlers)
      }

      // Keymap layers register from a mounted component and die with it, so
      // these binds only exist while the panel owns input.
      context.keymap.layer(() => ({
        mode: "global",
        priority: 20,
        commands: [
          {
            id: "sstats.scroll.down", title: "Scroll stats down / menu down", bind: "down",
            run: () => menu() ? menuAction("down") : scrollRows(1),
          },
          {
            id: "sstats.scroll.up", title: "Scroll stats up / menu up", bind: "up",
            run: () => menu() ? menuAction("up") : scrollRows(-1),
          },
          { id: "sstats.scroll.page-down", title: "Page stats down", bind: "pagedown", run: () => scrollPages(1) },
          { id: "sstats.scroll.page-up", title: "Page stats up", bind: "pageup", run: () => scrollPages(-1) },
          { id: "sstats.scroll.home", title: "Stats to top", bind: "home", run: scrollToTop },
          { id: "sstats.scroll.end", title: "Stats to bottom", bind: "end", run: scrollToBottom },
          {
            // Zoom in = slide the axes' starting point towards the recent
            // requests (shared.js zoomFrom); a refetch redraws all four.
            // In the menu the arrows step the selected value instead.
            id: "sstats.zoom.in", title: "Zoom stats / step option up", bind: "right",
            run: () => {
              if (reportView()) return
              if (menu()) { menuAction("right"); return }
              if (zoom() >= 8) return
              setZoom(zoom() + 1)
              void fetchRows()
            },
          },
          {
            id: "sstats.zoom.out", title: "Zoom stats out / step option down", bind: "left",
            run: () => {
              if (reportView()) return
              if (menu()) { menuAction("left"); return }
              if (zoom() <= 0) return
              setZoom(zoom() - 1)
              void fetchRows()
            },
          },
          {
            // Tab mirrors the chart-body double-click while the charts own
            // the screen; leave it alone in the report and the menu.
            id: "sstats.axis", title: "Switch requests/tasks x axis", bind: "tab",
            run: () => { if (!menu() && !reportView()) flipAxis() },
          },
          {
            id: "sstats.menu.change", title: "Change the selected mini option", bind: "enter",
            run: () => { if (menu()) menuAction("enter") },
          },
          {
            id: "sstats.menu.reset", title: "Reset the selected mini option", bind: "r",
            run: () => { if (reportView()) void showReport(true); else if (menu()) menuAction("reset") },
          },
          {
            // `o` opens the menu from the charts (and closes it from any
            // page).  Opened here it is internal: its root close returns to
            // the charts, not out of the panel.
            id: "sstats.options", title: "Display options (mini + full screen)", bind: "o",
            run: () => {
              if (reportView()) return
              if (menu()) { closeMenu(); return }
              menuShownExternally = false
              openMenu()
            },
          },
          {
            id: "sstats.all-sessions", title: "All-session statistics / return to charts", bind: "a",
            run: () => { if (reportView()) leaveReport(); else void showReport() },
          },
          ...[1, 2, 3, 4, 5, 6].map((n) => ({
            // Keys 1-6 maximize that plot over the whole screen (what the
            // title rows' "[+]" buttons do); pressing it again — or 0 —
            // restores the all-plots screen.  Key 6 matters only when the
            // subagent-cost plot is separate.
            id: `sstats.maximize.${n}`,
            title: `Maximize plot ${n} / show all plots`,
            bind: String(n),
            run: () => {
              if (menu() || reportView()) return
              setFocus(focus() === n - 1 ? -1 : n - 1)
              void fetchRows()
            },
          })),
          {
            id: "sstats.maximize.none", title: "Show all plots", bind: "0",
            run: () => {
              if (menu() || reportView()) return
              setFocus(-1)
              void fetchRows()
            },
          },
          {
            // Escape closes the menu first, the panel only from the charts.
            id: "sstats.close", title: "Close menu / close stats", bind: "escape",
            run: () => { if (reportView()) leaveReport(); else if (menu()) menuAction("back"); else close() },
          },
        ],
      }))

      setTimeout(() => measure(), 0)
      // The first fetch — and a re-fetch whenever a menu change lands in
      // options.json (every display knob lives there): the same
      // live-preview effect as the sidebar mini.
      createEffect(() => {
        void miniOpts()
        void fetchRows()
      })

      return h(
        "box",
        // Zero-chrome layout: no padding, no title or rule rows — the
        // histograms take every line except the footer (vertical space is
        // precious, and the host already labels the panel).
        { flexDirection: "column" },
        // The histograms themselves: plain monospace rows in a native
        // scrollbox (arrows, scrollbar; wheel over the chart rows zooms, as
        // on the mini — over the report it scrolls) like the timeline panel
        // — or the mini display menu instead (the charts hide behind it; the
        // sidebar mini keeps showing the live result of every change).
        h(Show, { when: () => menu() }, () => menuBox()),
        h(Show, { when: () => !menu() }, () =>
          h(
            "scrollbox",
            { ref: (r) => { scroller = r }, flexGrow: 1 },
            h(
              "box",
              { flexDirection: "column" },
              h(Show, {
                when: () => reportView() || rows() != null,
                fallback: () => h("text", { style: () => ({ fg: muted() }) }, "computing statistics\u2026"),
              }, () => (reportView()
                ? reportData() ? renderReport(reportData(), width(), reportSort()) : reportRows()
                : rows() ?? []).map(renderRow)),
            ),
          )),
        h(
          "text",
          { style: () => ({ fg: muted() }) },
          // No scroll-key hints: arrows/pgup/pgdn are self-evident.  Only
          // the stateful, non-obvious binds earn their columns — zoom moves
          // the x axes' starting point (see the titles + status readout).
          () => reportView()
            ? `a/esc charts · r rescan · ${reportStatus()}`
            : menu()
            ? menuFrameNow().footer
            : panelFooter(status(), notices(), width(), opts().costDisplay === "separate" ? 6 : 5),
        ),
      )
    }

    // ---- the sidebar mini --------------------------------------------------
    // Text-free rows (shared.js renderMini): per-request cost / context /
    // tokens/sec / cache rate / duration.  Each plot is its own style: a
    // "bar" plot uses TWO rows by default (height = coarse level, cell
    // background = fine level), a "heat" plot ONE row of solid blocks whose
    // foreground color is the value, or the plot is hidden — one request per
    // cell over the last `width` requests.  Every knob (rows per bar plot,
    // each plot's style, packing, colors, scale) is the /sstats-mini menu's.
    // The plot rows themselves are inert: clicking them does nothing.  Only
    // the header `config` chip (display menu) and `full` chip (full panel)
    // open a surface.  The wheel over the plots zooms the window (up = in,
    // down = out), always the most recent requests.  The default separator
    // underlines each plot's baseline (so a bar may fill both its rows).
    // One extra row under the plots is the hover tip (or the idle cost
    // readout): reserved, blank until filled, so the tip never shifts the
    // block (no flicker).
    const SidebarMini = (props) => {
      const theme = () => context.theme
      const [rows, setRows] = createSignal([])
      const [hover, setHover] = createSignal(null)
      const [idle, setIdle] = createSignal("")
      // Wheel zoom (view state like the panel's zoom — NOT options.json):
      // the window rescales by powers of two around the x-axis window
      // option, clamped -8..8 like the panel's ladder.
      const [zoom, setZoom] = createSignal(0)
      // Read the latest RPC rows even if the mouse stays still during refresh.
      // Tips off (menu "hover tips") keeps the tip row blank.
      const hoverText = () => {
        if (!miniOpts().tips) return ""
        const hit = hover()
        return hit ? miniHoverText(rows()[hit.row], hit.column, 0) : ""
      }
      // Small first guess so the block does not wrap mid-art before the
      // measurement below refits it to the sidebar column.
      const [width, setWidth] = createSignal(24)
      let box
      let disposed = false
      let timer = null
      // One shared epoch for the poll loop: every begin() supersedes in-flight
      // requests, and a collapse cancel() invalidates the one that was open.
      const fetchGate = fetchEpoch()
      onCleanup(() => {
        disposed = true
        fetchGate.cancel()
        miniScanner.stop()
        if (timer) clearTimeout(timer)
        timer = null
        if (controlTimer) clearTimeout(controlTimer)
        controlTimer = null
      })

      // The slot's session: the sidebar.content render input (the host spells
      // it sessionID, older builds session_id), falling back to the routed
      // session (ctxbar / pinned-sessions idiom).
      const sid = () =>
        props?.slotProps?.sessionID ??
        props?.slotProps?.session_id ??
        safe(() => {
          const route = context.ui.router.current()
          return route?.type === "session" ? route.sessionID ?? route.params?.sessionID : undefined
        })

      // The mini repeats the panel's child attribution so the subagent-cost
      // option means the same thing in both views.  The first mini response
      // primes the verified parent IDs; later fetches carry the scanner's
      // snapshot, and the stale-while-revalidate cache keeps it between scans.
      const miniCollect = attributionCache(context.client)
      let miniRoot = null
      // Session-anchored request numbering: the server sees only the
      // compaction-trimmed active context, so the mini carries the
      // full-history number of every request it saw (gap-safe) and, for
      // older servers, the scalar base of the window's first request.
      // Reset per session; the capability flag is server-wide.
      let miniAnchor = null
      let miniBase = 0
      let miniNumbers = null
      let miniNumbering = false
      let miniRefresh = null
      const miniScanner = backgroundScanner(miniCollect, (id) => {
        if (!disposed && id === sid()) miniRefresh?.()
      })

      // Idle backoff (2026-10-14 perf pass): an idle session's mini chart
      // does not change between fetches — stretch the idle cadence
      // 5s → 10s → 15s and snap back to the live cadence whenever a task
      // streams again.  (The panel's own loop keeps the flat cadence: a user
      // is watching it.)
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

      const fetchMini = async () => {
        if (disposed) return
        if (timer) { clearTimeout(timer); timer = null }
        // Collapsed: the plots are hidden, so stop polling.  Re-expanding
        // reruns the createEffect below and fetches immediately.
        if (!miniOpts().sidebarOpen) return
        // Claim this request's epoch.  A later begin() (or a collapse
        // cancel()) supersedes it, so its late response is dropped below
        // instead of overwriting newer rows or arming a second timer.
        const epoch = fetchGate.begin()
        const sessionID = sid()
        if (!sessionID) {
          setRows([])
          if (!fetchGate.current(epoch) || !miniOpts().sidebarOpen) return
          timer = setTimeout(() => void fetchMini(), REFRESH_IDLE_MS)
          return
        }
        if (sessionID !== miniRoot) {
          miniRoot = sessionID
          miniAnchor = null
          miniBase = 0
          miniNumbers = null
          miniScanner.cancel()
        }
        try {
          const client = context.client.rpc(StatsRpc)
          const attribution = miniScanner.get(sessionID)
          const anchored = miniNumbers && miniNumbering
            ? { requestNumbers: miniNumbers.numbers, requestNumbersAnchor: miniNumbers.anchor }
            : miniAnchor && miniBase > 0
              ? { requestAnchor: miniAnchor, requestBase: miniBase } : {}
          const res = await client.mini({ sessionID, width: width(), zoom: zoom(), attribution, ...anchored })
          const out = res?.data ?? res
          if (!Array.isArray(out?.rows)) {
            throw new Error(typeof out?.error === "string" ? out.error : "no rows returned")
          }
          if (disposed || !fetchGate.current(epoch) || !miniOpts().sidebarOpen) return
          if (Array.isArray(out.parentIDs)) miniScanner.start(sessionID)
          if (out.requestNumbering === true) miniNumbering = true
          // The response names the window's first request; once the
          // full-history scan has run, number every seen message from its own
          // id.  That is gap-safe: a persisted history with missing messages
          // still yields the full-session number for each request.  The
          // scalar base keeps older servers working.  A changed numbering
          // triggers one immediate refetch instead of waiting a cycle.
          let corrected = false
          const history = miniCollect.parentHistory(sessionID)
          if (typeof out.firstRequestID === "string" && out.firstRequestID) {
            const base = history ? requestBaseFor(history, out.firstRequestID).base : 0
            if (out.firstRequestID !== miniAnchor || base !== miniBase) {
              miniAnchor = out.firstRequestID
              miniBase = base
              corrected = base > 0
            }
          }
          if (history && Array.isArray(out.parentIDs) && out.parentIDs.length) {
            const anchor = out.parentIDs[0]
            const numbers = requestNumbers(out.parentIDs, requestBaseIndex(history))
            const previous = miniNumbers
            if (!previous || previous.anchor !== anchor || previous.numbers.length !== numbers.length
              || previous.numbers.some((value, i) => value !== numbers[i])) {
              miniNumbers = { anchor, numbers }
              corrected = true
            }
          }
          setRows(out.rows)
          setIdle(typeof out.idle === "string" ? out.idle : "")
          dbg("mini.ok", { sessionID, width: width(), zoom: zoom(), rows: out.rows.length, requests: out.requests, requestNumbering: miniNumbering, requestBase: miniBase })
          timer = setTimeout(() => void fetchMini(), corrected ? 0 : nextDelay(out.live))
        } catch (e) {
          dbg("mini.err", { sessionID, error: String(e?.message ?? e) })
          if (disposed || !fetchGate.current(epoch) || !miniOpts().sidebarOpen) return
          setRows([])
          timer = setTimeout(() => void fetchMini(), REFRESH_IDLE_MS)
        }
      }

      miniRefresh = () => void fetchMini()

      // Header controls: a completed click is a fresh primary press and its
      // release on the same cell, with no drag or selection movement in
      // between (shared.js clickHandlers), so a text-selection drag that
      // suppresses mouseout cannot leave a press to pair with a later
      // release.  The chips postpone their open past this release, so the
      // opening surface cannot catch the leftover up event.
      const expanded = () => miniOpts().sidebarOpen !== false
      let controlTimer = null
      const later = (fn) => {
        if (controlTimer) clearTimeout(controlTimer)
        controlTimer = setTimeout(() => {
          controlTimer = null
          fn()
        }, 50)
      }
      // Collapse/expand the mini section, persisted like a menu change but
      // kept out of MINI_OPTIONS (it is view state, not a display setting).
      const toggleSidebar = () => {
        const next = toggleSidebarOpen(miniOpts())
        saveOptions(next)
        setMiniOpts(next)
        if (!next.sidebarOpen) {
          // Invalidate a request started while open and stop the poll now: its
          // late response must not write rows or re-arm a timer.
          fetchGate.cancel()
          if (timer) { clearTimeout(timer); timer = null }
        }
        dbg("opts.sidebarOpen", { sidebarOpen: next.sidebarOpen })
      }

      // Measure the sidebar column after mount and refit the window to it
      // (the width IS the request window — a wrapped mini loses its columns).
      const measure = (attempt = 0) => {
        if (disposed) return
        const w = safe(() => box?.width)
        if (Number.isFinite(w) && w > 0) {
          const next = clampMiniWidth(w)
          if (next !== width()) {
            dbg("mini.measure", { width: next })
            setWidth(next)
            void fetchMini()
          }
          return
        }
        if (attempt < 3) setTimeout(() => measure(attempt + 1), 120 * (attempt + 1))
      }

      // Re-fetch on session switches (even when the host does not re-render
      // the slot reactively) and on every menu change — the live preview.
      createEffect(() => {
        void sid()
        void miniOpts()
        void zoom()
        void fetchMini()
      })
      setTimeout(() => measure(), 0)

      const renderRow = (row, index) => {
        let text
        const trackHover = (event) => {
          if (!miniOpts().tips) {
            setHover(null)
            return
          }
          const left = safe(() => text?.x)
          if (!Number.isFinite(event?.x) || !Number.isFinite(left)) {
            setHover(null)
            return
          }
          setHover({ row: index, column: Math.floor(event.x - left) })
        }
        return rowRenderable(row, (part) => miniToneStyle(theme(), part, miniOpts(), row.plot), {
          ref: (r) => { text = r },
          onMouseOver: trackHover,
          onMouseMove: trackHover,
          onMouseOut: () => setHover(null),
          // The wheel zooms the mini's window (up = in — fewer requests,
          // finer bins; down = out — floor: the whole session), always
          // right-anchored on the newest request, like the panel's
          // left/right arrows.  button 4/5 = the wheel buttons, for builds
          // that report the button instead of a scroll event.
          onMouseScroll: (event) => {
            const dir = event?.scroll?.direction ??
              (event?.button === 4 ? "up" : event?.button === 5 ? "down" : null)
            if (dir === "up" || dir === "down") {
              event?.stopPropagation?.()
              const next = Math.max(-8, Math.min(8, zoom() + (dir === "up" ? 1 : -1)))
              if (next === zoom()) return
              setZoom(next)
              void fetchMini()
            }
          },
        }, () => ({
          // Plot baselines underlined (row.rule from shared.js): the rule
          // between stacked plots in the "none" separation.
          underline: !!row.rule,
        }))
      }

      return h(
        "box",
        { ref: (r) => { box = r }, flexDirection: "column" },
        // Header row (always present, even with no data so the menu and the
        // full panel stay reachable): disclosure + bold title toggles the
        // plot section; the underlined config/full chips open the display
        // menu and the full panel.  The title shrinks (truncates) before the
        // fixed-width chips, so the row never wraps or overflows a narrow
        // sidebar.
        h(
          "box",
          { flexDirection: "row", gap: 1, width: "100%" },
          // One TEXT renderable holds the disclosure and the bold title: a
          // press anywhere on it (including the space between them) is a
          // text-origin press, so OpenTUI delivers drag/up and the shared
          // helpers can cancel it.  No handler sits on a title container or
          // on a gap.
          h(
            "text",
            {
              ...clickHandlers(toggleSidebar),
              height: 1,
              flexShrink: 1,
              minWidth: 0,
              wrapMode: "none",
              truncate: true,
              style: () => ({ fg: theme().text.base }),
            },
            () => `${expanded() ? MINI_GLYPHS.open : MINI_GLYPHS.closed} `,
            h("b", {}, "Stats"),
          ),
          h("box", { flexGrow: 1, minWidth: 0 }),
          h(
            "text",
            {
              height: 1,
              flexShrink: 0,
              wrapMode: "none",
              style: () => ({ fg: theme().text.base, underline: true }),
              ...clickHandlers(() => later(openMiniMenu)),
            },
            "config",
          ),
          h(
            "text",
            {
              height: 1,
              flexShrink: 0,
              wrapMode: "none",
              style: () => ({ fg: theme().text.base, underline: true }),
              ...clickHandlers(() => later(openPanel)),
            },
            "full",
          ),
        ),
        // The plots and the reserved tip row live only while expanded; the
        // header stays.  Collapsing also stops fetchMini's timer.
        h(
          Show,
          { when: () => expanded() && rows().length > 0 },
          () => rows().map(renderRow),
        ),
        // The hover tip's row: reserved underneath the plots and kept blank
        // (one space — an empty text would collapse the line) until a hover
        // fills it (or the zoom note does, while the wheel has the window
        // zoomed), so the
        // tip appearing and clearing never grows/shrinks
        // the block — zero flicker.  It exists only alongside the plots: an
        // empty session reserves nothing.  Its content is a function child,
        // so the one mounted text renderable updates in place on every
        // mouse move.
        h(Show, { when: () => expanded() && rows().length > 0 }, () =>
          h("text", { style: () => ({ fg: theme().text?.base }) }, () => hoverText() || idle() || " ")),
      )
    }

    // The panel contribution: every panel invocation sees this slot, the
    // Show gate renders ours only (docs' session.panel pattern).
    cleanups.push(
      context.ui.slot({
        append: "session.panel",
        render: (panel) =>
          h(Show, { when: () => panel.name === PANEL_NAME }, () => h(StatsPanel, { panel })),
      }),
    )

    // The sidebar contribution: the text-free mini always visible under the
    // sidebar (docs' sidebar.content pattern).
    try {
      const off = context.ui.slot({
        append: "sidebar.content",
        render: (slotProps) => h(SidebarMini, { slotProps }),
      })
      if (typeof off === "function") cleanups.push(off)
      dbg("slot.ok", { slot: "sidebar.content" })
    } catch (e) {
      dbg("slot.err", { slot: "sidebar.content", error: String(e?.message ?? e) })
    }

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
                id: "sstats.open",
                title: "Session stats",
                group: "Stats",
                palette: true,
                slash: { name: "sstats" },
                run: () => openPanel(),
              },
              {
                id: "sstats.mini.menu",
                title: "Display options (sidebar mini + full screen)",
                group: "Stats",
                palette: true,
                slash: { name: "sstats-mini" },
                run: () => openMiniMenu(),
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
