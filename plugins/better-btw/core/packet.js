import { clipText, shortDigest, stripAnsi, utf8Bytes } from "./text.js";

/**
 * Frozen transport budgets. Every value is a hard local ceiling, not a token
 * estimate. Excerpts are measured after ANSI stripping and clipping.
 */
export const PACKET_LIMITS = Object.freeze({
  perExcerptBytes: 3072,
  totalBytes: 12288,
  excerpts: 6,
  scanMessages: 48,
  olderPages: 3,
});

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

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

function mergedLimits(limits) {
  return { ...PACKET_LIMITS, ...(isPlainObject(limits) ? limits : {}) };
}

function createdOf(message) {
  const created = message?.time?.created;
  return typeof created === "number" && Number.isFinite(created) ? created : null;
}

function isExcludedMessage(message) {
  if (!isPlainObject(message)) return true;
  if (message.synthetic === true || message.hidden === true || message.ignored === true) return true;
  if (message.error) return true;
  if (message.inFlight === true || message.in_flight === true) return true;
  const status = typeof message.status === "string" ? message.status : "";
  return ["error", "failed", "streaming", "running", "pending", "queued"].includes(status);
}

function isTextPart(part) {
  if (!isPlainObject(part)) return false;
  if (part.type !== "text") return false;
  if (part.synthetic === true || part.hidden === true || part.ignored === true) return false;
  if (part.error) return false;
  return typeof part.text === "string";
}

/** The message type is the only allowlist signal; `role` is never trusted. */
function messageKind(message) {
  return message.type === "user" || message.type === "assistant" ? message.type : null;
}

/** Text parts in content order, paired with their stable index. */
function textParts(message) {
  const content = Array.isArray(message.content) ? message.content : [];
  const parts = [];
  for (let index = 0; index < content.length; index += 1) {
    const part = content[index];
    if (!isTextPart(part)) continue;
    const text = stripAnsi(part.text);
    if (!text.trim()) continue;
    parts.push({ index, text });
  }
  return parts;
}

function isCompletedAssistant(message) {
  return message?.time?.completed !== undefined && message?.time?.completed !== null;
}

/**
 * Walk one page in supplied order and stop at any compaction. The v2 client
 * calls `session.message.list({order:'desc'})`, so page order is authoritative:
 * no timestamp sort may move a message across the boundary or ahead of the
 * scan window. Assistant text parts are still emitted newest-first inside
 * their message. A compaction is a hard visibility boundary regardless of
 * status and may carry no `time.created` at all.
 */
function scan(messages, limits) {
  const rawPage = (Array.isArray(messages) ? messages : []).filter(isPlainObject);
  const first = rawPage[0] ?? null;
  const boundary = first
    ? { messageID: typeof first.id === "string" ? first.id : null, created: createdOf(first) }
    : null;

  const windowSize = Math.max(1, Math.floor(Number(limits.scanMessages) || PACKET_LIMITS.scanMessages));
  const compactionIndex = rawPage.findIndex((message) => message.type === "compaction");
  const atBoundary = compactionIndex !== -1;
  const visible = atBoundary ? rawPage.slice(0, compactionIndex) : rawPage;
  const window = visible.slice(0, windowSize);

  const candidates = [];
  const seen = new Set();
  let incomplete = 0;
  let boundaryReached = atBoundary;

  const add = (candidate) => {
    if (seen.has(candidate.sourceKey)) return;
    seen.add(candidate.sourceKey);
    candidates.push(candidate);
  };

  for (const message of window) {
    // Defensive: the slice above should already exclude it, but a compaction
    // can never contribute text or let following messages through.
    if (message.type === "compaction") {
      boundaryReached = true;
      break;
    }
    const kind = messageKind(message);
    if (!kind || isExcludedMessage(message)) continue;

    const messageID = typeof message.id === "string" && message.id ? message.id : null;

    if (kind === "user") {
      const text = stripAnsi(typeof message.text === "string" ? message.text : "");
      if (!text.trim()) continue;
      // Unlabeled time is fine; unlabeled order is not. Page order supplies
      // recency, while `created` is only display metadata.
      add({
        sourceKey: `${messageID ?? "message"}:user`,
        messageID,
        partID: null,
        role: "user",
        created: createdOf(message),
        text,
      });
      continue;
    }

    const parts = textParts(message);
    if (!isCompletedAssistant(message)) {
      // A reply without time.completed is partial/in-flight; count it whether
      // or not it has text so the receipt cannot present it as complete.
      incomplete += 1;
      continue;
    }
    // Reverse part order so "newest first" is true inside one message too.
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const part = parts[i];
      add({
        sourceKey: `${messageID ?? "message"}:p${part.index}`,
        messageID,
        partID: String(part.index),
        role: "assistant",
        created: createdOf(message),
        text: part.text,
      });
    }
  }

  return { candidates, boundary, incomplete, atBoundary: boundaryReached };
}

