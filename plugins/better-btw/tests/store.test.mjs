import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MarginStore,
  STORE_LIMITS,
  createStoreId,
  sameScope,
} from "../core/store.js";
import { utf8Bytes } from "../core/text.js";

const BASE = 1_700_000_000_000;

function scope(overrides = {}) {
  return {
    connection: "conn-a",
    projectID: "project-1",
    sessionID: "session-1",
    sessionCreated: 100,
    location: { directory: "/repo", pane: "left" },
    ...overrides,
  };
}

function packet(overrides = {}) {
  return {
    version: 1,
    mode: "blank",
    scope: scope(),
    capturedAt: BASE,
    boundary: null,
    excerpts: [],
    omitted: { messages: 0, clipped: 0, incomplete: 0, atBoundary: false },
    truncated: false,
    ...overrides,
  };
}

function makeStore(start = BASE) {
  let clock = start;
  let sequence = 0;
  const store = new MarginStore({
    now: () => clock,
    id: (prefix) => `${prefix ?? "id"}-${++sequence}`,
  });
  return {
    store,
    tick(ms = 1) {
      clock += ms;
      return clock;
    },
    now() {
      return clock;
    },
  };
}

function makeCard(store, index, extra = {}) {
  const result = store.createCard({
    question: `question ${index}`,
    scope: scope(),
    packet: packet(),
    mode: "frozen",
    model: { providerID: "prov", id: "model-1" },
    style: "direct",
    ...extra,
  });
  assert.equal(result.ok, true, `card ${index} should be created`);
  return result.card;
}

function makeReadyTurn(store, cardID, text = "answer") {
  const added = store.addTurn(cardID, { question: "side question", request: "request" });
  assert.equal(added.ok, true);
  assert.equal(store.beginTurn(cardID, added.turn.id, "attempt-1"), true);
  assert.equal(
    store.completeTurn(cardID, added.turn.id, "attempt-1", { text, usage: null }),
    true,
  );
  return store.getCard(cardID).turns.find((turn) => turn.id === added.turn.id);
}

test("store limits leave room for a long side dialogue", () => {
  assert.deepEqual(STORE_LIMITS, { cards: 20, turns: 100, answerBytes: 65536 });
});

test("a side thread accepts more than twenty turns", () => {
  const h = makeStore();
  const card = makeCard(h.store, 1);
  for (let i = 0; i < 21; i += 1) {
    const result = h.store.addTurn(card.id, { question: `q${i}` });
    assert.equal(result.ok, true, result.error?.message);
  }
  assert.equal(h.store.getCard(card.id).turns.length, 21);
});

test("createCard publishes the documented shape and selects only the first card", () => {
  const h = makeStore();
  const first = h.store.createCard({
    question: "  Which layer owns retries?  ",
    scope: scope(),
    packet: packet(),
    mode: "frozen",
    model: { providerID: "prov", id: "model-1", variant: "fast" },
    style: "walk",
  });
  assert.equal(first.ok, true);
  const card = first.card;
  assert.equal(card.question, "Which layer owns retries?");
  assert.equal(card.title, "Which layer owns retries?");
  assert.equal(card.mode, "frozen");
  assert.equal(card.style, "walk");
  assert.deepEqual(card.model, { providerID: "prov", id: "model-1", variant: "fast" });
  assert.deepEqual(card.turns, []);
  assert.equal(card.draft, "");
  assert.equal(card.selected, true);
  assert.equal(card.viewedAt, null);
  assert.equal(card.comparedTo, null);
  assert.equal(card.createdAt, BASE);
  assert.equal(h.store.selectedID, card.id);
  assert.deepEqual(card.scope, scope());

  const second = makeCard(h.store, 2);
  assert.equal(second.selected, false);
  assert.equal(h.store.selectedID, card.id);
  assert.equal(h.store.cards.length, 2);
  assert.deepEqual(h.store.cards.map((item) => item.id), [card.id, second.id]);

  // Cards must stay JSON-serializable: no functions, controllers or promises.
  const text = JSON.stringify(h.store.cards);
  const parsed = JSON.parse(text);
  assert.equal(parsed.length, 2);
  assert.equal(typeof parsed[0].question, "string");
  assert.doesNotThrow(() => structuredClone(h.store.cards));
});

