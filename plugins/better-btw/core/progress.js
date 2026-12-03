"use strict";

import { clipText, oneLine } from "./text.js";

/** Budget for one-line completion toast previews. */
export const NOTICE_PREVIEW_BYTES = 160;

/** Strict finite-number predicate shared by every helper. */
function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

/** Format an elapsed duration in ms as "Ns" or "Mm SSs". Returns null for invalid input. */
export function formatElapsed(ms) {
  if (!isFiniteNumber(ms) || ms < 0) return null;
  const total = Math.floor(ms / 1000);
  if (total < 60) return `${total}s`;
  return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, "0")}s`;
}

/** Format a duration in ms: one decimal second under a minute, then minutes/seconds. Null for invalid input. */
export function formatDuration(ms) {
  if (!isFiniteNumber(ms) || ms < 0) return null;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const total = Math.floor(ms / 1000);
  return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, "0")}s`;
}

/**
 * Short status line for a turn. Returns null for anything that is not an
 * active (queued/asking) turn.
 */
export function turnStatus(turn, now, stopping = false) {
  if (turn === null || typeof turn !== "object") return null;
  if (turn.status !== "queued" && turn.status !== "asking") return null;
  if (turn.status === "queued") return "Queued…";
  if (stopping === true) return "Stopping…";
  if (isFiniteNumber(turn.startedAt) && isFiniteNumber(now)) {
    return `Thinking… ${formatElapsed(Math.max(0, now - turn.startedAt))}`;
  }
  return "Thinking…";
}

/** Duration of a completed turn, or null unless both timestamps are finite and ordered. */
export function turnDuration(turn) {
  if (turn === null || typeof turn !== "object") return null;
  if (!isFiniteNumber(turn.startedAt) || !isFiniteNumber(turn.completedAt)) return null;
  if (turn.completedAt < turn.startedAt) return null;
  return formatDuration(turn.completedAt - turn.startedAt);
}

/** Compact "N tokens · $0.0000" style label, or null when neither figure is finite. */
export function usageLabel(turn) {
  if (turn === null || typeof turn !== "object") return null;
  const usage = turn.usage;
  if (usage === null || typeof usage !== "object" || Array.isArray(usage)) return null;
  const parts = [];
  if (isFiniteNumber(usage.tokens)) parts.push(`${usage.tokens} tokens`);
  if (isFiniteNumber(usage.cost)) parts.push(`$${usage.cost.toFixed(4)}`);
  if (parts.length === 0) return null;
  return parts.join(" · ");
}

/** "2m 05s · 120 tokens · $0.0200"-style metadata line, or null when both parts are null. */
export function replyMeta(turn) {
  const parts = [turnDuration(turn), usageLabel(turn)].filter((part) => part !== null);
  if (parts.length === 0) return null;
  return parts.join(" · ");
}

/** "Aside" or "Aside · <meta>". */
export function replyLabel(turn) {
  const meta = replyMeta(turn);
  return meta === null ? "Aside" : `Aside · ${meta}`;
}

/** Build the completion/failure toast for a turn, or null when the session/panel/turn is not eligible. */
export function completionNotice({ type, card, turn, activeSessionID, openSessionIDs } = {}) {
  if (type !== "turn_completed" && type !== "turn_failed") return null;
  if (card === null || typeof card !== "object") return null;
  if (card.mode !== "session") return null;
  if (typeof card.scope !== "object" || card.scope === null) return null;
  if (typeof card.scope.sessionID !== "string" || card.scope.sessionID.length === 0) return null;
  if (card.scope.sessionID !== activeSessionID) return null;
  if (openSessionIDs !== null && typeof openSessionIDs === "object"
      && typeof openSessionIDs.has === "function"
      && openSessionIDs.has(card.scope.sessionID)) return null;
  if (turn === null || typeof turn !== "object") return null;
  const expected = type === "turn_completed" ? "ready" : "failed";
  if (turn.status !== expected) return null;

  let raw;
  if (type === "turn_completed") {
    raw = typeof turn.answer === "string" ? turn.answer : "";
  } else {
    const error = turn.error;
    raw = error !== null && typeof error === "object" && typeof error.message === "string"
      ? error.message
      : "The request failed.";
  }
  const message = oneLine(clipText(raw, NOTICE_PREVIEW_BYTES, "…").text);
  const fallback = type === "turn_completed" ? "The aside finished." : "The request failed.";
  return { variant: type === "turn_completed" ? "success" : "error", message: message || fallback };
}
