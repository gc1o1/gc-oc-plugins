import { readLadder } from "./ladder-store.js";

// Literal RPC definition shared by the server and TUI.
const sessionID = { type: "string", minLength: 1 };
const labels = { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, uniqueItems: true };
const identity = { type: "object", properties: { label: { type: "string" }, providerID: { type: "string" }, modelID: { type: "string" }, variant: { type: "string" }, note: { type: "string" } }, required: ["label", "providerID", "modelID"], additionalProperties: false };
const optionalLimit = { anyOf: [{ type: "integer" }, { type: "null" }] };
const object = (properties, required) => ({ type: "object", properties, required, additionalProperties: false });
export const FavModelsRpc = {
  id: "fav-models",
  // OpenCode V2 iterates this map unconditionally when registering an RPC.
  // Omitting it fails plugin load with Object.entries(undefined).
  events: {},
  methods: {
    enable: { input: object({ sessionID, labels }, ["sessionID", "labels"]), output: object({ sessionID, enabled: { type: "boolean" }, allowed: labels, initial: identity }, ["sessionID", "enabled", "allowed", "initial"]) },
    disable: { input: object({ sessionID }, ["sessionID"]), output: object({ sessionID, enabled: { type: "boolean" } }, ["sessionID", "enabled"]) },
    status: { input: object({ sessionID }, ["sessionID"]), output: object({ sessionID, enabled: { type: "boolean" }, allowed: { type: "array", items: { type: "string" } }, remembered: { type: "array", items: { type: "string" } }, used: { type: "integer" }, limit: optionalLimit, cooldownEndsAt: { type: "number" } }, ["sessionID", "enabled", "allowed", "remembered", "used", "limit", "cooldownEndsAt"]) },
    switch: { input: object({ sessionID, label: { type: "string", minLength: 1 }, reason: { type: "string", minLength: 1 } }, ["sessionID", "label", "reason"]), output: object({ switched: { type: "boolean" }, sessionID, from: { anyOf: [identity, { type: "null" }] }, to: identity, reason: { type: "string" }, remaining: optionalLimit, cooldownEndsAt: { type: "number" } }, ["switched", "sessionID", "from", "to", "reason", "remaining", "cooldownEndsAt"]) },
  },
};

const sameIdentity = (a, b) => !!a && !!b && a.providerID === b.providerID && a.modelID === (b.modelID ?? b.id) && a.variant === b.variant;
const snapshot = (entry) => ({ label: entry.label, providerID: entry.providerID, modelID: entry.modelID, ...(entry.variant === undefined ? {} : { variant: entry.variant }), ...(entry.note === undefined ? {} : { note: entry.note }) });

