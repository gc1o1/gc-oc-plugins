// Pure guard logic for toolcall-guard. No OpenCode imports, no side effects:
// everything here is unit-tested in tests/toolcall-guard.test.mjs (`node --test`).
//
// The guard exists because an autoregressive model can degenerate into streams
// of empty-argument or identical tool calls (hundreds per turn). Each rejected
// call must fail fast with a message the model can act on, and the burst must
// trip a circuit breaker before it floods the transcript.

export const DEFAULTS = {
  // Tool names that bypass empty/duplicate/streak rules (intentionally repetitive
  // pollers etc.). The tripwire circuit breaker still applies to them.
  tools: [],
  // Identical call (same tool + same arguments) in flight, or completed within
  // this window, is suppressed as a duplicate.
  dedupeWindowMs: 1500,
  // Identical call failing this many times unchanged is rejected until the
  // arguments change or the streak expires.
  streakFails: 3,
  streakTtlMs: 10 * 60 * 1000,
  // Guard rejections within tripwireWindowMs that mark the session as looping.
  tripwire: 8,
  tripwireWindowMs: 60 * 1000,
  // Interrupt the runaway turn once rejections reach tripwire * interruptFactor
  // (0 disables the interrupt escalation).
  interruptFactor: 2,
  // Inject one steering note when the tripwire fires.
  steerAtTripwire: true,
};

/** Stable stringify: object key order never changes the signature. */
export function stableStringify(value) {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify(value[k])).join(",") + "}";
}

/**
 * Best-effort "required input properties" of a tool schema.
 * Accepts a raw JSON schema, a schema factory function, a zod schema
 * (toJSONSchema or safeParse), or a Standard Schema (~standard vendor with
 * jsonSchema.input, or plain ~standard.validate). As a last resort the
 * validator itself is asked to validate {} - with nothing provided, every
 * top-level issue path is a required key. Returns:
 *   - string[] : schema understood, these properties are required (may be [])
 *   - null     : schema unknown/unparseable -> skip the empty-argument rule
 */
