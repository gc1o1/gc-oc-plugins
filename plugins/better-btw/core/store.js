import { randomUUID } from "node:crypto";
import { clipText, titleFromQuestion } from "./text.js";

/**
 * Hard local retention ceilings. They are memory bounds, not token estimates:
 * a 20-card margin, 100 turns per card and 64 KiB of retained answer text per
 * turn. The turn cap is deliberately high: one continuous thread has no
 * "new thread" action, so it must stay usable for a long dialogue.
 */
export const STORE_LIMITS = Object.freeze({
  cards: 20,
  turns: 100,
  answerBytes: 65536,
});

/**
 * Scope identity is exactly the connection epoch, project and session. All
 * other scope fields (session creation time, location, display labels) are
 * metadata and must never make two cards share a margin by accident.
 */
export function sameScope(a, b) {
  if (a === null || b === null) return false;
  if (typeof a !== "object" || typeof b !== "object") return false;
  return a.connection === b.connection
    && a.projectID === b.projectID
    && a.sessionID === b.sessionID;
}

/** Collision-safe local id. `prefix` is cosmetic. */
export function createStoreId(prefix) {
  const id = randomUUID();
  return typeof prefix === "string" && prefix ? `${prefix}_${id}` : id;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneJson(value) {
  if (value === undefined) return null;
  try {
    return structuredClone(value);
  } catch {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch {
      return null;
    }
  }
}

function freezeDeep(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) freezeDeep(value[key]);
  return value;
}

/** JSON-safe, immutable copy of caller-owned display data. */
function frozenJson(value) {
  if (value === null || value === undefined) return null;
  return freezeDeep(cloneJson(value));
}

function frozenCard(card) {
  Object.freeze(card.turns);
  return Object.freeze(card);
}

function failed(code, message) {
  return { ok: false, code, error: { code, message } };
}

function cleanError(error) {
  if (!isPlainObject(error)) {
    return { code: "unknown", message: "The request failed." };
  }
  const code = typeof error.code === "string" && error.code ? error.code : "unknown";
  let message = typeof error.message === "string" && error.message
    ? error.message
    : "The request failed.";
  const chars = Array.from(message);
  if (chars.length > 500) message = `${chars.slice(0, 499).join("")}…`;
  return { code, message };
}

/**
 * In-memory margin state. Every card and turn is immutable once published:
 * mutations replace the record, so a reader can hold a card reference, compare
 * it with a fresh read, and never be surprised by a late answer rewriting the
 * object it already rendered. Cards are JSON-serializable; runtime-only data
 * (AbortControllers, timers, promises) belongs to the controller.
 */
export class MarginStore {
  #cards = [];
  #selectedID = null;
  #subscribers = new Set();
  #now;
  #id;

  /**
   * `now` and `id` are injectable for deterministic tests. Neither is exposed
   * through a card, so records stay JSON-serializable.
   */
  constructor({ now = Date.now, id = createStoreId } = {}) {
    this.#now = typeof now === "function" ? now : Date.now;
    this.#id = typeof id === "function" ? id : createStoreId;
  }

  /** Cards in creation order. Records are frozen; the array is a copy. */
  get cards() {
    return this.#cards.slice();
  }

  get selectedID() {
    return this.#selectedID;
  }

  cardsFor(scope) {
    return this.#cards.filter((card) => sameScope(card.scope, scope));
  }

  getCard(id) {
    return this.#cards.find((card) => card.id === id) ?? null;
  }

