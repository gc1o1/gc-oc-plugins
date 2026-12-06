// pinned-sessions — pinned-session panel and prev/next switching for the
// OpenCode V2 TUI.
//
// Ported from the V1 TUI plugin.
// V2 API mapping applied:
//   Plugin entry ({id, tui(api, options)})  -> Plugin.define({id, setup(context)})
//   api.state.path.state + fs.watch      -> stateDir()/pinsFile() (shared.js) +
//                                           fs.watch; pin toggles are written
//                                           by the TUI client itself, so no
//                                           server event fires for them
//   api.state.session.get/status         -> context.data.session.get/status
//   api.route.current/navigate           -> context.ui.router.current()/
//                                           navigate({type:"session", sessionID})
//   api.keymap.registerLayer             -> context.keymap.layer(), registered
//                                           from a mounted component (layers
//                                           resolve the Keymap through Solid
//                                           context, not setup(); see
//                                           mcp-toggle/tui.js)
//   api.slots.register(sidebar_content)  -> context.ui.slot() "sidebar_content"
//                                           + "sidebar.content" (both spellings)
//   api.slots.register(home_bottom)      -> context.ui.slot() "app" + route/
//                                           width guard (V2 has no home.bottom)
//   api.theme.current .text/.textMuted   -> context.theme .text.base/.text.muted
//           .accent                      -> context.theme .hue.accent[200]
//   api.renderer.terminalWidth           -> useTerminalDimensions() (best effort)
//   api.event.on(session.*)              -> context.data.on(...)
//   api.lifecycle.onDispose              -> cleanup function returned by setup
//
// Pin order is quick-slot assignment: with tabs off <leader>N jumps to the Nth
// pinned top-level session the session list knows (2.0.24 derives slots as
// pinned order minus unknown ids, first 9).  The panel numbers entries the
// same way and never reorders the store.
//
// With tabs ON the native <leader>N is dual-bound to the tab selector
// (session.tab.select.N, "<leader>N,ctrl+N" in 2.0.22) and the tab wins, so
// the plugin owns its own <leader>p1..9 (session.pinned.go.N): jump to the
// Nth panel entry with tabs on or off.  No 2.0.22 default keybind starts
// with <leader>p, so the prefix is collision-free.
//
// The panel contracts like the mcp-toggle sidebar menu: the "Pinned" title
// row toggles a > / v collapse (rows fold away,
// title keeps the count), and the choice persists in plugin storage
// "settings".sidebarOpen.  A right-aligned underlined "show" chip on the same
// row opens the visited-order switcher, like ctrl+o.
//
// With tabs ON the native pin UI is hidden entirely (the session-picker
// pin/unpin action is `hidden: tabs.enabled()` and no runnable
// session.pin.toggle command exists), so this plugin owns a toggle that flips
// the highlighted session in session.json's `pinned` array exactly like the
// native togglePin.  It is bound only to ctrl+f inside the switcher dialog
// (the search input would swallow the <leader> prefix); there is no global
// <leader>f.
//
// VISITED-ORDER "OPEN" SWITCHER (openSwitcher, `session.open.visited`, ctrl+o):
// replaces the native open.menu dialog (disabled in cli.json keybinds so the
// binding is unambiguous; native stays reachable as /open).  Session order is:
// rows carrying any gutter marker first — ! pending permission, ? pending
// form/question, > running, # open in a tab — then by which session was
// VISITED most recently (plugin storage "visits" {id: epoch-ms}, pruned to
// VISITS_CAP; untracked ids fall back to time.updated).  A 2 s route poll
// stamps visits on every navigation.  Ordering is fixed by pre-sorting
// the select options; the `search` hook only filters, so the pre-type order is
// ours even on builds whose dialog.select drops `search` (2.0.22 forwarded
// only title/placeholder/options/current/onSelect).
//
// VISITED-SESSION WALK (session.visited.previous / .next, alt+left /
// alt+right): walks an ordered history of the sessions actually visited,
// browser-style.  A plain navigation truncates the forward tail and appends;
// a step only moves the cursor, so alt+right retraces the path after
// alt+left.  This is a separate store ("history" {ids, cursor}) because
// "visits" keeps only the newest stamp per session and every navigation
// restamps it.  Stepping probes the target and drops provably gone ids.
//
// SUBAGENT TREE (session.subagents.toggle, alt+s, OFF by default): the native
// pickers hide child sessions (session.list with parentID:null, and the CLI
// list is top-level only), so the switcher offers an opt-in view of each
// listed parent's DIRECT children.  The toggle is in-memory, never
// persisted.  Children are fetched only while it is on, in chunks of six,
// under a generation guard that invalidates in-flight replies when it turns
// off.  Active children show `>`, completed ones `=`; selecting a child opens
// it through the normal router.navigate session route.  The pinned-sessions
// sidebar panel never shows child sessions.
//
// The dialog is widened with dialog.set({size:"xlarge"}) right after it opens:
// dialog.select's show() resets the dialog host to "medium" every time, and
// the host widths are xlarge=116, large=88, anything else=60 columns (capped
// at terminal width-2).  Rows truncate their title at option titleWidth
// (default 61 chars), so the options raise that budget to fit the wider box.
//
// The right-hand row column (option footer/searchFooter) carries what the
// select dialog would otherwise fill with the plain category label: the
// visit and update ages ("v5m u2h") and the git repository the session
// lives in ("projects/app/...").
//
// The dialog's Delete action (ctrl+d) removes the highlighted session
// server-side (session.remove, children included), drops its pin and visit
// stamp, hops off it when it is the session behind the dialog, and re-opens
// the list without the row.  Its key rides the action's `bind` field (the
// bridge rewrites `command` ids to synthetic ones; the dialog's modal
// keymap layer registers actions by those ids and `bind` supplies keys).
//
// Rows with unseen results carry a bullet in front of the gutter: the same
// "unread" notion the tabs bar bullets (2.0.22 SessionTabs `Ge` — time.idle
// newer than time.viewed), so the bullet means results landed there since
// you last looked.  The bullet DISPLAY stays active.
//
// PARKED 2026-10-21 (user: "remove both Ctrl+w and Alt+1 ... we may revisit
// them later."): the Close-tab action (ctrl+w -> closeTabRow) and the manual
// unseen toggle (alt+1 -> session.unseen.toggle + an "Unread" action ->
// toggleUnseen) are REMOVED from the action bar and the keymap.  Their
// handlers, the manual-flag storage and pokeUnseen() stay wired but dormant.
// ctrl+w now opens the Workspaces submenu; alt+1 remains unbound.  For the
// record: claiming "input.delete.word.backward" is what routed ctrl+w into
// the dialog (the search box eats that key), and terminals cannot encode
// Ctrl+digit (ctrl+1 arrives as a plain "1"), which is why the toggle had
// moved to alt+1.

import { existsSync, readFileSync, watch, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { Plugin } from "@opencode/plugin/tui"
import { jsx } from "@opentui/solid/jsx-runtime"
import { useTerminalDimensions } from "@opentui/solid"
import { For, Show, createMemo, createSignal } from "solid-js"
import {
  GLYPHS,
  HISTORY_CAP,
  PIN_SLOTS,
  REPO_W,
  SEARCH_MATCHED_SESSIONS,
  SEARCH_MATCH_CAP,
  SEARCH_ROLE_WIDTH,
  SEARCH_SAMPLES_PER_SESSION,
  SEARCH_SESSION_CAP,
  VISITS_CAP,
  buildChildSessionRows,
  buildSessionRows,
  childRowTitle,
  dropHistoryIDs,
  eventNameFromEvent,
  extractMessageSegments,
  findRepoRoot,
  footerInfo,
  hasUnseenResults,
  historyCommands,
  homeRelative,
  isSessionGoneError,
  matchesQuery,
  midTruncate,
  normalizeHistory,
  pinnedSlotID,
  pinsFile,
  pruneGoneSessionKeys,
  pushHistory,
  readPinned,
  recordVisit,
  repoLabel,
  rowTitle,
  rowUnseen,
  searchCorpus,
  searchGroupTitle,
  searchRoleColor,
  searchRoleLabel,
  sessionIDFromEvent,
  sessionInfoFromEvent,
  stateDir,
  stepHistory,
  subagentColorOf,
  togglePinnedText,
  unseenPokeTime,
  unwrapSession,
} from "./shared.js"

function h(type, props, ...children) {
  const p = {}
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (typeof value === "function" && !key.startsWith("on") && key !== "children") {
        Object.defineProperty(p, key, { get: value, enumerable: true, configurable: true })
      } else {
        p[key] = value
      }
    }
  }
  if (children.length >= 1) p.children = children.length === 1 ? children[0] : children
  return jsx(type, p)
}

// Shared promise-based sleep; bounds the switcher's cold-cache child load.
const delay = (ms) => new Promise((r) => setTimeout(r, ms))
const SWITCHER_TREE_WAIT_MS = 1500

