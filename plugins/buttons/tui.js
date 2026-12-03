// buttons/tui.js — TUI half of the buttons plugin: a small sidebar panel of
// clickable buttons the user configures.  Each button does exactly one thing
// on press, told apart by its `kind`:
//
//   kind "command" — run a slash command exactly as typing its slash line
//     would (e.g. /sstats, /tline, /cz, /sched, /mcp, /ac).  Dispatch goes
//     through `context.keymap.dispatch(<command id>)`; the id is resolved at
//     press time from the live `context.keymap.commands()` snapshot by slash
//     name/alias (shared.js), with the button's stored `fallback` id behind
//     it (see shared.js for the full rule).  When that live command declares
//     `slash.arguments`, a click first asks for the argument text and passes
//     it as dispatch's input; a blank Enter dispatches with no input.  A
//     stored `arg` skips the prompt and is dispatched verbatim in one click.
//
//   kind "prompt" — send the button's `text` to the current session as a user
//     message, exactly as typing it and pressing Enter would.  `delivery`
//     picks the inbox semantic: "queue" (normal queued turn — the default) or
//     "steer" (delivered at a running task's next step boundary, starting no
//     turn of its own).
//
// The button table is user-editable and lives in a hand-editable `buttons.json`
// (config.js: primary under the user's OpenCode config dir, a file beside the
// plugin read as a fallback, default table when neither is valid).  The editor
// UI is a `/buttons` (alias `/btn`) slash command + the default `⚙` button
// (an ordinary command button for that slash command) + a right-click on any
// chip — all of which open a manager list (add / edit / delete / reorder).  Editing a button is a short wizard: pick the kind, then
// the command (from the live list) or the prompt text + delivery, then a label.
//
// Dispatch mechanics: slash commands are keymap commands (keymap layer
// descriptors with a `slash` field), so a command button is
// `context.keymap.dispatch(<command id>)` (V2 plugins/cli docs, "Commands and
// keymaps").  Prompts go through `context.client.session.prompt({sessionID,
// text, delivery})` — the same call a typed-and-Enter prompt becomes.
//
// Click mechanics (user report 2026-10-09: [C] and [M] flashed their dialog
// and it vanished instantly): a dialog opened while the activating click is
// still in flight is up when that click's release lands on the dialog
// overlay — the overlay owns hitTest for every cell while open — and the host
// dismisses it as an outside click.  So buttons FIRE ON MOUSE-UP, deferred a
// beat past the release, never on mouse-down: the command/dialog opens into a
// clean event queue.  A 250ms per-button debounce swallows the second release
// of a double-click.

import { appendFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Plugin } from "@opencode/plugin/tui"
import { jsx } from "@opentui/solid/jsx-runtime"
import { For, createSignal } from "solid-js"
import { loadButtons, saveButtons } from "./config.js"
import {
  buttonKind,
  buttonLabel,
  buttonSummary,
  commandAcceptsArguments,
  commandChoices,
  isSafeShortcut,
  keyedButtons,
  kindSummary,
  listRowHandlers,
  normalizeButton,
  resolveCommandId,
} from "./shared.js"

// Breadcrumb trail (pinned-sessions idiom) — one TUI reload shows which
// stages ran and where they failed.
const LOG = join(tmpdir(), "opencode", "buttons.log")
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

function clip(text, max) {
  const s = String(text ?? "")
  return s.length <= max ? s : s.slice(0, Math.max(1, max - 1)) + "…"
}

// The multi-line editor's one save key.  Ctrl+S is unambiguous: terminals
// disagree on how they name a modified Enter key, and the textarea treats the
// Enter spellings as newlines here, so the keymap layer binds only Ctrl+S and
// the field's onKeyDown checks the same name as a belt.
const MULTILINE_SAVE_NAMES = new Set(["s"])

// dialog.select resolves an option's `value` — or the option object itself on
// some wrapper versions.  Normalize both to the underlying value.
function pickValue(x) {
  return x && typeof x === "object" && "value" in x ? x.value : x
}

