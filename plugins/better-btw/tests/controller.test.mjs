import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MarginController,
  createScopeKey,
  normalizeHostError,
} from "../core/controller.js";
import { MarginStore, STORE_LIMITS } from "../core/store.js";
import { buildBlankPacket } from "../core/packet.js";

const BASE = 1_700_000_000_000;

function scope(sessionID = "session-1", overrides = {}) {
  return {
    connection: "conn-a",
    projectID: "project-1",
    sessionID,
    sessionCreated: 100,
    location: { directory: "/repo" },
    ...overrides,
  };
}

function settings(overrides = {}) {
  return {
    style: "direct",
    model: "inherit",
    customStyles: [],
    quickScope: "nearby",
    ...overrides,
  };
}

function defaultMessages() {
  return [
    {
      id: "m3",
      type: "user",
      text: "The caller owns retries.",
      time: { created: 3 },
    },
    {
      id: "m2",
      type: "assistant",
      time: { created: 2, completed: 2.5 },
      content: [
        { type: "text", text: "The worker makes one attempt." },
        { type: "tool", name: "bash", text: "TOOL_SECRET_MARKER" },
        { type: "reasoning", text: "REASONING_SECRET_MARKER" },
        { type: "text", text: "Retries stay inside the worker." },
      ],
    },
    {
      id: "m1",
      type: "user",
      text: "Keep the caller simple.",
      time: { created: 1 },
    },
  ];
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
    clock: options.now ?? BASE,
    idSeq: 0,
    storeSeq: 0,
    timerSeq: 0,
    timers: new Map(),
    frozen: [],
    live: [],
    nearbyOpts: [],
    modelPreferences: [],
    used: new Set(),
    calls: {
      currentScope: 0,
      readNearby: 0,
      generateFrozen: 0,
      generateLive: 0,
      resolveModel: 0,
    },
    messages: options.messages ?? defaultMessages(),
    settings: settings(options.settings),
  };

  state.flush = () => new Promise((resolve) => setImmediate(resolve));
  state.resolveFrozen = (index, value) => {
    const entry = state.frozen[index];
    assert.ok(entry, `no frozen call ${index}`);
    assert.equal(entry.done, false, `frozen call ${index} already settled`);
    entry.done = true;
    entry.resolve(value);
  };
  state.rejectFrozen = (index, error) => {
    const entry = state.frozen[index];
    assert.ok(entry, `no frozen call ${index}`);
    assert.equal(entry.done, false, `frozen call ${index} already settled`);
    entry.done = true;
    entry.reject(error);
  };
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
  state.fireTimers = () => {
    for (const timer of [...state.timers.values()]) timer.fn();
  };
  state.resolveAllFrozen = async (textFor = (entry) => `answer ${entry.index + 1}`) => {
    for (let guard = 0; guard < 50; guard += 1) {
      const pending = state.frozen.filter((entry) => !entry.done);
      if (pending.length > 0) {
        for (const entry of pending) {
          entry.done = true;
          entry.resolve({ text: textFor(entry) });
        }
        await state.flush();
        continue;
      }
      const jobs = state.controller.jobs();
      if (jobs.running === 0 && jobs.waiting === 0) return;
      await state.flush();
    }
    throw new Error("queue did not drain");
  };

  const real = {
    currentScope() {
      state.calls.currentScope += 1;
      if (Object.hasOwn(options, "currentScope")) {
        return typeof options.currentScope === "function"
          ? options.currentScope()
          : options.currentScope;
      }
      return options.scope ?? scope();
    },
    async readNearby(nearbyScope, opts) {
      state.calls.readNearby += 1;
      state.nearbyOpts.push({ scope: nearbyScope, signal: opts?.signal });
      if (options.readNearby) return options.readNearby(nearbyScope, opts);
      return { messages: state.messages };
    },
    generateFrozen(req, opts) {
      state.calls.generateFrozen += 1;
      if (options.generateFrozen) return options.generateFrozen(req, opts, state);
      return addDeferred(state.frozen, req, opts);
    },
    generateLive(req, opts) {
      state.calls.generateLive += 1;
      if (options.generateLive) return options.generateLive(req, opts, state);
      return addDeferred(state.live, req, opts);
    },
    async resolveModel(preference, modelScope) {
      state.calls.resolveModel += 1;
      state.modelPreferences.push(preference);
      if (options.resolveModel) return options.resolveModel(preference, modelScope);
      if (Object.hasOwn(options, "model")) return options.model;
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
    settings: state.settings,
    now: () => state.clock,
    id: (prefix) => `${prefix ?? "id"}-c${++state.idSeq}`,
    setTimer: (fn, ms) => {
      const id = ++state.timerSeq;
      state.timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: (id) => state.timers.delete(id),
    ...(options.omitTimeout ? {} : { timeoutMs: options.timeoutMs ?? 90000 }),
  });
  state.host = host;
  return state;
}

function excerptsOf(prompt) {
  const start = prompt.indexOf("<excerpts>");
  const end = prompt.indexOf("</excerpts>");
  return start === -1 || end === -1 ? "" : prompt.slice(start, end + "</excerpts>".length);
}

function activeJobs(controller) {
  const jobs = controller.jobs();
  return jobs.running + jobs.waiting;
}

test("ask nearby queues a frozen card and returns before generation resolves", async () => {
  const h = makeHarness();
  const s = scope("nearby-one");
  const result = await h.controller.ask({
    question: "  Which layer owns retries?  ",
    scope: s,
  });

  assert.equal(result.ok, true);
  const card = result.card;
  assert.equal(card.question, "Which layer owns retries?");
  assert.equal(card.mode, "frozen");
  assert.deepEqual(card.model, { providerID: "prov", id: "model-1" });
  assert.equal(card.style, "direct");
  assert.equal(card.packet.mode, "nearby");
  assert.equal(card.turns.length, 1);
  assert.equal(card.turns[0].status, "asking");
  assert.equal(card.turns[0].request, h.frozen[0].req.prompt);
  assert.match(card.turns[0].attemptID, /^attempt-c\d+$/);

  assert.equal(h.calls.readNearby, 1);
  assert.equal(h.calls.resolveModel, 1);
  assert.equal(h.calls.generateFrozen, 1);
  assert.equal(h.calls.currentScope, 0);
  assert.deepEqual(h.modelPreferences, ["inherit"]);

  const request = h.frozen[0].req;
  assert.ok(request.prompt.includes("The caller owns retries."));
  assert.ok(request.prompt.includes("The worker makes one attempt."));
  assert.ok(request.prompt.includes("Retries stay inside the worker."));
  assert.ok(!request.prompt.includes("TOOL_SECRET_MARKER"));
  assert.ok(!request.prompt.includes("REASONING_SECRET_MARKER"));
  assert.ok(request.prompt.includes("<question>Which layer owns retries?</question>"));
  assert.equal(request.model.providerID, "prov");
  assert.equal(request.cardID, card.id);
  assert.equal(request.turnID, card.turns[0].id);
  assert.ok(request.scope === s);
  assert.ok(h.frozen[0].opts.signal instanceof AbortSignal);

  assert.deepEqual(h.controller.jobs(), {
    running: 1,
    waiting: 0,
    perScope: { [createScopeKey(s)]: { running: 1, waiting: 0 } },
  });
  assert.equal(h.timers.size, 1);
  const [[, timer]] = [...h.timers];
  assert.equal(timer.ms, 90000);

  h.resolveFrozen(0, { text: "The caller retries.", tokens: 12, cost: 0.004 });
  await h.controller.whenIdle();

  const done = h.store.getCard(card.id);
  assert.equal(done.turns[0].status, "ready");
  assert.equal(done.turns[0].answer, "The caller retries.");
  assert.equal(done.turns[0].unread, true);
  assert.equal(done.turns[0].answerClipped, false);
  assert.deepEqual(done.turns[0].usage, { tokens: 12, cost: 0.004 });
  assert.equal(done.turns[0].completedAt, h.clock);
  assert.equal(h.timers.size, 0);
  assert.deepEqual(h.controller.jobs(), { running: 0, waiting: 0, perScope: {} });
});

