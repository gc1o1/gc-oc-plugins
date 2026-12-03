import test from "node:test";
import assert from "node:assert/strict";
import {
  mcpActionPatterns,
  denyRule,
  isHidden,
  hiddenNames,
  normalizeServers,
  stripMcpDenies,
  buildPerm,
  bulkActionRows,
  buildDecisionSchema,
  validateDecision,
  toModelRef,
  pickDecisionModel,
  planVisibility,
  normalizeUnhideMode,
  normalizeTimeoutMs,
  formatTimeoutMs,
  cycleTimeoutMs,
  DEFAULT_TIMEOUT_MS,
  TIMEOUT_STEPS_MS,
  normalizeChoice,
  classifyDecisionFailure,
  normalizeState,
  cycleState,
  mcpState,
  sessionInfoFromEvent,
  sessionIDFromEvent,
  eventNameFromEvent,
  unwrapSession,
  sessionPermissions,
  mergePatch,
  slotSessionID,
  headerClickAction,
  isPairedRelease,
} from "../shared.js";

test("mcpActionPatterns covers raw and normalized server names", () => {
  assert.deepEqual(mcpActionPatterns("brave-mcp"), ["brave-mcp_*", "brave_mcp_*"]);
  assert.deepEqual(mcpActionPatterns("plain"), ["plain_*"]);
  assert.deepEqual(mcpActionPatterns("a.b:c"), ["a.b:c_*", "a_b_c_*"]);
});

test("denyRule produces a v2 permission rule", () => {
  assert.deepEqual(denyRule("x_*"), { action: "x_*", resource: "*", effect: "deny" });
});

test("isHidden matches deny rules on either name pattern", () => {
  const perm = [denyRule("brave_mcp_*")];
  assert.equal(isHidden(perm, "brave-mcp"), true);
  assert.equal(isHidden(perm, "other"), false);
  assert.equal(isHidden(undefined, "brave-mcp"), false);
  assert.equal(isHidden([], "brave-mcp"), false);
  // allow rules do not hide
  assert.equal(isHidden([{ action: "x_*", resource: "*", effect: "allow" }], "x"), false);
  // deny on a different server is irrelevant
  assert.equal(isHidden([denyRule("y_*")], "x"), false);
});

test("hiddenNames filters the configured names", () => {
  const perm = [denyRule("a_*"), denyRule("c_*")];
  assert.deepEqual(hiddenNames(perm, ["a", "b", "c"]), ["a", "c"]);
  assert.deepEqual(hiddenNames(undefined, ["a"]), []);
});

test("slotSessionID accepts every session-id prop spelling", () => {
  assert.equal(slotSessionID({ session_id: "ses_1" }), "ses_1");
  assert.equal(slotSessionID({ sessionID: "ses_2" }), "ses_2");
  assert.equal(slotSessionID({ sessionId: "ses_3" }), "ses_3");
  assert.equal(slotSessionID({ session_id: null, sessionID: "ses_4" }), "ses_4");
  assert.equal(slotSessionID({}), undefined);
  assert.equal(slotSessionID(undefined), undefined);
  assert.equal(slotSessionID({ name: "sidebar_content" }), undefined);
});

test("normalizeServers flattens nested status objects", () => {
  const raw = [
    { name: "up", status: { status: "connected" } },
    { name: "down", status: { status: "failed", error: "boom" } },
    { name: "auth", status: { status: "needs_auth", error: "login" } },
    { name: "off", status: { status: "disabled" } },
  ];
  assert.deepEqual(normalizeServers(raw), [
    { name: "up", status: "connected", error: undefined },
    { name: "down", status: "failed", error: "boom" },
    { name: "auth", status: "needs_auth", error: "login" },
    { name: "off", status: "disabled", error: undefined },
  ]);
});