export function createSessionControl(session, deps = {}) {
  const limit = deps.switchLimit ?? null;
  const cooldown = deps.switchCooldownMs ?? 0;
  if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("switchLimit must be a positive integer");
  if (!Number.isSafeInteger(cooldown) || cooldown < 0) throw new Error("switchCooldownMs must be a non-negative integer");
  const now = deps.now ?? Date.now;
  const read = deps.readLadder ?? readLadder;
  const states = new Map(deps.initial ?? []);
  const tails = new Map();
  let disposed = false;
  const assertLive = () => { if (disposed) throw new Error("fav-models control is unloaded"); };
  const runExclusive = (id, action) => {
    if (typeof id !== "string" || !id.trim()) return Promise.reject(new Error("session ID required"));
    if (disposed) return Promise.reject(new Error("fav-models control is unloaded"));
    const previous = tails.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(() => { assertLive(); return action(); });
    tails.set(id, next);
    void next.finally(() => { if (tails.get(id) === next) tails.delete(id); }).catch(() => {});
    return next;
  };
  const confirm = async (id) => {
    const found = await session.get({ sessionID: id });
    assertLive();
    if (found?.id !== id) throw new Error("session could not be confirmed");
  };
  const resolve = (entries, label) => {
    const matches = entries.filter((entry) => entry.label === label);
    if (matches.length !== 1) throw new Error(matches.length ? `ambiguous ladder label: ${label}` : `unknown ladder label: ${label}`);
    return snapshot(matches[0]);
  };
  const endsAt = (state) => state?.used && state.lastSwitchAt + cooldown > now() ? state.lastSwitchAt + cooldown : 0;
  const exportState = () => ({
    version: 1,
    sessions: [...states.entries()]
      .map(([id, state]) => ({ sessionID: id, enabled: state.enabled, enabledAt: state.enabledAt, allowed: state.allowed, used: state.used, lastSwitchAt: state.lastSwitchAt, ...(state.lastTarget ? { lastTarget: state.lastTarget } : {}) })),
  });
  const persist = () => {
    if (!deps.onChange) return;
    try {
      const pending = deps.onChange(exportState());
      if (pending && typeof pending.catch === "function") pending.catch((error) => console.error("fav-models: failed to persist automatic switching", error));
    } catch (error) {
      console.error("fav-models: failed to persist automatic switching", error);
    }
  };
  return {
    exportState,
    runExclusive,
    isEnabled: (id) => states.get(id)?.enabled === true,
    allowed: (id) => (states.get(id)?.allowed ?? []).map((entry) => entry.label),
    allowedDetails: (id) => states.get(id)?.allowed ?? [],
    isOwnTarget: (id, model) => { const state = states.get(id); return sameIdentity(state?.pendingTarget, model) || sameIdentity(state?.lastTarget, model); },
    enable: ({ sessionID: id, labels: selected }) => runExclusive(id, async () => {
      await confirm(id);
      if (!Array.isArray(selected) || !selected.length || selected.some((label) => typeof label !== "string" || !label.trim()) || new Set(selected).size !== selected.length) throw new Error("select non-empty unique ladder labels");
      const entries = read().entries;
      const allowed = selected.map((label) => resolve(entries, label));
      const initial = allowed[0];
      const previous = states.get(id);
      const state = { enabled: false, allowed, used: 0, lastSwitchAt: 0, lastTarget: undefined, pendingTarget: initial, enabledAt: now() };
      states.set(id, state);
      try {
        await session.switchModel({ sessionID: id, model: { providerID: initial.providerID, id: initial.modelID, ...(initial.variant === undefined ? {} : { variant: initial.variant }) } });
        assertLive();
      } catch (error) {
        if (!disposed) {
          if (previous) states.set(id, previous);
          else states.delete(id);
        }
        throw error;
      }
      state.pendingTarget = undefined;
      state.lastTarget = initial;
      state.enabled = true;
      persist();
      return { sessionID: id, enabled: true, allowed: allowed.map((entry) => entry.label), initial };
    }),
    disable: (id) => runExclusive(id, async () => {
      await confirm(id);
      const state = states.get(id);
      if (state) state.enabled = false;
      persist();
      return { sessionID: id, enabled: false };
    }),
    // The observed session was already confirmed at enable time. Do not leave
    // switching enabled if a fresh session lookup fails during an external pick.
    disableOnExternalSelection: (id) => runExclusive(id, () => { const state = states.get(id); if (state) state.enabled = false; persist(); }),
    status: ({ sessionID: id }) => runExclusive(id, async () => {
      await confirm(id);
      const state = states.get(id);
      const entries = state ? read().entries : [];
      const remembered = (state?.allowed ?? []).filter((item) => {
        const matches = entries.filter((entry) => entry.label === item.label);
        return matches.length === 1 && sameIdentity(item, matches[0]);
      }).map((entry) => entry.label);
      return { sessionID: id, enabled: !!state?.enabled, allowed: state?.enabled ? state.allowed.map((entry) => entry.label) : [], remembered, used: state?.enabled ? state.used : 0, limit, cooldownEndsAt: state?.enabled ? endsAt(state) : 0 };
    }),
    switch: ({ sessionID: id, label, reason }) => runExclusive(id, async () => {
      await confirm(id);
      const state = states.get(id);
      if (!state?.enabled) throw new Error("automatic switching is disabled");
      if (typeof reason !== "string" || !reason.trim()) throw new Error("reason is required");
      if (typeof label !== "string" || !label.trim()) throw new Error("label is required");
      const target = resolve(read().entries, label);
      const allowed = state.allowed.find((entry) => entry.label === label);
      if (!allowed) throw new Error("label is not allowed for this session");
      if (!sameIdentity(allowed, target)) throw new Error("ladder changed; re-enable automatic switching");
      if (limit !== null && state.used >= limit) throw new Error("switch limit reached");
      if (endsAt(state)) throw new Error("switch cooldown is active");
      state.pendingTarget = target;
      try {
        await session.switchModel({ sessionID: id, model: { providerID: target.providerID, id: target.modelID, ...(target.variant === undefined ? {} : { variant: target.variant }) } });
        assertLive();
        const from = state.lastTarget ?? null;
        state.used += 1;
        state.lastSwitchAt = now();
        state.lastTarget = target;
        persist();
        return { switched: true, sessionID: id, from, to: target, reason, remaining: limit === null ? null : limit - state.used, cooldownEndsAt: endsAt(state) };
      } finally { state.pendingTarget = undefined; }
    }),
    dispose: () => { disposed = true; states.clear(); },
  };
}