test("ask without a scope uses currentScope and reports no_session cleanly", async () => {
  const inferred = scope("inferred");
  const h = makeHarness({ currentScope: inferred });
  const result = await h.controller.ask({ question: "q", mode: "blank" });
  assert.equal(result.ok, true);
  assert.deepEqual(result.card.scope, inferred);
  assert.equal(h.calls.currentScope, 1);
  h.resolveAllFrozen();
  await h.controller.whenIdle();

  const none = makeHarness({ currentScope: null });
  const missing = await none.controller.ask({ question: "q" });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "no_session");
  assert.match(missing.error.message, /Open a session/);
  assert.equal(none.calls.currentScope, 1);
  assert.equal(none.calls.readNearby, 0);
  assert.equal(none.calls.resolveModel, 0);
  assert.equal(none.calls.generateFrozen, 0);
  assert.equal(none.store.cards.length, 0);
  assert.equal(activeJobs(none.controller), 0);
});

test("empty and oversized questions are rejected before any host access", async () => {
  const h = makeHarness();
  const before = { ...h.calls };

  for (const question of ["", "   ", "\n\t "]) {
    const result = await h.controller.ask({ question });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "empty_question");
  }
  const large = await h.controller.ask({ question: "x".repeat(4097) });
  assert.equal(large.ok, false);
  assert.equal(large.error.code, "question_too_large");
  assert.match(large.error.message, /4096/);

  const badMode = await h.controller.ask({ question: "q", mode: "unexpected" });
  assert.equal(badMode.ok, false);
  assert.equal(badMode.error.code, "invalid_mode");

  assert.deepEqual(h.calls, before);
  assert.equal(h.calls.currentScope, 0);
  assert.equal(h.store.cards.length, 0);
  assert.equal(activeJobs(h.controller), 0);

  // The documented ceiling is inclusive.
  const boundary = await h.controller.ask({
    question: "x".repeat(4096),
    scope: scope("boundary"),
    mode: "blank",
  });
  assert.equal(boundary.ok, true);
  h.resolveFrozen(0, { text: "ok" });
  await h.controller.whenIdle();
});

test("blank reads no messages and picked sends only the chosen excerpts", async () => {
  const h = makeHarness();
  const blank = await h.controller.ask({
    question: "What does exponential backoff mean?",
    scope: scope("blank"),
    mode: "blank",
  });
  assert.equal(blank.ok, true);
  assert.equal(h.calls.readNearby, 0);
  assert.equal(blank.card.packet.mode, "blank");
  assert.deepEqual(blank.card.packet.excerpts, []);
  assert.ok(h.frozen[0].req.prompt.includes("<excerpts>\n</excerpts>"));
  assert.equal(h.used.has("readNearby"), false);

  h.resolveFrozen(0, { text: "A growing delay." });
  await h.controller.whenIdle();

  const picked = await h.controller.ask({
    question: "Which part matters?",
    scope: scope("picked"),
    mode: "picked",
    selections: [
      {
        sourceKey: "m1:user",
        messageID: "m1",
        role: "user",
        text: "First picked.",
        created: 1,
      },
      { localKey: "paste-1", role: "user", text: "Pasted by the user." },
    ],
  });
  assert.equal(picked.ok, true);
  assert.equal(h.calls.readNearby, 0);
  assert.equal(picked.card.packet.mode, "picked");
  assert.ok(h.frozen[1].req.prompt.includes("First picked."));
  assert.ok(h.frozen[1].req.prompt.includes("Pasted by the user."));
  h.resolveFrozen(1, { text: "The first one." });

  await h.controller.whenIdle();

  const cardsBefore = h.store.cards.length;
  const frozenBefore = h.frozen.length;
  const request = "x".repeat(3073);
  const tooLarge = await h.controller.ask({
    question: "q",
    scope: scope("picked-large"),
    mode: "picked",
    selections: [{ localKey: "big", role: "user", text: request }],
  });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.error.code, "excerpt_too_large");

  const noSelection = await h.controller.ask({
    question: "q",
    scope: scope("picked-empty"),
    mode: "picked",
    selections: [],
  });
  assert.equal(noSelection.ok, false);
  assert.equal(noSelection.error.code, "selections_required");

  assert.equal(h.store.cards.length, cardsBefore);
  assert.equal(h.frozen.length, frozenBefore);
  assert.equal(h.calls.readNearby, 0);
  assert.equal(activeJobs(h.controller), 0);
});

test("follow-up reuses byte-identical excerpts and prior side turns after parent progress", async () => {
  const h = makeHarness();
  const s = scope("follow-up");
  const asked = await h.controller.ask({
    question: "Which layer owns retries?",
    scope: s,
  });
  h.resolveFrozen(0, { text: "The caller retries." });
  await h.controller.whenIdle();

  const card = h.store.getCard(asked.card.id);
  const firstRequest = h.frozen[0].req.prompt;
  const frozenPacket = card.packet;

  h.messages = [
    {
      id: "m9",
      type: "user",
      text: "PARENT_MOVED_ON_MARKER: the worker changed.",
      time: { created: 9 },
    },
  ];

  const followed = await h.controller.followUp({
    cardID: card.id,
    question: "Even on a timeout?",
    style: "challenge",
  });
  assert.equal(followed.ok, true);
  assert.equal(followed.card.turns.length, 2);
  assert.equal(followed.turn.status, "asking");
  assert.equal(h.frozen.length, 2);

  const secondRequest = h.frozen[1].req.prompt;
  assert.equal(excerptsOf(secondRequest), excerptsOf(firstRequest));
  assert.ok(
    secondRequest.includes(
      "<turn><question>Which layer owns retries?</question><answer>The caller retries.</answer></turn>",
    ),
  );
  assert.ok(!secondRequest.includes("PARENT_MOVED_ON_MARKER"));
  assert.ok(secondRequest.includes("strongest counterexample"));
  assert.ok(secondRequest.includes("<question>Even on a timeout?</question>"));

  // The override is per-turn; the card keeps its original style.
  assert.equal(h.store.getCard(card.id).style, "direct");
  assert.equal(h.store.getCard(card.id).turns[1].style, "challenge");
  assert.deepEqual(h.store.getCard(card.id).packet, frozenPacket);
  assert.equal(h.calls.readNearby, 1);
  assert.equal(h.calls.resolveModel, 1);

  h.resolveFrozen(1, { text: "Yes, the same retry path." });
  await h.controller.whenIdle();
  assert.equal(h.store.getCard(card.id).turns[1].answer, "Yes, the same retry path.");
  assert.equal(h.store.getCard(card.id).turns[1].unread, true);
});

test("follow-up failures and live follow-ups are explicit", async () => {
  const h = makeHarness();
  const missing = await h.controller.followUp({ cardID: "nope", question: "q" });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "not_found");

  const live = await h.controller.askLive({
    question: "  What is backoff?  ",
    scope: scope("live-follow"),
  });
  assert.equal(live.ok, true);
  assert.equal(live.card.mode, "live");
  assert.equal(live.card.packet, null);
  assert.equal(live.card.model, null);
  assert.equal(live.card.turns[0].question, "What is backoff?");
  assert.equal(live.card.turns[0].request, "What is backoff?");
  assert.equal(h.calls.generateLive, 1);
  assert.equal(h.calls.generateFrozen, 0);
  assert.equal(h.calls.readNearby, 0);
  assert.equal(h.calls.resolveModel, 0);
  assert.deepEqual([...h.used].sort(), ["generateLive"]);
  assert.equal(h.live[0].req.sessionID, "live-follow");
  assert.equal(h.live[0].req.prompt, "What is backoff?");
  assert.equal(h.live[0].req.scope.sessionID, "live-follow");

  h.resolveLive(0, { text: "Waiting longer.", tokens: 5, cost: 0.01 });
  await h.controller.whenIdle();
  const liveCard = h.store.getCard(live.card.id);
  assert.equal(liveCard.turns[0].answer, "Waiting longer.");
  assert.deepEqual(liveCard.turns[0].usage, { tokens: 5, cost: 0.01 });

  const followed = await h.controller.followUp({ cardID: liveCard.id, question: "why?" });
  assert.equal(followed.ok, false);
  assert.equal(followed.error.code, "not_followable");
  assert.equal(h.store.getCard(liveCard.id).turns.length, 1);
  assert.equal(h.calls.generateLive, 1);
});

