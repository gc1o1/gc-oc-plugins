import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../index.js";
import { FavModelsRpc, createSessionControl } from "../control.js";

const sessions = { get: async ({ sessionID }) => sessionID === "missing" ? undefined : { id: sessionID }, switchModel: async () => {}, hook: async () => ({ dispose() {} }) };
const event = { subscribe: () => (async function* () {})() };

test("default off, per-session disable, serialization, and disposal", async () => {
  const control = createSessionControl(sessions);
  assert.equal(control.isEnabled("a"), false); assert.equal(control.isEnabled("b"), false);
  let release;
  const first = control.runExclusive("a", () => new Promise((resolve) => { release = resolve; }));
  await Promise.resolve();
  let done = false;
  const disabled = control.disable("a").then((v) => { done = true; return v; });
  assert.deepEqual(await control.disable("b"), { sessionID: "b", enabled: false });
  assert.equal(done, false); release(); await first;
  assert.deepEqual(await disabled, { sessionID: "a", enabled: false });
  await assert.rejects(control.disable("missing"), /session/);
  await assert.rejects(control.disable(""), /session/);
  await assert.rejects(createSessionControl({ get: async () => ({ id: "b" }) }).disable("a"), /session/);
  await assert.rejects(createSessionControl({ get: async () => { throw new Error("offline"); } }).disable("a"), /offline/);
  control.dispose(); await assert.rejects(control.disable("a"), /unloaded/);
  assert.equal(createSessionControl(sessions).isEnabled("a"), false);
});

test("RPC validates real sessions and lifecycle unregisters resources", async () => {
  let methods, registered, rpcDisposed = 0, toolDisposed = 0;
  const ctx = { session: sessions, rpc: { register: async (definition, handlers) => { registered = definition; methods = handlers; return { unregister: async () => { rpcDisposed++; } }; } }, tool: { transform: async (fn) => { fn({ add() {} }); return { dispose: async () => { toolDisposed++; } }; } } };
  ctx.event = event;
  const dispose = await plugin.setup(ctx);
  assert.equal(registered, FavModelsRpc);
  assert.deepEqual(await methods.disable({ sessionID: "a" }), { sessionID: "a", enabled: false });
  assert.deepEqual(await methods.disable({ sessionID: "b" }), { sessionID: "b", enabled: false });
  await assert.rejects(methods.disable({ sessionID: "missing" }), /session/);
  await dispose(); assert.equal(rpcDisposed, 1); assert.equal(toolDisposed, 1);
  await assert.rejects(methods.disable({ sessionID: "a" }), /unloaded/);
});

test("RPC contract declares the events map required by the V2 loader", () => {
  assert.ok(FavModelsRpc.events && typeof FavModelsRpc.events === "object" && !Array.isArray(FavModelsRpc.events));
  assert.deepEqual(Object.entries(FavModelsRpc.events), []);
});

test("pending lookup cannot confirm after disposal; setup failure cleans up", async () => {
  let release, started;
  const entered = new Promise((resolve) => { started = resolve; });
  const control = createSessionControl({ get: () => new Promise((resolve) => { release = resolve; started(); }) });
  const pending = control.disable("a"); await entered; control.dispose(); release({ id: "a" });
  await assert.rejects(pending, /unloaded/);
  let cleaned = false;
  await assert.rejects(plugin.setup({ session: sessions, tool: { transform: async () => ({ dispose: () => { cleaned = true; } }) }, rpc: { register: async () => { throw new Error("registration failed"); } } }), /registration failed/);
  assert.equal(cleaned, true);
});

