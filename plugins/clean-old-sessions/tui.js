import { Plugin } from "@opencode/plugin/tui"
import {
  deleteCandidates, fetchAllSessions, matchRows, normalizeOptions, parseRunArgs, pinsFile,
  readOptionsFile, readPinned, saveOptionsFile, selectCandidates, sessionTitle, stateDir, writeManifest,
} from "./shared.js"

function safe(read) {
  try { return read() } catch { return undefined }
}

function readProtection(name, read) {
  try {
    return read()
  } catch (cause) {
    throw new Error(`Cannot check ${name} protection: ${cause?.message ?? cause}`, { cause })
  }
}

function utcDate(timestamp) {
  if (timestamp === null) return "n/a"
  const date = new Date(timestamp)
  return Number.isFinite(date.getTime()) ? date.toISOString().split("T")[0] : "out of range"
}

const DAY_PRESETS = [7, 14, 30, 60, 90, 180, 365]
const MINIMUM_PRESETS = [0, 10, 25, 50, 100, 250]
const PROTECTIONS = [
  ["protectPinned", "Protect pinned"],
  ["protectTabs", "Protect tabs"],
  ["protectCurrent", "Protect current session"],
  ["protectBusy", "Protect busy sessions"],
]
const MENU_HINT = "enter choose - esc close"

