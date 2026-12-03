// Pure storage helpers for sess-notes. No host objects and no frame imports:
// the TUI plugin and the tests share exactly this shape.
//
// Notes live inside the session's own metadata under `sessNotes`, so deleting
// the session row deletes the notes with it:
//
//   { "sessNotes": { "version": 1, "sessionID": "ses_...", "text": "...",
//                    "updated": 1760000000000 } }
//
// The stored `sessionID` binds the entry to the session that wrote it. A child
// session can inherit its parent's metadata, so an entry owned by another
// session is never treated as this session's note.
//
// Every helper is non-mutating: callers may keep the previous metadata object
// and compare it with the returned one.

/** Metadata key owned by this plugin. */
export const NOTES_KEY = "sessNotes";

/** Hard limits. The byte cap is measured on the UTF-8 encoding of `text`. */
export const NOTE_LIMITS = Object.freeze({ bytes: 32768, version: 1 });

function plainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Tolerate the V2 client wrapper ({data: Session.Info}) and a bare Info. */
function sessionInfo(session) {
  return session?.data?.id !== undefined ? session.data : session;
}

/**
 * The stored note entry for `sessionID` (or wrapper), or null. The entry must
 * carry the same `sessionID`; an unowned entry inherited from another session
 * is ignored. Invalid shapes are treated as "no notes" rather than throwing,
 * so a hand-edited or foreign metadata blob never breaks the editor.
 */
export function noteEntryFromSession(session, sessionID) {
  if (typeof sessionID !== "string" || sessionID === "") return null;
  const info = sessionInfo(session);
  if (!plainObject(info)) return null;
  const metadata = info.metadata;
  if (!plainObject(metadata)) return null;
  const entry = metadata[NOTES_KEY];
  if (!plainObject(entry) || typeof entry.text !== "string") return null;
  if (entry.sessionID !== sessionID) return null;
  return {
    version: Number.isFinite(entry.version) ? entry.version : null,
    sessionID,
    text: entry.text,
    updated: Number.isFinite(entry.updated) ? entry.updated : null,
  };
}

/** Safe extraction of the note text; missing, invalid or foreign data is "". */
export function notesFromSession(session, sessionID) {
  return noteEntryFromSession(session, sessionID)?.text ?? "";
}

/** UTF-8 byte length of the note text. Non-strings count as empty. */
export function noteBytes(text) {
  const value = typeof text === "string" ? text : "";
  if (typeof Buffer !== "undefined" && typeof Buffer.byteLength === "function") {
    return Buffer.byteLength(value, "utf8");
  }
  return new TextEncoder().encode(value).length;
}

/**
 * Clone `metadata`, then set or remove `sessNotes`.
 *
 * - Unknown keys (including falsy values) are preserved.
 * - Empty or whitespace-only text removes the key entirely; no empty object
 *   and no `text: ""` entry is left behind.
 * - `now` is injectable for tests; a non-finite value falls back to Date.now().
 * - `sessionID` is required and stored on the entry so a child session that
 *   inherits this metadata cannot claim the note as its own.
 * - The input object and its nested entries are never mutated.
 */
export function metadataWithNotes(metadata, text, now, sessionID) {
  const next = plainObject(metadata) ? { ...metadata } : {};
  const value = typeof text === "string" ? text : "";
  if (value.trim() === "") {
    delete next[NOTES_KEY];
    return next;
  }
  next[NOTES_KEY] = {
    version: NOTE_LIMITS.version,
    sessionID,
    text: value,
    updated: Number.isFinite(now) ? now : Date.now(),
  };
  return next;
}

/** Collapse display whitespace and clip to `max` characters with an ellipsis. */
export function truncateTitle(title, max = 56) {
  const limit = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 56;
  const text = String(title ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  if (text.length <= limit) return text;
  return limit === 1 ? "…" : `${text.slice(0, limit - 1)}…`;
}

/** A stable, single-line label for the dialog header. */
export function displaySessionLabel(session, max = 56) {
  const info = sessionInfo(session);
  const title = plainObject(info) ? info.title : "";
  const id = plainObject(info) ? info.id : "";
  return truncateTitle(title || id || "Session", max);
}