test("session opt-in snapshots, validation, drift, clock, limit and switch results", async () => {
  let time = 1000;
  let entries = [{ label: "fast", providerID: "acme", modelID: "a", variant: "low" }, { label: "smart", providerID: "acme", modelID: "b" }];
  const calls = [];
  const control = createSessionControl({ ...sessions, switchModel: async (args) => calls.push(args) }, { now: () => time, readLadder: () => ({ entries }), switchLimit: 2, switchCooldownMs: 100 });
  assert.equal(control.isEnabled("a"), false);
  await assert.rejects(control.switch({ sessionID: "a", label: "fast", reason: "work" }), /disabled/);
  for (const labels of [[], ["fast", "fast"], ["missing"], [""]]) await assert.rejects(control.enable({ sessionID: "a", labels }));
  await assert.rejects(control.enable({ sessionID: "missing", labels: ["fast"] }), /session/);
  assert.deepEqual(await control.enable({ sessionID: "a", labels: ["fast", "smart"] }), { sessionID: "a", enabled: true, allowed: ["fast", "smart"], initial: entries[0] });
  assert.deepEqual(calls[0], { sessionID: "a", model: { providerID: "acme", id: "a", variant: "low" } });
  assert.equal(control.isEnabled("b"), false);
  assert.deepEqual(await control.status({ sessionID: "a" }), { sessionID: "a", enabled: true, allowed: ["fast", "smart"], remembered: ["fast", "smart"], used: 0, limit: 2, cooldownEndsAt: 0 });
  await assert.rejects(control.switch({ sessionID: "a", label: "fast", reason: " " }), /reason/);
  await assert.rejects(control.switch({ sessionID: "a", label: "missing", reason: "work" }), /unknown/);
  entries = [...entries, { ...entries[0] }];
  await assert.rejects(control.switch({ sessionID: "a", label: "fast", reason: "work" }), /ambiguous/);
  entries = [{ ...entries[0], variant: "high" }, entries[1]];
  await assert.rejects(control.switch({ sessionID: "a", label: "fast", reason: "work" }), /re-enable/);
  entries[0].variant = "low";
  const first = await control.switch({ sessionID: "a", label: "fast", reason: "routine" });
  assert.deepEqual(first.from, entries[0]); assert.equal(first.remaining, 1); assert.equal(first.cooldownEndsAt, 1100);
  assert.deepEqual(calls[1], { sessionID: "a", model: { providerID: "acme", id: "a", variant: "low" } });
  await assert.rejects(control.switch({ sessionID: "a", label: "smart", reason: "hard" }), /cooldown/);
  time = 1100;
  const second = await control.switch({ sessionID: "a", label: "smart", reason: "hard" });
  assert.deepEqual(second.from, first.to); assert.equal(second.remaining, 0);
  assert.deepEqual(calls[2], { sessionID: "a", model: { providerID: "acme", id: "b" } });
  time += 100;
  await assert.rejects(control.switch({ sessionID: "a", label: "fast", reason: "work" }), /limit/);
  await control.enable({ sessionID: "a", labels: ["smart"] });
  assert.equal((await control.status({ sessionID: "a" })).used, 0);
  control.dispose();
});

test("default permits rapid alternating switches without a limit, including restored usage", async () => {
  const entries = [{ label: "fast", providerID: "acme", modelID: "a" }, { label: "smart", providerID: "acme", modelID: "b" }];
  const calls = [];
  const initial = new Map([["a", { enabled: true, allowed: entries, used: 3, lastSwitchAt: 1000, enabledAt: 500 }]]);
  const control = createSessionControl({ ...sessions, switchModel: async (args) => calls.push(args) }, { now: () => 1000, readLadder: () => ({ entries }), initial });
  const status = await control.status({ sessionID: "a" });
  assert.equal(status.limit, null);
  assert.equal(status.cooldownEndsAt, 0);
  for (const label of ["fast", "smart", "fast", "smart", "fast"]) {
    const result = await control.switch({ sessionID: "a", label, reason: "task changed" });
    assert.equal(result.remaining, null);
    assert.equal(result.cooldownEndsAt, 0);
  }
  assert.equal(calls.length, 5);
  assert.equal((await control.status({ sessionID: "a" })).used, 8);
  assert.deepEqual(FavModelsRpc.methods.status.output.properties.limit.anyOf, [{ type: "integer" }, { type: "null" }]);
  assert.deepEqual(FavModelsRpc.methods.switch.output.properties.remaining.anyOf, [{ type: "integer" }, { type: "null" }]);
});

test("restored opt-ins persist changes and survive a restart", async () => {
  const entries = [{ label: "fast", providerID: "acme", modelID: "a", variant: "low" }];
  const writes = [];
  const initial = new Map([["a", { enabled: true, allowed: [{ ...entries[0] }], used: 1, lastSwitchAt: 0, lastTarget: undefined, pendingTarget: undefined, enabledAt: 500 }]]);
  const control = createSessionControl({ ...sessions, switchModel: async () => {} }, { now: () => 1000, readLadder: () => ({ entries }), initial, switchCooldownMs: 0, onChange: (state) => writes.push(state) });
  assert.equal(control.isEnabled("a"), true);
  assert.equal((await control.status({ sessionID: "a" })).used, 1);
  await control.switch({ sessionID: "a", label: "fast", reason: "routine" });
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].sessions[0].allowed, [{ ...entries[0] }]);
  assert.equal(writes[0].sessions[0].used, 2);
  assert.equal(writes[0].sessions[0].lastTarget.label, "fast");
  await control.disable("a");
  assert.equal(writes[1].sessions[0].enabled, false);
  assert.deepEqual((await control.status({ sessionID: "a" })).remembered, ["fast"]);
  await control.enable({ sessionID: "b", labels: ["fast"] });
  assert.equal(writes[2].sessions[1].sessionID, "b");
  assert.equal(writes[2].sessions[1].enabledAt, 1000);
});