test("createCard rejects empty and non-string questions without recycling", () => {
  const h = makeStore();
  for (const question of ["", "   ", "\n\t ", null, undefined, 42]) {
    const result = h.store.createCard({ question, scope: scope(), packet: packet() });
    assert.equal(result.ok, false);
    assert.equal(result.code, "empty_question");
    assert.equal(result.error.code, "empty_question");
  }
  assert.equal(h.store.cards.length, 0);
  assert.equal(h.store.selectedID, null);
});

test("select keeps exactly one selected card and markViewed records the clock", () => {
  const h = makeStore();
  const one = makeCard(h.store, 1);
  const two = makeCard(h.store, 2);
  const three = makeCard(h.store, 3);

  assert.equal(h.store.select(two.id), true);
  assert.equal(h.store.selectedID, two.id);
  assert.deepEqual(h.store.cards.map((card) => card.selected), [false, true, false]);
  assert.equal(h.store.select("missing"), false);
  assert.equal(h.store.selectedID, two.id);

  h.tick(25);
  assert.equal(h.store.markViewed(three.id), true);
  assert.equal(h.store.selectedID, three.id);
  assert.equal(h.store.getCard(three.id).viewedAt, BASE + 25);
  assert.deepEqual(h.store.cards.map((card) => card.selected), [false, false, true]);
  assert.equal(h.store.markViewed("missing"), false);
  assert.equal(h.store.selectedID, three.id);
  // Viewing is not reading: no turn changed.
  assert.equal(h.store.getCard(one.id).turns.length, 0);
});

test("addTurn enforces the turn cap and publishes a queued turn", () => {
  const h = makeStore();
  const card = makeCard(h.store, 1);
  for (let i = 0; i < STORE_LIMITS.turns; i += 1) {
    const result = h.store.addTurn(card.id, { question: `q${i}`, request: `request ${i}`, style: "direct" });
    assert.equal(result.ok, true);
    assert.equal(result.turn.status, "queued");
    assert.equal(result.turn.attemptID, null);
    assert.equal(result.turn.startedAt, null);
    assert.equal(result.turn.completedAt, null);
    assert.equal(result.turn.answer, "");
    assert.equal(result.turn.answerClipped, false);
    assert.equal(result.turn.error, null);
    assert.equal(result.turn.usage, null);
    assert.equal(result.turn.unread, false);
    assert.equal(result.turn.style, "direct");
  }
  assert.equal(h.store.getCard(card.id).turns.length, STORE_LIMITS.turns);

  const overflow = h.store.addTurn(card.id, { question: "too late", request: "request" });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.code, "turn_limit");
  assert.equal(overflow.error.code, "turn_limit");
  assert.equal(overflow.error.message, `This side conversation has reached its ${STORE_LIMITS.turns}-turn limit.`);
  assert.equal(h.store.getCard(card.id).turns.length, STORE_LIMITS.turns);

  const missing = h.store.addTurn("nope", { question: "q", request: "r" });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "not_found");
});

