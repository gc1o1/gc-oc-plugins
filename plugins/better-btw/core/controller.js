import {
  PACKET_LIMITS,
  buildBlankPacket,
  buildNearbyPacket,
  buildPickedPacket,
  comparePackets,
} from "./packet.js";
import { PROMPT_LIMITS, buildAsidePrompt } from "./prompt.js";
import {
  buildEmptyRetryPrompt,
  buildSessionAsk,
  buildSessionFollowUp,
} from "./session-prompt.js";
import { createStoreId, sameScope } from "./store.js";
import { utf8Bytes } from "./text.js";

/** A scope key is exactly the three identity fields, never display metadata. */
export function createScopeKey(scope) {
  if (!scope || typeof scope !== "object") return "";
  const part = (value) => (value === undefined || value === null ? "" : String(value));
  return [part(scope.connection), part(scope.projectID), part(scope.sessionID)].join("|");
}

const HOST_CODES = new Set([
  "aborted",
  "unsupported",
  "denied",
  "network",
  "empty",
  "timeout",
  "unknown",
]);

const DEFAULT_MESSAGES = Object.freeze({
  aborted: "The request was stopped.",
  unsupported: "This host does not support that request.",
  denied: "The host denied the request.",
  network: "The request could not reach the host.",
  empty: "The model returned an empty answer.",
  timeout: "The request timed out.",
  unknown: "The request failed.",
});

function cloneJson(value) {
  if (value === undefined) return null;
  try {
    return structuredClone(value);
  } catch {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch {
      return null;
    }
  }
}

function freezeDeep(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) freezeDeep(value[key]);
  return value;
}

function frozenJson(value) {
  if (value === null || value === undefined) return null;
  return freezeDeep(cloneJson(value));
}

function firstStatus(error) {
  for (const value of [error?.status, error?.statusCode, error?.response?.status, error?.data?.status]) {
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return null;
}

function errorText(error) {
  if (typeof error === "string") return error;
  if (!error || typeof error !== "object") return "";
  return [error.name, error.code, error.message].filter((part) => typeof part === "string").join(" ");
}

/**
 * One provider/host failure must never leak a prompt, a transcript, an echoed
 * question, an excerpt or a credential into the panel. The raw message is read
 * only to classify the failure; the returned message is always the fixed
 * default for the code, so no caller can surface provider text by accident.
 */
export function normalizeHostError(error) {
  if (!error) return { code: "unknown", message: DEFAULT_MESSAGES.unknown };

  if (typeof error === "object" && HOST_CODES.has(error.code)) {
    return { code: error.code, message: DEFAULT_MESSAGES[error.code] };
  }

  const name = typeof error?.name === "string" ? error.name : "";
  const rawCode = typeof error?.code === "string" ? error.code : "";
  const code = rawCode.toUpperCase();
  const status = firstStatus(error);
  const text = errorText(error);
  const message = typeof error?.message === "string" ? error.message : typeof error === "string" ? error : "";

  const mapped = (() => {
    if (name === "TimeoutError" || code === "ETIMEDOUT" || code === "TIMEOUT" || status === 408 || status === 504) {
      return "timeout";
    }
    if (name === "AbortError" || code === "ABORT_ERR" || code === "ABORTED" || /request was aborted/i.test(message)) {
      return "aborted";
    }
    if (status === 401 || status === 403) return "denied";
    if (status === 404 || status === 405 || status === 501) return "unsupported";
    if (["EACCES", "EPERM", "UNAUTHORIZED", "FORBIDDEN", "DENIED"].includes(code)) return "denied";
    if (["ENOTSUP", "NOT_IMPLEMENTED", "UNSUPPORTED"].includes(code)) return "unsupported";
    if (/not (?:supported|implemented|available)|unknown (?:route|method)|no such (?:route|method)/i.test(message)) {
      return "unsupported";
    }
    if (/denied|forbidden|unauthorized|not permitted|permission/i.test(message)) return "denied";
    if (
      /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ECONNABORTED|EPIPE|ENETDOWN/.test(code)
      || /^UND_ERR_/.test(code)
      || name === "FetchError"
      || /fetch failed|network|connection refused|socket hang up|failed to fetch|getaddrinfo/i.test(text)
    ) {
      return "network";
    }
    if (status === 502 || status === 503) return "network";
    if (code === "EMPTY" || /empty (?:response|answer|result)|returned no text/i.test(message)) return "empty";
    return "unknown";
  })();

  return { code: mapped, message: DEFAULT_MESSAGES[mapped] };
}

function sanitizeModel(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || null;
  }
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const providerID = typeof value.providerID === "string" ? value.providerID.trim() : "";
  const id = typeof value.id === "string" ? value.id.trim() : "";
  if (!providerID || !id) return null;
  const model = { providerID, id };
  if (typeof value.variant === "string" && value.variant.trim()) model.variant = value.variant.trim();
  return model;
}

function usageFrom(result) {
  if (!result || typeof result !== "object") return null;
  const usage = {};
  if (Object.hasOwn(result, "tokens") && result.tokens !== undefined && result.tokens !== null) {
    usage.tokens = result.tokens;
  }
  if (Object.hasOwn(result, "cost") && result.cost !== undefined && result.cost !== null) {
    usage.cost = result.cost;
  }
  return Object.keys(usage).length > 0 ? usage : null;
}

/** Two finite numbers add exactly; normalize away binary float noise only. */
function addUsageValue(first, second) {
  const sum = first + second;
  return Number.isFinite(sum) ? Number.parseFloat(sum.toPrecision(15)) : sum;
}

/**
 * Combine the empty first attempt's usage with the retry's usage. Numeric
 * finite values are summed; a value only one side reports is kept as-is; when
 * neither side reports anything the result is null. Nothing is estimated.
 */
function mergeUsage(first, second) {
  const usage = {};
  for (const key of ["tokens", "cost"]) {
    const a = first && Object.hasOwn(first, key) ? first[key] : undefined;
    const b = second && Object.hasOwn(second, key) ? second[key] : undefined;
    if (
      typeof a === "number" && Number.isFinite(a)
      && typeof b === "number" && Number.isFinite(b)
    ) {
      usage[key] = addUsageValue(a, b);
    } else if (b !== undefined) {
      usage[key] = b;
    } else if (a !== undefined) {
      usage[key] = a;
    }
  }
  return Object.keys(usage).length > 0 ? usage : null;
}