test("queue: two running, three waiting, the next request is busy", async () => {
  const h = makeHarness();
  const scopes = Array.from({ length: 6 }, (_, index) => scope(`queue-${index}`));
  const results = [];
  for (let index = 0; index < 5; index += 1) {
    results.push(
      await h.controller.ask({
        question: `queue question ${index}`,
        scope: scopes[index],
        mode: "blank",
      }),
    );
  }
  assert.equal(results.every((result) => result.ok), true);
  assert.deepEqual(h.controller.jobs().running, 2);
  assert.deepEqual(h.controller.jobs().waiting, 3);
  assert.equal(h.frozen.length, 2);
  for (let index = 0; index < 5; index += 1) {
    const entry = h.controller.jobs().perScope[createScopeKey(scopes[index])];
    assert.deepEqual(entry, index < 2 ? { running: 1, waiting: 0 } : { running: 0, waiting: 1 });
  }

  const cardsBefore = h.store.cards.length;
  const sixth = await h.controller.ask({
    question: "queue question 5",
    scope: scopes[5],
    mode: "blank",
  });
  assert.equal(sixth.ok, false);
  assert.equal(sixth.error.code, "busy");
  assert.ok(sixth.error.message.length > 10);
  assert.equal(h.store.cards.length, cardsBefore);
  assert.equal(h.controller.jobs().running, 2);
  assert.equal(h.controller.jobs().waiting, 3);

  // The oldest waiter takes the next free slot, not the newest.
  h.resolveFrozen(0, { text: "first done" });
  await h.flush();
  assert.equal(h.controller.jobs().running, 2);
  assert.equal(h.controller.jobs().waiting, 2);
  assert.equal(h.frozen.length, 3);
  assert.ok(h.frozen[2].req.prompt.includes("<question>queue question 2</question>"));
  assert.ok(!h.frozen[2].req.prompt.includes("<question>queue question 4</question>"));

  await h.resolveAllFrozen();
  assert.deepEqual(h.controller.jobs(), { running: 0, waiting: 0, perScope: {} });
  assert.equal(h.store.cards.length, 5);
  assert.equal(h.store.cards.filter((card) => card.turns[0].status === "ready").length, 5);
});

test("a queued card keeps the message anchor it captured", async () => {
  const h = makeHarness();
  const scopes = Array.from({ length: 4 }, (_, index) => scope(`anchor-${index}`));
  for (let index = 0; index < 3; index += 1) {
    const result = await h.controller.ask({
      question: `anchor ${index}`,
      scope: scopes[index],
    });
    assert.equal(result.ok, true);
  }
  assert.equal(h.controller.jobs().running, 2);
  assert.equal(h.controller.jobs().waiting, 1);

  // The fourth request is a second waiter. Its packet and request are built
  // now, before a slot exists, and must not be rebuilt when it starts later.
  const fourth = await h.controller.ask({
    question: "anchor 3",
    scope: scopes[3],
  });
  assert.equal(fourth.ok, true);
  assert.equal(h.controller.jobs().waiting, 2);
  assert.equal(h.calls.readNearby, 4);
  const capturedRequest = h.store.getCard(fourth.card.id).turns[0].request;
  assert.ok(capturedRequest.includes("The caller owns retries."));

  h.messages = [
    {
      id: "m20",
      type: "user",
      text: "ANCHOR_MOVED_ON_MARKER",
      time: { created: 20 },
    },
  ];

  h.resolveFrozen(0, { text: "a" });
  await h.flush();
  assert.equal(h.frozen.length, 3);
  h.resolveFrozen(1, { text: "b" });
  await h.flush();
  assert.equal(h.frozen.length, 4);
  assert.equal(h.frozen[3].req.prompt, capturedRequest);
  assert.ok(!h.frozen[3].req.prompt.includes("ANCHOR_MOVED_ON_MARKER"));

  h.resolveFrozen(2, { text: "c" });
  h.resolveFrozen(3, { text: "d" });
  await h.controller.whenIdle();
  assert.equal(activeJobs(h.controller), 0);
});

test("one parent may queue several asides but runs one at a time", async () => {
  const h = makeHarness();
  const s = scope("same-parent");
  const first = await h.controller.ask({ question: "first", scope: s });
  assert.equal(first.ok, true);
  assert.equal(h.calls.readNearby, 1);
  assert.equal(h.controller.jobs().running, 1);
  assert.equal(h.controller.jobs().waiting, 0);

  const second = await h.controller.ask({ question: "second", scope: s });
  assert.equal(second.ok, true);
  assert.equal(h.calls.readNearby, 2);
  assert.equal(h.controller.jobs().running, 1);
  assert.equal(h.controller.jobs().waiting, 1);
  assert.equal(h.frozen.length, 1); // only the first has started
  assert.equal(h.store.cards.length, 2);

  // Another scope can still use the second running slot.
  const other = await h.controller.ask({
    question: "other",
    scope: scope("other-parent"),
  });
  assert.equal(other.ok, true);
  assert.equal(h.controller.jobs().running, 2);
  assert.equal(h.controller.jobs().waiting, 1);

  // The second same-parent card waits for the first to release the scope.
  h.resolveFrozen(0, { text: "first done" });
  await h.flush();
  assert.equal(h.controller.jobs().running, 2);
  assert.equal(h.controller.jobs().waiting, 0);
  assert.equal(h.frozen.length, 3);
  assert.ok(h.frozen[2].req.prompt.includes("<question>second</question>"));
  assert.ok(!h.frozen[2].req.prompt.includes("<question>other</question>"));

  h.resolveFrozen(1, { text: "other done" });
  h.resolveFrozen(2, { text: "second done" });
  await h.controller.whenIdle();
});

test("an older same-parent capture starts before a newer prepared waiter", async () => {
  let releaseFirst;
  let nearbyCalls = 0;
  const h = makeHarness({
    readNearby: () => {
      nearbyCalls += 1;
      if (nearbyCalls === 1) {
        return new Promise((resolve) => {
          releaseFirst = resolve;
        });
      }
      return { messages: defaultMessages() };
    },
  });

  const pendingFirst = h.controller.ask({
    question: "older",
    scope: scope("same-order"),
    mode: "nearby",
  });
  assert.equal(typeof releaseFirst, "function");
  assert.equal(h.controller.jobs().waiting, 1);
  assert.equal(h.frozen.length, 0);

  const second = await h.controller.ask({
    question: "newer",
    scope: scope("same-order"),
    mode: "nearby",
  });
  assert.equal(second.ok, true);
  assert.equal(h.calls.readNearby, 2);
  // The newer capture is prepared, but the older reserved capture owns the
  // scope's next slot.
  assert.equal(h.frozen.length, 0);
  assert.equal(h.controller.jobs().waiting, 2);

  releaseFirst({ messages: defaultMessages() });
  const first = await pendingFirst;
  assert.equal(first.ok, true);
  await h.flush();
  assert.equal(h.frozen.length, 1);
  assert.ok(h.frozen[0].req.prompt.includes("<question>older</question>"));
  assert.equal(h.controller.jobs().running, 1);
  assert.equal(h.controller.jobs().waiting, 1);

  await h.resolveAllFrozen();
  assert.equal(activeJobs(h.controller), 0);
});

test("cancel while waiting removes the job without creating a controller", async () => {
  const h = makeHarness();
  const scopes = Array.from({ length: 3 }, (_, index) => scope(`cancel-wait-${index}`));
  const cards = [];
  for (let index = 0; index < 3; index += 1) {
    const result = await h.controller.ask({
      question: `cw${index}`,
      scope: scopes[index],
      mode: "blank",
    });
    cards.push(result.card);
  }
  assert.equal(h.controller.jobs().running, 2);
  assert.equal(h.controller.jobs().waiting, 1);
  assert.equal(h.timers.size, 2);

  const waiter = cards[2];
  assert.equal(
    h.controller.cancel({ cardID: waiter.id, turnID: waiter.turns[0].id }),
    true,
  );
  const cancelled = h.store.getCard(waiter.id).turns[0];
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.unread, false);
  assert.equal(cancelled.answer, "");
  assert.notEqual(cancelled.completedAt, null);
  assert.equal(h.timers.size, 2);
  assert.equal(h.controller.jobs().waiting, 0);
  assert.equal(h.controller.jobs().running, 2);
  assert.equal(
    h.controller.cancel({ cardID: waiter.id, turnID: waiter.turns[0].id }),
    false,
  );
  assert.equal(h.controller.cancel({ cardID: "missing", turnID: "missing" }), false);

  h.resolveFrozen(0, { text: "one" });
  await h.flush();
  assert.equal(h.frozen.length, 2); // the cancelled waiter never started
  assert.equal(h.store.getCard(waiter.id).turns[0].status, "cancelled");

  await h.resolveAllFrozen();
  assert.equal(activeJobs(h.controller), 0);
});

