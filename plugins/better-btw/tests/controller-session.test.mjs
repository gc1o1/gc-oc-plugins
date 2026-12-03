import assert from "node:assert/strict";
import { test } from "node:test";
import { MarginController, createScopeKey } from "../core/controller.js";
import { EMPTY_RETRY_INSTRUCTION } from "../core/session-prompt.js";
import { MarginStore, STORE_LIMITS } from "../core/store.js";

const BASE = 1_700_000_000_000;

function scope(sessionID = "session-1") {
  return {
    connection: "conn-a",
    projectID: "project-1",
    sessionID,
    sessionCreated: 100,
    location: { directory: "/repo" },
  };
}

function addDeferred(list, req, opts) {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const entry = { index: list.length, req, opts, promise, resolve, reject, done: false };
  list.push(entry);
  return promise;
}

function makeHarness(options = {}) {
  const state = {
    clock: BASE,
    idSeq: 0,
    storeSeq: 0,
    timerSeq: 0,
    timers: new Map(),
    frozen: [],
    live: [],
    used: new Set(),
    current: options.current ?? scope(),
    calls: {
      currentScope: 0,
      readNearby: 0,
      generateFrozen: 0,
      generateLive: 0,
      resolveModel: 0,
    },
  };

  state.flush = () => new Promise((resolve) => setImmediate(resolve));
  state.resolveLive = (index, value) => {
    const entry = state.live[index];
    assert.ok(entry, `no live call ${index}`);
    assert.equal(entry.done, false, `live call ${index} already settled`);
    entry.done = true;
    entry.resolve(value);
  };
  state.rejectLive = (index, error) => {
    const entry = state.live[index];
    assert.ok(entry, `no live call ${index}`);
    assert.equal(entry.done, false, `live call ${index} already settled`);
    entry.done = true;
    entry.reject(error);
  };
  state.resolveFrozen = (index, value) => {
    const entry = state.frozen[index];
    assert.ok(entry, `no frozen call ${index}`);
    assert.equal(entry.done, false, `frozen call ${index} already settled`);
    entry.done = true;
    entry.resolve(value);
  };

  const real = {
    currentScope() {
      state.calls.currentScope += 1;
      return state.current;
    },
    async readNearby() {
      state.calls.readNearby += 1;
      return { messages: [] };
    },
    generateFrozen(req, opts) {
      state.calls.generateFrozen += 1;
      return addDeferred(state.frozen, req, opts);
    },
    generateLive(req, opts) {
      state.calls.generateLive += 1;
      return addDeferred(state.live, req, opts);
    },
    async resolveModel() {
      state.calls.resolveModel += 1;
      return { providerID: "prov", id: "model-1" };
    },
  };

  const host = new Proxy(real, {
    get(target, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (!Object.hasOwn(target, prop)) {
        throw new Error(`unexpected host member: ${String(prop)}`);
      }
      state.used.add(prop);
      return target[prop];
    },
  });

  state.store = new MarginStore({
    now: () => state.clock,
    id: (prefix) => `${prefix ?? "id"}-s${++state.storeSeq}`,
  });
  state.controller = new MarginController({
    store: state.store,
    host,
    settings: { style: "direct", model: "inherit", customStyles: [] },
    now: () => state.clock,
    id: (prefix) => `${prefix ?? "id"}-c${++state.idSeq}`,
    setTimer: (fn, ms) => {
      const id = ++state.timerSeq;
      state.timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: (id) => state.timers.delete(id),
    timeoutMs: 90000,
  });
  return state;
}

test("askSession sends the trimmed question verbatim through generateLive only", async () => {
  const h = makeHarness();
  const result = await h.controller.askSession({
    question: "  Why does the worker retry?  ",
    scope: scope("s-ask"),
  });

  assert.equal(result.ok, true);
  const card = h.store.getCard(result.card.id);
  assert.equal(card.mode, "session");
  assert.equal(card.packet, null);
  assert.equal(card.model, null);
  assert.equal(card.style, null);
  assert.equal(card.question, "Why does the worker retry?");
  assert.equal(card.turns.length, 1);
  assert.equal(card.turns[0].question, "Why does the worker retry?");
  assert.equal(card.turns[0].request, "Why does the worker retry?");
  assert.equal(card.turns[0].style, null);
  assert.equal(card.turns[0].status, "asking");

  assert.equal(h.calls.generateLive, 1);
  assert.equal(h.calls.generateFrozen, 0);
  assert.equal(h.calls.readNearby, 0);
  assert.equal(h.calls.resolveModel, 0);
  assert.deepEqual([...h.used].sort(), ["generateLive"]);
  assert.deepEqual(h.live[0].req, {
    sessionID: "s-ask",
    prompt: "Why does the worker retry?",
  });
  assert.ok(h.live[0].opts.signal instanceof AbortSignal);

  h.resolveLive(0, { text: "Because the caller owns retries.", tokens: 7, cost: 0.02 });
  await h.controller.whenIdle();
  const ready = h.store.getCard(card.id);
  assert.equal(ready.turns[0].status, "ready");
  assert.equal(ready.turns[0].answer, "Because the caller owns retries.");
  assert.deepEqual(ready.turns[0].usage, { tokens: 7, cost: 0.02 });
  assert.equal(ready.turns[0].unread, true);
  assert.equal(h.store.markRead(card.id, ready.turns[0].id), true);
  assert.equal(h.store.getCard(card.id).turns[0].unread, false);
});

test("askSession keeps usage null when the host returns text only", async () => {
  const h = makeHarness();
  const asked = await h.controller.askSession({ question: "plain", scope: scope("s-usage") });
  h.resolveLive(0, { text: "plain answer" });
  await h.controller.whenIdle();
  const turn = h.store.getCard(asked.card.id).turns[0];
  assert.equal(turn.status, "ready");
  assert.equal(turn.usage, null);
});

test("followUpSession prepends prior Q/A, keeps the session and scope", async () => {
  const h = makeHarness();
  const s = scope("s-follow");
  const first = await h.controller.askSession({ question: "Which layer retries?", scope: s });
  h.resolveLive(0, { text: "The caller does." });
  await h.controller.whenIdle();

  const followed = await h.controller.followUpSession({
    cardID: first.card.id,
    question: "  why?  ",
  });

  assert.equal(followed.ok, true);
  assert.equal(followed.card.mode, "session");
  assert.equal(followed.card.packet, null);
  assert.equal(followed.card.model, null);
  assert.equal(followed.card.style, null);
  assert.equal(followed.turn.status, "asking");
  assert.equal(followed.turn.question, "why?");
  assert.equal(followed.turn.style, null);
  assert.equal(followed.card.turns.length, 2);

  const expected = [
    "Earlier aside:",
    "Q: Which layer retries?",
    "A: The caller does.",
    "",
    "Follow-up:",
    "why?",
  ].join("\n");
  assert.equal(followed.turn.request, expected);
  assert.equal(h.live[1].req.sessionID, "s-follow");
  assert.equal(h.live[1].req.prompt, expected);
  assert.equal(h.calls.generateLive, 2);
  assert.equal(h.calls.generateFrozen, 0);
  assert.equal(h.calls.readNearby, 0);
  assert.equal(h.calls.resolveModel, 0);
  assert.deepEqual([...h.used].sort(), ["generateLive"]);

  h.resolveLive(1, { text: "Because the caller owns the retry loop." });
  await h.controller.whenIdle();
  const after = h.store.getCard(first.card.id);
  assert.equal(after.turns[1].status, "ready");
  assert.equal(after.turns[1].usage, null);
  assert.equal(after.turns[1].unread, true);
  // Answering the follow-up does not silently mark the first answer read.
  assert.equal(after.turns[0].unread, true);
});

test("the card scope is authoritative for follow-ups", async () => {
  const h = makeHarness();
  const first = await h.controller.askSession({
    question: "first",
    scope: scope("s-origin"),
  });
  h.resolveLive(0, { text: "answer" });
  await h.controller.whenIdle();

  h.current = scope("s-somewhere-else");
  const followed = await h.controller.followUpSession({
    cardID: first.card.id,
    question: "again?",
  });
  assert.equal(followed.ok, true);
  assert.equal(h.live[1].req.sessionID, "s-origin");
  assert.equal(h.calls.currentScope, 0);
});

test("followUpSession refuses missing, frozen, not-ready and bad questions", async () => {
  const h = makeHarness();
  const missing = await h.controller.followUpSession({ cardID: "nope", question: "why?" });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "not_found");

  const frozen = await h.controller.ask({ question: "frozen", mode: "blank", scope: scope("s-frozen") });
  assert.equal(frozen.ok, true);
  const frozenFollow = await h.controller.followUpSession({
    cardID: frozen.card.id,
    question: "why?",
  });
  assert.equal(frozenFollow.ok, false);
  assert.equal(frozenFollow.error.code, "not_followable");
  h.resolveFrozen(0, { text: "frozen answer" });

  const session = await h.controller.askSession({
    question: "session question",
    scope: scope("s-refuse"),
  });
  const whileAsking = await h.controller.followUpSession({
    cardID: session.card.id,
    question: "why?",
  });
  assert.equal(whileAsking.ok, false);
  assert.equal(whileAsking.error.code, "not_ready");

  h.resolveLive(0, { text: "session answer" });
  await h.controller.whenIdle();

  const empty = await h.controller.followUpSession({ cardID: session.card.id, question: "   " });
  assert.equal(empty.error.code, "empty_question");
  const oversize = await h.controller.followUpSession({
    cardID: session.card.id,
    question: "x".repeat(4097),
  });
  assert.equal(oversize.error.code, "question_too_large");

  assert.equal(h.store.getCard(session.card.id).turns.length, 1);
  assert.equal(h.calls.generateLive, 1);
});