test("normalizeServers accepts flat statuses, envelopes, maps, and junk", () => {
  assert.deepEqual(normalizeServers([{ name: "a", status: "failed", error: "e" }]), [
    { name: "a", status: "failed", error: "e" },
  ]);
  assert.deepEqual(normalizeServers([{ name: "b", status: "disabled" }]), [
    { name: "b", status: "disabled", error: undefined },
  ]);
  assert.deepEqual(normalizeServers({ data: [{ name: "c", status: { status: "connected" } }] }), [
    { name: "c", status: "connected", error: undefined },
  ]);
  assert.deepEqual(normalizeServers({ foo: { status: { status: "connected" } } }), [
    { name: "foo", status: "connected", error: undefined },
  ]);
  assert.deepEqual(normalizeServers([{ name: "d" }]), [{ name: "d", status: "pending", error: undefined }]);
  assert.deepEqual(normalizeServers(undefined), []);
  assert.deepEqual(normalizeServers(null), []);
});

test("stripMcpDenies removes hide rules but keeps everything else", () => {
  const perm = [
    denyRule("brave-mcp_*"),
    denyRule("brave_mcp_*"),
    denyRule("other_*"),
    { action: "bash", resource: "*", effect: "ask" },
    denyRule("other_*"), // exact duplicate
  ];
  assert.deepEqual(stripMcpDenies(perm, ["brave-mcp"]), [
    denyRule("other_*"),
    { action: "bash", resource: "*", effect: "ask" },
  ]);
  assert.deepEqual(stripMcpDenies(undefined, ["a"]), []);
});

test("stripMcpDenies keeps non-deny rules on mcp patterns", () => {
  const allow = { action: "x_*", resource: "*", effect: "allow" };
  assert.deepEqual(stripMcpDenies([allow], ["x"]), [allow]);
});

test("buildPerm hides the given servers and is idempotent", () => {
  const base = [{ action: "bash", resource: "*", effect: "ask" }, denyRule("a_*")];
  const perm = buildPerm(base, ["a", "b-c"], ["a", "b-c", "z"]);
  assert.deepEqual(perm, [
    { action: "bash", resource: "*", effect: "ask" },
    denyRule("a_*"),
    denyRule("b-c_*"),
    denyRule("b_c_*"),
  ]);
  // re-running over its own output produces the same ruleset
  assert.deepEqual(buildPerm(perm, ["a", "b-c"], ["a", "b-c", "z"]), perm);
  // un-hiding drops the deny rules again
  assert.deepEqual(buildPerm(perm, [], ["a", "b-c", "z"]), [
    { action: "bash", resource: "*", effect: "ask" },
  ]);
});

test("buildDecisionSchema enumerates the legal choices and any subset", () => {
  assert.deepEqual(buildDecisionSchema(["a", "b"]), {
    type: "object",
    properties: {
      needed: {
        type: "array",
        items: { type: "string", enum: ["a", "b"] },
        uniqueItems: true,
        minItems: 0,
        maxItems: 2,
      },
    },
    required: ["needed"],
    additionalProperties: false,
  });
  // no candidates: item names unconstrained, but the list must stay empty
  assert.deepEqual(buildDecisionSchema([]).properties.needed.items, { type: "string" });
  assert.equal(buildDecisionSchema([]).properties.needed.maxItems, 0);
});

test("validateDecision accepts none, one, or many legal names", () => {
  const names = ["a", "b", "c"];
  assert.deepEqual(validateDecision('{"needed":[]}', names), []);
  assert.deepEqual(validateDecision('\n\n{"needed":["b"]}', names), ["b"]);
  assert.deepEqual(validateDecision('Sure. {"needed":["a","c"]} done', names), ["a", "c"]);
});

