import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import plugin, { restoreAutoSwitch } from "../index.js";

function fakeContext() {
  const tools = [];
  return {
    tools,
    ctx: {
      session: { hook: async () => ({ dispose() {} }) },
      event: { subscribe: () => (async function* () {})() },
      rpc: { async register() { return { unregister() {} }; } },
      tool: {
        async transform(editor) {
          editor({ add: (tool) => tools.push(tool) });
          return { dispose() {} };
        },
      },
    },
  };
}

test("server half registers its tools and edits the ladder file", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fav-models-plugin-"));
  const ladderPath = join(dir, "ladder.json");
  const previous = process.env.FAV_MODELS_LADDER;
  process.env.FAV_MODELS_LADDER = ladderPath;
  writeFileSync(
    ladderPath,
    JSON.stringify({
      version: 1,
      cursor: 0,
      entries: [
        { providerID: "acme", modelID: "model-a", variant: "high", label: "Model A" },
        { providerID: "acme", modelID: "model-b", variant: "high", label: "Model B" },
        { providerID: "acme", modelID: "model-c", variant: "medium", label: "Model C" },
        { providerID: "acme", modelID: "model-d", variant: "low", label: "Model D" },
        { providerID: "acme", modelID: "model-q", variant: "medium", label: "Model Q" },
        { providerID: "acme", modelID: "model-g", variant: "high", label: "Model G" },
      ],
    }),
  );

  t.after(() => {
    if (previous === undefined) delete process.env.FAV_MODELS_LADDER;
    else process.env.FAV_MODELS_LADDER = previous;
    rmSync(dir, { recursive: true, force: true });
  });

  assert.equal(plugin.id, "fav-models");
  assert.equal(typeof plugin.setup, "function");

  const { tools, ctx } = fakeContext();
  const dispose = await plugin.setup(ctx);
  assert.equal(typeof dispose, "function");

  const expected = [
    "fav_models_list",
    "fav_models_add",
    "fav_models_remove",
    "fav_models_set",
    "fav_models_check",
    "fav_models_switch",
  ];
  assert.deepEqual(
    tools.map((tool) => tool.name),
    expected,
  );

  for (const tool of tools) {
    assert.equal(typeof tool.description, "string");
    assert.equal(typeof tool.input, "object");
    assert.equal(typeof tool.execute, "function");
  }

  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  const listed = JSON.parse((await byName.get("fav_models_list").execute({})).output);
  assert.equal(listed.path, ladderPath);
  assert.equal(listed.cursor, 0);
  assert.equal(listed.entries.length, 6);
  assert.equal(listed.entries[0].current, true);
  for (const entry of listed.entries) {
    assert.ok(entry.description);
    assert.ok(entry.providerID);
    assert.ok(entry.modelID);
  }

  const added = JSON.parse(
    (
      await byName.get("fav_models_add").execute({
        label: "inserted",
        providerID: "p",
        modelID: "m",
        variant: "high",
        note: "cost $0.42 · IQ 41",
        index: 1,
      })
    ).output,
  );
  assert.equal(added.added, "m");
  assert.equal(added.entries.length, 7);
  assert.equal(added.entries[1].label, "inserted");
  assert.equal(added.entries[1].modelID, "m");
  assert.equal(added.entries[1].note, "cost $0.42 · IQ 41");

  const updated = JSON.parse(
    (
      await byName.get("fav_models_set").execute({
        index: 1,
        label: "inserted-2",
        note: "cost $0.50 · IQ 43",
      })
    ).output,
  );
  assert.equal(updated.entries[1].label, "inserted-2");
  assert.equal(updated.entries[1].note, "cost $0.50 · IQ 43");

  const checked = JSON.parse((await byName.get("fav_models_check").execute({})).output);
  assert.equal(checked.ok, true);
  assert.deepEqual(checked.problems, []);

  const removed = JSON.parse(
    (await byName.get("fav_models_remove").execute({ index: 1 })).output,
  );
  assert.equal(removed.removed, 1);
  assert.equal(removed.entries.length, 6);

  await byName.get("fav_models_add").execute({
    providerID: "p",
    modelID: "dup",
    variant: "low",
  });
  await byName.get("fav_models_add").execute({
    providerID: "p",
    modelID: "dup",
    variant: "low",
  });
  const duplicateCheck = JSON.parse(
    (await byName.get("fav_models_check").execute({})).output,
  );
  assert.equal(duplicateCheck.ok, false);
  assert.ok(duplicateCheck.problems.some((problem) => problem.includes("duplicate of row")));

  await assert.rejects(
    () => byName.get("fav_models_remove").execute({}),
    /pass `index` or `label`/,
  );
  await assert.rejects(
    () => byName.get("fav_models_set").execute({ index: 0 }),
    /at least one field/,
  );

  await dispose();
  assert.equal(typeof dispose, "function");
});

