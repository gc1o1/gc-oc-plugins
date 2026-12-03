// killring/shared.js — pure kill-ring logic for the killring TUI plugin.
//
// No OpenCode/OpenTUI imports: everything here operates on plain strings and
// plain objects so the whole ring model is unit-testable standalone
// (tests/killring-shared.test.mjs).  The TUI half (tui.js) owns all editor
// access and feeds these functions before/after snapshots.
//
// Model (Emacs kill-ring, trimmed to what a prompt needs):
//   - A "kill" is any deletion the user asked to remember.  Kills derived
//     from consecutive commands merge into ONE ring entry: forward kills
//     (region after point) append to it, backward kills (region before
//     point) prepend, so the merged text keeps reading order.
//   - The ring is small (RING_MAX entries), most recent first.
//   - "yank" inserts the most recent entry; "yank pop" replaces the text
//     just yanked with the next older entry, cycling.

export const RING_MAX = 10

// extractKill(before, after, cursor, direction) -> string
//
// Derives the killed text from before/after editor snapshots.  `cursor` is
// the caret offset BEFORE the deletion; `direction` is "forward" (region
// starts at the caret: kill-to-end-of-line) or "backward" (region ends at
// the caret: kill-to-start-of-line / kill-word-back).
//
// Snapshots instead of guessing the editor's line/word semantics: whatever
// deleteToLineEnd() and friends actually did, the removed region is exactly
// the length delta anchored at the caret.  Anything that does not reduce to
// one contiguous region at the caret (selection deletions, multi-region
// edits, editor surprises) fails the reconstruction and yields "" so the
// ring only ever holds clean kills.
export function extractKill(before, after, cursor, direction) {
  if (typeof before !== "string" || typeof after !== "string") return ""
  if (typeof cursor !== "number" || cursor < 0 || cursor > before.length) return ""
  const delta = before.length - after.length
  if (delta <= 0) return ""
  const start = direction === "backward" ? cursor - delta : cursor
  const end = start + delta
  if (start < 0 || end > before.length) return ""
  if (after !== before.slice(0, start) + before.slice(end)) return ""
  return before.slice(start, end)
}

// isConsecutive(lastKill, before, cursor) -> boolean
//
// True when the editor is exactly where the previous kill left it: same
// text, caret at the kill point.  Any typing, yank, or cursor move in
// between changes either value and starts a fresh ring entry.  (applyKill
// records `lastKill` = { text, cursor } after every kill.)
export function isConsecutive(lastKill, before, cursor) {
  return !!lastKill && lastKill.text === before && lastKill.cursor === cursor
}

// applyKill(state, before, after, cursorBefore, cursorAfter, direction) -> string
//
// One kill transaction: derives the killed text from the snapshots, records
// it in the ring (merging with the previous kill when the run is
// consecutive), and maintains `state.lastKill`.  Returns the recorded text,
// "" when nothing usable was killed.  An empty or un-reconstructable kill
// CLEARS `lastKill`: it breaks the consecutive run, so the next kill starts
// a fresh entry instead of merging into a stale one.
export function applyKill(state, before, after, cursorBefore, cursorAfter, direction) {
  const killed = extractKill(before, after, cursorBefore, direction)
  const consecutive = isConsecutive(state.lastKill, before, cursorBefore)
  state.lastYank = null // a kill ends a yank-pop run
  if (!killed) {
    state.lastKill = null
    return ""
  }
  pushKill(state, killed, direction, consecutive)
  state.lastKill = { text: after, cursor: cursorAfter }
  return killed
}

// pushKill(state, text, direction, consecutive, max?) -> boolean
//
// Mutates `state` ({ entries: string[] }): merges into the top entry when
// `consecutive`, otherwise pushes a new one.  Backward kills prepend, forward
// kills append.  The ring is trimmed to `max` (default RING_MAX).  Returns
// false for an empty kill (nothing recorded).
export function pushKill(state, text, direction, consecutive = false, max = RING_MAX) {
  if (!text) return false
  if (consecutive && state.entries.length > 0) {
    state.entries[0] = direction === "backward" ? text + state.entries[0] : state.entries[0] + text
  } else {
    state.entries.unshift(text)
    while (state.entries.length > max) state.entries.pop()
  }
  return true
}

// peekYank(state) -> { text, index } | null — the most recent kill.
export function peekYank(state) {
  return state.entries.length > 0 ? { text: state.entries[0], index: 0 } : null
}

// peekYankPop(state, lastIndex) -> { text, index } | null
//
// The next older entry after the one at `lastIndex`, cycling back to the
// newest through the oldest.  Null when there is nothing to cycle to.
export function peekYankPop(state, lastIndex) {
  if (typeof lastIndex !== "number" || lastIndex < 0) return null
  if (state.entries.length < 2) return null
  const index = (lastIndex + 1) % state.entries.length
  return { text: state.entries[index], index }
}
