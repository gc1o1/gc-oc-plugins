// Message-window paging for the activity list (plain module, no TUI/JSX).
//
// The host seeds its session message cache with only the newest page of a
// long session, so counting model requests from that page would restart
// `req N` at the page's start. listMessages() returns the newest page for
// display and, once per session (or again when the page has slid past the
// cached index), pages the whole history in to index its assistant messages.
//
// The index is supplied by the caller as a Map (sessionID -> entry) so it
// survives refreshes. An entry is a requestBaseIndex() result plus the
// window boundary it was captured at (`anchor` = the page's first id), so a
// later call can hand back only the captured window even after
// loadMore({ all: true }) has expanded the host cache.
// Paging is best effort: a missing or failing host API still returns the
// page, and an absent index only leaves request numbers page-relative.

import { requestBaseIndex } from "./activity-items.mjs"

/** A message's stable id across flat {id} and wrapped {info:{id}} shapes. */
function messageID(message) {
  const id = message?.id ?? message?.info?.id
  return id == null || id === "" ? null : String(id)
}

/**
 * The part of `messages` that the strip should draw for an indexed session:
 * from the captured window's first id to the newest message, so messages
 * appended since the first read are kept and the older pages behind it are
 * not. The caller only takes this path when the anchor is present; the
 * fallback keeps a defensive whole-page return.
 */
function visibleWindow(messages, entry) {
  if (entry?.anchor == null) return messages
  const at = messages.findIndex((message) => messageID(message) === entry.anchor)
  return at >= 0 ? messages.slice(at) : messages
}

/**
 * List one session's newest message window.
 *
 * `context` is the host context (`context.data.session.message` carries
 * `list`, optional `sync`, `more` and `loadMore`). `cache` is a Map owned by
 * the caller; it is filled with a requestBaseIndex() entry — extended with
 * the window anchor — the first time a session is read (best effort).
 *
 * Always returns only the newest window: the page read before paging is
 * snapshotted and returned, never the expanded cache that `loadMore({ all:
 * true })` leaves behind (a host may even expand the cached array in place).
 * A failing paging call is swallowed.
 */
export async function listMessages(context, sessionID, cache) {
  const message = context?.data?.session?.message
  const read = () => {
    const rows = message?.list?.(sessionID) ?? []
    return Array.isArray(rows) ? rows : []
  }
  let window = []
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await message?.sync?.(sessionID)
    } catch {}
    // Snapshot the page: the host may page older messages into this very
    // array in place, and the caller must get the window as it was before.
    // Message objects are shared (not copied) so live state keeps updating.
    window = read().slice()
    if (window.length > 0) break
  }
  if (window.length === 0) return window

  const entry = cache instanceof Map ? cache.get(sessionID) : undefined
  const anchor = entry?.anchor ?? null
  const firstID = messageID(window[0])
  // Re-page when there is no index yet, when the host page no longer holds
  // the captured window's anchor (it slid — or ids were rewritten), or when
  // the page's own first id is unknown to the index (new history to count).
  const anchorPresent = anchor != null && window.some((m) => messageID(m) === anchor)
  const firstKnown = entry != null && firstID != null && entry.ids.includes(firstID)
  if (!anchorPresent || !firstKnown) {
    try {
      // `more` is false when the cached page already is the whole session;
      // `loadMore({ all: true })` loops the remaining pages internally.
      if (message.more?.(sessionID)) {
        await message.loadMore?.(sessionID, { all: true })
      }
      const all = read()
      if (cache instanceof Map) {
        cache.set(sessionID, { ...requestBaseIndex(all.length > 0 ? all : window), anchor: firstID })
      }
    } catch {
      // best effort: no index leaves request numbers page-relative
      if (cache instanceof Map) cache.delete(sessionID)
    }
    return window
  }
  // The host cache may now hold the whole history (loadMore expanded it):
  // draw only the captured window, never the older pages behind it.
  return visibleWindow(window, entry)
}
