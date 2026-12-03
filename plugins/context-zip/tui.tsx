//
// TUI half of context-zip: the /cz slash command. Bare "/cz" opens the
// control menu; "/cz <args>" forwards the args to the server-side command, so
// every report renders through one path (the chat). Notifications raised by
// the server arrive over RPC and surface as toasts.
//
// Menus render in a /btw-style dialog (the host window layout extracted in
// msg-summary/tui.js and scheduler/tui.js — the msg-summary idiom): header
// row (title | … | esc), a scrollbox of rows up to 60% of the terminal (keys
// + wheel), footer key hints.  When the rows overflow the window a slim
// scrollbar rail slides in on the right — the host auto-shows it exactly then
// (see src/ui/scrollbar.ts).  Each row is the title plus its muted
// description, wrapped to as many lines as it needs — grouped under
// category headers, so the descriptions are readable at last:
// dialog.select() renders at the medium 60-column width and clips them to
// one line.  Dialog widths are hard-capped by core (medium 60 /
// large 88 / xlarge 116 columns) and dialog.set must run AFTER show —
// set-before-show renders at medium (msg-summary finding).  dialog.select()
// remains only as the fallback when the host lacks dialog.show.

import { jsx } from "@opentui/solid/jsx-runtime"
import type { JSX } from "@opentui/solid"
import { createSignal } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import { rpcDefinition, type RpcSnapshot } from "./src/rpc.js"
import { wrapLines } from "./src/ui/wrap.js"
import { scrollbarChrome, SCROLLBAR_COLS } from "./src/ui/scrollbar.js"
import { hoverGuard } from "./src/ui/pointer.js"
import { appendFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

// Breadcrumb trail (buttons/pinned-sessions idiom) — one TUI reload shows
// which stages ran and where it failed.
const TUI_LOG = join(tmpdir(), "opencode", "context-zip-tui.log")
function crumb(stage: string): void {
  try {
    mkdirSync(dirname(TUI_LOG), { recursive: true })
    appendFileSync(TUI_LOG, `${new Date().toISOString()} ${stage}\n`)
  } catch {}
}

type AnyRecord = Record<string, unknown>

interface RouterLike {
  ui: { router: { current: () => AnyRecord | undefined } }
}

function currentSessionID(context: RouterLike): string | undefined {
  const route = (context.ui.router.current as () => AnyRecord | undefined)()
  const id = route?.sessionID
  return typeof id === "string" ? id : undefined
}

// ---- /btw-style window plumbing (scheduler/tui.js idiom) ------------------

const DIALOG_SIZE = "xlarge"
const DIALOG_COLS = 116

function safe<T>(fn: () => T): T | undefined {
  try {
    return fn()
  } catch {
    return undefined
  }
}

function clip(text: unknown, max: number): string {
  const s = String(text ?? "")
  return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}…`
}

// The host ScrollBox forwards keys to its scrollbars, whose handleKeyPress
// treats up/down/j/k as ±1/5-viewport scrolls, pageup/pagedown as ±1/2 and
// home/end as whole-content jumps (@opentui/core ScrollBarRenderable).
// Those fire ALONGSIDE the keymap layers below and outrun the selection:
// the window crept one row per press while keepVisible snapped it back
// under the selection, so the marker appeared to jump to the top of the
// window on every press. Keys belong to the keymap layers alone; the
// wheel and the scrollbar rail keep their native scrolling (and mouse
// dragging). Shadow the
// handlers per instance — the prototype methods stay intact for other
// users of the class.
function silenceScrollKeys(scroller: unknown): void {
  const target = scroller as AnyRecord | undefined
  const bars = [target, target?.verticalScrollBar, target?.horizontalScrollBar].filter(
    (el): el is AnyRecord => typeof el === "object" && el !== null,
  )
  for (const name of ["handleKeyPress", "handleKeyDown"]) {
    for (const el of bars) {
      try {
        el[name] = () => {
          // Diagnostic breadcrumb: if this fires, the native scrollbar key
          // path is still being dispatched (and is being blocked here).
          crumb(`key-blocked ${name}`)
          return false
        }
      } catch {
        // A frozen instance just keeps its native behavior.
      }
    }
  }
  crumb(`silenced ${bars.length} nodes`)
}

// JSX helper (pinned-sessions / timeline idiom): getter-wrap function props
// for Solid reactivity; children pass through untouched (function children
// are reactive accessors in the OpenTUI JSX runtime).
function h(type: string | ((props: AnyRecord) => JSX.Element), props?: AnyRecord | null, ...children: unknown[]): JSX.Element {
  const p: AnyRecord = {}
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (typeof value === "function" && !key.startsWith("on") && key !== "children" && key !== "ref") {
        Object.defineProperty(p, key, { get: value as () => unknown, enumerable: true, configurable: true })
      } else {
        p[key] = value
      }
    }
  }
  if (children.length >= 1) p.children = children.length === 1 ? children[0] : children
  return jsx(type as never, p as never) as unknown as JSX.Element
}

interface MenuOption<V> {
  title: string
  description?: string
  value: V
  category?: string
}

type MenuCell =
  | { type: "header"; label: string; height: number; top: number }
  | { type: "row"; optionIndex: number; height: number; top: number; desc: string[] }
  | { type: "gap"; height: number; top: number }

// Flatten options into render cells: one muted header per category run, then
// one row per option — title line plus the description wrapped to the row
// budget (`descWidth` columns minus the 2-space indent).  Cell tops drive
// keepVisible.  With sectionGap the runs are visually separated by one blank
// line.
function planCells<V>(options: ReadonlyArray<MenuOption<V>>, sectionGap = false, descWidth = 80): {
  cells: MenuCell[]
  rowCell: number[]
  total: number
} {
  const cells: MenuCell[] = []
  const rowCell: number[] = []
  let top = 0
  let lastCategory: string | undefined
  options.forEach((option, optionIndex) => {
    const runStart = option.category !== lastCategory
    if (runStart && sectionGap && cells.length > 0) {
      cells.push({ type: "gap", height: 1, top })
      top += 1
    }
    if (option.category !== undefined && runStart) {
      cells.push({ type: "header", label: option.category, height: 1, top })
      top += 1
    }
    lastCategory = option.category
    const desc = option.description
      ? wrapLines(option.description, Math.max(8, descWidth - 2)).map((line) => `  ${line}`)
      : []
    const height = 1 + desc.length
    rowCell[optionIndex] = cells.length
    cells.push({ type: "row", optionIndex, height, top, desc })
    top += height
  })
  return { cells, rowCell, total: top }
}

// dialog.select resolves the option's `value` — or the option object itself
// on some wrapper versions (scheduler/msg-summary finding).
function pickValue<V>(value: unknown): V | undefined {
  return value == null ? undefined : ((typeof value === "object" ? (value as AnyRecord).value : value) as V)
}

export default Plugin.define({
  id: "context-zip",
  setup(context) {
    crumb("tui-setup")
    const client = context.client as unknown as {
      rpc: (def: unknown) => {
        snapshot: (input: { sessionID: string }) => Promise<RpcSnapshot>
        setManual: (input: { sessionID: string; enabled: boolean }) => Promise<{ manual: boolean }>
        setSupersession: (input: { sessionID: string; enabled: boolean }) => Promise<{ supersessionHints: boolean }>
        setArchive: (input: { sessionID: string; enabled: boolean }) => Promise<{ archiveSupersededReads: boolean }>
        setThreshold: (input: { sessionID: string; kind: string; model?: string; value: string }) => Promise<{
          nudgeFloor: string
          nudgeCeiling: string
          shrinkFloor: string
          models: Array<{ model: string; nudgeFloor: string; nudgeCeiling: string }>
        }>
        setSetting: (input: { sessionID: string; key: string; value: string }) => Promise<{ key: string; value: string }>
        setNotification: (input: { level: string; channel: string }) => Promise<{ notification: string; notificationType: string }>
        storeList: (input: { sessionID: string; query?: string }) => Promise<{
          entries: Array<{ id: string; kind: string; reason: string; tool: string; path?: string; chars: number; dropped?: boolean }>
        }>
        events: {
          on: (name: string, handler: (event: { data: Record<string, unknown> }) => void) => () => void
        }
      }
      session: {
        command: (input: { sessionID: string; name: string; text: string }) => Promise<unknown>
      }
    }
    const rpc = client.rpc(rpcDefinition())

    const offNotify = rpc.events.on("notify", (event) => {
      const data = event.data as {
        title?: string
        message: string
        variant?: "info" | "success" | "warning" | "error"
        duration?: number
      }
      context.ui.toast.show({
        title: data.title,
        message: data.message,
        variant: data.variant ?? "info",
        duration: data.duration,
      })
    })

    // /btw chrome mapping (msg-summary idiom): chrome from
    // theme.surface("dialog"), body over background.raised.high.
    // Theme colors are Effect-style `{buffer: [r,g,b,a]}` objects — the
    // renderer wants css strings (pathpick probe 2026-10-11: passing the raw
    // object yields the renderer's fallback color), so every theme value goes
    // through css() before it reaches a style.
    const themeRec = (): AnyRecord => context.theme as unknown as AnyRecord
    const path = (root: unknown, ...keys: string[]): unknown => {
      let value: unknown = root
      for (const key of keys) {
        if (value == null || typeof value !== "object") return undefined
        value = (value as AnyRecord)[key]
      }
      return value
    }
    const css = (color: unknown): string | undefined => {
      if (typeof color === "string" && color.length > 0) return color
      const buffer = (color as AnyRecord | undefined)?.buffer ?? color
      if (Array.isArray(buffer)) {
        const ch = (v: unknown): string =>
          Math.max(0, Math.min(255, Math.round(Number(v) || 0))).toString(16).padStart(2, "0")
        return `#${ch(buffer[0])}${ch(buffer[1])}${ch(buffer[2])}`
      }
      return undefined
    }
    const pickColor = (...values: unknown[]): string | undefined => {
      for (const value of values) {
        const color = css(value)
        if (color) return color
      }
      return undefined
    }
    const dlg = (): AnyRecord => {
      const t = themeRec()
      const surface = t.surface
      if (typeof surface === "function") {
        const r = (surface as (name: string) => unknown)("dialog")
        if (r && typeof r === "object") return r as AnyRecord
      }
      return t
    }
    const accent = (): string =>
      pickColor(path(themeRec(), "hue", "accent", "200"), path(themeRec(), "text", "action", "primary", "selected")) ?? "#fab283"
    const muted = (): string =>
      pickColor(path(dlg(), "text", "muted"), path(themeRec(), "text", "muted")) ?? "#808080"
    const base = (): string =>
      pickColor(path(dlg(), "text", "base"), path(themeRec(), "text", "base")) ?? "#eeeeee"
    const raised = (): string | undefined =>
      pickColor(path(themeRec(), "background", "raised", "high"))
    const termCols = (): number => {
      const width = Number((context.renderer as unknown as AnyRecord)?.width)
      return Number.isFinite(width) && width > 0 ? width : 80
    }
    const termRows = (): number => {
      const height = Number((context.renderer as unknown as AnyRecord)?.height)
      return Number.isFinite(height) && height > 0 ? height : 40
    }
    // Interior clip budget: dialog width (core caps it at termW-2) minus the
    // rows' 2+2 side padding and the "› " selection marker.
    const cols = (): number => Math.max(24, Math.min(DIALOG_COLS - 6, termCols() - 8))

    // Bump a host widget (prompt/confirm/select fallback) to the wide size.
    // The wrapper opens its dialog synchronously, so set-after-open follows
    // the host's show-then-set order.
    function wide<T>(open: () => Promise<T>): Promise<T> {
      const pending = open()
      safe(() => context.ui.dialog.set({ size: DIALOG_SIZE, centered: true }))
      return pending
    }

    // The shared /btw-style list window for every picker below.  Rows carry
    // their description under the title, wrapped to as many lines as the
    // xlarge interior budget needs (each rendered line is hard-capped to it
    // as well — Yoga does not shrink a text below its intrinsic width, so a
    // long line would push the "esc" hint out of the box; msg-summary
    // finding).  The wheel scrolls natively; the keys move the selection.
    function listDialog<V>(input: {
      title: string
      hint?: string
      closeLabel?: string
      current?: V
      /** Blank line between category runs — separates the sections. */
      sectionGap?: boolean
      options: ReadonlyArray<MenuOption<V>>
    }): Promise<V | undefined> {
      const { options } = input
      const show = safe(() => context.ui.dialog.show)
      if (typeof show !== "function") {
        return wide(() =>
          context.ui.dialog.select<V>({
            title: input.title,
            options: options.map((o) => ({ title: o.title, description: o.description, value: o.value, category: o.category })),
          }),
        ).then(pickValue<V>)
      }
      return new Promise((resolve) => {
        let settled = false
        const finish = (value: V | undefined) => {
          if (settled) return
          settled = true
          resolve(value)
          safe(() => context.ui.dialog.clear())
        }
        const [sel, setSel] = createSignal(0)
        // Hover may re-target the selection only on real pointer motion —
        // the host re-fires hover when the list scrolls under a parked
        // pointer, which threw the cursor off the just-revealed row
        // (src/ui/pointer.ts).
        const hover = hoverGuard()
        let scroller: AnyRecord | undefined
        // Row text budget: leave room for the overflow rail on the right
        // (src/ui/scrollbar.ts) so wrapped lines never run under it.
        const innerCols = (): number => Math.max(8, cols() - SCROLLBAR_COLS)
        // Heights are planned once, at open: a mid-dialog resize re-clips
        // the title but keeps the planned row heights.
        const { cells, rowCell, total } = planCells(options, input.sectionGap === true, innerCols())
        // Visible window: rows up to 60% of the terminal (/btw's own key
        // handling budget), at least 6 lines.
        const windowLines = (): number => Math.max(6, Math.min(total, Math.floor(termRows() * 0.6)))
        const keepVisible = () => {
          const cell = cells[rowCell[sel()]]
          const s = scroller
          if (!cell || !s) return
          const top = Number(safe(() => s.scrollTop)) || 0
          let branch = "none"
          let out = top
          if (cell.top < top) {
            branch = "pin-top"
            out = cell.top
            safe(() => {
              s.scrollTop = cell.top
            })
            hover.scrolled()
          } else if (cell.top + cell.height > top + windowLines()) {
            branch = "pin-bottom"
            out = cell.top + cell.height - windowLines()
            safe(() => {
              s.scrollTop = out
            })
            hover.scrolled()
          }
          // Diagnostic breadcrumb (selector-jump hunt): one line per
          // adjustment — sel, the cell's top/height in row lines, the
          // scrollTop read back, the believed window, the branch taken and
          // the scrollTop finally set.
          crumb(`kv sel=${sel()} top=${cell.top} h=${cell.height} scrollTop=${top} win=${windowLines()} ${branch} out=${out}`)
        }
        const move = (delta: number) => {
          const n = options.length
          if (n === 0) return
          setSel((prev) => (prev + delta + n) % n)
          crumb(`move d=${delta} sel=${sel()}`)
          keepVisible()
        }
        const mark = (index: number): string => {
          const option = options[index]
          if (!option) return ""
          const current = input.current !== undefined && option.value === input.current ? "  ✓" : ""
          return `${sel() === index ? "› " : "  "}${option.title}${current}`
        }
        const ListView = () => {
          // Keymap layers register from a mounted component and die with it
          // (mcp-toggle idiom) — these binds exist only while the dialog is up.
          context.keymap.layer(() => ({
            mode: "global",
            priority: 20,
            commands: [
              { id: "cz.list.down", title: "Next row", bind: "down", run: () => move(1) },
              { id: "cz.list.up", title: "Previous row", bind: "up", run: () => move(-1) },
              { id: "cz.list.down.j", title: "Next row", bind: "j", run: () => move(1) },
              { id: "cz.list.up.k", title: "Previous row", bind: "k", run: () => move(-1) },
              { id: "cz.list.page-down", title: "Page down", bind: "pagedown", run: () => move(Math.max(1, Math.floor(windowLines() / 2))) },
              { id: "cz.list.page-up", title: "Page up", bind: "pageup", run: () => move(-Math.max(1, Math.floor(windowLines() / 2))) },
              { id: "cz.list.home", title: "First row", bind: "home", run: () => { setSel(0); keepVisible() } },
              { id: "cz.list.end", title: "Last row", bind: "end", run: () => { setSel(options.length - 1); keepVisible() } },
              { id: "cz.list.choose", title: "Select", bind: "enter", run: () => finish(options[sel()]?.value) },
              { id: "cz.list.close", title: "Cancel", bind: "escape", run: () => finish(undefined) },
            ],
          }))
          return h(
            "box",
            { flexDirection: "column", gap: 1, paddingBottom: 1 },
            // Header row: title | … | "esc".
            h(
              "box",
              { flexDirection: "row", gap: 2, paddingLeft: 2, paddingRight: 2, height: 1 },
              h("text", { style: () => ({ fg: accent() }), height: 1, flexShrink: 0 }, h("b", {}, clip(input.title, Math.max(12, cols() - 12)))),
              h("text", { style: () => ({ fg: muted() }), height: 1, flexGrow: 1 }),
              h("text", { style: () => ({ fg: muted() }), height: 1, flexShrink: 0, onMouseUp: () => finish(undefined) }, "esc"),
            ),
            // Rows: category headers plus one entry per option — title line
            // and a muted description line, click or enter picks.
            h(
              "scrollbox",
              {
                ref: (r: unknown) => {
                  scroller = r as AnyRecord
                  silenceScrollKeys(scroller)
                },
                contentOptions: { minHeight: 0 },
                // Auto-visibility rail: appears when the rows overflow the
                // window, hides when they fit (src/ui/scrollbar.ts).
                scrollbarOptions: scrollbarChrome(),
                maxHeight: () => Math.min(total, windowLines()) + 2,
                backgroundColor: () => raised(),
              },
              h(
                "box",
                { flexDirection: "column", paddingLeft: 2, paddingRight: 2, paddingTop: 1, paddingBottom: 1 },
                ...cells.map((cell) => {
                  if (cell.type === "gap") {
                    // Blank separator line between category runs.
                    return h("box", { flexDirection: "row", height: 1 })
                  }
                  if (cell.type === "header") {
                    return h(
                      "box",
                      { flexDirection: "row", height: 1 },
                      h(
                        "text",
                        { style: () => ({ fg: muted() }), height: 1, wrapMode: "none", truncate: true },
                        clip(cell.label, innerCols()),
                      ),
                    )
                  }
                  const option = options[cell.optionIndex]
                  const selected = () => sel() === cell.optionIndex
                  return h(
                    "box",
                    {
                      flexDirection: "column",
                      height: cell.height,
                      onMouseOver: (event?: { x?: number; y?: number }) => {
                        // Guarded hover (pointer.ts): synthetic re-targets
                        // from our own scrolls keep the keyboard selection
                        // where it is; only real pointer motion re-targets.
                        const x = Number(event?.x)
                        const y = Number(event?.y)
                        if (!hover.hover(x, y)) {
                          crumb(`hover-ignored opt=${cell.optionIndex} x=${x} y=${y}`)
                          return
                        }
                        crumb(`hover opt=${cell.optionIndex}`)
                        setSel(cell.optionIndex)
                      },
                      onMouseUp: () => finish(option?.value),
                    },
                    h(
                      "text",
                      { style: () => ({ fg: selected() ? accent() : base() }), height: 1, wrapMode: "none", truncate: true },
                      () => clip(mark(cell.optionIndex), innerCols()),
                    ),
                    // Pre-wrapped description lines (planned alongside the
                    // row height); truncate is only a resize safety net.
                    ...cell.desc.map((line) =>
                      h("text", { style: () => ({ fg: muted() }), height: 1, wrapMode: "none", truncate: true }, line),
                    ),
                  )
                }),
              ),
            ),
            // Footer row: key hints.
            h(
              "box",
              { flexDirection: "row", gap: 3, paddingLeft: 2, paddingRight: 2, height: 1 },
              h("text", { style: () => ({ fg: muted() }), height: 1 }, input.hint ?? "enter select"),
              h("text", { style: () => ({ fg: muted() }), height: 1 }, `↑/↓ move · esc ${input.closeLabel ?? "cancel"}`),
            ),
          )
        }
        safe(() => context.ui.dialog.show(() => h(ListView, {})))
        // The host sets the size AFTER show (set-before-show renders at the
        // medium width) — same order as the built-in /btw window.
        safe(() => context.ui.dialog.set({ size: DIALOG_SIZE, centered: true }))
      })
    }

    // One-liners toast; real reports open a read-only /btw text window.
    // Report rows are TEXT, never menu items: no selection marker, no hover
    // highlight, no click target (the stats rows looked actionable before).
    // Nothing is ever posted into the session — a synthetic message is
    // visible ("◈context-zip") and starts a spurious model turn.
    const showReport = (title: string, report: string, closeLabel = "back", onFullscreen?: () => void): Promise<void> => {
      if (!report.includes("\n")) {
        context.ui.toast.show({ title: "context-zip", message: report, variant: "info", duration: 4000 })
        return Promise.resolve()
      }
      const lines = report.split("\n")
      return new Promise((resolve) => {
        let settled = false
        let scroller: { scrollTop?: number } | undefined
        const finish = (): void => {
          if (settled) return
          settled = true
          resolve()
          safe(() => context.ui.dialog.clear())
        }
        const scrollBy = (delta: number): void => {
          const el = scroller
          if (!el) return
          const top = Number(safe(() => el.scrollTop)) || 0
          el.scrollTop = Math.max(0, top + delta)
        }
        const viewRows = Math.max(5, Math.min(lines.length, Math.floor(termRows() * 0.6)))
        const ReportView = () => {
          // Keymap layer lives in the mounted component and dies with it.
          context.keymap.layer(() => ({
            mode: "global",
            priority: 20,
            commands: [
              { id: "cz.report.down", title: "Scroll down", bind: "down", run: () => scrollBy(1) },
              { id: "cz.report.up", title: "Scroll up", bind: "up", run: () => scrollBy(-1) },
              { id: "cz.report.page-down", title: "Page down", bind: "pagedown", run: () => scrollBy(viewRows) },
              { id: "cz.report.page-up", title: "Page up", bind: "pageup", run: () => scrollBy(-viewRows) },
              { id: "cz.report.full", title: "Full screen", bind: "f", run: () => onFullscreen?.() },
              { id: "cz.report.close", title: "Close", bind: "escape", run: finish },
            ],
          }))
          return h(
            "box",
            { flexDirection: "column", gap: 1, paddingBottom: 1 },
            h(
              "box",
              { flexDirection: "row", gap: 2, paddingLeft: 2, paddingRight: 2, height: 1 },
              h("text", { style: () => ({ fg: accent() }), height: 1, flexShrink: 0 }, h("b", {}, clip(title, Math.max(12, cols() - 12)))),
              h("text", { style: () => ({ fg: muted() }), height: 1, flexGrow: 1 }),
              h("text", { style: () => ({ fg: muted() }), height: 1, flexShrink: 0, onMouseUp: finish }, "esc"),
            ),
            h(
              "scrollbox",
              {
                ref: (r: { scrollTop?: number }) => {
                  scroller = r
                  silenceScrollKeys(scroller)
                },
                contentOptions: { minHeight: 0 },
                scrollbarOptions: scrollbarChrome(),
                maxHeight: () => viewRows + 2,
                backgroundColor: () => raised(),
              },
              h(
                "box",
                { flexDirection: "column", paddingLeft: 2, paddingRight: 2, paddingTop: 1, paddingBottom: 1 },
                ...lines.map((line) =>
                  h(
                    "text",
                    { style: () => ({ fg: base() }), height: 1, wrapMode: "none", truncate: true },
                    clip(line || " ", Math.max(8, cols() - SCROLLBAR_COLS)),
                  ),
                ),
              ),
            ),
            h(
              "box",
              { flexDirection: "row", gap: 3, paddingLeft: 2, paddingRight: 2, height: 1 },
              h("text", { style: () => ({ fg: muted() }), height: 1 }, "read-only"),
              ...(onFullscreen ? [h("text", { style: () => ({ fg: muted() }), height: 1 }, "f full screen")] : []),
              h("text", { style: () => ({ fg: muted() }), height: 1 }, `↑/↓ scroll · esc ${closeLabel}`),
            ),
          )
        }
        safe(() => context.ui.dialog.show(() => h(ReportView, {})))
        safe(() => context.ui.dialog.set?.({ size: DIALOG_SIZE, centered: true }))
      })
    }

    const run = async (name: "cz" | "cz-compress", text: string, closeLabel = "back"): Promise<void> => {
      const sessionID = currentSessionID(context)
      if (!sessionID) {
        context.ui.toast.show({ title: "context-zip", message: "Open a session first.", variant: "warning" })
        return
      }
      try {
        const command = (rpc as unknown as {
          command: (input: { sessionID: string; name: string; text: string }) => Promise<{ report: string }>
        }).command
        const result = await command({ sessionID, name, text })
        await showReport(name === "cz" ? "context-zip" : "context-zip · compress", result.report, closeLabel)
      } catch (error) {
        context.ui.toast.show({
          title: "context-zip",
          message: `Command failed: ${error instanceof Error ? error.message : String(error)}`,
          variant: "error",
        })
      }
    }

    // One archive item in a read-only window: identity + reason, size in
    // chars/tokens and timestamp, the fold's summary and uncompressed →
    // compressed token sizes when the item is a compressed source, then the
    // stored original (capped at MAX_ITEM_LINES with a pointer to the rest).
    const showItem = async (sessionID: string, id: string): Promise<void> => {
      const MAX_ITEM_LINES = 400
      try {
        const get = (rpc as unknown as {
          storeGet: (input: { sessionID: string; id: string }) => Promise<{
            found: boolean
            id?: string
            kind?: string
            reason?: string
            tool?: string
            path?: string
            chars?: number
            madeAt?: number
            dropped?: boolean
            text?: string
            blockNo?: number
            mode?: string
            topic?: string
            sourceTokens?: number
            resultTokens?: number
            summary?: string
          }>
        }).storeGet
        const item = await get({ sessionID, id })
        if (!item.found || typeof item.text !== "string") {
          context.ui.toast.show({
            title: "context-zip",
            message: `${id} is not retrievable (dropped or evicted).`,
            variant: "warning",
          })
          return
        }
        const fmt = (n: number) => n.toLocaleString()
        const lines: string[] = []
        lines.push(`${item.id}  ${item.kind}  ${item.tool}  ${item.path ?? "-"}`)
        lines.push(`${item.reason ?? ""}${item.dropped ? "  [dropped]" : ""}`)
        lines.push(
          `${fmt(item.chars ?? 0)} chars \u00b7 ~${fmt(Math.round((item.chars ?? 0) / 4))} tokens \u00b7 ${new Date(item.madeAt ?? 0).toLocaleString()}`,
        )
        if (item.blockNo !== undefined) {
          lines.push(
            `fold: ${fmt(item.sourceTokens ?? 0)} \u2192 ${fmt(item.resultTokens ?? 0)} tokens \u00b7 block #${item.blockNo}${item.mode ? ` (${item.mode})` : ""}`,
          )
          lines.push(`topic: ${item.topic ?? ""}`)
          lines.push("")
          lines.push("-- summary --")
          for (const line of (item.summary ?? "").split("\n")) lines.push(line)
        }
        lines.push("")
        lines.push("-- original text --")
        const textLines = item.text.split("\n")
        for (const line of textLines.slice(0, MAX_ITEM_LINES)) lines.push(line)
        if (textLines.length > MAX_ITEM_LINES) {
          lines.push("")
          lines.push(`... ${fmt(textLines.length - MAX_ITEM_LINES)} more lines (full original: context_retrieve {"id":"${item.id}"})`)
        }
        await showReport(`${item.id} \u00b7 ${item.tool}`, lines.join("\n"), "back", () => openViewer(`${item.id} · ${item.tool}`, lines))
      } catch (error) {
        context.ui.toast.show({
          title: "context-zip",
          message: `Item unavailable: ${error instanceof Error ? error.message : String(error)}`,
          variant: "error",
        })
      }
    }

    const browseStore = async (sessionID: string): Promise<void> => {
      // Esc unwinds exactly one level: entries list → choice list → menu.
      for (;;) {
        const choice = await listDialog<"all" | "search">({
          title: "context-zip · archive",
          hint: "enter open",
          closeLabel: "back",
          options: [
            { title: "List everything", description: "Every stored original, newest first", value: "all" },
            { title: "Search…", description: "Find by substring or /regex/", value: "search" },
          ],
        })
        if (!choice) return
        let query: string | undefined
        if (choice === "search") {
          query = (await wide(() => context.ui.dialog.prompt({ title: "Search the archive", description: "Substring or /regex/" }))) ?? undefined
          if (!query) continue
        }
        try {
          for (;;) {
            const { entries } = await rpc.storeList({ sessionID, query })
            if (entries.length === 0) {
              await wide(() => context.ui.dialog.alert({ title: "context-zip · archive", message: "Nothing to show." }))
              break
            }
            const picked = await listDialog<string>({
              title: `context-zip · archive (${entries.length})`,
              hint: "enter show",
              closeLabel: "back",
              options: entries.slice(0, 200).map((e) => ({
                title: `${e.id}  ${e.tool}${e.dropped ? "  [dropped]" : ""}`,
                description: `${e.path ?? "-"} · ${e.chars} chars · ${e.kind} (${e.reason})`,
                value: e.id,
              })),
            })
            if (!picked) break
            await showItem(sessionID, picked)
          }
        } catch (error) {
          context.ui.toast.show({
            title: "context-zip",
            message: `Archive unavailable: ${error instanceof Error ? error.message : String(error)}`,
            variant: "error",
          })
          return
        }
      }
    }

    // Per-model threshold overrides (they win outright over the globals).
    const editModel = async (sessionID: string, model: string): Promise<void> => {
      for (;;) {
        const snap = await rpc.snapshot({ sessionID })
        const entry = snap.models.find((m) => m.model === model)
        const pick = await listDialog<string>({
          title: `Thresholds · ${model}`,
          hint: "enter edit",
          closeLabel: "back",
          options: [
            { title: `Nudging begins: ${entry?.nudgeFloor ?? "global"}`, description: "Empty value removes this override.", value: "floor" },
            { title: `More pressing at: ${entry?.nudgeCeiling ?? "global"}`, description: "Empty value removes this override.", value: "ceiling" },
            { title: "Remove all overrides for this model", description: "Back to the global thresholds", value: "clear" },
            { title: "Back", description: "Return to the model list", value: "back" },
          ],
        })
        if (!pick || pick === "back") return
        try {
          if (pick === "clear") {
            await rpc.setThreshold({ sessionID, kind: "nudgeFloor", model, value: "" })
            await rpc.setThreshold({ sessionID, kind: "nudgeCeiling", model, value: "" })
            continue
          }
          const current = pick === "floor" ? entry?.nudgeFloor : entry?.nudgeCeiling
          const value =
            (await wide(() =>
              context.ui.dialog.prompt({
                title: pick === "floor" ? "Nudging begins" : "More pressing at",
                description: `Tokens or 50% — now ${current ?? "global"}. Empty removes the override.`,
              }),
            )) ?? undefined
          if (value === undefined) continue
          await rpc.setThreshold({
            sessionID,
            kind: pick === "floor" ? "nudgeFloor" : "nudgeCeiling",
            model,
            value,
          })
        } catch (error) {
          context.ui.toast.show({
            title: "context-zip",
            message: `Threshold unavailable: ${error instanceof Error ? error.message : String(error)}`,
            variant: "error",
          })
        }
      }
    }

    const modelThresholds = async (sessionID: string): Promise<void> => {
      for (;;) {
        const snap = await rpc.snapshot({ sessionID })
        const pick = await listDialog<string>({
          title: "Per-model overrides",
          hint: "enter edit",
          closeLabel: "back",
          options: [
            ...snap.models.map((m) => ({
              title: m.model,
              description: `nudging begins ${m.nudgeFloor} · more pressing ${m.nudgeCeiling}`,
              value: `model:${m.model}`,
            })),
            { title: "Add per-model override…", description: "Name a model, then set its thresholds", value: "add" },
            { title: "Back", description: "Return to settings", value: "back" },
          ],
        })
        if (!pick || pick === "back") return
        if (pick === "add") {
          const model =
            (await wide(() =>
              context.ui.dialog.prompt({ title: "Model key", description: "e.g. acme/model-m" }),
            )) ?? ""
          if (!model.trim()) continue
          await editModel(sessionID, model.trim())
          continue
        }
        await editModel(sessionID, pick.slice("model:".length))
      }
    }

    // One knob for the user's mental model: Automatic (folds happen on their
    // own as the context grows), Manual (only on request), Off (the plugin
    // goes inert everywhere). It maps onto the two underlying switches —
    // pluginEnabled (global) and manual (per session) — so the menu never
    // shows more than this one control.
    const modeOf = (snap: { pluginEnabled: boolean; manual: boolean }): string =>
      snap.pluginEnabled ? (snap.manual ? "Manual" : "Automatic") : "Off"

    const pickMode = async (sessionID: string): Promise<void> => {
      let snap: RpcSnapshot | undefined
      try {
        snap = await rpc.snapshot({ sessionID })
      } catch {
        snap = undefined
      }
      const current = snap ? (snap.pluginEnabled ? (snap.manual ? "manual" : "auto") : "off") : undefined
      const pick = await listDialog<string>({
        title: "Compression mode",
        hint: "enter set",
        closeLabel: "back",
        current,
        options: [
          { title: "Automatic", description: "The model compresses on its own as the context grows. (this session)", value: "auto" },
          { title: "Manual", description: "Compress only when you ask — /cz compress. (this session)", value: "manual" },
          { title: "Off", description: "Disable context-zip everywhere: no view cleanup, no compression.", value: "off" },
        ],
      })
      if (!pick || pick === current) return
      try {
        if (pick === "off") {
          await run("cz", "off")
          return
        }
        if (snap && !snap.pluginEnabled) await run("cz", "on")
        await rpc.setManual({ sessionID, enabled: pick === "manual" })
      } catch (error) {
        context.ui.toast.show({
          title: "context-zip",
          message: `Mode unavailable: ${error instanceof Error ? error.message : String(error)}`,
          variant: "error",
        })
      }
    }

    // Generic rows from the schema-backed settings catalog (settingsmap.ts),
    // folded into the menu by category so the grouping stays readable.
    const settingRows = (
      snap: RpcSnapshot,
      category: string,
    ): Array<{ title: string; description: string; value: string; category: string }> =>
      snap.settings
        .filter((s) => s.category === category)
        .map((s) => ({
          title: `${s.label}: ${s.kind === "boolean" ? (s.value === "true" ? "ON" : "OFF") : clip(s.value, 60)}`,
          description: s.description,
          value: `cfg:${s.key}`,
          category: s.category,
        }))

    // Editor for one catalog row: booleans toggle, choices pick, everything
    // else prompts. Empty text restores the key's default ("none" clears a list).
    const editSetting = async (sessionID: string, row: RpcSnapshot["settings"][number]): Promise<void> => {
      if (row.kind === "boolean") {
        await rpc.setSetting({ sessionID, key: row.key, value: row.value === "true" ? "false" : "true" })
        return
      }
      if (row.kind === "choice") {
        const pick = await listDialog<string>({
          title: row.label,
          hint: "enter set",
          closeLabel: "back",
          current: row.value,
          options: (row.options ?? []).map((o) => ({ title: o, value: o })),
        })
        if (pick) await rpc.setSetting({ sessionID, key: row.key, value: pick })
        return
      }
      const hint =
        row.kind === "list"
          ? `Comma-separated; "none" clears — now: ${row.value}.`
          : `Now: ${row.value}.`
      const value =
        (await wide(() =>
          context.ui.dialog.prompt({ title: row.label, description: `${hint} Empty restores the default.` }),
        )) ?? undefined
      if (value === undefined) return
      await rpc.setSetting({ sessionID, key: row.key, value })
    }

    const settings = async (sessionID: string): Promise<void> => {
      for (;;) {
        let snap: RpcSnapshot
        try {
          snap = await rpc.snapshot({ sessionID })
        } catch (error) {
          context.ui.toast.show({
            title: "context-zip",
            message: `Settings unavailable: ${error instanceof Error ? error.message : String(error)}`,
            variant: "error",
          })
          return
        }
        const pick = await listDialog<string>({
          title: "context-zip · settings",
          hint: "enter toggle",
          closeLabel: "back",
          sectionGap: true,
          options: [
            {
              title: `Compression mode: ${modeOf(snap)}`,
              description: "Automatic / Manual (this session) · Off disables it everywhere.",
              value: "mode",
              category: "this session",
            },
            {
              title: `Superseded-read hints: ${snap.supersessionHints ? "ON" : "OFF"}`,
              description: "Steer compression toward pre-edit file reads first.",
              value: "supersession",
              category: "this session",
            },
            {
              title: `Archive superseded reads: ${snap.archiveSupersededReads ? "ON" : "OFF"}`,
              description: "Stub old file reads in the view; originals stay retrievable.",
              value: "archive",
              category: "this session",
            },
            {
              title: `Nudging begins: ${snap.nudgeFloor}`,
              description: "Gentle reminders begin at this size (tokens or 50%).",
              value: "thr-floor",
              category: "how often compression triggers",
            },
            {
              title: `More pressing at: ${snap.nudgeCeiling}`,
              description: "Firm compression pressure starts at this size (tokens or 50%).",
              value: "thr-ceiling",
              category: "how often compression triggers",
            },
            {
              title: `Per-model overrides…${snap.models.length > 0 ? ` (${snap.models.length})` : ""}`,
              description: "Thresholds that win outright for one model.",
              value: "thr-models",
              category: "how often compression triggers",
            },
            ...settingRows(snap, "how often compression triggers"),
            {
              title: `Minimum compression: ${snap.shrinkFloor}%`,
              description: "Summaries must come out at least this percent lighter.",
              value: "thr-shrink",
              category: "how much each sweep removes",
            },
            ...settingRows(snap, "how much each sweep removes"),
            ...settingRows(snap, "what survives compression"),
            {
              title: `Notifications: ${snap.notification} (via ${snap.notificationType})`,
              description: "What the plugin posts after compressions and sweeps.",
              value: "notify-level",
              category: "the plugin · all sessions",
            },
            {
              title: `Notification channel: ${snap.notificationType}`,
              description: "chat posts into the transcript, toast pops up briefly.",
              value: "notify-channel",
              category: "the plugin · all sessions",
            },
            ...settingRows(snap, "the plugin · all sessions"),
            ...settingRows(snap, "diagnostics"),
            { title: "Back", description: "Return to the main menu", value: "close" },
          ],
        })
        if (!pick || pick === "close") return
        try {
          if (pick === "mode") await pickMode(sessionID)
          if (pick === "supersession") await rpc.setSupersession({ sessionID, enabled: !snap.supersessionHints })
          if (pick === "archive") await rpc.setArchive({ sessionID, enabled: !snap.archiveSupersededReads })
          if (pick === "notify-level") {
            const level = await listDialog<string>({
              title: "Notification verbosity",
              hint: "enter set",
              closeLabel: "back",
              current: snap.notification,
              options: [
                { title: "off", description: "Stay silent.", value: "off" },
                { title: "minimal", description: "One metric line per event.", value: "minimal" },
                { title: "detailed", description: "Per-block and per-item lines.", value: "detailed" },
              ],
            })
            if (level) await rpc.setNotification({ level, channel: snap.notificationType })
          }
          if (pick === "notify-channel") {
            const channel = await listDialog<string>({
              title: "Notification channel",
              hint: "enter set",
              closeLabel: "back",
              current: snap.notificationType,
              options: [
                { title: "chat", description: "Posts into the transcript.", value: "chat" },
                { title: "toast", description: "Brief pop-up.", value: "toast" },
              ],
            })
            if (channel) await rpc.setNotification({ level: snap.notification, channel })
          }
          if (pick === "thr-floor" || pick === "thr-ceiling" || pick === "thr-shrink") {
            const kind = pick === "thr-floor" ? "nudgeFloor" : pick === "thr-ceiling" ? "nudgeCeiling" : "shrinkFloor"
            const value =
              (await wide(() =>
                context.ui.dialog.prompt({
                  title:
                    pick === "thr-shrink"
                      ? "Minimum % compression"
                      : pick === "thr-floor"
                        ? "Nudging begins"
                        : "More pressing at",
                  description:
                    pick === "thr-shrink"
                      ? `0-100 — now ${snap.shrinkFloor}%.`
                      : `Tokens or 50% — now ${pick === "thr-floor" ? snap.nudgeFloor : snap.nudgeCeiling}.`,
                }),
              )) ?? undefined
            if (value !== undefined && value.trim().length > 0) await rpc.setThreshold({ sessionID, kind, value })
          }
          if (pick === "thr-models") await modelThresholds(sessionID)
          if (pick.startsWith("cfg:")) {
            const row = snap.settings.find((s) => s.key === pick.slice("cfg:".length))
            if (row) await editSetting(sessionID, row)
          }
        } catch (error) {
          context.ui.toast.show({
            title: "context-zip",
            message: `Settings unavailable: ${error instanceof Error ? error.message : String(error)}`,
            variant: "error",
          })
        }
      }
    }

    const pickTarget = async (sessionID: string, releasing: boolean): Promise<void> => {
      // Esc unwinds one level (picker → menu); after an action the picker
      // re-opens refreshed, so its list reflects the change.
      for (;;) {
        try {
          const snap = await rpc.snapshot({ sessionID })
          const targets = snap.targets
          if (targets.length === 0) {
            await wide(() =>
              context.ui.dialog.alert({
                title: "context-zip",
                message: releasing ? "No summary blocks are active." : "No summary blocks to re-apply.",
              }),
            )
            return
          }
          const picked = await listDialog<number>({
            title: releasing ? "Release a summary block" : "Re-apply a summary block",
            hint: "enter run",
            closeLabel: "back",
            options: targets.map((t) => ({
              title: `#${t.displayId}  ${t.topic}`,
              description: `~${Math.round(t.sourceTokens / 100) / 10}K folded${t.grouped ? ` · batch #${t.batchNo}` : ""}`,
              value: t.displayId,
            })),
          })
          if (picked === undefined) return
          await run("cz", `${releasing ? "decompress" : "recompress"} ${picked}`)
        } catch (error) {
          context.ui.toast.show({
            title: "context-zip",
            message: `Targets unavailable: ${error instanceof Error ? error.message : String(error)}`,
            variant: "error",
          })
          return
        }
      }
    }

    const openMenu = async (sessionID: string): Promise<void> => {
      // Mode next to its row; a failed snapshot just leaves the row plain.
      let modeState = ""
      try {
        const snap = await rpc.snapshot({ sessionID })
        modeState = ` · ${modeOf(snap)}`
      } catch {
        modeState = ""
      }
      const action = await listDialog<string>({
        title: "context-zip",
        hint: "enter open",
        closeLabel: "close",
        options: [
          { title: "Context breakdown", description: "Token usage of the current view", value: "context", category: "reports" },
          { title: "Stats", description: "Compression and pruning stats", value: "stats", category: "reports" },
          { title: "Archive browser", description: "List or search stored originals", value: "store", category: "reports" },
          { title: `Compression mode${modeState}`, description: "Automatic, Manual (only when you ask), or Off", value: "mode", category: "compression" },
          { title: "Compress now", description: "Ask the model to compress", value: "compress", category: "compression" },
          { title: "Compress with focus…", description: "Add a keep-hint", value: "compress-focus", category: "compression" },
          { title: "Re-distil summaries", description: "Tighten accumulated summaries (last resort)", value: "redistil", category: "compression" },
          { title: "Release summary…", description: "Restore a compressed range", value: "decompress", category: "compression" },
          { title: "Re-apply summary…", description: "Fold a released range again", value: "recompress", category: "compression" },
          { title: "Sweep tool outputs", description: "Archive outputs since the last user message", value: "sweep", category: "maintenance" },
          { title: "Settings…", description: "Session and plugin settings", value: "settings", category: "maintenance" },
          { title: "Storage sweep", description: "Drop state of deleted sessions", value: "gc", category: "maintenance" },
          { title: "Help", description: "Command list", value: "help", category: "maintenance" },
        ],
      })
      if (!action) return
      switch (action) {
        case "context":
        case "stats":
        case "sweep":
        case "gc":
        case "help":
        case "redistil":
          await run("cz", action)
          break
        case "store":
          await browseStore(sessionID)
          break
        case "compress":
          await run("cz-compress", "")
          break
        case "compress-focus": {
          const focus = await wide(() =>
            context.ui.dialog.prompt({
              title: "Compress with focus",
              description: "What must stay uncompressed or be preserved verbatim?",
            }),
          )
          if (focus !== undefined) await run("cz-compress", focus)
          break
        }
        case "decompress":
          await pickTarget(sessionID, true)
          break
        case "recompress":
          await pickTarget(sessionID, false)
          break
        case "settings":
          await settings(sessionID)
          break
        case "mode":
          await pickMode(sessionID)
          break
      }
      // One step back: every completed action re-opens the menu; esc from
      // the menu itself (level 1) exits.
      await openMenu(sessionID)
    }

    // Full-screen viewer for long texts (archive-item originals): the
    // session.panel slot idiom (opencode-activity-box) — the panel owns the
    // screen and its keymap layer while open. Content is set before opening;
    // the render reads it once per panel open.
    let viewerContent: { title: string; lines: string[] } | null = null
    const openViewer = (title: string, lines: string[]): void => {
      viewerContent = { title, lines }
      safe(() =>
        (context.ui as unknown as {
          panel?: { open: (name: string, options: { presentation: string }) => void }
        }).panel?.open("cz-item", { presentation: "fullscreen" }),
      )
    }
    context.ui.slot({
      append: "session.panel",
      render: (panelInput) => {
        const panel = panelInput as unknown as { name: string; width?: number; close: () => void }
        const item = viewerContent
        if (!item || panel.name !== "cz-item") return h("box", { width: 0, height: 0 })
        let vscroller: { scrollTop?: number } | undefined
        const vscroll = (delta: number): void => {
          const el = vscroller
          if (!el) return
          const top = Number(safe(() => el.scrollTop)) || 0
          el.scrollTop = Math.max(0, top + delta)
        }
        const vcols = Math.max(20, (panel.width ?? 80) - 4)
        const vrows = Math.max(5, (safe(() => context.renderer.height) ?? 40) - 5)
        const Viewer = (): JSX.Element => {
          context.keymap.layer(() => ({
            mode: "global",
            priority: 20,
            commands: [
              { id: "cz.viewer.down", title: "Scroll down", bind: "down", run: () => vscroll(1) },
              { id: "cz.viewer.up", title: "Scroll up", bind: "up", run: () => vscroll(-1) },
              { id: "cz.viewer.page-down", title: "Page down", bind: "pagedown", run: () => vscroll(vrows) },
              { id: "cz.viewer.page-up", title: "Page up", bind: "pageup", run: () => vscroll(-vrows) },
              { id: "cz.viewer.close", title: "Close", bind: "escape", run: () => panel.close() },
            ],
          }))
          return h(
            "box",
            { flexDirection: "column", gap: 1, paddingBottom: 1 },
            h(
              "box",
              { flexDirection: "row", gap: 2, paddingLeft: 2, paddingRight: 2, height: 1 },
              h("text", { style: () => ({ fg: accent() }), height: 1, flexShrink: 0 }, h("b", {}, clip(item.title, Math.max(12, vcols - 12)))),
              h("text", { style: () => ({ fg: muted() }), height: 1, flexGrow: 1 }),
              h("text", { style: () => ({ fg: muted() }), height: 1, flexShrink: 0, onMouseUp: () => panel.close() }, "esc"),
            ),
            h(
              "scrollbox",
              {
                ref: (r: { scrollTop?: number }) => {
                  vscroller = r
                  silenceScrollKeys(vscroller)
                },
                contentOptions: { minHeight: 0 },
                scrollbarOptions: scrollbarChrome(),
                maxHeight: () => vrows + 2,
                backgroundColor: () => raised(),
              },
              h(
                "box",
                { flexDirection: "column", paddingLeft: 2, paddingRight: 2, paddingTop: 1, paddingBottom: 1 },
                ...item.lines.map((line) =>
                  h(
                    "text",
                    { style: () => ({ fg: base() }), height: 1, wrapMode: "none", truncate: true },
                    clip(line || " ", Math.max(8, vcols - SCROLLBAR_COLS)),
                  ),
                ),
              ),
            ),
            h(
              "box",
              { flexDirection: "row", gap: 3, paddingLeft: 2, paddingRight: 2, height: 1 },
              h("text", { style: () => ({ fg: muted() }), height: 1 }, "full screen"),
              h("text", { style: () => ({ fg: muted() }), height: 1 }, "↑/↓ scroll · esc close"),
            ),
          )
        }
        return h(Viewer, {})
      },
    })

    // Keymap layers register from a mounted component and are released with
    // it; registering from setup scope leaks an undisposable entry.
    context.ui.slot({
      append: "app",
      render: () => {
        crumb("tui-render")
        context.keymap.layer(() => ({
          // mode is required for the slash entry to surface (every slash
          // layer in the house sets it; without it /cz never appeared).
          mode: "global",
          commands: [
            {
              id: "cz.panel",
              title: "context-zip",
              description: "Context zipper: compress, archive, and inspect the session",
              group: "context-zip",
              palette: true as const,
              slash: { name: "cz", arguments: true as const },
              run: (input?: string) => {
                const args = (input ?? "").trim()
                const sessionID = currentSessionID(context)
                if (!sessionID) {
                  context.ui.toast.show({ title: "context-zip", message: "Open a session first.", variant: "warning" })
                  return
                }
                if (args.length > 0) {
                  void run("cz", args, "close")
                  return
                }
                void openMenu(sessionID)
              },
            },
          ],
        }))
        crumb("tui-keymap")
        return null
      },
    })

    return () => {
      offNotify()
    }
  },
})