test("validateDecision rejects non-conformant replies", () => {
  const names = ["a", "b"];
  assert.equal(validateDecision("I cannot decide", names), null);
  assert.equal(validateDecision("no json { here", names), null);
  assert.equal(validateDecision("{broken}", names), null);
  // wrong shape: a bare array is not the contract
  assert.equal(validateDecision('["a"]', names), null);
  assert.equal(validateDecision('{"needed":"a"}', names), null);
  assert.equal(validateDecision('{"other":[]}', names), null);
  assert.equal(validateDecision('{"unhide":["a"]}', names), null);
  assert.equal(validateDecision('{"servers":["a"]}', names), null);
  // extra keys
  assert.equal(validateDecision('{"needed":[],"note":"x"}', names), null);
  // illegal names, non-string items, duplicates
  assert.equal(validateDecision('{"needed":["z"]}', names), null);
  assert.equal(validateDecision('{"needed":["a", 7]}', names), null);
  assert.equal(validateDecision('{"needed":["a","a"]}', names), null);
  assert.equal(validateDecision("42", names), null);
  assert.equal(validateDecision(undefined, names), null);
  assert.equal(validateDecision(null, names), null);
});

test("toModelRef accepts strings and refs, rejects junk", () => {
  assert.deepEqual(toModelRef("acme/model-a"), { providerID: "acme", id: "model-a" });
  assert.deepEqual(toModelRef({ providerID: "p", id: "m" }), { providerID: "p", id: "m" });
  assert.deepEqual(toModelRef({ data: "p/m" }), { providerID: "p", id: "m" });
  assert.deepEqual(toModelRef({ data: { providerID: "p", id: "m" } }), { providerID: "p", id: "m" });
  assert.equal(toModelRef("noprovider"), undefined);
  assert.equal(toModelRef("/id"), undefined);
  assert.deepEqual(toModelRef("p/"), { providerID: "p", id: "" });
  assert.equal(toModelRef({ id: "m" }), undefined);
  assert.equal(toModelRef(""), undefined);
  assert.equal(toModelRef(null), undefined);
  assert.equal(toModelRef(undefined), undefined);
});

test("pickDecisionModel uses only the single pinned model (options.model first)", () => {
  // options.model wins and is the ONLY model used (no fallback chain).
  assert.deepEqual(pickDecisionModel({ model: "acme/model-a", models: ["acme/model-b"] }), {
    providerID: "acme",
    id: "model-a",
  });
  // no options.model: fall to models[0], still a single pick.
  assert.deepEqual(pickDecisionModel({ models: ["acme/model-a", "acme/model-b"] }), {
    providerID: "acme",
    id: "model-a",
  });
});

test("pickDecisionModel never chains a fallback and drops junk", () => {
  assert.deepEqual(pickDecisionModel({ model: "p/m" }), { providerID: "p", id: "m" });
  // unresolvable / absent -> undefined (caller leaves state unchanged)
  assert.equal(pickDecisionModel({ model: "junk" }), undefined);
  assert.equal(pickDecisionModel({ model: "noprovider" }), undefined);
  assert.equal(pickDecisionModel({ models: ["junk", "alsojunk"] }), undefined);
  assert.equal(pickDecisionModel({}), undefined);
  assert.equal(pickDecisionModel(), undefined);
});

test("toModelRef / pickDecisionModel: optional variant (reference-pinned variant wins)", () => {
  // toModelRef keeps a variant carried by the reference itself (trimmed).
  assert.deepEqual(toModelRef({ providerID: "p", id: "m", variant: "low" }), {
    providerID: "p",
    id: "m",
    variant: "low",
  });
  // A blank variant carried by the reference is dropped, not emitted.
  assert.deepEqual(toModelRef({ providerID: "p", id: "m", variant: "  " }), {
    providerID: "p",
    id: "m",
  });
  // A top-level variant option applies when the reference names none.
  assert.deepEqual(pickDecisionModel({ model: "acme/model-a", variant: "max" }), {
    providerID: "acme",
    id: "model-a",
    variant: "max",
  });
  // ...but a variant already named by the model reference wins over the option.
  assert.deepEqual(
    pickDecisionModel({ model: { providerID: "p", id: "m", variant: "low" }, variant: "high" }),
    { providerID: "p", id: "m", variant: "low" },
  );
  // A blank or missing variant option leaves the model's own setting alone.
  assert.equal(pickDecisionModel({ model: "acme/m", variant: "  " }).variant, undefined);
  assert.equal(pickDecisionModel({ model: "acme/m" }).variant, undefined);
  // The models[0] fallback path also honours the option.
  assert.deepEqual(pickDecisionModel({ models: ["acme/model-a"], variant: "high" }), {
    providerID: "acme",
    id: "model-a",
    variant: "high",
  });
});