test("cancel while running settles locally and commits no answer", async () => {
  const h = makeHarness();
  const asked = await h.controller.ask({
    question: "cancel me",
    scope: scope("cancel-run"),
    mode: "blank",
  });
  const cardID = asked.card.id;
  const turnID = asked.card.turns[0].id;
  const signal = h.frozen[0].opts.signal;

  assert.equal(signal.aborted, false);
  assert.equal(h.controller.cancel({ cardID, turnID }), true);
  assert.equal(signal.aborted, true);

  // The turn is cancelled immediately even though the provider is pending.
  let turn = h.store.getCard(cardID).turns[0];
  assert.equal(turn.status, "cancelled");
  assert.equal(turn.answer, "");
  assert.equal(turn.unread, false);
  assert.equal(turn.error, null);
  assert.equal(h.timers.size, 0);
  assert.equal(h.controller.jobs().running, 0);
  assert.equal(h.controller.jobs().waiting, 0);
  await h.controller.whenIdle();

  // A late provider answer cannot overwrite the cancelled turn.
  h.resolveFrozen(0, { text: "this must not be visible" });
  await h.flush();
  turn = h.store.getCard(cardID).turns[0];
  assert.equal(turn.status, "cancelled");
  assert.equal(turn.answer, "");
  assert.equal(h.calls.generateFrozen, 1);
  assert.deepEqual([...h.used].sort(), ["generateFrozen", "resolveModel"]);
  assert.equal(h.calls.readNearby, 0);
});

test("no watchdog is scheduled when timeoutMs is omitted; Stop still cancels", async () => {
  const h = makeHarness({ omitTimeout: true });
  const asked = await h.controller.ask({
    question: "healthy but slow",
    scope: scope("no-timeout"),
    mode: "blank",
  });

  // No timer exists at all, let alone one at the former 90 s window. Firing
  // every fake timer and pretending the clock jumped cannot abort the request.
  assert.equal(h.timers.size, 0);
  const [entry] = h.frozen;
  assert.equal(entry.opts.signal.aborted, false);
  assert.equal(h.controller.jobs().running, 1);
  h.fireTimers();
  assert.equal(entry.opts.signal.aborted, false);
  assert.equal(h.store.getCard(asked.card.id).turns[0].status, "asking");

  // The deferred host call resolves normally after that window.
  h.resolveFrozen(0, { text: "4" });
  await h.flush();
  const ready = h.store.getCard(asked.card.id).turns[0];
  assert.equal(ready.status, "ready");
  assert.equal(ready.answer, "4");
  assert.equal(h.timers.size, 0);

  // Stop still aborts a deferred request and frees the slot without a watchdog.
  const second = await h.controller.ask({
    question: "stop me",
    scope: scope("no-timeout-stop"),
    mode: "blank",
  });
  const stopSignal = h.frozen[1].opts.signal;
  const idle = h.controller.whenIdle();
  assert.equal(h.timers.size, 0);
  assert.equal(
    h.controller.cancel({ cardID: second.card.id, turnID: second.card.turns[0].id }),
    true,
  );
  assert.equal(stopSignal.aborted, true);
  assert.equal(h.controller.jobs().running, 0);
  assert.equal(h.timers.size, 0);
  const cancelled = h.store.getCard(second.card.id).turns[0];
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.answer, "");
  await idle;
  assert.equal(activeJobs(h.controller), 0);
});

test("timeout settles locally, fails with timeout and does not retry", async () => {
  const h = makeHarness({ timeoutMs: 1234 });
  const asked = await h.controller.ask({
    question: "slow",
    scope: scope("timeout"),
    mode: "blank",
  });
  assert.equal(h.timers.size, 1);
  const [[, timer]] = [...h.timers];
  assert.equal(timer.ms, 1234);
  const signal = h.frozen[0].opts.signal;
  const idle = h.controller.whenIdle();

  timer.fn();
  assert.equal(signal.aborted, true);

  // The failure is committed immediately; abort is only best effort.
  let turn = h.store.getCard(asked.card.id).turns[0];
  assert.equal(turn.status, "failed");
  assert.deepEqual(turn.error, { code: "timeout", message: "The request timed out." });
  assert.equal(turn.unread, false);
  assert.equal(turn.answer, "");
  assert.equal(h.timers.size, 0);
  assert.equal(h.controller.jobs().running, 0);
  await idle;

  // The provider answers late anyway; the result is ignored.
  h.resolveFrozen(0, { text: "late answer" });
  await h.flush();
  turn = h.store.getCard(asked.card.id).turns[0];
  assert.equal(turn.status, "failed");
  assert.equal(turn.answer, "");
  assert.equal(turn.error.code, "timeout");
  assert.equal(h.calls.generateFrozen, 1);
  assert.equal(h.store.getCard(asked.card.id).turns.length, 1);
});

test("timeout frees the slot when the host never settles", async () => {
  const h = makeHarness({ generateFrozen: () => new Promise(() => {}) });
  const asked = await h.controller.ask({
    question: "never",
    scope: scope("never-timeout"),
    mode: "blank",
  });
  assert.equal(h.controller.jobs().running, 1);
  const idle = h.controller.whenIdle();
  h.fireTimers();

  const turn = h.store.getCard(asked.card.id).turns[0];
  assert.equal(turn.status, "failed");
  assert.equal(turn.error.code, "timeout");
  assert.equal(h.controller.jobs().running, 0);
  assert.equal(h.timers.size, 0);
  await idle;
  assert.equal(activeJobs(h.controller), 0);
});

test("running cancel frees the slot when the host never settles", async () => {
  const h = makeHarness({ generateFrozen: () => new Promise(() => {}) });
  const asked = await h.controller.ask({
    question: "never cancel",
    scope: scope("never-cancel"),
    mode: "blank",
  });
  const idle = h.controller.whenIdle();
  assert.equal(
    h.controller.cancel({ cardID: asked.card.id, turnID: asked.card.turns[0].id }),
    true,
  );
  const turn = h.store.getCard(asked.card.id).turns[0];
  assert.equal(turn.status, "cancelled");
  assert.equal(turn.answer, "");
  assert.equal(h.controller.jobs().running, 0);
  assert.equal(h.timers.size, 0);
  await idle;
  assert.equal(activeJobs(h.controller), 0);
});

test("external signal abort settles running work when the host ignores abort", async () => {
  const h = makeHarness();
  const source = new AbortController();
  const asked = await h.controller.ask({
    question: "external abort",
    scope: scope("external-abort"),
    mode: "blank",
    signal: source.signal,
  });
  assert.equal(h.controller.jobs().running, 1);
  const idle = h.controller.whenIdle();
  assert.equal(h.frozen[0].opts.signal.aborted, false);

  source.abort();
  assert.equal(h.frozen[0].opts.signal.aborted, true);
  let turn = h.store.getCard(asked.card.id).turns[0];
  assert.equal(turn.status, "failed");
  assert.equal(turn.error.code, "aborted");
  assert.equal(h.controller.jobs().running, 0);
  assert.equal(h.timers.size, 0);
  await idle;

  // The provider answers late; it cannot overwrite the aborted attempt.
  h.resolveFrozen(0, { text: "late answer" });
  await h.flush();
  turn = h.store.getCard(asked.card.id).turns[0];
  assert.equal(turn.status, "failed");
  assert.equal(turn.answer, "");
  assert.equal(turn.error.code, "aborted");
  assert.equal(h.calls.generateFrozen, 1);
});