test("attempt guards reject stale completion, failure and cancellation", () => {
  const h = makeStore();
  const card = makeCard(h.store, 1);
  const added = h.store.addTurn(card.id, { question: "q", request: "r" });
  const turnID = added.turn.id;

  // Nothing can commit before the attempt begins.
  assert.equal(h.store.completeTurn(card.id, turnID, null, { text: "too soon" }), false);
  assert.equal(h.store.failTurn(card.id, turnID, null, { code: "x", message: "x" }), false);
  assert.equal(h.store.cancelTurn(card.id, turnID, "a0"), false);
  assert.equal(h.store.getCard(card.id).turns[0].status, "queued");

  h.tick(5);
  assert.equal(h.store.beginTurn(card.id, turnID, "a1"), true);
  let turn = h.store.getCard(card.id).turns[0];
  assert.equal(turn.status, "asking");
  assert.equal(turn.attemptID, "a1");
  assert.equal(turn.startedAt, BASE + 5);

  // Stale or malformed attempts are no-ops.
  assert.equal(h.store.completeTurn(card.id, turnID, "a0", { text: "stale" }), false);
  assert.equal(h.store.failTurn(card.id, turnID, "a0", { code: "x", message: "x" }), false);
  assert.equal(h.store.cancelTurn(card.id, turnID, "a0"), false);
  turn = h.store.getCard(card.id).turns[0];
  assert.equal(turn.status, "asking");
  assert.equal(turn.answer, "");
  assert.equal(turn.unread, false);

  h.tick(10);
  assert.equal(
    h.store.completeTurn(card.id, turnID, "a1", {
      text: "The caller retries.",
      usage: { tokens: 9, cost: 0.002 },
    }),
    true,
  );
  turn = h.store.getCard(card.id).turns[0];
  assert.equal(turn.status, "ready");
  assert.equal(turn.answer, "The caller retries.");
  assert.equal(turn.unread, true);
  assert.equal(turn.completedAt, BASE + 15);
  assert.deepEqual(turn.usage, { tokens: 9, cost: 0.002 });

  // A second visible answer is impossible.
  assert.equal(h.store.completeTurn(card.id, turnID, "a1", { text: "second" }), false);
  assert.equal(h.store.getCard(card.id).turns[0].answer, "The caller retries.");
  assert.equal(h.store.failTurn(card.id, turnID, "a1", { code: "denied", message: "no" }), false);
  assert.equal(h.store.cancelTurn(card.id, turnID, "a1"), false);
  assert.equal(h.store.getCard(card.id).turns[0].status, "ready");

  // Failures are terminal and never unread.
  const second = h.store.addTurn(card.id, { question: "q2", request: "r2" });
  assert.equal(h.store.beginTurn(card.id, second.turn.id, "b1"), true);
  assert.equal(h.store.failTurn(card.id, second.turn.id, "b1", { code: "denied", message: "No access." }), true);
  const failed = h.store.getCard(card.id).turns[1];
  assert.equal(failed.status, "failed");
  assert.deepEqual(failed.error, { code: "denied", message: "No access." });
  assert.equal(failed.unread, false);

  // Cancellation of a running turn is terminal and never unread.
  const third = h.store.addTurn(card.id, { question: "q3", request: "r3" });
  assert.equal(h.store.beginTurn(card.id, third.turn.id, "c1"), true);
  assert.equal(h.store.cancelTurn(card.id, third.turn.id, "c1"), true);
  const cancelled = h.store.getCard(card.id).turns[2];
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.unread, false);
  assert.equal(cancelled.error, null);
  assert.equal(h.store.cancelTurn(card.id, third.turn.id, "c1"), false);
});

test("retryTurn requeues only failed or cancelled turns and blocks the old attempt", () => {
  const h = makeStore();
  const card = makeCard(h.store, 1);
  const added = h.store.addTurn(card.id, { question: "q", request: "exact request" });
  const turnID = added.turn.id;

  assert.equal(h.store.retryTurn(card.id, turnID, "a0"), false); // still queued

  assert.equal(h.store.beginTurn(card.id, turnID, "a1"), true);
  assert.equal(h.store.failTurn(card.id, turnID, "a1", { code: "network", message: "offline" }), true);
  h.tick(3);
  assert.equal(h.store.retryTurn(card.id, turnID, "a2"), true);
  let turn = h.store.getCard(card.id).turns[0];
  assert.equal(turn.status, "queued");
  assert.equal(turn.attemptID, "a2");
  assert.equal(turn.request, "exact request");
  assert.equal(turn.answer, "");
  assert.equal(turn.error, null);
  assert.equal(turn.usage, null);
  assert.equal(turn.startedAt, null);
  assert.equal(turn.completedAt, null);
  assert.equal(turn.unread, false);

  // The first attempt returning late changes nothing.
  assert.equal(h.store.completeTurn(card.id, turnID, "a1", { text: "old answer" }), false);
  assert.equal(h.store.failTurn(card.id, turnID, "a1", { code: "denied", message: "old" }), false);
  turn = h.store.getCard(card.id).turns[0];
  assert.equal(turn.status, "queued");
  assert.equal(turn.answer, "");

  assert.equal(h.store.beginTurn(card.id, turnID, "a2"), true);
  assert.equal(h.store.completeTurn(card.id, turnID, "a2", { text: "fresh" }), true);
  assert.equal(h.store.getCard(card.id).turns[0].answer, "fresh");
  assert.equal(h.store.retryTurn(card.id, turnID, "a3"), false); // ready is not retryable
});