test("normalizeUnhideMode accepts the two modes and rejects junk", () => {
  assert.equal(normalizeUnhideMode("prompt"), "prompt");
  assert.equal(normalizeUnhideMode("request"), "request");
  // anything else -> undefined (the caller's own default applies)
  assert.equal(normalizeUnhideMode("always"), undefined);
  assert.equal(normalizeUnhideMode(""), undefined);
  assert.equal(normalizeUnhideMode(null), undefined);
  assert.equal(normalizeUnhideMode(undefined), undefined);
  assert.equal(normalizeUnhideMode(7), undefined);
});

test("normalizeTimeoutMs keeps sane budgets and drops junk", () => {
  assert.equal(normalizeTimeoutMs(4000), 4000);
  assert.equal(normalizeTimeoutMs(1500.6), 1501);
  // numeric strings are accepted (options.json / metadata round-trips)
  assert.equal(normalizeTimeoutMs("6000"), 6000);
  // bounds: 250ms..120000ms
  assert.equal(normalizeTimeoutMs(250), 250);
  assert.equal(normalizeTimeoutMs(120000), 120000);
  assert.equal(normalizeTimeoutMs(249), undefined);
  assert.equal(normalizeTimeoutMs(120001), undefined);
  assert.equal(normalizeTimeoutMs(0), undefined);
  assert.equal(normalizeTimeoutMs(-5), undefined);
  assert.equal(normalizeTimeoutMs(NaN), undefined);
  assert.equal(normalizeTimeoutMs(Infinity), undefined);
  assert.equal(normalizeTimeoutMs("junk"), undefined);
  assert.equal(normalizeTimeoutMs(true), undefined);
  assert.equal(normalizeTimeoutMs(null), undefined);
  assert.equal(normalizeTimeoutMs(undefined), undefined);
});

test("formatTimeoutMs renders seconds compactly", () => {
  assert.equal(formatTimeoutMs(4000), "4s");
  assert.equal(formatTimeoutMs(1000), "1s");
  assert.equal(formatTimeoutMs(1500), "1.5s");
  // junk falls back to the default budget
  assert.equal(formatTimeoutMs(undefined), `${DEFAULT_TIMEOUT_MS / 1000}s`);
  assert.equal(formatTimeoutMs("junk"), `${DEFAULT_TIMEOUT_MS / 1000}s`);
});

test("cycleTimeoutMs walks the steps and wraps both ways", () => {
  assert.deepEqual(TIMEOUT_STEPS_MS.includes(DEFAULT_TIMEOUT_MS), true);
  const steps = TIMEOUT_STEPS_MS;
  // forward from a step moves to the next one, wrapping at the end
  assert.equal(cycleTimeoutMs(steps[0], 1), steps[1]);
  assert.equal(cycleTimeoutMs(steps[steps.length - 1], 1), steps[0]);
  // backward moves to the previous one, wrapping at the start
  assert.equal(cycleTimeoutMs(steps[1], -1), steps[0]);
  assert.equal(cycleTimeoutMs(steps[0], -1), steps[steps.length - 1]);
  assert.equal(cycleTimeoutMs(steps[2], 0), steps[2]);
  // a non-step value enters at the nearest step at or below it, THEN walks
  assert.equal(cycleTimeoutMs(3500, 1), 4000);
  assert.equal(cycleTimeoutMs(3500, -1), 2000);
  assert.equal(cycleTimeoutMs(500, 1), 2000); // snaps to 1000, then steps
  // above every step clamps into the cycle at the top step
  assert.equal(cycleTimeoutMs(99999, 1), steps[0]);
  // junk enters at the default
  assert.equal(cycleTimeoutMs(undefined, 1), steps[steps.indexOf(DEFAULT_TIMEOUT_MS) + 1]);
  assert.equal(cycleTimeoutMs("junk", -1), steps[steps.indexOf(DEFAULT_TIMEOUT_MS) - 1]);
});

