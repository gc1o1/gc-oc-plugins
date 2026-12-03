import test from "node:test";
import assert from "node:assert/strict";
import { stableStringify, schemaRequired, emptyReason, State } from "../shared.js";

// A clock we can advance by hand, injected into State.
function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, tick: (ms) => { t += ms; } };
}

test("stableStringify is key-order independent", () => {
  assert.equal(stableStringify({ b: 1, a: [2, { d: 4, c: 3 }] }),
               stableStringify({ a: [2, { c: 3, d: 4 }], b: 1 }));
  assert.notEqual(stableStringify({ a: 1 }), stableStringify({ a: 2 }));
  assert.equal(stableStringify(undefined), "undefined");
  assert.equal(stableStringify([1, "x"]), '[1,"x"]');
});

test("schemaRequired understands JSON schema, zod, and Standard Schema", () => {
  assert.deepEqual(schemaRequired({ type: "object", properties: { a: {} }, required: ["a"] }), ["a"]);
  assert.deepEqual(schemaRequired({ type: "object", properties: { a: {} } }), []);
  assert.equal(schemaRequired(undefined), null);
  assert.equal(schemaRequired({}), null);
  assert.equal(schemaRequired(() => {}), null);

  const zodLike = { toJSONSchema: (opts) => {
    assert.deepEqual(opts, { io: "input" });
    return { type: "object", required: ["cmd"] };
  } };
  assert.deepEqual(schemaRequired(zodLike), ["cmd"]);

  const standardLike = { "~standard": { vendor: { jsonSchema: {
    input: (opts) => {
      assert.equal(opts.target, "draft-2020-12");
      return { type: "object", required: ["x"] };
    },
  } } } };
  assert.deepEqual(schemaRequired(standardLike), ["x"]);

  const throwing = { toJSONSchema: () => { throw new Error("boom"); } };
  assert.equal(schemaRequired(throwing), null);
});

test("emptyReason flags empty/missing required arguments only", () => {
  assert.equal(emptyReason({ a: "hello" }, ["a"]), null);
  assert.equal(emptyReason({ a: 0 }, ["a"]), null, "0 is a real value");
  assert.equal(emptyReason({ a: false }, ["a"]), null, "false is a real value");
  assert.equal(emptyReason({}, null), null, "unknown schema -> never flag");
  assert.equal(emptyReason({}, []), null, "nothing required -> never flag");

  assert.equal(emptyReason(undefined, ["a"]), 'missing argument "a"');
  assert.equal(emptyReason(null, ["a", "b"]), "no arguments at all");
  assert.equal(emptyReason({}, ["a"]), 'no arguments (missing or empty argument "a")');
  assert.equal(emptyReason({ a: "" }, ["a"]), 'missing or empty argument "a"');
  assert.equal(emptyReason({ a: "   " }, ["a"]), 'missing or empty argument "a"');
  assert.equal(emptyReason({ a: [] }, ["a"]), 'missing or empty argument "a"');
  assert.equal(emptyReason({ b: 1 }, ["a", "c"]),
               'missing or empty argument "a", missing or empty argument "c"');
  assert.equal(emptyReason("oops", ["a"]), "non-object arguments");
});

test("guard blocks empty arguments with a re-issue message", () => {
  const c = clock();
  const s = new State({}, c.now);
  const out = s.check("read", {}, ["file_path"]);
  assert.equal(out.ok, false);
  assert.equal(out.reason, "empty");
  assert.match(out.message, /toolcall-guard: read called with no arguments/);
  assert.match(out.message, /Re-issue the call with concrete arguments/);
});

test("guard never flags calls to schemaless or exempt tools", () => {
  const c = clock();
  const s = new State({ tools: ["todoread"] }, c.now);
  assert.equal(s.check("todoread", {}, null).ok, true);
  assert.equal(s.check("todoread", {}, []).ok, true);
  assert.equal(s.check("todoread", {}, ["ignored"]).ok, true, "exempt skips the empty rule");
});

test("duplicate suppression: in-flight and recent identical calls", () => {
  const c = clock();
  const s = new State({}, c.now);
  const first = s.check("bash", { command: "ls" }, ["command"]);
  assert.equal(first.ok, true);

  s.dispatch("call-1", first.sig);
  const dup1 = s.check("bash", { command: "ls" }, ["command"]);
  assert.equal(dup1.reason, "duplicate", "identical call while in flight is suppressed");

  s.finish("call-1", "completed");
  const dup2 = s.check("bash", { command: "ls" }, ["command"]);
  assert.equal(dup2.reason, "duplicate", "identical call right after completion is suppressed");

  c.tick(1600);
  const ok = s.check("bash", { command: "ls" }, ["command"]);
  assert.equal(ok.ok, true, "identical call after the window is legitimate");

  const other = s.check("bash", { command: "pwd" }, ["command"]);
  assert.equal(other.ok, true, "different arguments are never a duplicate");
});