export default Plugin.define({
  id: "buttons",
  async setup(context) {
    dbg("setup.enter")
    if (context.options?.enabled === false) return

    const cleanups = []

    function toast(message, variant = "error") {
      safe(() => context.ui.toast.show({ title: "buttons", message, variant }))
    }

    // ---- config state -------------------------------------------------------
    const initial = loadButtons()
    dbg("config.loaded", { source: initial.source, count: initial.buttons.length })
    const [buttons, setButtons] = createSignal(initial.buttons)

    // Persist + publish a new table.  Every mutation (add/edit/delete/reorder)
    // funnels through here so the on-disk config never drifts from the UI.
    function commitButtons(next) {
      setButtons(next)
      const path = saveButtons(next)
      dbg("config.saved", { count: next.length, path })
      if (!path) toast("Couldn't save buttons.json")
      return next
    }

    function currentSessionID() {
      const route = safe(() => context.ui.router.current())
      return route?.type === "session" ? route.sessionID : undefined
    }

    // ---- firing -------------------------------------------------------------
    // Fire a beat after the button's mouse-UP (see the click-mechanics note in
    // the header): the deferred dispatch keeps a command's dialogs from
    // catching the rest of the activating click.  250ms per-button debounce
    // swallows the second release of a double-click.
    const lastFireAt = new Map()
    function fireRun(button) {
      const now = Date.now()
      if (now - (lastFireAt.get(button) ?? 0) < 250) {
        dbg("fire.debounced", { label: buttonLabel(button) })
        return
      }
      lastFireAt.set(button, now)
      // press may await the argument editor; surface an unexpected rejection
      // instead of leaving an unhandled promise behind the timer.
      setTimeout(() => {
        void press(button).catch((e) => {
          dbg("press.error", { label: buttonLabel(button), error: String(e?.message ?? e) })
          toast(`${buttonLabel(button)}: ${String(e?.message ?? e)}`)
        })
      }, 50)
    }

    async function press(button) {
      if (buttonKind(button) === "prompt") {
        dbg("press.prompt", { label: buttonLabel(button) })
        await sendPrompt(button)
        return
      }
      const keymap = safe(() => context.keymap)
      if (typeof keymap?.dispatch !== "function") {
        toast("keymap dispatch API unavailable — restart the TUI")
        return
      }
      const commands = safe(() => keymap.commands()) ?? []
      const id = resolveCommandId(commands, button)
      const wantsArgument = commandAcceptsArguments(commands, button)
      dbg("press.command", { label: buttonLabel(button), id, wantsArgument })

      // A stored argument (set in the wizard or hand-written in the config)
      // runs the command in one click, passed verbatim with no dialog.  It
      // applies even when the live entry no longer advertises `arguments`
      // metadata, so manual command targets work too; only its absence falls
      // through to the per-click prompt below.
      const storedArg = typeof button.arg === "string" && button.arg.trim() ? button.arg : undefined
      if (storedArg !== undefined) {
        dbg("press.argument.stored", { label: buttonLabel(button), id })
        try {
          keymap.dispatch(id, storedArg)
        } catch (e) {
          toast(`${buttonLabel(button)}: ${String(e?.message ?? e)}`)
        }
        return
      }

      // A command whose slash metadata declares `arguments: true` expects the
      // text after its name.  Ask for it first: Enter dispatches with the
      // typed text, a blank Enter dispatches with no input (so the command
      // can open its own prompt or picker), Esc abandons the whole press.
      // Commands without that metadata keep dispatching directly.
      if (wantsArgument) {
        const slash = button?.slash ? `/${String(button.slash).replace(/^\//, "")}` : buttonLabel(button)
        const arg = await editTextDialog({
          title: `${slash} — argument`,
          placeholder: "Argument (Enter runs, blank runs without one, Esc cancels)",
          value: "",
          multiline: false,
          allowBlank: true,
        })
        if (arg === undefined) {
          dbg("press.argument.cancelled", { label: buttonLabel(button), id })
          return
        }
        // Dispatch the typed text unchanged; only the blank/non-blank
        // decision trims, so a command sees exactly what the user entered.
        const blank = !arg.trim()
        dbg("press.argument", { label: buttonLabel(button), id, blank })
        try {
          if (!blank) keymap.dispatch(id, arg)
          else keymap.dispatch(id)
        } catch (e) {
          toast(`${buttonLabel(button)}: ${String(e?.message ?? e)}`)
        }
        return
      }

      try {
        keymap.dispatch(id)
      } catch (e) {
        toast(`${buttonLabel(button)}: ${String(e?.message ?? e)}`)
      }
    }

    async function sendPrompt(button) {
      const sessionID = currentSessionID()
      if (!sessionID) {
        toast("Open a session to send a prompt")
        return
      }
      try {
        await context.client.session.prompt({
          sessionID,
          text: button.text,
          delivery: button.delivery === "steer" ? "steer" : "queue",
        })
        dbg("prompt.sent", { delivery: button.delivery })
      } catch (e) {
        toast(`${buttonLabel(button)}: ${String(e?.message ?? e)}`)
      }
    }

    // ---- dialog primitives --------------------------------------------------
    const DIALOG_COLS = 116
    function termCols() {
      return safe(() => context.renderer.width) ?? 80
    }
    function termRows() {
      return safe(() => context.renderer.height) ?? 40
    }

    // dialog.select wrapper: normalize the resolved value.
    function pickSelect({ title, options, current, hint }) {
      return Promise.resolve()
        .then(() => safe(() => context.ui.dialog.select({ title, options, current, hint, placeholder: "Filter…" })))
        .then(pickValue)
    }

    // Text field editor (the scheduler plugin's prompt-editor idiom).  Resolves
    // the saved text, or undefined when cancelled.  Contract: Esc or the
    // Cancel chip cancels; Enter (single-line) or Ctrl+S (multi-line) saves,
    // as do the Save chips.  In a multi-line field
    // Enter/Shift+Enter add a line.  A blank save keeps the old text unless
    // `allowBlank` is set.  Prefills `value` via setText after mount.
    function editTextDialog({ title, value, placeholder, multiline, allowBlank }) {
      const show = safe(() => context.ui.dialog.show)
      if (typeof show !== "function") {
        return wide(() => context.ui.dialog.prompt({ title, placeholder: placeholder ?? "" }))
      }
      const size = multiline ? "xlarge" : "large"
      const budget = multiline ? DIALOG_COLS - 6 : 52
      return new Promise((resolve) => {
        let settled = false
        let editor
        let shadow = typeof value === "string" ? value : ""
        const finish = (text) => {
          if (settled) return
          settled = true
          resolve(text)
          safe(() => context.ui.dialog.clear())
        }
        const cancel = () => {
          if (settled) return
          settled = true
          resolve(undefined)
          safe(() => context.ui.dialog.clear())
        }
        // `allowBlank` honours an emptied field (so "no symbol, derive one" is
        // expressible); otherwise a blank save keeps the old text — an empty
        // field is never a useful commit for a required value.
        const readText = () => {
          const live = safe(() => editor?.plainText)
          const liveStr = typeof live === "string" ? live : null
          if (allowBlank) return liveStr ?? shadow
          return liveStr && liveStr.length ? liveStr : shadow
        }
        const save = () => finish(readText())
        const newline = () =>
          safe(() => {
            const el = editor
            if (!el || el.isDestroyed) return
            if (typeof el.newLine === "function") el.newLine()
            else el.insertText?.("\n")
          })
        const theme = () => context.theme
        const dlg = () => safe(() => theme().surface?.("dialog")) ?? theme()
        const accent = () => theme().hue?.accent?.[200] ?? theme().text.base
        const muted = () => dlg().text?.muted ?? theme().text.muted ?? theme().text.base
        const raised = () => theme().background?.raised?.high
        const cols = () => Math.max(24, Math.min(budget, termCols() - 8))
        const rows = multiline ? { min: 6, max: 14 } : { min: 2, max: 5 }
        const View = () => {
          // Keys via keymap layer (element onKeyDown is unreliable on this
          // host).  Save is idempotent; a newline is not — the multi-line
          // Enter flavours are handled only here / by the widget keyBindings.
          context.keymap.layer(() => ({
            mode: "global",
            priority: 20,
            commands: [
              // Esc cancels (the standard meaning) — the field is abandoned and
              // the wizard keeps the previous value.  Save gets its own key per
              // mode so the mapping is never ambiguous (mirrored in the footer).
              { id: "buttons.text.cancel", title: "Cancel", bind: "escape", run: cancel },
              ...(multiline
                ? [
                    // Multi-line: Enter adds a line (a prompt is long-form), so
                    // Save moves to Ctrl+S — one unambiguous binding, since
                    // terminals disagree on how a modified Enter key is named
                    // and the Enter spellings belong to newline here.  Save is
                    // idempotent.
                    { id: "buttons.text.newline", title: "New line", bind: "enter", run: newline },
                    { id: "buttons.text.newline.return", title: "New line", bind: "return", run: newline },
                    { id: "buttons.text.newline.shift", title: "New line", bind: "shift+enter", run: newline },
                    { id: "buttons.text.save", title: "Save", bind: "ctrl+s", run: save },
                  ]
                : [
                    { id: "buttons.text.save.enter", title: "Save", bind: "enter", run: save },
                    { id: "buttons.text.save.return", title: "Save", bind: "return", run: save },
                  ]),
            ],
          }))
          return h(
            "box",
            { flexDirection: "column", gap: 1, paddingBottom: 1 },
            h(
              "box",
              { flexDirection: "row", gap: 2, paddingLeft: 2, paddingRight: 2, height: 1 },
              h("text", { style: () => ({ fg: accent() }), height: 1, flexShrink: 0 }, h("b", {}, clip(title, Math.max(12, cols() - 16)))),
              h("text", { style: () => ({ fg: muted() }), height: 1, flexGrow: 1 }),
              h("text", { style: () => ({ fg: muted() }), height: 1, flexShrink: 0, onMouseUp: () => cancel() }, "Cancel"),
              h("text", { style: () => ({ fg: accent() }), height: 1, flexShrink: 0, onMouseUp: () => save() }, "Save"),
            ),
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
                minHeight: rows.min,
                maxHeight: rows.max,
                wrapMode: "word",
                focused: true,
                focusable: true,
                placeholder: placeholder ?? "",
                backgroundColor: () => raised(),
                onMouseDown: () => safe(() => editor?.focus?.()),
                keyBindings: multiline
                  ? [
                      { name: "enter", action: "newline" },
                      { name: "return", action: "newline" },
                      { name: "kpenter", action: "newline" },
                      { name: "linefeed", action: "newline" },
                      { name: "enter", shift: true, action: "newline" },
                      { name: "return", shift: true, action: "newline" },
                    ]
                  : [],
                onContentChange: () => {
                  const t = safe(() => editor?.plainText)
                  if (typeof t === "string" && t.length) shadow = t
                },
                onKeyDown: (ev) => {
                  if (ev?.name === "escape") {
                    ev.preventDefault?.()
                    cancel()
                    return
                  }
                  // Defensive belt for Ctrl+S: if the host delivers it
                  // without the keymap layer having consumed it, save here
                  // too.  `save()` is idempotent (settled guard), so a double
                  // fire is harmless, and preventDefault keeps the keystroke
                  // from reaching the textarea.  Enter names are not handled
                  // here — they stay newlines.
                  if (multiline && ev?.ctrl && MULTILINE_SAVE_NAMES.has(String(ev.name).toLowerCase())) {
                    ev.preventDefault?.()
                    ev.stopPropagation?.()
                    save()
                  }
                },
              }),
            ),
            // Footer: the plain key → effect map, so pressing a key is never a
            // guess.  Mode-dependent — Enter saves a single-line field but adds
            // a line in the multi-line editor (hence Ctrl+S to save there).
            h(
              "box",
              { flexDirection: "row", gap: 3, paddingLeft: 2, paddingRight: 2, height: 1 },
              ...(multiline
                ? ["enter: new line", "ctrl+s: save", "esc: cancel"]
                : ["enter: save", "esc: cancel"]
              ).map((t) => h("text", { style: () => ({ fg: muted() }), height: 1 }, t)),
            ),
          )
        }
        safe(() => context.ui.dialog.show(() => h(View, {})))
        // Size AFTER show (set-before-show renders at medium) — listDialog idiom.
        safe(() => context.ui.dialog.set?.({ size, centered: true }))
      })
    }

    // Rows are selectable items ({ title, value, right? }) or non-selectable
    // section headers ({ header }).  `keyActions` ([{id,title,bind,hint,value}])
    // add dialog-scoped hotkeys that resolve `value` (a function of the
    // highlighted row's value when it's a function; undefined = "not
    // applicable, stay open").  `selected` is the initial highlighted row.
    // Resolves the chosen row's value (or a keyAction's value), then closes.
    function listDialog({ title, hint, options, keyActions, selected }) {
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
          resolve(value)
          safe(() => context.ui.dialog.clear())
        }
        const theme = () => context.theme
        const dlg = () => safe(() => theme().surface?.("dialog")) ?? theme()
        const accent = () => theme().hue?.accent?.[200] ?? theme().text.base
        const muted = () => dlg().text?.muted ?? theme().text.muted ?? theme().text.base
        const base = () => dlg().text?.base ?? theme().text.base
        const raised = () => theme().background?.raised?.high
        const [sel, setSel] = createSignal(Math.max(0, items.indexOf(selected)))
        let scroller
        const cols = () => Math.max(24, Math.min(DIALOG_COLS - 6, termCols() - 8))
        const listRows = () => Math.max(5, Math.min(options.length, Math.floor(termRows() * 0.6)))
        const keepVisible = () => {
          const top = Number(safe(() => scroller?.scrollTop)) || 0
          const pos = items[sel()]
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
          context.keymap.layer(() => ({
            mode: "global",
            priority: 20,
            commands: [
              { id: "buttons.list.down", title: "Next row", bind: "down", run: () => move(1) },
              { id: "buttons.list.up", title: "Previous row", bind: "up", run: () => move(-1) },
              // Plain j/k are not bound at all here; selection navigation is
              // arrows / page / home / end, and the manager moves items with
              // shift+↑/↓.
              { id: "buttons.list.page-down", title: "Page down", bind: "pagedown", run: () => move(listRows()) },
              { id: "buttons.list.page-up", title: "Page up", bind: "pageup", run: () => move(-listRows()) },
              { id: "buttons.list.home", title: "First row", bind: "home", run: () => { if (!items.length) return; setSel(0); keepVisible() } },
              { id: "buttons.list.end", title: "Last row", bind: "end", run: () => { if (!items.length) return; setSel(items.length - 1); keepVisible() } },
              { id: "buttons.list.choose", title: "Select", bind: "enter", run: () => finish(items.length ? options[items[sel()]]?.value : undefined) },
              { id: "buttons.list.close", title: "Close", bind: "escape", run: () => finish(undefined) },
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
          return h(
            "box",
            { flexDirection: "column", gap: 1, paddingBottom: 1 },
            h(
              "box",
              { flexDirection: "row", gap: 2, paddingLeft: 2, paddingRight: 2, height: 1 },
              h("text", { style: () => ({ fg: accent() }), height: 1, flexShrink: 0 }, h("b", {}, clip(title, Math.max(12, cols() - 12)))),
              h("text", { style: () => ({ fg: muted() }), height: 1, flexGrow: 1 }),
              h("text", { style: () => ({ fg: muted() }), height: 1, flexShrink: 0, onMouseUp: () => finish(undefined) }, "Close"),
            ),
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
                  if (o.header)
                    return h(
                      "box",
                      { flexDirection: "row", height: 1 },
                      h("text", { style: () => ({ fg: accent() }), height: 1, wrapMode: "none", truncate: true }, h("b", {}, clip(o.header, cols()))),
                    )
                  const active = () => sel() === items.indexOf(i)
                  const right = clip(o.right ?? "", 18)
                  const left = clip(o.title, Math.max(8, cols() - (right ? right.length + 2 : 0) - 2))
                  return h(
                    "box",
                    { flexDirection: "row", height: 1, ...listRowHandlers({ position: items.indexOf(i), value: o.value, select: setSel, choose: finish }) },
                    h("text", { style: () => ({ fg: active() ? accent() : base() }), height: 1, flexGrow: 1, wrapMode: "none", truncate: true }, () => `${active() ? "› " : "  "}${left}`),
                    h("text", { style: () => ({ fg: active() ? accent() : muted() }), height: 1, flexShrink: 0, wrapMode: "none" }, right),
                  )
                }),
              ),
            ),
            h(
              "box",
              { flexDirection: "row", gap: 3, paddingLeft: 2, paddingRight: 2, height: 1 },
              ...[hint ?? "enter: select", ...(keyActions ?? []).map((k) => k.hint), "↑/↓: select", "esc: close"]
                .filter(Boolean)
                .map((t) => h("text", { style: () => ({ fg: muted() }), height: 1 }, t)),
            ),
          )
        }
        safe(() => context.ui.dialog.show(() => h(ListView, {})))
        safe(() => context.ui.dialog.set?.({ size: "xlarge", centered: true }))
      })
    }

    // ---- edit wizard --------------------------------------------------------
    // Short flow building one button.  Resolves the finished button, or
    // undefined on cancel (any step cancelled abandons the whole edit).
    async function editButtonFlow(existing) {
      // 1. The symbol first — the glyph or short word shown on the chip.  It is
      //    the button's face, so the wizard leads with it.  Leave it blank to
      //    let a default be derived from the target chosen below.
      const symbolIn = await editTextDialog({
        title: "Button symbol",
        value: existing?.label ?? "",
        placeholder: "e.g.  ▶   S   Summarize   (blank = auto)",
        multiline: false,
        allowBlank: true,
      })
      if (symbolIn == null) return undefined
      const symbol = symbolIn.trim()

      // 2. What the button does.
      const kind = await pickSelect({
        title: "This button…",
        current: existing ? buttonKind(existing) : "command",
        options: [
          { title: "Runs a command", value: "command" },
          { title: "Sends a prompt", value: "prompt" },
        ],
      })
      if (!kind) return undefined

      // 3. The target: the command, or the prompt text + delivery.
      let target = {}
      if (kind === "command") {
        const picked = await pickCommand(existing)
        if (!picked) return undefined
        // `arguments` is picker metadata, not button data: keep only the
        // target fields.  Ask for an argument when the picked command declares
        // one, or when the button already stores one (the live command may
        // have lost its metadata) — so an existing `arg` is never silently
        // dropped and stays editable/clearable.
        const keepsArgument = typeof existing?.arg === "string" && existing.arg.trim() !== ""
        const acceptsArgument = picked.arguments === true || keepsArgument
        target = { slash: picked.slash, fallback: picked.fallback }
        // A command that declares an argument can store it on the button, so
        // one click runs `/name <arg>`.  The value is kept verbatim; a blank
        // one stores nothing and the press-time prompt stays the fallback.
        // Esc here abandons the whole wizard like any other cancelled step.
        if (acceptsArgument) {
          const name = String(picked.slash ?? picked.fallback ?? "").replace(/^\//, "")
          const arg = await editTextDialog({
            title: `/${name} — argument`,
            value: existing?.arg ?? "",
            placeholder: "Optional; passed when clicked (blank = ask each time)",
            multiline: false,
            allowBlank: true,
          })
          if (arg === undefined) return undefined
          if (arg.trim()) target.arg = arg
        }
      } else {
        const text = await editTextDialog({
          title: "Prompt to send",
          value: existing?.text ?? "",
          placeholder: "Type the prompt this button sends…",
          multiline: true,
        })
        if (text == null || !text.trim()) return undefined
        const delivery =
          (await pickSelect({
            title: "Delivery",
            current: existing?.delivery === "steer" ? "steer" : "queue",
            options: [
              { title: "Queue — a normal turn", value: "queue" },
              { title: "Steer — inject at the next step", value: "steer" },
            ],
          })) ?? "queue"
        target = { text, delivery }
      }

      // 4. Optional keyboard shortcut.  Blank clears it.  Only safe binds are
      //    accepted: an F-key, a modified key, or a <leader> sequence — a plain
      //    letter would swallow ordinary typing in the global layer.  A key
      //    already used by another button is refused (first one wins).
      let keyValue = existing?.key ?? ""
      let key = ""
      for (;;) {
        const entered = await editTextDialog({
          title: "Keyboard shortcut",
          value: keyValue,
          placeholder: "Optional: f5, ctrl+o, <leader>7 (blank = none)",
          multiline: false,
          allowBlank: true,
        })
        if (entered === undefined) return undefined
        keyValue = entered
        key = entered.trim()
        if (!key) break
        if (!isSafeShortcut(key)) {
          toast("Shortcut must be an F-key, ctrl/alt/shift/meta/super combo, or <leader>…")
          continue
        }
        const clash = buttons().find(
          (b) => b !== existing && String(b.key ?? "").trim().toLowerCase() === key.toLowerCase(),
        )
        if (clash) {
          toast(`${buttonLabel(clash)} already uses ${clash.key}`)
          continue
        }
        break
      }

      // The symbol is the label; a blank one is left unset so `buttonLabel`
      // derives the default (the command's /name or the prompt's first line).
      const raw = { kind, ...target }
      if (symbol) raw.label = symbol
      if (key) raw.key = key
      return normalizeButton(raw)
    }

    // Pick the command a button runs: from the live slash-command list (which
    // yields a friendly label + the real command id), or typed by hand.
    async function pickCommand(existing) {
      const live = commandChoices(safe(() => context.keymap.commands()))
      const options = live.map((c) => ({
        title: `/${c.name}${c.title ? "  —  " + c.title : ""}`,
        // Carry the live `arguments` flag so the wizard can offer the
        // optional argument field only for commands that take one.
        value: { slash: c.name, fallback: c.id, arguments: c.arguments },
      }))
      options.push({ title: "Enter a command name or id…", value: { manual: true } })
      const picked = await pickSelect({ title: "Command to run", options })
      if (!picked) return undefined
      if (!picked.manual) {
        return { slash: picked.slash, fallback: picked.fallback, arguments: picked.arguments }
      }
      // A manually typed command has no live metadata, so no `arguments` key:
      // a stored `arg` can still be hand-written in the config and is passed.
      const typed = await editTextDialog({
        title: "Command (slash name or id, no leading /)",
        value: existing?.slash ?? existing?.fallback ?? "",
        placeholder: "sstats",
        multiline: false,
      })
      if (typed == null || !typed.trim()) return undefined
      // Store the same token as name + fallback so resolution works whether
      // the user typed a slash name (resolved live) or a bare command id.
      const name = typed.trim().replace(/^\//, "")
      return { slash: name, fallback: name }
    }

    // ---- manager ------------------------------------------------------------
    // The button list with add / edit / delete / reorder.  Each action mutates
    // + persists and the loop reopens the list (the "every action ends in a
    // refresh" idiom) until the user closes it.  `selected` seeds the
    // highlight (a right-click on a chip opens here on that button).
    let managerOpen = false
    function openManager(index) {
      if (managerOpen) return Promise.resolve()
      managerOpen = true
      return manageLoop(index)
        .catch((e) => toast(String(e?.message ?? e)))
        .finally(() => { managerOpen = false })
    }

    async function manageLoop(startIndex) {
      let selected = typeof startIndex === "number" ? startIndex : 0
      for (;;) {
        const list = buttons()
        const options = list.map((b, i) => ({
          title: buttonLabel(b),
          right: b.key ? `${b.key} · ${kindSummary(b)}` : kindSummary(b),
          value: { action: "edit", index: i },
        }))
        const chosen = await listDialog({
          title: "Buttons",
          hint: "enter: edit",
          options,
          selected: options.length ? Math.max(0, Math.min(selected, options.length - 1)) : undefined,
          keyActions: [
            { id: "buttons.new", title: "New", bind: "n", hint: "n: new", value: { action: "new" } },
            { id: "buttons.delete", title: "Delete", bind: "d", hint: "d: delete", value: (cur) => (cur ? { action: "delete", index: cur.index } : undefined) },
            { id: "buttons.up", title: "Move up", bind: "shift+up", hint: "shift+↑/↓: move", value: (cur) => (cur && cur.index > 0 ? { action: "up", index: cur.index } : undefined) },
            { id: "buttons.down", title: "Move down", bind: "shift+down", hint: "", value: (cur) => (cur && cur.index < list.length - 1 ? { action: "down", index: cur.index } : undefined) },
          ],
        })
        if (!chosen) return

        const live = buttons()
        if (chosen.action === "new") {
          const b = await editButtonFlow(null)
          if (b) {
            commitButtons([...live, b])
            selected = live.length
          }
          continue
        }
        const i = chosen.index
        if (i == null || i < 0 || i >= live.length) continue
        if (chosen.action === "edit") {
          const b = await editButtonFlow(live[i])
          if (b) {
            const next = live.slice()
            next[i] = b
            commitButtons(next)
          }
          selected = i
        } else if (chosen.action === "delete") {
          const next = live.slice()
          next.splice(i, 1)
          commitButtons(next)
          selected = Math.max(0, Math.min(i, next.length - 1))
        } else if (chosen.action === "up" && i > 0) {
          const next = live.slice()
          ;[next[i - 1], next[i]] = [next[i], next[i - 1]]
          commitButtons(next)
          selected = i - 1
        } else if (chosen.action === "down" && i < live.length - 1) {
          const next = live.slice()
          ;[next[i + 1], next[i]] = [next[i], next[i + 1]]
          commitButtons(next)
          selected = i + 1
        }
      }
    }

    // ---- sidebar panel ------------------------------------------------------
    let down = null // in-flight mouse press { key, btn } for the paired-release guard

    function fireManage(index) {
      // Deferred a beat like fireRun: the manager opens a dialog and must not
      // catch the activating click's release.
      setTimeout(() => void openManager(index), 50)
    }

    function ButtonsView() {
      dbg("render.buttons")
      const theme = () => context.theme
      const [hovered, setHovered] = createSignal(null)
      // Style vocabulary stolen from the host's own components: hover rows
      // flip `bg` to background.raised.high, active chips use the designed
      // pair background.action.primary.focused + text.action.primary.focused,
      // and `attributes` is a u32 bitmask (BOLD:1, DIM:2).
      const accent = () => theme().hue?.accent?.[200] ?? theme().text.base
      const idleBg = () => theme().background?.raised?.base
      const hotBg = () => theme().background?.action?.primary?.focused ?? theme().background?.raised?.high
      const hotFg = () => theme().text?.action?.primary?.focused ?? theme().hue?.accent?.[100] ?? theme().text.base
      const muted = () => theme().text?.muted ?? theme().text.base
      // Compact by design (user direction 2026-10-09: "Make them take up less
      // space"): no header row and no brackets.  NO `gap` on the wrapping row
      // (gap applies to both axes and grows an empty row at the wrap point).
      // Each label ends with a non-breaking space — never trimmed, invisible
      // at the line ends, and inside the hover pill so hovering never changes
      // the row's width.
      const chip = (key, label, onDown, onUp, idleFg) =>
        h(
          "text",
          {
            flexShrink: 0,
            onMouseOver: () => setHovered(key),
            onMouseOut: () => setHovered((prev) => (prev === key ? null : prev)),
            onMouseDown: onDown,
            onMouseUp: onUp,
            fg: () => (hovered() === key ? hotFg() : (idleFg?.() ?? accent())),
            bg: () => (hovered() === key ? hotBg() : idleBg()),
            attributes: () => (hovered() === key ? 1 : 0),
          },
          label,
        )

      const buttonChip = (button) => {
        const key = button
        const idx = () => buttons().indexOf(button)
        return chip(
          key,
          () => `${buttonLabel(button)}\u00A0`,
          (event) => { down = { key, btn: event?.button ?? 0 } },
          (event) => {
            const d = down
            down = null
            const btn = event?.button ?? 0
            if (!d || d.key !== key || d.btn !== btn) return
            if (btn === 2) fireManage(idx())
            else fireRun(button)
          },
        )
      }

      // Hover info row: one line directly under the chips, ALWAYS present so
      // the sidebar height never jumps as the pointer moves.  It describes the
      // hovered chip (a button's command + stored argument, or its prompt), is
      // blank when nothing is hovered, and the text node truncates to the row.
      // It is the wrapping row's last child with a full-width basis, which
      // forces it onto its own line beneath the chips while the existing
      // outer box keeps a single child (the chips row).
      const info = () => {
        const key = hovered()
        if (!key) return ""
        // A chip removed while hovered never fires onMouseOut, so the signal
        // can retain a deleted button object: describe it only while it is
        // still in the live list (otherwise the row would show stale text).
        if (!buttons().includes(key)) return ""
        const summary = buttonSummary(key)
        return isSafeShortcut(key.key) ? `${key.key}  ·  ${summary}` : summary
      }

      // Optional per-button shortcuts, registered from the mounted view so
      // they resolve through the Solid keymap context.  No priority: the
      // prompt and dialog layers must win over these global binds.  Only safe
      // keys are bound; an unsafe hand-edited key stays in the file untouched.
      try {
        context.keymap.layer(() => ({
          mode: "global",
          commands: keyedButtons(buttons()).map(({ button, index, key }) => ({
            id: `buttons.shortcut.${index}`,
            title: `Run ${buttonLabel(button)}`,
            group: "Buttons",
            bind: key,
            run: () => fireRun(button),
          })),
        }))
      } catch (e) { dbg("shortcuts.err", { error: String(e?.message ?? e) }) }

      return h(
        "box",
        {},
        h(
          "box",
          { flexDirection: "row", flexWrap: "wrap" },
          h(For, { each: () => buttons() }, (button) => buttonChip(button)),
          // Full-width, zero-height line break: guarantees the info row starts
          // on its own line under the chips instead of relying only on the
          // wrap/shrink resolution of the row below it.
          h("box", { width: "100%", height: 0, flexShrink: 0 }),
          h(
            "box",
            { flexDirection: "row", height: 1, width: "100%", flexShrink: 0 },
            h(
              "text",
              {
                style: () => ({ fg: muted() }),
                height: 1,
                wrapMode: "none",
                truncate: true,
                flexGrow: 1,
              },
              () => clip(info(), 120),
            ),
          ),
        ),
      )
    }

    // Sidebar panel ("sidebar.content" is the spelling the host accepts —
    // mcp-toggle/tui.js mounts only the dotted form).
    try {
      const off = context.ui.slot({ append: "sidebar.content", render: () => h(ButtonsView) })
      if (typeof off === "function") cleanups.push(off)
      dbg("slot.ok", { name: "sidebar.content" })
    } catch (e) {
      dbg("slot.err", { name: "sidebar.content", error: String(e) })
    }

    // The /buttons (alias /btn) slash command opens the manager.  Registered
    // like the scheduler's commands (keymap layer in setup).
    cleanups.push(
      context.keymap.layer(() => ({
        mode: "global",
        commands: [
          {
            id: "buttons.open",
            title: "Configure buttons",
            group: "Buttons",
            palette: true,
            slash: { name: "buttons", aliases: ["btn"] },
            run: () => void openManager(undefined),
          },
        ],
        bindings: [],
      })),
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