test("classifyDecisionFailure distinguishes timeout, model error, and junk replies", () => {
  // no error, no reply: the timeoutMs race expired
  assert.equal(classifyDecisionFailure(null, undefined), "timeout");
  assert.equal(classifyDecisionFailure(undefined, undefined), "timeout");
  // a reply arrived but is not the decision contract
  assert.equal(classifyDecisionFailure(null, { text: "{" }), "non-conformant");
  assert.equal(classifyDecisionFailure(null, { text: "" }), "non-conformant");
  assert.equal(classifyDecisionFailure(null, { text: "I cannot decide" }), "non-conformant");
  // the generate call itself failed (even if a reply raced in)
  assert.equal(classifyDecisionFailure("boom", undefined), "error");
  assert.equal(classifyDecisionFailure("boom", { text: '{"needed":[]}' }), "error");
});

test("normalizeState accepts the tri-state and rejects junk", () => {
  assert.equal(normalizeState("hidden"), "hidden");
  assert.equal(normalizeState("visible"), "visible");
  assert.equal(normalizeState("auto"), "auto");
  assert.equal(normalizeState("Hidden"), undefined);
  assert.equal(normalizeState("on"), undefined);
  assert.equal(normalizeState(true), undefined);
  assert.equal(normalizeState(undefined), undefined);
});

test("cycleState cycles hidden -> visible -> auto -> hidden", () => {
  assert.equal(cycleState("hidden"), "visible");
  assert.equal(cycleState("visible"), "auto");
  assert.equal(cycleState("auto"), "hidden");
  // unknown/legacy values enter the cycle as "hidden"
  assert.equal(cycleState(undefined), "visible");
  assert.equal(cycleState("junk"), "visible");
  // step < 0 walks backwards (the dialog's left arrow)
  assert.equal(cycleState("hidden", -1), "auto");
  assert.equal(cycleState("visible", -1), "hidden");
  assert.equal(cycleState("auto", -1), "visible");
  assert.equal(cycleState(undefined, -1), "auto");
});

test("mcpState prefers explicit states and migrates legacy sessions", () => {
  const hiddenPerm = [denyRule("a_*")];
  // explicit state map wins over the rules
  assert.equal(mcpState("a", hiddenPerm, { states: { a: "visible" } }), "visible");
  assert.equal(mcpState("a", [], { states: { a: "hidden" } }), "hidden");
  assert.equal(mcpState("a", [], { states: { a: "auto" } }), "auto");
  // not hidden by rules -> visible
  assert.equal(mcpState("a", [], { states: {} }), "visible");
  // legacy sessions (no states map): hidden + old autoUnhide on were the
  // auto-unhide candidates ("auto"); hidden with it off/absent is "hidden"
  assert.equal(mcpState("a", hiddenPerm, { autoUnhide: true }), "auto");
  assert.equal(mcpState("a", hiddenPerm, { autoUnhide: false }), "hidden");
  assert.equal(mcpState("a", hiddenPerm, {}), "hidden");
  assert.equal(mcpState("a", hiddenPerm, undefined), "hidden");
  // junk in the map falls through to the legacy derivation
  assert.equal(mcpState("a", hiddenPerm, { states: { a: "junk" }, autoUnhide: true }), "auto");
});