test("a signal aborted during setup releases without calling the host", async () => {
  const h = makeHarness();
  const source = new AbortController();
  const off = h.store.subscribe((event) => {
    if (event.type === "turn_added" && !source.signal.aborted) source.abort();
  });
  const asked = await h.controller.ask({
    question: "setup abort",
    scope: scope("setup-abort"),
    mode: "blank",
    signal: source.signal,
  });
  off();

  assert.equal(asked.ok, false);
  assert.equal(asked.error.code, "aborted");
  assert.equal(h.store.cards.length, 0);
  assert.equal(h.calls.generateFrozen, 0);
  assert.equal(h.controller.jobs().running, 0);
  assert.equal(h.controller.jobs().waiting, 0);
  assert.equal(h.timers.size, 0);
  await h.controller.whenIdle();
});

test("aborting a waiting same-parent request fails that turn and frees its queue slot", async () => {
  const h = makeHarness();
  const s = scope("queued-abort");
  const source = new AbortController();
  const first = await h.controller.ask({ question: "first", scope: s, mode: "blank" });
  assert.equal(first.ok, true);
  const second = await h.controller.ask({
    question: "second",
    scope: s,
    mode: "blank",
    signal: source.signal,
  });
  assert.equal(second.ok, true);
  assert.equal(h.controller.jobs().running, 1);
  assert.equal(h.controller.jobs().waiting, 1);

  source.abort();
  await h.flush();

  const secondTurn = h.store.getCard(second.card.id).turns[0];
  assert.equal(secondTurn.status, "failed");
  assert.equal(secondTurn.error.code, "aborted");
  assert.equal(secondTurn.unread, false);
  assert.equal(h.controller.jobs().running, 1);
  assert.equal(h.controller.jobs().waiting, 0);
  assert.equal(h.frozen.length, 1); // the aborted waiter never started

  const firstTurn = h.store.getCard(first.card.id).turns[0];
  assert.equal(firstTurn.status, "asking");
  assert.equal(firstTurn.answer, "");

  // Freeing the first slot must not resurrect or overwrite the aborted waiter.
  h.resolveFrozen(0, { text: "first done" });
  await h.flush();
  assert.equal(h.frozen.length, 1);
  assert.equal(h.store.getCard(second.card.id).turns[0].status, "failed");
  assert.equal(h.store.getCard(second.card.id).turns[0].answer, "");
  await h.controller.whenIdle();
});

test("aborting a reserved capture frees admission and creates no card", async () => {
  let finish;
  const h = makeHarness({
    readNearby: () => new Promise((resolve) => {
      finish = resolve;
    }),
  });
  const source = new AbortController();
  const pending = h.controller.ask({
    question: "reserved abort",
    scope: scope("reserved-abort"),
    signal: source.signal,
  });
  assert.equal(typeof finish, "function");
  assert.equal(h.controller.jobs().waiting, 1);
  assert.equal(h.store.cards.length, 0);

  source.abort();
  // The ask resolves promptly even though readNearby is still pending.
  const asked = await pending;
  assert.equal(asked.ok, false);
  assert.equal(asked.error.code, "aborted");
  assert.equal(h.controller.jobs().running, 0);
  assert.equal(h.controller.jobs().waiting, 0);
  assert.equal(h.store.cards.length, 0);
  assert.equal(h.calls.generateFrozen, 0);
  assert.equal(h.calls.readNearby, 1);

  // The host read resolves late; it cannot create a card or start generation.
  finish({ messages: defaultMessages() });
  await h.flush();
  assert.equal(h.store.cards.length, 0);
  assert.equal(h.calls.generateFrozen, 0);
  await h.controller.whenIdle();
});

test("aborting during pending model resolution resolves ask promptly", async () => {
  let finishRead;
  let finishModel;
  const h = makeHarness({
    readNearby: () => new Promise((resolve) => {
      finishRead = resolve;
    }),
    resolveModel: () => new Promise((resolve) => {
      finishModel = resolve;
    }),
  });
  const source = new AbortController();
  const pending = h.controller.ask({
    question: "model abort",
    scope: scope("model-abort"),
    signal: source.signal,
  });
  assert.equal(typeof finishRead, "function");
  finishRead({ messages: defaultMessages() });
  await h.flush();
  assert.equal(typeof finishModel, "function");
  assert.equal(h.calls.resolveModel, 1);
  assert.equal(h.controller.jobs().waiting, 1);

  source.abort();
  const asked = await pending; // must resolve promptly, not wait for the host
  assert.equal(asked.ok, false);
  assert.equal(asked.error.code, "aborted");
  assert.equal(h.store.cards.length, 0);
  assert.equal(h.calls.generateFrozen, 0);
  assert.equal(h.controller.jobs().running, 0);
  assert.equal(h.controller.jobs().waiting, 0);
  await h.controller.whenIdle();

  // A late model resolution cannot revive the aborted request.
  finishModel({ providerID: "late", id: "late-model" });
  await h.flush();
  assert.equal(h.store.cards.length, 0);
  assert.equal(h.calls.generateFrozen, 0);
});

test("a signal already aborted before admission returns aborted with zero host calls", async () => {
  const h = makeHarness();
  const source = new AbortController();
  source.abort();
  const asked = await h.controller.ask({
    question: "pre-admission abort",
    mode: "nearby",
    signal: source.signal,
  });
  assert.equal(asked.ok, false);
  assert.equal(asked.error.code, "aborted");
  assert.equal(h.calls.currentScope, 0);
  assert.equal(h.calls.readNearby, 0);
  assert.equal(h.calls.generateFrozen, 0);
  assert.equal(h.calls.resolveModel, 0);
  assert.equal(h.store.cards.length, 0);
  assert.equal(h.controller.jobs().running, 0);
  assert.equal(h.controller.jobs().waiting, 0);
  await h.controller.whenIdle();
});

test("retry reuses the exact request and ignores the old attempt", async () => {
  const h = makeHarness();
  const asked = await h.controller.ask({
    question: "retry me",
    scope: scope("retry"),
  });
  const cardID = asked.card.id;
  const turnID = asked.card.turns[0].id;
  const firstRequest = h.frozen[0].req.prompt;
  const firstModel = h.frozen[0].req.model;
  const oldAttempt = h.store.getCard(cardID).turns[0].attemptID;

  h.rejectFrozen(0, { status: 403, message: "denied by the provider" });
  await h.controller.whenIdle();
  let turn = h.store.getCard(cardID).turns[0];
  assert.equal(turn.status, "failed");
  assert.equal(turn.error.code, "denied");
  assert.equal(turn.unread, false);
  assert.equal(h.calls.readNearby, 1);
  assert.equal(h.calls.resolveModel, 1);

  assert.deepEqual(h.controller.retry({ cardID, turnID }), { ok: true });
  assert.equal(h.frozen.length, 2);
  assert.equal(h.frozen[1].req.prompt, firstRequest);
  assert.deepEqual(h.frozen[1].req.model, firstModel);
  assert.equal(h.calls.readNearby, 1);
  assert.equal(h.calls.resolveModel, 1);

  turn = h.store.getCard(cardID).turns[0];
  assert.notEqual(turn.attemptID, oldAttempt);
  assert.equal(turn.status, "asking");
  const newAttempt = turn.attemptID;

  // A late completion from the first attempt cannot overwrite the retry.
  assert.equal(h.store.completeTurn(cardID, turnID, oldAttempt, { text: "stale" }), false);
  assert.equal(h.store.getCard(cardID).turns[0].status, "asking");

  h.resolveFrozen(1, { text: "fresh answer" });
  await h.controller.whenIdle();
  turn = h.store.getCard(cardID).turns[0];
  assert.equal(turn.status, "ready");
  assert.equal(turn.answer, "fresh answer");
  assert.equal(turn.attemptID, newAttempt);
  assert.equal(h.store.getCard(cardID).turns.length, 1);

  const refused = h.controller.retry({ cardID, turnID });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "not_retryable");
});