const MESSAGES = Object.freeze({
  noSession: "Open a session to ask a side question.",
  busyCapacity: "The margin is busy. Three asides are already waiting; try again when one finishes.",
  busyDisposed: "The margin is shutting down.",
  modelUnavailable: "No model is available for this aside. Choose a model, then try again.",
  timeout: "The request timed out.",
  empty: "The model returned an empty answer.",
  emptyAfterRetry: "The model returned an empty answer again after an automatic retry.",
  aborted: "The request was stopped.",
  unsupportedFrozen: "This host cannot run frozen asides.",
  unsupportedLive: "This host cannot run live asides.",
  notFollowable: "Live asides cannot be followed up. Start a new side conversation.",
  notReady: "Wait for the latest aside answer before following up.",
  notRetryable: "Only a failed or cancelled turn can be retried.",
  notFound: "That aside is no longer in the margin.",
});

function fail(code, message) {
  return { ok: false, error: { code, message } };
}

function scopeUsable(scope) {
  return Boolean(scope) && typeof scope === "object" && !Array.isArray(scope);
}

/**
 * Deterministic margin lifecycle: capture → admission → one queued attempt →
 * exactly one commit. A session answer that returns no text is retried at most
 * once, with a plain-prose nudge; that retry still shares the one turn and the
 * one commit. All timing, ids and I/O are injected; the controller never
 * touches the parent session, never copies and never prompts otherwise.
 */
export class MarginController {
  #store;
  #host;
  #settings;
  #now;
  #id;
  #setTimer;
  #clearTimer;
  #timeoutMs;

  #jobs = new Map(); // admission order, active only
  #epoch = 0;
  #disposed = false;
  #idleWaiters = [];

  constructor({
    store,
    host,
    settings,
    now = Date.now,
    id = createStoreId,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    timeoutMs = 0,
  } = {}) {
    if (!store || typeof store.createCard !== "function") {
      throw new TypeError("MarginController needs a MarginStore-like store");
    }
    if (!host || typeof host !== "object") {
      throw new TypeError("MarginController needs an injected host");
    }
    this.#store = store;
    this.#host = host;
    this.#settings = settings && typeof settings === "object" ? settings : {};
    this.#now = typeof now === "function" ? now : Date.now;
    this.#id = typeof id === "function" ? id : createStoreId;
    this.#setTimer = typeof setTimer === "function" ? setTimer : setTimeout;
    this.#clearTimer = typeof clearTimer === "function" ? clearTimer : clearTimeout;
    const ms = Number(timeoutMs);
    // Only a positive, finite timeout enables the watchdog. Anything else
    // (missing, zero, negative, NaN, Infinity) leaves the request uncapped:
    // like native /btw, the answer may take as long as the provider needs.
    this.#timeoutMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
  }

  // ------------------------------------------------------------------ ask

  /**
   * Ask a frozen (Nearby/Blank/Picked) question. The returned card exists as
   * soon as the request is queued; generation continues in the background.
   */
  async ask({ question, scope, mode = "nearby", selections, style, model, signal } = {}) {
    // Freeze everything this request will use before the first await. A later
    // settings change cannot alter an in-flight packet, style or model.
    const settings = this.#snapshotSettings();
    const checked = this.#question(question);
    if (!checked.ok) return checked;

    if (this.#disposed) return fail("busy", MESSAGES.busyDisposed);
    if (mode !== "nearby" && mode !== "blank" && mode !== "picked") {
      return fail("invalid_mode", `Unknown capture mode: ${String(mode)}.`);
    }
    if (signal?.aborted) return fail("aborted", MESSAGES.aborted);
    const resolvedScope = this.#resolveScope(scope);
    if (!resolvedScope) return fail("no_session", MESSAGES.noSession);

    // Admission is reserved before any capture so a busy margin costs nothing
    // and never reads a message page just to throw it away.
    const admitted = this.#admit(resolvedScope, signal);
    if (!admitted.ok) return admitted;
    const job = admitted.job;

    let cardID = null;
    try {
      const capturePromise = this.#capture({
        mode,
        scope: resolvedScope,
        selections,
        signal,
        recentMessages: settings.recentMessages,
      });
      // If a non-cooperative host leaves readNearby pending, the abort still
      // resolves this race and the ask returns immediately.
      const capture = job.abortPromise
        ? await Promise.race([
          capturePromise,
          job.abortPromise.then(() => ({ aborted: true })),
        ])
        : await capturePromise;
      if (!this.#jobAlive(job)) {
        this.#release(job);
        return fail("aborted", MESSAGES.aborted);
      }
      if (capture?.aborted === true) {
        this.#release(job);
        return fail("aborted", MESSAGES.aborted);
      }
      if (!capture.ok) {
        this.#release(job);
        return { ok: false, error: capture.error };
      }
      if (signal?.aborted) {
        this.#release(job);
        return fail("aborted", MESSAGES.aborted);
      }

      const modelPromise = this.#resolveModel(
        model ?? settings.model ?? "inherit",
        resolvedScope,
      );
      // Model resolution can be a network lookup in a host adapter. Race it
      // against the same admission-time abort promise so a non-cooperative
      // host cannot leave ask pending after the signal aborts.
      const modelResolution = job.abortPromise
        ? await Promise.race([
          modelPromise,
          job.abortPromise.then(() => ({ aborted: true })),
        ])
        : await modelPromise;
      if (!this.#jobAlive(job)) {
        this.#release(job);
        return fail("aborted", MESSAGES.aborted);
      }
      if (modelResolution?.aborted === true) {
        this.#release(job);
        return fail("aborted", MESSAGES.aborted);
      }
      const modelRef = modelResolution;
      if (!modelRef) {
        this.#release(job);
        return fail("model_unavailable", MESSAGES.modelUnavailable);
      }
      if (signal?.aborted) {
        this.#release(job);
        return fail("aborted", MESSAGES.aborted);
      }

