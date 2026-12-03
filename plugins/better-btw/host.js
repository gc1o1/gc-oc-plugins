// host.js — the narrow adapter between the better-btw core and the OpenCode v2
// TUI context. No OpenTUI imports: every method is unit-testable with a fake
// context, and the controller only sees plain data.
//
// Identity, reads and transports are deliberately separate:
//   - currentScope() is synchronous and never fetches;
//   - scopeForSession() performs at most one session.get;
//   - readNearby() performs at most one bounded message.list, preferring the
//     current client.message route and tolerating the legacy session.message
//     route;
//   - generateFrozen()/generateLive() call exactly one transport each;
//   - resolveModel() never throws to the controller;
//   - copyText() never claims success the renderer did not report.

import { randomUUID } from "node:crypto";

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safe(fn) {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

function textValue(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function hostError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * A session route has two verified shapes in the wild: the v2 object route
 * `{type:"session",sessionID}` and the legacy `{name:"session",params}` form.
 * Anything else (home, null, a project route) has no active session.
 */
export function routeSessionID(route) {
  if (!isObject(route)) return null;
  if (route.type === "session") {
    return textValue(route.sessionID) ?? textValue(route.params?.sessionID);
  }
  if (route.name === "session") {
    return textValue(route.params?.sessionID) ?? textValue(route.sessionID);
  }
  return null;
}

/** Unwrap the SDK's `{data}` envelope, leaving a direct value untouched. */
export function unwrap(value) {
  if (isObject(value) && Object.hasOwn(value, "data")) return value.data;
  return value;
}

/**
 * One connection string for this TUI process. The base URL/identity is
 * preferred; a random `tui:` epoch is the last resort and is explicitly
 * reported as unstable so durable state can refuse to key on it.
 */
export function resolveConnection(context, uuid = randomUUID) {
  const direct = textValue(safe(() => context.client?.baseUrl));
  if (direct) return { connection: direct, connectionStable: true };

  const configured = textValue(
    safe(() => context.client?.client?.getConfig?.()?.baseUrl),
  );
  if (configured) return { connection: configured, connectionStable: true };

  const server = textValue(safe(() => context.server?.url));
  if (server) return { connection: server, connectionStable: true };

  const directory = textValue(safe(() => context.location?.directory));
  if (directory) return { connection: directory, connectionStable: true };

  let id;
  try {
    id = String(uuid());
  } catch {
    id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
  return { connection: `tui:${id}`, connectionStable: false };
}

/** The message array out of any documented list envelope. */
export function normalizeMessages(value) {
  if (Array.isArray(value)) return value;
  if (!isObject(value)) return [];
  if (Array.isArray(value.data)) return value.data;
  if (isObject(value.data) && Array.isArray(value.data.messages)) {
    return value.data.messages;
  }
  if (Array.isArray(value.messages)) return value.messages;
  return [];
}

function hasUsage(source, key) {
  return isObject(source)
    && Object.hasOwn(source, key)
    && source[key] !== undefined
    && source[key] !== null;
}

/**
 * `{data:{text, tokens?, cost?}}`, `{text}`, or a bare string. A malformed
 * response yields `{}` rather than a fabricated success; the controller then
 * commits its own `empty` error. Usage is copied only when the host supplied
 * it, never estimated.
 */
export function normalizeGeneration(value) {
  let text = null;
  let usageSource = null;

  if (typeof value === "string") {
    text = value;
  } else if (isObject(value)) {
    let payload = value;
    if (Object.hasOwn(payload, "data")) payload = payload.data;
    if (typeof payload === "string") {
      text = payload;
      usageSource = value;
    } else if (isObject(payload)) {
      if (typeof payload.text === "string") {
        text = payload.text;
        usageSource = payload;
      } else if (isObject(payload.data) && typeof payload.data.text === "string") {
        // One extra envelope is tolerated; deeper nesting is malformed.
        text = payload.data.text;
        usageSource = payload.data;
      }
    }
  }

  if (text === null) return {};

  const usage = {};
  for (const source of [usageSource, value]) {
    if (hasUsage(source, "tokens") && usage.tokens === undefined) {
      usage.tokens = source.tokens;
    }
    if (hasUsage(source, "cost") && usage.cost === undefined) {
      usage.cost = source.cost;
    }
  }
  return Object.keys(usage).length > 0 ? { text, ...usage } : { text };
}

function settle(call, normalize) {
  if (call && typeof call.then === "function") {
    return Promise.resolve(call).then(normalize);
  }
  return normalize(call);
}

/** `{providerID, id | modelID, variant?}` for any recognized model shape. */
export function normalizeModelRef(value) {
  if (!isObject(value)) return null;
  const providerID = textValue(value.providerID);
  const id = textValue(value.id) ?? textValue(value.modelID);
  if (!providerID || !id) return null;
  const model = { providerID, id };
  const variant = textValue(value.variant);
  if (variant) model.variant = variant;
  return model;
}

/** `provider/model` with the first slash separating the two parts. */
export function parseModelString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return null;
  const providerID = trimmed.slice(0, slash).trim();
  const id = trimmed.slice(slash + 1).trim();
  if (!providerID || !id) return null;
  return { providerID, id };
}

function sessionScope(info, sessionID, connection) {
  return {
    connection,
    projectID: info?.projectID ?? "",
    sessionID: textValue(info?.id) ?? sessionID,
    sessionCreated: info?.time?.created ?? null,
    location: info?.location ?? null,
  };
}

function minimalScope(sessionID, connection) {
  return {
    connection,
    projectID: "",
    sessionID,
    sessionCreated: null,
    location: null,
  };
}

/**
 * Resolve the bounded message read route without calling it. Current SDK
 * builds expose `client.message.list`; some hosts only expose the legacy
 * `client.session.message.list`. The owner object travels with the function so
 * the call keeps its receiver.
 */
function messageListRoute(client) {
  const current = safe(() => client?.message);
  const currentList = safe(() => current?.list);
  if (typeof currentList === "function") {
    return { list: currentList, receiver: current };
  }

  const legacy = safe(() => client?.session?.message);
  const legacyList = safe(() => legacy?.list);
  if (typeof legacyList === "function") {
    return { list: legacyList, receiver: legacy };
  }

  return null;
}

export function createHost(context, options = {}) {
  const uuid = typeof options.uuid === "function" ? options.uuid : randomUUID;
  const identity = resolveConnection(context, uuid);
  const connection = identity.connection;
  // A resolved scope is remembered so `currentScope()` (synchronous, no
  // fetch) agrees with the scope a quick ask or the panel used. The map is
  // per host, hence per connection.
  const scopes = new Map();

  const rememberScope = (scope) => {
    if (scope && textValue(scope.sessionID)) scopes.set(scope.sessionID, scope);
    return scope;
  };

  const cachedSession = (sessionID) => {
    const cached = safe(() => context.data?.session?.get?.(sessionID));
    const info = unwrap(cached);
    return isObject(info) ? info : null;
  };

  function activeSessionID() {
    return routeSessionID(safe(() => context.ui?.router?.current()));
  }

  function currentScope() {
    const sessionID = activeSessionID();
    if (!sessionID) return null;
    const known = scopes.get(sessionID);
    if (known) return known;
    const cached = cachedSession(sessionID);
    return cached
      ? rememberScope(sessionScope(cached, sessionID, connection))
      : minimalScope(sessionID, connection);
  }

  async function scopeForSession(sessionID, { signal } = {}) {
    const id = textValue(sessionID);
    if (!id) return null;

    const cached = cachedSession(id);
    if (cached && textValue(cached.id)) {
      return rememberScope(sessionScope(cached, id, connection));
    }

    if (typeof safe(() => context.client?.session?.get) !== "function") return null;
    let response;
    try {
      response = await context.client.session.get({ sessionID: id }, { signal });
    } catch {
      return null;
    }
    const info = unwrap(response);
    if (!isObject(info)) return null;
    return rememberScope(sessionScope(info, id, connection));
  }

  function readNearby(scope, { signal } = {}) {
    const route = messageListRoute(context.client);
    if (!route) {
      throw hostError("unsupported", "The message list API is unavailable.");
    }
    const sessionID = textValue(scope?.sessionID);
    if (!sessionID) {
      throw hostError("unsupported", "The message list API needs a session.");
    }
    const call = route.list.call(
      route.receiver,
      { sessionID, order: "desc", limit: 48 },
      { signal },
    );
    return settle(call, (value) => ({ messages: normalizeMessages(value) }));
  }

  function generateFrozen({ prompt, model } = {}, { signal } = {}) {
    if (typeof safe(() => context.client?.experimental?.generate?.text) !== "function") {
      throw hostError("unsupported", "Stateless generation is unavailable on this host.");
    }
    const call = context.client.experimental.generate.text({ prompt, model }, { signal });
    return settle(call, normalizeGeneration);
  }

  function generateLive({ sessionID, prompt } = {}, { signal } = {}) {
    if (typeof safe(() => context.client?.session?.generate) !== "function") {
      throw hostError("unsupported", "Live generation is unavailable on this host.");
    }
    const call = context.client.session.generate({ sessionID, prompt }, { signal });
    return settle(call, normalizeGeneration);
  }

  async function resolveModel(preference, scope) {
    try {
      let inherit = false;
      if (preference === undefined || preference === null) {
        inherit = true;
      } else if (typeof preference === "string") {
        const trimmed = preference.trim();
        if (!trimmed || trimmed === "inherit") inherit = true;
        else return parseModelString(trimmed);
      } else if (isObject(preference)) {
        return normalizeModelRef(preference);
      } else {
        return null;
      }
      if (!inherit) return null;

      const active = normalizeModelRef(safe(() => context.ui?.model?.current()));
      if (active) return active;

      const sessionID = textValue(scope?.sessionID) ?? activeSessionID();
      if (!sessionID) return null;

      const cached = cachedSession(sessionID);
      const fromCache = normalizeModelRef(cached?.model);
      if (fromCache) return fromCache;

      if (typeof safe(() => context.client?.session?.get) !== "function") return null;
      let response;
      try {
        response = await context.client.session.get({ sessionID });
      } catch {
        return null;
      }
      const info = unwrap(response);
      return normalizeModelRef(info?.model);
    } catch {
      return null;
    }
  }

  function copyText(text) {
    try {
      const copy = context.renderer?.copyToClipboardOSC52;
      if (typeof copy !== "function") return false;
      return copy.call(context.renderer, text) === true;
    } catch {
      return false;
    }
  }

  return {
    connection,
    connectionStable: identity.connectionStable,
    activeSessionID,
    currentScope,
    scopeForSession,
    readNearby,
    generateFrozen,
    generateLive,
    resolveModel,
    copyText,
  };
}
