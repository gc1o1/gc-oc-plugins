// Pure row builder for the full-screen task digest.
//
// The TUI maps theme colors once and passes them in; this module has no
// OpenCode or Solid imports, so tests can assert the visible states without a
// host. There is no todo list in this view: the digest is the whole panel.

import { digestOutlineRows, digestStatusText } from "./digest-data.mjs"
import { cellWidth, truncateCells, wrapCells } from "./text-cells.mjs"

export function buildDigestRows(view, width, colors, configuredModel, disabled = false, depth = 1, overrides = null) {
  const rows = []
  const maxLevel = Math.max(0, (Number(depth) || 1) - 1)
  const add = (text, fg) => rows.push({ text, fg })
  const wrap = (text, fg, indent = "") => {
    for (const line of wrapCells(text, Math.max(8, width - indent.length))) add(`${indent}${line}`, fg)
  }
  const toneColor = (tone) =>
    tone === "error" ? colors.red : tone === "warning" ? colors.yellow : colors.muted

  if (disabled) {
    add("Digest disabled", colors.accent)
    wrap("digestEnabled is false in the plugin options.", colors.muted)
    return rows
  }

  const total = Number(view?.total) || 0
  const position = Number(view?.position) || 0
  const entry = view?.entry
  const hasText = Boolean(entry?.text)
  // A pending update is transient. On its own row it would push the outline
  // down and pull it back on every call, so ride it on the header or the
  // navigation line instead.
  const transient = entry?.pending && hasText ? "updating outline\u2026" : ""
  const model = String(entry?.model || configuredModel || "default model")
  // Session idleness does not prove success: the agent may have stopped or
  // been interrupted. Only the latest task inherits the session status.
  const taskStatus = view?.shownKey && position === total ? (view?.running ? "working" : "idle") : ""
  const baseHeader = total
    ? `Digest \u00b7 ${taskStatus ? `${taskStatus} \u00b7 ` : ""}task ${position}/${total} \u00b7 ${model}`
    : `Digest \u00b7 ${model}`
  const header = transient && total <= 1 ? `${baseHeader} \u00b7 ${transient}` : baseHeader
  add(truncateCells(header, width), colors.accent)

  if (!view?.shownKey) {
    add("No task yet \u00b7 submit a prompt to start a task outline.", colors.muted)
    wrap("Each user prompt starts a new task.", colors.muted)
    return rows
  }

  const goal = entry?.goal || view?.tasks?.[view?.index]?.goal || ""
  if (goal) wrap(`\u25b6 ${goal}`, colors.purple)
  if (total > 1) {
    const navigation = view.followingLatest ? "following latest" : "pinned older task"
    add(truncateCells(transient ? `${navigation} \u00b7 ${transient}` : navigation, width), colors.muted)
  }

  if (entry?.resetReason) {
    wrap(`Outline reset \u00b7 ${entry.resetReason}`, colors.muted)
  }

  if (entry?.rebuilding) {
    wrap("Rebuilding from scratch" + (entry.text ? " · showing previous outline" : "") + " · r retries.", colors.yellow)
  }

  const waiting = !hasText && !entry?.pending && !entry?.error && (entry?.totalEvents ?? 0) === 0
  const queued = !hasText && !entry?.pending && !entry?.error && (entry?.pendingEvents ?? 0) > 0
  if (waiting) {
    add("Waiting for activity in this task\u2026", colors.muted)
  } else if (queued) {
    add("Outline queued\u2026", colors.yellow)
  } else {
    const status = entry?.rebuilding && !entry.pending && !entry.error && !entry.limitReached
      ? { text: "rebuild queued…", tone: "warning" }
      : digestStatusText(entry, { running: view?.running === true, hideCurrent: true })
    // The pending note already appeared next to the header or navigation
    // line; keeping it out of the body is what prevents the outline shift.
    if (status.text && status.text !== transient) wrap(status.text, toneColor(status.tone))
    if (hasText && entry?.truncated) {
      wrap("Previous outline kept \u00b7 the truncated batch stays queued \u00b7 r retries.", colors.yellow)
    } else if (hasText && entry?.error) {
      wrap("Showing the previous outline \u00b7 r retries.", colors.muted)
    } else if (entry?.noModel) {
      wrap("Set digestModel in the plugin options or a default model, then press r.", colors.muted)
    } else if (entry?.truncated) {
      wrap("The model reply was truncated \u00b7 its events stay queued \u00b7 r retries.", colors.yellow)
    } else if (entry?.failed) {
      wrap("r retries \u00b7 check the model and provider settings if it keeps failing.", colors.muted)
    } else if (entry?.limitReached) {
      wrap("Press r to reset this task's update budget.", colors.muted)
    }
  }

  if (hasText) {
    // One empty row separates the header/status block from the result, so the
    // outline reads as content rather than another status line.
    add("", colors.muted)
    for (const row of digestOutlineRows(entry.text, Math.max(8, width - 4), {
      maxLevel,
      prefix: view?.shownKey ?? "",
      expanded: overrides?.expanded,
      collapsed: overrides?.collapsed,
    })) {
      rows.push({
        text: `  ${row.text}`,
        fg: colors.base,
        nodeKey: row.nodeKey,
        hasChildren: row.hasChildren === true,
        childrenVisible: row.childrenVisible === true,
      })
    }
  }
  return rows
}