function candidateLimits(opts) {
  const limits = mergedLimits(opts?.limits);
  if (opts && Number.isFinite(opts.scanMessages)) {
    limits.scanMessages = Math.max(1, Math.floor(opts.scanMessages));
  }
  return limits;
}

/**
 * Eligible prose candidates, newest first, before count/byte truncation.
 * Excluded fields are never copied anywhere: only `role` and the two text
 * allowlist branches below contribute bytes.
 */
export function collectCandidates(messages, opts = {}) {
  return scan(messages, candidateLimits(opts)).candidates;
}

function excerptFrom(candidate, clipped, label) {
  return {
    label,
    sourceKey: candidate.sourceKey,
    messageID: candidate.messageID,
    partID: candidate.partID,
    role: candidate.role,
    created: candidate.created,
    text: clipped.text,
    bytes: clipped.bytes,
    clipped: clipped.clipped,
    digest: shortDigest(clipped.text),
  };
}

function emptyPacket(mode, scope, now) {
  return freezeDeep({
    version: 1,
    mode,
    scope: cloneJson(scope),
    capturedAt: Number.isFinite(now) ? now : Date.now(),
    boundary: null,
    excerpts: [],
    omitted: { messages: 0, clipped: 0, incomplete: 0, atBoundary: false },
    truncated: false,
  });
}

/**
 * Build an immutable Nearby receipt. Selection is newest-first in API page
 * order; presentation is ALWAYS chronological, so the retained selection is
 * reversed before `[1]…[n]` labels. Every dropped or clipped item is disclosed
 * rather than presented as a complete transcript.
 */
export function buildNearbyPacket({ messages, scope, now = Date.now(), limits = PACKET_LIMITS } = {}) {
  const lim = mergedLimits(limits);
  const scanned = scan(messages, lim);
  const selected = [];
  let total = 0;

  for (const candidate of scanned.candidates) {
    if (selected.length >= lim.excerpts) break;
    const clipped = clipText(candidate.text, lim.perExcerptBytes);
    if (total + clipped.bytes > lim.totalBytes) break;
    selected.push({ candidate, clipped });
    total += clipped.bytes;
  }

  const chronological = selected.slice().reverse();
  const excerpts = chronological.map(({ candidate, clipped }, index) =>
    excerptFrom(candidate, clipped, `[${index + 1}]`),
  );

  const packet = {
    version: 1,
    mode: "nearby",
    scope: cloneJson(scope),
    capturedAt: Number.isFinite(now) ? now : Date.now(),
    boundary: cloneJson(scanned.boundary),
    excerpts,
    omitted: {
      messages: scanned.candidates.length - excerpts.length,
      clipped: excerpts.filter((excerpt) => excerpt.clipped).length,
      incomplete: scanned.incomplete,
      atBoundary: scanned.atBoundary,
    },
    truncated: scanned.candidates.length > excerpts.length,
  };
  return freezeDeep(packet);
}

/** Every pickable candidate, clipped to one excerpt budget, newest first. */
export function collectPickable(messages, opts = {}) {
  const lim = candidateLimits(opts);
  return scan(messages, lim).candidates.map((candidate) => {
    const clipped = clipText(candidate.text, lim.perExcerptBytes);
    return {
      ...candidate,
      text: clipped.text,
      bytes: clipped.bytes,
      clipped: clipped.clipped,
      digest: shortDigest(clipped.text),
    };
  });
}

function pickedError(code, message) {
  return { error: { code, message } };
}

/**
 * Freeze an explicit selection in the user's order. Limits are enforced with
 * errors, never by silently dropping a chosen excerpt. Pasted passages get a
 * local key and no fabricated parent message identity.
 */
