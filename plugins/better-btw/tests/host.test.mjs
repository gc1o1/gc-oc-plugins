import assert from "node:assert/strict";
import { test } from "node:test";
import { createHost, routeSessionID } from "../host.js";

// ---------------------------------------------------------------------------
// A minimal fake v2 TUI context. Every client method records its arguments so
// the tests can assert the exact call shape rather than just the result.
// ---------------------------------------------------------------------------

function fake(overrides = {}) {
  const calls = [];
  const cacheReads = [];
  const cacheGet = (sessionID) => {
    cacheReads.push(sessionID);
    return typeof overrides.cached === "function"
      ? overrides.cached(sessionID)
      : overrides.cached;
  };
  const uiModel = typeof overrides.uiModel === "function"
    ? overrides.uiModel
    : () => overrides.uiModel;

  const context = {
    ui: {
      router: { current: () => (overrides.route === undefined ? null : overrides.route) },
      model: { current: uiModel },
    },
    data: {
      session: { get: (sessionID) => cacheGet(sessionID) },
    },
    client: {
      baseUrl: Object.hasOwn(overrides, "baseUrl") ? overrides.baseUrl : "https://gateway.example",
      message: {
        list: async function list(...args) {
          calls.push({ method: "message.list", args, receiver: this });
          if (overrides.list) return overrides.list(...args);
          return undefined;
        },
      },
      session: {
        get: async (...args) => {
          calls.push({ method: "session.get", args });
          if (overrides.sessionGet) return overrides.sessionGet(...args);
          return undefined;
        },
        generate: async (...args) => {
          calls.push({ method: "session.generate", args });
          if (overrides.live) return overrides.live(...args);
          return undefined;
        },
      },
      experimental: {
        generate: {
          text: async (...args) => {
            calls.push({ method: "experimental.generate.text", args });
            if (overrides.frozen) return overrides.frozen(...args);
            return undefined;
          },
        },
      },
    },
    renderer: { copyToClipboardOSC52: overrides.copy },
    server: overrides.server,
    location: overrides.location,
  };

  if (overrides.configBaseUrl !== undefined) {
    context.client.client = { getConfig: () => ({ baseUrl: overrides.configBaseUrl }) };
  }
  // The legacy session.message route is opt-in: current hosts expose only
  // client.message.list, and the legacy shape is a compatibility fallback.
  if (overrides.legacyList) {
    context.client.session.message = {
      list: async function list(...args) {
        calls.push({ method: "session.message.list", args, receiver: this });
        return overrides.legacyList(...args);
      },
    };
  }
  if (overrides.noMessageList) delete context.client.message;
  if (overrides.noGenerate) delete context.client.session.generate;
  if (overrides.noFrozen) delete context.client.experimental;
  if (overrides.noSessionGet) delete context.client.session.get;

  return { context, calls, cacheReads };
}

const SCOPE = {
  connection: "https://gateway.example",
  projectID: "p1",
  sessionID: "ses_1",
  sessionCreated: 10,
  location: { directory: "/repo" },
};

// --------------------------------------------------------------- route shape

test("activeSessionID accepts the v2 route, the legacy route, and nothing else", () => {
  const v2 = fake({ route: { type: "session", sessionID: "ses_v2" } });
  assert.equal(createHost(v2.context).activeSessionID(), "ses_v2");

  const legacy = fake({ route: { name: "session", params: { sessionID: "ses_old" } } });
  assert.equal(createHost(legacy.context).activeSessionID(), "ses_old");

  assert.equal(createHost(fake({ route: { type: "home" } }).context).activeSessionID(), null);
  assert.equal(createHost(fake({ route: null }).context).activeSessionID(), null);
  assert.equal(createHost(fake().context).activeSessionID(), null);

  assert.equal(routeSessionID({ type: "session", sessionID: "  " }), null);
  assert.equal(routeSessionID({ name: "session", params: {} }), null);
  assert.equal(routeSessionID({ params: { sessionID: "loose" } }), null);
});

// ----------------------------------------------------------- scope lifecycle

test("scopeForSession uses a cached session without fetching", async () => {
  const cached = {
    id: "ses_1",
    projectID: "project-cache",
    time: { created: 123 },
    location: { directory: "/repo" },
  };
  const { context, calls } = fake({ route: { type: "session", sessionID: "ses_1" }, cached });
  const host = createHost(context);

  const scope = await host.scopeForSession("ses_1", { signal: new AbortController().signal });

  assert.deepEqual(scope, {
    connection: "https://gateway.example",
    projectID: "project-cache",
    sessionID: "ses_1",
    sessionCreated: 123,
    location: { directory: "/repo" },
  });
  assert.equal(calls.length, 0);
});