  /**
   * Subscribe to state changes. The callback receives a small frozen event
   * (`type`, `cardID`, `turnID`) and should re-read the store. Exceptions in a
   * subscriber never block a mutation or another subscriber.
   */
  subscribe(fn) {
    if (typeof fn !== "function") throw new TypeError("subscribe(fn) needs a function");
    this.#subscribers.add(fn);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.#subscribers.delete(fn);
    };
  }

  // ---------------------------------------------------------------- cards

  createCard({ question, scope, packet, mode, model, style } = {}) {
    const trimmed = typeof question === "string" ? question.trim() : "";
    if (!trimmed) return failed("empty_question", "Enter a question to ask.");

    let recycledID = null;
    if (this.#cards.length >= STORE_LIMITS.cards) {
      const victim = this.#recycleCandidate();
      if (!victim) {
        return failed(
          "card_limit",
          "Too many side conversations. Start a new one.",
        );
      }
      this.#removeInternal(victim.id);
      recycledID = victim.id;
    }

    const selectNew = this.#selectedID === null;
    const card = frozenCard({
      id: String(this.#id("card")),
      scope: frozenJson(scope),
      mode: mode === "live" || mode === "session" ? mode : "frozen",
      question: trimmed,
      title: titleFromQuestion(trimmed),
      packet: frozenJson(packet),
      model: frozenJson(model),
      style: mode === "session"
        ? (typeof style === "string" && style ? style : null)
        : (typeof style === "string" && style ? style : "direct"),
      createdAt: this.#now(),
      turns: [],
      draft: "",
      selected: selectNew,
      viewedAt: null,
      comparedTo: null,
    });
    this.#cards.push(card);
    if (selectNew) this.#selectedID = card.id;
    this.#notify("card_created", { cardID: card.id, recycledID });
    return { ok: true, card };
  }

  /** Exactly one card is selected; an unknown id is a no-op. */
  select(id) {
    const target = this.getCard(id);
    if (!target) return false;
    let changed = target.selected !== true;
    const cards = this.#cards.map((card) => {
      const selected = card.id === id;
      if (card.selected === selected) return card;
      changed = true;
      return Object.freeze({ ...card, selected });
    });
    this.#cards = cards;
    this.#selectedID = id;
    if (changed) this.#notify("card_selected", { cardID: id });
    return true;
  }

  /** Record that the reader looked at this card; viewing also selects it. */
  markViewed(id) {
    const card = this.getCard(id);
    if (!card) return false;
    const viewed = Object.freeze({ ...card, viewedAt: this.#now(), selected: true });
    this.#cards = this.#cards.map((item) => {
      if (item.id === id) return viewed;
      return item.selected ? Object.freeze({ ...item, selected: false }) : item;
    });
    this.#selectedID = id;
    this.#notify("card_viewed", { cardID: id });
    return true;
  }

  /**
   * Marking read is explicit and turn-scoped. Without a turn id every unread
   * turn on the card is marked; with one, only that turn changes. Ready-ness
   * and seen-ness stay independent: this never changes a turn's status.
   */
  markRead(cardID, turnID) {
    const card = this.getCard(cardID);
    if (!card) return false;
    const scoped = turnID !== undefined && turnID !== null;
    if (scoped && !card.turns.some((turn) => turn.id === turnID)) return false;

    let changed = false;
    const turns = card.turns.map((turn) => {
      if (scoped && turn.id !== turnID) return turn;
      if (!turn.unread) return turn;
      changed = true;
      return Object.freeze({ ...turn, unread: false });
    });
    if (!changed) return true;

    this.#replaceCard(Object.freeze({ ...card, turns: Object.freeze(turns) }));
    this.#notify("turn_read", { cardID, turnID: scoped ? turnID : null });
    return true;
  }

  markAllRead(cardID) {
    return this.markRead(cardID);
  }

  setDraft(cardID, text) {
    const card = this.getCard(cardID);
    if (!card) return false;
    const draft = typeof text === "string" ? text : String(text ?? "");
    if (draft === card.draft) return true;
    this.#replaceCard(Object.freeze({ ...card, draft }));
    this.#notify("draft_changed", { cardID });
    return true;
  }

  setComparedTo(cardID, otherID) {
    const card = this.getCard(cardID);
    if (!card) return false;
    if (otherID !== null && otherID !== undefined && typeof otherID !== "string") return false;
    const comparedTo = otherID ?? null;
    if (comparedTo === card.comparedTo) return true;
    this.#replaceCard(Object.freeze({ ...card, comparedTo }));
    this.#notify("compare_changed", { cardID });
    return true;
  }

  removeCard(id) {
    const removed = this.#removeInternal(id);
    if (!removed) return false;
    this.#notify("card_removed", { cardID: id });
    return true;
  }

  /** Drop every card whose scope identity matches; returns how many went. */
  clearScope(scope) {
    const keep = [];
    const removed = [];
    for (const card of this.#cards) {
      if (sameScope(card.scope, scope)) removed.push(card);
      else keep.push(card);
    }
    if (removed.length === 0) return 0;
    this.#cards = keep;
    if (removed.some((card) => card.id === this.#selectedID)) this.#selectedID = null;
    this.#notify("scope_cleared", { removed: removed.map((card) => card.id) });
    return removed.length;
  }

  // ---------------------------------------------------------------- turns

  addTurn(cardID, { question, request, style } = {}) {
    const card = this.getCard(cardID);
    if (!card) return failed("not_found", "That aside is no longer in the margin.");
    if (card.turns.length >= STORE_LIMITS.turns) {
      return failed(
        "turn_limit",
        `This side conversation has reached its ${STORE_LIMITS.turns}-turn limit.`,
      );
    }
    const trimmed = typeof question === "string" ? question.trim() : "";
    const turn = Object.freeze({
      id: String(this.#id("turn")),
      question: trimmed,
      request: typeof request === "string" ? request : "",
      style: typeof style === "string" && style ? style : null,
      status: "queued",
      attemptID: null,
      startedAt: null,
      completedAt: null,
      answer: "",
      answerClipped: false,
      error: null,
      usage: null,
      unread: false,
    });
    this.#replaceCard(
      Object.freeze({ ...card, turns: Object.freeze([...card.turns, turn]) }),
    );
    this.#notify("turn_added", { cardID, turnID: turn.id });
    return { ok: true, turn };
  }

  beginTurn(cardID, turnID, attemptID) {
    return this.#updateTurn(cardID, turnID, "turn_started", (turn) => {
      if (turn.status !== "queued") return null;
      // A retried turn is given its attempt id while it waits, so a late
      // completion from the previous attempt can never match.
      if (turn.attemptID !== null && turn.attemptID !== attemptID) return null;
      return {
        ...turn,
        status: "asking",
        attemptID: attemptID ?? null,
        startedAt: this.#now(),
        error: null,
      };
    });
  }

  completeTurn(cardID, turnID, attemptID, { text, usage } = {}) {
    return this.#updateTurn(cardID, turnID, "turn_completed", (turn) => {
      if (turn.attemptID !== attemptID || turn.status !== "asking") return null;
      const clipped = clipText(typeof text === "string" ? text : "", STORE_LIMITS.answerBytes);
      return {
        ...turn,
        status: "ready",
        completedAt: this.#now(),
        answer: clipped.text,
        answerClipped: clipped.clipped,
        error: null,
        usage: usage === null || usage === undefined ? null : frozenJson(usage),
        unread: true,
      };
    });
  }

  /**
   * The attempt guard applies to every terminal transition, including errors
   * and cancellation. A stale attempt returning late is a no-op.
   */
  failTurn(cardID, turnID, attemptID, error) {
    return this.#updateTurn(cardID, turnID, "turn_failed", (turn) => {
      if (turn.attemptID !== attemptID || turn.status !== "asking") return null;
      return {
        ...turn,
        status: "failed",
        completedAt: this.#now(),
        error: cleanError(error),
        unread: false,
      };
    });
  }

  cancelTurn(cardID, turnID, attemptID) {
    return this.#updateTurn(cardID, turnID, "turn_cancelled", (turn) => {
      if (turn.attemptID !== attemptID) return null;
      if (turn.status !== "queued" && turn.status !== "asking") return null;
      return {
        ...turn,
        status: "cancelled",
        completedAt: this.#now(),
        error: null,
        unread: false,
      };
    });
  }

  /**
   * Requeue a failed or cancelled turn without touching its stored request.
   * The new attempt id is written immediately so the previous attempt's late
   * failure cannot pass the guard.
   */
  retryTurn(cardID, turnID, attemptID) {
    return this.#updateTurn(cardID, turnID, "turn_retried", (turn) => {
      if (turn.status !== "failed" && turn.status !== "cancelled") return null;
      return {
        ...turn,
        status: "queued",
        attemptID: attemptID ?? null,
        startedAt: null,
        completedAt: null,
        answer: "",
        answerClipped: false,
        error: null,
        usage: null,
        unread: false,
      };
    });
  }

  // ------------------------------------------------------------- internals

  #updateTurn(cardID, turnID, type, update) {
    const card = this.getCard(cardID);
    if (!card) return false;
    const index = card.turns.findIndex((turn) => turn.id === turnID);
    if (index === -1) return false;
    const next = update(card.turns[index]);
    if (!next) return false;
    const turns = card.turns.slice();
    turns[index] = Object.freeze(next);
    this.#replaceCard(Object.freeze({ ...card, turns: Object.freeze(turns) }));
    this.#notify(type, { cardID, turnID });
    return true;
  }

  #replaceCard(card) {
    const index = this.#cards.findIndex((item) => item.id === card.id);
    if (index === -1) return false;
    this.#cards[index] = card;
    return true;
  }

  #removeInternal(id) {
    const index = this.#cards.findIndex((card) => card.id === id);
    if (index === -1) return null;
    const [card] = this.#cards.splice(index, 1);
    if (this.#selectedID === id) this.#selectedID = null;
    return card;
  }

  /**
   * Oldest card safe to recycle: not selected, no typed draft and no turn
   * that is waiting or generating. A finished answer does not protect a card:
   * one side thread per session must still be startable once the margin is
   * full.
   */
  #recycleCandidate() {
    for (const card of this.#cards) {
      if (card.selected) continue;
      if (card.draft.length > 0) continue;
      if (card.turns.some((turn) => turn.status === "queued" || turn.status === "asking")) {
        continue;
      }
      return card;
    }
    return null;
  }

  #notify(type, detail = {}) {
    if (this.#subscribers.size === 0) return;
    const event = Object.freeze({ type, ...detail });
    for (const fn of [...this.#subscribers]) {
      try {
        fn(event);
      } catch {
        // A broken view must not roll back a state change.
      }
    }
  }
}