export function buildPickedPacket({ selections, scope, now = Date.now(), limits = PACKET_LIMITS } = {}) {
  const lim = mergedLimits(limits);
  const capturedAt = Number.isFinite(now) ? now : Date.now();
  const entries = (Array.isArray(selections) ? selections : []).filter(
    (selection) => isPlainObject(selection) && typeof selection.text === "string" && selection.text.trim(),
  );

  if (entries.length > lim.excerpts) {
    return pickedError("too_many", `Choose at most ${lim.excerpts} excerpts.`);
  }

  const excerpts = [];
  let total = 0;

  for (let index = 0; index < entries.length; index += 1) {
    const selection = entries[index];
    const local = selection.localKey !== undefined && selection.localKey !== null
      || selection.sourceKey === undefined || selection.sourceKey === null;
    const text = stripAnsi(selection.text);
    const bytes = utf8Bytes(text);
    // A picked excerpt is user-approved text. Clip silently would send less
    // than they reviewed, so over-budget items are rejected for editing.
    if (bytes > lim.perExcerptBytes) {
      return pickedError(
        "excerpt_too_large",
        `Excerpt ${index + 1} is ${bytes} bytes; the limit is ${lim.perExcerptBytes}. Trim it before adding.`,
      );
    }
    if (total + bytes > lim.totalBytes) {
      return pickedError(
        "too_large",
        `Selected excerpts exceed ${lim.totalBytes} bytes. Remove or shorten some excerpts.`,
      );
    }
    total += bytes;

    const localKey = local
      ? String(selection.localKey ?? `paste-${index + 1}`)
      : null;
    const sourceKey = local ? `local:${localKey}` : String(selection.sourceKey);
    const created = Number.isFinite(selection.created)
      ? selection.created
      : local
        ? capturedAt
        : null;

    excerpts.push(
      excerptFrom(
        {
          sourceKey,
          messageID: local ? null : selection.messageID ?? null,
          partID: local ? null : selection.partID === undefined || selection.partID === null
            ? null
            : String(selection.partID),
          role: selection.role === "assistant" ? "assistant" : "user",
          created,
        },
        { text, bytes, clipped: false },
        `[${index + 1}]`,
      ),
    );
  }

  return freezeDeep({
    version: 1,
    mode: "picked",
    scope: cloneJson(scope),
    capturedAt,
    boundary: null,
    excerpts,
    omitted: {
      messages: 0,
      clipped: 0,
      incomplete: 0,
      atBoundary: false,
    },
    truncated: false,
  });
}

/** A Blank card reads no parent message and carries no excerpt identity. */
export function buildBlankPacket({ scope, now = Date.now() } = {}) {
  return emptyPacket("blank", scope, now);
}

function excerptDigest(excerpt) {
  if (typeof excerpt.digest === "string" && excerpt.digest) return excerpt.digest;
  return shortDigest(typeof excerpt.text === "string" ? excerpt.text : "");
}

function itemFor(excerpt, beforeLabel, afterLabel) {
  const item = { sourceKey: excerpt.sourceKey, role: excerpt.role, text: excerpt.text };
  if (beforeLabel) item.beforeLabel = beforeLabel;
  if (afterLabel) item.afterLabel = afterLabel;
  return item;
}

/**
 * Stable source diff. Matching is by sourceKey; digest equality means an
 * excerpt is unchanged even when its label moved. Order follows the packet
 * excerpt order, never a sort of IDs.
 */
export function comparePackets(before, after) {
  const beforeList = Array.isArray(before?.excerpts) ? before.excerpts : [];
  const afterList = Array.isArray(after?.excerpts) ? after.excerpts : [];
  const beforeMap = new Map(beforeList.map((excerpt) => [excerpt.sourceKey, excerpt]));
  const afterMap = new Map(afterList.map((excerpt) => [excerpt.sourceKey, excerpt]));

  const added = [];
  const edited = [];
  const unchanged = [];
  for (const excerpt of afterList) {
    const previous = beforeMap.get(excerpt.sourceKey);
    if (!previous) {
      added.push(itemFor(excerpt, undefined, excerpt.label));
    } else if (excerptDigest(previous) !== excerptDigest(excerpt)) {
      edited.push(itemFor(excerpt, previous.label, excerpt.label));
    } else {
      unchanged.push(itemFor(excerpt, previous.label, excerpt.label));
    }
  }

  const removed = [];
  for (const excerpt of beforeList) {
    if (!afterMap.has(excerpt.sourceKey)) {
      removed.push(itemFor(excerpt, excerpt.label, undefined));
    }
  }

  return { added, removed, edited, unchanged };
}

/** Sum of the excerpt byte counts actually frozen in a packet. */
export function packetBytes(packet) {
  const excerpts = Array.isArray(packet?.excerpts) ? packet.excerpts : [];
  return excerpts.reduce(
    (total, excerpt) =>
      total + (Number.isFinite(excerpt?.bytes) ? excerpt.bytes : utf8Bytes(excerpt?.text ?? "")),
    0,
  );
}