test("scopeForSession fetches once, forwards the signal, unwraps data and maps fields", async () => {
  const controller = new AbortController();
  const { context, calls } = fake({
    cached: undefined,
    sessionGet: async () => ({
      data: {
        id: "ses_fetched",
        projectID: "project-fetched",
        time: { created: 456 },
        location: { directory: "/work" },
      },
    }),
  });
  const host = createHost(context);

  const scope = await host.scopeForSession("ses_fetched", { signal: controller.signal });

  assert.deepEqual(scope, {
    connection: "https://gateway.example",
    projectID: "project-fetched",
    sessionID: "ses_fetched",
    sessionCreated: 456,
    location: { directory: "/work" },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "session.get");
  assert.deepEqual(calls[0].args, [{ sessionID: "ses_fetched" }, { signal: controller.signal }]);
});

test("scopeForSession returns null when the session is unusable or the fetch fails", async () => {
  const nullSession = fake({ cached: undefined, sessionGet: async () => ({ data: null }) });
  assert.equal(await createHost(nullSession.context).scopeForSession("ses_x"), null);

  const empty = fake({ cached: undefined, sessionGet: async () => undefined });
  assert.equal(await createHost(empty.context).scopeForSession("ses_x"), null);

  const throwing = fake({
    cached: undefined,
    sessionGet: async () => {
      throw new Error("boom");
    },
  });
  assert.equal(await createHost(throwing.context).scopeForSession("ses_x"), null);

  const noGet = fake({ cached: undefined, noSessionGet: true });
  assert.equal(await createHost(noGet.context).scopeForSession("ses_x"), null);

  const noID = fake({ cached: undefined });
  assert.equal(await createHost(noID.context).scopeForSession("  "), null);
  assert.equal(noID.calls.length, 0);
});

test("currentScope is synchronous, uses the cache or a minimal scope, and is null outside a session", () => {
  const cached = { id: "ses_1", projectID: "p1", time: { created: 99 }, location: { directory: "/r" } };
  const inSession = fake({ route: { type: "session", sessionID: "ses_1" }, cached });
  const host = createHost(inSession.context);
  assert.deepEqual(host.currentScope(), {
    connection: "https://gateway.example",
    projectID: "p1",
    sessionID: "ses_1",
    sessionCreated: 99,
    location: { directory: "/r" },
  });
  assert.equal(inSession.calls.length, 0, "currentScope must never fetch");

  const uncached = fake({ route: { type: "session", sessionID: "ses_2" }, cached: undefined });
  assert.deepEqual(createHost(uncached.context).currentScope(), {
    connection: "https://gateway.example",
    projectID: "",
    sessionID: "ses_2",
    sessionCreated: null,
    location: null,
  });
  assert.equal(uncached.calls.length, 0);

  const home = fake({ route: { type: "home" } });
  assert.equal(createHost(home.context).currentScope(), null);
  assert.equal(home.calls.length, 0);
});

test("currentScope agrees with a fetched scopeForSession without fetching again", async () => {
  const { context, calls } = fake({
    route: { type: "session", sessionID: "ses_1" },
    cached: undefined,
    sessionGet: async () => ({
      data: { id: "ses_1", projectID: "p1", time: { created: 4 }, location: null },
    }),
  });
  const host = createHost(context);
  const fetched = await host.scopeForSession("ses_1");
  assert.equal(fetched.projectID, "p1");
  assert.deepEqual(host.currentScope(), fetched);
  assert.equal(calls.length, 1, "currentScope must reuse the resolved scope");
});

test("scopeForSession accepts a direct session response as well as {data}", async () => {
  const { context } = fake({
    cached: undefined,
    sessionGet: async () => ({
      id: "ses_direct",
      projectID: "direct-project",
      time: { created: 7 },
      location: { directory: "/direct" },
    }),
  });
  assert.deepEqual(await createHost(context).scopeForSession("ses_direct"), {
    connection: "https://gateway.example",
    projectID: "direct-project",
    sessionID: "ses_direct",
    sessionCreated: 7,
    location: { directory: "/direct" },
  });
});

// ------------------------------------------------------------- nearby reads

test("readNearby calls the bounded list route and normalizes every envelope", async () => {
  const messages = [{ id: "m1" }, { id: "m2" }];
  const controller = new AbortController();

  for (const response of [messages, { data: messages }, { data: { messages } }, { messages }]) {
    const { context, calls } = fake({ list: async () => response });
    const host = createHost(context);
    const page = await host.readNearby(SCOPE, { signal: controller.signal });

    assert.deepEqual(page, { messages });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "message.list");
    assert.equal(calls[0].receiver, context.client.message);
    assert.deepEqual(calls[0].args, [
      { sessionID: "ses_1", order: "desc", limit: 48 },
      { signal: controller.signal },
    ]);
  }
});

