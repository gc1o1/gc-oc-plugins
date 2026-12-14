import { Plugin } from "@opencode/plugin/tui"
import { jsx as h } from "@opentui/solid/jsx-runtime"
import { createSignal } from "solid-js"
import { CompletionRpc, CANDIDATES, DEFAULT_TRIGGER_KEY, applyCompletionModelChoice, chipClickAction, completionEffortChoices, completionModelRowFor, completionModelRows, fieldValue, formatTriggerKey, isModelRow, isPairedRelease, isShowChipRow, isTriggerKeyRow, mixHex, modelRef, settingsRows, showChipValue, statusLabel, triggerKeyValue } from "./shared.js"
import { readOptions, writeOption } from "./index.js"
import { readOptionsFile, writeOptionsFile } from "./config.js"
import { createCompleter } from "./controller.js"

// Experimental host adapter, like a terminal editor plugin: fail closed if the
// renderer changes. Restrict to the actual prompt so dialogs are never edited.
export function editorSnapshot(context) {
  try {
    const editor = context.renderer.currentFocusedEditor
    return editor ? promptSnapshot(context, editor, true) : null
  } catch { return null }
}

// Validate one editor as the host prompt. requireFocus demands current focus;
// without it a remembered prompt editor stays usable while the palette or a
// dialog owns focus.
export function promptSnapshot(context, editor, requireFocus = true) {
  try {
    if (!editor || (requireFocus && !editor.focused) || editor.isDestroyed ||
      editor.traits?.role !== "prompt" || editor.traits?.owner !== "opencode" ||
      editor.traits?.status === "SHELL" || editor.traits?.capture?.includes("submit") ||
      (typeof editor.hasSelection === "function" ? editor.hasSelection() : editor.hasSelection) ||
      typeof editor.plainText !== "string" || typeof editor.insertText !== "function") return null
    const text = editor.plainText, cursor = editor.cursorOffset
    const route = context.ui.router.current()
    const scope = route?.type === "session" ? (route.sessionID ?? route.params?.sessionID) : route?.type === "home" ? "home" : null
    if (!scope) return null
    // The tested V2 host exposes UTF-16 offsets (including astral characters).
    return { editor, scope, text, cursor, atEnd: cursor === text.length }
  } catch { return null }
}

