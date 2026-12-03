// canvas/marks.js — bulk-delete marks for the TUI canvas list. A mark is pure
// view state: it names a row the user ticked with `d`/`space`, and `x` expunges
// every marked canvas behind one confirmation. Nothing here touches the
// filesystem or a scene; the functions are dependency-free so the list logic
// can be unit-tested without a terminal. Every helper returns a new Set and
// leaves its argument untouched, because the TUI keeps the set in a signal and
// stale in-place mutation would not notify it.

export const MARK_LIMIT = 6;

function nameOf(row) {
  return typeof row === "string" ? row : row?.name;
}

export function isMarked(marked, name) {
  return Boolean(name) && Boolean(marked?.has?.(name));
}

// Add or remove one name. A blank name is ignored, so a missing row is a no-op.
export function toggleMark(marked, name) {
  const next = new Set(marked ?? []);
  const key = nameOf(name);
  if (!key) return next;
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

// Keep only marks whose canvas still exists, preserving mark order. `rows` is
// the canvas list: objects with a `name` field, or plain name strings.
export function pruneMarks(marked, rows) {
  const alive = new Set();
  for (const row of rows ?? []) {
    const name = nameOf(row);
    if (name) alive.add(name);
  }
  const next = new Set();
  for (const name of marked ?? []) {
    if (alive.has(name)) next.add(name);
  }
  return next;
}

export function clearMarks() {
  return new Set();
}

// Names for the confirm dialog. With `rows`, follow the visible list order so
// the message matches the screen; without it, keep insertion (marking) order.
export function markedNames(marked, rows = null) {
  if (!rows) {
    return [...(marked ?? [])].filter((name) => typeof name === "string" && name);
  }
  const out = [];
  for (const row of rows) {
    const name = nameOf(row);
    if (name && marked?.has?.(name)) out.push(name);
  }
  return out;
}

// One-line, quoted, comma-separated list for a dialog message, capped so a
// large selection cannot push the message past the dialog. ASCII only.
export function markedSummary(names, limit = MARK_LIMIT) {
  const list = (names ?? []).filter((name) => typeof name === "string" && name);
  const cap = Math.max(1, Number(limit) || MARK_LIMIT);
  const shown = list.slice(0, cap).map((name) => `"${name}"`).join(", ");
  const rest = list.length - Math.min(list.length, cap);
  return rest > 0 ? `${shown} +${rest} more` : shown;
}