test("a queued retry keeps its preassigned attempt and can be cancelled", () => {
  const h = makeStore();
  const card = makeCard(h.store, 1);
  const added = h.store.addTurn(card.id, { question: "q", request: "keep exact" });
  const turnID = added.turn.id;
  assert.equal(h.store.beginTurn(card.id, turnID, "a1"), true);
  assert.equal(h.store.failTurn(card.id, turnID, "a1", { code: "network", message: "offline" }), true);
  assert.equal(h.store.retryTurn(card.id, turnID, "a2"), true);
  assert.equal(h.store.getCard(card.id).turns[0].attemptID, "a2");

  // A waiting cancel must match the id the retry already published.
  assert.equal(h.store.cancelTurn(card.id, turnID, "a1"), false);
  assert.equal(h.store.cancelTurn(card.id, turnID, "a2"), true);
  let turn = h.store.getCard(card.id).turns[0];
  assert.equal(turn.status, "cancelled");
  assert.equal(turn.attemptID, "a2");
  assert.equal(turn.request, "keep exact");

  assert.equal(h.store.retryTurn(card.id, turnID, "a3"), true);
  turn = h.store.getCard(card.id).turns[0];
  assert.equal(turn.status, "queued");
  assert.equal(turn.attemptID, "a3");
  assert.equal(h.store.beginTurn(card.id, turnID, "a3"), true);
  assert.equal(h.store.completeTurn(card.id, turnID, "a3", { text: "done" }), true);
});

test("markRead is explicit and only touches the selected turn", () => {
  const h = makeStore();
  const card = makeCard(h.store, 1);
  const first = makeReadyTurn(h.store, card.id, "first");
  const second = makeReadyTurn(h.store, card.id, "second");
  assert.equal(first.unread, true);
  assert.equal(second.unread, true);

  assert.equal(h.store.markRead(card.id, second.id), true);
  let turns = h.store.getCard(card.id).turns;
  assert.equal(turns[0].unread, true);
  assert.equal(turns[1].unread, false);
  assert.equal(turns[0].status, "ready");
  assert.equal(turns[0].answer, "first");

  assert.equal(h.store.markRead(card.id, "missing-turn"), false);
  assert.equal(h.store.markRead("missing-card", second.id), false);

  assert.equal(h.store.markAllRead(card.id), true);
  turns = h.store.getCard(card.id).turns;
  assert.deepEqual(turns.map((turn) => turn.unread), [false, false]);

  // Marking read does not change a part of the answer or its state.
  assert.equal(turns[0].answer, "first");
  assert.equal(turns[1].completedAt, second.completedAt);
});

test("large answers are clipped to the byte ceiling with head and tail kept", () => {
  const h = makeStore();
  const card = makeCard(h.store, 1);
  const added = h.store.addTurn(card.id, { question: "q", request: "r" });
  assert.equal(h.store.beginTurn(card.id, added.turn.id, "a1"), true);
  const head = "HEAD-".repeat(10_000);
  const tail = "TAIL.".repeat(10_000);
  assert.equal(h.store.completeTurn(card.id, added.turn.id, "a1", { text: head + tail }), true);
  const turn = h.store.getCard(card.id).turns[0];
  assert.equal(turn.status, "ready");
  assert.equal(turn.answerClipped, true);
  assert.ok(utf8Bytes(turn.answer) <= STORE_LIMITS.answerBytes);
  assert.ok(turn.answer.startsWith(head.slice(0, 20)));
  assert.ok(turn.answer.includes("…"));
  assert.ok(turn.answer.endsWith(tail.slice(-20)));

  // A small answer is exact and not clipped.
  const small = makeReadyTurn(h.store, card.id, "small answer");
  assert.equal(small.answer, "small answer");
  assert.equal(small.answerClipped, false);
});

