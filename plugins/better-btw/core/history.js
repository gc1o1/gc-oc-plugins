// history.js - pure helpers for navigating the aside threads of one scope.
//
// Cards are kept oldest first. Navigation is bounded and never wraps:
// a step of +1 moves toward older threads (index 0), a step of -1 moves
// toward newer threads (the end of the list). Any other delta is rejected.
// A missing or stale viewed id falls back to the newest thread.

import { sameScope } from "./store.js";

export function sessionCards(cards, scope) {
  if (!Array.isArray(cards)) return [];
  return cards.filter(
    (card) => card !== null
      && typeof card === "object"
      && card.mode === "session"
      && sameScope(card.scope, scope),
  );
}

export function viewedSessionCard(cards, scope, viewedID) {
  const list = sessionCards(cards, scope);
  if (list.length === 0) return null;
  const match = list.find((card) => card.id === viewedID);
  return match ?? list[list.length - 1];
}

export function stepSessionCard(cards, scope, viewedID, delta) {
  if (delta !== 1 && delta !== -1) return null;
  const list = sessionCards(cards, scope);
  if (list.length === 0) return null;
  let index = list.findIndex((card) => card.id === viewedID);
  if (index < 0) index = list.length - 1;
  // +1 walks toward older cards at index 0; -1 walks toward newer cards.
  const target = index - delta;
  if (target < 0 || target >= list.length) return null;
  return list[target];
}