test("retry goes through the queue and leaves the turn failed when busy", async () => {
  const h = makeHarness();
  const scopes = Array.from({ length: 6 }, (_, index) => scope(`retry-busy-${index}`));
  for (let index = 0; index < 5; index += 1) {
    const result = await h.controller.ask({
      question: `rb${index}`,
      scope: scopes[index],
      mode: "blank",
    });
    assert.equal(result.ok, true);
  }
  const firstCard = h.store.cards.find((card) => card.question === "rb0");
  const firstTurn = firstCard.turns[0].id;

  // Failing the first attempt frees its slot for the oldest waiter.
  h.rejectFrozen(0, { status: 503, message: "unavailable" });
  await h.flush();
  assert.equal(h.store.getCard(firstCard.id).turns[0].status, "failed");
  assert.equal(h.controller.jobs().running, 2);
  assert.equal(h.controller.jobs().waiting, 2);

  // Fill the third waiting slot.
  const sixth = await h.controller.ask({
    question: "rb5",
    scope: scopes[5],
    mode: "blank",
  });
  assert.equal(sixth.ok, true);
  assert.equal(h.controller.jobs().waiting, 3);
  const frozenBefore = h.frozen.length;
  const attemptBefore = h.store.getCard(firstCard.id).turns[0].attemptID;

  const refused = h.controller.retry({ cardID: firstCard.id, turnID: firstTurn });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "busy");
  assert.equal(h.store.getCard(firstCard.id).turns[0].status, "failed");
  assert.equal(h.frozen.length, frozenBefore);
  assert.equal(h.store.getCard(firstCard.id).turns[0].attemptID, attemptBefore);

  await h.resolveAllFrozen();
  assert.equal(activeJobs(h.controller), 0);
  assert.equal(h.store.getCard(firstCard.id).turns[0].status, "failed");
});

test("live retry goes back through generateLive, never the frozen path", async () => {
  const h = makeHarness();
  const asked = await h.controller.askLive({
    question: "live retry",
    scope: scope("live-retry"),
  });
  const cardID = asked.card.id;
  const turnID = asked.card.turns[0].id;
  h.rejectLive(0, { status: 503, message: "unavailable" });
  await h.controller.whenIdle();
  assert.equal(h.store.getCard(cardID).turns[0].error.code, "network");

  assert.deepEqual(h.controller.retry({ cardID, turnID }), { ok: true });
  assert.equal(h.live.length, 2);
  assert.equal(h.live[1].req.prompt, "live retry");
  assert.equal(h.calls.generateFrozen, 0);
  h.resolveLive(1, { text: "live answer" });
  await h.controller.whenIdle();
  assert.equal(h.store.getCard(cardID).turns[0].status, "ready");
  assert.equal(h.store.getCard(cardID).turns[0].answer, "live answer");
});

test("previewAgain is free and reports stable source additions and removals", async () => {
  const h = makeHarness();
  const asked = await h.controller.ask({
    question: "Which layer owns retries?",
    scope: scope("preview"),
  });
  h.resolveFrozen(0, { text: "The caller." });
  await h.controller.whenIdle();
  const card = h.store.getCard(asked.card.id);
  const originalPacket = card.packet;

  h.messages = [
    {
      id: "m5",
      type: "user",
      text: "A newly added paragraph.",
      time: { created: 5 },
    },
    {
      id: "m2",
      type: "assistant",
      time: { created: 2, completed: 2.5 },
      content: [{ type: "text", text: "An edited paragraph." }],
    },
    {
      id: "m3",
      type: "user",
      text: "The caller owns retries.",
      time: { created: 3 },
    },
  ];

  const preview = await h.controller.previewAgain({ cardID: card.id });
  assert.equal(preview.ok, true);
  assert.equal(preview.packet.mode, "nearby");
  assert.deepEqual(preview.compare.added.map((item) => item.text), ["A newly added paragraph."]);
  assert.deepEqual(preview.compare.edited.map((item) => item.text), ["An edited paragraph."]);
  assert.deepEqual(
    preview.compare.removed.map((item) => item.text).sort(),
    ["Keep the caller simple.", "Retries stay inside the worker."].sort(),
  );
  assert.equal(preview.compare.unchanged.length, 1);
  assert.equal(preview.compare.unchanged[0].text, "The caller owns retries.");

  assert.equal(h.calls.generateFrozen, 1);
  assert.equal(h.calls.resolveModel, 1);
  assert.equal(h.store.cards.length, 1);
  assert.equal(activeJobs(h.controller), 0);
  assert.equal(h.calls.readNearby, 2);
  assert.deepEqual(h.store.getCard(card.id).packet, originalPacket);

  // Picked previews need the surviving selections and never call the model.
  const picked = await h.controller.ask({
    question: "picked preview",
    scope: scope("preview-picked"),
    mode: "picked",
    selections: [{ sourceKey: "m1:user", role: "user", text: "Original pick", created: 1 }],
  });
  h.resolveFrozen(1, { text: "picked answer" });
  await h.controller.whenIdle();
  const pickedCard = h.store.getCard(picked.card.id);

  const noSelections = await h.controller.previewAgain({ cardID: pickedCard.id });
  assert.equal(noSelections.ok, false);
  assert.equal(noSelections.error.code, "selections_required");

  const pickedPreview = await h.controller.previewAgain({
    cardID: pickedCard.id,
    selections: [
      { sourceKey: "m1:user", role: "user", text: "Edited pick", created: 1 },
      { localKey: "paste-1", role: "user", text: "New paste" },
    ],
  });
  assert.equal(pickedPreview.ok, true);
  assert.equal(pickedPreview.packet.mode, "picked");
  assert.deepEqual(pickedPreview.compare.edited.map((item) => item.text), ["Edited pick"]);
  assert.deepEqual(pickedPreview.compare.added.map((item) => item.text), ["New paste"]);
  assert.equal(h.calls.generateFrozen, 2);

  // Blank previews are empty and read nothing.
  const blank = await h.controller.ask({
    question: "blank preview",
    scope: scope("preview-blank"),
    mode: "blank",
  });
  h.resolveFrozen(2, { text: "blank answer" });
  await h.controller.whenIdle();
  const blankPreview = await h.controller.previewAgain({ cardID: blank.card.id });
  assert.equal(blankPreview.ok, true);
  assert.equal(blankPreview.packet.mode, "blank");
  assert.deepEqual(blankPreview.compare, { added: [], removed: [], edited: [], unchanged: [] });
  assert.equal(h.calls.readNearby, 2); // only the two nearby reads above

  // Live has no packet to recapture.
  const live = await h.controller.askLive({
    question: "live preview",
    scope: scope("preview-live"),
  });
  h.resolveLive(0, { text: "live answer" });
  await h.controller.whenIdle();
  const livePreview = await h.controller.previewAgain({ cardID: live.card.id });
  assert.equal(livePreview.ok, false);
  assert.equal(livePreview.error.code, "not_followable");
  assert.equal(h.calls.generateFrozen, 3);
});

test("startAgain creates a linked sibling with no imported answer", async () => {
  const h = makeHarness();
  const asked = await h.controller.ask({
    question: "Which layer owns retries?",
    scope: scope("again"),
  });
  h.resolveFrozen(0, { text: "The caller." });
  await h.controller.whenIdle();
  const origin = h.store.getCard(asked.card.id);

  h.messages = [
    {
      id: "m7",
      type: "user",
      text: "A newly added paragraph.",
      time: { created: 7 },
    },
    {
      id: "m2",
      type: "assistant",
      time: { created: 2, completed: 2.5 },
      content: [{ type: "text", text: "An edited paragraph." }],
    },
  ];
  const preview = await h.controller.previewAgain({ cardID: origin.id });
  const started = await h.controller.startAgain({
    cardID: origin.id,
    packet: preview.packet,
  });
  assert.equal(started.ok, true);
  const sibling = h.store.getCard(started.card.id);
  assert.notEqual(sibling.id, origin.id);
  assert.equal(sibling.comparedTo, origin.id);
  assert.equal(sibling.question, origin.question);
  assert.equal(sibling.style, origin.style);
  assert.deepEqual(sibling.model, origin.model);
  assert.equal(sibling.turns.length, 1);
  assert.deepEqual(sibling.packet, preview.packet);
  assert.equal(h.frozen.length, 2);
  assert.equal(h.calls.readNearby, 2); // ask + preview, never startAgain
  assert.ok(!h.frozen[1].req.prompt.includes("<turn>"));
  assert.ok(h.frozen[1].req.prompt.includes("A newly added paragraph."));
  assert.ok(h.frozen[1].req.prompt.includes("An edited paragraph."));
  assert.ok(!h.frozen[1].req.prompt.includes("The worker makes one attempt."));

  h.resolveFrozen(1, { text: "A new conclusion." });
  await h.controller.whenIdle();
  assert.equal(h.store.getCard(sibling.id).turns[0].answer, "A new conclusion.");
  assert.equal(h.store.getCard(origin.id).turns[0].answer, "The caller.");

  const missingPacket = await h.controller.startAgain({ cardID: origin.id });
  assert.equal(missingPacket.ok, false);
  assert.equal(missingPacket.error.code, "packet_required");

  const live = await h.controller.askLive({ question: "live", scope: scope("again-live") });
  h.resolveLive(0, { text: "live" });
  await h.controller.whenIdle();
  const liveAgain = await h.controller.startAgain({
    cardID: live.card.id,
    packet: preview.packet,
  });
  assert.equal(liveAgain.ok, false);
  assert.equal(liveAgain.error.code, "not_followable");
});