test("session scope: a new ask cancels the active thread and starts at once", async () => {
  const h = makeHarness();
  const s = scope("s-queue");
  const first = await h.controller.askSession({ question: "first", scope: s });
  assert.equal(first.ok, true);
  assert.deepEqual(h.controller.jobs().perScope[createScopeKey(s)], {
    running: 1,
    waiting: 0,
  });

  const ac = new AbortController();
  const second = await h.controller.askSession({
    question: "second",
    scope: s,
    signal: ac.signal,
  });
  assert.equal(second.ok, true);
  // The replaced generation is aborted locally; its card stays, its turn is
  // cancelled, and the new generation owns the next live call immediately.
  assert.equal(h.calls.generateLive, 2);
  assert.equal(h.live[0].opts.signal.aborted, true);
  assert.deepEqual(h.controller.jobs().perScope[createScopeKey(s)], {
    running: 1,
    waiting: 0,
  });
  assert.ok(h.store.getCard(first.card.id));
  assert.equal(h.store.getCard(first.card.id).turns[0].status, "cancelled");
  assert.equal(h.store.getCard(second.card.id).turns[0].status, "asking");

  ac.abort();
  await h.flush();
  const cancelled = h.store.getCard(second.card.id).turns[0];
  assert.equal(cancelled.status, "failed");
  assert.equal(cancelled.error.code, "aborted");
  assert.equal(cancelled.unread, false);

  // A late provider result is ignored by the settled attempt guard.
  h.resolveLive(1, { text: "late answer" });
  await h.flush();
  const late = h.store.getCard(second.card.id).turns[0];
  assert.equal(late.status, "failed");
  assert.equal(late.answer, "");
  assert.equal(late.error.code, "aborted");
  // No automatic same-scope pruning happens at controller level: both cards
  // remain until the TUI keeps the one that became ready.
  assert.equal(h.store.cardsFor(s).length, 2);
});