test("failure streak: unchanged failing call is rejected and success resets it", () => {
  const c = clock();
  const s = new State({}, c.now);
  // Retries spaced beyond the dedupe window: the streak rule applies.
  for (let i = 0; i < 3; i++) {
    c.tick(2000);
    const out = s.check("glob", { pattern: "*.nope" }, ["pattern"]);
    assert.equal(out.ok, true, `attempt ${i} should run`);
    s.dispatch(`call-${i}`, out.sig);
    s.finish(`call-${i}`, "error");
  }
  c.tick(2000);
  const blocked = s.check("glob", { pattern: "*.nope" }, ["pattern"]);
  assert.equal(blocked.reason, "streak");
  assert.match(blocked.message, /already failed 3 times/);
  assert.match(blocked.message, /STOP repeating it/);

  const changed = s.check("glob", { pattern: "*.yes" }, ["pattern"]);
  assert.equal(changed.ok, true, "changed arguments are allowed");

  // A success resets the streak for that signature.
  const reset = new State({}, c.now);
  for (let i = 0; i < 2; i++) {
    c.tick(2000);
    const out = reset.check("glob", { pattern: "*.x" }, ["pattern"]);
    reset.dispatch(`r-${i}`, out.sig);
    reset.finish(`r-${i}`, "error");
  }
  c.tick(2000);
  const ok = reset.check("glob", { pattern: "*.x" }, ["pattern"]);
  reset.dispatch("r-3", ok.sig);
  reset.finish("r-3", "completed");
  c.tick(2000);
  const after = reset.check("glob", { pattern: "*.x" }, ["pattern"]);
  assert.equal(after.ok, true);
});

test("streak expires after streakTtlMs", () => {
  const c = clock();
  const s = new State({ streakFails: 1, streakTtlMs: 5000 }, c.now);
  const out = s.check("glob", { pattern: "a" }, ["pattern"]);
  s.dispatch("c", out.sig);
  s.finish("c", "error");
  c.tick(2000);
  assert.equal(s.check("glob", { pattern: "a" }, ["pattern"]).reason, "streak");
  c.tick(3001); // 5001ms after the failure: streak forgotten, dedupe long gone
  assert.equal(s.check("glob", { pattern: "a" }, ["pattern"]).ok, true);
});

test("tripwire: rejection burst blocks everything, then self-heals", () => {
  const c = clock();
  const s = new State({ tripwire: 3, tripwireWindowMs: 60_000, interruptFactor: 2 }, c.now);

  assert.equal(s.recordRejection(), null);
  assert.equal(s.recordRejection(), null);
  assert.equal(s.recordRejection(), "steer", "tripwire firing escalates once with a steer");

  const blocked = s.check("bash", { command: "ls" }, ["command"]);
  assert.equal(blocked.reason, "tripwire");
  assert.match(blocked.message, /LOOP DETECTED/);

  assert.equal(s.recordRejection(), null);
  assert.equal(s.recordRejection(), null);
  assert.equal(s.recordRejection(), "interrupt", "2x threshold (6th rejection) escalates to interrupt");
  assert.equal(s.recordRejection(), null, "interrupt escalation fires only once");

  // Exempt tools are still stopped by the trip (session-level circuit breaker).
  const exempt = new State({ tripwire: 1, tools: ["todoread"] }, c.now);
  exempt.recordRejection();
  assert.equal(exempt.check("todoread", {}, null).reason, "tripwire");

  // After the window drains the session self-heals and escalation rearms.
  c.tick(60_001);
  assert.equal(s.check("bash", { command: "ls" }, ["command"]).ok, true);
  s.recordRejection();
  s.recordRejection();
  assert.equal(s.recordRejection(), "steer", "escalation rearms after the burst passes");
});

test("states are per-session and signatures are per-tool", () => {
  const c = clock();
  const a = new State({}, c.now);
  const b = new State({}, c.now);
  const sa = a.check("bash", { command: "ls" }, ["command"]);
  a.dispatch("a1", sa.sig);
  assert.equal(a.check("bash", { command: "ls" }, ["command"]).ok, false, "session A dedupes");
  assert.equal(b.check("bash", { command: "ls" }, ["command"]).ok, true, "session B unaffected");
  assert.equal(a.check("other", { command: "ls" }, ["command"]).ok, true, "different tool is not a duplicate");
});