test("startAgain refuses foreign-scope and mode-mismatched packets before building", async () => {
  const requests = [];
  const h = makeHarness({
    generateFrozen: (req) => {
      requests.push(req);
      return Promise.resolve({ text: "answer" });
    },
  });

  const a = await h.controller.ask({ question: "a", scope: scope("A"), mode: "blank" });
  await h.controller.whenIdle();
  const b = await h.controller.ask({
    question: "b",
    scope: scope("B"),
    mode: "picked",
    selections: [{ localKey: "b", role: "user", text: "B SECRET" }],
  });
  await h.controller.whenIdle();
  assert.equal(requests.length, 2);
  assert.equal(h.store.cards.length, 2);

  const foreign = await h.controller.startAgain({
    cardID: a.card.id,
    packet: b.card.packet,
  });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.error.code, "scope_mismatch");
  assert.equal(h.store.cards.length, 2);
  assert.equal(requests.length, 2);
  assert.equal(activeJobs(h.controller), 0);

  const nearby = await h.controller.ask({ question: "nearby", scope: scope("C") });
  await h.controller.whenIdle();
  assert.equal(requests.length, 3);
  const blankPacket = buildBlankPacket({ scope: nearby.card.scope });
  const wrongMode = await h.controller.startAgain({
    cardID: nearby.card.id,
    packet: blankPacket,
  });
  assert.equal(wrongMode.ok, false);
  assert.equal(wrongMode.error.code, "packet_mismatch");
  assert.equal(h.store.cards.length, 3);
  assert.equal(requests.length, 3);
  assert.equal(activeJobs(h.controller), 0);
});

test("nearby honors the recentMessages setting", async () => {
  const h = makeHarness({ settings: { recentMessages: 1 } });
  const asked = await h.controller.ask({ question: "q", scope: scope("recent") });
  assert.equal(asked.ok, true);
  assert.equal(asked.card.packet.excerpts.length, 1);
  await h.resolveAllFrozen();
  assert.equal(activeJobs(h.controller), 0);
});

test("an in-flight ask uses the settings snapshot taken at submission", async () => {
  let finish;
  const custom = {
    id: "snapshot",
    label: "Snapshot",
    instruction: "SNAPSHOT INSTRUCTION ONLY",
  };
  const h = makeHarness({
    settings: {
      recentMessages: 2,
      style: "snapshot",
      model: { providerID: "snap", id: "snapshot-model" },
      customStyles: [custom],
    },
    readNearby: () => new Promise((resolve) => {
      finish = resolve;
    }),
  });
  const pending = h.controller.ask({
    question: "settings snapshot",
    scope: scope("settings-snap"),
  });
  assert.equal(typeof finish, "function");

  // Mutate every effective field while the capture is in flight.
  h.settings.recentMessages = 5;
  h.settings.style = "challenge";
  h.settings.customStyles = [];
  h.settings.model = { providerID: "mutated", id: "mutated-model" };

  const messages = Array.from({ length: 6 }, (_, index) => ({
    id: `s${index}`,
    type: "user",
    text: `snapshot message ${index}`,
    time: { created: 6 - index },
  }));
  finish({ messages });

  const asked = await pending;
  assert.equal(asked.ok, true);
  assert.equal(asked.card.packet.excerpts.length, 2);
  assert.equal(asked.card.style, "snapshot");
  assert.ok(asked.card.turns[0].request.includes("SNAPSHOT INSTRUCTION ONLY"));
  assert.ok(!asked.card.turns[0].request.includes("strongest counterexample"));
  assert.deepEqual(h.modelPreferences[0], { providerID: "snap", id: "snapshot-model" });
  await h.resolveAllFrozen();
  assert.equal(activeJobs(h.controller), 0);
});

test("whenIdle waits for every scope and resolves immediately at rest", async () => {
  const h = makeHarness();
  await h.controller.whenIdle();

  const one = await h.controller.ask({ question: "one", scope: scope("idle-1"), mode: "blank" });
  await h.controller.ask({ question: "two", scope: scope("idle-2"), mode: "blank" });
  let settled = false;
  const idle = h.controller.whenIdle().then(() => {
    settled = true;
  });

  h.resolveFrozen(0, { text: "one done" });
  await h.flush();
  assert.equal(settled, false);
  assert.equal(h.controller.jobs().running, 1);
  assert.equal(h.store.getCard(one.card.id).turns[0].status, "ready");

  h.resolveFrozen(1, { text: "two done" });
  await idle;
  assert.equal(settled, true);
  assert.equal(h.controller.jobs().running, 0);
  assert.equal(h.controller.jobs().waiting, 0);
});

test("dispose cancels local work, clears timers and ignores late results", async () => {
  // A capture that is still in flight when the controller is disposed must not
  // create a card when it eventually resolves.
  let resolveCapture;
  const capturing = makeHarness({
    readNearby: () =>
      new Promise((resolve) => {
        resolveCapture = resolve;
      }),
  });
  const pendingAsk = capturing.controller.ask({
    question: "slow capture",
    scope: scope("dispose-capture"),
  });
  assert.equal(typeof resolveCapture, "function");
  assert.equal(capturing.controller.dispose(), true);
  resolveCapture({ messages: defaultMessages() });
  const abandoned = await pendingAsk;
  assert.equal(abandoned.ok, false);
  assert.equal(abandoned.error.code, "aborted");
  assert.equal(capturing.store.cards.length, 0);
  assert.equal(activeJobs(capturing.controller), 0);

  const h = makeHarness();
  const asked = await h.controller.ask({
    question: "running",
    scope: scope("dispose-run"),
    mode: "blank",
  });
  const signal = h.frozen[0].opts.signal;
  const idle = h.controller.whenIdle();
  assert.equal(h.controller.dispose(), true);
  assert.equal(signal.aborted, true);
  assert.equal(h.timers.size, 0);
  assert.equal(h.store.getCard(asked.card.id).turns[0].status, "cancelled");
  await idle;
  assert.equal(h.controller.jobs().running, 0);
  assert.equal(h.controller.jobs().waiting, 0);

  // The provider answers anyway: the install epoch/attempt guard must ignore it.
  h.resolveFrozen(0, { text: "late answer" });
  await h.flush();
  const turn = h.store.getCard(asked.card.id).turns[0];
  assert.equal(turn.status, "cancelled");
  assert.equal(turn.answer, "");
  assert.equal(h.timers.size, 0);

  assert.equal(h.controller.dispose(), false);
  const after = await h.controller.ask({
    question: "after dispose",
    scope: scope("after"),
    mode: "blank",
  });
  assert.equal(after.ok, false);
  assert.equal(after.error.code, "busy");
  assert.equal(h.store.cards.length, 1);
});