test("card cap recycles the oldest eligible card only", () => {
  const h = makeStore();
  const cards = [];
  for (let i = 0; i < STORE_LIMITS.cards; i += 1) cards.push(makeCard(h.store, i));

  // Card 0 is selected. A finished answer on card 1 no longer protects it; a
  // typed draft protects card 2; queued and asking turns protect cards 3/4.
  makeReadyTurn(h.store, cards[1].id);
  assert.equal(h.store.setDraft(cards[2].id, "keep this thought"), true);
  const queued = h.store.addTurn(cards[3].id, { question: "q", request: "r" });
  assert.equal(queued.ok, true);
  const asking = h.store.addTurn(cards[4].id, { question: "q", request: "r" });
  assert.equal(asking.ok, true);
  assert.equal(h.store.beginTurn(cards[4].id, asking.turn.id, "a1"), true);

  const added = makeCard(h.store, 100);
  assert.equal(h.store.cards.length, STORE_LIMITS.cards);
  assert.equal(h.store.getCard(cards[1].id), null); // oldest answered card
  assert.ok(h.store.getCard(cards[0].id)); // selected
  assert.ok(h.store.getCard(cards[2].id)); // draft
  assert.ok(h.store.getCard(cards[3].id)); // queued
  assert.ok(h.store.getCard(cards[4].id)); // asking
  assert.equal(added.selected, false); // a card is still selected

  // Protect every remaining clean card with a draft: nothing is eligible.
  for (let i = 5; i < STORE_LIMITS.cards; i += 1) {
    assert.equal(h.store.setDraft(cards[i].id, "protected"), true);
  }
  assert.equal(h.store.setDraft(added.id, "the newest card has a draft too"), true);

  const refused = h.store.createCard({ question: "one too many", scope: scope(), packet: packet() });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "card_limit");
  assert.equal(refused.error.code, "card_limit");
  assert.equal(refused.error.message, "Too many side conversations. Start a new one.");
  assert.equal(h.store.cards.length, STORE_LIMITS.cards);

  // Clearing one draft makes exactly that card eligible again.
  assert.equal(h.store.setDraft(cards[6].id, ""), true);
  const recycled = makeCard(h.store, 101);
  assert.equal(h.store.cards.length, STORE_LIMITS.cards);
  assert.equal(h.store.getCard(cards[6].id), null);
  assert.ok(h.store.getCard(recycled.id));
});

test("card cap also protects the selected card and recycles an older clean one", () => {
  const h = makeStore();
  const cards = [];
  for (let i = 0; i < STORE_LIMITS.cards; i += 1) cards.push(makeCard(h.store, i));
  assert.equal(cards[0].selected, true);

  // Selecting card 3 leaves card 0 (now clean) as the oldest recyclable card.
  assert.equal(h.store.select(cards[3].id), true);
  const added = makeCard(h.store, 200);
  assert.equal(h.store.getCard(cards[0].id), null);
  assert.ok(h.store.getCard(cards[3].id));
  assert.equal(h.store.getCard(cards[3].id).selected, true);
  assert.equal(added.selected, false);

  // With drafts and unread answers on every other card, the selected one is
  // never evicted even when that means refusing the new card.
  for (const card of h.store.cards) {
    if (card.id === cards[3].id) continue;
    assert.equal(h.store.setDraft(card.id, "keep"), true);
  }
  const refused = h.store.createCard({ question: "refuse", scope: scope(), packet: packet() });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "card_limit");
  assert.ok(h.store.getCard(cards[3].id));
});

test("drafts, compare links, removal and scope clearing", () => {
  const h = makeStore();
  const one = makeCard(h.store, 1, { scope: scope({ sessionID: "s1" }) });
  const two = makeCard(h.store, 2, { scope: scope({ sessionID: "s2" }) });
  const three = makeCard(h.store, 3, {
    scope: scope({ sessionID: "s1", sessionCreated: 999, location: { directory: "/other" } }),
  });

  assert.equal(h.store.setDraft(one.id, "draft text"), true);
  assert.equal(h.store.getCard(one.id).draft, "draft text");
  assert.equal(h.store.setDraft("missing", "x"), false);

  assert.equal(h.store.setComparedTo(three.id, one.id), true);
  assert.equal(h.store.getCard(three.id).comparedTo, one.id);
  assert.equal(h.store.setComparedTo(three.id, null), true);
  assert.equal(h.store.getCard(three.id).comparedTo, null);
  assert.equal(h.store.setComparedTo(three.id, 42), false);
  assert.equal(h.store.setComparedTo("missing", one.id), false);

  // cardsFor ignores display metadata and matches by identity only.
  assert.deepEqual(h.store.cardsFor(scope({ sessionID: "s1" })).map((card) => card.id), [one.id, three.id]);
  assert.deepEqual(h.store.cardsFor(scope({ sessionID: "s2" })).map((card) => card.id), [two.id]);
  assert.deepEqual(h.store.cardsFor(scope({ sessionID: "s9" })), []);

  assert.equal(h.store.removeCard(two.id), true);
  assert.equal(h.store.getCard(two.id), null);
  assert.equal(h.store.removeCard(two.id), false);

  // Removing the selected card clears the selection.
  assert.equal(h.store.select(one.id), true);
  assert.equal(h.store.removeCard(one.id), true);
  assert.equal(h.store.selectedID, null);
  assert.equal(h.store.cards.every((card) => card.selected === false), true);

  // clearScope removes only the matching identity, not metadata siblings.
  const removed = h.store.clearScope(scope({ sessionID: "s1", sessionCreated: 0, location: { directory: "/x" } }));
  assert.equal(removed, 1);
  assert.equal(h.store.getCard(three.id), null);
  assert.equal(h.store.cards.length, 0);
});