test("disabled candidate selections survive restart, remain session-scoped, and filter ladder drift", async () => {
  let entries = [{ label: "fast", providerID: "acme", modelID: "a", variant: "low" }, { label: "smart", providerID: "acme", modelID: "b" }];
  const deps = { readLadder: () => ({ entries }), now: () => 1000 };
  const control = createSessionControl(sessions, deps);
  await control.enable({ sessionID: "a", labels: ["fast", "smart"] });
  await control.disable("a");
  const initial = (await import("../index.js")).restoreAutoSwitch(control.exportState(), 1000);
  const restored = createSessionControl(sessions, { ...deps, initial });
  const status = await restored.status({ sessionID: "a" });
  assert.equal(status.enabled, false);
  assert.deepEqual(status.allowed, []);
  assert.deepEqual(status.remembered, ["fast", "smart"]);
  assert.deepEqual((await restored.status({ sessionID: "b" })).remembered, []);
  entries = [{ ...entries[0], variant: "high" }, entries[1], { ...entries[1] }];
  assert.deepEqual((await restored.status({ sessionID: "a" })).remembered, []);
  await assert.rejects(restored.switch({ sessionID: "a", label: "fast", reason: "routine" }), /disabled/);
});

test("parallel switches are serialized; failures do not consume budget", async () => {
  let fail = false, calls = 0;
  const entries = [{ label: "fast", providerID: "acme", modelID: "a" }];
  const control = createSessionControl({ ...sessions, switchModel: async () => { calls++; if (fail) throw new Error("offline"); } }, { readLadder: () => ({ entries }), switchLimit: 1, switchCooldownMs: 0 });
  await control.enable({ sessionID: "a", labels: ["fast"] });
  fail = true;
  const input = { sessionID: "a", label: "fast", reason: "routine" };
  await assert.rejects(control.switch(input), /offline/);
  assert.equal((await control.status({ sessionID: "a" })).used, 0);
  fail = false;
  const outcomes = await Promise.allSettled([control.switch(input), control.switch(input), control.switch(input)]);
  assert.deepEqual(outcomes.map((o) => o.status), ["fulfilled", "rejected", "rejected"]);
  assert.equal(calls, 3);
  assert.throws(() => createSessionControl(sessions, { switchLimit: 0 }), /switchLimit/);
  assert.throws(() => createSessionControl(sessions, { switchCooldownMs: -1 }), /switchCooldownMs/);
});

test("enabling starts on the first allowed candidate without using a switch or cooldown", async () => {
  const entries = [{ label: "fast", providerID: "acme", modelID: "a" }, { label: "smart", providerID: "acme", modelID: "b", variant: "high" }];
  const calls = [];
  const control = createSessionControl({ ...sessions, switchModel: async (args) => calls.push(args) }, { readLadder: () => ({ entries }), now: () => 1000, switchLimit: 1, switchCooldownMs: 100 });
  const enabled = await control.enable({ sessionID: "a", labels: ["smart", "fast"] });
  assert.deepEqual(enabled.initial, entries[1]);
  assert.deepEqual(calls[0].model, { providerID: "acme", id: "b", variant: "high" });
  assert.equal(control.isOwnTarget("a", calls[0].model), true);
  const status = await control.status({ sessionID: "a" });
  assert.equal(status.used, 0);
  assert.equal(status.cooldownEndsAt, 0);
  const result = await control.switch({ sessionID: "a", label: "fast", reason: "work changed" });
  assert.equal(result.remaining, 0);
});

test("failed initial switch does not enable automation", async () => {
  const entries = [{ label: "fast", providerID: "acme", modelID: "a" }];
  const control = createSessionControl({ ...sessions, switchModel: async () => { throw new Error("switch offline"); } }, { readLadder: () => ({ entries }) });
  await assert.rejects(control.enable({ sessionID: "a", labels: ["fast"] }), /switch offline/);
  assert.equal(control.isEnabled("a"), false);
});