test("sessionInfoFromEvent unwraps every session event payload shape", () => {
  // Session.Info carries a required `time` block (the bare-Session signal).
  const info = { id: "ses_1", time: { created: 1 }, metadata: { mcpToggle: { deciding: true } } };
  // V2 "data" family: {id: evt, type, data: {sessionID, info}} (wrapper)
  assert.equal(sessionInfoFromEvent({ id: "evt_1", type: "session.updated", data: { sessionID: "ses_1", info } }), info);
  // global-bus envelope: {id, type, properties: {sessionID, info}}
  assert.equal(sessionInfoFromEvent({ id: "evt_2", type: "session.updated", properties: { sessionID: "ses_1", info } }), info);
  // flattened {sessionID, info} payload
  assert.equal(sessionInfoFromEvent({ id: "evt_3", sessionID: "ses_1", info }), info);
  // bare Session delivered as the payload
  assert.equal(sessionInfoFromEvent({ id: "evt_4", type: "session.updated", data: info }), info);
  assert.equal(sessionInfoFromEvent(info), info);
  // sync layer: {type:"sync", syncEvent:{type:"session.updated.1", data:{sessionID, info}}}
  assert.equal(sessionInfoFromEvent({ id: "evt_7", type: "sync", syncEvent: { type: "session.updated.1", data: { sessionID: "ses_1", info } } }), info);
  assert.equal(sessionInfoFromEvent({ id: "evt_8", syncEvent: { data: { sessionID: "ses_1", info } } }), info);
  // data.listen details wrapper
  assert.equal(sessionInfoFromEvent({ details: { id: "evt_9", type: "session.updated", data: { sessionID: "ses_1", info } } }), info);
  // no session anywhere: undefined (the event envelope has no `time`)
  assert.equal(sessionInfoFromEvent(undefined), undefined);
  assert.equal(sessionInfoFromEvent({ id: "evt_5" }), undefined);
  assert.equal(sessionInfoFromEvent({ id: "evt_6", type: "session.updated" }), undefined);
});

test("sessionIDFromEvent never mistakes the event id for the session id", () => {
  const info = { id: "ses_1" };
  assert.equal(sessionIDFromEvent({ id: "evt_1", data: { sessionID: "ses_1", info } }, info), "ses_1");
  assert.equal(sessionIDFromEvent({ id: "evt_2", properties: { sessionID: "ses_1", info } }, info), "ses_1");
  assert.equal(sessionIDFromEvent({ id: "evt_3", info }, info), "ses_1");
  assert.equal(sessionIDFromEvent({ id: "evt_4", data: info }, info), "ses_1");
  assert.equal(sessionIDFromEvent({ id: "evt_5", sessionID: "ses_9" }, info), "ses_9");
  // sync layer and details wrapper keep their session ids too
  assert.equal(sessionIDFromEvent({ id: "evt_7", type: "sync", syncEvent: { type: "session.updated.1", data: { sessionID: "ses_7", info } } }, info), "ses_7");
  assert.equal(sessionIDFromEvent({ details: { data: { sessionID: "ses_8", info } } }, info), "ses_8");
  // no session anywhere: undefined — NEVER the event id
  assert.equal(sessionIDFromEvent({ id: "evt_6" }, undefined), undefined);
  assert.equal(sessionIDFromEvent(undefined, undefined), undefined);
});

test("eventNameFromEvent reads the type wherever the envelope puts it", () => {
  assert.equal(eventNameFromEvent({ type: "session.updated" }), "session.updated");
  assert.equal(eventNameFromEvent({ type: "sync", syncEvent: { type: "session.updated.1" } }), "session.updated.1");
  assert.equal(eventNameFromEvent({ details: { type: "session.created" } }), "session.created");
  assert.equal(eventNameFromEvent({ data: { syncEvent: { type: "session.updated.1" } } }), "session.updated.1");
  assert.equal(eventNameFromEvent(undefined), undefined);
});

test("unwrapSession tolerates wrapped and unwrapped session.get results", () => {
  const info = { id: "ses_1", metadata: { a: 1 } };
  assert.equal(unwrapSession({ data: info }), info);
  assert.equal(unwrapSession(info), info);
  assert.equal(unwrapSession(undefined), undefined);
});