test("readNearby falls back to the legacy session.message route with the same request", async () => {
  const messages = [{ id: "legacy-1" }];
  const controller = new AbortController();
  const { context, calls } = fake({
    noMessageList: true,
    legacyList: async () => ({ data: { messages } }),
  });
  const host = createHost(context);

  assert.deepEqual(await host.readNearby(SCOPE, { signal: controller.signal }), { messages });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "session.message.list");
  assert.equal(calls[0].receiver, context.client.session.message);
  assert.deepEqual(calls[0].args, [
    { sessionID: "ses_1", order: "desc", limit: 48 },
    { signal: controller.signal },
  ]);

  // A current route that is present but not callable also falls through.
  const malformed = fake({ legacyList: async () => messages });
  malformed.context.client.message = { list: "not-a-function" };
  assert.deepEqual(await createHost(malformed.context).readNearby(SCOPE), { messages });
  assert.equal(malformed.calls[0].method, "session.message.list");
});

test("readNearby prefers the current route when both exist and never touches generation", async () => {
  const controller = new AbortController();
  const { context, calls } = fake({
    list: async () => [{ id: "current" }],
    legacyList: async () => [{ id: "legacy" }],
  });
  const host = createHost(context);

  assert.deepEqual(await host.readNearby(SCOPE, { signal: controller.signal }), {
    messages: [{ id: "current" }],
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "message.list");
  assert.equal(calls[0].receiver, context.client.message);
});

test("readNearby fails closed when neither route exists, without any host call", () => {
  const { context, calls, cacheReads } = fake({
    route: { type: "session", sessionID: "ses_1" },
    cached: { id: "ses_1", projectID: "p1" },
    noMessageList: true,
    live: async () => ({ text: "must not run" }),
    frozen: async () => ({ text: "must not run" }),
  });

  assert.throws(() => createHost(context).readNearby(SCOPE), (error) => {
    assert.equal(error.code, "unsupported");
    assert.match(error.message, /message list/i);
    return true;
  });
  assert.equal(calls.length, 0);
  assert.equal(cacheReads.length, 0, "Nearby must not fall back to the session cache");
});

test("readNearby returns an empty list for a malformed envelope and throws without a route", async () => {
  const malformed = fake({ list: async () => ({ data: { nope: true } }) });
  assert.deepEqual(await createHost(malformed.context).readNearby(SCOPE), { messages: [] });

  const missing = fake({ noMessageList: true });
  const host = createHost(missing.context);
  assert.throws(() => host.readNearby(SCOPE), (error) => {
    assert.match(error.message, /message list/i);
    assert.equal(error.code, "unsupported");
    return true;
  });
  assert.equal(missing.calls.length, 0);

  const noSession = fake({ list: async () => [] });
  assert.throws(() => createHost(noSession.context).readNearby({}), /needs a session/i);
  assert.equal(noSession.calls.length, 0);
});

// -------------------------------------------------------- frozen transport

test("generateFrozen sends exactly {prompt,model} and preserves only real usage", async () => {
  const controller = new AbortController();
  const model = { providerID: "acme", id: "model-a" };
  const { context, calls } = fake({
    frozen: async () => ({ data: { text: "An answer.", tokens: 42, cost: 0.25 } }),
  });
  const host = createHost(context);

  const result = await host.generateFrozen({ prompt: "the prompt", model }, { signal: controller.signal });

  assert.deepEqual(result, { text: "An answer.", tokens: 42, cost: 0.25 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "experimental.generate.text");
  assert.deepEqual(calls[0].args, [{ prompt: "the prompt", model }, { signal: controller.signal }]);
});

test("generateFrozen normalizes direct text, a bare string, and malformed envelopes honestly", async () => {
  const direct = fake({ frozen: async () => ({ text: "direct" }) });
  assert.deepEqual(await createHost(direct.context).generateFrozen({ prompt: "p", model: null }), {
    text: "direct",
  });

  const bare = fake({ frozen: async () => "bare" });
  assert.deepEqual(await createHost(bare.context).generateFrozen({ prompt: "p", model: null }), {
    text: "bare",
  });

  const nullUsage = fake({
    frozen: async () => ({ data: { text: "x", tokens: null, cost: undefined } }),
  });
  assert.deepEqual(await createHost(nullUsage.context).generateFrozen({ prompt: "p", model: null }), {
    text: "x",
  });
  assert.deepEqual(Object.keys(await createHost(nullUsage.context).generateFrozen({
    prompt: "p",
    model: null,
  })), ["text"]);

  const malformed = fake({ frozen: async () => ({ data: { text: 7 } }) });
  assert.deepEqual(await createHost(malformed.context).generateFrozen({ prompt: "p", model: null }), {});

  const missing = fake({ noFrozen: true });
  assert.throws(() => createHost(missing.context).generateFrozen({ prompt: "p", model: null }), (error) => {
    assert.equal(error.code, "unsupported");
    return true;
  });
});

// ---------------------------------------------------------- live transport

test("generateLive sends exactly {sessionID,prompt} and normalizes usage", async () => {
  const controller = new AbortController();
  const { context, calls } = fake({
    live: async () => ({ data: { text: "Live answer.", tokens: { input: 3, output: 5 }, cost: 0.5 } }),
  });
  const host = createHost(context);

  const result = await host.generateLive(
    { sessionID: "ses_1", prompt: "question", scope: SCOPE },
    { signal: controller.signal },
  );

  assert.deepEqual(result, {
    text: "Live answer.",
    tokens: { input: 3, output: 5 },
    cost: 0.5,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "session.generate");
  assert.deepEqual(calls[0].args, [
    { sessionID: "ses_1", prompt: "question" },
    { signal: controller.signal },
  ]);
});

test("generateLive accepts a bare string and fails clearly without the route", async () => {
  const bare = fake({ live: async () => "live text" });
  assert.deepEqual(await createHost(bare.context).generateLive({ sessionID: "s", prompt: "q" }), {
    text: "live text",
  });

  const missing = fake({ noGenerate: true });
  assert.throws(() => createHost(missing.context).generateLive({ sessionID: "s", prompt: "q" }), (error) => {
    assert.equal(error.code, "unsupported");
    return true;
  });
});

// ------------------------------------------------------------ model lookup

test("resolveModel normalizes explicit objects and provider/model strings", async () => {
  const host = createHost(fake({ route: { type: "session", sessionID: "ses_1" } }).context);

  assert.deepEqual(await host.resolveModel({ providerID: "acme", id: "model-a" }, SCOPE), {
    providerID: "acme",
    id: "model-a",
  });
  assert.deepEqual(
    await host.resolveModel({ providerID: "acme", modelID: "model-b", variant: "fast" }, SCOPE),
    { providerID: "acme", id: "model-b", variant: "fast" },
  );
  assert.equal(await host.resolveModel({ providerID: "acme" }, SCOPE), null);
  assert.equal(await host.resolveModel(["acme", "model-a"], SCOPE), null);
  assert.deepEqual(await host.resolveModel("acme/model-c", SCOPE), {
    providerID: "acme",
    id: "model-c",
  });
  assert.deepEqual(await host.resolveModel("acme/model-c/variant-x", SCOPE), {
    providerID: "acme",
    id: "model-c/variant-x",
  });
  assert.equal(await host.resolveModel("model-c", SCOPE), null);
  assert.equal(await host.resolveModel("acme/", SCOPE), null);
});

test("resolveModel inherit precedence: ui.model.current, then cached session.model, then one fetch", async () => {
  const uiFirst = fake({
    route: { type: "session", sessionID: "ses_1" },
    uiModel: { providerID: "ui-provider", modelID: "ui-model", variant: "v" },
    cached: { id: "ses_1", model: { providerID: "cache-provider", id: "cache-model" } },
    sessionGet: async () => ({
      data: { id: "ses_1", model: { providerID: "fetch-provider", id: "fetch-model" } },
    }),
  });
  assert.deepEqual(await createHost(uiFirst.context).resolveModel("inherit", SCOPE), {
    providerID: "ui-provider",
    id: "ui-model",
    variant: "v",
  });
  assert.equal(uiFirst.calls.length, 0);

  const cachedFirst = fake({
    route: { type: "session", sessionID: "ses_1" },
    uiModel: undefined,
    cached: { id: "ses_1", model: { providerID: "cache-provider", id: "cache-model" } },
    sessionGet: async () => ({
      data: { id: "ses_1", model: { providerID: "fetch-provider", id: "fetch-model" } },
    }),
  });
  assert.deepEqual(await createHost(cachedFirst.context).resolveModel("inherit", SCOPE), {
    providerID: "cache-provider",
    id: "cache-model",
  });
  assert.equal(cachedFirst.calls.length, 0);

  const fetched = fake({
    route: { type: "session", sessionID: "ses_1" },
    uiModel: undefined,
    cached: undefined,
    sessionGet: async () => ({
      data: { id: "ses_1", model: { providerID: "fetch-provider", id: "fetch-model" } },
    }),
  });
  assert.deepEqual(await createHost(fetched.context).resolveModel(undefined, SCOPE), {
    providerID: "fetch-provider",
    id: "fetch-model",
  });
  assert.equal(fetched.calls.length, 1);
  assert.deepEqual(fetched.calls[0].args, [{ sessionID: "ses_1" }]);
});

test("resolveModel returns null instead of throwing when nothing resolves", async () => {
  const none = fake({
    route: { type: "session", sessionID: "ses_1" },
    uiModel: undefined,
    cached: {},
    sessionGet: async () => ({ data: {} }),
  });
  assert.equal(await createHost(none.context).resolveModel("inherit", SCOPE), null);

  const throwingUI = fake({
    route: { type: "session", sessionID: "ses_1" },
    uiModel: () => {
      throw new Error("no model");
    },
    cached: { id: "ses_1" },
    sessionGet: async () => ({ data: { id: "ses_1", model: null } }),
  });
  assert.equal(await createHost(throwingUI.context).resolveModel("inherit", SCOPE), null);

  const throwingFetch = fake({
    route: { type: "session", sessionID: "ses_1" },
    uiModel: undefined,
    cached: {},
    sessionGet: async () => {
      throw new Error("network");
    },
  });
  assert.equal(await createHost(throwingFetch.context).resolveModel("inherit", SCOPE), null);

  const outside = fake({ route: { type: "home" }, uiModel: undefined, cached: undefined });
  assert.equal(await createHost(outside.context).resolveModel("inherit", undefined), null);
  assert.equal(outside.calls.length, 0);
});

// --------------------------------------------------------------- clipboard

test("copyText is true only for an exact true, never for false or a throw", () => {
  const yes = fake({ copy: () => true });
  assert.equal(createHost(yes.context).copyText("hello"), true);

  const no = fake({ copy: () => false });
  assert.equal(createHost(no.context).copyText("hello"), false);

  const undefinedResult = fake({ copy: () => undefined });
  assert.equal(createHost(undefinedResult.context).copyText("hello"), false);

  const truthy = fake({ copy: () => "true" });
  assert.equal(createHost(truthy.context).copyText("hello"), false);

  const throwing = fake({
    copy: () => {
      throw new Error("denied");
    },
  });
  assert.equal(createHost(throwing.context).copyText("hello"), false);

  const missing = fake({ copy: undefined });
  assert.equal(createHost(missing.context).copyText("hello"), false);
});

test("copyText forwards the text unchanged", () => {
  const seen = [];
  const { context } = fake({ copy: (text) => {
    seen.push(text);
    return true;
  } });
  createHost(context).copyText("line one\nline two");
  assert.deepEqual(seen, ["line one\nline two"]);
});

// ------------------------------------------------------------- connection

test("connection prefers a stable client/server/directory identity", () => {
  assert.equal(createHost(fake({ baseUrl: "https://gateway.example" }).context).connection, "https://gateway.example");
  assert.equal(createHost(fake({ baseUrl: "https://gateway.example" }).context).connectionStable, true);

  const configured = fake({
    baseUrl: undefined,
    configBaseUrl: "https://configured.example",
  });
  assert.equal(createHost(configured.context).connection, "https://configured.example");
  assert.equal(createHost(configured.context).connectionStable, true);

  const server = fake({ baseUrl: undefined, server: { url: "https://server.example" } });
  assert.equal(createHost(server.context).connection, "https://server.example");
  assert.equal(createHost(server.context).connectionStable, true);

  const directory = fake({ baseUrl: undefined, location: { directory: "/work/project" } });
  assert.equal(createHost(directory.context).connection, "/work/project");
  assert.equal(createHost(directory.context).connectionStable, true);
});

test("connection falls back to one stable random tui epoch and reports instability", () => {
  const unstable = fake({ baseUrl: undefined });
  const first = createHost(unstable.context, { uuid: () => "fixed-1" });
  const second = createHost(unstable.context, { uuid: () => "fixed-1" });
  const other = createHost(unstable.context, { uuid: () => "fixed-2" });

  assert.equal(first.connection, "tui:fixed-1");
  assert.equal(first.connectionStable, false);
  assert.equal(second.connection, first.connection);
  assert.notEqual(other.connection, first.connection);
  assert.match(first.connection, /^tui:/);
});