test("scope identity uses connection, project and session only", () => {
  assert.equal(sameScope(scope(), scope({ sessionCreated: 1, location: { directory: "/elsewhere" } })), true);
  assert.equal(sameScope(scope(), scope({ connection: "conn-b" })), false);
  assert.equal(sameScope(scope(), scope({ projectID: "project-2" })), false);
  assert.equal(sameScope(scope(), scope({ sessionID: "session-2" })), false);
  assert.equal(sameScope(null, scope()), false);
  assert.equal(sameScope(scope(), null), false);
  assert.equal(sameScope("x", "x"), false);

  // Two store instances never share cards, even with identical scopes.
  const a = makeStore();
  const b = makeStore();
  const card = makeCard(a.store, 1);
  assert.equal(b.store.cards.length, 0);
  assert.deepEqual(b.store.cardsFor(card.scope), []);
  assert.equal(b.store.getCard(card.id), null);
});

test("mutations notify subscribers, and one throwing subscriber cannot block another", () => {
  const h = makeStore();
  const events = [];
  const off = h.store.subscribe((event) => events.push(event.type));
  const card = makeCard(h.store, 1);
  const second = makeCard(h.store, 2);
  h.store.select(second.id);
  h.store.setDraft(card.id, "draft");
  const added = h.store.addTurn(card.id, { question: "q", request: "r" });
  h.store.beginTurn(card.id, added.turn.id, "a1");
  h.store.completeTurn(card.id, added.turn.id, "a1", { text: "answer" });
  h.store.markRead(card.id, added.turn.id);
  h.store.markViewed(card.id);
  h.store.setComparedTo(second.id, card.id);
  h.store.removeCard(second.id);

  assert.deepEqual(events, [
    "card_created",
    "card_created",
    "card_selected",
    "draft_changed",
    "turn_added",
    "turn_started",
    "turn_completed",
    "turn_read",
    "card_viewed",
    "compare_changed",
    "card_removed",
  ]);

  off();
  const count = events.length;
  h.store.setDraft(card.id, "after unsubscribe");
  assert.equal(events.length, count);

  // A broken view is isolated.
  h.store.subscribe(() => {
    throw new Error("view exploded");
  });
  const good = [];
  h.store.subscribe((event) => good.push(event.type));
  h.store.setDraft(card.id, "still works");
  assert.deepEqual(good, ["draft_changed"]);
  assert.throws(() => h.store.subscribe(42), TypeError);
});

test("published cards and turns are immutable snapshots", () => {
  const h = makeStore();
  const card = makeCard(h.store, 1);
  const added = h.store.addTurn(card.id, { question: "q", request: "r" });
  const heldCard = h.store.getCard(card.id);
  const heldTurn = heldCard.turns[0];
  assert.equal(heldTurn.status, "queued");
  assert.equal(Object.isFrozen(heldCard), true);
  assert.equal(Object.isFrozen(heldTurn), true);
  assert.equal(Object.isFrozen(heldCard.turns), true);
  assert.throws(() => {
    heldTurn.status = "ready";
  }, TypeError);

  assert.equal(h.store.beginTurn(card.id, added.turn.id, "a1"), true);
  assert.equal(heldTurn.status, "queued");
  assert.equal(heldTurn.attemptID, null);
  assert.notEqual(h.store.getCard(card.id), heldCard);
  assert.equal(h.store.getCard(card.id).turns[0].status, "asking");
});

test("createStoreId is unique and keeps its cosmetic prefix", () => {
  const ids = new Set();
  for (let i = 0; i < 200; i += 1) ids.add(createStoreId("card"));
  assert.equal(ids.size, 200);
  for (const id of ids) assert.match(id, /^card_[0-9a-f-]{36}$/);
  assert.doesNotMatch(createStoreId(), /^card_/);
  assert.match(createStoreId(), /^[0-9a-f-]{36}$/);
});