test("sessionPermissions tolerates wrapped, unwrapped, and legacy rulesets", () => {
  const rules = [denyRule("a_*")];
  // V2 API wraps: {data: Session.Info}
  assert.deepEqual(sessionPermissions({ data: { id: "ses_1", permissions: rules } }), rules);
  // client layer unwrapped
  assert.deepEqual(sessionPermissions({ id: "ses_1", permissions: rules }), rules);
  // legacy singular spelling (old SDK Session.permission)
  assert.deepEqual(sessionPermissions({ id: "ses_1", permission: rules }), rules);
  assert.deepEqual(sessionPermissions({ data: { id: "ses_1", permission: rules } }), rules);
  // absent ruleset -> []
  assert.deepEqual(sessionPermissions({ data: { id: "ses_1" } }), []);
  assert.deepEqual(sessionPermissions({ id: "ses_1" }), []);
  assert.deepEqual(sessionPermissions(undefined), []);
  assert.deepEqual(sessionPermissions(null), []);
});

test("mergePatch overwrites values, deletes nulls, and never mutates prev", () => {
  const prev = { deciding: true, error: null, auto: ["a"] };
  const next = mergePatch(prev, {
    deciding: null,
    error: { kind: "timeout", at: 1 },
    chosen: { names: [], at: 2 },
  });
  assert.deepEqual(next, {
    error: { kind: "timeout", at: 1 },
    auto: ["a"],
    chosen: { names: [], at: 2 },
  });
  // prev is untouched
  assert.deepEqual(prev, { deciding: true, error: null, auto: ["a"] });
  // empty patch copies; missing prev is treated as {}
  assert.deepEqual(mergePatch(prev, {}), { deciding: true, error: null, auto: ["a"] });
  assert.deepEqual(mergePatch(undefined, { a: 1 }), { a: 1 });
  // deleting an absent key is a no-op
  assert.deepEqual(mergePatch({}, { ghost: null }), {});
});

test("normalizeChoice keeps clean picks and drops junk", () => {
  assert.deepEqual(normalizeChoice({ names: ["a", "b"], at: 7 }), { names: ["a", "b"], at: 7 });
  // "chose nothing" is still a flashable choice
  assert.deepEqual(normalizeChoice({ names: [], at: 1 }), { names: [], at: 1 });
  // non-string names are filtered; a missing/garbage timestamp becomes 0
  assert.deepEqual(normalizeChoice({ names: ["a", 7, null], at: "x" }), { names: ["a"], at: 0 });
  assert.equal(normalizeChoice(undefined), undefined);
  assert.equal(normalizeChoice(null), undefined);
  assert.equal(normalizeChoice("junk"), undefined);
  assert.equal(normalizeChoice(42), undefined);
  assert.equal(normalizeChoice(["a"]), undefined);
});

test("planVisibility: a task starts with every managed server hidden", () => {
  const base = {
    hidden: ["a", "d"], // already hidden (connected or not)
    enabled: ["b", "c"], // the previous task's auto-enabled servers
    autoNow: ["b", "c"],
    pinned: ["z"],
  };
  // the task-start reset (needed: []) hides everything managed...
  assert.deepEqual(planVisibility({ ...base, needed: [], mid: false }), {
    targetHidden: ["a", "d", "b", "c"],
    nextAuto: [],
  });
  // ...and the task's decision only ADDS what this task needs
  assert.deepEqual(planVisibility({ ...base, needed: ["b"], mid: false }), {
    targetHidden: ["a", "d", "c"],
    nextAuto: ["b"],
  });
  // a failed / empty task-start decision leaves the reset standing
  assert.deepEqual(planVisibility({ ...base, needed: [], mid: false }).nextAuto, []);
});