export default Plugin.define({
  id: "clean-old-sessions",
  setup(context) {
    const cleanups = []
    let running = false
    let disposed = false
    let closeMatches

    function toast(message, variant = "info") {
      safe(() => context.ui.toast.show({ title: "Clean old sessions", message, variant, duration: 6000 }))
    }

    function protectedSessions(sessions, options) {
      const ids = new Set()
      if (options.protectPinned) readProtection("pinned sessions", () => {
        for (const id of readPinned(pinsFile(), { strict: true })) ids.add(id)
      })
      if (options.protectTabs) readProtection("tabs", () => {
        const enabled = context.ui.tabs.enabled()
        if (enabled === false) return
        if (enabled !== true) throw new Error("Unknown tab state.")
        const tabs = context.ui.tabs.list()
        if (!Array.isArray(tabs)) throw new Error("Invalid tab list.")
        for (const tab of tabs) {
          if (typeof tab?.sessionID !== "string" || !tab.sessionID) throw new Error("Tab has no session ID.")
          ids.add(tab.sessionID)
        }
      })
      if (options.protectCurrent) readProtection("current session", () => {
        const route = context.ui.router.current()
        if (typeof route?.type !== "string" || !route.type) throw new Error("Unknown current route.")
        if (route.type !== "session") return
        const id = route.sessionID ?? route.params?.sessionID
        if (typeof id !== "string" || !id) throw new Error("Current route has no session ID.")
        ids.add(id)
      })
      if (options.protectBusy) readProtection("busy sessions", () => {
        if (typeof context.data?.session?.status !== "function") throw new Error("Session status API unavailable.")
        for (const { id } of sessions) {
          const status = context.data.session.status(id)
          const type = typeof status === "string" ? status : status?.type
          if (typeof type !== "string" || !type) throw new Error(`Unknown status for ${id}.`)
          if (type === "busy" || type === "retry" || type === "running") ids.add(id)
        }
      })
      return ids
    }

    async function scan(options) {
      const now = Date.now()
      const sessions = await fetchAllSessions(context.client, { requireComplete: true })
      return { now, ...selectCandidates({
        sessions, protectedIDs: protectedSessions(sessions, options), now, days: options.days,
      }) }
    }

    function minimumToast(n, minimum) {
      toast(`Found ${n} candidate(s); minimum of ${minimum} not met.`)
    }

    async function deleteFlow(options, preview) {
      const { days, dryRun, minCandidates } = options
      const { now, cutoff, candidates, oldest, newest } = preview ?? await scan(options)
      if (disposed) return
      const n = candidates.length
      const summary = `${n} top-level session(s) older than ${days} days (cutoff ${utcDate(cutoff)} UTC).\n`
        + `Oldest activity: ${utcDate(oldest)}; newest: ${utcDate(newest)} (UTC).`
      if (dryRun) return toast(`Dry run: ${summary}`)
      if (n < minCandidates) return minimumToast(n, minCandidates)
      if (!n) return toast("No candidate sessions to delete.")

      if (typeof context.client?.session?.remove !== "function" || typeof context.ui?.dialog?.confirm !== "function") {
        return toast("Cannot delete sessions: the removal or confirmation API is unavailable.", "error")
      }
      const samples = candidates.slice(0, 5).map((row) => `- ${sessionTitle(row)}`)
      if (n > samples.length) samples.push(`+${n - samples.length} more`)
      const confirmation = context.ui.dialog.confirm({
        title: "Delete old sessions?",
        message: `${summary}\n\nThis is irreversible and also deletes subagent sessions.\n\n${samples.join("\n")}`,
        label: { confirm: `Delete ${n}`, cancel: "Cancel" },
      })
      // Opening a host dialog resets its dimensions, so resize after opening.
      safe(() => context.ui.dialog.set?.({ size: "xlarge", centered: true }))
      if (await confirmation !== true || disposed) return

      // Time may pass in the dialog. Require the exact same candidate IDs.
      const freshIDs = new Set((await scan(options)).candidates.map(({ id }) => id))
      if (disposed) return
      if (freshIDs.size !== n || candidates.some(({ id }) => !freshIDs.has(id))) {
        return toast("Candidates changed after confirmation. Nothing deleted; run the command again.", "warning")
      }
      if (typeof context.client?.session?.remove !== "function") {
        return toast("Cannot delete sessions: the removal API is unavailable.", "error")
      }
      toast(`Deleting ${n} sessions\u2026`)
      const { deleted, failed } = await deleteCandidates({
        candidates,
        remove: (args) => context.client.session.remove(args),
      })
      toast(`Deleted ${deleted.length} session(s); ${failed.length} failed.`, failed.length ? "warning" : "success")
      writeManifest({ stateHome: stateDir(), now, cutoff, days, deleted, failed,
        titles: Object.fromEntries(candidates.map(({ id, title }) => [id, title])),
      })
    }

    async function chooseNumber(title, current, presets, minimum) {
      const choices = [...new Set([...presets, current])].sort((a, b) => a - b)
      const picked = await context.ui.dialog.select({
        title, hint: MENU_HINT,
        options: [...choices.map((n) => ({ title: String(n), value: String(n) })),
          { title: "Custom...", value: "custom" }],
      })
      const choice = picked?.value ?? picked
      if (choice == null || disposed) return null
      const custom = choice === "custom"
      const input = custom
        ? await context.ui.dialog.prompt({ title, placeholder: String(current) })
        : choice
      if (input == null || disposed) return null
      const text = typeof input === "string" ? input.trim() : ""
      const value = Number(text)
      const lowerBound = custom ? 1 : minimum
      if (/^\d+$/.test(text) && Number.isSafeInteger(value) && value >= lowerBound) return value
      toast(`${title}: enter ${lowerBound ? "a positive integer" : "a non-negative integer"}.`, "error")
      return current
    }

    async function showMatches(preview, options) {
      if (!preview.candidates.length) return toast("No matching sessions.")
      if (typeof context.ui.dialog.show !== "function" || typeof context.ui.dialog.clear !== "function") {
        return toast("Cannot open matches: the dialog API is unavailable.", "error")
      }
      // The TUI supplies its JSX runtime. Load it only for the custom view so
      // direct cleanup and framework-free tests do not need to resolve it.
      const { jsx } = await import("@opentui/solid/jsx-runtime")
      if (disposed) return
      function h(type, props, ...children) {
        // All props are static. In particular, ref must remain a callback.
        return jsx(type, { ...props, children: children.length === 1 ? children[0] : children })
      }

      const rows = matchRows(preview.candidates, preview.now)
      const theme = context.theme
      const base = theme?.text?.base
      const muted = theme?.text?.muted
      const accent = theme?.hue?.accent?.[200] ?? base
      const height = safe(() => context.renderer?.height)
      const terminalHeight = Number.isFinite(height) && height > 0 ? height : 40
      const pageRows = Math.min(rows.length + 4, Math.max(8, Math.floor(terminalHeight * 0.6)))
      const text = (value, color, props = {}) => h("text", {
        height: 1, wrapMode: "none", truncate: true, ...props,
        ...(color == null ? {} : { style: { fg: color } }),
      }, value)
      const columns = (row, heading = false) => h("box", { flexDirection: "row", gap: 1, height: 1, paddingRight: 2 },
        text(row.title, heading ? accent : base, { flexGrow: 1, flexShrink: 1, minWidth: 0 }),
        text(row.workspace, heading ? accent : muted, { width: 40, flexShrink: 1 }),
        text(row.visited, heading ? accent : muted, { width: 10, flexShrink: 0 }),
        text(row.modified, heading ? accent : muted, { width: 10, flexShrink: 0 }),
      )

      return new Promise((resolve, reject) => {
        let scroller
        let disposeLayer
        let closed = false
        let fallback = false
        let resolveOnce = resolve
        const complete = () => {
          const resolveView = resolveOnce
          resolveOnce = undefined
          resolveView?.(fallback ? { fallback: true } : undefined)
        }
        const finish = (clear, settle = complete) => {
          if (closed) return
          closed = true
          if (closeMatches === close) closeMatches = undefined
          safe(() => disposeLayer?.())
          if (clear) safe(() => context.ui.dialog.clear())
          settle()
        }
        const close = () => finish(true)
        // The host has already cleared the view when it calls onDismiss.
        const onDismiss = () => finish(false)
        closeMatches = close
        const scroll = (rows) => safe(() => scroller?.scrollBy(rows))
        const view = () => {
          if (closed) return
          disposeLayer ??= context.keymap.layer(() => ({
            mode: "global", priority: 20, bindings: [],
            commands: [
              ["up", "Scroll up", () => scroll(-1)], ["k", "Scroll up", () => scroll(-1)],
              ["down", "Scroll down", () => scroll(1)], ["j", "Scroll down", () => scroll(1)],
              ["pageup", "Page up", () => scroll(-pageRows)], ["pagedown", "Page down", () => scroll(pageRows)],
              ["home", "Scroll to top", () => safe(() => { scroller.scrollTop = 0 })],
              ["end", "Scroll to bottom", () => safe(() => { scroller.scrollTop = scroller.scrollHeight })],
              ["escape", "Back to settings", close],
            ].map(([bind, title, run]) => ({ id: `clean-old-sessions.matches.${bind}`, bind, title, run })),
          }))
          return h("box", { flexDirection: "column", paddingLeft: 1, paddingRight: 1 },
            text(`Matching sessions (${rows.length})`, accent),
            text(`older than ${options.days} days - cutoff ${utcDate(preview.cutoff)} UTC`, accent),
            columns({ title: "Title", workspace: "Workspace", visited: "Visited", modified: "Modified" }, true),
            h("scrollbox", {
              ref: (ref) => { scroller = ref }, height: pageRows, scrollX: false,
              contentOptions: { minHeight: 0, flexDirection: "column" },
              horizontalScrollbarOptions: { visible: false },
            }, rows.map((row) => columns(row))),
            text("esc back | up/down or j/k scroll | pageup/pagedown page | home/end ends", muted),
          )
        }
        try {
          try {
            context.ui.dialog.show(view, onDismiss)
          } catch {
            if (!closed) {
              fallback = true
              context.ui.dialog.show(view)
            }
          }
          if (!closed) safe(() => context.ui.dialog.set?.({ size: "xlarge", centered: true }))
          // Without a host dismissal callback, leave the view open but release the command.
          if (fallback) complete()
        } catch (error) {
          finish(false, () => reject(error))
        }
      })
    }

    async function openMenu(options) {
      if (typeof context.ui?.dialog?.select !== "function" || typeof context.ui?.dialog?.prompt !== "function") {
        return toast("Cannot open cleanup settings: the select or prompt API is unavailable.", "error")
      }
      while (!disposed) {
        const preview = await scan(options)
        if (disposed) return
        const n = preview.candidates.length
        const picked = await context.ui.dialog.select({
          title: "Clean old sessions", hint: MENU_HINT,
          options: [
            { title: `Days: ${options.days}`, value: "days" },
            { title: `Minimum candidates: ${options.minCandidates}`, value: "minCandidates" },
            ...PROTECTIONS.map(([value, title]) => ({ title: `${title}: ${options[value] ? "on" : "off"}`, value })),
            { title: `Show matches (${n})`, value: "matches" },
            { title: `Delete ${n} session(s)...`, value: "delete" },
            { title: "Close", value: "close" },
          ],
        })
        const choice = picked?.value ?? picked
        if (choice == null || choice === "close" || disposed) return
        if (choice === "days") {
          const days = await chooseNumber("Days", options.days, DAY_PRESETS, 1)
          if (days === null) return
          updateOption(options, "days", days)
        } else if (choice === "minCandidates") {
          const minCandidates = await chooseNumber("Minimum candidates", options.minCandidates, MINIMUM_PRESETS, 0)
          if (minCandidates === null) return
          updateOption(options, "minCandidates", minCandidates)
        } else if (PROTECTIONS.some(([key]) => key === choice)) {
          updateOption(options, choice, !options[choice])
        } else if (choice === "matches") {
          const result = await showMatches(preview, options)
          if (result?.fallback) return
        } else if (choice === "delete") {
          if (n < options.minCandidates) {
            minimumToast(n, options.minCandidates)
            continue
          }
          return deleteFlow(options, preview)
        } else {
          return
        }
      }
    }

    function updateOption(options, key, value) {
      if (options[key] === value) return
      options[key] = value
      const saved = saveOptionsFile(options)
      if (saved) Object.assign(options, saved)
      else toast("Using the new settings for this run, but saving defaults failed.", "warning")
    }

    async function run(input) {
      if (disposed) return
      if (running) return toast("A cleanup is already in progress.", "warning")
      running = true
      try {
        const options = normalizeOptions({ ...(context.options ?? {}), ...readOptionsFile() })
        if (!options.enabled) return toast("clean-old-sessions is disabled")
        const raw = typeof input === "string" ? input.trim() : ""
        const { days, dryRun, error } = parseRunArgs(raw, options)
        if (error) return toast(error, "error")
        if (!raw) await openMenu(options)
        else await deleteFlow({ ...options, days, dryRun })
      } catch (error) {
        toast(`Cleanup failed: ${error?.message ?? error}`, "error")
      } finally {
        running = false
      }
    }

    cleanups.push(context.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "clean-old-sessions.run",
        title: "Clean old sessions",
        group: "Session",
        palette: true,
        slash: { name: "clean-old-sessions", arguments: true },
        run,
      }],
      bindings: [],
    })))

    return () => {
      disposed = true
      closeMatches?.()
      for (const cleanup of cleanups) safe(() => cleanup?.())
    }
  },
})
