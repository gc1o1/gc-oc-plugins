/** @jsxImportSource @opentui/solid */
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import type { MouseEvent } from "@opentui/core"
import { Show, For, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import {
  cellWidth,
  createSidebarCollapseState,
  sidebarIdentities,
  sidebarItemLines,
  sidebarRows,
  todoFromMessages,
  todoProgress,
  truncateCells,
} from "./todo-data.mjs"
import {
  STATUS_MAX_AGE_MS,
  STATUS_PROBE_INTERVAL_MS,
  confirmedSessionStaleNotice,
  createSessionStatusPoller,
  createSessionStatusTracker,
  eventType,
  isSessionStatusEvent,
  statusPollingNeeded,
} from "./session-status.mjs"
import { latestPromptIndex } from "./task-window.mjs"
import { appendPluginLog, resolveOptions } from "./options.mjs"
import { beginSessionRefresh, createSerialGate, sessionSnapshot } from "./session-snapshot.mjs"

type Todo = { content: string; status: string; priority: string }
type Snapshot = { id: string; signature: string; time: number | null; todos: Todo[]; done: number; messageIndex?: number }
type TodoState = {
  sessionID: string | null
  snapshots: Snapshot[]
  current: Snapshot | null
  messages: any[]
  revert: any
  loaded: boolean
  error: string | null
}

function blankState(): TodoState {
  return { sessionID: null, snapshots: [], current: null, messages: [], revert: null, loaded: false, error: null }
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

function todoColor(todo: Todo, colors: ReturnType<typeof themeColors>) {
  if (todo.status === "completed") return colors.green
  if (todo.status === "cancelled") return colors.muted
  if (todo.status === "in_progress") return colors.yellow
  return colors.base
}

function isTodoEvent(event: any) {
  const type = eventType(event)
  return type.startsWith("message") || type.startsWith("part") || type.startsWith("session")
}

function sidebarClick(action: () => void) {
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

export function TodoLine(props: {
  todo: Todo
  width: number
  colors: ReturnType<typeof themeColors>
  collapsed: boolean
  onToggle: () => void
  widthMethod?: string
}) {
  const [hover, setHover] = createSignal(false)
  const lines = createMemo(() => sidebarItemLines(props.todo, props.width, props.collapsed, hover(), props.widthMethod))
  const click = sidebarClick(() => props.onToggle())
  return (
    <text
      width={props.width}
      height={lines().length}
      wrapMode="none"
      flexShrink={0}
      fg={hover() ? props.colors.accent : todoColor(props.todo, props.colors)}
      onMouseOver={() => setHover(true)}
      {...click}
      onMouseOut={(event) => { setHover(false); click.onMouseOut(event) }}
    >
      {lines().join("\n")}
    </text>
  )
}

export function TodoSidebar(props: {
  sessionID: string
  state: () => TodoState
  refresh: (sessionID: string) => Promise<void>
  prefs: any
  updatePrefs: (fn: (draft: any) => void) => void
  maxItems: number
  statusVersion: () => number
  statusFor: (sessionID: string) => { kind: string; confirmed: boolean } | null
  probeStatus: (sessionID: string, options?: { quiet?: boolean }) => Promise<any>
  itemCollapse?: ReturnType<typeof createSidebarCollapseState>
}) {
  const context = usePlugin()
  const colors = themeColors(context.theme)
  const [width, setWidth] = createSignal(24)
  const [poll, setPoll] = createSignal(0)
  const itemCollapse = props.itemCollapse ?? createSidebarCollapseState()
  const [itemVersion, setItemVersion] = createSignal(0)

  createEffect(
    on(
      () => props.sessionID,
      (sessionID) => {
        if (!sessionID) return
        void props.refresh(sessionID)
        // Hydrate the active-session map from the server on mount, session
        // switch and reload; the cached host status defaults unknown ids to
        // "idle" and must not be trusted on its own.
        void props.probeStatus(sessionID)
      },
    ),
  )

  const viewState = createMemo(() => sessionSnapshot(props.state(), props.sessionID))
  const snapshot = createMemo(() => viewState().current)
  const todos = createMemo(() => snapshot()?.todos ?? [])
  const progress = createMemo(() => todoProgress(todos()))
  const layout = createMemo(() => sidebarRows(todos(), props.maxItems))
  const identities = createMemo(() => sidebarIdentities(todos()))
  createEffect(() => {
    if (snapshot()) itemCollapse.reconcile(props.sessionID, identities())
  })
  // Poll the authoritative active-session map for as long as the sidebar is
  // mounted on a session with unfinished todos. This is independent of the
  // hint: it also runs while the status is unknown or running, so a run
  // started or finished by another client is picked up even when this
  // client's event stream is disconnected or a probe failed.
  const statusPoller = createSessionStatusPoller({
    probe: (sessionID) => props.probeStatus(sessionID, { quiet: true }),
    intervalMs: STATUS_PROBE_INTERVAL_MS,
    onTick: () => setPoll((value) => value + 1),
  })
  createEffect(() => {
    statusPoller.watch(props.sessionID, statusPollingNeeded(todos()))
  })
  onCleanup(() => statusPoller.stop())

  // The tracker is updated by execution lifecycle events and by the
  // authoritative active-session probe. The cached host status is never read
  // here: after a missed finish event it can still say "running", which must
  // not override a successful idle snapshot. The result is a last-observed
  // snapshot: the notice says so and never claims that the agent is idle now.
  const staleNotice = createMemo(() => {
    props.statusVersion()
    poll()
    const state = props.statusFor(props.sessionID, { now: Date.now(), maxAgeMs: STATUS_MAX_AGE_MS })
    return confirmedSessionStaleNotice(state?.confirmed === true, state?.kind, todos())
  })

  // The block exists only while its list is the current task's list:
  //  - the newest todowrite snapshot has at least one item, and
  //  - it is not older than the newest genuine prompt (a new task has not
  //    begun without writing a new list), and
  //  - a confirmed idle observation does not contradict unfinished items.
  // A completed list stays visible until the next prompt starts a new task;
  // an empty list, a list from an older task and a stale unfinished list all
  // leave the sidebar empty.
  const showList = createMemo(() => {
    const current = snapshot()
    const prompt = latestPromptIndex(viewState().messages, viewState().revert)
    return !!current && current.todos.length > 0 &&
      (prompt < 0 || (typeof current.messageIndex === "number" && current.messageIndex >= prompt)) &&
      staleNotice() === null
  })

  const toggleCollapsed = () =>
    props.updatePrefs((draft) => {
      draft.collapsed = !draft.collapsed
    })
  const headerClick = sidebarClick(toggleCollapsed)
  const countText = createMemo(() => `${progress().done}/${progress().total}`)
  const countWraps = createMemo(() => cellWidth(`\u25be Todo ${countText()}`) > width())

  return (
    <Show when={props.sessionID}>
      <Show when={showList()}>
        <box
          flexDirection="column"
          onSizeChange={function () {
            const w = typeof this?.width === "number" ? this.width : 0
            if (w > 0) setWidth(Math.floor(w))
          }}
        >
          <box flexDirection={countWraps() ? "column" : "row"} width={width()} {...headerClick}>
            <text fg={colors.accent} wrapMode="none">
              {props.prefs.collapsed ? "\u25b8 Todo" : "\u25be Todo"}
            </text>
            <text fg={colors.muted} wrapMode="none">
              {countWraps() ? "" : " "}{countText()}
            </text>
          </box>

          <Show when={!props.prefs.collapsed}>
            <For each={layout().rows}>
              {(todo, index) => <TodoLine todo={todo} width={width()} colors={colors} widthMethod={context.renderer?.widthMethod}
                collapsed={(itemVersion(), itemCollapse.has(props.sessionID, identities()[index()]))}
                onToggle={() => {
                  itemCollapse.toggle(props.sessionID, identities()[index()])
                  setItemVersion((value) => value + 1)
                }} />}
            </For>

            <Show when={layout().overflow > 0}>
              <text fg={colors.muted} width={width()} wrapMode="none">
                {truncateCells(`  +${layout().overflow} more \u2026`, width(), context.renderer?.widthMethod)}
              </text>
            </Show>
          </Show>
        </box>
      </Show>
    </Show>
  )
}

export default Plugin.define({
  id: "todo-list",
  setup(context: any) {
    const [state, setState] = createSignal<TodoState>(blankState())
    const itemCollapse = createSidebarCollapseState()
    const [statusVersion, bumpStatus] = createSignal(0)
    // V2's cached status is `session.active[id] ?? "idle"`; a cold map is not
    // proof of idleness. Hydrate from the server's active-session endpoint and
    // let durable execution events confirm later transitions. The tracker
    // passes an AbortSignal so a hung request is cancelled and retried.
    const statusTracker = createSessionStatusTracker({
      probeActive: async (_sessionID: string, options?: { signal?: AbortSignal }) => {
        const active = context.client?.session?.active
        // Only the authoritative server endpoint is an authority. The TUI's
        // cached active/status maps are not: they can lag a missed event.
        if (typeof active !== "function") throw new Error("session active endpoint unavailable")
        return await active.call(context.client.session, options)
      },
    })
    const stopStatus = statusTracker.subscribe(() => bumpStatus((value) => value + 1))
    const options = resolveOptions(context.options ?? {})
    const maxItems = options.maxSidebarItems
    const [prefs, updatePrefs] = context.storage.store("prefs", {
      initial: { collapsed: false },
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
      // the current session's todos. Blank synchronously on a switch so no
      // render pairs the new session with the previous session's messages
      // while this awaits.
      const ticket = refreshGate.begin()
      setState((previous) => beginSessionRefresh(previous, sessionID) as TodoState)
      try {
        const messages = await listMessages(context, sessionID)
        if (!refreshGate.isCurrent(ticket)) return
        const session = context.data.session.get?.(sessionID)
        const revert = session?.revert?.messageID ?? session?.revert?.messageId ?? session?.revert ?? null
        const parsed = todoFromMessages(messages, revert) as { snapshots: Snapshot[]; current: Snapshot | null }
        if (!refreshGate.isCurrent(ticket)) return
        setState({
          sessionID,
          snapshots: parsed.snapshots,
          current: parsed.current,
          messages,
          revert,
          loaded: true,
          error: null,
        })
      } catch (error: any) {
        if (!refreshGate.isCurrent(ticket)) return
        setState((previous) =>
          previous.sessionID === sessionID
            ? { ...previous, loaded: true, error: String(error?.message ?? error) }
            : { ...blankState(), sessionID, loaded: true, error: String(error?.message ?? error) },
        )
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
      // Durable execution events (started/succeeded/failed/interrupted) and
      // session status events update the tracker; it bumps the sidebar signal.
      if (isSessionStatusEvent(event)) statusTracker.observe(event)
      if (eventType(event) === "server.connected") {
        const sessionID = activeSession()
        if (sessionID) void statusTracker.probe(sessionID)
      }
      if (isTodoEvent(event)) schedule()
    })

    const stopSidebar = context.ui.slot({
      after: "sidebar.content",
      render: (slot: any) => {
        const sessionID = slot.sessionID ?? slot.session_id ?? slot.sessionId ?? slotSession
        if (sessionID) {
          // Switching back to a session must not trust its previous visit's
          // confirmed state for the first render; the mount effect re-probes.
          if (sessionID !== slotSession) statusTracker.begin(sessionID)
          slotSession = sessionID
        }
        return (
          <Show when={sessionID}>
            <TodoSidebar
              sessionID={sessionID}
              state={state}
              refresh={refresh}
              prefs={prefs}
              updatePrefs={updatePrefs}
              maxItems={maxItems}
              statusVersion={statusVersion}
              statusFor={statusTracker.statusFor}
              probeStatus={statusTracker.probe}
              itemCollapse={itemCollapse}
            />
          </Show>
        )
      },
    })

    context.log?.info?.("todo-list ready")

    return () => {
      stopStatus?.()
      stopData?.()
      stopSidebar?.()
      if (timer !== null) clearTimeout(timer)
    }
  },
})
