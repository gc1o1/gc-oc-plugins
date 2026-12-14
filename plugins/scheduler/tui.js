// scheduler/tui.js — TUI half of the scheduler plugin: dialog-driven
// management of the scheduled prompts the server half (index.js) fires.
// Independent of the companion TUI.
//
// Triggers:
//   /sched       (palette "Scheduled prompts") — list entries, act on one
//   /schedadd    (palette "New scheduled prompt") — create one
//
// Lists render in a /btw-style dialog (the host window layout extracted
// from the OpenCode 2.0.24 binary — msg-summary/tui.js idiom): header row
// (title | … | esc), a scrollbox of rows up to 60% of the terminal (keys +
// wheel), footer key hints.  The picker's rows are sectioned by target
// session (header = the session title) with the prompt on the left and the
// When right-aligned; `n` creates a schedule, escape closes (no New/Close
// rows).  dialog.select() is only the fallback: its
// wrapper ignores the documented `actions` field, crashes on a `label`
// option field (mcp-toggle / msg-summary findings) and renders at the
// medium 60-column width, clipping the prompt/When columns the rows
// carry.  Dialog widths are hard-capped by core (medium 60 / large 88 /
// xlarge 116 columns) and dialog.set must run AFTER show — set-before-show
// renders at medium (msg-summary finding).  Slash names are plugin-prefixed
// (`sched*`) so core's own commands never clash (timeline renamed its RPC
// method for the same reason).
//
// Prompt text (new + edit) opens a growing multi-line editor instead of
// dialog.prompt: the core prompt input is one fixed row (height 1,
// wrapMode "none" in the 2.0.24 binary) and clips long prompts.  The
// editor is a textarea (the binary's own edit widgets idiom) opening 4
// rows tall and growing with the wrapped text up to 12.  It behaves like
// a normal text box: Enter (also Shift+Enter) inserts a newline and Esc
// exits SAVING the current text.  Enter needs the dialog's keymap layer —
// the key arrives as "enter" (the bind name the picker's proven
// sched.list.choose uses), while the widget's own default map only binds
// return/kpenter/linefeed, which is why plain Enter was dead and ctrl+j
// ("linefeed") worked.  Element onKeyDown
// props are not a reliable key channel on this host (no sibling plugin uses
// them — every key goes through context.keymap), which is why enter-save
// was silently dead and the old esc-cancel silently discarded edits
// (scheduler.log showed only editorPrompt.done {saved:false}).

import { appendFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { jsx } from "@opentui/solid/jsx-runtime"
import { createSignal } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import {
  SchedRpc,
  applyWhenModelChoice,
  describeScheduleRule,
  formatLocalDateTime,
  isSpentScheduleEntry,
  parseWhen,
  pickWhenModel,
  promptExcerpt,
  readOptionsFile,
  scheduleAlertLabel,
  scheduleBadgeText,
  scheduleEntryAlert,
  scheduleRowParts,
  scheduleRowTitle,
  scheduleWhenMenuPresets,
  whenEffortChoices,
  whenModelRowFor,
  whenModelRows,
  wrapFooterHints,
  writeSchedulerOptions,
} from "./shared.js"

// Breadcrumb trail (pinned-sessions idiom).
const LOG = join(tmpdir(), "opencode", "scheduler.log")
function dbg(stage, detail) {
  try {
    mkdirSync(dirname(LOG), { recursive: true })
    appendFileSync(LOG, `${new Date().toISOString()} ${stage}${detail ? " " + JSON.stringify(detail) : ""}\n`)
  } catch {}
}
dbg("module")

function safe(fn) {
  try {
    return fn()
  } catch {
    return undefined
  }
}

// JSX helper (pinned-sessions / timeline idiom): getter-wrap function props
// for Solid reactivity; children pass through untouched (function children
// are reactive accessors in the OpenTUI JSX runtime).
function h(type, props, ...children) {
  const p = {}
  if (props) {
    for (const [key, value] of Object.entries(props)) {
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

// ---- "When" model picker (the list dialog's `m` key) ----------------------
// A TWO-STEP picker: select a model from the enabled host catalog, then one
// of that model's effort variants (default = no variant).  The choice is
// persisted as a string `model: "provider/id"` plus a top-level `variant`
// (deleted for the default effort) in plugin-options/scheduler.json.  The
// server half reads that file on every interpretation and passes the
// {providerID, id, variant} ref to generate.text — the host honours variant —
// so the new model/effort applies to the NEXT "Describe in plain English…"
// call without a reload.  Defined at plugin scope (msg-summary idiom): it
// takes `context` explicitly and does NOT own the list dialog's presentation
// — the caller's refresh loop reopens the picker.  Returns the chosen row on
// success, or null on cancel/failure.
async function chooseWhenModel(context) {
  const toastError = (message) => {
    dbg("whenModel.err", { message })
    context.ui.toast.show({ title: "scheduler", message, variant: "error", duration: 8000 })
  }
  let rows
  try {
    const location = context.location ?? context.data.location.default()
    await context.data.location.model.sync(location)
    rows = whenModelRows(context.data.location.model.list(location) ?? [])
  } catch (e) {
    toastError(`Model list failed: ${String(e?.message ?? e).slice(0, 200)}`)
    return null
  }
  if (!rows.length) {
    toastError("No models available for the When interpretation")
    return null
  }
  // Pre-highlight the configured model and, for that model, its effort
  // variant; a model not in the enabled list leaves the select at its default.
  const before = { ...readOptionsFile(), ...(context.options ?? {}) }
  const current = pickWhenModel(before)
  const currentRow = whenModelRowFor(rows, current)
  try {
    const picked = await context.ui.dialog.select({
      title: "When model",
      placeholder: "Filter models…",
      options: rows,
      current: currentRow?.value,
    })
    if (picked == null) return null
    // dialog.select resolves the option's `value` — or the option object
    // itself on some wrapper versions (msg-summary finding).
    const value = picked?.value ?? picked
    const row = rows.find((r) => r.value === String(value))
    if (!row) {
      toastError("Could not map that pick to a model")
      return null
    }
    // Step two: choose an effort variant of the selected model.  Pre-highlight
    // the configured variant only when the selected row is the configured
    // model; the default ("") means no variant.
    const effort = await context.ui.dialog.select({
      title: `Effort for ${row.title}`,
      options: whenEffortChoices(row.model),
      current: row === currentRow ? (current?.variant ?? "") : "",
    })
    if (effort == null) return null
    const variant = String(effort?.value ?? effort)
    // Fresh read right before the write so a concurrent edit survives.
    const next = applyWhenModelChoice(
      readOptionsFile(),
      row.model.providerID,
      row.model.modelID || row.model.id,
      variant,
    )
    writeSchedulerOptions(next)
    dbg("whenModel.set", { model: next.model, variant: next.variant })
    context.ui.toast.show({
      title: "scheduler",
      message: `Scheduler model: ${row.title}${variant ? "@" + variant : " (default)"}`,
      duration: 6000,
    })
    return row
  } catch (e) {
    toastError(`Could not set the When model: ${String(e?.message ?? e).slice(0, 200)}`)
    return null
  }
}

export default Plugin.define({
  id: "scheduler",
  async setup(context) {
    dbg("setup.enter")
    if (context.options?.enabled === false) return
    const cleanups = []

    const toast = (message, variant = "info", duration = 2200) =>
      safe(() => context.ui.toast.show({ title: "scheduler", message, variant, duration }))

    const client = context.client.rpc(SchedRpc)

    async function call(method, input) {
      try {
        const res = await client[method](input)
        const out = res?.data ?? res
        if (out == null || typeof out !== "object") throw new Error(`sched.${method} returned no result`)
        if (typeof out.error === "string") throw new Error(out.error)
        return out
      } catch (e) {
        dbg("call.err", { method, error: String(e?.message ?? e) })
        throw e
      }
    }

    // dialog.select resolves the option's `value` — or the option object
    // itself on some wrapper versions (msg-summary finding).
    function pickValue(value) {
      return value == null ? undefined : (typeof value === "object" ? value.value : value)
    }

    // ---- /btw-style list dialog ------------------------------------------
    // The shared list window for every picker below (see header comment).
    // Rows are clipped to the xlarge interior budget — Yoga does not shrink
    // a text below its intrinsic width, so a long row would push the "esc"
    // hint out of the box (msg-summary finding).
    const DIALOG_SIZE = "xlarge"
    const DIALOG_COLS = 116

    function clip(text, max) {
      const s = String(text ?? "")
      return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}…`
    }

    // Bump the host prompt / confirm dialog to the wide size so long titles
    // (the When grammar) and row titles fit.  The wrapper opens its dialog
    // synchronously, so set-after-open follows the host's show-then-set order.
    function wide(open) {
      const p = open()
      safe(() => context.ui.dialog.set?.({ size: DIALOG_SIZE, centered: true }))
      return p
    }

    // Growing multi-line prompt editor (see header comment) — resolves the
    // edited text (Esc saves and exits; call sites keep the old prompt on
    // empty text), or undefined through the prompt() fallback's cancel.  The
    // textarea idiom comes from the binary's own edit widgets:
    // minHeight/maxHeight + wrapMode "word", focus via queueMicrotask after
    // mount.  Enter/Shift+Enter insert a newline (keymap layer + widget
    // keyBindings — the widget defaults miss the "enter" name).
    function editorPrompt({ title, value, placeholder }) {
      const show = safe(() => context.ui.dialog.show)
      if (typeof show !== "function") {
        return wide(() => context.ui.dialog.prompt({ title, placeholder: placeholder ?? "" }))
      }
      return new Promise((resolve) => {
        let settled = false
        let editor
        // Last non-empty text seen — belt for the exit read below.
        let shadow = typeof value === "string" ? value : ""
        const finish = (text) => {
          if (settled) return
          settled = true
          dbg("editorPrompt.done", { saved: text != null, length: typeof text === "string" ? text.length : 0 })
          resolve(text)
          safe(() => context.ui.dialog.clear())
        }
        // Exit reads the live element first (plainText is the edit widget's
        // documented text getter) and falls back to the onContentChange
        // shadow — the dialog may tear the element down around us.  Empty is
        // never a useful save (the server rejects empty prompts), so a blank
        // read falls through the chain instead of committing "".
        const readText = () => {
          const live = safe(() => editor?.plainText)
          const use = typeof live === "string" && live.length ? live : shadow
          dbg("editorPrompt.read", { source: use === live ? "live" : "shadow", length: use.length })
          return use
        }
        const save = () => finish(readText())
        // Insert a newline — the "normal text box" Enter behaviour.  The
        // widget's "newline" action target is newLine(); insertText keeps
        // "\n" on this widget (only the one-line input strips it).
        const newline = (via) => {
          dbg("editorPrompt.newline", { via })
          safe(() => {
            const el = editor
            if (!el || el.isDestroyed) return
            if (typeof el.newLine === "function") el.newLine()
            else el.insertText?.("\n")
          })
        }
        const theme = () => context.theme
        const dlg = () => safe(() => theme().surface?.("dialog")) ?? theme()
        const accent = () => theme().hue?.accent?.[200] ?? theme().text.base
        const muted = () => dlg().text?.muted ?? theme().text.muted ?? theme().text.base
        const raised = () => theme().background?.raised?.high
        const termCols = () => safe(() => context.renderer.width) ?? 80
        const cols = () => Math.max(24, Math.min(DIALOG_COLS - 6, termCols() - 8))
        const EditorView = () => {
          // Primary exit: the keymap layer is the proven key channel on
          // this host (element onKeyDown props are unreliable).  The
          // textarea's onKeyDown below is the belt for escape only (save is
          // idempotent; a newline is not, so Enter flavours are handled
          // here or by the widget keyBindings — whichever matches handles
          // the key alone).
          context.keymap.layer(() => ({
            mode: "global",
            priority: 20,
            commands: [
              // Esc saves and exits — the exit contract.  This binding is
              // what used to cancel-and-discard.
              { id: "sched.editor.save", title: "Save prompt", bind: "escape", run: save },
              // Enter flavours -> newline.  "enter" is the bind the
              // picker's proven sched.list.choose uses; "return" covers the
              // legacy \r / kitty-CSI-u name (mcp-toggle binds "return").
              // Shift variants keep the chat-app habit working.
              { id: "sched.editor.newline", title: "New line", bind: "enter", run: () => newline("enter") },
              { id: "sched.editor.newline.return", title: "New line", bind: "return", run: () => newline("return") },
              { id: "sched.editor.newline.shift", title: "New line", bind: "shift+enter", run: () => newline("shift+enter") },
            ],
          }))
          return h(
            "box",
            { flexDirection: "column", gap: 1, paddingBottom: 1 },
            // Header row: title | … | "esc save".
            h(
              "box",
              { flexDirection: "row", gap: 2, paddingLeft: 2, paddingRight: 2, height: 1 },
              h("text", { style: () => ({ fg: accent() }), height: 1, flexShrink: 0 }, h("b", {}, clip(title, Math.max(12, cols() - 12)))),
              h("text", { style: () => ({ fg: muted() }), height: 1, flexGrow: 1 }),
              h("text", { style: () => ({ fg: muted() }), height: 1, flexShrink: 0, onMouseUp: () => save() }, "esc save"),
            ),
            // The editor: opens 4 rows tall, grows with the wrapped text to 12.
            h(
              "box",
              { flexDirection: "column", paddingLeft: 2, paddingRight: 2 },
              h("textarea", {
                ref: (el) => {
                  editor = el
                  queueMicrotask(() => {
                    if (!el || el.isDestroyed) return
                    safe(() => {
                      const want = value ?? ""
                      if (typeof el.plainText === "string" && el.plainText !== want) el.setText?.(want)
                      el.gotoLineEnd?.()
                      el.focus?.()
                    })
                  })
                },
                width: cols(),
                minHeight: 4,
                maxHeight: 12,
                wrapMode: "word",
                focused: true,
                focusable: true,
                placeholder: placeholder ?? "",
                backgroundColor: () => raised(),
                onMouseDown: () => safe(() => editor?.focus?.()),
                // Widget-level belt for Enter flavours: the map's own
                // defaults cover only return/kpenter/linefeed — not the
                // "enter" name this host actually delivers.  A matched key
                // runs the widget's "newline" action; the keymap layer above
                // normally consumes Enter first, so the two channels never
                // stack on one keypress.
                keyBindings: [
                  { name: "enter", action: "newline" },
                  { name: "return", action: "newline" },
                  { name: "kpenter", action: "newline" },
                  { name: "linefeed", action: "newline" },
                  { name: "enter", shift: true, action: "newline" },
                  { name: "return", shift: true, action: "newline" },
                ],
                onContentChange: () => {
                  const t = safe(() => editor?.plainText)
                  if (typeof t === "string" && t.length) shadow = t
                },
                // Escape belt for the keymap save binding (settled guard
                // keeps a double fire harmless).  Enter flavours are NOT
                // handled here: unlike save(), a newline is not idempotent,
                // and this prop is not a reliable channel anyway.
                onKeyDown: (ev) => {
                  if (ev?.name === "escape") {
                    ev.preventDefault?.()
                    save()
                  }
                },
              }),
            ),
          )
        }
        safe(() => context.ui.dialog.show(() => h(EditorView, {})))
        // Size AFTER show (set-before-show renders at medium) — listDialog idiom.
        safe(() => context.ui.dialog.set?.({ size: DIALOG_SIZE, centered: true }))
      })
    }

    // Rows are selectable items ({ title, value, right? }) or non-selectable
    // section headers ({ header: "<label>" }).  An item's `right` text is
    // right-aligned on the same row (the picker's When column).  `keyActions`
    // ([{ id, title, bind, hint, value }]) add dialog-scoped hotkeys that
    // resolve `value` (the picker's "n new"); their `hint` joins the footer.
    // A keyAction's `value` may be a function of the highlighted row's value
    // (the picker's `d`/`D`); returning undefined means "not applicable" and
    // leaves the dialog open.  `selected` is the initial highlighted display
    // row (the picker keeps its highlight across the refresh loop).
    function listDialog({ title, hint, options, keyActions, selected }) {
      // Display-row index of every selectable row (selection skips headers).
      const items = []
      options.forEach((o, i) => {
        if (!o.header) items.push(i)
      })
      const show = safe(() => context.ui.dialog.show)
      if (typeof show !== "function") {
        return Promise.resolve()
          .then(() =>
            context.ui.dialog.select({
              title,
              placeholder: "Filter…",
              options: items.map((i) => ({ title: options[i].title, value: options[i].value })),
            }),
          )
          .then(pickValue)
      }
      return new Promise((resolve) => {
        let settled = false
        const finish = (value) => {
          if (settled) return
          settled = true
          dbg("listDialog.pick", { value })
          resolve(value)
          safe(() => context.ui.dialog.clear())
        }
        // /btw dialog chrome mapping (msg-summary idiom): chrome from
        // theme.surface("dialog"), body over background.raised.high.
        const theme = () => context.theme
        const dlg = () => safe(() => theme().surface?.("dialog")) ?? theme()
        const accent = () => theme().hue?.accent?.[200] ?? theme().text.base
        const muted = () => dlg().text?.muted ?? theme().text.muted ?? theme().text.base
        const base = () => dlg().text?.base ?? theme().text.base
        const raised = () => theme().background?.raised?.high
        const [sel, setSel] = createSignal(Math.max(0, items.indexOf(selected)))
        let scroller
        const termCols = () => safe(() => context.renderer.width) ?? 80
        const termRows = () => safe(() => context.renderer.height) ?? 40
        // Interior clip budget: dialog width (core caps it at termW-2) minus
        // the rows' 2+2 side padding and the "› " selection marker.
        const cols = () => Math.max(24, Math.min(DIALOG_COLS - 6, termCols() - 8))
        // Columns available for a footer hint row: the dialog width (core
        // hard-caps xlarge at DIALOG_COLS and every dialog at termW-2) minus
        // the footer box's 2+2 side padding.  wrapFooterHints also accounts
        // for the 3-column gap between hints and wraps the overflow onto
        // extra rows, so every hint stays visible.
        const footerCols = () => Math.max(24, Math.min(DIALOG_COLS, termCols() - 2) - 4)
        // Every footer hint (caller's hotkeys advertise here), wrapped to the
        // interior width: one array of hints per rendered row.
        const footerLines = () =>
          wrapFooterHints(
            [hint ?? "enter select", ...(keyActions ?? []).map((k) => k.hint), "↑/↓ move"],
            footerCols(),
          )
        // The footer grows with its wrapped rows; the list body gives back
        // the extra rows so the dialog's content stays within the same cap.
        const listRows = () =>
          Math.max(
            5,
            Math.min(options.length, Math.floor(termRows() * 0.6) - Math.max(0, footerLines().length - 1)),
          )
        const keepVisible = () => {
          const top = Number(safe(() => scroller?.scrollTop)) || 0
          const pos = items[sel()] // the selection's display row (headers count)
          if (pos == null) return
          if (pos < top) safe(() => { scroller.scrollTop = pos })
          else if (pos >= top + listRows()) safe(() => { scroller.scrollTop = pos - listRows() + 1 })
        }
        const move = (delta) => {
          const n = items.length
          if (!n) return
          setSel((prev) => (prev + delta + n) % n)
          keepVisible()
        }
        const ListView = () => {
          // Keymap layers register from a mounted component and die with it
          // (mcp-toggle idiom) — these binds exist only while the dialog is up.
          context.keymap.layer(() => ({
            mode: "global",
            priority: 20,
            commands: [
              { id: "sched.list.down", title: "Next row", bind: "down", run: () => move(1) },
              { id: "sched.list.up", title: "Previous row", bind: "up", run: () => move(-1) },
              { id: "sched.list.down.j", title: "Next row", bind: "j", run: () => move(1) },
              { id: "sched.list.up.k", title: "Previous row", bind: "k", run: () => move(-1) },
              { id: "sched.list.page-down", title: "Page down", bind: "pagedown", run: () => move(listRows()) },
              { id: "sched.list.page-up", title: "Page up", bind: "pageup", run: () => move(-listRows()) },
              { id: "sched.list.home", title: "First row", bind: "home", run: () => { if (!items.length) return; setSel(0); keepVisible() } },
              { id: "sched.list.end", title: "Last row", bind: "end", run: () => { if (!items.length) return; setSel(items.length - 1); keepVisible() } },
              { id: "sched.list.choose", title: "Select", bind: "enter", run: () => finish(items.length ? options[items[sel()]]?.value : undefined) },
              { id: "sched.list.close", title: "Cancel", bind: "escape", run: () => finish(undefined) },
              // Caller hotkeys (the picker's "n new", `d`/`D`) — resolve
              // their value against the highlighted row when `value` is a
              // function; undefined means "not applicable" and keeps the
              // dialog open (e.g. `d` on an empty list).
              ...(keyActions ?? []).map((k) => ({
                id: k.id,
                title: k.title,
                bind: k.bind,
                run: () => {
                  const cur = items.length ? options[items[sel()]]?.value : undefined
                  const v = typeof k.value === "function" ? k.value(cur) : k.value
                  if (v !== undefined) finish(v)
                },
              })),
            ],
          }))
          const lines = footerLines()
          return h(
            "box",
            { flexDirection: "column", gap: 1, paddingBottom: 1 },
            // Header row: title | … | "esc".
            h(
              "box",
              { flexDirection: "row", gap: 2, paddingLeft: 2, paddingRight: 2, height: 1 },
              h("text", { style: () => ({ fg: accent() }), height: 1, flexShrink: 0 }, h("b", {}, clip(title, Math.max(12, cols() - 12)))),
              h("text", { style: () => ({ fg: muted() }), height: 1, flexGrow: 1 }),
              h("text", { style: () => ({ fg: muted() }), height: 1, flexShrink: 0, onMouseUp: () => finish(undefined) }, "esc"),
            ),
            // Rows: one per option — click or enter picks.  The wheel
            // scrolls natively; the arrow keys keep the selection visible.
            h(
              "scrollbox",
              {
                ref: (r) => { scroller = r },
                contentOptions: { minHeight: 0 },
                scrollbarOptions: { visible: false },
                maxHeight: () => listRows() + 2,
                backgroundColor: () => raised(),
              },
              h(
                "box",
                { flexDirection: "column", paddingLeft: 2, paddingRight: 2, paddingTop: 1, paddingBottom: 1 },
                ...options.map((o, i) => {
                  // Section header: the session title, not selectable.
                  if (o.header)
                    return h(
                      "box",
                      { flexDirection: "row", height: 1 },
                      h(
                        "text",
                        { style: () => ({ fg: accent() }), height: 1, wrapMode: "none", truncate: true },
                        h("b", {}, clip(o.header, cols())),
                      ),
                    )
                  const active = () => sel() === items.indexOf(i)
                  // Two columns: the row title (marker + prompt) left, the
                  // When right-aligned.  Yoga does not shrink a text below
                  // its intrinsic width, so clip the left to the budget the
                  // right column leaves.
                  const right = clip(o.right ?? "", 28)
                  const left = clip(o.title, Math.max(8, cols() - (right ? right.length + 2 : 0) - 2))
                  return h(
                    "box",
                    {
                      flexDirection: "row",
                      height: 1,
                      onMouseOver: () => setSel(items.indexOf(i)),
                      onMouseUp: () => finish(o.value),
                    },
                    h(
                      "text",
                      {
                        style: () => ({ fg: active() ? accent() : base() }),
                        height: 1,
                        flexGrow: 1,
                        wrapMode: "none",
                        truncate: true,
                      },
                      () => `${active() ? "› " : "  "}${left}`,
                    ),
                    h(
                      "text",
                      {
                        style: () => ({ fg: active() ? accent() : muted() }),
                        height: 1,
                        flexShrink: 0,
                        wrapMode: "none",
                      },
                      right,
                    ),
                  )
                }),
              ),
            ),
            // Footer: key hints (the caller's hotkeys advertise here),
            // wrapped onto extra rows so every hint stays visible.  A hint
            // wider than the whole interior gets its own row and is never
            // split, dropped or replaced by an ellipsis.
            h(
              "box",
              {
                flexDirection: "column",
                paddingLeft: 2,
                paddingRight: 2,
                height: lines.length,
                flexShrink: 0,
              },
              ...lines.map((line) =>
                h(
                  "box",
                  { flexDirection: "row", gap: 3, height: 1 },
                  ...line.map((t) => h("text", { style: () => ({ fg: muted() }), height: 1, wrapMode: "none" }, t)),
                ),
              ),
            ),
          )
        }
        safe(() => context.ui.dialog.show(() => h(ListView, {})))
        // The host sets the size AFTER show (set-before-show renders at the
        // medium width) — same order as the built-in /btw window.
        safe(() => context.ui.dialog.set?.({ size: DIALOG_SIZE, centered: true }))
      })
    }

    // ---- prompt-footer badge ---------------------------------------------------
    // "⏱ 3 ⚠1" prepended into prompt.footer.status (before the built-in
    // status content such as the context size), empty when nothing is
    // scheduled.  Counts every scheduled row — the picker's rows and title
    // number (disabled ones included: the server auto-disables spent
    // one-shots).  Clicking it opens the /sched picker (ctxbar hover idiom).
    const [badge, setBadge] = createSignal("")
    const [badgeHover, setBadgeHover] = createSignal(false)
    // Self-healing hover: out/leave events are not reliable when the mouse
    // departs (the chip went sticky otherwise) — a departed mouse just goes
    // silent, while a real hover keeps streaming motion.  A 1s hold therefore
    // clears any stale hover.  (timelimit footer idiom.)
    let badgeHoverHold = null
    function hoverOn() {
      if (!badgeHover()) setBadgeHover(true)
      if (badgeHoverHold) clearTimeout(badgeHoverHold)
      badgeHoverHold = setTimeout(() => setBadgeHover(false), 1000)
    }
    function hoverOff() {
      if (badgeHoverHold) {
        clearTimeout(badgeHoverHold)
        badgeHoverHold = null
      }
      setBadgeHover(false)
    }

    async function refreshBadge() {
      try {
        const rows = (await call("list", {})).entries ?? []
        setBadge(scheduleBadgeText(rows, Date.now()))
      } catch (e) {
        dbg("badge.err", { error: String(e?.message ?? e) })
      }
    }

    function currentSessionID() {
      const route = safe(() => context.ui.router.current())
      const sid = route?.type === "session" ? route.sessionID : undefined
      if (!sid) return undefined
      // Key schedules by the session ROOT when the cache exposes one, so a
      // follow-up/child session keeps its schedules; else the session itself.
      const root = safe(() => context.data.session.root?.(sid))
      const rootID = typeof root === "string" ? root : (root?.id ?? root?.data?.id)
      return typeof rootID === "string" && rootID ? rootID : sid
    }

    // Human label naming the session a schedule fires into — the picker lists
    // every session's schedules (the server fires regardless of focus), so
    // each row says where its prompt will be delivered.  The cached session
    // title when known, else a short id (the cache may not hold old sessions).
    function sessionLabel(sessionID) {
      if (!sessionID) return "unknown session"
      const current = currentSessionID()
      if (current && String(sessionID) === String(current)) return "this session"
      const title = safe(() => context.data.session.get?.(sessionID)?.title)
      if (typeof title === "string" && title.trim()) return promptExcerpt(title, 28)
      return `session ${String(sessionID).replace(/^ses_?/, "").slice(0, 8)}`
    }

    // Section header naming the session a group of schedules fires into (the
    // picker groups rows by target session).  The cached session title when
    // known, else a short id (the cache may not hold old sessions); the list
    // dialog clips it to the dialog width.
    function sessionHeading(sessionID) {
      const title = safe(() => context.data.session.get?.(sessionID)?.title)
      if (typeof title === "string" && title.trim()) return title.trim()
      if (!sessionID) return "unknown session"
      return `session ${String(sessionID).replace(/^ses_?/, "").slice(0, 8)}`
    }

    // ---- When picker ---------------------------------------------------------
    // Two clean groups: the ready-to-run presets (pick and done), then the
    // two authoring paths.  "Custom When expression…" opens ONE prompt whose
    // title carries the whole When grammar; "Describe in plain English…" runs
    // the server's ctx.generate.text interpreter — always one confirmation
    // before use, never implicitly saved (companion-TUI semantics).
    async function whenFlow() {
      for (;;) {
        const now = Date.now()
        const presets = safe(() => scheduleWhenMenuPresets(now)) ?? []
        const options = [
          ...presets.map((p) => ({ title: `${p.label}  ·  ${p.sub}`, value: `use:${p.when}` })),
          { title: "Custom When expression…", value: "type:" },
          { title: "Describe in plain English…", value: "nl:" },
          { title: "Cancel", value: "cancel:" },
        ]
        const picked = await listDialog({
          title: "When should it run?",
          hint: "enter pick",
          options,
        })
        if (picked == null || picked.startsWith("cancel:")) return undefined
        if (picked.startsWith("use:")) return picked.slice(4)
        if (picked.startsWith("type:")) {
          const typed = await wide(() =>
            context.ui.dialog.prompt({
              title: "When expression? (ASAP | MANUAL | YYYY-MM-DD HH:mm | every N minutes|hours|days|weeks | daily at HH:mm | weekly mon,fri at HH:mm | cron …)",
              placeholder: "daily at 09:00",
            }),
          )
          if (typed == null || !typed.trim()) return undefined
          const parsed = safe(() => parseWhen(typed.trim(), Date.now()))
          if (!parsed) {
            toast(`Not a When expression: ${typed.trim()}`, "error", 3000)
            continue
          }
          return typed.trim()
        }
        // nl: — plain English through the model interpreter.
        const text = await wide(() =>
          context.ui.dialog.prompt({
            title: "Describe the schedule in plain English",
            placeholder: "every weekday at nine in the morning",
          }),
        )
        if (text == null || !text.trim()) continue
        toast("Interpreting…", "info", 1200)
        let interpreted
        try {
          interpreted = await call("interpret", { text: text.trim() })
        } catch (e) {
          toast(`Could not interpret: ${String(e?.message ?? e)}`, "error", 3200)
          continue
        }
        const ok = await wide(() =>
          context.ui.dialog.confirm({
            title: "Use this schedule?",
            message: `${text.trim()}\n\n  ->  ${interpreted.when}\n(${interpreted.description})`,
            label: { confirm: "Use it", cancel: "Back" },
          }),
        )
        if (ok) return interpreted.when
      }
    }

    // ---- create ---------------------------------------------------------------
    async function newScheduleFlow() {
      const sessionID = currentSessionID()
      if (!sessionID) {
        toast("Open a session first — schedules run inside a session", "error", 3000)
        return
      }
      const when = await whenFlow()
      if (!when) return
      const prompt = await editorPrompt({
        title: "Prompt to run on schedule",
        placeholder: "What should the agent run?",
      })
      if (prompt == null || !prompt.trim()) return
      const parsed = safe(() => parseWhen(when, Date.now()))
      const ok = await wide(() =>
        context.ui.dialog.confirm({
          title: "Schedule this prompt?",
          message: `When: ${parsed ? describeScheduleRule(parsed.rule) : when}\n\n${prompt.trim()}`,
          label: { confirm: "Schedule", cancel: "Back" },
        }),
      )
      if (!ok) return
      try {
        const out = await call("add", { sessionID, prompt: prompt.trim(), when })
        toast(`Scheduled: ${out.entry?.description ?? when}`, "info", 2600)
        dbg("add.ok", { id: out.entry?.id, sessionID, when })
      } catch (e) {
        toast(`Could not schedule: ${String(e?.message ?? e)}`, "error", 3200)
      }
    }

    // ---- entry mutations (the menu and the picker hotkeys share these) ----------
    async function toggleEntry(row) {
      await call("toggle", { id: row.id, enabled: !row.enabled })
      toast(row.enabled ? "Disabled" : "Enabled", "info")
    }

    async function deleteEntry(row) {
      const ok = await wide(() =>
        context.ui.dialog.confirm({
          title: "Delete scheduled prompt?",
          message: scheduleRowTitle(row, Date.now(), sessionLabel(row.sessionID)),
          label: { confirm: "Delete", cancel: "Keep" },
        }),
      )
      if (!ok) return false
      await call("remove", { id: row.id })
      toast("Deleted", "info")
      return true
    }

    // ---- occurrence history ----------------------------------------------------
    // Read-only list of the entry's recorded occurrence outcomes, newest
    // first: when it happened, what outcome, why — and which occurrence it
    // was (its due time) or where it came from.
    async function historyDialog(row) {
      const events = Array.isArray(row.events) ? [...row.events].reverse() : []
      if (!events.length) {
        toast("No occurrence history yet", "info")
        return
      }
      const options = events.map((e) => ({
        title: `${formatLocalDateTime(e.at)}  ${e.outcome}${e.error ? "  ·  " + promptExcerpt(e.error, 60) : ""}`,
        right: e.dueAt != null && Number.isFinite(Number(e.dueAt))
          ? `due ${formatLocalDateTime(Number(e.dueAt))}`
          : String(e.source ?? ""),
        value: undefined,
      }))
      await listDialog({ title: `History  ·  ${promptExcerpt(row.prompt, 40)}`, hint: "read only", options })
    }

    // ---- clear one alert -------------------------------------------------------
    // A failed / missed flag clears outright.  Dropping a stuck unresolved
    // occurrence is destructive — the prompt may already have been delivered
    // and will NOT be re-sent — so it warns first; the rule reschedules (a
    // one-time rule retires to the purgeable "finished" pile).
    async function clearAlertFlow(row) {
      const alert = scheduleEntryAlert(row, Date.now())
      if (!alert) {
        toast("No alert on this prompt", "info")
        return false
      }
      if (alert.kind === "unresolved" || alert.kind === "missing") {
        const ok = await wide(() =>
          context.ui.dialog.confirm({
            title: "Drop this occurrence and reschedule?",
            message: `${scheduleAlertLabel(row, Date.now())}\nThe prompt may already have been delivered and will NOT be re-sent. The rule reschedules at its next occurrence (a one-time rule retires to the finished pile).`,
            label: { confirm: "Drop it", cancel: "Keep" },
          }),
        )
        if (!ok) return false
      }
      try {
        const out = await call("clear", { id: row.id })
        toast(out.cleared ? "Alert cleared" : "Nothing to clear", "info")
        return out.cleared > 0
      } catch (e) {
        toast(`Could not clear: ${String(e?.message ?? e)}`, "error", 3200)
        return false
      }
    }

    // ---- one entry's actions ---------------------------------------------------
    async function entryActions(row) {
      for (;;) {
        const options = [
          { title: "Fire now", value: "fire:" },
          { title: `Edit When  ·  ${row.description}`, value: "when:" },
          { title: "Edit prompt", value: "prompt:" },
          ...(scheduleEntryAlert(row, Date.now()) ? [{ title: "Clear alert…", value: "clear:" }] : []),
          ...((row.events?.length) ? [{ title: "History…", value: "history:" }] : []),
          { title: row.enabled ? "Disable" : "Enable", value: "toggle:" },
          { title: "Delete…", value: "delete:" },
          { title: "Back", value: "back:" },
        ]
        const picked = await listDialog({
          title: row.title,
          hint: "enter run",
          options,
        })
        if (picked == null || picked.startsWith("back:")) return "back"
        try {
          if (picked.startsWith("fire:")) {
            const out = await call("fire", { id: row.id })
            if (out.outcome === "fired") toast("Fired", "info")
            else if (out.outcome === "failed") toast("Rejected by the server — see the entry's last outcome", "error", 3000)
            else if (out.outcome === "busy") toast("That entry is already being dispatched", "error", 3000)
            else toast("Outcome unknown — the occurrence is kept for recovery", "error", 3200)
            return "refresh"
          }
          if (picked.startsWith("when:")) {
            const when = await whenFlow()
            if (!when) continue
            await call("update", { id: row.id, when })
            toast("When updated", "info")
            return "refresh"
          }
          if (picked.startsWith("prompt:")) {
            const prompt = await editorPrompt({
              title: "Edit scheduled prompt",
              value: row.prompt,
              placeholder: "What should the agent run?",
            })
            if (prompt == null || !prompt.trim()) continue
            await call("update", { id: row.id, prompt: prompt.trim() })
            toast("Prompt updated", "info")
            return "refresh"
          }
          if (picked.startsWith("history:")) {
            await historyDialog(row)
            continue
          }
          if (picked.startsWith("clear:")) {
            if (await clearAlertFlow(row)) return "refresh"
            continue
          }
          if (picked.startsWith("toggle:")) {
            await toggleEntry(row)
            return "refresh"
          }
          if (picked.startsWith("delete:")) {
            if (!(await deleteEntry(row))) continue
            return "refresh"
          }
        } catch (e) {
          toast(String(e?.message ?? e), "error", 3200)
          return "refresh"
        }
      }
    }

    // ---- the picker ------------------------------------------------------------
    // Sectioned list: one section per target session (header = the session
    // title), each row the prompt on the left and its When right-aligned.
    // No New/Close rows: `n` creates (in the current session), `d`
    // disables/enables and `D` deletes the highlighted prompt (the Enter
    // menu's mutating actions as single keys), `h` shows its occurrence
    // history, `c` clears its alert (`C` every alert, one confirm), `x`
    // purges every finished prompt (done, never firing again), escape
    // closes.  Every action refreshes and reopens the picker on the same row.
    async function openPicker() {
      // Builder for the `d`/`D` keyAction values: an action on the
      // highlighted row, or undefined (dialog stays open) when empty.
      const act = (action) => (id) => (id == null ? undefined : { action, id })
      // Display row to re-highlight after each refresh.
      let lastPos
      for (;;) {
        let entries
        try {
          entries = (await call("list", {})).entries ?? []
        } catch (e) {
          toast(`Could not list schedules: ${String(e?.message ?? e)}`, "error", 3200)
          return
        }
        const now = Date.now()
        // Group by target session; Map insertion order keeps each section
        // where its most urgent entry sat in the server's ordering.
        const groups = new Map()
        for (const r of entries) {
          const key = String(r.sessionID ?? "")
          if (!groups.has(key)) groups.set(key, [])
          groups.get(key).push(r)
        }
        const options = []
        for (const [key, group] of groups) {
          options.push({ header: sessionHeading(key) })
          for (const r of group) {
            const parts = scheduleRowParts(r, now)
            // The alert label prefixes the prompt ("⚠ missed for …") — the
            // row says which event went wrong without opening anything.
            options.push({
              title: `${parts.marker} ${parts.alert ? `${parts.alert}  ` : ""}${promptExcerpt(parts.prompt, 200)}`,
              right: parts.when,
              value: r.id,
            })
          }
        }
        if (!entries.length) options.push({ header: "No scheduled prompts — press n to create one" })
        const picked = await listDialog({
          title: entries.length ? `Scheduled prompts (${entries.length})` : "Scheduled prompts",
          hint: "enter actions",
          options,
          selected: lastPos,
          keyActions: [
            { id: "sched.list.new", title: "New scheduled prompt", bind: "n", hint: "n new", value: "__new__" },
            // `m`: change the model + effort used for "Describe in plain
            // English…" (two-step model/effort picker).  Resolves a sentinel;
            // the refresh loop runs the picker and reopens the list.
            { id: "sched.list.model", title: "Change the When model / effort", bind: "m", hint: "m model", value: () => "__model__" },
            // Purge the finished prompts (spent: done and never firing
            // again) — one confirm-guarded sweep of every session's spent
            // rows.
            {
              id: "sched.list.purge",
              title: "Purge finished prompts",
              bind: "x",
              hint: "x purge done",
              value: () => "__purge__",
            },
            {
              id: "sched.list.disable",
              title: "Disable/enable scheduled prompt",
              bind: "d",
              hint: "d disable/enable",
              value: act("toggle"),
            },
            // Delete: the key parser reads Shift+D as {name:"d", shift:true}
            // ("shift+d"); "D"/"shift+D" cover the uppercase-name spellings
            // some terminals deliver.  All three run the same confirm-guarded
            // delete, so whichever chord matches is right.
            {
              id: "sched.list.delete",
              title: "Delete scheduled prompt",
              bind: "D",
              hint: "D delete",
              value: act("delete"),
            },
            {
              id: "sched.list.delete.shift",
              title: "Delete scheduled prompt",
              bind: "shift+d",
              value: act("delete"),
            },
            {
              id: "sched.list.delete.shiftUpper",
              title: "Delete scheduled prompt",
              bind: "shift+D",
              value: act("delete"),
            },
            {
              id: "sched.list.history",
              title: "Occurrence history",
              bind: "h",
              hint: "h hist",
              value: act("history"),
            },
            {
              id: "sched.list.clear",
              title: "Clear alert",
              bind: "c",
              hint: "c clear",
              value: (id) => {
                if (id == null) return undefined
                const row = entries.find((r) => r.id === id)
                return row && scheduleEntryAlert(row, now) ? { action: "clear", id } : undefined
              },
            },
            // Clear every alert with one confirm (Shift+C like Shift+D above:
            // the key parser reads Shift+C as {name:"c", shift:true}).
            {
              id: "sched.list.clear-all",
              title: "Clear every alert",
              bind: "C",
              hint: "C clear all",
              value: () => "__clear_all__",
            },
            {
              id: "sched.list.clear-all.shift",
              title: "Clear every alert",
              bind: "shift+c",
              value: () => "__clear_all__",
            },
            {
              id: "sched.list.clear-all.shiftUpper",
              title: "Clear every alert",
              bind: "shift+C",
              value: () => "__clear_all__",
            },
          ],
        })
        if (picked == null) return
        if (picked === "__new__") {
          await newScheduleFlow()
          lastPos = undefined
          continue
        }
        // `m`: two-step model/effort picker for the "When" interpretation.
        // The list dialog has already cleared itself (finish), so the native
        // select can open.  lastPos is left untouched, so the same row stays
        // highlighted when the picker reopens.
        if (picked === "__model__") {
          await chooseWhenModel(context)
          continue
        }
        // Purge (`x`): delete every spent entry — one confirmation for the
        // whole sweep, then refresh like any action.
        if (picked === "__purge__") {
          const spent = entries.filter((r) => isSpentScheduleEntry(r)).length
          if (!spent) {
            toast("No finished prompts to purge", "info")
            continue
          }
          const ok = await wide(() =>
            context.ui.dialog.confirm({
              title: "Purge finished prompts?",
              message: `${spent} finished prompt${spent === 1 ? "" : "s"} that will never run again will be deleted.`,
              label: { confirm: "Purge", cancel: "Keep" },
            }),
          )
          if (!ok) continue
          try {
            const out = await call("purge", {})
            toast(out.removed ? `Purged ${out.removed} finished prompt${out.removed === 1 ? "" : "s"}` : "Nothing to purge", "info")
          } catch (e) {
            toast(`Could not purge: ${String(e?.message ?? e)}`, "error", 3200)
          }
          lastPos = undefined
          continue
        }
        // Clear every alert (`C`): one confirmation for the whole sweep.
        if (picked === "__clear_all__") {
          const alerting = entries.filter((r) => scheduleEntryAlert(r, now))
          if (!alerting.length) {
            toast("No alerts to clear", "info")
            continue
          }
          const drops = alerting.filter((r) => {
            const kind = scheduleEntryAlert(r, now)?.kind
            return kind === "unresolved" || kind === "missing"
          }).length
          const ok = await wide(() =>
            context.ui.dialog.confirm({
              title: "Clear every alert?",
              message: `${alerting.length} alert${alerting.length === 1 ? "" : "s"} will be cleared.${drops ? ` For ${drops} stuck occurrence${drops === 1 ? "" : "s"} the prompt may already have been delivered and will NOT be re-sent; the rule reschedules.` : ""}`,
              label: { confirm: "Clear", cancel: "Keep" },
            }),
          )
          if (!ok) continue
          try {
            const out = await call("clear", {})
            toast(out.cleared ? `Cleared ${out.cleared} alert${out.cleared === 1 ? "" : "s"}` : "Nothing to clear", "info")
          } catch (e) {
            toast(`Could not clear: ${String(e?.message ?? e)}`, "error", 3200)
          }
          lastPos = undefined
          continue
        }
        // Quick actions (`d`/`D`) — the entry menu's mutating entries as
        // single keys.  The row's position survives the refresh below (after
        // a delete it highlights the next row).
        if (typeof picked === "object") {
          const row = entries.find((r) => r.id === picked.id)
          if (!row) continue
          lastPos = options.findIndex((o) => !o.header && o.value === row.id)
          try {
            if (picked.action === "toggle") await toggleEntry(row)
            else if (picked.action === "delete") await deleteEntry(row)
            else if (picked.action === "history") await historyDialog(row)
            else if (picked.action === "clear") await clearAlertFlow(row)
          } catch (e) {
            toast(String(e?.message ?? e), "error", 3200)
          }
          continue
        }
        const row = entries.find((r) => r.id === picked)
        if (!row) continue
        lastPos = options.findIndex((o) => !o.header && o.value === row.id)
        // The action menu names the entry with the full one-line rendering
        // (rule, target session, due time, prompt excerpt).
        await entryActions({ ...row, title: scheduleRowTitle(row, Date.now(), sessionLabel(row.sessionID)) })
        // Every action ends in a refresh: the server is the source of truth.
      }
    }

    function runSafely(flow) {
      return () => {
        void flow()
          .catch((e) => toast(String(e?.message ?? e), "error", 3200))
          .finally(() => void refreshBadge())
      }
    }

    cleanups.push(
      context.keymap.layer(() => ({
        mode: "global",
        commands: [
          {
            id: "sched.open",
            title: "Scheduled prompts",
            group: "Scheduler",
            palette: true,
            slash: { name: "sched" },
            run: runSafely(openPicker),
          },
          {
            id: "sched.add",
            title: "New scheduled prompt",
            group: "Scheduler",
            palette: true,
            slash: { name: "schedadd" },
            run: runSafely(newScheduleFlow),
          },
        ],
        bindings: [],
      })),
    )

    // The badge: prepend inside the prompt footer status strip so it sits
    // before the built-in status content (context size et al.).  Render null
    // when nothing is scheduled: an empty text node still takes a cell plus
    // the footer flex gap (verified +3 columns), shifting the footer right
    // while displaying nothing.  The badge() read in the render body is what
    // makes Solid re-run this render (and show/hide the node) when the signal
    // changes.  With no badge there is also no empty click target — the
    // /sched command remains the entry point.  Clicking the badge runs the
    // /sched flow; hovering highlights it (ctxbar idiom).
    cleanups.push(
      context.ui.slot({
        prepend: "prompt.footer.status",
        render: () =>
          badge()
            ? h(
              "text",
              {
                style: () =>
                  badgeHover()
                    ? {
                        // text.action.primary.focused is an on-accent colour:
                        // legible only with the accent chip behind it (ctxbar
                        // pairing).  fg alone renders near-black on black.
                        fg: context.theme?.text?.action?.primary?.focused ?? context.theme?.text?.base,
                        bg: context.theme?.background?.action?.primary?.focused ?? context.theme?.background?.raised?.high,
                      }
                    : {
                        fg: badge().includes("⚠")
                          ? context.theme?.text?.feedback?.warning?.base ?? context.theme?.text?.muted ?? context.theme?.text?.base
                          : context.theme?.text?.muted ?? context.theme?.text?.base,
                        // Explicit bg always: the style record patches per key
                        // and skips undefined — an omitted bg sticks forever
                        // (the sticky hover chip).  background.base is the
                        // footer's own colour, so this reads as transparent.
                        bg: context.theme?.background?.base ?? context.theme?.background?.raised?.high,
                      },
                onMouseOver: () => hoverOn(),
                onMouseMove: () => hoverOn(),
                onMouseEnter: () => hoverOn(),
                onMouseOut: () => hoverOff(),
                onMouseLeave: () => hoverOff(),
                onMouseUp: () => runSafely(openPicker)(),
              },
              () => badge(),
            )
            : null,
      }),
    )
    cleanups.push(() => {
      if (badgeHoverHold) clearTimeout(badgeHoverHold)
    })

    // Server-side fires/reconciles surface as toasts while a TUI is open.
    const offEvents = safe(() =>
      client.events?.on?.("changed", (event) => {
        const info = event?.data ?? event ?? {}
        void refreshBadge()
        if (info.reason === "dispatch") {
          if (info.outcome === "fired") toast("A scheduled prompt fired", "info", 2600)
          else if (info.outcome === "failed") toast("A scheduled prompt was rejected", "error", 3000)
          else toast("A scheduled prompt has an unknown outcome (kept for recovery)", "error", 3200)
        }
      }),
    )
    if (typeof offEvents === "function") cleanups.push(offEvents)

    void refreshBadge()
    dbg("setup.ok")
    return () => {
      for (const fn of cleanups) {
        try {
          if (typeof fn === "function") fn()
        } catch {}
      }
    }
  },
})