test("planVisibility: mid-task plans are additive-only and sticky", () => {
  const base = { hidden: ["a", "d"], enabled: ["b"], autoNow: ["b"], pinned: ["z"] };
  // un-hiding "a" mid-task keeps "b" on and accumulates the markers
  assert.deepEqual(planVisibility({ ...base, needed: ["a"], mid: true }), {
    targetHidden: ["d"],
    nextAuto: ["a", "b"],
  });
  // listing nothing mid-task never disables anything
  assert.deepEqual(planVisibility({ ...base, needed: [], mid: true }), {
    targetHidden: ["a", "d"],
    nextAuto: ["b"],
  });
});

test("planVisibility never touches manual pins", () => {
  // inconsistent state on purpose: pinned names in hidden/enabled/needed
  assert.deepEqual(
    planVisibility({
      hidden: ["z"],
      enabled: ["y"],
      autoNow: ["y"],
      pinned: ["y", "z"],
      needed: ["y", "z"],
      mid: false,
    }),
    { targetHidden: [], nextAuto: [] },
  );
  // a pick can enable a managed server that is not hidden yet (no-op on rules)
  assert.deepEqual(
    planVisibility({ hidden: ["h"], enabled: [], autoNow: [], pinned: [], needed: ["a"], mid: false }),
    { targetHidden: ["h"], nextAuto: ["a"] },
  );
});

test("headerClickAction routes right-click to the options UI", () => {
  // right button (mouse) opens the options dialog
  assert.equal(headerClickAction({ button: 2 }), "options");
  // left / middle / wheel-less events keep toggling the disclosure
  assert.equal(headerClickAction({ button: 0 }), "toggle");
  assert.equal(headerClickAction({ button: 1 }), "toggle");
  assert.equal(headerClickAction({}), "toggle");
  assert.equal(headerClickAction(undefined), "toggle");
});

test("isPairedRelease acts only on a completed press+release of one button", () => {
  // press and release of the same button: the click is complete
  assert.equal(isPairedRelease(2, { button: 2 }), true);
  assert.equal(isPairedRelease(0, { button: 0 }), true);
  // no press seen on the element: a stray release must not act (the
  // leftover release of the click that opened a dialog, a drag release)
  assert.equal(isPairedRelease(null, { button: 2 }), false);
  assert.equal(isPairedRelease(undefined, { button: 0 }), false);
  // release of a different button than the press must not act
  assert.equal(isPairedRelease(2, { button: 0 }), false);
  assert.equal(isPairedRelease(0, { button: 2 }), false);
  // malformed release events never pair with a missing press
  assert.equal(isPairedRelease(null, {}), false);
  assert.equal(isPairedRelease(undefined, undefined), false);
});

test("bulkActionRows hides only the actions that would change nothing", () => {
  // everything auto: hide-all and show-all are both legitimate moves
  assert.deepEqual(bulkActionRows(["auto", "auto"]), [
    { title: "Hide All MCPs", value: "__hide_all__" },
    { title: "Show All MCPs", value: "__show_all__" },
  ]);
  // everything hidden: hide-all is the no-op
  assert.deepEqual(bulkActionRows(["hidden", "hidden"]), [
    { title: "Show All MCPs", value: "__show_all__" },
    { title: "Auto-unhide All MCPs", value: "__auto_all__" },
  ]);
  // everything visible: show-all is the no-op
  assert.deepEqual(bulkActionRows(["visible", "visible"]), [
    { title: "Hide All MCPs", value: "__hide_all__" },
    { title: "Auto-unhide All MCPs", value: "__auto_all__" },
  ]);
});

test("bulkActionRows offers every action for mixed states and none without servers", () => {
  assert.deepEqual(
    bulkActionRows(["auto", "hidden", "visible"]).map((r) => r.value),
    ["__hide_all__", "__show_all__", "__auto_all__"],
  );
  // no servers -> every bulk action would be a no-op
  assert.deepEqual(bulkActionRows([]), []);
  assert.deepEqual(bulkActionRows(), []);
});