test("new asks do not prune cards; the store cap evicts the oldest", async () => {
  const h = makeHarness();
  const s = scope("s-replace");
  const ids = [];
  for (let index = 0; index < 21; index += 1) {
    const result = await h.controller.askSession({
      question: `thread ${index}`,
      scope: s,
    });
    assert.equal(result.ok, true, result.error?.message);
    h.resolveLive(index, { text: `answer ${index}` });
    await h.controller.whenIdle();
    ids.push(result.card.id);
  }
  assert.equal(h.store.cardsFor(s).length, STORE_LIMITS.cards);
  assert.equal(h.store.cards.length, STORE_LIMITS.cards);
  // Card 0 is selected and stays; the oldest answered card goes at the cap.
  assert.ok(h.store.getCard(ids[0]));
  assert.equal(h.store.getCard(ids[1]), null);
  assert.equal(h.store.getCard(ids[20]).turns[0].status, "ready");
});

test("replacement is scoped and a failed replacement keeps the old card", async () => {
  const h = makeHarness();
  const a = scope("s-a");
  const b = scope("s-b");
  const first = await h.controller.askSession({ question: "a1", scope: a });
  h.resolveLive(0, { text: "a" });
  await h.controller.whenIdle();
  const other = await h.controller.askSession({ question: "b1", scope: b });
  h.resolveLive(1, { text: "b" });
  await h.controller.whenIdle();
  assert.equal(h.store.cardsFor(a).length, 1);
  assert.ok(h.store.getCard(first.card.id));
  assert.equal(h.store.cardsFor(b).length, 1);
  assert.equal(h.store.cardsFor(b)[0].id, other.card.id);

  // A failed replacement leaves the old thread in place.
  const failedAsk = await h.controller.askSession({ question: "a2", scope: a });
  assert.equal(failedAsk.ok, true);
  assert.equal(h.store.cardsFor(a).length, 2);
  h.rejectLive(2, { code: "network", message: "offline" });
  await h.controller.whenIdle();
  assert.ok(h.store.getCard(first.card.id));
  assert.equal(h.store.getCard(first.card.id).turns[0].status, "ready");
  assert.equal(h.store.getCard(failedAsk.card.id).turns[0].status, "failed");

  const empty = await h.controller.askSession({ question: "   ", scope: a });
  assert.equal(empty.ok, false);
  assert.ok(h.store.getCard(first.card.id));
  assert.ok(h.store.getCard(failedAsk.card.id));
});