export default Plugin.define({
  id: "pinned-sessions",
  async setup(context) {
    if (context.options?.enabled === false) return

    const [pinnedIDs, setPinnedIDs] = createSignal([])

    // Sidebar collapse: the title row toggles > / v and the rows fold away;
    // the choice persists across TUI restarts (plugin storage "settings" —
    // storage is plugin-scoped, so this key cannot collide with mcp-toggle's
    // own "settings").
    const [persist, updatePersist] = context.storage.store("settings", {
      initial: { sidebarOpen: true },
    })
    const [open, setOpen] = createSignal(persist.sidebarOpen !== false)
    function toggleOpen() {
      const next = !open()
      setOpen(next)
      updatePersist((draft) => {
        draft.sidebarOpen = next
      })
    }
    function topLevelPinnedIDs() {
      const info = sessionInfo()
      return availablePinnedIDs().filter((id) => !info.get(id)?.parentID)
    }
    let watchedDirectory
    let watcher
    let reloadTimer
    let watchRetryTimer

    function scheduleReload() {
      if (reloadTimer) return
      reloadTimer = setTimeout(() => {
        reloadTimer = undefined
        reload()
      }, 50)
    }

    function installWatcher(directory) {
      if (directory === watchedDirectory && watcher) return
      watcher?.close()
      watcher = undefined
      watchedDirectory = directory

      try {
        watcher = watch(directory, { persistent: false }, (_event, filename) => {
          const name = filename ? String(filename) : ""
          // Pin toggles are written by the TUI client itself; only file
          // watching sees them.
          if (!name || name.includes("session.json")) scheduleReload()
        })
      } catch {
        if (!watchRetryTimer) {
          watchRetryTimer = setTimeout(() => {
            watchRetryTimer = undefined
            reload()
          }, 500)
        }
      }
    }

    function reload() {
      const directory = stateDir()
      installWatcher(directory)
      setPinnedIDs(readPinned(join(directory, "session.json")))
      verifyPinned()
      // Pin changes alter the tree's roots; refresh its children while open.
      scheduleSubagentsReload()
    }

    // The reactive cache (context.data.session.get / session.list) holds only a
    // stale partial window of sessions and misses most pinned ids, so session
    // existence is verified against the server RPC instead
    // (context.client.session.get({ sessionID }) -> "Session not found" = dead
    // pin).  Until verification lands we show every pinned id optimistically so
    // a stale cache can never hide the whole panel (that bug kept this port
    // invisible: available was 0 of 9).
    const [aliveIDs, setAliveIDs] = createSignal(undefined) // undefined = unverified
    const [sessionInfo, setSessionInfo] = createSignal(new Map()) // id -> Session.Info (from RPC)
    let verifyKey = ""
    let verifyGeneration = 0
    const infoRefreshGeneration = new Map()

    function availablePinnedIDs() {
      const ids = pinnedIDs()
      const alive = aliveIDs()
      if (!alive) return ids
      return ids.filter((id) => alive.has(id))
    }

    // Subagent (child-session) tree: OFF by default and in-memory only (the
    // native pickers hide children, so this is an explicit opt-in view).
    // childSessions caches direct children per parent id; it is merged, never
    // replaced wholesale, so slow replies for one parent cannot erase another
    // parent's rows.  Every fetch is gated on subagentsOpen() and guarded by a
    // generation counter: turning the tree off invalidates in-flight loads so
    // no late reply can repopulate the cache.
    const [subagentsOpen, setSubagentsOpen] = createSignal(false)
    const [childSessions, setChildSessions] = createSignal(new Map())
    // Deleted-session tombstones (see forgetSession below): an id removed here
    // must never come back from a lagging cache or an in-flight child fetch.
    // Ids are unique, so the tombstone never needs clearing.
    const forgottenSessionIDs = new Set()
    let subagentGeneration = 0
    let subagentReloadTimer

    async function loadSubagents(parentIDs) {
      if (!subagentsOpen()) return
      const generation = ++subagentGeneration
      const ids = [
        ...new Set(
          (parentIDs ?? []).filter(
            (id) => typeof id === "string" && id && !forgottenSessionIDs.has(id),
          ),
        ),
      ]
      if (!ids.length) return
      const fetched = new Map()
      // Chunks of six keep the RPC burst bounded while still parallel enough
      // for a handful of pinned parents.
      for (let i = 0; i < ids.length; i += 6) {
        const chunk = ids.slice(i, i + 6)
        await Promise.all(
          chunk.map(async (parentID) => {
            try {
              const res = await context.client.session.list({
                limit: 50,
                order: "desc",
                parentID,
              })
              const body = res?.data ?? res
              const list = Array.isArray(body) ? body : (Array.isArray(body?.data) ? body.data : [])
              fetched.set(
                parentID,
                list.filter(
                  (s) => s && typeof s.id === "string" && !forgottenSessionIDs.has(s.id),
                ),
              )
            } catch {}
          }),
        )
        if (generation !== subagentGeneration || !subagentsOpen()) return
      }
      if (generation !== subagentGeneration || !subagentsOpen()) return
      setChildSessions((prev) => {
        const next = new Map(prev)
        for (const [parentID, list] of fetched) {
          // A parent deleted while its fetch was in flight must not come back.
          if (forgottenSessionIDs.has(parentID)) continue
          next.set(parentID, list)
        }
        return next
      })
    }

    function clearSubagentReload() {
      if (subagentReloadTimer) {
        clearTimeout(subagentReloadTimer)
        subagentReloadTimer = undefined
      }
    }

    function scheduleSubagentsReload() {
      if (!subagentsOpen() || subagentReloadTimer) return
      subagentReloadTimer = setTimeout(() => {
        subagentReloadTimer = undefined
        void loadSubagents(availablePinnedIDs())
      }, 300)
    }

    function closeSubagents() {
      subagentGeneration++
      clearSubagentReload()
      setSubagentsOpen(false)
      setChildSessions(new Map())
    }

    function toggleSubagents() {
      if (subagentsOpen()) {
        closeSubagents()
        return
      }
      setSubagentsOpen(true)
      void loadSubagents(availablePinnedIDs())
    }

    function verifyPinned() {
      const ids = pinnedIDs()
      const key = ids.join("\n")
      if (key === verifyKey) return
      verifyKey = key
      const generation = ++verifyGeneration
      ;(async () => {
        const alive = new Set()
        const info = new Map()
        const dead = []
        for (const id of ids) {
          try {
            const res = await context.client.session.get({ sessionID: id })
            const s = res && (res.id !== undefined ? res : res.data)
            if (s && s.id !== undefined) {
              alive.add(id)
              info.set(id, s)
            } else dead.push(id)
          } catch (e) {
            if (/not found/i.test(String(e && e.message))) dead.push(id)
            else alive.add(id) // transient RPC error: stay optimistic
          }
        }
        if (generation !== verifyGeneration) return
        setAliveIDs(alive)
        setSessionInfo(info)
        // Definitively-gone sessions (deleted out of band, e.g. by
        // sh/cleanup_opencode_sessions.sh): purge our session-keyed stores and
        // drop the dead pins from session.json's `pinned` array (the same
        // read → togglePinnedText → write idiom as togglePin).
        if (dead.length) {
          const deadSet = new Set(dead)
          updateFlagged((draft) => {
            for (const id of deadSet) if (id in draft) delete draft[id]
          }).catch(() => {})
          updateVisits((draft) => {
            for (const id of deadSet) if (id in draft) delete draft[id]
          }).catch(() => {})
          try {
            const file = pinsFile()
            let text = ""
            try {
              text = readFileSync(file, "utf8")
            } catch {}
            for (const id of dead) text = togglePinnedText(text, id)
            writeFileSync(file, text)
          } catch {}
          reload()
        }
      })()
    }

    function publishSessionInfo(id, info) {
      infoRefreshGeneration.set(id, (infoRefreshGeneration.get(id) ?? 0) + 1)
      setSessionInfo((previous) => {
        const next = new Map(previous)
        const merged = { ...(next.get(id) ?? {}), id }
        for (const [key, value] of Object.entries(info ?? {})) {
          if (value !== undefined) merged[key] = value
        }
        next.set(id, merged)
        return next
      })
    }

    async function refreshPinnedSessionInfo(id) {
      const generation = (infoRefreshGeneration.get(id) ?? 0) + 1
      infoRefreshGeneration.set(id, generation)
      try {
        const fresh = unwrapSession(await context.client.session.get({ sessionID: id }))
        if (infoRefreshGeneration.get(id) !== generation || fresh?.id !== id) return
        publishSessionInfo(id, fresh)
      } catch {}
    }

    function onSessionUpdated(event) {
      scheduleReload()
      // A child starting/finishing changes the tree's active/completed marker;
      // refresh the cached children of the pinned parents (debounced).
      scheduleSubagentsReload()
      const info = sessionInfoFromEvent(event)
      const id = sessionIDFromEvent(event, info)
      if (!id) {
        // Unknown envelope: refetch every pinned session title.
        verifyGeneration++
        for (const pid of pinnedIDs()) void refreshPinnedSessionInfo(pid)
        scheduleReload()
        return
      }
      if (!pinnedIDs().includes(id)) return

      // Invalidate any older bulk verification so it cannot overwrite this
      // newer title. Prefer event info; if it has no title, fetch just this id.
      verifyGeneration++
      if (typeof info?.title === "string") publishSessionInfo(id, info)
      else void refreshPinnedSessionInfo(id)
    }

    function currentSessionID() {
      const route = context.ui.router.current()
      if (route?.type !== "session") return undefined
      return route.sessionID ?? route.params?.sessionID
    }

    // Native pinning is hidden when tabs are enabled (the session-picker
    // pin/unpin action is `hidden: tabs.enabled()`, and there is no runnable
    // session.pin.toggle command), so the plugin owns a toggle that always
    // works: it flips the highlighted session in session.json's `pinned`
    // array exactly like the native togglePin (append at end on pin, in-place
    // remove on unpin).  Ctrl+f in the switcher is the only binding; project
    // rows carry a `prj:` value and are ignored.
    function togglePin(id) {
      if (typeof id !== "string" || !id || id.startsWith("prj:")) return
      try {
        const file = pinsFile()
        let text = ""
        try {
          text = readFileSync(file, "utf8")
        } catch {}
        writeFileSync(file, togglePinnedText(text, id))
      } catch {}
      reload()
    }

    // The plugin's own pinned quick slots: <leader>pN jumps to the Nth panel
    // entry (the top-level pin order, exactly what the panel numbers
    // 1..PIN_SLOTS).  Works with tabs on or off: with tabs on the native
    // <leader>N is dual-bound to the tab selector (session.tab.select.N,
    // "<leader>N,ctrl+N" in 2.0.22) and the tab wins, so the panel numbers
    // need their own collision-free binding.  No 2.0.22 default keybind starts
    // with <leader>p.  A missing slot (nothing pinned at N) is a no-op.
    function jumpToPinnedSlot(slot) {
      const id = pinnedSlotID(topLevelPinnedIDs(), slot)
      if (!id) return
      if (id !== currentSessionID()) {
        context.ui.router.navigate({ type: "session", sessionID: id })
      }
    }

    // VISITED-ORDER SWITCHER (session.open.visited, ctrl+o) — replaces the
    // native open.menu dialog (its keybind is disabled in cli.json; native is
    // still reachable as /open).  Rows come from the 50 newest top-level
    // server sessions merged with the reactive cache and the RPC-verified
    // pins; children (subagent sessions) are excluded like the native dialog.
    // Order: any row carrying a gutter marker first (! pending permission,
    // ? pending form/question, > running, # open in a tab), then by the user's
    // own last VISIT (plugin storage "visits"), falling back to time.updated
    // until the visit history fills in.  ctrl+o again while the dialog is up
    // closes it (Escape is no substitute: it also cancels a question pending
    // behind the dialog).
    const [visits, updateVisits] = context.storage.store("visits", {
      initial: {},
    })
    // Manual "unseen" flags (alt+1 / session.unseen.toggle): {id: epoch-ms}.
    // Kept apart from "visits" so a visit stamp never clobbers a flag; the
    // flag clears when the session is opened (stampVisit below).
    const [flagged, updateFlagged] = context.storage.store("flagged", {
      initial: {},
    })
    // Visited-session walk (alt+left / alt+right): browser-style history.
    // "visits" keeps only the newest stamp per session, so walking it would
    // ping-pong (every navigation restamps and reorders it); the walk keeps
    // its own ordered list plus a cursor instead.  A normal navigation
    // truncates the forward tail and appends, while a step only moves the
    // cursor, so the opposite arrow retraces the same path.
    const [historyStore, updateHistory] = context.storage.store("history", {
      initial: { ids: [], cursor: -1 },
    })
    let historyState = normalizeHistory(historyStore)
    let pendingHistoryID
    function persistHistory(next) {
      const snapshot = normalizeHistory(next)
      historyState = snapshot
      updateHistory((draft) => {
        draft.ids = snapshot.ids
        draft.cursor = snapshot.cursor
      }).catch(() => {})
    }
    function noteVisitHistory(id) {
      if (!id) return
      if (pendingHistoryID === id) {
        // Reached by alt+left/alt+right: the cursor already moved.
        pendingHistoryID = undefined
        return
      }
      pendingHistoryID = undefined
      const atEnd = historyState.cursor === historyState.ids.length - 1
      if (atEnd && historyState.ids[historyState.cursor] === id) return
      persistHistory(pushHistory(historyState, id))
    }
    let historyQueue = Promise.resolve()
    function requestHistoryStep(delta) {
      historyQueue = historyQueue
        .then(() => runHistoryStep(delta))
        .catch(() => {})
      return historyQueue
    }
    async function runHistoryStep(delta) {
      const dead = new Set()
      let state = historyState
      for (let guard = 0; guard <= HISTORY_CAP; guard += 1) {
        const step = stepHistory(state, delta, dead)
        if (!step.id) break
        try {
          await context.client.session.get({ sessionID: step.id })
        } catch (e) {
          if (isSessionGoneError(e)) {
            // Drop dead ids so a stale walk never blocks the arrows.
            dead.add(step.id)
            continue
          }
          // Transient RPC error: navigate optimistically (verifyPinned policy).
        }
        state = { ids: step.ids, cursor: step.cursor }
        if (dead.size) state = dropHistoryIDs(state, dead)
        persistHistory(state)
        if (step.id !== currentSessionID()) {
          pendingHistoryID = step.id
          try {
            context.ui.router.navigate({ type: "session", sessionID: step.id })
          } catch {
            pendingHistoryID = undefined
          }
        }
        return
      }
      if (dead.size) persistHistory(dropHistoryIDs(state, dead))
    }
    function stampVisit(id) {
      if (!id) return
      noteVisitHistory(id)
      updateFlagged((draft) => {
        if (id in draft) delete draft[id]
      }).catch(() => {})
      updateVisits((draft) => {
        const next = recordVisit({ ...draft }, id)
        for (const key of Object.keys(draft)) if (!(key in next)) delete draft[key]
        Object.assign(draft, next)
      }).catch(() => {})
    }

    // Manual "unseen" bullet machinery: uiUnseen() ORs the storage flag with
    // the native predicate; pokeUnseen() flips time.viewed in the TUI session
    // cache so the tabs-bar bullet (which derives from the same fields) lights
    // up and clears together with ours.  The cache is a readonly Solid store
    // (assignments are silently discarded), so the write goes through
    // remember() -- the one store write that sticks and re-renders.  It
    // survives until the next session.sync refetch clobbers it, hence the
    // re-park loop in the visit timer below.  unseenPokeTime() keeps the poke
    // type-agnostic (idle/viewed may be DateTime objects).
    function pokeUnseen(id, on) {
      try {
        const s = context.data.session.get(id)
        if (!s?.time) return false
        context.data.session.remember({ ...s, time: unseenPokeTime(s.time, on) })
        return true
      } catch {
        return false
      }
    }
    // Persist "read" through the real API (session.view stamps time.viewed =
    // time.idle; the server only moves that timestamp forward, so mark-unread
    // stays a local poke).  Best effort: a failure keeps the local clear and
    // logs the error.
    function markViewed(id) {
      try {
        const idle = context.data.session.get(id)?.time?.idle
        if (idle === undefined || idle === null) return
        Promise.resolve(context.client.session.view({ sessionID: id, idle })).catch(() => {})
      } catch {}
    }
    function uiUnseen(id, fallback) {
      let flag = false
      try {
        flag = Boolean(flagged && id in flagged)
      } catch {}
      let s
      try {
        s = context.data.session.get(id) ?? fallback
      } catch {
        s = fallback
      }
      return rowUnseen(flag, s)
    }
    // The switcher's "Unread" action (ctrl+u) toggles this.  One physical
    // press could reach us twice (the dialog's action and a global command
    // sharing the key while the switcher is up), which would flip the flag
    // twice = visibly nothing.  Swallow repeats inside 400ms.
    const lastUnseenToggle = {}
    function toggleUnseen(value) {
      const id = typeof value === "string" ? value : value?.value
      if (typeof id !== "string" || !id || id.startsWith("prj:")) return
      const now = Date.now()
      if (now - (lastUnseenToggle[id] ?? 0) < 400) {
        return
      }
      lastUnseenToggle[id] = now
      const on = !uiUnseen(id, undefined)
      updateFlagged((draft) => {
        if (on) draft[id] = now
        else delete draft[id]
      }).catch(() => {})
      pokeUnseen(id, on)
      // Marking READ persists server-side; marking unseen cannot (the server
      // has no reverse API), so that side lives on the local poke plus the
      // re-park loop below.
      if (!on) markViewed(id)
    }

    // Polling the route beats a reactive effect here: setup() has no Solid root.
    let lastVisitedID
    // Seed the initial route now; otherwise the first 2 s poll leaves it out
    // of the visited walk (and the visit order) for the first two seconds.
    lastVisitedID = currentSessionID()
    if (lastVisitedID) stampVisit(lastVisitedID)
    const visitTimer = setInterval(() => {
      const id = currentSessionID()
      if (id && id !== lastVisitedID) {
        lastVisitedID = id
        stampVisit(id)
      }
      // Keep manual bullets alive against server refreshes: the cache's time
      // fields get rewritten by session events (a session.sync refetch),
      // which silently undoes the tabs-bar poke.  Re-park only the drifted
      // ids -- the ones whose native predicate reads "seen" again.
      for (const fid of Object.keys(flagged ?? {})) {
        let s
        try {
          s = context.data.session.get(fid)
        } catch {}
        if (s?.time && !hasUnseenResults(s)) pokeUnseen(fid, true)
      }
    }, 2000)

    // Liveness sweep for the session-keyed stores (hourly, plus once at
    // setup): sessions deleted out of band (an external cleanup script fires
    // no session.deleted hook) leave dead keys in visits/flagged.  Probe every
    // key and drop only the PROVABLY gone ones (isSessionGoneError); transient
    // RPC errors keep their entries and retry on the next sweep.  Pinned ids
    // are verifyPinned()'s job (it also unpins); this covers the unpinned
    // visits the VISITS_CAP LRU never reaches.
    const PRUNE_INTERVAL_MS = 60 * 60 * 1000
    let pruneTimer
    let pruning = false
    async function pruneGoneSessions() {
      if (pruning) return // re-entrancy guard: probes are serial and slow
      pruning = true
      try {
        const ids = new Set([...Object.keys(visits ?? {}), ...Object.keys(flagged ?? {}), ...historyState.ids])
        const gone = []
        for (const id of ids) {
          try {
            await context.client.session.get({ sessionID: id })
          } catch (e) {
            if (isSessionGoneError(e)) gone.push(id)
          }
        }
        if (!gone.length) return
        const goneSet = new Set(gone)
        updateVisits((draft) => {
          const next = pruneGoneSessionKeys({ visits: draft }, goneSet).visits
          for (const key of Object.keys(draft)) if (!(key in next)) delete draft[key]
        }).catch(() => {})
        updateFlagged((draft) => {
          const next = pruneGoneSessionKeys({ flagged: draft }, goneSet).flagged
          for (const key of Object.keys(draft)) if (!(key in next)) delete draft[key]
        }).catch(() => {})
        const historyNext = dropHistoryIDs(historyState, goneSet)
        if (historyNext.ids.length !== historyState.ids.length) persistHistory(historyNext)
      } finally {
        pruning = false
      }
    }
    function runPrune() {
      void pruneGoneSessions().catch(() => {})
    }
    runPrune()
    pruneTimer = setInterval(runPrune, PRUNE_INTERVAL_MS)

    function isBusySession(sessionID) {
      // Plain string in current builds ("busy"/"retry"/"running"/"idle");
      // older builds returned {type}.
      const st = context.data.session.status(sessionID)
      const v = typeof st === "string" ? st : (st?.type ?? "")
      return v === "busy" || v === "retry" || v === "running"
    }

    // --- full-text session search -----------------------------------------
    // ctrl+s inside the switcher opens this dialog.  The API has no message
    // search endpoint, so the first open builds an in-memory corpus of every
    // session's text.  Sessions are keyed by their updated stamp and only
    // refetched when that stamp (or the title) changes.
    const searchIndex = new Map()
    const [searchPulse, setSearchPulse] = createSignal(0)
    let searchIndexing = false
    let searchDisposed = false
    let searchError = ""
    let searchProgress = { done: 0, total: 0, indexing: false, failed: 0 }
    let searchInvalidError = ""
    let textSearchOpen = false

    // --- deleted-session tombstones ---------------------------------------
    // A deletion must drop the row in the SAME tick, not whenever the host's
    // reactive session cache catches up: showSwitcher() merges that cache and
    // the RPC-verified sessionInfo map, either of which can still hold the
    // removed session on the reopen after ctrl+d.  forgottenSessionIDs (next
    // to the subagent cache) carries the ids; this helper purges the stores.
    function forgetSession(id) {
      if (typeof id !== "string" || !id) return
      forgottenSessionIDs.add(id)
      // Force the next verifyPinned() pass to re-probe every pin.
      verifyKey = ""
      infoRefreshGeneration.delete(id)
      setSessionInfo((prev) => {
        if (!prev.has(id)) return prev
        const next = new Map(prev)
        next.delete(id)
        return next
      })
      setAliveIDs((prev) => {
        if (!prev || !prev.has(id)) return prev
        const next = new Set(prev)
        next.delete(id)
        return next
      })
      setChildSessions((prev) => {
        let changed = prev.has(id)
        for (const list of prev.values()) {
          if (list.some((child) => child?.id === id)) {
            changed = true
            break
          }
        }
        if (!changed) return prev
        const next = new Map(prev)
        next.delete(id)
        for (const [parentID, list] of next) {
          const kept = list.filter((child) => child?.id !== id)
          if (kept.length !== list.length) next.set(parentID, kept)
        }
        return next
      })
      if (pinnedIDs().includes(id)) {
        try {
          const file = pinsFile()
          let text = ""
          try {
            text = readFileSync(file, "utf8")
          } catch {}
          writeFileSync(file, togglePinnedText(text, id))
        } catch {}
        setPinnedIDs((prev) => prev.filter((pinned) => pinned !== id))
      }
      updateVisits((draft) => {
        delete draft[id]
      }).catch(() => {})
      updateFlagged((draft) => {
        delete draft[id]
      }).catch(() => {})
      const historyNext = dropHistoryIDs(historyState, new Set([id]))
      if (historyNext.ids.length !== historyState.ids.length) persistHistory(historyNext)
      searchIndex.delete(id)
    }

    function searchEpoch(value) {
      if (typeof value === "number" && Number.isFinite(value)) return value
      if (typeof value === "string" && value) {
        const parsed = Date.parse(value)
        if (Number.isFinite(parsed)) return parsed
      }
      return 0
    }

    function searchSignature(session) {
      return [
        searchEpoch(session?.time?.updated),
        searchEpoch(session?.time?.created),
        String(session?.title ?? ""),
      ].join("|")
    }

    function searchLabel(entry) {
      const title = String(entry?.title ?? entry?.id ?? "Untitled")
        .replace(/\s+/g, " ")
        .trim() || "Untitled"
      const clipped = title.length > 50 ? title.slice(0, 49) + "…" : title
      return entry?.parentID ? clipped + " (child)" : clipped
    }

    function searchCountText(count) {
      return count >= SEARCH_MATCH_CAP ? SEARCH_MATCH_CAP + "+" : String(count)
    }

    function sessionSearchRows(query, titleWidth) {
      // Read the pulse so the dialog re-runs this while indexing progresses.
      searchPulse()
      const q = String(query ?? "").trim()
      if (!q) return []

      const result = searchCorpus(Array.from(searchIndex.values()), q, {
        maxSamplesPerSession: SEARCH_SAMPLES_PER_SESSION,
        maxSessions: SEARCH_MATCHED_SESSIONS,
        matchCap: SEARCH_MATCH_CAP,
      })
      if (result.error) {
        if (searchInvalidError !== result.error) {
          searchInvalidError = result.error
          context.ui.toast?.show?.({
            title: "Search session text",
            message: "Invalid regular expression: " + result.error,
            variant: "warning",
          })
        }
        return []
      }
      searchInvalidError = ""

      const accent = context.theme?.hue?.accent?.[200] ?? context.theme?.text?.base ?? "white"
      const titleColor = context.theme?.text?.base ?? "white"
      const rows = []
      for (const hit of result.sessions) {
        const label = searchLabel(searchIndex.get(hit.id) ?? hit)
        const header = midTruncate(searchGroupTitle(label), Math.max(20, titleWidth - 2))
        const countInfo = searchCountText(hit.count) + " match" + (hit.count === 1 ? "" : "es")
        const details = []
        const plainDetails = []
        for (const sample of hit.samples) {
          const role = searchRoleLabel(sample.role)
          const clipped =
            role.length > SEARCH_ROLE_WIDTH ? role.slice(0, SEARCH_ROLE_WIDTH - 1) + "…" : role
          const pad = " ".repeat(Math.max(0, SEARCH_ROLE_WIDTH - clipped.length))
          const line = () =>
            h(
              "span",
              {},
              pad,
              h("span", { style: { fg: searchRoleColor(sample.role), attributes: 1 } }, clipped),
              "  " + sample.snippet,
            )
          // The details renderer middle-truncates strings; a styled span has no
          // length, so this passthrough keeps the line intact.  A zero-arg
          // accessor reports length 0 too, so deferring h() to the host's render
          // pass (with a render owner) preserves that passthrough.
          details.push(line)
          plainDetails.push(pad + clipped + "  " + sample.snippet)
        }
        const hidden = hit.count - hit.samples.length
        if (hidden > 0) {
          const more = " ".repeat(SEARCH_ROLE_WIDTH + 2) +
            "… " + hidden + " more match" + (hidden === 1 ? "" : "es")
          details.push(more)
          plainDetails.push(more)
        }
        // One selectable row per session: every match in a session opens the
        // same place, so per-match rows would just add duplicate targets.  The
        // samples ride along as non-selectable detail lines.
        rows.push({
          title: header,
          titleView: () => h("span", { style: { fg: titleColor, attributes: 1 } }, header),
          value: hit.id,
          category: label,
          searchText: [label].concat(plainDetails).join(" "),
          titleWidth,
          footer: countInfo,
          searchFooter: countInfo,
          footerColor: accent,
          details,
        })
      }
      return rows
    }

    async function fetchMessagePage(params) {
      const direct = context.client.message
      if (direct?.list) return direct.list(params)
      const nested = context.client.session?.message
      if (nested?.list) return nested.list(params)
      throw new Error("message list API unavailable")
    }

    async function readSessionSegments(sessionID) {
      const segments = []
      const seenCursors = new Set()
      let chars = 0
      let truncated = false
      let cursor
      for (let page = 0; page < 1000; page += 1) {
        if (searchDisposed) break
        const response = await fetchMessagePage({
          sessionID,
          limit: 100,
          ...(cursor ? { cursor } : { order: "asc" }),
        })
        const body = response?.data ?? response
        const messages = Array.isArray(body) ? body : (Array.isArray(body?.data) ? body.data : [])
        if (!messages.length) break
        for (const message of messages) {
          for (const segment of extractMessageSegments(message)) {
            if (!segment?.text) continue
            const room = SEARCH_SESSION_CAP - chars
            if (room <= 0) {
              truncated = true
              break
            }
            const text = String(segment.text)
            if (text.length > room) {
              segments.push({ role: segment.role, text: text.slice(0, room) })
              chars += room
              truncated = true
              break
            }
            segments.push({ role: segment.role, text })
            chars += text.length
          }
          if (truncated) break
        }
        if (truncated) break
        const next = response?.cursor?.next ?? body?.cursor?.next
        if (!next || seenCursors.has(next)) break
        seenCursors.add(next)
        cursor = next
      }
      return { segments, chars, truncated }
    }

    async function listAllSessions() {
      const sessions = []
      const seenIDs = new Set()
      const seenCursors = new Set()
      let cursor
      for (let page = 0; page < 1000; page += 1) {
        const response = await context.client.session.list({
          limit: 100,
          ...(cursor ? { cursor } : { order: "desc" }),
        })
        const body = response?.data ?? response
        const batch = Array.isArray(body) ? body : (Array.isArray(body?.data) ? body.data : [])
        if (!batch.length) break
        for (const session of batch) {
          if (!session?.id || seenIDs.has(session.id)) continue
          seenIDs.add(session.id)
          sessions.push(session)
        }
        const next = response?.cursor?.next ?? body?.cursor?.next
        if (!next || seenCursors.has(next)) break
        seenCursors.add(next)
        cursor = next
      }
      return sessions
    }

    async function ensureSearchIndex() {
      if (searchDisposed || searchIndexing) return
      searchIndexing = true
      searchError = ""
      searchProgress = { done: 0, total: searchProgress.total, indexing: true, failed: 0 }
      setSearchPulse((n) => n + 1)
      try {
        const sessions = await listAllSessions()
        if (searchDisposed) return
        const live = new Set(sessions.map((session) => session.id))
        for (const id of Array.from(searchIndex.keys())) {
          if (!live.has(id)) searchIndex.delete(id)
        }
        searchProgress = { done: 0, total: sessions.length, indexing: true, failed: 0 }
        setSearchPulse((n) => n + 1)
        let next = 0
        let done = 0
        let failed = 0
        const worker = async () => {
          while (!searchDisposed) {
            const index = next
            next += 1
            if (index >= sessions.length) return
            const session = sessions[index]
            const signature = searchSignature(session)
            const cached = searchIndex.get(session.id)
            if (cached && cached.signature === signature) {
              done += 1
              searchProgress = { ...searchProgress, done, failed, indexing: true }
              if (done % 32 === 0) {
                setSearchPulse((n) => n + 1)
                await new Promise((resolve) => setTimeout(resolve, 0))
              }
              continue
            }
            try {
              const body = await readSessionSegments(session.id)
              if (searchDisposed) return
              searchIndex.set(session.id, {
                id: session.id,
                title: String(session.title ?? ""),
                updated: searchEpoch(session.time?.updated ?? session.time?.created),
                parentID: session.parentID ?? undefined,
                signature,
                segments: body.segments,
                chars: body.chars,
                truncated: body.truncated,
              })
            } catch {
              failed += 1
              searchIndex.delete(session.id)
            }
            done += 1
            searchProgress = { ...searchProgress, done, failed, indexing: true }
            if (done % 4 === 0) setSearchPulse((n) => n + 1)
            await new Promise((resolve) => setTimeout(resolve, 0))
          }
        }
        const workerCount = Math.min(4, Math.max(1, sessions.length))
        await Promise.all(Array.from({ length: workerCount }, () => worker()))
        if (searchDisposed) return
        searchProgress = { done, total: sessions.length, indexing: false, failed }
      } catch (e) {
        searchError = String(e)
        searchProgress = { ...searchProgress, indexing: false }
        if (textSearchOpen) {
          context.ui.toast?.show?.({
            title: "Search session text",
            message: "Session text index failed: " + searchError,
            variant: "error",
          })
        }
      } finally {
        searchIndexing = false
        if (!searchDisposed) setSearchPulse((n) => n + 1)
      }
    }

    async function openTextSearch() {
      const cols = process.stdout?.columns ?? 0
      const titleWidth = cols ? Math.max(30, Math.min(84, cols - 34)) : 76
      textSearchOpen = true
      searchInvalidError = ""
      if (searchIndex.size === 0) {
        context.ui.toast?.show?.({
          title: "Search session text",
          message: "Indexing sessions; results appear as they finish",
          variant: "info",
        })
      }
      void ensureSearchIndex()
      try {
        const picking = context.ui.dialog.select({
          title: "Search session text",
          placeholder: "Word or regular expression (case-insensitive)...",
          options: sessionSearchRows("", titleWidth),
          search: (query) => sessionSearchRows(query, titleWidth),
          actions: [
            {
              title: "Refresh",
              command: "session.search.refresh",
              bind: "ctrl+r",
              selection: "none",
              onTrigger: () => {
                if (searchIndexing) {
                  context.ui.toast?.show?.({
                    title: "Search",
                    message: "Indexing is already running",
                    variant: "info",
                  })
                  return
                }
                searchIndex.clear()
                searchInvalidError = ""
                searchProgress = { done: 0, total: 0, indexing: false, failed: 0 }
                setSearchPulse((n) => n + 1)
                void ensureSearchIndex()
              },
            },
            {
              title: "Close",
              command: "session.search.text",
              bind: "ctrl+s",
              selection: "none",
              onTrigger: () => context.ui.dialog.clear(),
            },
          ],
        })
        try {
          context.ui.dialog.set?.({ size: "xlarge" })
        } catch {}
        const picked = await picking
        // Every rendered row is a session row, so the selected value is the
        // session id itself.  Nothing else in this dialog is selectable.
        const id = typeof picked === "string" ? picked : ""
        if (!id || !searchIndex.has(id)) return
        lastVisitedID = id
        stampVisit(id)
        if (id !== currentSessionID()) {
          context.ui.router.navigate({ type: "session", sessionID: id })
        }
      } catch {
      } finally {
        textSearchOpen = false
      }
    }

    // ctrl+o toggle: pressing the binding again while the switcher is up just
    // closes it.  Escape cannot do that job — a question pending behind the
    // dialog gets cancelled by Escape too.  The dialog-side twin of this
    // guard is the "Close" action bound to ctrl+o below (it lives in the
    // dialog's own modal keymap layer), so the key closes the dialog whether
    // the TUI routes it to our global layer or hands it to the modal one.
    let switcherOpen = false
    async function openSwitcher() {
      if (switcherOpen) {
        // Self-heal: don't let a stale true (e.g. a hung selection promise)
        // outlive this press, so ctrl+o can always open a fresh switcher.
        context.ui.dialog.clear()
        switcherOpen = false
        return
      }
      switcherOpen = true
      try {
        // showSwitcher() returns true when a ctrl+d delete changed the
        // world (or one of the parked handlers fires): loop so the dialog
        // re-opens rebuilt.
        while (await showSwitcher()) {}
      } finally {
        switcherOpen = false
      }
    }

    // Workspace (project) rows live in their own submenu now, not in the
    // session list.  Keep the same row shape as the old second section:
    // footer grid with the home-relative location, middle-truncated name.
    function workspaceOptions(now, titleWidth) {
      const options = []
      const seenDirs = new Set()
      for (const p of context.data.project.list()) {
        const directory = p?.canonical
        if (!directory || directory === "/" || seenDirs.has(directory)) continue
        seenDirs.add(directory)
        const info = footerInfo(now, 0, 0, false, homeRelative(directory, homedir()))
        options.push({
          title: `      ${p.name || basename(directory)}`,
          value: `prj:${directory}`,
          category: "Workspaces",
          searchText: `${directory} ${p.name ?? ""}`.toLowerCase(),
          titleWidth,
          footer: info,
          searchFooter: info,
        })
      }
      return options
    }

    // Submenu opened with ctrl+w from the session switcher.  It lists only
    // workspaces; selecting one opens that workspace's home route.  ctrl+w
    // returns to the session list, ctrl+o closes the whole switcher.
    async function showWorkspaceSwitcher(workspaceRows) {
      let wake = null
      const woken = new Promise((resolve) => { wake = resolve })
      let back = false
      let closed = false
      try {
        const picking = context.ui.dialog.select({
          title: "Workspaces",
          placeholder: "Search workspaces...",
          options: workspaceRows,
          search: (query, opts) =>
            opts.filter((o) => matchesQuery(o.searchText ?? o.title ?? "", query)),
          actions: [
            {
              title: "Sessions",
              command: "session.workspaces.back",
              bind: "ctrl+w",
              selection: "none",
              onTrigger: () => {
                back = true
                context.ui.dialog.clear()
                wake()
              },
            },
            {
              title: "Close",
              command: "session.workspaces.close",
              bind: "ctrl+o",
              selection: "none",
              onTrigger: () => {
                closed = true
                context.ui.dialog.clear()
                wake()
              },
            },
          ],
        })
        try {
          context.ui.dialog.set?.({ size: "xlarge" })
        } catch {}
        const choice = await Promise.race([
          Promise.resolve(picking).then((value) => ({ picked: value })),
          woken.then(() => ({ woken: true })),
        ])
        if (back) return { back: true }
        if (closed || choice.woken || choice.picked == null) return {}
        const value = typeof choice.picked === "string" ? choice.picked : ""
        return value.startsWith("prj:") ? { directory: value.slice(4) } : {}
      } catch {
        return {}
      }
    }

    async function showSwitcher() {
      // One-shot wake channel: our own action handlers clear the dialog and
      // resolve `woken`, so we never depend on the host settling its selection
      // promise (it may simply never settle when we clear it ourselves).
      let wake = null
      const woken = new Promise((resolve) => { wake = resolve })
      let listed = []
      try {
        const res = await context.client.session.list({
          limit: 50,
          order: "desc",
          parentID: null,
        })
        listed = (Array.isArray(res) ? res : (res?.data ?? [])) ?? []
      } catch {}
      const byID = new Map()
      for (const s of [...listed, ...context.data.session.list(), ...sessionInfo().values()]) {
        if (s && s.id !== undefined && !s.parentID && !forgottenSessionIDs.has(s.id)) {
          byID.set(s.id, s)
        }
      }
      // Warm children for every session the switcher lists (not just pins),
      // bounded so a slow/stalled RPC can never stall the dialog.
      if (subagentsOpen()) {
        const cache = childSessions()
        const uncached = [...byID.keys()].filter((id) => !cache.has(id))
        if (uncached.length) {
          try {
            await Promise.race([loadSubagents(uncached), delay(SWITCHER_TREE_WAIT_MS)])
          } catch {}
        }
      }
      const location = context.location ?? context.data.location.default()
      const tabbed = new Set(
        context.ui.tabs.enabled() ? context.ui.tabs.list().map((t) => t.sessionID) : [],
      )
      const flags = new Map()
      for (const id of byID.keys()) {
        let attention = false
        let question = false
        try {
          attention = (context.data.session.permission.list(id) ?? []).length > 0
          question = (context.data.session.form.list(id, location) ?? []).length > 0
        } catch {}
        const running =
          isBusySession(id) ||
          (context.data.session.family(id) ?? []).some((child) => isBusySession(child))
        // Unseen results: the native tabs-bar unread predicate (idle newer
        // than viewed), read from the TUI session cache exactly like the tab
        // bar reads it (server rows may lack the fields, hence the fallback).
        const unseen = uiUnseen(id, byID.get(id))
        flags.set(id, { attention, question, running, inTab: tabbed.has(id), unseen })
      }
      const now = Date.now()
      const rows = buildSessionRows([...byID.values()], { visits: { ...visits }, flags })
      // Repository label per session directory: walk up to the git root
      // (cached), then "repo/inside/path" middle-truncated to REPO_W (18)
      // columns to match the info grid.
      const repoCache = new Map()
      const repoOf = (directory) => {
        if (!directory) return ""
        if (!repoCache.has(directory)) {
          let root = null
          try {
            root = findRepoRoot(directory, (dir) => existsSync(join(dir, ".git")))
          } catch {}
          repoCache.set(directory, root)
        }
        return repoLabel(repoCache.get(directory), directory, REPO_W)
      }
      // Select-dialog rows truncate titles at `titleWidth ?? 61`; size it
      // against the terminal so the 30-column right-hand info grid survives
      // narrower screens (dialog width = min(116, cols-2) minus row padding,
      // the bullet/marker/pin gutter and the fixed 30-column footer).
      const cols = process.stdout?.columns ?? 0
      const titleWidth = cols ? Math.max(22, Math.min(64, cols - 56)) : 54
      // Row titles carry the unread bullet and the pinned flag; recomputed
      // through rowTitleFor() inside the dialog's filter callback (see
      // `search` below), whose reactive store reads re-run it live when
      // toggleUnseen() or togglePin() flips a flag.
      const rowByValue = new Map(rows.map((r) => [r.id, r]))
      // Direct children per listed parent, read from the childSessions() cache
      // the panel keeps warm (no fetch here).  Built only when the tree is open;
      // active children sort first, then newest update.  The child's raw
      // Session.Info is kept for its directory (repo footer) and unseen times.
      const childRowsByParent = new Map()
      const childRowByValue = new Map()
      const childRawByValue = new Map()
      if (subagentsOpen()) {
        const childrenCache = childSessions()
        for (const r of rows) {
          const children = (childrenCache.get(r.id) ?? []).filter(
            (child) => !forgottenSessionIDs.has(child?.id),
          )
          if (!children.length) continue
          const childFlags = new Map()
          for (const child of children) {
            childRawByValue.set(child.id, child)
            childFlags.set(child.id, {
              running: isBusySession(child.id),
              unseen: uiUnseen(child.id, child),
            })
          }
          const childRows = buildChildSessionRows(children, {
            parent: byID.get(r.id),
            flags: childFlags,
          })
          childRowsByParent.set(r.id, childRows)
          for (const c of childRows) childRowByValue.set(c.id, c)
        }
      }
      const rowTitleFor = (value) => {
        const r = rowByValue.get(value)
        if (r) {
          return rowTitle(uiUnseen(value, byID.get(value)), r.marker, r.title, pinnedIDs().includes(value))
        }
        const c = childRowByValue.get(value)
        if (c) {
          const marker = isBusySession(value) ? GLYPHS.running : GLYPHS.done
          return childRowTitle(uiUnseen(value, childRawByValue.get(value)), marker, c.title, c.depth)
        }
        return rowTitle(false, "", String(value))
      }
      const options = []
      // Child titles use the same info-tinted color as the subagent panel, so
      // the marker alone distinguishes active from completed children.
      const subagentColor = () => subagentColorOf(context.theme)
      for (const r of rows) {
        const info = footerInfo(now, r.visited, r.updated, visits[r.id] != null, repoOf(r.directory))
        options.push({
          // Gutter: bullet = unseen results (the tabs-bar notion), then the
          // 2-column state marker field (! ? > #) and the pinned flag (F).
          title: rowTitleFor(r.id),
          value: r.id,
          category: "Sessions",
          searchText: r.searchText,
          titleWidth,
          // `searchFooter` wins in dialogs with a search box; `footer` covers
          // builds that show no search box (there the dialog repeats the
          // category instead).
          footer: info,
          searchFooter: info,
        })
        // Children immediately follow their parent, indented; they carry the
        // child's own id as the value, so the normal selection path opens
        // them unchanged.  Children are never pinned (no F field) and their
        // footer's visit age is always untracked ("-").
        for (const c of childRowsByParent.get(r.id) ?? []) {
          const childInfo = footerInfo(
            now,
            0,
            c.updated,
            false,
            repoOf(childRawByValue.get(c.id)?.location?.directory),
          )
          const childTitle = rowTitleFor(c.id)
          options.push({
            title: childTitle,
            titleView: () => h("span", { style: { fg: subagentColor() } }, childTitle),
            value: c.id,
            category: "Sessions",
            searchText: c.searchText,
            titleWidth,
            footer: childInfo,
            searchFooter: childInfo,
          })
        }
      }
      // Workspaces get their own ctrl+w submenu below; they are deliberately
      // not mixed into the session rows.
      const workspaceRows = workspaceOptions(now, titleWidth)
      // ctrl+d deletes the highlighted session (a dialog-scoped action, same
      // pattern as the native move_session dialog's ctrl+d "Delete worktree"
      // next to the global session.delete bind): the server removes the
      // session and its children, the pin drops out of session.json, the
      // visit stamp drops out of storage, and if the deleted session is the
      // one behind the dialog we hop to the nearest remaining row.  The
      // dialog then closes and openSwitcher() re-opens it with the row gone
      // (showSwitcher() returns true).  Workspaces live in their own ctrl+w
      // dialog; the prj: guard below stays defensive.
      let reopen = false
      let textSearch = false
      let workspaceMenu = false
      const deleteRow = async (value) => {
        const id = typeof value === "string" && !value.startsWith("prj:") ? value : undefined
        if (!id) return
        try {
          await context.client.session.remove({ sessionID: id })
        } catch {
          return
        }
        reopen = true
        forgetSession(id)
        if (id === currentSessionID()) {
          const next = rows.find((r) => r.id !== id)
          if (next) context.ui.router.navigate({ type: "session", sessionID: next.id })
        }
        context.ui.dialog.clear()
        wake()
      }
      // alt+i copies the highlighted session id via OSC 52 (the only
      // clipboard channel the renderer exposes).  Two earlier picks lost to
      // global handlers that run before the dialog's action layer: ctrl+y
      // pastes the kill ring/clipboard into the filter, and alt+c is the
      // prompt-complete plugin's "Request prompt completion".  alt+i is unbound
      // in the core keymap and in every installed plugin, and terminals encode
      // it reliably as ESC i.  Ctrl+, is not usable either: without the Kitty
      // keyboard protocol it arrives as a plain comma.  Like Delete, `disabled`
      // is not forwarded to the action bar, so non-session values are guarded
      // here (workspaces live in their own dialog).
      const copyID = (value) => {
        const id = typeof value === "string" && !value.startsWith("prj:") ? value : undefined
        if (!id) return
        let ok = false
        try {
          ok = context.renderer?.copyToClipboardOSC52?.(id) === true
        } catch {}
        context.ui.toast?.show?.({
          title: "Copy session ID",
          message: ok ? `Copied session ID ${id}` : `Clipboard unavailable. Session ID: ${id}`,
          variant: ok ? "info" : "error",
          duration: ok ? 3000 : 8000,
        })
      }
      // PARKED 2026-10-21: the ctrl+w action that called closeTabRow() was
      // removed (user request; revisit later); ctrl+w now opens the
      // Workspaces submenu.  If revived, the close-tab behavior was: close
      // the highlighted session's tab (only rows with one: the "#"
      // marker is the same "open in a tab" test), then re-open the list
      // with the marker gone.  Two timing traps here (learned the hard way):
      // (1) context.ui.tabs.close(id) only reports that the close was
      // DISPATCHED — the bridge returns true whenever the id is a tab at
      // all — so its return value is not evidence; (2) the tab store updates
      // through a batched reducer, so rebuilding the rows in the same tick
      // reads PRE-close state and the marker sticks.  Wait for the state to
      // settle first, and log the tab ids that SURVIVED the close
      // (switcher.tabclose.post) — that is the ground truth.
      const closeTabRow = async (value) => {
        const id = typeof value === "string" && !value.startsWith("prj:") ? value : undefined
        if (!id || !tabbed.has(id)) return
        try {
          context.ui.tabs.close(id)
          await new Promise((r) => setTimeout(r, 200))
        } catch {}
        reopen = true
        context.ui.dialog.clear()
      }
      try {
        const picking = context.ui.dialog.select({
          title: "Open",
          placeholder: "Search sessions...",
          // No `current`: passing it draws the native current-session bullet
          // on the row, and the visit order already shows where "here" is.
          options,
          // Own matching and result order for every query, the empty one
          // included: options are pre-sorted, so filtering preserves the
          // visited-first order before the user types anything.  Session rows
          // are re-titled on every call: the dialog runs this inside its rows
          // computation, so the store reads in rowTitleFor() make the bullet
          // flip live when a flag changes, without reopening the dialog.
          search: (query, opts) =>
            opts
              .filter((o) => matchesQuery(o.searchText ?? o.title ?? "", query))
              .map((o) =>
                rowByValue.has(o.value) || childRowByValue.has(o.value)
                  ? { ...o, title: rowTitleFor(o.value) }
                  : o,
              ),
          // ctrl+o again closes the dialog (toggle).  The action command is
          // registered inside the dialog's own modal keymap layer with its
          // bind, so it works even when the modal layer consumes the key
          // before our global session.open.visited binding sees it.
          actions: [
            {
              // Row-scoped toggle of the manual "unseen" bullet; it also
              // drives the tabs-bar dot (the session-cache poke in
              // toggleUnseen), so all bullets light and clear together.
              // `bind: "ctrl+u"` compiles into the dialog's own modal keymap
              // layer and consumes the key before the search input's
              // readline-style kill-line handler can run, so the filter keeps
              // full typing (spaces included) and ctrl+u neither inserts nor
              // deletes text (user's 2026-10-28 pick over space / alt+1).
              title: "Unread",
              command: "session.unseen.toggle",
              bind: "ctrl+u",
              onTrigger: (x) => void toggleUnseen(typeof x === "string" ? x : x?.value),
            },
            {
              // Row-scoped pin/unpin, the only pin key: <leader>f is no
              // longer bound, because the dialog's search input treats the
              // leader key as text.  ctrl+f compiles into the dialog's own
              // modal keymap layer like ctrl+u/ctrl+d.  The handler receives
              // the row's value; non-session values are ignored by togglePin().
              title: "Pin",
              command: "session.pinned.toggle",
              bind: "ctrl+f",
              onTrigger: (x) => {
                const value = typeof x === "string" ? x : x?.value
                // Subagent rows are never pinned: they live under their
                // parent in the tree and pinning one would surface it as a
                // top-level panel entry.
                if (childRowByValue.has(value)) return
                void togglePin(value)
              },
            },
            {
              // Row-scoped clipboard copy: the value is the session id, which
              // is what /continue and other session-scoped tools need.  The
              // handler keeps the dialog open so several ids can be copied in
              // one visit; copyID() ignores non-session values (disabled is not
              // forwarded, as with Delete).
              title: "Copy ID",
              command: "session.copy.id",
              bind: "alt+i",
              onTrigger: (x) => void copyID(typeof x === "string" ? x : x?.value),
            },
            {
              // Opt-in subagent tree, the same toggle as the global alt+s.
              // selection:"none" means no row is needed.  Turning off clears
              // the cache (closeSubagents); turning on flips the flag and kicks
              // the panel's background load so the cache warms.  Clear our dialog
              // and wake the selection race so showSwitcher() reopens it rebuilt.
              title: "Subagents",
              command: "session.subagents.toggle",
              bind: "alt+s",
              selection: "none",
              onTrigger: () => {
                if (subagentsOpen()) closeSubagents()
                else {
                  setSubagentsOpen(true)
                  void loadSubagents(availablePinnedIDs())
                }
                reopen = true
                context.ui.dialog.clear()
                wake()
              },
            },
            {
              title: "Delete",
              // The bridge's real contract (2.0.28, read out of the binary):
              // it forwards title/side/bind and rewrites `command` to a
              // synthetic id — keys arrive through `bind` — and it wraps
              // row-scoped actions as (option) => onTrigger(option.value),
              // so the handler receives the row's VALUE STRING.  `disabled`
              // is NOT forwarded (the bar lists every action on every row),
              // so the safety gate lives in deleteRow(): non-session values and
              // unresolved rows no-op.
              command: "session.delete",
              bind: "ctrl+d",
              disabled: (opt) => {
                const v = typeof opt === "string" ? opt : opt?.value
                return typeof v !== "string" || v.startsWith("prj:")
              },
              onTrigger: (x) => void deleteRow(typeof x === "string" ? x : x?.value),
            },
            {
              // Workspaces are a separate submenu: ctrl+w swaps the dialog to
              // the project list, and ctrl+w there swaps back.  Keeping them
              // out of the session rows means typing/filtering only sees
              // sessions.
              title: "Workspaces",
              command: "session.workspaces.open",
              bind: "ctrl+w",
              selection: "none",
              onTrigger: () => {
                if (!workspaceRows.length) {
                  context.ui.toast?.show?.({
                    title: "Workspaces",
                    message: "No workspaces found.",
                    variant: "info",
                    duration: 2500,
                  })
                  return
                }
                workspaceMenu = true
                context.ui.dialog.clear()
                wake()
              },
            },
            {
              // Opens the full-text search dialog over every session's
              // transcript.  selection:"none" means no row is needed; the
              // handler clears this dialog (waking our selection race) and
              // showSwitcher() routes into openTextSearch() once it settles.
              title: "Text search",
              command: "session.search.text",
              bind: "ctrl+s",
              selection: "none",
              onTrigger: () => {
                textSearch = true
                context.ui.dialog.clear()
                wake()
              },
            },
            // PARKED 2026-10-21 (user request): the Close-tab (ctrl+w ->
            // closeTabRow) action lived here.  The handler remains below,
            // dormant.  (The Unread action returned above, on ctrl+u.)
            {
              title: "Close",
              // ctrl+o closes (toggle): bound inline via `bind`, shadowing
              // our global session.open.visited run while the dialog is up.
              // selection:"none" reaches onTrigger unwrapped (no row).
              command: "session.open.visited",
              bind: "ctrl+o",
              selection: "none",
              onTrigger: () => {
                context.ui.dialog.clear()
                wake()
              },
            },
          ],
        })
        // dialog.select shows the dialog synchronously and its show() resets
        // the dialog host to "medium" (60 cols), so widen right after it is
        // up (xlarge = 116 cols, capped at terminal width - 2).  Optional and
        // guarded: older builds lack dialog.set, and a failure here must not
        // orphan the pending selection.
        try {
          context.ui.dialog.set?.({ size: "xlarge" })
        } catch {}
        // Keep the dialog's default highlight on the first row (normally the
        // session already open); alt+left now covers stepping back through
        // the visited path, so the old skip-to-row-2 behaviour is gone.
        // Race the host's selection promise against our one-shot wake.  A wake
        // (one of our own clears) means "no pick"; a rejection from picking
        // rejects the race and still propagates, so openSwitcher's finally
        // resets the flag and the dialog stays gone.
        const choice = await Promise.race([
          Promise.resolve(picking).then((value) => ({ picked: value })),
          woken.then(() => ({ woken: true })),
        ])
        const picked = choice.woken ? null : choice.picked
        if (textSearch) {
          // The search dialog owns the screen from here.  When it closes,
          // leave the switcher closed too; ctrl+o reopens it.
          await openTextSearch()
          return
        }
        if (workspaceMenu) {
          const workspace = await showWorkspaceSwitcher(workspaceRows)
          if (workspace.back) return true
          if (workspace.directory) {
            context.ui.router.navigate({
              type: "home",
              location: { directory: workspace.directory },
            })
          }
          return
        }
        if (reopen) return true // reopen the switcher with the list rebuilt
        if (picked == null) return
        lastVisitedID = picked
        stampVisit(picked)
        if (picked !== currentSessionID()) {
          context.ui.router.navigate({ type: "session", sessionID: picked })
        }
      } catch {}
    }

    reload()

    let offs = []
    try {
      offs = [
        context.data.on("session.created", () => {
          scheduleReload()
          scheduleSubagentsReload()
        }),
        context.data.on("session.updated", onSessionUpdated),
        context.data.on("session.renamed", onSessionUpdated),
      ]
      offs.push(
        context.data.on("session.deleted", (event) => {
          const id = sessionIDFromEvent(event, sessionInfoFromEvent(event))
          if (id) forgetSession(id)
          scheduleReload()
          scheduleSubagentsReload()
        }),
      )
      if (typeof context.data.listen === "function") {
        try {
          const offListen = context.data.listen(({ details } = {}) => {
            if (/session\.(updated|renamed)/.test(String(eventNameFromEvent(details) ?? ""))) {
              onSessionUpdated(details)
            }
          })
          if (typeof offListen === "function") offs.push(offListen)
        } catch {}
      }
    } catch {}

    function PinnedSidebarView() {
      const theme = () => context.theme
      const accent = () => theme().hue?.accent?.[200] ?? theme().text.base
      const current = createMemo(() => currentSessionID())
      // Titles come from the RPC-verified sessionInfo map; the reactive cache
      // misses these ids (see verifyPinned).  Numbers use the top-level pin
      // order (alive-filtered, first PIN_SLOTS) so panel N == <leader>pN
      // (the plugin's own binding, see jumpToPinnedSlot).
      const sessions = createMemo(() => {
        const info = sessionInfo()
        return topLevelPinnedIDs().map((id, index) => ({
          id,
          number: index + 1,
          title: info.get(id)?.title || id.slice(-6),
        }))
      })

      function switchTo(sessionID) {
        if (sessionID !== current()) {
          context.ui.router.navigate({ type: "session", sessionID })
        }
      }

      // A parent row is a single layout cell.
      function parentRow(item) {
        return h(
          "box",
          { flexDirection: "row", gap: 1, onMouseDown: () => switchTo(item.id) },
          h("text", { flexShrink: 0, style: () => ({ fg: accent() }) }, () => `${item.number}`),
          h(
            "text",
            { flexShrink: 0, style: () => ({ fg: theme().text.muted }) },
            () => (uiUnseen(item.id, undefined) ? `${GLYPHS.unread} ` : "  "),
          ),
          h(
            "text",
            {
              fg: () => (item.id === current() ? accent() : theme().text.base),
              wrapMode: "word",
            },
            () => (item.id === current() ? h("b", {}, item.title) : item.title),
          ),
        )
      }

      // The title row toggles any nonempty list; > / v marks the state.  The
      // left group owns that click (a sibling of the right-aligned "show"
      // chip, so a chip click can never fold the panel).  The chip opens the
      // visited-order switcher, same as ctrl+o, and follows press/release
      // pairing: a stray or mismatched release does nothing (inline twin of
      // mcp-toggle's isPairedRelease).
      let showPress = null
      return h(
        Show,
        { when: () => sessions().length > 0 },
        () =>
          h(
            "box",
            {},
            h(
              "box",
              { flexDirection: "row", width: "100%", gap: 1 },
              h(
                "box",
                {
                  flexDirection: "row",
                  gap: 1,
                  flexShrink: 0,
                  onMouseDown: () => toggleOpen(),
                },
                h("text", { fg: () => theme().text.base }, () => (open() ? GLYPHS.open : GLYPHS.closed)),
                h(
                  "text",
                  { fg: () => theme().text.base },
                  h("b", {}, "Pinned"),
                  h("span", { style: () => ({ fg: theme().text.muted }) }, () => ` (${sessions().length})`),
                ),
              ),
              h("box", { flexGrow: 1, minWidth: 0 }),
              h(
                "text",
                {
                  height: 1,
                  flexShrink: 0,
                  wrapMode: "none",
                  style: () => ({ fg: theme().text.base, underline: true }),
                  onMouseDown: (event) => {
                    showPress = event?.button ?? 0
                  },
                  onMouseUp: (event) => {
                    const press = showPress
                    showPress = null
                    if (press == null || press !== (event?.button ?? 0)) return
                    void openSwitcher()
                  },
                },
                "show",
              ),
            ),
            h(Show, { when: () => open() }, () =>
              h(For, { each: () => sessions() }, (item) => parentRow(item)),
            ),
          ),
      )
    }

    function HomeOverlay() {
      // Keymap layers resolve the Keymap through Solid context (Keymap.Provider),
      // so registration must happen from a mounted component, not from setup().
      // The app slot mounts this unconditionally, so the bindings live as long
      // as the TUI does.  (Same pattern as mcp-toggle/tui.js.)
      try {
      context.keymap.layer(() => ({
        mode: "global",
        commands: [
          // PARKED 2026-10-21 (user request): the alt+1 global toggle
          // (session.unseen.toggle -> toggleUnseen(currentSessionID()))
          // lived here.  Revisit later.
          // <leader>pN -> Nth pinned session (panel number).  Owned by the
          // plugin so it works even when <leader>N is the native tab selector
          // (tabs on).  No-op when fewer than N pins exist.
          ...Array.from({ length: PIN_SLOTS }, (_, i) => ({
            id: `session.pinned.go.${i + 1}`,
            title: `Jump to pinned session ${i + 1}`,
            group: "Session",
            bind: `<leader>p${i + 1}`,
            run: () => jumpToPinnedSlot(i + 1),
          })),
          {
            id: "session.open.visited",
            title: "Open recent sessions (ctrl+w: workspaces)",
            group: "Session",
            bind: "ctrl+o",
            palette: true,
            run: () => openSwitcher(),
          },
          {
            // Opt-in subagent tree: alt+s is free in the core keymap and in
            // every installed plugin.  While the switcher dialog is up this
            // run must do nothing: toggling subagentsOpen re-renders the
            // app-slot overlay and tears down the mounted dialog without ever
            // settling its selection promise, leaving ctrl+o dead.  Turning
            // it off must not fetch, so the handler only clears state.
            id: "session.subagents.toggle",
            title: "Show subagent sessions",
            group: "Session",
            bind: "alt+s",
            palette: true,
            run: () => {
              if (switcherOpen) return
              toggleSubagents()
            },
          },
          // alt+left/right walk the sessions actually visited, browser-style:
          // previous = back through the path, next = forward again.  Unlike
          // ctrl+arrows these do not collide with the prompt's word movement.
          ...historyCommands(requestHistoryStep),
        ],
      }))
      } catch {}

      const dims = useTerminalDimensions()
      return h(
        Show,
        {
          when: () => dims().width > 120 && context.ui.router.current()?.type === "home",
        },
        () =>
          h(
            "box",
            {
              position: "absolute",
              right: 0,
              bottom: 0,
              width: 42,
              flexDirection: "column",
              alignItems: "flex-end",
              paddingBottom: 1,
              paddingRight: 1,
            },
            h(PinnedSidebarView),
          ),
      )
    }

    for (const name of ["sidebar_content", "sidebar.content", "app"]) {
      try {
        const render = name === "app" ? () => h(HomeOverlay) : () => h(PinnedSidebarView)
        context.ui.slot({ append: name, render })
      } catch {}
    }

    return () => {
      searchDisposed = true
      searchIndex.clear()
      subagentGeneration++
      clearSubagentReload()
      for (const off of offs) off()
      watcher?.close()
      if (visitTimer) clearInterval(visitTimer)
      if (pruneTimer) clearInterval(pruneTimer)
      if (reloadTimer) clearTimeout(reloadTimer)
      if (watchRetryTimer) clearTimeout(watchRetryTimer)
    }
  },
})