export function schemaRequired(input) {
  try {
    if (input === null || input === undefined) return null;
    const eff = effectRequired(input);
    if (eff !== null) return eff;
    let schema = input;
    if (typeof schema === "function") {
      // Registry entries may store the schema as a factory.
      try { schema = schema(); } catch { return null; }
      if (typeof schema === "function" || schema === null || schema === undefined) return null;
    }
    if (typeof schema.toJSONSchema === "function") {
      schema = schema.toJSONSchema({ io: "input" });
    } else if (schema["~standard"] && schema["~standard"].vendor && schema["~standard"].vendor.jsonSchema) {
      const vendor = schema["~standard"].vendor.jsonSchema;
      if (typeof vendor.input === "function") schema = vendor.input({ target: "draft-2020-12" });
      else if (vendor.input) schema = vendor.input;
    }
    if (schema && typeof schema === "object" && !Array.isArray(schema)) {
      if (Array.isArray(schema.required)) return schema.required.filter((k) => typeof k === "string");
      if (schema.properties && typeof schema.properties === "object") return [];
    }
    const issues = validateEmpty(schema);
    if (issues) {
      const keys = new Set();
      for (const issue of issues) {
        const p = issue && issue.path;
        // Exactly one path element against {} = missing/invalid top-level key.
        // Object-level issues (empty path) and nested paths are ignored.
        if (Array.isArray(p) && p.length === 1 && typeof p[0] === "string") keys.add(p[0]);
      }
      return [...keys];
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Effect-Schema struct shapes as marshaled into the tool registry: a callable
 * stub carrying `fields` (name -> field schema) and `ast` (an AST node whose
 * `propertySignatures` entries are { name, type }). A property is optional
 * exactly when its type node carries `context.isOptional === true`. Returns
 * string[] (possibly empty) when the shape is fully understood, or null to
 * let the other resolvers try - anything unrecognized means "do not guess".
 */
function effectRequired(x) {
  try {
    const ast = x && x.ast;
    if (!ast || typeof ast !== "object" || ast._tag !== "Objects") return null;
    const sigs = ast.propertySignatures;
    if (!Array.isArray(sigs)) return null;
    if (Array.isArray(ast.indexSignatures) && ast.indexSignatures.length > 0) return null;
    const names = [];
    for (const sig of sigs) {
      if (!sig || typeof sig.name !== "string") return null;
      const type = sig.type;
      if (!type || typeof type !== "object") return null;
      const ctx = type.context;
      if (ctx !== undefined) {
        if (ctx.isOptional === true) continue;
        if (ctx.isOptional !== false) return null; // unknown marker
      }
      names.push(sig.name);
    }
    // Cross-check against the attached field map when present.
    const fields = x.fields;
    if (fields !== undefined && fields !== null) {
      if (typeof fields !== "object") return null;
      const keys = Object.keys(fields);
      const sigNames = sigs.map((s) => s.name).sort();
      if (keys.length !== sigNames.length || keys.slice().sort().some((k, i) => k !== sigNames[i])) return null;
    }
    return names;
  } catch {
    return null;
  }
}

/**
 * Validate {} against a zod-like (safeParse) or Standard Schema (~standard
 * .validate) validator. Returns its issues, [] when {} is valid, or null when
 * the validator is not understood (including async validators).
 */
function validateEmpty(schema) {
  try {
    if (schema && typeof schema === "object") {
      let result;
      if (typeof schema.safeParse === "function") {
        result = schema.safeParse({});
        if (result && typeof result.then === "function") return null;
        if (result && typeof result === "object") {
          return result.success
            ? []
            : result.error && Array.isArray(result.error.issues)
              ? result.error.issues
              : null;
        }
        return null;
      }
      const std = schema["~standard"];
      if (std && typeof std.validate === "function") {
        result = std.validate({});
        if (result && typeof result.then === "function") return null;
        if (result && typeof result === "object") {
          return Array.isArray(result.issues) ? result.issues : [];
        }
        return null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

const EMPTY = (v) =>
  v === undefined || v === null || v === "" ||
  (typeof v === "string" && v.trim() === "") ||
  (Array.isArray(v) && v.length === 0);

/**
 * null when the arguments are usable, otherwise a short human-readable detail
 * of what is missing/empty. `required` null/[] means nothing is known to be
 * required, so the call is never flagged here.
 */
export function emptyReason(input, required) {
  if (!Array.isArray(required) || required.length === 0) return null;
  if (input === null || input === undefined) {
    return required.length > 1 ? "no arguments at all" : `missing argument "${required[0]}"`;
  }
  if (typeof input !== "object" || Array.isArray(input)) return "non-object arguments";
  const missing = required.filter((k) => EMPTY(input[k]));
  if (missing.length === 0) return null;
  const detail = missing.map((k) => `missing or empty argument "${k}"`).join(", ");
  return Object.keys(input).length === 0 ? `no arguments (${detail})` : detail;
}

const SIG_SEP = "\u0000";

/** Per-session guard state. `now` is injectable for tests. */
export class State {
  constructor(options = {}, now = () => Date.now()) {
    this.opts = { ...DEFAULTS, ...options };
    this.now = now;
    this.inflight = new Map(); // callID -> { sig, ts }
    this.recent = new Map();   // sig -> ts of last dispatch/finish
    this.streaks = new Map();  // sig -> { fails, ts }
    this.rejections = [];      // ts of guard rejections (tripwire window)
    this.steered = false;
    this.interrupted = false;
  }

  sig(tool, input) {
    return tool + SIG_SEP + stableStringify(input);
  }

  /**
   * Decide whether a call may run. Returns { ok: true, sig } or
   * { ok: false, reason, message } where reason is
   * "tripwire" | "empty" | "duplicate" | "streak".
   */
  check(tool, input, required) {
    const now = this.now();
    this.sweep(now);

    if (this.tripActive(now)) {
      return {
        ok: false,
        reason: "tripwire",
        message:
          "toolcall-guard: LOOP DETECTED - tool calls are being rejected in a burst. " +
          "All tool calls are blocked briefly. STOP emitting tool calls, state what you " +
          "were trying to do, and ask the user how to proceed.",
      };
    }

    const exempt = Array.isArray(this.opts.tools) && this.opts.tools.includes(tool);
    const sig = this.sig(tool, input);
    if (exempt) return { ok: true, sig };

    const detail = emptyReason(input, required);
    if (detail !== null) {
      return {
        ok: false,
        reason: "empty",
        message:
          `toolcall-guard: ${tool} called with ${detail}. Nothing ran. ` +
          "Re-issue the call with concrete arguments; do not repeat it unchanged.",
      };
    }

    let inflight = false;
    for (const entry of this.inflight.values()) {
      if (entry.sig === sig) { inflight = true; break; }
    }
    const last = this.recent.get(sig);
    if (inflight || (last !== undefined && now - last < this.opts.dedupeWindowMs)) {
      return {
        ok: false,
        reason: "duplicate",
        message:
          `toolcall-guard: duplicate call suppressed - ${tool} with identical arguments ` +
          "is already running or just completed. Nothing ran. Wait for its result before retrying.",
      };
    }

    const streak = this.streaks.get(sig);
    if (streak && streak.fails >= this.opts.streakFails) {
      return {
        ok: false,
        reason: "streak",
        message:
          `toolcall-guard: ${tool} with identical arguments already failed ${streak.fails} times. ` +
          "Nothing ran. STOP repeating it - change the arguments, try a different approach, " +
          "or ask the user.",
      };
    }

    return { ok: true, sig };
  }

  /** Record a call that passed the guard and is about to execute. */
  dispatch(callID, sig) {
    const now = this.now();
    this.inflight.set(callID, { sig, ts: now });
    this.recent.set(sig, now);
  }

  /** Record the outcome (execute.after) of a dispatched call. */
  finish(callID, status) {
    const entry = this.inflight.get(callID);
    this.inflight.delete(callID);
    if (!entry) return;
    const now = this.now();
    this.recent.set(entry.sig, now);
    if (status === "error") {
      const streak = this.streaks.get(entry.sig);
      this.streaks.set(entry.sig, { fails: (streak ? streak.fails : 0) + 1, ts: now });
    } else {
      this.streaks.delete(entry.sig);
    }
  }

  /**
   * Record a guard rejection and return the escalation level:
   * null | "steer" (tripwire just fired) | "interrupt" (runaway past 2x).
   */
  recordRejection() {
    const now = this.now();
    this.rejections.push(now);
    const n = this.rejections.length;
    if (this.opts.interruptFactor > 0 &&
        n >= this.opts.tripwire * this.opts.interruptFactor &&
        !this.interrupted) {
      this.interrupted = true;
      return "interrupt";
    }
    if (this.opts.steerAtTripwire && n === this.opts.tripwire && !this.steered) {
      this.steered = true;
      return "steer";
    }
    return null;
  }

  tripActive(now = this.now()) {
    this.sweep(now);
    return this.rejections.length >= this.opts.tripwire;
  }

  /** Drop expired entries so an ended burst self-heals. */
  sweep(now) {
    const inflightMax = Math.max(15000, this.opts.dedupeWindowMs * 10);
    for (const [id, entry] of this.inflight) {
      if (now - entry.ts > inflightMax) this.inflight.delete(id);
    }
    for (const [sig, ts] of this.recent) {
      if (now - ts >= this.opts.dedupeWindowMs) this.recent.delete(sig);
    }
    for (const [sig, streak] of this.streaks) {
      if (now - streak.ts > this.opts.streakTtlMs) this.streaks.delete(sig);
    }
    this.rejections = this.rejections.filter((ts) => now - ts < this.opts.tripwireWindowMs);
    if (this.rejections.length < this.opts.tripwire) {
      this.steered = false;
      this.interrupted = false;
    }
  }
}