test("retry reuses the stored session request through generateLive", async () => {
  const h = makeHarness();
  const asked = await h.controller.askSession({
    question: "  retry me  ",
    scope: scope("s-retry"),
  });
  h.rejectLive(0, { code: "network", message: "offline" });
  await h.controller.whenIdle();
  const failed = h.store.getCard(asked.card.id).turns[0];
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.code, "network");

  const retried = h.controller.retry({ cardID: asked.card.id, turnID: failed.id });
  assert.equal(retried.ok, true);
  assert.equal(h.calls.generateLive, 2);
  assert.equal(h.calls.generateFrozen, 0);
  assert.equal(h.calls.readNearby, 0);
  assert.equal(h.calls.resolveModel, 0);
  assert.equal(h.live[1].req.sessionID, "s-retry");
  assert.equal(h.live[1].req.prompt, "retry me");
  assert.equal(h.store.getCard(asked.card.id).mode, "session");

  h.resolveLive(1, { text: "second try", tokens: 3 });
  await h.controller.whenIdle();
  const turn = h.store.getCard(asked.card.id).turns[0];
  assert.equal(turn.status, "ready");
  assert.deepEqual(turn.usage, { tokens: 3 });
});

test("followUpSession continues after an empty answer fails the latest turn", async () => {
  const h = makeHarness();
  const asked = await h.controller.askSession({
    question: "first",
    scope: scope("s-empty-follow"),
  });
  h.resolveLive(0, { text: "   " });
  await h.flush();
  h.resolveLive(1, { text: "" });
  await h.controller.whenIdle();
  const failed = h.store.getCard(asked.card.id).turns[0];
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.code, "empty");
  assert.equal(h.calls.generateLive, 2);

  const followed = await h.controller.followUpSession({
    cardID: asked.card.id,
    question: "recover?",
  });
  assert.equal(followed.ok, true);
  assert.equal(h.live[2].req.sessionID, asked.card.scope.sessionID);
  assert.equal(followed.turn.status, "asking");
  assert.equal(h.store.getCard(asked.card.id).turns.length, 2);

  h.resolveLive(2, { text: "recovered" });
  await h.controller.whenIdle();
  const after = h.store.getCard(asked.card.id);
  assert.equal(after.turns[1].status, "ready");
  assert.equal(after.turns[0].status, "failed");
  assert.equal(after.turns[0].error.code, "empty");
});

test("retry recovers an empty answer through generateLive", async () => {
  const h = makeHarness();
  const asked = await h.controller.askSession({
    question: "recover",
    scope: scope("s-empty-retry"),
  });
  h.resolveLive(0, { text: "" });
  await h.flush();
  h.resolveLive(1, { text: "" });
  await h.controller.whenIdle();
  const failed = h.store.getCard(asked.card.id).turns[0];
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.code, "empty");
  assert.equal(h.calls.generateLive, 2);

  const retried = h.controller.retry({ cardID: asked.card.id, turnID: failed.id });
  assert.equal(retried.ok, true);
  assert.equal(h.calls.generateLive, 3);
  h.resolveLive(2, { text: "second try" });
  await h.controller.whenIdle();
  const turn = h.store.getCard(asked.card.id).turns[0];
  assert.equal(turn.id, failed.id);
  assert.equal(turn.status, "ready");
  assert.equal(turn.answer, "second try");
});