export default Plugin.define({
  id: "prompt-complete",
  setup(context) {
    const opts = readOptions(context.options)
    if (!opts.enabled) return
    const [view, setView] = createSignal({ status: "idle" })
    // Index of the candidate the picker currently highlights (0-based).
    const [chosen, setChosen] = createSignal(0)
    const [showChip, setShowChip] = createSignal(opts.showStatusChip === true)
    const [triggerBind, setTriggerBind] = createSignal(opts.triggerKey ?? DEFAULT_TRIGGER_KEY)
    const toast = (message) => context.ui.toast.show({ title: "Prompt completion", message, duration: 3500 })
    const toastError = (message) =>
      context.ui.toast.show({ title: "Prompt completion", message, variant: "error", duration: 8000 })
    const publish = (next) => {
      if (next.status === "ready") setChosen(0)
      setView(next)
      if (next.status === "error" && !showChip()) toastError(String(next.error ?? "Completion failed"))
    }
    const client = context.client.rpc(CompletionRpc)
    let promptEditor = null
    // The palette and dialogs steal host focus; keep serving the draft typed in
    // the prompt behind them while that editor stays valid.
    const snap = () => {
      const focused = editorSnapshot(context)
      if (focused) { promptEditor = focused.editor; return focused }
      return promptEditor ? promptSnapshot(context, promptEditor, false) : null
    }
    const completer = createCompleter({
      options: opts,
      snapshot: snap,
      publish,
      request: async (snapshot, signal) => {
        // In a session, let the server ground the suggestions in the recent
        // conversation (the snapshot scope carries the sessionID).
        const sessionID = snapshot.scope && snapshot.scope !== "home" ? snapshot.scope : ""
        const response = await client.complete(
          sessionID ? { prefix: snapshot.text, sessionID } : { prefix: snapshot.text },
          { signal },
        )
        const data = response?.data ?? response
        if (response?.error) throw new Error(response.error?.data ?? response.error?.message ?? "Completion request failed")
        return data
      },
    })
    // Model + effort picker behind the settings dialog's model row / `m` key:
    // load the enabled model catalog, pick a model then an effort variant,
    // preselect the configured model (and its variant only for that row), and
    // persist both to the user options file. The caller owns presentation
    // (close, run, reopen in a finally). Returns the picked row on success,
    // null on cancel/failure.
    const chooseCompletionModel = async (context) => {
      const toastError = (message) =>
        context.ui.toast.show({ title: "Prompt completion", message, variant: "error", duration: 8000 })
      let rows
      try {
        const location = context.location ?? context.data.location.default()
        await context.data.location.model.sync(location)
        rows = completionModelRows(context.data.location.model.list(location) ?? [])
      } catch (e) {
        toastError(`Model list failed: ${String(e?.message ?? e).slice(0, 200)}`)
        return null
      }
      if (!rows.length) {
        toastError("No models available for prompt completion")
        return null
      }
      // Pre-highlight the configured model and, only for that row, its
      // configured effort; a model not in the enabled list leaves both selects
      // at their default.
      const before = readOptionsFile()
      const current = modelRef(before.model)
      const currentRow = completionModelRowFor(rows, current)
      const currentVariant = typeof before.variant === "string" ? before.variant.trim() : ""
      let picked
      try {
        picked = await context.ui.dialog.select({
          title: "Completion model",
          placeholder: "Filter models…",
          options: rows,
          current: currentRow?.value,
        })
      } catch (e) {
        toastError(`Could not set the completion model: ${String(e?.message ?? e).slice(0, 200)}`)
        return null
      }
      if (picked == null) return null
      const value = picked?.value ?? picked
      const row = rows.find((r) => r.value === String(value))
      if (!row) {
        toastError("Could not map that pick to a model")
        return null
      }
      let effort
      try {
        effort = await context.ui.dialog.select({
          title: `Effort for ${row.title}`,
          options: completionEffortChoices(row.model),
          current: row === currentRow ? currentVariant : "",
        })
      } catch (e) {
        toastError(`Could not set the completion model: ${String(e?.message ?? e).slice(0, 200)}`)
        return null
      }
      if (effort == null) return null
      const variant = String(effort?.value ?? effort)
      try {
        // Fresh read right before the write so a concurrent edit survives.
        const providerID = row.model.providerID
        const modelID = row.model.modelID || row.model.id
        writeOptionsFile(applyCompletionModelChoice(readOptionsFile(), providerID, modelID, variant))
        // Live-apply: the completer reads this object per request, and the
        // server re-reads the options file per request.
        Object.assign(opts, { model: `${providerID}/${modelID}`, variant })
        toast(`Completion model: ${row.title}${variant ? "@" + variant : ""}`)
        return row
      } catch (e) {
        toastError(`Could not save the completion model: ${String(e?.message ?? e).slice(0, 200)}`)
        return null
      }
    }
    // Settings dialog: a visible "Model / effort" row on top (settingsRows()),
    // then one row per numeric tuning field over a small text input. Typed
    // digits land in the input; bound keys (enter/up/down/m/escape) are consumed
    // by the dialog's keymap layer first — the sibling dialog idiom. Enter (or a
    // click) on the "Model / effort" row opens the model/effort picker; `m` does
    // so from any row except the Trigger key row, where j/k/m type normally
    // (chords like alt+j/alt+k/alt+m must stay typeable there).
    let settingsOpen = false
    // Dialog generation: a host-initiated dismissal fires show()'s on-close
    // callback, which must never reset the guard of a dialog opened after it.
    let settingsEpoch = 0
    const openSettings = () => {
      const safe = (fn) => { try { return fn() } catch { return undefined } }
      const show = safe(() => context.ui.dialog?.show)
      if (typeof show !== "function") { toast("Settings dialog is unavailable in this host"); return }
      if (settingsOpen) return
      settingsOpen = true
      const epoch = ++settingsEpoch
      const hostClosed = () => { if (epoch === settingsEpoch) settingsOpen = false }
      const [sel, setSel] = createSignal(0)
      // Bump after every mutation: the rows read plain options values, which
      // Solid cannot observe.
      const [rev, setRev] = createSignal(0)
      let input = null
      const rows = settingsRows()
      const field = () => rows[sel()]
      const pick = (i) => {
        setSel((i + rows.length) % rows.length)
        setRev((n) => n + 1)
        // The row already shows the current value and its range, so the box
        // starts empty: a fresh number can then be typed without relying on
        // the edit widget's delete key, which some hosts swallow.
        safe(() => input?.setText?.(""))
      }
      const commitChip = () => {
        const text = safe(() => input?.plainText)
        const trimmed = typeof text === "string" ? text.trim() : ""
        let next
        if (!trimmed) {
          next = !opts.showStatusChip
        } else {
          const parsed = showChipValue(text)
          if (parsed === null) {
            toastError("Type on/off for the footer AC chip, or press Enter to toggle")
            pick(sel())
            return
          }
          next = parsed
        }
        Object.assign(opts, writeOption("showStatusChip", next))
        setShowChip(opts.showStatusChip === true)
        setRev((n) => n + 1)
        safe(() => input?.setText?.(""))
      }
      const commitTrigger = () => {
        const text = safe(() => input?.plainText)
        const trimmed = typeof text === "string" ? text.trim() : ""
        if (!trimmed) { pick(sel()); return }
        const next = triggerKeyValue(text)
        if (next === null) {
          toastError(`Invalid trigger key "${trimmed}": use a safe chord like alt+c, ctrl+., f9 or <leader>c, or off to disable`)
          pick(sel())
          return
        }
        Object.assign(opts, writeOption("triggerKey", next))
        setTriggerBind(opts.triggerKey ?? "")
        setRev((n) => n + 1)
        safe(() => input?.setText?.(""))
      }
      const commit = () => {
        // The model row has no numeric value: never apply typed digits to it.
        if (isModelRow(field())) return
        if (isShowChipRow(field())) { commitChip(); return }
        if (isTriggerKeyRow(field())) { commitTrigger(); return }
        const text = safe(() => input?.plainText)
        const next = fieldValue(field(), text)
        // Blank or non-numeric input is a no-op: re-center the row instead.
        if (next == null) { pick(sel()); return }
        // Live-apply in place: the completer reads these options per request.
        Object.assign(opts, writeOption(field().key, next))
        setRev((n) => n + 1)
        safe(() => input?.setText?.(""))
      }
      const close = () => { settingsOpen = false; safe(() => context.ui.dialog.clear()) }
      // The host dialog surface is single: close this card, run the native
      // select, then reopen the card on every path (cancel, empty list, error).
      let modeling = false
      const openModel = () => {
        if (modeling) return
        modeling = true
        close()
        void (async () => {
          try {
            await chooseCompletionModel(context)
          } finally {
            try {
              openSettings()
            } finally {
              modeling = false
            }
          }
        })().catch(() => {})
      }
      // Enter/return (and a click) on the model row opens the picker; on a
      // numeric row it commits the typed value. Kept separate so commit() never
      // applies digits to the model row.
      const activate = () => {
        if (isModelRow(field())) { openModel(); return }
        commit()
      }
      const theme = () => context.theme ?? {}
      const dlg = () => safe(() => theme().surface?.("dialog")) ?? theme()
      // Every color handed to the renderer must be a real value: this host
      // throws on an undefined color and the dialog never paints.
      const accent = () => theme().hue?.accent?.[200] ?? theme().text?.base ?? "#ffffff"
      const muted = () => dlg().text?.muted ?? theme().text?.muted ?? theme().text?.base ?? "#808080"
      const base = () => dlg().text?.base ?? theme().text?.base ?? "#ffffff"
      const SettingsView = () => {
        // Dialog-scoped keys live and die with this view (sibling idiom).
        context.keymap.layer(() => ({
          mode: "global", priority: 20,
          commands: [
            { id: "prompt-complete.settings.down", title: "Next field", bind: "down", run: () => pick(sel() + 1) },
            { id: "prompt-complete.settings.up", title: "Previous field", bind: "up", run: () => pick(sel() - 1) },
            { id: "prompt-complete.settings.down.j", title: "Next field", bind: "j", enabled: () => !isTriggerKeyRow(field()), run: () => pick(sel() + 1) },
            { id: "prompt-complete.settings.up.k", title: "Previous field", bind: "k", enabled: () => !isTriggerKeyRow(field()), run: () => pick(sel() - 1) },
            { id: "prompt-complete.settings.model", title: "Change completion model", bind: "m", enabled: () => !isTriggerKeyRow(field()), run: () => openModel() },
            { id: "prompt-complete.settings.apply", title: "Apply value", bind: "enter", run: () => activate() },
            { id: "prompt-complete.settings.apply.return", title: "Apply value", bind: "return", run: () => activate() },
            { id: "prompt-complete.settings.close", title: "Close settings", bind: "escape", run: () => close() },
          ],
        }))
        return h("box", {
          flexDirection: "column", gap: 1, paddingBottom: 1,
          children: [
            h("box", {
              flexDirection: "row", gap: 2, paddingLeft: 2, paddingRight: 2, height: 1,
              children: [
                h("text", { style: () => ({ fg: accent() }), height: 1, flexShrink: 0, children: "Prompt completion settings" }),
                h("text", { style: () => ({ fg: muted() }), height: 1, flexGrow: 1 }),
                h("text", { style: () => ({ fg: muted() }), height: 1, flexShrink: 0, onMouseUp: () => close(), children: "esc close" }),
              ],
            }),
            h("box", {
              flexDirection: "column", paddingLeft: 2, paddingRight: 2,
              children: rows.map((row, i) => h("box", {
                flexDirection: "row", height: 1,
                onMouseOver: () => pick(i),
                onMouseUp: () => {
                  pick(i)
                  if (isModelRow(row)) { openModel(); return }
                  if (isShowChipRow(row)) { commitChip(); return }
                  safe(() => input?.focus?.())
                },
                children: [
                  h("text", {
                    style: () => ({ fg: sel() === i ? accent() : base() }), height: 1, flexGrow: 1,
                    wrapMode: "none", truncate: true,
                    get children() { return (sel() === i ? "› " : "  ") + row.label },
                  }),
                  h("text", {
                    style: () => ({ fg: sel() === i ? accent() : muted() }), height: 1, flexShrink: 0,
                    get children() {
                      rev()
                      if (isModelRow(row)) return `${opts.model ?? ""}${opts.variant ? "@" + opts.variant : ""}`
                      if (isShowChipRow(row)) return opts.showStatusChip ? "on" : "off"
                      if (isTriggerKeyRow(row)) return opts.triggerKey ? formatTriggerKey(opts.triggerKey) : "(none)"
                      return `${opts[row.key]} (${row.min}-${row.max})`
                    },
                  }),
                ],
              })),
            }),
            h("box", {
              flexDirection: "row", gap: 1, paddingLeft: 2, paddingRight: 2, height: 1,
              children: [
                h("text", { style: () => ({ fg: muted() }), height: 1, flexShrink: 0, children: "New value:" }),
                h("textarea", {
                  ref: (el) => {
                    input = el
                    queueMicrotask(() => {
                      if (!el || el.isDestroyed) return
                      safe(() => {
                        // The model row has no numeric value: keep the box empty.
                        const f = field()
                        const want = isModelRow(f) || isShowChipRow(f) ? "" : isTriggerKeyRow(f) ? String(opts.triggerKey ?? "") : String(opts[f.key])
                        if (el.plainText !== want) el.setText?.(want)
                        el.gotoLineEnd?.()
                        el.focus?.()
                      })
                    })
                  },
                  get width() { rev(); return isTriggerKeyRow(field()) ? 26 : 14 },
                  minHeight: 1, maxHeight: 1, wrapMode: "none",
                  focused: true, focusable: true,
                  onMouseDown: () => safe(() => input?.focus?.()),
                }),
                h("text", {
                  style: () => ({ fg: muted() }), height: 1, flexGrow: 1,
                  get children() {
                    // sel()/rev() keep this hint reactive to the selected row.
                    sel(); rev()
                    const f = field()
                    if (isModelRow(f)) return "enter choose model · ↑↓ field · m model · esc close"
                    if (isShowChipRow(f)) return "enter toggle · or type on/off · ↑↓ field · esc close"
                    if (isTriggerKeyRow(f)) return "e.g. alt+c, ctrl+., f9 · off disables · enter apply · esc close"
                    return "digits · enter apply · ↑↓ field · m model · esc close"
                  },
                }),
              ],
            }),
          ],
        })
      }
      try {
        show(() => h(SettingsView, {}), hostClosed)
      } catch (e) {
        settingsOpen = false
        context.ui.toast.show({
          title: "Prompt completion",
          message: `Settings dialog failed: ${String(e?.message ?? e).slice(0, 200)}`,
          variant: "error", duration: 8000,
        })
        return
      }
      // Size AFTER show (set-before-show renders small) — sibling dialog idiom.
      safe(() => context.ui.dialog.set?.({ size: "xlarge", centered: true }))
    }
    // Key help dialog: every binding on one screen, so the keys stay
    // discoverable without reading the documentation.
    let keysOpen = false
    // Same generation guard as the settings dialog.
    let keysEpoch = 0
    const keysHelpRows = () => {
      const rows = [
        [opts.triggerKey ? (formatTriggerKey(opts.triggerKey) || "(none)") : "(no key)", "propose 5 continuation candidates"],
        ["↑ / ↓", "pick a candidate in the list"],
        ["1 … 5", "insert candidate N at the caret"],
        ["Enter", "insert the picked candidate"],
        ["Esc", "dismiss the list / cancel the request (prompt focused)"],
        ["/autocomplete  (/ac)", "settings dialog"],
        ["/autocomplete-keys  (/ackeys)", "this key help"],
        ["palette: Request prompt completion", "propose candidates on demand"],
        ["/ac → Trigger key", opts.triggerKey ? `currently ${formatTriggerKey(opts.triggerKey)}` : "disabled — set one in /ac"],
      ]
      if (showChip() || opts.showStatusChip) {
        rows.push(
          ["left-click the AC chip", "request candidates (same as the trigger key)"],
          ["right-click the AC chip", "open the settings dialog"],
        )
      } else {
        rows.push(["/ac → Footer AC chip", "off by default — enable in settings"])
      }
      rows.push(
        ["/ac button (buttons sidebar)", "settings dialog"],
        ["Tab", "never bound by this plugin"],
      )
      return rows
    }
    const openKeys = () => {
      const safe = (fn) => { try { return fn() } catch { return undefined } }
      const show = safe(() => context.ui.dialog?.show)
      if (typeof show !== "function") { toast("Key help is unavailable in this host"); return }
      if (keysOpen) return
      keysOpen = true
      const epoch = ++keysEpoch
      const hostClosed = () => { if (epoch === keysEpoch) keysOpen = false }
      const close = () => { keysOpen = false; safe(() => context.ui.dialog.clear()) }
      const theme = () => context.theme ?? {}
      const dlg = () => safe(() => theme().surface?.("dialog")) ?? theme()
      // Every color handed to the renderer must be a real value: this host
      // throws on an undefined color and the dialog never paints.
      const accent = () => theme().hue?.accent?.[200] ?? theme().text?.base ?? "#ffffff"
      const muted = () => dlg().text?.muted ?? theme().text?.muted ?? theme().text?.base ?? "#808080"
      const base = () => dlg().text?.base ?? theme().text?.base ?? "#ffffff"
      const KeysView = () => {
        context.keymap.layer(() => ({
          mode: "global", priority: 20,
          commands: [{ id: "prompt-complete.keys.close", title: "Close key help", bind: "escape", run: () => close() }],
        }))
        return h("box", {
          flexDirection: "column", gap: 1, paddingBottom: 1,
          children: [
            h("box", {
              flexDirection: "row", gap: 2, paddingLeft: 2, paddingRight: 2, height: 1,
              children: [
                h("text", { style: () => ({ fg: accent() }), height: 1, flexShrink: 0, children: "Prompt completion keys" }),
                h("text", { style: () => ({ fg: muted() }), height: 1, flexGrow: 1 }),
                h("text", { style: () => ({ fg: muted() }), height: 1, flexShrink: 0, onMouseUp: () => close(), children: "esc close" }),
              ],
            }),
            h("box", {
              flexDirection: "column", paddingLeft: 2, paddingRight: 2,
              children: keysHelpRows().map(([key, what]) => h("box", {
                flexDirection: "row", height: 1,
                children: [
                  h("text", {
                    style: () => ({ fg: accent() }), height: 1, width: 34,
                    wrapMode: "none", truncate: true, children: key,
                  }),
                  h("text", {
                    style: () => ({ fg: base() }), height: 1, flexGrow: 1,
                    wrapMode: "none", truncate: true, children: what,
                  }),
                ],
              })),
            }),
          ],
        })
      }
      try {
        show(() => h(KeysView, {}), hostClosed)
      } catch (e) {
        keysOpen = false
        context.ui.toast.show({
          title: "Prompt completion",
          message: `Key help dialog failed: ${String(e?.message ?? e).slice(0, 200)}`,
          variant: "error", duration: 8000,
        })
        return
      }
      // Size AFTER show (set-before-show renders small) — sibling dialog idiom.
      safe(() => context.ui.dialog.set?.({ size: "xlarge", centered: true }))
    }
    const refusals = {
      "no-prompt": "Focus an ordinary text prompt and try again",
      caret: "Move the caret to the end of your draft first",
      draft: "Draft skipped: command, @ token, credential-looking, or too large",
      busy: "A completion is already running — Esc cancels it",
    }
    // One request path shared by the trigger key and the chip's left-click, so both obey
    // the same checks and refuse with the same toasts.
    const requestCompletion = () => {
      if (!completer.trigger()) toast(refusals[completer.lastReason] ?? "Focus an ordinary text prompt and try again shortly")
    }
    const panel = () => h("box", {
      flexDirection: "column", paddingLeft: 2, paddingRight: 1,
      // No fixed height: it auto-sizes to the rows below and collapses to
      // nothing while idle. A height getter that returns undefined leaves any
      // previously applied value stuck (props patch per key), which clipped the
      // first preview row to zero height after mounting empty.
      get children() {
        const state = view()
        if (state.status === "idle") return []
        if (state.status === "ready") {
          // One row per candidate; the pick is an inverted accent chip that
          // spans the row (the pathpick idiom). Clicking a row picks it. Each
          // row is prefixed with its 1-based number — the digit key that
          // inserts it, so the list doubles as the key legend.
          const accent = context.theme.hue?.accent?.[200] ?? context.theme.text.base
          const plainBg = context.theme.background?.base ?? context.theme.background?.raised?.high
          const plainFg = context.theme.text.muted ?? context.theme.text.base
          const selFg = context.theme.background?.base ?? context.theme.text.base
          // The number is a quiet hint, not content: a dimmed accent on a
          // normal row and a dimmed selection color on the picked chip.
          const numFg = mixHex(accent, plainBg, 0.55)
          const selNum = mixHex(selFg, accent, 0.6)
          const rows = state.suffixes.map((suffix, i) => h("box", {
            flexDirection: "row", height: 1,
            onMouseUp: () => setChosen(i),
            get backgroundColor() { return chosen() === i ? accent : plainBg },
            children: [
              h("text", {
                height: 1, flexShrink: 0, wrapMode: "none",
                get style() {
                  const picked = chosen() === i
                  return { fg: picked ? selNum : numFg, bg: picked ? accent : plainBg }
                },
                get children() { return (chosen() === i ? "› " : "  ") + (i + 1) + ". " },
              }),
              h("text", {
                height: 1, flexGrow: 1, wrapMode: "none", truncate: true,
                get style() {
                  const picked = chosen() === i
                  return { fg: picked ? selFg : plainFg, bg: picked ? accent : plainBg }
                },
                get children() { return suffix.trimStart() },
              }),
            ],
          }))
          return [...rows, h("text", {
            fg: context.theme.text.muted,
            children: `↑↓ pick · 1-5 insert · Enter insert · Esc dismiss · ${(state.ms / 1000).toFixed(1)}s`,
          })]
        }
        // Loading and failure are conveyed by the chip alone when it is shown
        // ("AC …" / "AC ✗"); nothing is painted above the prompt for those
        // states. When the chip is hidden, errors toast via publish().
        return []
      },
    })
    // Compact status chip in the prompt footer's status strip, beside the other
    // plugin badges: "AC" idle, "AC …" while gathering candidates, "AC ✓" once
    // the list is ready, "AC ✗" on error. Hidden by default (enable it in /ac):
    // the slot renders null while hidden (see the registration below), so no
    // empty text node takes a cell plus the footer flex gap and shifts the
    // footer. Left-clicking it asks for candidates exactly like the trigger
    // key; right-click opens the settings dialog.
    const chip = () => {
      const [hovered, setHovered] = createSignal(false)
      // Some OpenTUI builds never dispatch a leave event; a one-second hold
      // self-heals a chip stuck in its hover colors (sibling plugin idiom).
      let hold = null
      // Button recorded at mouse-down; only its release may act
      // (isPairedRelease — a stray release must not trigger a request or open
      // the dialog).
      let press = null
      const hoverOn = () => {
        setHovered(true)
        if (hold) clearTimeout(hold)
        hold = setTimeout(() => setHovered(false), 1000)
      }
      const hoverOff = () => { if (hold) clearTimeout(hold); hold = null; setHovered(false) }
      return h("text", {
        get children() { return statusLabel(view()) },
        get style() {
          const theme = context.theme
          // Always paint fg and bg together: the style record patches per key,
          // so a missing bg would stick from a previous state forever.
          const bg = theme?.background?.base ?? theme?.background?.raised?.high
          if (hovered()) return {
            fg: theme?.text?.action?.primary?.focused ?? theme?.text?.base,
            bg: theme?.background?.action?.primary?.focused ?? theme?.background?.raised?.high,
          }
          const status = view().status
          const fg = status === "loading"
            ? (theme?.text?.feedback?.warning?.base ?? theme?.text?.muted ?? theme?.text?.base)
            : status === "error"
              ? (theme?.text?.feedback?.error?.base ?? theme?.text?.feedback?.warning?.base ?? theme?.text?.muted ?? theme?.text?.base)
              : status === "ready" ? (theme?.text?.base ?? theme?.text?.muted)
                : (theme?.text?.muted ?? theme?.text?.base)
          return { fg, bg }
        },
        onMouseOver: hoverOn, onMouseMove: hoverOn, onMouseEnter: hoverOn,
        onMouseOut: hoverOff, onMouseLeave: hoverOff,
        onMouseDown: (event) => { press = event?.button ?? 0 },
        onMouseUp: (event) => {
          if (!isPairedRelease(press, event)) return
          press = null
          if (chipClickAction(event) === "settings") {
            try { openSettings() } catch {}
            return
          }
          try { requestCompletion() } catch {}
        },
      })
    }
    const unregister = []
    // Register keyboard commands from a mounted slot, as required by the host's
    // Solid keymap context. Dedicated keys leave Tab's native behavior intact.
    // The picker keys run only while the list is ready and a prompt editor is
    // focused, so arrows/Enter/digits are never stolen from other widgets.
    const ready = () => view().status === "ready" && !!editorSnapshot(context)
    unregister.push(context.ui.slot({ append: "app", render: () => {
      context.keymap.layer(() => ({ mode: "global", priority: 110, commands: [
        {
          id: "prompt-complete.accept.enter", title: "Insert prompt completion", bind: "enter", palette: false,
          enabled: ready,
          run: () => completer.accept(chosen()),
        },
        {
          id: "prompt-complete.accept.return", title: "Insert prompt completion", bind: "return", palette: false,
          enabled: ready,
          run: () => completer.accept(chosen()),
        },
        {
          id: "prompt-complete.pick.up", title: "Previous prompt completion", bind: "up", palette: false,
          enabled: ready,
          run: () => { const list = view().suffixes ?? []; if (list.length) setChosen((chosen() - 1 + list.length) % list.length) },
        },
        {
          id: "prompt-complete.pick.down", title: "Next prompt completion", bind: "down", palette: false,
          enabled: ready,
          run: () => { const list = view().suffixes ?? []; if (list.length) setChosen((chosen() + 1) % list.length) },
        },
        ...Array.from({ length: CANDIDATES }, (_, i) => ({
          id: "prompt-complete.insert." + (i + 1), title: "Insert prompt completion " + (i + 1),
          bind: String(i + 1), palette: false,
          enabled: () => ready() && (view().suffixes?.length ?? 0) >= i + 1,
          run: () => completer.accept(i),
        })),
        {
          id: "prompt-complete.dismiss", title: "Dismiss prompt completion", bind: "escape", palette: false,
          enabled: () => ["ready", "loading", "error"].includes(view().status) && !!editorSnapshot(context),
          run: () => completer.dismiss(),
        },
        {
          id: "prompt-complete.request", title: "Request prompt completion", group: "Prompt",
          ...(triggerBind() ? { bind: triggerBind() } : {}),
          run: () => requestCompletion(),
        },
        {
          id: "prompt-complete.settings", title: "Prompt completion settings", palette: true,
          slash: { name: "autocomplete", aliases: ["ac"] }, group: "Prompt",
          run: () => openSettings(),
        },
        {
          id: "prompt-complete.keys", title: "Prompt completion keys", palette: true,
          slash: { name: "autocomplete-keys", aliases: ["ackeys"] }, group: "Prompt",
          run: () => openKeys(),
        },
      ] }))
      return h("box", { height: 0, width: 0 })
    } }))
    // Null-render while hidden: an empty text node would still take a cell
    // plus the footer flex gap (+3 columns, verified on the scheduler badge).
    // showChip() is read in the render body so Solid re-runs it on toggle.
    unregister.push(context.ui.slot({ prepend: "prompt.footer.status", render: () => (showChip() ? chip() : null) }))
    unregister.push(context.ui.slot({ append: "session.composer.top", render: panel }))
    // Home has no composer.top anchor. Claim its footer only while visible.
    let homeClaim = null
    const poll = setInterval(() => {
      completer.poll()
      const home = context.ui.router.current()?.type === "home" && view().status === "ready"
      if (home && !homeClaim) homeClaim = context.ui.slot({ replace: "prompt.footer", render: panel })
      if (!home && homeClaim) { homeClaim(); homeClaim = null }
    }, 100)
    return () => {
      clearInterval(poll)
      completer.stop()
      homeClaim?.()
      for (const remove of unregister) remove()
    }
  },
})