test("tool session isolation, enabled policy, and model selection events", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fav-models-policy-"));
  const previous = process.env.FAV_MODELS_LADDER;
  process.env.FAV_MODELS_LADDER = join(dir, "ladder.json");
  writeFileSync(process.env.FAV_MODELS_LADDER, JSON.stringify({ entries: [{ label: "fast", providerID: "acme", modelID: "a", variant: "low" }] }));
  t.after(() => { if (previous === undefined) delete process.env.FAV_MODELS_LADDER; else process.env.FAV_MODELS_LADDER = previous; rmSync(dir, { recursive: true, force: true }); });
  let handlers, policy, signal, deliver, switchRelease, switchCount = 0;
  const tools = [];
  const pending = [];
  const emit = (data) => { if (deliver) { const resolve = deliver; deliver = undefined; resolve({ value: { type: "session.model.selected", data }, done: false }); } else pending.push(data); };
  const event = { subscribe: (options) => { signal = options.signal; return { [Symbol.asyncIterator]() { return this; }, next() { if (pending.length) return Promise.resolve({ value: { type: "session.model.selected", data: pending.shift() }, done: false }); return new Promise((resolve) => { deliver = resolve; signal.addEventListener("abort", () => resolve({ done: true }), { once: true }); }); } }; } };
  const ctx = {
    options: { switchCooldownMs: 0 }, event,
    session: { get: async ({ sessionID }) => ({ id: sessionID }), hook: async (name, fn) => { assert.equal(name, "context"); policy = fn; return { dispose() {} }; }, switchModel: async () => { if (++switchCount === 1) return; return new Promise((resolve) => { switchRelease = resolve; }); } },
    rpc: { register: async (_, methods) => { handlers = methods; return { dispose() {} }; } },
    tool: { transform: async (fn) => { fn({ add: (tool) => tools.push(tool) }); return { dispose() {} }; } },
  };
  const dispose = await plugin.setup(ctx);
  const tool = tools.find((item) => item.name === "fav_models_switch");
  assert.equal(tool.options.permission, "fav-models-switch"); assert.equal(tool.input.additionalProperties, false);
  await assert.rejects(tool.execute({ label: "fast", reason: "routine", sessionID: "other" }, { sessionID: "a" }), /invalid/);
  await assert.rejects(tool.execute({ label: "fast", reason: "routine" }, {}), /session/);
  const absent = { sessionID: "a", system: [], other: "unchanged" }; policy(absent); assert.deepEqual(absent.system, []);
  await handlers.enable({ sessionID: "a", labels: ["fast"] });
  const present = { sessionID: "a", system: [], other: "unchanged" }; policy(present);
  assert.match(present.system[0].text, /fav_models_switch/);
  assert.match(present.system[0].text, /- fast = a@low/); assert.equal(present.other, "unchanged");
  assert.match(present.system[0].text, /Tasks may alternate in difficulty/);
  assert.doesNotMatch(present.system[0].text, /never switch for trivial continuation/);
  const routingPolicy = present.system[0].text;
  for (const instruction of [
    /Before substantive work on a new or resumed task/,
    /conversation history, summaries, tool results, and user corrections/,
    /not just the latest message/,
    /'Go ahead' inherits the difficulty/,
    /Do not invent history missing from context/,
    /cheapest permitted model likely to complete the remaining work reliably/,
    /After two substantive failed attempts at the same problem/,
    /verification results, actual progress, and user feedback, not your confidence/,
    /expected failing test alone does not establish a reasoning failure/,
    /Consider a cheaper suitable model once the hard decisions are resolved/,
    /not after every tool call/,
    /do not switch to the current model/,
    /concise, evidence-based reason/,
    /Otherwise continue without announcing the assessment/,
    /not a request to reveal private reasoning/,
    /do not claim provider execution is verified/,
  ]) assert.match(routingPolicy, instruction);
  // Each request receives the policy without replacing the conversation or
  // pre-existing system text; disabled sessions receive none of it.
  const messages = [{ role: "user", content: "Go ahead" }];
  const nextRequest = { sessionID: "a", system: [{ type: "text", text: "existing" }], messages };
  policy(nextRequest);
  assert.equal(nextRequest.system.length, 2);
  assert.equal(nextRequest.system[0].text, "existing");
  assert.equal(nextRequest.system[1].text, routingPolicy);
  assert.equal(nextRequest.messages, messages);
  const otherRequest = { sessionID: "other", system: [] };
  policy(otherRequest);
  assert.deepEqual(otherRequest.system, []);
  const switched = tool.execute({ label: "fast", reason: "routine" }, { sessionID: "a" });
  while (!switchRelease) await new Promise((resolve) => setImmediate(resolve));
  emit({ sessionID: "a", model: { providerID: "acme", id: "a", variant: "low" } });
  await new Promise((resolve) => setImmediate(resolve));
  switchRelease();
  const result = JSON.parse((await switched).output); assert.equal(result.sessionID, "a"); assert.match(result.note, /not verified/);
  emit({ sessionID: "a", model: { providerID: "acme", id: "a", variant: "low" } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await handlers.status({ sessionID: "a" })).enabled, true);
  emit({ sessionID: "disabled", model: { providerID: "acme", id: "other" } });
  emit({ sessionID: "a", model: { providerID: "acme", id: "other" } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await handlers.status({ sessionID: "a" })).enabled, false);
  const disabledRequest = { sessionID: "a", system: [] };
  policy(disabledRequest);
  assert.deepEqual(disabledRequest.system, []);
  await dispose(); assert.equal(signal.aborted, true);
});