test("askSession retries an empty answer once with a prose nudge", async () => {
  const h = makeHarness();
  const asked = await h.controller.askSession({
    question: "recover",
    scope: scope("s-auto-retry"),
  });
  assert.equal(h.calls.generateLive, 1);
  assert.equal(h.live[0].req.prompt, "recover");

  h.resolveLive(0, { text: "   ", tokens: 4, cost: 0.01 });
  await h.flush();

  assert.equal(h.calls.generateLive, 2);
  assert.equal(h.timers.size, 1);
  assert.equal(h.store.getCard(asked.card.id).turns[0].status, "asking");
  assert.equal(h.live[1].req.sessionID, "s-auto-retry");
  assert.equal(h.live[1].req.prompt, `recover\n\n${EMPTY_RETRY_INSTRUCTION}`);
  assert.equal(h.live[1].opts.signal.aborted, false);

  h.resolveLive(1, { text: "plain answer", tokens: 3, cost: 0.02 });
  await h.controller.whenIdle();

  const turn = h.store.getCard(asked.card.id).turns[0];
  assert.equal(turn.status, "ready");
  assert.equal(turn.answer, "plain answer");
  assert.deepEqual(turn.usage, { tokens: 7, cost: 0.03 });
  assert.equal(h.timers.size, 0);
});

test("a second empty answer fails with the clearer message", async () => {
  const h = makeHarness();
  const asked = await h.controller.askSession({
    question: "still empty",
    scope: scope("s-auto-retry-empty"),
  });
  h.resolveLive(0, { text: "" });
  await h.flush();
  h.resolveLive(1, { text: " \n " });
  await h.controller.whenIdle();

  assert.equal(h.calls.generateLive, 2);
  assert.equal(h.live.length, 2);
  const turn = h.store.getCard(asked.card.id).turns[0];
  assert.equal(turn.status, "failed");
  assert.equal(turn.error.code, "empty");
  assert.equal(
    turn.error.message,
    "The model returned an empty answer again after an automatic retry.",
  );
});

test("a host error is not retried", async () => {
  const h = makeHarness();
  const asked = await h.controller.askSession({
    question: "offline",
    scope: scope("s-auto-retry-error"),
  });
  h.rejectLive(0, { code: "network", message: "offline" });
  await h.controller.whenIdle();

  assert.equal(h.calls.generateLive, 1);
  const turn = h.store.getCard(asked.card.id).turns[0];
  assert.equal(turn.status, "failed");
  assert.equal(turn.error.code, "network");
  assert.equal(turn.error.message, "The request could not reach the host.");
});

test("askLive stays single-shot on an empty answer", async () => {
  const h = makeHarness();
  const asked = await h.controller.askLive({
    question: "live only",
    scope: scope("s-live-empty"),
  });
  h.resolveLive(0, { text: "" });
  await h.controller.whenIdle();

  assert.equal(h.calls.generateLive, 1);
  const turn = h.store.getCard(asked.card.id).turns[0];
  assert.equal(turn.status, "failed");
  assert.equal(turn.error.code, "empty");
  assert.equal(turn.error.message, "The model returned an empty answer.");
});

test("cancel during the retry commits cancelled and aborts the retry", async () => {
  const h = makeHarness();
  const asked = await h.controller.askSession({
    question: "cancel the retry",
    scope: scope("s-auto-retry-cancel"),
  });
  h.resolveLive(0, { text: "" });
  await h.flush();
  assert.equal(h.calls.generateLive, 2);

  assert.equal(
    h.controller.cancel({
      cardID: asked.card.id,
      turnID: h.store.getCard(asked.card.id).turns[0].id,
    }),
    true,
  );

  const turn = h.store.getCard(asked.card.id).turns[0];
  assert.equal(turn.status, "cancelled");
  assert.equal(turn.error, null);
  assert.equal(h.live[1].opts.signal.aborted, true);
  assert.equal(h.calls.generateLive, 2);
  assert.equal(h.timers.size, 0);

  // A late provider result is ignored after the cancellation.
  h.resolveLive(1, { text: "late" });
  await h.flush();
  assert.equal(h.store.getCard(asked.card.id).turns[0].status, "cancelled");
});