      const prompt = buildAsidePrompt({
        question: checked.question,
        packet: capture.packet,
        priorTurns: [],
        style: style ?? settings.style,
        customStyles: settings.customStyles,
      });
      if (!prompt.ok) {
        this.#release(job);
        return { ok: false, error: prompt.error };
      }

      const created = this.#store.createCard({
        question: checked.question,
        scope: resolvedScope,
        packet: capture.packet,
        mode: "frozen",
        model: modelRef,
        style: prompt.stats.style,
      });
      if (!created.ok) {
        this.#release(job);
        return { ok: false, error: created.error };
      }
      cardID = created.card.id;
      if (!this.#jobAlive(job)) {
        this.#store.removeCard(cardID);
        this.#release(job);
        return fail("aborted", MESSAGES.aborted);
      }

      const turn = this.#store.addTurn(cardID, {
        question: checked.question,
        request: prompt.prompt,
        style: prompt.stats.style,
      });
      if (!turn.ok) {
        this.#store.removeCard(cardID);
        this.#release(job);
        return { ok: false, error: turn.error };
      }

      if (!this.#jobAlive(job)) {
        this.#store.removeCard(cardID);
        this.#release(job);
        return fail("aborted", MESSAGES.aborted);
      }
      this.#fillJob(job, {
        cardID,
        turnID: turn.turn.id,
        question: checked.question,
        request: prompt.prompt,
        model: modelRef,
        style: prompt.stats.style,
        mode: "frozen",
      });
      this.#enqueue(job);
      return { ok: true, card: this.#store.getCard(cardID) ?? created.card };
    } catch (error) {
      if (job.prepared) {
        this.cancel({ cardID, turnID: job.turnID });
      } else {
        if (cardID) this.#store.removeCard(cardID);
        this.#release(job);
      }
      return { ok: false, error: normalizeHostError(error) };
    }
  }

  /**
   * Follow up on a frozen card: the same frozen packet, the same model, and
   * prior complete side turns from this card only. Parent progress cannot leak
   * into the request because no message read happens here.
   */
  async followUp({ cardID, question, style } = {}) {
    const settings = this.#snapshotSettings();
    const checked = this.#question(question);
    if (!checked.ok) return checked;

    const card = this.#store.getCard(cardID);
    if (!card) return fail("not_found", MESSAGES.notFound);
    if (card.mode !== "frozen") return fail("not_followable", MESSAGES.notFollowable);
    if (!card.model) return fail("model_unavailable", MESSAGES.modelUnavailable);

    const priorTurns = card.turns
      .filter((turn) => turn.status === "ready")
      .map((turn) => ({ question: turn.question, answer: turn.answer }));

    const prompt = buildAsidePrompt({
      question: checked.question,
      packet: card.packet,
      priorTurns,
      style: style ?? card.style,
      customStyles: settings.customStyles,
    });
    if (!prompt.ok) return { ok: false, error: prompt.error };

    if (this.#disposed) return fail("busy", MESSAGES.busyDisposed);
    const admitted = this.#admit(card.scope, undefined);
    if (!admitted.ok) return admitted;
    const job = admitted.job;

    const turn = this.#store.addTurn(cardID, {
      question: checked.question,
      request: prompt.prompt,
      style: prompt.stats.style,
    });
    if (!turn.ok) {
      this.#release(job);
      return { ok: false, error: turn.error };
    }
    if (!this.#jobAlive(job)) {
      // A subscriber disposed the controller while the turn was published.
      this.#store.cancelTurn(cardID, turn.turn.id, turn.turn.attemptID);
      this.#release(job);
      return fail("aborted", MESSAGES.aborted);
    }

    this.#fillJob(job, {
      cardID,
      turnID: turn.turn.id,
      question: checked.question,
      request: prompt.prompt,
      model: card.model,
      style: prompt.stats.style,
      mode: "frozen",
    });
    this.#enqueue(job);

    const fresh = this.#store.getCard(cardID);
    return {
      ok: true,
      card: fresh,
      turn: fresh?.turns.find((item) => item.id === turn.turn.id) ?? turn.turn,
    };
  }

  /**
   * Explicit Live path: the trimmed question verbatim, the host's current
   * session context and model, one `generateLive` call. No packet, no model
   * override, no follow-ups.
   */
  async askLive({ question, scope, signal } = {}) {
    const checked = this.#question(question);
    if (!checked.ok) return checked;

    if (this.#disposed) return fail("busy", MESSAGES.busyDisposed);
    if (signal?.aborted) return fail("aborted", MESSAGES.aborted);
    const resolvedScope = this.#resolveScope(scope);
    if (!resolvedScope) return fail("no_session", MESSAGES.noSession);

    const admitted = this.#admit(resolvedScope, signal);
    if (!admitted.ok) return admitted;
    const job = admitted.job;

    const created = this.#store.createCard({
      question: checked.question,
      scope: resolvedScope,
      packet: null,
      mode: "live",
      model: null,
      style: "direct",
    });
    if (!created.ok) {
      this.#release(job);
      return { ok: false, error: created.error };
    }
    if (!this.#jobAlive(job)) {
      this.#store.removeCard(created.card.id);
      this.#release(job);
      return fail("aborted", MESSAGES.aborted);
    }

    const turn = this.#store.addTurn(created.card.id, {
      question: checked.question,
      request: checked.question,
      style: null,
    });
    if (!turn.ok) {
      this.#store.removeCard(created.card.id);
      this.#release(job);
      return { ok: false, error: turn.error };
    }
    if (!this.#jobAlive(job)) {
      this.#store.removeCard(created.card.id);
      this.#release(job);
      return fail("aborted", MESSAGES.aborted);
    }

    this.#fillJob(job, {
      cardID: created.card.id,
      turnID: turn.turn.id,
      question: checked.question,
      request: checked.question,
      model: null,
      style: null,
      mode: "live",
    });
    this.#enqueue(job);
    return { ok: true, card: this.#store.getCard(created.card.id) ?? created.card };
  }

  /**
   * Session-context ask: native /btw semantics. The trimmed question goes
   * verbatim to `generateLive` on the first call, and the host supplies the
   * session's current context and model. An empty first result gets one
   * automatic retry with a plain-prose, no-tools nudge; the turn still commits
   * once. This path reads no message page, resolves no model and stores no
   * packet, style or model override on the card.
   */
  async askSession({ question, scope, signal } = {}) {
    const asked = buildSessionAsk(question);
    if (!asked.ok) return asked;

    if (this.#disposed) return fail("busy", MESSAGES.busyDisposed);
    if (signal?.aborted) return fail("aborted", MESSAGES.aborted);
    const resolvedScope = this.#resolveScope(scope);
    if (!resolvedScope) return fail("no_session", MESSAGES.noSession);

    // A new side-conversation ask replaces the old one for this scope. Stop
    // any job still holding the scope before admission so a hidden generation
    // can neither block nor outlive the request that replaces it. Cards are
    // never removed here: the old thread survives a failed replacement.
    this.#cancelScopeJobs(createScopeKey(resolvedScope));
    const admitted = this.#admit(resolvedScope, signal);
    if (!admitted.ok) return admitted;
    const job = admitted.job;

    const created = this.#store.createCard({
      question: asked.prompt,
      scope: resolvedScope,
      packet: null,
      mode: "session",
      model: null,
      style: null,
    });
    if (!created.ok) {
      this.#release(job);
      return { ok: false, error: created.error };
    }
    if (!this.#jobAlive(job)) {
      this.#store.removeCard(created.card.id);
      this.#release(job);
      return fail("aborted", MESSAGES.aborted);
    }

    const turn = this.#store.addTurn(created.card.id, {
      question: asked.prompt,
      request: asked.prompt,
      style: null,
    });
    if (!turn.ok) {
      this.#store.removeCard(created.card.id);
      this.#release(job);
      return { ok: false, error: turn.error };
    }
    if (!this.#jobAlive(job)) {
      this.#store.removeCard(created.card.id);
      this.#release(job);
      return fail("aborted", MESSAGES.aborted);
    }

    this.#fillJob(job, {
      cardID: created.card.id,
      turnID: turn.turn.id,
      question: asked.prompt,
      request: asked.prompt,
      model: null,
      style: null,
      mode: "session",
    });
    this.#enqueue(job);

    return { ok: true, card: this.#store.getCard(created.card.id) ?? created.card };
  }

  /**
   * Follow up on a session card: full session context again, with the prior
   * completed aside pairs prepended so a short question has a referent. The
   * card's scope is authoritative; no message read or model resolution happens.
   */
  async followUpSession({ cardID, question } = {}) {
    const asked = buildSessionAsk(question);
    if (!asked.ok) return asked;

    const card = this.#store.getCard(cardID);
    if (!card) return fail("not_found", MESSAGES.notFound);
    if (card.mode !== "session") return fail("not_followable", MESSAGES.notFollowable);

    const active = card.turns.some(
      (turn) => turn.status === "queued" || turn.status === "asking",
    );
    if (active) {
      return fail("not_ready", MESSAGES.notReady);
    }

    const priorTurns = card.turns
      .filter((turn) => turn.status === "ready")
      .map((turn) => ({ question: turn.question, answer: turn.answer }));
    const built = buildSessionFollowUp({ question: asked.prompt, priorTurns });
    if (!built.ok) return built;

    if (this.#disposed) return fail("busy", MESSAGES.busyDisposed);
    const admitted = this.#admit(card.scope, undefined);
    if (!admitted.ok) return admitted;
    const job = admitted.job;

    const turn = this.#store.addTurn(cardID, {
      question: asked.prompt,
      request: built.prompt,
      style: null,
    });
    if (!turn.ok) {
      this.#release(job);
      return { ok: false, error: turn.error };
    }
    if (!this.#jobAlive(job)) {
      this.#store.cancelTurn(cardID, turn.turn.id, turn.turn.attemptID);
      this.#release(job);
      return fail("aborted", MESSAGES.aborted);
    }

    this.#fillJob(job, {
      cardID,
      turnID: turn.turn.id,
      question: asked.prompt,
      request: built.prompt,
      model: null,
      style: null,
      mode: "session",
    });
    this.#enqueue(job);

    const fresh = this.#store.getCard(cardID);
    return {
      ok: true,
      card: fresh,
      turn: fresh?.turns.find((item) => item.id === turn.turn.id) ?? turn.turn,
    };
  }

  // -------------------------------------------------------------- previews

  /**
   * Free re-capture for Ask again here. Zero admission, zero model calls, zero
   * cards. Nearby reads a fresh page; Picked requires the surviving choices.
   */
  async previewAgain({ cardID, selections } = {}) {
    const settings = this.#snapshotSettings();
    const card = this.#store.getCard(cardID);
    if (!card) return fail("not_found", MESSAGES.notFound);
    if (card.mode !== "frozen" || !card.packet) return fail("not_followable", MESSAGES.notFollowable);

    const packetMode = card.packet.mode;
    const now = this.#now();
    let packet;

    if (packetMode === "nearby") {
      if (typeof this.#host.readNearby !== "function") {
        return fail("unsupported", "This host cannot read nearby messages.");
      }
      let page;
      try {
        page = await this.#host.readNearby(card.scope, {});
      } catch (error) {
        return { ok: false, error: normalizeHostError(error) };
      }
      packet = buildNearbyPacket({
        messages: page?.messages,
        scope: card.scope,
        now,
        limits: this.#packetLimits(settings.recentMessages),
      });
    } else if (packetMode === "picked") {
      if (!Array.isArray(selections) || selections.length === 0) {
        return fail("selections_required", "Choose at least one excerpt to preview.");
      }
      const built = buildPickedPacket({
        selections,
        scope: card.scope,
        now,
        limits: PACKET_LIMITS,
      });
      if (built?.error) return { ok: false, error: built.error };
      packet = built;
    } else if (packetMode === "blank") {
      packet = buildBlankPacket({ scope: card.scope, now });
    } else {
      return fail("not_followable", MESSAGES.notFollowable);
    }

    return { ok: true, packet, compare: comparePackets(card.packet, packet) };
  }

  /**
   * Ask the original question again against a supplied fresh packet. The new
   * card is a sibling linked by `comparedTo`, with no prior answers imported.
   */
  async startAgain({ cardID, packet } = {}) {
    const settings = this.#snapshotSettings();
    const origin = this.#store.getCard(cardID);
    if (!origin) return fail("not_found", MESSAGES.notFound);
    if (origin.mode !== "frozen") return fail("not_followable", MESSAGES.notFollowable);
    if (!packet || typeof packet !== "object" || !Array.isArray(packet.excerpts)) {
      return fail("packet_required", "Preview a fresh packet before asking again.");
    }
    if (!origin.packet) return fail("not_followable", MESSAGES.notFollowable);
    // A preview from another connection/session is private context: never
    // build it, admit it, or create a card for it.
    if (!sameScope(packet.scope, origin.scope)) {
      return fail(
        "scope_mismatch",
        "That packet was captured in a different session or connection. Preview again here.",
      );
    }
    if (packet.mode !== origin.packet.mode) {
      return fail(
        "packet_mismatch",
        "That packet uses a different capture mode. Preview again in this card's mode.",
      );
    }
    if (!origin.model) return fail("model_unavailable", MESSAGES.modelUnavailable);

    const prompt = buildAsidePrompt({
      question: origin.question,
      packet,
      priorTurns: [],
      style: origin.style,
      customStyles: settings.customStyles,
    });
    if (!prompt.ok) return { ok: false, error: prompt.error };

    if (this.#disposed) return fail("busy", MESSAGES.busyDisposed);
    const admitted = this.#admit(origin.scope, undefined);
    if (!admitted.ok) return admitted;
    const job = admitted.job;

    const created = this.#store.createCard({
      question: origin.question,
      scope: origin.scope,
      packet,
      mode: "frozen",
      model: origin.model,
      style: origin.style,
    });
    if (!created.ok) {
      this.#release(job);
      return { ok: false, error: created.error };
    }
    if (!this.#jobAlive(job)) {
      this.#store.removeCard(created.card.id);
      this.#release(job);
      return fail("aborted", MESSAGES.aborted);
    }

    this.#store.setComparedTo(created.card.id, origin.id);
    const turn = this.#store.addTurn(created.card.id, {
      question: origin.question,
      request: prompt.prompt,
      style: prompt.stats.style,
    });
    if (!turn.ok) {
      this.#store.removeCard(created.card.id);
      this.#release(job);
      return { ok: false, error: turn.error };
    }
    if (!this.#jobAlive(job)) {
      this.#store.removeCard(created.card.id);
      this.#release(job);
      return fail("aborted", MESSAGES.aborted);
    }

    this.#fillJob(job, {
      cardID: created.card.id,
      turnID: turn.turn.id,
      question: origin.question,
      request: prompt.prompt,
      model: origin.model,
      style: prompt.stats.style,
      mode: "frozen",
    });
    this.#enqueue(job);
    return { ok: true, card: this.#store.getCard(created.card.id) ?? created.card };
  }

  // ------------------------------------------------------- retry / cancel

  /**
   * Explicit retry only. The stored request string and model are reused byte
   * for byte; a changed question or model is a new reviewed card, not a retry.
   */
  retry({ cardID, turnID } = {}) {
    const card = this.#store.getCard(cardID);
    if (!card) return fail("not_found", MESSAGES.notFound);
    const turn = card.turns.find((item) => item.id === turnID);
    if (!turn) return fail("not_found", MESSAGES.notFound);
    if (turn.status !== "failed" && turn.status !== "cancelled") {
      return fail("not_retryable", MESSAGES.notRetryable);
    }
    if (card.mode === "frozen" && !card.model) {
      return fail("model_unavailable", MESSAGES.modelUnavailable);
    }
    if (this.#disposed) return fail("busy", MESSAGES.busyDisposed);

    const admitted = this.#admit(card.scope, undefined);
    if (!admitted.ok) return admitted;
    const job = admitted.job;

    const attemptID = this.#newId("attempt");
    this.#fillJob(job, {
      cardID,
      turnID,
      question: turn.question,
      request: turn.request,
      model: card.model,
      style: turn.style ?? card.style,
      mode: card.mode === "live" || card.mode === "session" ? card.mode : "frozen",
      attemptID,
    });
    if (!this.#store.retryTurn(cardID, turnID, attemptID)) {
      this.#release(job);
      return fail("not_retryable", MESSAGES.notRetryable);
    }
    if (!this.#jobAlive(job)) {
      this.#release(job);
      return fail("aborted", MESSAGES.aborted);
    }
    this.#enqueue(job);
    return { ok: true };
  }

  /**
   * Stop waiting. A queued job is removed locally without ever creating a
   * controller; a running job aborts only its own attempt and commits the
   * cancellation locally, so it never waits for a provider that ignores abort.
   * The parent session is never touched.
   */
  cancel({ cardID, turnID } = {}) {
    const job = this.#findJob(cardID, turnID);
    if (!job || job.settled) return false;
    if (job.status === "running") {
      job.cancelled = true;
      try {
        job.controller?.abort();
      } catch {
        // Best effort: cancellation still commits locally below.
      }
      // Stop waiting even when the provider never settles its promise.
      this.#settle(job, null, null);
      return true;
    }
    this.#cancelWaiting(job);
    return true;
  }

  // ------------------------------------------------------------ lifecycle

  /** Resolves when no attempt is running and no job is waiting. */
  whenIdle() {
    if (this.#jobs.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.#idleWaiters.push(resolve);
    });
  }

  /** Counts only; no job objects, controllers, prompts or scopes leak. */
  jobs() {
    let running = 0;
    let waiting = 0;
    const perScope = {};
    for (const job of this.#jobs.values()) {
      const isRunning = job.status === "running";
      running += isRunning ? 1 : 0;
      waiting += isRunning ? 0 : 1;
      if (!Object.hasOwn(perScope, job.scopeKey)) {
        perScope[job.scopeKey] = { running: 0, waiting: 0 };
      }
      perScope[job.scopeKey].running += isRunning ? 1 : 0;
      perScope[job.scopeKey].waiting += isRunning ? 0 : 1;
    }
    return { running, waiting, perScope };
  }

  /**
   * Drop every local attempt and waiter. Late resolutions are ignored by the
   * install epoch, timers are cleared, and anything still asking is marked
   * cancelled because no controller remains to settle it.
   */
  dispose() {
    if (this.#disposed) return false;
    this.#disposed = true;
    this.#epoch += 1;

    for (const job of [...this.#jobs.values()]) {
      const turn = this.#findTurn(job.cardID, job.turnID);
      const attemptID = turn ? turn.attemptID : job.attemptID;
      job.resolveAbort?.();
      this.#clearJobTimer(job);
      this.#unlinkSignal(job);
      try {
        job.controller?.abort();
      } catch {
        // Adapter may not support abort; local state still goes away.
      }
      this.#jobs.delete(job.id);
      job.status = "done";
      job.cancelled = true;
      job.settled = true;
      if (job.cardID) this.#store.cancelTurn(job.cardID, job.turnID, attemptID);
    }

    this.#jobs.clear();
    this.#settleIdle();
    return true;
  }

  // ----------------------------------------------------------------- queue

  #admit(scope, signal) {
    if (this.#disposed) return fail("busy", MESSAGES.busyDisposed);
    // An already-aborted source must not capture, enqueue or reserve anything.
    if (signal?.aborted) return fail("aborted", MESSAGES.aborted);
    const scopeKey = createScopeKey(scope);
    const counts = this.#counts();
    let status;
    // A parent may queue several asides, but only one may run. A new job for a
    // scope that already has an active job cannot claim a running slot, so it
    // waits without blocking another scope from using the second slot.
    if (!this.#scopeActive(scopeKey) && counts.running + counts.reserved < 2) {
      status = "reserved";
    } else if (counts.waiters < 3) {
      status = "waiter";
    } else {
      return fail("busy", MESSAGES.busyCapacity);
    }

    const job = {
      id: this.#newId("job"),
      epoch: this.#epoch,
      scope,
      scopeKey,
      mode: "frozen",
      status,
      prepared: false,
      cancelled: false,
      settled: false,
      timedOut: false,
      sourceAborted: false,
      cardID: null,
      turnID: null,
      question: "",
      request: "",
      model: null,
      style: null,
      attemptID: null,
      controller: null,
      timer: null,
      emptyRetried: false,
      emptyUsage: null,
      sourceSignal: signal ?? null,
      onSourceAbort: null,
      abortPromise: null,
      resolveAbort: null,
    };
    this.#jobs.set(job.id, job);
    if (signal) {
      job.abortPromise = new Promise((resolve) => {
        job.resolveAbort = resolve;
      });
    }
    this.#watchSignal(job);
    return { ok: true, job };
  }

  #enqueue(job) {
    job.prepared = true;
    this.#drain();
  }

  #fillJob(job, patch) {
    Object.assign(job, patch);
  }

  #counts() {
    let running = 0;
    let reserved = 0;
    let waiters = 0;
    for (const job of this.#jobs.values()) {
      if (job.status === "running") running += 1;
      else if (job.status === "reserved") reserved += 1;
      else if (job.status === "waiter") waiters += 1;
    }
    return { running, reserved, waiters };
  }

  #scopeActive(scopeKey) {
    for (const job of this.#jobs.values()) {
      if (job.scopeKey === scopeKey) return true;
    }
    return false;
  }

  #scopeCommitted(scopeKey) {
    for (const job of this.#jobs.values()) {
      if (
        job.scopeKey === scopeKey
        && (job.status === "running" || job.status === "reserved")
      ) {
        return true;
      }
    }
    return false;
  }

  #scopeRunning(scopeKey) {
    for (const job of this.#jobs.values()) {
      if (job.status === "running" && job.scopeKey === scopeKey) return true;
    }
    return false;
  }

  /**
   * A reserved job already owns a running slot; a waiter must first claim a
   * genuinely free slot (running + still-reserved < 2).
   */
  #canRun(job) {
    if (!job.prepared || job.cancelled || job.settled) return false;
    if (job.status === "running") return false;
    const counts = this.#counts();
    if (counts.running >= 2) return false;
    if (job.status === "waiter" && counts.running + counts.reserved >= 2) return false;
    // An older reserved capture for this scope owns the next slot. A newer
    // waiter must not overtake it merely because its own capture was faster.
    if (job.status === "waiter" && this.#scopeCommitted(job.scopeKey)) return false;
    if (this.#scopeRunning(job.scopeKey)) return false;
    return true;
  }

  /** Oldest eligible first, one pass in admission order. */
  #drain() {
    if (this.#disposed) return;
    for (const job of [...this.#jobs.values()]) {
      if (!this.#jobs.has(job.id)) continue;
      if (!this.#canRun(job)) continue;
      this.#start(job);
    }
    this.#settleIdle();
  }

  #start(job) {
    if (this.#disposed || job.cancelled || job.settled) return;

    const live = job.mode === "live" || job.mode === "session";
    const method = live ? "generateLive" : "generateFrozen";
    const attemptID = job.attemptID ?? this.#newId("attempt");
    job.attemptID = attemptID;

    if (!this.#store.beginTurn(job.cardID, job.turnID, attemptID)) {
      // The turn was cancelled or removed while queued. Remove the external
      // listener with the job so no stale abort can fire later.
      job.settled = true;
      this.#unlinkSignal(job);
      this.#removeJob(job);
      this.#drain();
      this.#settleIdle();
      return;
    }
    job.status = "running";

    // A subscriber may have cancelled while the begin notification was firing.
    if (job.cancelled || !this.#jobs.has(job.id)) {
      this.#settle(job, { code: "aborted", message: MESSAGES.aborted }, null);
      return;
    }

    if (job.mode === "frozen" && !job.model) {
      this.#settle(job, { code: "model_unavailable", message: MESSAGES.modelUnavailable }, null);
      return;
    }
    if (typeof this.#host[method] !== "function") {
      this.#settle(
        job,
        {
          code: "unsupported",
          message: live ? MESSAGES.unsupportedLive : MESSAGES.unsupportedFrozen,
        },
        null,
      );
      return;
    }

    this.#attempt(job, job.request);
  }

  /**
   * Run one generation with its own controller and timeout watchdog. The
   * previous attempt's timer is cleared first, so at most one watchdog is
   * active. A session retry reuses the same job, turn and attempt id.
   */
  #attempt(job, prompt) {
    if (this.#disposed || job.cancelled || job.settled) return;
    this.#clearJobTimer(job);
    try {
      const controller = new AbortController();
      job.controller = controller;
      if (this.#timeoutMs > 0) {
        job.timer = this.#setTimer(() => {
          // A stale timer from an earlier attempt must not abort the retry.
          if (job.settled || job.controller !== controller) return;
          job.timedOut = true;
          try {
            controller.abort();
          } catch {
            // Best effort: the timeout still commits locally below.
          }
          // Providers are not required to honour abort. The attempt is over
          // locally; a later host resolution is ignored by the settled guard.
          this.#settle(job, null, null);
        }, this.#timeoutMs);
      }
      // The external signal listener was attached at admission. If it has
      // already settled this job (queued abort during beginTurn), do not call
      // the provider.
      if (job.settled) {
        this.#clearJobTimer(job);
        return;
      }

      const generation = job.mode === "live" || job.mode === "session"
        ? this.#host.generateLive(
          job.mode === "session"
            ? { sessionID: job.scope.sessionID, prompt }
            : { sessionID: job.scope.sessionID, prompt, scope: job.scope },
          { signal: job.controller.signal },
        )
        : this.#host.generateFrozen(
          {
            prompt,
            model: job.model,
            scope: job.scope,
            cardID: job.cardID,
            turnID: job.turnID,
          },
          { signal: job.controller.signal },
        );

      Promise.resolve(generation).then(
        (result) => this.#onGeneration(job, result),
        (error) => this.#settle(job, error, null),
      );
    } catch (error) {
      // Adapter access, timer creation or a synchronous throw: settle once.
      this.#settle(job, error, null);
    }
  }

  /**
   * Decide one resolved generation. A non-empty answer settles immediately.
   * An empty session answer gets a single automatic retry with the stored
   * request plus a plain-prose nudge; the first attempt's usage is kept and
   * merged with the retry. Everything else settles through the empty branch.
   */
  #onGeneration(job, result) {
    if (job.settled) return;
    const text = typeof result?.text === "string" ? result.text : "";
    if (text.trim()) {
      this.#settle(job, null, result);
      return;
    }
    if (job.mode === "session" && job.emptyRetried !== true) {
      job.emptyRetried = true;
      job.emptyUsage = usageFrom(result);
      this.#clearJobTimer(job);
      this.#attempt(job, buildEmptyRetryPrompt(job.request));
      return;
    }
    this.#settle(job, null, result);
  }

  /** The single commit point for every attempt. */
  #settle(job, error, result) {
    if (job.settled) return;
    job.settled = true;
    this.#clearJobTimer(job);
    this.#unlinkSignal(job);
    this.#removeJob(job);

    if (!this.#disposed && job.epoch === this.#epoch) {
      if (job.cancelled) {
        this.#store.cancelTurn(job.cardID, job.turnID, job.attemptID);
      } else if (job.timedOut) {
        this.#store.failTurn(job.cardID, job.turnID, job.attemptID, {
          code: "timeout",
          message: MESSAGES.timeout,
        });
      } else if (job.sourceAborted) {
        this.#store.failTurn(job.cardID, job.turnID, job.attemptID, {
          code: "aborted",
          message: MESSAGES.aborted,
        });
      } else if (error) {
        this.#store.failTurn(
          job.cardID,
          job.turnID,
          job.attemptID,
          normalizeHostError(error),
        );
      } else {
        const text = typeof result?.text === "string" ? result.text : "";
        if (!text.trim()) {
          this.#store.failTurn(job.cardID, job.turnID, job.attemptID, {
            code: "empty",
            message: job.emptyRetried === true ? MESSAGES.emptyAfterRetry : MESSAGES.empty,
          });
        } else {
          const usage = job.emptyRetried === true
            ? mergeUsage(job.emptyUsage, usageFrom(result))
            : usageFrom(result);
          this.#store.completeTurn(job.cardID, job.turnID, job.attemptID, {
            text,
            usage,
          });
        }
      }
    }

    this.#drain();
    this.#settleIdle();
  }

  #cancelWaiting(job) {
    const turn = this.#findTurn(job.cardID, job.turnID);
    const attemptID = turn ? turn.attemptID : job.attemptID;
    job.cancelled = true;
    job.settled = true;
    this.#clearJobTimer(job);
    this.#unlinkSignal(job);
    this.#removeJob(job);
    if (job.cardID) this.#store.cancelTurn(job.cardID, job.turnID, attemptID);
    this.#drain();
    this.#settleIdle();
  }

  #release(job) {
    job.cancelled = true;
    job.settled = true;
    this.#clearJobTimer(job);
    this.#unlinkSignal(job);
    this.#removeJob(job);
    this.#drain();
    this.#settleIdle();
  }

  /**
   * Stop every job holding a scope before its thread is replaced. A running
   * generation is aborted and its turn becomes locally cancelled; a job still
   * waiting is released the same way. Cards stay in the store so a failed
   * replacement leaves the old thread visible.
   */
  #cancelScopeJobs(scopeKey) {
    for (const job of [...this.#jobs.values()]) {
      if (job.scopeKey !== scopeKey) continue;
      if (job.cardID && job.turnID) {
        job.cancelled = true;
        try {
          job.controller?.abort();
        } catch {
          // Best effort: the local cancellation below is authoritative.
        }
        this.#settle(job, null, null);
      } else {
        this.#release(job);
      }
    }
  }

  #removeJob(job) {
    job.status = "done";
    this.#jobs.delete(job.id);
  }

  #jobAlive(job) {
    return !this.#disposed
      && job.epoch === this.#epoch
      && !job.settled
      && !job.cancelled
      && this.#jobs.has(job.id);
  }

  #findJob(cardID, turnID) {
    if (!cardID || !turnID) return null;
    for (const job of this.#jobs.values()) {
      if (job.cardID === cardID && job.turnID === turnID) return job;
    }
    return null;
  }

  #findTurn(cardID, turnID) {
    if (!cardID || !turnID) return null;
    const card = this.#store.getCard(cardID);
    return card?.turns.find((turn) => turn.id === turnID) ?? null;
  }

  #settleIdle() {
    if (this.#jobs.size !== 0) return;
    if (this.#idleWaiters.length === 0) return;
    const waiters = this.#idleWaiters;
    this.#idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  // ---------------------------------------------------------------- helpers

  #question(question) {
    if (typeof question !== "string") return fail("empty_question", "Enter a question to ask.");
    const trimmed = question.trim();
    if (!trimmed) return fail("empty_question", "Enter a question to ask.");
    const bytes = utf8Bytes(trimmed);
    if (bytes > PROMPT_LIMITS.questionBytes) {
      return fail(
        "question_too_large",
        `The question is ${bytes} bytes; the limit is ${PROMPT_LIMITS.questionBytes}.`,
      );
    }
    return { ok: true, question: trimmed };
  }

  #resolveScope(scope) {
    if (scopeUsable(scope)) return scope;
    if (scope !== undefined && scope !== null) return null;
    try {
      const current = this.#host.currentScope();
      return scopeUsable(current) ? current : null;
    } catch {
      return null;
    }
  }

  #snapshotSettings() {
    const settings = this.#settings && typeof this.#settings === "object" ? this.#settings : {};
    const customs = frozenJson(Array.isArray(settings.customStyles) ? settings.customStyles : []);
    return Object.freeze({
      recentMessages: settings.recentMessages,
      style: typeof settings.style === "string" ? settings.style : "direct",
      model: frozenJson(settings.model),
      customStyles: Array.isArray(customs) ? customs : Object.freeze([]),
    });
  }

  #packetLimits(recentMessages) {
    const recent = Number(recentMessages);
    if (!Number.isInteger(recent) || recent < 1 || recent > PACKET_LIMITS.excerpts) {
      return PACKET_LIMITS;
    }
    return { ...PACKET_LIMITS, excerpts: recent };
  }

  async #capture({ mode, scope, selections, signal, recentMessages }) {
    const now = this.#now();
    if (mode === "blank") {
      // Blank must not call readNearby at all.
      return { ok: true, packet: buildBlankPacket({ scope, now }) };
    }
    if (mode === "picked") {
      if (!Array.isArray(selections) || selections.length === 0) {
        return { ok: false, error: { code: "selections_required", message: "Choose at least one excerpt to send." } };
      }
      const packet = buildPickedPacket({ selections, scope, now, limits: PACKET_LIMITS });
      if (packet?.error) return { ok: false, error: packet.error };
      if (!Array.isArray(packet.excerpts) || packet.excerpts.length === 0) {
        return { ok: false, error: { code: "selections_required", message: "Choose at least one excerpt to send." } };
      }
      return { ok: true, packet };
    }

    if (typeof this.#host.readNearby !== "function") {
      return { ok: false, error: { code: "unsupported", message: "This host cannot read nearby messages." } };
    }
    let page;
    try {
      page = await this.#host.readNearby(scope, { signal });
    } catch (error) {
      return { ok: false, error: normalizeHostError(error) };
    }
    const packet = buildNearbyPacket({
      messages: page?.messages,
      scope,
      now,
      limits: this.#packetLimits(recentMessages),
    });
    if (!Array.isArray(packet.excerpts) || packet.excerpts.length === 0) {
      return {
        ok: false,
        error: {
          code: "no_context",
          message: "No completed text is nearby. Use Blank or pick an excerpt.",
        },
      };
    }
    return { ok: true, packet };
  }

  async #resolveModel(preference, scope) {
    if (typeof this.#host.resolveModel !== "function") return null;
    try {
      const resolved = await this.#host.resolveModel(preference, scope);
      return sanitizeModel(resolved);
    } catch {
      return null;
    }
  }

  #newId(prefix) {
    try {
      const value = this.#id(prefix);
      if (typeof value === "string" && value) return value;
      if (value !== undefined && value !== null) return String(value);
    } catch {
      // Fall through to the built-in generator.
    }
    return createStoreId(prefix);
  }

  #clearJobTimer(job) {
    if (job.timer === null || job.timer === undefined) return;
    try {
      this.#clearTimer(job.timer);
    } catch {
      // A fake or stale timer handle must not break settlement.
    }
    job.timer = null;
  }

  /**
   * Watch the external source from admission, not from attempt start. Exactly
   * one listener is installed per job; #unlinkSignal removes it on every
   * settle/release/dispose path.
   */
  #watchSignal(job) {
    const source = job.sourceSignal;
    if (!source || typeof source.addEventListener !== "function") return;
    if (job.onSourceAbort) return;
    job.onSourceAbort = () => this.#onSourceAbort(job);
    source.addEventListener("abort", job.onSourceAbort, { once: true });
  }

  #onSourceAbort(job) {
    if (job.settled || !this.#jobs.has(job.id)) return;
    job.sourceAborted = true;
    // Unblock a pending capture race without adding a second listener.
    job.resolveAbort?.();
    if (job.status === "running") {
      try {
        job.controller?.abort();
      } catch {
        // Best effort: #settle commits aborted locally.
      }
      // Do not wait for a provider that ignores abort.
      this.#settle(job, null, null);
      return;
    }
    this.#abortQueuedJob(job);
  }

  /**
   * Free a reserved/queued job immediately. A reserved capture has no card or
   * turn yet: the pending ask sees the removed job and releases without
   * creating one. A waiter already has a turn, which becomes a visible local
   * failure (`aborted`) rather than staying queued forever.
   */
  #abortQueuedJob(job) {
    job.sourceAborted = true;
    job.settled = true;
    this.#clearJobTimer(job);
    this.#unlinkSignal(job);
    this.#removeJob(job);

    if (job.cardID && job.turnID) {
      const turn = this.#findTurn(job.cardID, job.turnID);
      if (turn && (turn.status === "queued" || turn.status === "asking")) {
        const attemptID = turn.attemptID ?? this.#newId("attempt");
        const began = turn.status === "queued"
          ? this.#store.beginTurn(job.cardID, job.turnID, attemptID)
          : true;
        if (began) {
          this.#store.failTurn(job.cardID, job.turnID, attemptID, {
            code: "aborted",
            message: MESSAGES.aborted,
          });
        }
      }
    }

    this.#drain();
    this.#settleIdle();
  }

  #unlinkSignal(job) {
    if (!job.onSourceAbort) return;
    try {
      job.sourceSignal?.removeEventListener?.("abort", job.onSourceAbort);
    } catch {
      // Best effort; the signal is external runtime state.
    }
    job.onSourceAbort = null;
  }
}
