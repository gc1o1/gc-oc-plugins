/** @jsxImportSource @opentui/solid */
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import type { MouseEvent } from "@opentui/core"
import { Show, For, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { createDigestEngine } from "./digest-engine.mjs"
import { buildProviderConfig, parseModelReference, runTextJob } from "./digest-llm.mjs"
import { composeDigestModel, digestEffortChoices, digestModelRowFor, digestModelRows } from "./digest-model.mjs"
import { appendPluginLog, resolveOptions, saveDigestModel } from "./options.mjs"
import { beginSessionRefresh, createSerialGate, sessionSnapshot } from "./session-snapshot.mjs"
import { buildDigestRows } from "./view-rows.mjs"
import { viewerKeysEnabled } from "./viewer-keys.mjs"
import { digestFooter, paneWindow, scrollbarCells, shouldAutoRefresh, stepDepth } from "./viewer-layout.mjs"
import { sourceErrorState, sourceStateFor } from "./source-state.mjs"

const VIEWER_NAME = "task-digest.viewer"

type DigestState = {
  sessionID: string | null
  messages: any[]
  revert: any
  signature: string
  loaded: boolean
  error: string | null
}

function blankState(): DigestState {
  return { sessionID: null, messages: [], revert: null, signature: "", loaded: false, error: null }
}

async function listMessages(context: any, sessionID: string): Promise<any[]> {
  let messages: any[] = []
  for (let attempt = 0; attempt < 2; attempt += 1) {
    messages = context.data.session.message.list(sessionID) ?? []
    if (messages.length) break
    const sync = context.data.session.message.sync
    if (typeof sync === "function") {
      try {
        await sync(sessionID)
      } catch {
        // The cached list may still be usable.
      }
    }
  }
  return messages
}

function hue(theme: any, name: string, step: number) {
  return theme?.hue?.[name]?.[step] ?? theme?.hue?.[name]?.[String(step)]
}

function paint(value: any): string | undefined {
  if (typeof value === "string") return value
  return value?.toHex?.() ?? value?.hex ?? undefined
}

function themeColors(theme: any) {
  const base = paint(theme?.text?.base) ?? paint(theme?.current?.text) ?? "#d5c4a1"
  const muted = paint(theme?.text?.muted) ?? paint(theme?.current?.textMuted) ?? "#928374"
  const accent = paint(hue(theme, "accent", 200)) ?? paint(theme?.current?.accent) ?? "#83a598"
  const red =
    paint(theme?.text?.feedback?.error?.base) ??
    paint(hue(theme, "red", 300)) ??
    paint(theme?.current?.error) ??
    "#fb4934"
  const green =
    paint(theme?.text?.feedback?.success?.base) ??
    paint(hue(theme, "green", 300)) ??
    paint(theme?.current?.success) ??
    "#b8bb26"
  const yellow =
    paint(theme?.text?.feedback?.warning?.base) ??
    paint(hue(theme, "yellow", 300)) ??
    paint(theme?.current?.warning) ??
    "#fabd2f"
  const orange = paint(hue(theme, "orange", 300)) ?? "#fe8019"
  const cyan = paint(hue(theme, "cyan", 300)) ?? "#8ec07c"
  const blue = paint(hue(theme, "blue", 300)) ?? paint(theme?.current?.info) ?? "#83a598"
  const purple = paint(hue(theme, "purple", 300)) ?? "#d3869b"
  return { base, muted, accent, red, green, yellow, orange, cyan, blue, purple }
}

function isDigestEvent(event: any) {
  const type = String(event?.type ?? event?.details?.type ?? "")
  return type.startsWith("message") || type.startsWith("part") || type.startsWith("session")
}

/** A click target that leaves text selection and modified clicks alone. */
function rowClick(action: () => void) {
  let pressed: { x: number; y: number; selection: { isDragging: boolean } | null } | null = null
  const cancel = () => { pressed = null }
  return {
    onMouseDown(event: MouseEvent) {
      const selection = event.currentTarget?.ctx.getSelection() ?? null
      pressed = event.button === 0 && !event.modifiers.shift && !event.modifiers.alt && !event.modifiers.ctrl
        ? { x: event.x, y: event.y, selection: selection?.isDragging ? selection : null } : null
    },
    onMouseDrag: cancel,
    onMouseDragEnd: cancel,
    onMouseOut(event: MouseEvent) { if (event.target === event.currentTarget) cancel() },
    onMouseUp(event: MouseEvent) {
      const click = pressed && event.button === 0 && event.x === pressed.x && event.y === pressed.y &&
        (!pressed.selection || (event.currentTarget?.ctx.getSelection() === pressed.selection && pressed.selection.isDragging)) &&
        !event.modifiers.shift && !event.modifiers.alt && !event.modifiers.ctrl
      pressed = null
      if (click) action()
    },
  }
}

// `m` opens a two-step model + effort picker. The digest completion reads the
// live options binding at call time, so persisting the choice here applies to
// the NEXT call without a reload. Effort rides INSIDE the model string as an
// omp-style `provider/model:effort` suffix (the direct client splits it into
// its reasoning field); there is deliberately no top-level effort key. Defined
// at plugin scope (the msg-summary/scheduler idiom): it takes `context`
// explicitly, owns no panel presentation, and never closes the viewer. Returns
// the chosen row on success, or null on cancel/failure.
let modelPickerRunning = false
// While the native model/effort picker's select owns the terminal, the viewer
// must consume NO key at all — including Escape — so the dialog's filter and
// its own cancel get every keystroke. The keymap layer's `enabled` predicate
// (below) disables the whole layer while the host dialog stack is up, so the
// dialog receives typing and Escape cancels the picker. This per-command guard
// stays as a belt for the tick before the host pushes the "modal" mode: the
// flag is set synchronously when the picker opens, while the keymap mode
// follows. Wrap each viewer keymap command centrally; the guard reads the live
// module-scope flag at dispatch time (no Solid signal needed) and otherwise
// leaves every command's behavior untouched.
const guardViewerCommand = (command: any) => ({
  ...command,
  run: (...args: any[]) => {
    if (modelPickerRunning) return
    return command.run(...args)
  },
})

async function chooseDigestModel(
  context: any,
  deps: {
    rows: () => Promise<any[]>
    current: () => string
    save: (reference: string) => boolean
    applied: (reference: string) => string
  },
) {
  // One native select at a time: an impatient second `m` while the first
  // dialog owns the terminal must not stack a second select on the panel.
  if (modelPickerRunning) return null
  modelPickerRunning = true
  const toastError = (message: string) => {
    appendPluginLog(`digest model picker: ${message}`)
    context.ui?.toast?.show({ message: `Task digest: ${message}`, variant: "error" })
  }
  try {
    if (typeof context.ui?.dialog?.select !== "function") {
      toastError("the host has no model dialog")
      return null
    }
    let rows: any[]
    try {
      rows = await deps.rows()
    } catch (error: any) {
      toastError(`model list failed: ${String(error?.message ?? error).slice(0, 160)}`)
      return null
    }
    if (!Array.isArray(rows) || !rows.length) {
      toastError("no digest models available")
      return null
    }
    // Fresh read right before highlighting and saving so a concurrent edit
    // survives; `current` is the live option the next digest call will use,
    // not a value captured when the view opened.
    const currentRef = deps.current()
    const parsedCurrent = parseModelReference(currentRef)
    const currentRow = digestModelRowFor(rows, currentRef)
    const picked = await context.ui.dialog.select({
      title: "Digest model",
      placeholder: "Filter models…",
      options: rows,
      current: currentRow?.value,
    })
    if (picked == null) return null
    // dialog.select resolves the option's `value` — or the option object
    // itself on some wrapper versions.
    const value = picked?.value ?? picked
    const row = rows.find((item: any) => item.value === String(value))
    if (!row) {
      toastError("could not map that pick to a model")
      return null
    }
    const effortPick = await context.ui.dialog.select({
      title: `Effort for ${row.title}`,
      options: digestEffortChoices(row.model),
      current: row === currentRow ? (parsedCurrent?.effort ?? "") : "",
    })
    if (effortPick == null) return null
    const effort = String(effortPick?.value ?? effortPick)
    const composed = composeDigestModel(row.model.providerID, row.model.modelID || row.model.id, effort)
    if (!deps.save(composed)) {
      toastError("could not save the digest model")
      return null
    }
    // The saved file is not always the effective pin: registration options
    // win, and their digestModel shadows the file. Re-resolving the live
    // options here reports what the NEXT digest call will actually use.
    const effective = deps.applied(composed)
    const label = effort ? `${row.title} @ ${effort}` : row.title
    appendPluginLog(`digest model chosen saved=${composed} effective=${effective}`)
    if (effective !== composed) {
      context.ui.toast.show({
        message: `Task digest model: ${label} saved, but registration options keep ${effective || "the default model"}`,
        variant: "warning",
      })
    } else {
      context.ui.toast.show({
        message: `Task digest model: ${label} · applies to the next update`,
        variant: "success",
      })
    }
    return row
  } catch (error: any) {
    toastError(`could not set the digest model: ${String(error?.message ?? error).slice(0, 160)}`)
    return null
  } finally {
    modelPickerRunning = false
  }
}

function DigestViewer(props: {
  panel: any
  sessionID: string
  state: () => DigestState
  refresh: (sessionID: string) => Promise<boolean>
  digest: any
  digestVersion: () => number
  digestModel: string
  digestEnabled: boolean
  autoRefreshMs: number
  pickModel: () => Promise<any>
}) {
  const context = usePlugin()
  const colors = themeColors(context.theme)
  const [offset, setOffset] = createSignal(0)
  // Zero-based nesting level shown by the outline: 1 shows only top-level
  // bullets, 2 adds their children, and so on. The view always opens at the
  // most compact level and remembers the current choice while it is open.
  const [depth, setDepth] = createSignal(1)
  // Per-item disclosure overrides on top of the global depth. Keys are
  // namespaced by the task key inside digestOutlineRows.
  const [overrides, setOverrides] = createSignal({
    expanded: new Set<string>(),
    collapsed: new Set<string>(),
  })
  const width = createMemo(() => Math.max(20, Number(props.panel.width ?? 80) || 80))
  // One column for the scrollbar and one cell of padding on each side.
  const contentWidth = createMemo(() => Math.max(17, width() - 3))
  const footerWidth = createMemo(() => Math.max(18, width() - 2))

  createEffect(() => {
    if (props.sessionID) void props.refresh(props.sessionID)
  })

  // The digest source follows the loaded messages and the session's revert
  // cutoff. `setSource` is idempotent; the effect's dependency is the digest
  // state, not the digest revision, so digest renders cannot feed back into
  // a fetch loop.
  createEffect(() => {
    if (!props.sessionID) {
      props.digest.setVisible(false)
      return
    }
    // Never pair a new session ID with the previous session's messages while
    // its refresh is in flight.
    const state = sessionSnapshot(props.state(), props.sessionID)
    const running = context.data.session?.status?.(props.sessionID) === "running"
    props.digest.setSource({
      sessionID: props.sessionID,
      messages: state.messages,
      revert: state.revert,
      running,
    })
  })

  // Summarization is lazy: it starts only while this full-screen view is
  // open, and the option gate is authoritative.
  createEffect(() => {
    props.digest.setVisible(props.digestEnabled === true)
  })
  onCleanup(() => props.digest.setVisible(false))

  const viewState = createMemo(() => sessionSnapshot(props.state(), props.sessionID))
  const digestView = createMemo(() => {
    props.digestVersion()
    return props.digest.view()
  })
  const rows = createMemo(() => {
    const list = buildDigestRows(
      digestView(),
      contentWidth(),
      colors,
      props.digestModel,
      props.digestEnabled !== true,
      depth(),
      overrides(),
    )
    const error = viewState().error
    if (error) list.push({ text: `Session read failed: ${error}`, fg: colors.red })
    return list
  })
  const page = createMemo(() => {
    const rendererHeight = Number(context.renderer?.height ?? 0)
    return Math.max(6, (rendererHeight || 40) - 4)
  })
  const scrollWindow = createMemo(() => paneWindow(rows(), page(), offset()))
  const maxOffset = createMemo(() => scrollWindow().maxOffset)
  const visibleRows = createMemo(() => scrollWindow().rows)
  const scrollbar = createMemo(() => scrollbarCells(scrollWindow().start, page(), rows().length, colors))

  // Digest updates can shrink the row list (revert, a task switch); keep the
  // scroll window inside the list instead of showing a blank pane.
  createEffect(() => {
    const limit = maxOffset()
    if (offset() > limit) setOffset(limit)
  })

  const scroll = (delta: number) => {
    setOffset((value) => Math.max(0, Math.min(maxOffset(), value + delta)))
  }
  const scrollTo = (edge: "home" | "end") => {
    setOffset(edge === "home" ? 0 : maxOffset())
  }

  // A digit selects the global depth and clears per-item choices, so pressing
  // 1 always means "top-level only" even after clicking individual items.
  const selectDepth = (level: number) => {
    setOverrides({ expanded: new Set<string>(), collapsed: new Set<string>() })
    setDepth(level)
  }

  // Left and right step the same global level as the digit keys. A change
  // clears per-item choices and stops at the ends instead of wrapping.
  const changeDepth = (delta: number) => {
    const next = stepDepth(depth(), delta)
    if (next !== depth()) selectDepth(next)
  }

  // Clicking one item flips only its disclosure state. Expanding reveals one
  // level beneath that item even when the global depth is shallower; the
  // children then show their own markers.
  const toggleNode = (row: any) => {
    if (!row?.nodeKey || row?.hasChildren !== true) return
    const key = row.nodeKey
    const childrenShown = row.childrenVisible === true
    setOverrides((previous) => {
      const next = {
        expanded: new Set(previous.expanded),
        collapsed: new Set(previous.collapsed),
      }
      if (childrenShown) {
        next.expanded.delete(key)
        next.collapsed.add(key)
      } else {
        next.collapsed.delete(key)
        next.expanded.add(key)
      }
      return next
    })
  }

  // The agent can keep working after the view opens. While the latest task is
  // shown and the session is running, poll messages periodically so the
  // digest source stays current. A poll that finds no change pauses the
  // interval: a finished or quiet task must not keep re-rendering. Any new
  // message/part event, a task switch or r resumes the poller.
  const [autoPaused, setAutoPaused] = createSignal(false)
  createEffect(() => {
    if (autoPaused()) return
    if (!shouldAutoRefresh(digestView()) || !props.sessionID) return
    const sessionID = props.sessionID
    const interval: ReturnType<typeof setInterval> = setInterval(() => {
      void (async () => {
        const changed = await props.refresh(sessionID)
        const entry = digestView().entry
        if (!changed && !entry?.pending && (entry?.pendingEvents ?? 0) === 0) setAutoPaused(true)
      })()
    }, props.autoRefreshMs)
    onCleanup(() => clearInterval(interval))
  })
  const stopEvents = context.data.listen((event: any) => {
    if (isDigestEvent(event)) setAutoPaused(false)
  })
  onCleanup(stopEvents)
  let lastShownKey: string | null = null
  createEffect(() => {
    const key = digestView().shownKey ?? null
    if (key === lastShownKey) return
    lastShownKey = key
    setAutoPaused(false)
  })

  const refreshAll = async () => {
    setAutoPaused(false)
    await props.refresh(props.sessionID)
    props.digest.retry()
  }

  context.keymap.layer(() => ({
    mode: "global",
    priority: 100,
    // A global layer outlives a host dialog and is consulted first, so it must
    // stop claiming keys while a dialog (model/effort picker, options, ...) is
    // open or it would swallow the dialog's typing and Escape. The host pushes
    // keymap mode "modal" for the life of its dialog stack.
    enabled: () => {
      try {
        return viewerKeysEnabled(context.keymap?.mode?.current?.())
      } catch {
        return true
      }
    },
    commands: [
      { id: "task-digest.viewer.close", title: "Close task digest", bind: "escape", run: () => props.panel.close() },
      { id: "task-digest.viewer.up", title: "Digest up", bind: "up", run: () => scroll(-1) },
      { id: "task-digest.viewer.down", title: "Digest down", bind: "down", run: () => scroll(1) },
      { id: "task-digest.viewer.deeper", title: "Show one more nesting level", bind: "right", run: () => changeDepth(1) },
      { id: "task-digest.viewer.shallower", title: "Show one fewer nesting level", bind: "left", run: () => changeDepth(-1) },
      { id: "task-digest.viewer.pageup", title: "Digest page up", bind: "pageup", run: () => scroll(-page()) },
      { id: "task-digest.viewer.pagedown", title: "Digest page down", bind: "pagedown", run: () => scroll(page()) },
      { id: "task-digest.viewer.home", title: "Scroll to top", bind: "home", run: () => scrollTo("home") },
      { id: "task-digest.viewer.end", title: "Scroll to end", bind: "end", run: () => scrollTo("end") },
      { id: "task-digest.viewer.prevtask", title: "Previous task digest", bind: "p", run: () => { setAutoPaused(false); props.digest.previousTask() } },
      { id: "task-digest.viewer.nexttask", title: "Next task digest", bind: "n", run: () => { setAutoPaused(false); props.digest.nextTask() } },
      { id: "task-digest.viewer.latesttask", title: "Latest task digest", bind: "l", run: () => { setAutoPaused(false); props.digest.latestTask() } },
      { id: "task-digest.viewer.regenerate", title: "Rebuild the outline from scratch", bind: "g", run: () => { setAutoPaused(false); props.digest.regenerate() } },
      { id: "task-digest.viewer.refresh", title: "Refresh messages and retry missing changes", bind: "r", run: () => void refreshAll() },
      { id: "task-digest.viewer.model", title: "Digest model and effort", bind: "m", run: () => void props.pickModel() },
      ...Array.from({ length: 9 }, (_, index) => ({
        id: `task-digest.viewer.depth${index + 1}`,
        title: `Show outline to nesting level ${index + 1}`,
        bind: String(index + 1),
        run: () => selectDepth(index + 1),
      })),
    ].map(guardViewerCommand),
    bindings: [
      "task-digest.viewer.close",
      "task-digest.viewer.up",
      "task-digest.viewer.down",
      "task-digest.viewer.deeper",
      "task-digest.viewer.shallower",
      "task-digest.viewer.pageup",
      "task-digest.viewer.pagedown",
      "task-digest.viewer.home",
      "task-digest.viewer.end",
      "task-digest.viewer.prevtask",
      "task-digest.viewer.nexttask",
      "task-digest.viewer.latesttask",
      "task-digest.viewer.regenerate",
      "task-digest.viewer.refresh",
      "task-digest.viewer.model",
      ...Array.from({ length: 9 }, (_, index) => `task-digest.viewer.depth${index + 1}`),
    ],
  }))

  const footer = createMemo(() =>
    digestFooter(footerWidth(), digestView().entry?.pendingEvents ?? 0, depth()),
  )

  return (
    <box flexDirection="column" width={width()} height={page() + 1} paddingLeft={1} paddingRight={1}>
      <box flexDirection="row" width={contentWidth() + 1} height={page()} flexGrow={1}>
        <box flexDirection="column" width={contentWidth()} height={page()} flexGrow={1}>
          <For each={visibleRows()}>
            {(row) => (
              <text
                fg={row.fg}
                width={contentWidth()}
                height={1}
                wrapMode="none"
                flexShrink={0}
                {...(row.hasChildren ? rowClick(() => toggleNode(row)) : {})}
              >
                {row.text}
              </text>
            )}
          </For>
        </box>

        <box flexDirection="column" width={1} height={page()} flexShrink={0}>
          <For each={scrollbar()}>
            {(cell) => (
              <text fg={cell.fg} width={1} height={1} wrapMode="none" flexShrink={0}>
                {cell.text}
              </text>
            )}
          </For>
        </box>
      </box>

      <text fg={colors.muted} width={footerWidth()} wrapMode="none">
        {footer()}
      </text>
    </box>
  )
}

export default Plugin.define({
  id: "task-digest",
  setup(context: any) {
    const [state, setState] = createSignal<DigestState>(blankState())
    // Registration options are captured once; `options` is a live binding the
    // model picker re-resolves after a save, so the next digest call sees the
    // new pin. Registration values still win, exactly as at startup.
    const registeredOptions = context.options ?? {}
    let options = resolveOptions(registeredOptions)

    // Provider catalogs for one direct (non-server) digest completion. The
    // plugin's own client (src/digest-llm.mjs) turns them into a provider
    // endpoint; credentials are used only for that call and never logged.
    let pcCache: any = null
    const providerConfig = async () => {
      if (pcCache) return pcCache
      const location = context.location ?? context.data?.location?.default?.()
      const unwrap = (response: any) =>
        response && typeof response === "object" && "data" in response ? response.data : response
      const asArray = (value: any) =>
        Array.isArray(value) ? value : Array.isArray(value?.data) ? value.data : value ? [value] : []
      const attempt = async (paths: string[][]) => {
        for (const path of paths) {
          try {
            let fn = context.client
            for (const key of path) fn = fn?.[key]
            if (typeof fn !== "function") continue
            return unwrap(await fn.call(context.client, { location }))
          } catch {
            // Try the next client shape; the plugin stays quiet, the digest
            // reports "no model resolved" if no catalog works.
          }
        }
        return null
      }
      const configDocuments = asArray(await attempt([["config", "get"]]))
      const providers = asArray(await attempt([["provider", "list"], ["providers"]]))
      const models = asArray(await attempt([["model", "list"], ["models"]]))
      const defaultModel = await attempt([["model", "default"], ["defaultModel"]])
      appendPluginLog(
        `catalog documents=${configDocuments.length} providers=${providers.length} models=${models.length} default=${defaultModel ? 1 : 0}`,
      )
      const built = buildProviderConfig({ configDocuments, providers, models, defaultModel })
      // Do not cache an empty catalog: a cold server cache or a transient
      // catalog failure must be recoverable with r rather than pinning "no
      // model resolved" for the rest of the TUI run.
      const providersKnown = Object.keys(built?.provider ?? {}).length > 0
      if (providersKnown && (built?.smallModel || options.digestModel)) pcCache = built
      return built
    }

    // Off-the-shelf fallback: resolve the session's currently selected model
    // when no explicit digestModel is configured and no server default exists.
    const sessionModelRef = async () => {
      const sessionID = activeSession?.() ?? null
      if (!sessionID) return ""
      try {
        // Prefer reactive cache, fall back to RPC if needed
        const session = context.data.session.get?.(sessionID) ??
          await context.client.session.get?.({ sessionID })
        const modelField = session?.data?.model ?? session?.model ?? session
        if (!modelField) return ""
        const parsed = parseModelReference(modelField)
        if (!parsed) return ""
        return `${parsed.providerID}/${parsed.modelID}${parsed.effort ? ":" + parsed.effort : ""}`
      } catch {
        return ""
      }
    }

    const runDigestCompletion = async (request: any) => {
      const pc = await providerConfig()
      // The default model may carry a high reasoning effort meant for
      // interactive work. The digest only summarizes, so it asks for its own
      // effort instead. A pinned digestModel keeps the effort in its own
      // reference; an empty digestEffort keeps the model's own setting.
      let fallbackRef = options.digestEffort && pc?.smallModel?.effort && pc?.smallModelRef
        ? `${pc.smallModelRef}:${options.digestEffort}`
        : ""
      // If neither explicit digestModel nor server default with effort is set,
      // fall back to the session's current model.
      if (!options.digestModel && !fallbackRef) {
        fallbackRef = await sessionModelRef()
      }
      const job = await (runTextJob as any)({
        pc,
        ref: options.digestModel,
        fallbackRef,
        messages: request.messages,
        // No output cap: a reasoning model can spend a capped budget on
        // hidden thinking and return nothing. The prompt keeps the outline
        // small instead.
        maxTokens: undefined,
        timeoutMs: options.digestTimeoutMs,
        signal: request.signal,
      })
      const modelLabel = job?.model
        ? `${job.model.providerID}/${job.model.modelID}`
        : job?.ref || ""
      return {
        text: job?.text ?? "",
        truncated: job?.truncated === true,
        disabled: job?.disabled === true,
        disabledReason: job?.disabled === true
          ? options.digestModel
            ? `no model resolved \u00b7 ${options.digestModel} was not found and no default model is available`
            : "no model resolved \u00b7 set digestModel or a default model"
          : "",
        modelLabel,
      }
    }

    const [digestVersion, bumpDigest] = createSignal(0)

    // The host's location model catalog is the preferred picker source: it
    // carries display names and named reasoning-effort variants. It is read
    // best-effort on every `m`, so a model added since startup still appears;
    // digestModelRows then keeps only references the direct client resolves
    // back to the same provider/model (a pin it cannot honor would silently
    // fall back to the server default).
    const digestModelChoices = async () => {
      const pc = await providerConfig()
      let catalog: any[] = []
      try {
        const location = context.location ?? context.data?.location?.default?.()
        const api = context.data?.location?.model
        if (typeof api?.sync === "function") await api.sync(location)
        catalog = api?.list?.(location) ?? []
      } catch {
        // A host without the location catalog still gets the provider-list
        // fallback inside digestModelRows.
      }
      return digestModelRows(pc, catalog)
    }

    // Re-read the option chain after a picker save so the NEXT digest call
    // uses the new pin without a reload. Bumping the digest version refreshes
    // the header/config label (DigestViewer receives the new digestModel).
    const applyDigestModel = (reference: string) => {
      options = resolveOptions(registeredOptions)
      appendPluginLog(`digest model saved=${reference} effective=${options.digestModel}`)
      bumpDigest((value) => value + 1)
      return options.digestModel
    }
    const digest = createDigestEngine({
      complete: runDigestCompletion,
      onUpdate: () => bumpDigest((value) => value + 1),
      log: (line: string) => appendPluginLog(`digest ${line}`),
      modelRef: options.digestModel,
      options: {
        debounceMs: options.digestDebounceMs,
        cooldownMs: options.digestCooldownMs,
        maxInputChars: options.digestMaxInputChars,
        maxAttempts: options.digestMaxAttempts,
        maxCalls: options.digestMaxCalls,
        timeoutMs: options.digestTimeoutMs,
        includeThoughts: options.digestIncludeThoughts,
      },
    })

    let slotSession: string | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    const refreshGate = createSerialGate()

    const activeSession = () =>
      slotSession ?? context.ui.router.current?.()?.sessionID ?? context.ui.router.current?.()?.sessionId ?? null

    const refresh = async (sessionID: string) => {
      if (!sessionID) return
      // A session switch can leave an older fetch in flight. Only the newest
      // request may publish state, otherwise stale messages would replace
      // the current session's task window. Blank synchronously on a switch so
      // no render or digest source pairs the new session with the previous
      // session's messages while this awaits.
      const ticket = refreshGate.begin()
      setState((previous) => beginSessionRefresh(previous, sessionID) as DigestState)
      try {
        const messages = await listMessages(context, sessionID)
        if (!refreshGate.isCurrent(ticket)) return false
        const session = context.data.session.get?.(sessionID)
        const revert = session?.revert?.messageID ?? session?.revert?.messageId ?? session?.revert ?? null
        let changed = false
        setState((previous) => {
          // An unchanged periodic read must not publish a new state object:
          // it would rerun the digest source effect and re-render the view
          // every interval even though nothing happened.
          const next = sourceStateFor(previous, sessionID, messages, revert)
          changed = next.changed
          return next.state
        })
        return changed
      } catch (error: any) {
        if (!refreshGate.isCurrent(ticket)) return false
        let changed = false
        setState((previous) => {
          const next = sourceErrorState(previous, sessionID, error?.message ?? error)
          changed = next.changed
          return next.state
        })
        return changed
      }
    }

    const schedule = () => {
      if (timer !== null) return
      timer = setTimeout(() => {
        timer = null
        const sessionID = activeSession()
        if (sessionID) void refresh(sessionID)
      }, 250)
    }

    const stopData = context.data.listen((event: any) => {
      if (isDigestEvent(event)) schedule()
    })

    const stopViewer = context.ui.slot({
      append: "session.panel",
      render: (panel: any) => (
        <Show when={panel.name === VIEWER_NAME}>
          <DigestViewer
            panel={panel}
            sessionID={panel.sessionID ?? slotSession ?? ""}
            state={state}
            refresh={refresh}
            digest={digest}
            digestVersion={digestVersion}
            digestModel={options.digestModel}
            digestEnabled={options.digestEnabled === true}
            autoRefreshMs={options.autoRefreshMs}
            pickModel={() => chooseDigestModel(context, {
              rows: digestModelChoices,
              current: () => options.digestModel,
              save: (reference: string) => saveDigestModel(reference),
              applied: applyDigestModel,
            })}
          />
        </Show>
      ),
    })

    const stopKeys = context.keymap.layer(() => ({
      mode: "global",
      priority: 100,
      commands: [
        {
          id: "task-digest.open",
          title: "Open task digest",
          group: "Task digest",
          palette: true,
          slash: { name: "taskdigest" },
          run: async () => {
            const sessionID = activeSession()
            if (!sessionID) {
              context.ui.toast.show({ message: "No active session", variant: "info" })
              return
            }
            await refresh(sessionID)
            context.ui.panel.open(VIEWER_NAME, { presentation: "fullscreen" })
          },
        },
      ],
      bindings: ["task-digest.open"],
    }))

    context.log?.info?.("task-digest ready")

    return () => {
      stopData?.()
      stopViewer?.()
      stopKeys?.()
      digest.destroy()
      if (timer !== null) clearTimeout(timer)
    }
  },
})