test("hung in-flight call eventually stops blocking retries", () => {
  const c = clock();
  const s = new State({}, c.now);
  const out = s.check("bash", { command: "sleep 999" }, ["command"]);
  s.dispatch("hang", out.sig);
  c.tick(30_000);
  assert.equal(s.check("bash", { command: "sleep 999" }, ["command"]).ok, true);
});

test("schemaRequired unwraps schema factory functions", () => {
  const factory = () => ({ type: "object", properties: { cmd: {} }, required: ["cmd"] });
  assert.deepEqual(schemaRequired(factory), ["cmd"]);
  assert.equal(schemaRequired(() => { throw new Error("boom"); }), null);
  assert.equal(schemaRequired(() => undefined), null);
});

test("schemaRequired derives required keys by validating {} (zod-like and Standard Schema)", () => {
  const zodLike = {
    safeParse: (v) => {
      assert.deepEqual(v, {});
      return {
        success: false,
        error: {
          issues: [{ path: ["arg"] }, { path: [] }, { path: ["nested", "x"] }, { path: ["arg"] }],
        },
      };
    },
  };
  assert.deepEqual(schemaRequired(zodLike), ["arg"], "top-level issue paths only, deduped");

  const lenient = { safeParse: () => ({ success: true, value: {} }) };
  assert.deepEqual(schemaRequired(lenient), [], "nothing required");

  const standardLike = { "~standard": { validate: () => ({ issues: [{ path: ["x"] }] }) } };
  assert.deepEqual(schemaRequired(standardLike), ["x"]);

  const standardOk = { "~standard": { validate: () => ({ value: {} }) } };
  assert.deepEqual(schemaRequired(standardOk), []);

  const asyncLike = { safeParse: () => Promise.resolve({ success: true }) };
  assert.equal(schemaRequired(asyncLike), null, "async validators are not guessed at");
});

test("schemaRequired reads Effect-Schema struct ASTs (registry input stubs)", () => {
  // Shape captured from the live registry: a callable stub carrying `fields`
  // and an `ast` whose propertySignatures mark optional types via
  // `type.context.isOptional === true` (shell: command required, the rest not).
  const shellLike = () => undefined;
  shellLike.fields = { command: {}, workdir: {}, timeout: {}, background: {} };
  shellLike.ast = {
    _tag: "Objects",
    propertySignatures: [
      { name: "command", type: { "~effect/Schema": "~effect/Schema", annotations: { description: "Shell command string to execute" }, _tag: "String" } },
      { name: "workdir", type: { _tag: "String", context: { isOptional: true, isMutable: false } } },
      { name: "timeout", type: { _tag: "Number", context: { isOptional: false, isMutable: false } } },
      { name: "background", type: { _tag: "Boolean", context: { isOptional: true } } },
    ],
    indexSignatures: [],
  };
  assert.deepEqual(schemaRequired(shellLike), ["command", "timeout"]);

  // Optional-only struct: understood, nothing required.
  const allOpt = () => undefined;
  allOpt.fields = { a: {} };
  allOpt.ast = {
    _tag: "Objects",
    propertySignatures: [{ name: "a", type: { _tag: "String", context: { isOptional: true } } }],
    indexSignatures: [],
  };
  assert.deepEqual(schemaRequired(allOpt), []);

  // Unknown optional markers, open shapes, and name mismatches: never guess.
  const weirdMarker = () => undefined;
  weirdMarker.ast = {
    _tag: "Objects",
    propertySignatures: [{ name: "a", type: { _tag: "String", context: { isMutable: false } } }],
    indexSignatures: [],
  };
  assert.equal(schemaRequired(weirdMarker), null, "context without isOptional is unknown");

  const openShape = () => undefined;
  openShape.ast = {
    _tag: "Objects",
    propertySignatures: [],
    indexSignatures: [{ type: { _tag: "String" } }],
  };
  assert.equal(schemaRequired(openShape), null, "index signatures hide required-ness");

  const mismatched = () => undefined;
  mismatched.fields = { other: {} };
  mismatched.ast = {
    _tag: "Objects",
    propertySignatures: [{ name: "a", type: { _tag: "String" } }],
    indexSignatures: [],
  };
  assert.equal(schemaRequired(mismatched), null, "fields/ast disagreement is not guessed at");

  assert.equal(schemaRequired(() => undefined), null, "plain stub without ast still unknown");
});
