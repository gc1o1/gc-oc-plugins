// TUI half of opencode-go-usage.
//
// The sidebar inset shows the three Go meters (rolling 5h, weekly, monthly)
// read from the same authenticated endpoint the Go CLI uses. Clicking it, or
// running /go-usage, opens a full-screen panel with per-model detail derived
// from the public Go model catalogue.
//
// Go has ONE shared allowance: the meters at the top apply to the pool. The
// model table uses actual local session costs, never divides the shared
// percentage across the catalogue, and never stores or logs a credential.

import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { jsx } from "@opentui/solid/jsx-runtime"
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { resolveOptions } from "./src/options.mjs"
import {
  WINDOWS,
  WINDOW_LABELS,
  barCells,
  compactUsageLine,
  fetchModels,
  fetchUsage,
  formatPercent,
  formatReset,
  modelFlags,
  resolveGoKey,
  safeError,
  usageLevel,
} from "./src/usage.mjs"
import { buildActualModelRows, spendCell, toSpendRecords } from "./src/local-usage.mjs"

const VIEWER_NAME = "go-usage.viewer"

function h(type, props, ...children) {
  const p = {}
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      // "ref" must stay a plain prop, and event handlers are plain callbacks.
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

function themeColors(theme) {
  const get = (...keys) => {
    for (const key of keys) {
      const value = theme?.[key] ?? theme?.colors?.[key] ?? theme?.palette?.[key]
      if (typeof value === "string" && value) return value
    }
    return null
  }
  return {
    accent: get("primary", "accent", "info") ?? "#7dd3fc",
    text: get("text", "foreground", "fg") ?? "#e5e7eb",
    muted: get("muted", "comment", "subtle") ?? "#9ca3af",
    success: get("success", "green") ?? "#4ade80",
    warning: get("warning", "yellow") ?? "#fbbf24",
    error: get("error", "red") ?? "#f87171",
    border: get("border", "panelBorder") ?? "#4b5563",
  }
}

function levelColor(level, colors) {
  if (level === "limit") return colors.error
  if (level === "high" || level === "mid") return colors.warning
  if (level === "low") return colors.success
  return colors.muted
}

function clip(text, max) {
  const s = String(text ?? "")
  const size = Math.max(1, Math.floor(max))
  return s.length <= size ? s : s.slice(0, Math.max(1, size - 1)) + "…"
}

function selectedText() {
  try {
    return String(globalThis?.window?.getSelection?.() ?? "").length > 0
  } catch {
    return false
  }
}

// Fire on paired mouse-up, as in the other sidebar plugins: a click that ends
// over the full-screen panel must not be swallowed by the new overlay.
function sidebarClick(action) {
  let armed = false
  return {
    onMouseDown(event) {
      const mod = event?.modifiers ?? {}
      if (mod.shift || mod.meta || mod.ctrl || mod.alt || selectedText()) {
        armed = false
        return
      }
      armed = true
    },
    onMouseUp() {
      const fire = armed
      armed = false
      if (fire && !selectedText()) setTimeout(() => action(), 0)
    },
    onMouseOut() {
      armed = false
    },
  }
}

function GoSidebar(props) {
  const context = usePlugin()
  const colors = themeColors(context.theme)
  const [width, setWidth] = createSignal(24)
  const [hover, setHover] = createSignal(false)
  // Header clicks toggle the section (like the built-in Stats section); clicks
  // on the meters still open the full-screen panel. Keep the two click guards
  // separate so a header click never opens the panel and vice versa.
  const openClick = sidebarClick(() => props.open())
  const toggleCollapsed = () =>
    props.updatePrefs((draft) => {
      draft.collapsed = !draft.collapsed
    })
  const headerClick = sidebarClick(toggleCollapsed)
  const state = () => props.state()
  const collapsed = () => Boolean(props.prefs?.collapsed)
  const level = createMemo(() => {
    let worst = null
    for (const key of WINDOWS) {
      const meter = state().usage?.[key]
      if (!worst || (meter?.percent ?? -1) > (worst.percent ?? -1)) worst = meter
    }
    return usageLevel(worst?.percent, worst?.status)
  })
  const summary = createMemo(() => {
    if (state().loading) return "…"
    if (!state().keyPresent) return "connect Go credential"
    if (state().error) return clip(state().error, Math.max(8, width() - 12))
    return compactUsageLine(state().usage)
  })

  return h(
    "box",
    {
      flexDirection: "row",
      flexShrink: 0,
      height: 1,
      width: () => width(),
      paddingLeft: 1,
      paddingRight: 1,
      onMouseOver: () => setHover(true),
      onMouseOut: () => setHover(false),
      onSizeChange(event) {
        const next = Number(event?.width ?? event?.value?.width ?? 0)
        if (next >= 14 && next <= 48) setWidth(Math.floor(next))
      },
    },
    h(
      "text",
      {
        fg: () => (hover() ? colors.accent : colors.muted),
        wrapMode: "none",
        height: 1,
        ...headerClick,
      },
      () => (collapsed() ? "\u25b8 Go usage" : "\u25be Go usage"),
    ),
    h(Show, { when: () => !collapsed() }, () =>
      h(
        "text",
        {
          fg: () => levelColor(level(), colors),
          wrapMode: "none",
          height: 1,
          flexGrow: 1,
          ...openClick,
        },
        () => clip(summary(), Math.max(8, width() - 12)),
      ),
    ),
  )
}

function GoViewer(props) {
  const context = usePlugin()
  const colors = themeColors(context.theme)
  const [offset, setOffset] = createSignal(0)
  const panelWidth = createMemo(() => Math.max(48, Number(props.panel?.width ?? 0) || 96))
  const contentWidth = createMemo(() => Math.max(36, panelWidth() - 4))
  const pageSize = createMemo(() => Math.max(6, (Number(context.renderer?.height ?? 0) || 36) - 13))
  const rows = createMemo(() => buildActualModelRows(props.local().records, props.models().models))
  const maxOffset = createMemo(() => Math.max(0, rows().length - pageSize()))
  const start = createMemo(() => Math.min(offset(), maxOffset()))
  const visible = createMemo(() => rows().slice(start(), start() + pageSize()))
  const nameWidth = createMemo(() => Math.max(18, contentWidth() - 52))

  createEffect(() => {
    if (offset() > maxOffset()) setOffset(maxOffset())
  })

  const meterLine = (key) => {
    const meter = props.state().usage?.[key]
    const reset = meter?.resetsAt ? `resets ${formatReset(meter.resetsAt)}` : ""
    const status = meter?.status ? ` ${meter.status}` : ""
    return `${WINDOW_LABELS[key].padEnd(3)} ${formatPercent(meter?.percent).padStart(4)} ${barCells(meter?.percent, 8)}  ${reset}${status}`
  }

  const columns = () =>
    clip(
      `${"Model".padEnd(nameWidth())} ${"5h use".padStart(14)} ${"wk use".padStart(14)} ${"mo use".padStart(14)}`,
      contentWidth(),
    )

  const rowLine = (row) => {
    const cells = [
      clip(row.name, nameWidth()).padEnd(nameWidth()),
      clip(spendCell(row.spent5h, row.runs5h, row.tokens5h), 14).padStart(14),
      clip(spendCell(row.spentWeek, row.runsWeek, row.tokensWeek), 14).padStart(14),
      clip(spendCell(row.spentMonth, row.runsMonth, row.tokensMonth), 14).padStart(14),
    ]
    const flags = modelFlags(row)
    return clip(`${cells.join(" ")}${flags ? `  ${flags}` : ""}`, contentWidth())
  }

  const footer = () => {
    const total = rows().length
    const range = total ? `${start() + 1}-${Math.min(total, start() + pageSize())}/${total}` : "no models"
    return clip(`esc close · r refresh · ↑/↓ or j/k scroll · ${range}`, contentWidth())
  }

  const layer = context.keymap?.layer?.(() => ({
    mode: "global",
    priority: 100,
    enabled: () => {
      const current = typeof context.ui.panel?.current === "function" ? context.ui.panel.current() : null
      return current?.name === VIEWER_NAME
    },
    commands: [
      { id: "go-usage.viewer.close", title: "Close Go usage", bind: "escape", run: () => props.panel.close() },
      { id: "go-usage.viewer.refresh", title: "Refresh Go usage", bind: "r", run: () => props.refresh() },
      { id: "go-usage.viewer.up", title: "Scroll up", bind: "up", run: () => setOffset((value) => Math.max(0, value - 1)) },
      { id: "go-usage.viewer.down", title: "Scroll down", bind: "down", run: () => setOffset((value) => Math.min(maxOffset(), value + 1)) },
      { id: "go-usage.viewer.up.j", title: "Scroll up (j)", bind: "k", run: () => setOffset((value) => Math.max(0, value - 1)) },
      { id: "go-usage.viewer.down.j", title: "Scroll down (j)", bind: "j", run: () => setOffset((value) => Math.min(maxOffset(), value + 1)) },
    ],
    bindings: [
      "go-usage.viewer.close",
      "go-usage.viewer.refresh",
      "go-usage.viewer.up",
      "go-usage.viewer.down",
      "go-usage.viewer.up.j",
      "go-usage.viewer.down.j",
    ],
  }))
  if (typeof layer === "function") onCleanup(layer)

  return h(
    "box",
    {
      flexDirection: "column",
      width: () => panelWidth(),
      height: "100%",
      paddingLeft: 1,
      paddingRight: 1,
      paddingTop: 1,
      gap: 0,
    },
    h("text", { fg: colors.accent, wrapMode: "none", height: 1 }, "OpenCode Go usage"),
    h(
      "text",
      { fg: colors.muted, wrapMode: "none", height: 1 },
      () => "shared pools above, actual local usage by model below",
    ),
    h(
      For,
      { each: () => WINDOWS },
      (key) =>
        h(
          "text",
          {
            fg: () => levelColor(usageLevel(props.state().usage?.[key]?.percent, props.state().usage?.[key]?.status), colors),
            wrapMode: "none",
            height: 1,
          },
          () => meterLine(key),
        ),
    ),
    h(Show, { when: () => Boolean(props.state().error) }, () =>
      h("text", { fg: colors.error, wrapMode: "none", height: 1 }, () => clip(props.state().error, contentWidth())),
    ),
    h(Show, { when: () => !props.state().keyPresent && !props.state().loading }, () =>
      h("text", { fg: colors.warning, wrapMode: "none", height: 1 }, "Connect an active Go credential (opencode or opencode-go) to show usage."),
    ),
    h("text", { fg: colors.muted, wrapMode: "none", height: 1 }, "Cells show $ spent, or tokens when cost is zero; — means no activity in that window."),
    h(Show, { when: () => Boolean(props.local().error) }, () =>
      h("text", { fg: colors.warning, wrapMode: "none", height: 1 }, () => clip(props.local().error, contentWidth())),
    ),
    h("text", { fg: colors.border, wrapMode: "none", height: 1 }, () => "─".repeat(Math.min(contentWidth(), 96))),
    h("text", { fg: colors.muted, wrapMode: "none", height: 1 }, columns),
    h(For, { each: visible }, (row) => h("text", { fg: colors.text, wrapMode: "none", height: 1 }, () => rowLine(row))),
    h(Show, { when: () => !rows().length && !props.local().loading }, () =>
      h("text", { fg: colors.muted, wrapMode: "none", height: 1 }, "No Go model usage recorded locally yet."),
    ),
    h(Show, { when: () => props.local().loading }, () =>
      h("text", { fg: colors.muted, wrapMode: "none", height: 1 }, "Loading local usage…"),
    ),
    h(Show, { when: () => Boolean(props.models().error) }, () =>
      h("text", { fg: colors.error, wrapMode: "none", height: 1 }, () => clip(props.models().error, contentWidth())),
    ),
    h("text", { fg: colors.muted, wrapMode: "none", height: 1 }, footer),
  )
}

export default Plugin.define({
  id: "go-usage",
  async setup(context) {
    const options = resolveOptions(context.options ?? {})
    const [prefs, updatePrefs] = context.storage.store("prefs", { initial: { collapsed: false } })
    const [state, setState] = createSignal({ usage: null, error: null, loading: true, updatedAt: 0, keyPresent: false })
    const [modelState, setModelState] = createSignal({ models: [], error: null, loading: true })
    const [localState, setLocalState] = createSignal({ records: [], error: null, loading: true })
    const cleanups = []
    let disposed = false
    let pending = null
    let modelsCache = []
    let modelsFetchedAt = 0

    const guard = (fn) => {
      if (!disposed) fn()
    }

    const toast = (message) => {
      try {
        context.ui.toast.show({ title: "go-usage", message, variant: "error" })
      } catch {}
    }

    async function loadModels() {
      if (modelsCache.length && Date.now() - modelsFetchedAt < options.modelsTtlMs) return
      try {
        const models = await fetchModels({ url: options.modelsURL, timeoutMs: options.timeoutMs })
        modelsCache = models
        modelsFetchedAt = Date.now()
        guard(() => setModelState({ models, error: null, loading: false }))
      } catch (error) {
        guard(() => setModelState({ models: modelsCache, error: safeError(error), loading: false }))
      }
    }

    async function loadLocalUsage() {
      try {
        let sessions
        try {
          sessions = await context.client?.session?.list?.({ limit: 1000 })
        } catch {
          sessions = await context.client?.session?.list?.()
        }
        guard(() => setLocalState({ records: toSpendRecords(sessions), error: null, loading: false }))
      } catch {
        guard(() => setLocalState({ records: [], error: "Local usage unavailable", loading: false }))
      }
    }

    function refresh() {
      if (pending) return pending
      pending = (async () => {
        await Promise.all([loadModels(), loadLocalUsage()])
        let key = ""
        try {
          key = await resolveGoKey(context)
        } catch {
          key = ""
        }
        if (!key) {
          guard(() =>
            setState({
              usage: null,
              error: "No active Go credential found. Connect opencode or opencode-go to see usage.",
              loading: false,
              updatedAt: Date.now(),
              keyPresent: false,
            }),
          )
          return
        }
        guard(() => setState((previous) => ({ ...previous, keyPresent: true, loading: true, error: null })))
        try {
          const usage = await fetchUsage(key, { url: options.usageURL, timeoutMs: options.timeoutMs })
          guard(() => setState({ usage, error: null, loading: false, updatedAt: Date.now(), keyPresent: true }))
        } catch (error) {
          guard(() =>
            setState((previous) => ({
              ...previous,
              error: safeError(error, key),
              loading: false,
              updatedAt: Date.now(),
              keyPresent: true,
            })),
          )
        }
      })().finally(() => {
        pending = null
      })
      return pending
    }

    const openViewer = () => {
      try {
        const current = typeof context.ui.panel?.current === "function" ? context.ui.panel.current() : null
        if (current?.name !== VIEWER_NAME) context.ui.panel.open(VIEWER_NAME, { presentation: "fullscreen" })
        void refresh()
      } catch (error) {
        toast(safeError(error))
      }
    }

    const offSidebar = context.ui.slot({
      append: "sidebar.content",
      render: () => jsx(GoSidebar, { state, open: openViewer, prefs, updatePrefs }),
    })
    const offPanel = context.ui.slot({
      append: "session.panel",
      render: (panel) =>
        h(Show, { when: () => panel?.name === VIEWER_NAME }, () =>
          jsx(GoViewer, { panel, state, models: modelState, local: localState, refresh }),
        ),
    })
    const offKeys = context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "go-usage.show",
          title: "View Go usage",
          group: "Go usage",
          palette: true,
          slash: { name: "go-usage", aliases: ["gousage"] },
          run: openViewer,
        },
      ],
      bindings: [],
    }))
    for (const off of [offSidebar, offPanel, offKeys]) if (typeof off === "function") cleanups.push(off)

    let stopEvents
    try {
      stopEvents = context.data.listen((envelope) => {
        const event = envelope?.details ?? envelope ?? {}
        const type = String(event?.type ?? event?.name ?? "")
        if (/session\.idle|server\.connected/.test(type)) void refresh()
      })
    } catch {}
    if (typeof stopEvents === "function") cleanups.push(stopEvents)

    const timer = setInterval(() => void refresh(), options.refreshMs)
    void refresh()

    return () => {
      disposed = true
      clearInterval(timer)
      for (const off of cleanups) {
        try {
          off()
        } catch {}
      }
    }
  },
})