test("restored state disables expired opt-ins and drops malformed entries", () => {
  const now = 10_000_000_000;
  const good = { label: "fast", providerID: "acme", modelID: "a", variant: "low" };
  const initial = restoreAutoSwitch({ version: 1, sessions: [
    { sessionID: "ok", enabledAt: now - 1000, allowed: [good], used: 2, lastSwitchAt: now - 5000, lastTarget: good },
    { sessionID: "expired", enabledAt: now - 8 * 24 * 60 * 60 * 1000, allowed: [good] },
    { sessionID: "bad", enabledAt: now, allowed: [{ label: "x" }] },
    { sessionID: "empty", enabledAt: now, allowed: [] },
  ] }, now);
  assert.deepEqual([...initial.keys()], ["ok", "expired"]);
  assert.equal(initial.get("expired").enabled, false);
  assert.deepEqual(initial.get("expired").allowed, [good]);
  assert.equal(initial.get("ok").used, 2);
  assert.equal(initial.get("ok").lastTarget.modelID, "a");
});

test("automatic switching state is loaded and persisted through plugin storage", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fav-models-store-"));
  const ladderPath = join(dir, "ladder.json");
  const previous = process.env.FAV_MODELS_LADDER;
  process.env.FAV_MODELS_LADDER = ladderPath;
  t.after(() => {
    if (previous === undefined) delete process.env.FAV_MODELS_LADDER;
    else process.env.FAV_MODELS_LADDER = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(ladderPath, JSON.stringify({ version: 1, cursor: 0, entries: [{ label: "fast", providerID: "acme", modelID: "a" }] }));
  const store = new Map();
  const storage = { async get(key) { return store.get(key); }, async set(key, value) { store.set(key, value); }, async remove(key) { store.delete(key); } };
  const entry = { label: "fast", providerID: "acme", modelID: "a" };
  store.set("auto-switch/sessions", { version: 1, sessions: [{ sessionID: "ses_restored", enabledAt: Date.now(), allowed: [entry], used: 1, lastSwitchAt: 0 }] });
  let handlers;
  const ctx = {
    session: { get: async ({ sessionID }) => ({ id: sessionID }), switchModel: async () => {}, hook: async () => ({ dispose() {} }) },
    event: { subscribe: () => (async function* () {})() },
    rpc: { async register(definition, value) { handlers = value; return { unregister() {} }; } },
    tool: { async transform(editor) { editor({ add() {} }); return { dispose() {} }; } },
    storage,
  };
  const dispose = await plugin.setup(ctx);
  const status = await handlers.status({ sessionID: "ses_restored" });
  assert.equal(status.enabled, true);
  assert.equal(status.used, 1);
  assert.equal((await handlers.switch({ sessionID: "ses_restored", label: "fast", reason: "routine" })).switched, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.get("auto-switch/sessions").sessions[0].used, 2);
  await handlers.disable({ sessionID: "ses_restored" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.get("auto-switch/sessions").sessions[0].enabled, false);
  const restoredOff = restoreAutoSwitch(store.get("auto-switch/sessions"));
  assert.equal(restoredOff.get("ses_restored").enabled, false);
  assert.deepEqual(restoredOff.get("ses_restored").allowed, [entry]);
  await dispose();
});
