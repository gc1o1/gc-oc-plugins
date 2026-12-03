// Pure helpers for the full-screen digest panel.
//
// The digest is the whole view, so scrolling uses one row list and one footer.
// There is no split pane and no todo column.

import { cellWidth, truncateCells } from "./text-cells.mjs"

/** The one footer for the whole view: visible nesting depth, queued count and
 *  key hints. Keeping it in a single row avoids a second hint block at
 *  the end of the digest body. Scroll position is not text: the view draws a
 *  scrollbar beside the content. The footer degrades hints, never overflows:
 *  state is always shown and the m/esc hints survive longest. */
export function digestFooter(width, pendingEvents = 0, depth = 1) {
  const level = Math.max(1, Math.min(6, Math.floor(Number(depth) || 1)))
  const queued = Number(pendingEvents) > 0 ? `${Number(pendingEvents)} queued · ` : ""
  const status = `${queued}L${level}`
  const full = status +
    "  ·  ↑↓ scroll · 1-9 levels · m model · click expand · p/n task · l latest · g rebuild all · r retry · esc close"
  if (cellWidth(full) <= width) return full
  const medium = status + " · 1-9 lvl · m model · g rebuild · r retry · p/n task · l latest · esc close"
  if (cellWidth(medium) <= width) return medium
  const compact = status + " · 1-9 lvl · m · g · r · p/n · l · esc"
  if (cellWidth(compact) <= width) return compact
  const tiny = status + " · m · g · r · p/n · l · esc"
  if (cellWidth(tiny) <= width) return tiny
  const micro = status + " · m · g · p/n · esc"
  if (cellWidth(micro) <= width) return micro
  const minimal = status + " · m · esc"
  if (cellWidth(minimal) <= width) return minimal
  return truncateCells(status, width)
}

/** One cell per content row for the right-hand scrollbar. The thumb length is
 *  proportional to the visible page, its offset to the scroll position. When
 *  the outline fits, every cell is blank: no bar is drawn. */
export function scrollbarCells(start, page, total, colors) {
  const height = Math.max(1, Math.floor(Number(page) || 1))
  const count = Math.max(0, Math.floor(Number(total) || 0))
  const blank = Array.from({ length: height }, () => ({ text: " ", fg: colors?.muted }))
  if (count <= height) return blank
  const thumb = Math.max(1, Math.min(height, Math.round((height * height) / count)))
  const maxStart = count - height
  const raw = Math.max(0, Math.min(maxStart, Math.floor(Number(start) || 0)))
  const position = Math.round((raw / maxStart) * (height - thumb))
  for (let index = 0; index < height; index += 1) {
    blank[index] = index >= position && index < position + thumb
      ? { text: "\u2588", fg: colors?.accent }
      : { text: "\u2502", fg: colors?.muted }
  }
  return blank
}

/** One pane's scroll window at an offset. The page size is the full viewport
 *  height, so no rows are reserved outside the window: at the maximum offset
 *  the window ends exactly at the last row, even in a short terminal. */
export function paneWindow(rows, pageSize, offset = 0) {
  const list = Array.isArray(rows) ? rows : []
  const page = Math.max(1, Math.floor(Number(pageSize) || 1))
  const maxOffset = Math.max(0, list.length - page)
  const raw = Math.floor(Number(offset) || 0)
  const start = Math.max(0, Math.min(maxOffset, raw))
  return { page, maxOffset, start, rows: list.slice(start, start + page) }
}

/** Refresh the digest only while the open view is showing the latest task and
 *  the agent is still working on it. A pinned older task is finished by
 *  definition; polling it would only burn calls. */
export function shouldAutoRefresh(view) {
  return view?.running === true && view?.followingLatest === true
}

/** Steps the global nesting level, clamped to 1..9 to match the digit range.
 *  A non-finite depth falls back to level 1; a non-numeric delta means no
 *  change. Callers clear per-item overrides when the result differs. */
export function stepDepth(depth, delta) {
  const current = Math.max(1, Math.min(9, Math.floor(Number(depth) || 1)))
  const next = current + (Number(delta) || 0)
  return Math.max(1, Math.min(9, Math.floor(next)))
}