test("setup failures release admission and leave no half-built card", async () => {
  const denied = makeHarness({
    readNearby: () => {
      const error = new Error("no access");
      error.status = 403;
      throw error;
    },
  });
  const deniedResult = await denied.controller.ask({ question: "q", scope: scope("deny") });
  assert.equal(deniedResult.ok, false);
  assert.equal(deniedResult.error.code, "denied");
  assert.equal(denied.store.cards.length, 0);
  assert.equal(denied.calls.resolveModel, 0);
  assert.equal(denied.calls.generateFrozen, 0);
  assert.equal(activeJobs(denied.controller), 0);

  const empty = makeHarness({ messages: [] });
  const noContext = await empty.controller.ask({ question: "q", scope: scope("empty") });
  assert.equal(noContext.ok, false);
  assert.equal(noContext.error.code, "no_context");
  assert.equal(empty.store.cards.length, 0);
  assert.equal(activeJobs(empty.controller), 0);

  const noModel = makeHarness({ model: null });
  const modelMissing = await noModel.controller.ask({ question: "q", scope: scope("model") });
  assert.equal(modelMissing.ok, false);
  assert.equal(modelMissing.error.code, "model_unavailable");
  assert.equal(noModel.store.cards.length, 0);
  assert.equal(noModel.calls.readNearby, 1);
  assert.equal(noModel.calls.generateFrozen, 0);
  assert.equal(activeJobs(noModel.controller), 0);

  const badStyle = makeHarness();
  const styleMissing = await badStyle.controller.ask({
    question: "q",
    scope: scope("style"),
    style: "no-such-style",
  });
  assert.equal(styleMissing.ok, false);
  assert.equal(styleMissing.error.code, "invalid_style");
  assert.equal(badStyle.store.cards.length, 0);
  assert.equal(badStyle.calls.generateFrozen, 0);
  assert.equal(activeJobs(badStyle.controller), 0);

  const full = makeHarness();
  for (let index = 0; index < 20; index += 1) {
    const card = full.store.createCard({
      question: `fill ${index}`,
      scope: scope(`fill-${index}`),
      packet: null,
      mode: "frozen",
      model: { providerID: "prov", id: "model-1" },
      style: "direct",
    });
    assert.equal(full.store.setDraft(card.card.id, "keep"), true);
  }
  const limited = await full.controller.ask({ question: "q", scope: scope("full") });
  assert.equal(limited.ok, false);
  assert.equal(limited.error.code, "card_limit");
  assert.equal(full.store.cards.length, 20);
  assert.equal(activeJobs(full.controller), 0);
});

test("normalizeHostError maps the provider vocabulary to fixed messages", () => {
  assert.deepEqual(normalizeHostError({ name: "AbortError", message: "stopped" }), {
    code: "aborted",
    message: "The request was stopped.",
  });
  assert.deepEqual(normalizeHostError({ name: "TimeoutError" }), {
    code: "timeout",
    message: "The request timed out.",
  });
  assert.equal(normalizeHostError({ status: 404 }).code, "unsupported");
  assert.equal(normalizeHostError({ status: 401 }).code, "denied");
  assert.equal(normalizeHostError({ status: 403 }).code, "denied");
  assert.equal(normalizeHostError({ status: 501 }).code, "unsupported");
  assert.equal(normalizeHostError({ code: "ECONNRESET" }).code, "network");
  assert.equal(normalizeHostError(new TypeError("fetch failed")).code, "network");
  assert.equal(normalizeHostError({ code: "EMPTY" }).code, "empty");
  assert.equal(normalizeHostError(null).code, "unknown");
  assert.deepEqual(normalizeHostError({ code: "denied", message: "Nope" }), {
    code: "denied",
    message: "The host denied the request.",
  });

  const long = normalizeHostError({ message: `line one\n${"x".repeat(1000)}` });
  assert.deepEqual(long, { code: "unknown", message: "The request failed." });
  assert.ok(Array.from(long.message).length < 300);
  assert.ok(!long.message.includes("\n"));

  // A raw message is never part of the result, even for a known code.
  const secret = "TEST_LLM_API_KEY\u001b[31m";
  const fixed = normalizeHostError({ code: "ECONNRESET", message: secret });
  assert.deepEqual(fixed, { code: "network", message: "The request could not reach the host." });
  assert.ok(!JSON.stringify(fixed).includes("TEST_LLM_API_KEY"));
});

test("provider errors never leak the request and usage is never fabricated", async () => {
  const h = makeHarness();
  const asked = await h.controller.ask({
    question: "secret question",
    scope: scope("redact"),
  });
  const request = h.frozen[0].req.prompt;
  h.rejectFrozen(0, new Error(`upstream said: ${request}`));
  await h.controller.whenIdle();

  const card = h.store.getCard(asked.card.id);
  assert.equal(card.turns[0].status, "failed");
  assert.equal(card.turns[0].error.message, "The request failed.");
  assert.ok(!card.turns[0].error.message.includes(request));
  assert.ok(Array.from(card.turns[0].error.message).length < 300);
  assert.equal(card.turns[0].error.detail, undefined);
  assert.equal(card.turns[0].usage, null);
  assert.equal(h.store.setDraft(card.id, "my thought"), true);
  assert.equal(h.store.getCard(card.id).draft, "my thought");

  // A provider message may echo the question, an API key, and terminal
  // controls. None of it can reach the stored error or the UI message.
  const leaky = makeHarness({
    generateFrozen: () =>
      Promise.reject(
        new Error("provider echo PRIVATE QUESTION api_key=TEST_LLM_API_KEY\n\u001b[31m"),
      ),
  });
  const leakyAsk = await leaky.controller.ask({
    question: "PRIVATE QUESTION",
    scope: scope("leak"),
    mode: "blank",
  });
  await leaky.controller.whenIdle();
  const leakError = leaky.store.getCard(leakyAsk.card.id).turns[0].error;
  assert.deepEqual(leakError, { code: "unknown", message: "The request failed." });
  const serialized = JSON.stringify(leakError);
  for (const secret of ["PRIVATE QUESTION", "TEST_LLM_API_KEY", "api_key", "provider echo", "\u001b"]) {
    assert.ok(!serialized.includes(secret), secret);
  }

  const empty = makeHarness();
  const blank = await empty.controller.ask({
    question: "q",
    scope: scope("empty-text"),
    mode: "blank",
  });
  empty.resolveFrozen(0, { text: "   ", tokens: 5, cost: 1 });
  await empty.controller.whenIdle();
  const emptyTurn = empty.store.getCard(blank.card.id).turns[0];
  assert.equal(emptyTurn.status, "failed");
  assert.equal(emptyTurn.error.code, "empty");
  assert.equal(emptyTurn.answer, "");
  assert.equal(emptyTurn.unread, false);
  assert.equal(emptyTurn.usage, null);

  const zeros = makeHarness();
  const zeroAsk = await zeros.controller.ask({
    question: "q",
    scope: scope("zero-tokens"),
    mode: "blank",
  });
  zeros.resolveFrozen(0, { text: "ok", tokens: 0 });
  await zeros.controller.whenIdle();
  assert.deepEqual(zeros.store.getCard(zeroAsk.card.id).turns[0].usage, { tokens: 0 });

  const none = makeHarness();
  const noneAsk = await none.controller.ask({
    question: "q",
    scope: scope("no-usage"),
    mode: "blank",
  });
  none.resolveFrozen(0, { text: "ok" });
  await none.controller.whenIdle();
  assert.equal(none.store.getCard(noneAsk.card.id).turns[0].usage, null);
});

test("a turn cap is enforced at the controller boundary", async () => {
  const h = makeHarness();
  const asked = await h.controller.ask({ question: "root", scope: scope("turns") });
  h.resolveFrozen(0, { text: "root answer" });
  await h.controller.whenIdle();

  for (let index = 0; index < STORE_LIMITS.turns - 1; index += 1) {
    const added = h.store.addTurn(asked.card.id, {
      question: `prior ${index}`,
      request: `prior request ${index}`,
      style: "direct",
    });
    assert.equal(added.ok, true);
    assert.equal(h.store.beginTurn(asked.card.id, added.turn.id, `p${index}`), true);
    assert.equal(
      h.store.completeTurn(asked.card.id, added.turn.id, `p${index}`, {
        text: `prior answer ${index}`,
      }),
      true,
    );
  }
  assert.equal(h.store.getCard(asked.card.id).turns.length, STORE_LIMITS.turns);

  const refused = await h.controller.followUp({
    cardID: asked.card.id,
    question: "one more",
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "turn_limit");
  assert.equal(h.store.getCard(asked.card.id).turns.length, STORE_LIMITS.turns);
  assert.equal(h.frozen.length, 1);
  assert.equal(activeJobs(h.controller), 0);
  assert.equal(h.store.getCard(asked.card.id).turns[STORE_LIMITS.turns - 1].status, "ready");
});
