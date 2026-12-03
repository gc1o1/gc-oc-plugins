import { PROMPT_LIMITS } from "./prompt.js";
import { clipText, utf8Bytes } from "./text.js";

/**
 * Budgets for a session-context aside. A session ask is the trimmed question
 * verbatim; only a follow-up prepends bounded earlier Q/A pairs so a short
 * pronoun ("why?") still has a referent.
 */
export const SESSION_LIMITS = Object.freeze({
  priorTurns: 20,
  priorBytes: 131072,
});

/**
 * Each prior answer is clipped to this many bytes before the whole-block
 * budget is applied. The newest answer is still represented when its question
 * fits, and a few large visible answers cannot crowd the first turn out of the
 * follow-up context.
 */
const MAX_PRIOR_ANSWER_BYTES = 4096;

const PRIOR_HEADER = "Earlier aside:";
const FOLLOW_UP_LABEL = "Follow-up:";
const CLIPPED_MARKER = "\n[answer clipped]";
const NO_ANSWER = "[no answer]";

/**
 * Nudge appended when a session aside's first generation returns no prose.
 * Kept as plain text so it adds no structure, tools or packets to the request.
 */
export const EMPTY_RETRY_INSTRUCTION =
  "Your previous reply was empty. Answer the question above in plain prose without calling any tools.";

/** Repeat the exact original request with one plain-prose retry instruction. */
export function buildEmptyRetryPrompt(request) {
  return `${request}\n\n${EMPTY_RETRY_INSTRUCTION}`;
}

// "Earlier aside:\n" before the first block, plus the blank line before
// "Follow-up:". Both live inside the prior budget.
const HEADER_OVERHEAD = utf8Bytes(PRIOR_HEADER) + 1 + 2;
const BLOCK_SEPARATOR = 2;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function promptError(code, message) {
  return { ok: false, error: { code, message } };
}

/** A prior turn with a non-empty question; a missing answer stays question-only. */
function priorTurn(turn) {
  if (!isPlainObject(turn)) return null;
  if (typeof turn.question !== "string" || !turn.question.trim()) return null;
  const answer = typeof turn.answer === "string" && turn.answer.trim() ? turn.answer : "";
  return { question: turn.question, answer };
}

/**
 * Format one prior turn within `maxBlockBytes`. The question is never clipped:
 * returns null when even its `Q:` line cannot fit. An over-budget answer is
 * clipped with an explicit marker; when not even the marker fits, the question
 * is kept and the answer is omitted.
 */
function priorBlock(turn, maxBlockBytes) {
  const questionLine = `Q: ${turn.question}`;
  if (utf8Bytes(questionLine) > maxBlockBytes) return null;

  const prefix = `${questionLine}\nA: `;
  const prefixBytes = utf8Bytes(prefix);
  if (prefixBytes > maxBlockBytes) {
    // No room even for the answer label: keep the question, report the loss.
    return { block: questionLine, clipped: Boolean(turn.answer) };
  }

  const answerBudget = Math.min(maxBlockBytes - prefixBytes, MAX_PRIOR_ANSWER_BYTES);
  if (!turn.answer) {
    const block = `${prefix}${NO_ANSWER}`;
    return { block: utf8Bytes(block) <= maxBlockBytes ? block : questionLine, clipped: false };
  }

  if (utf8Bytes(turn.answer) <= answerBudget) {
    return { block: `${prefix}${turn.answer}`, clipped: false };
  }
  if (answerBudget >= utf8Bytes(CLIPPED_MARKER)) {
    const clipped = clipText(turn.answer, answerBudget, CLIPPED_MARKER);
    return { block: `${prefix}${clipped.text}`, clipped: clipped.clipped };
  }
  // Too little room for a clear marker: preserve the question, drop the answer.
  return { block: questionLine, clipped: true };
}

/**
 * Validate and trim the first session ask. The returned `prompt` is the exact
 * string sent to live generation: no prefix, style, model override or packet.
 */
export function buildSessionAsk(question) {
  const trimmed = typeof question === "string" ? question.trim() : "";
  if (!trimmed) return promptError("empty_question", "Enter a question to ask.");
  const bytes = utf8Bytes(trimmed);
  if (bytes > PROMPT_LIMITS.questionBytes) {
    return promptError(
      "question_too_large",
      `The question is ${bytes} bytes; the limit is ${PROMPT_LIMITS.questionBytes}.`,
    );
  }
  return { ok: true, prompt: trimmed, questionBytes: bytes };
}

/**
 * Build a follow-up prompt for a session card: up to 20 most recent aside
 * turns that fit in 128 KiB, chronological, then the new question verbatim.
 * Answers are clipped to 4 KiB each, so several large visible answers fit and
 * the first turn stays in context. Questions are never clipped. The newest
 * turn is always represented when its own question fits: an over-budget
 * answer is clipped with an explicit marker (or omitted when no clear marker
 * fits) instead of dropping the whole aside thread. Older turns are included
 * while the remaining budget fits them, including a clipped answer, so the
 * window stays contiguous. Plain text with fixed ASCII labels; nothing is
 * escaped. When no turn fits the prompt is just the follow-up question.
 */
export function buildSessionFollowUp({
  question,
  priorTurns = [],
  limits = SESSION_LIMITS,
} = {}) {
  const asked = buildSessionAsk(question);
  if (!asked.ok) return asked;

  const lim = { ...SESSION_LIMITS, ...(isPlainObject(limits) ? limits : {}) };
  const turnLimit = Number.isFinite(lim.priorTurns) ? Math.max(0, Math.floor(lim.priorTurns)) : 0;
  const byteLimit = Number.isFinite(lim.priorBytes) ? Math.max(0, Math.floor(lim.priorBytes)) : 0;

  const complete = (Array.isArray(priorTurns) ? priorTurns : [])
    .map(priorTurn)
    .filter(Boolean);
  const recent = turnLimit === 0 ? [] : complete.slice(-turnLimit);

  // Budget the contiguous most-recent window: newest first, then older turns
  // only while they still fit, and finally restore chronological order.
  const included = [];
  let priorBytes = 0;
  let clippedTurns = 0;
  if (recent.length > 0) {
    const newest = priorBlock(recent[recent.length - 1], byteLimit - HEADER_OVERHEAD);
    if (newest) {
      included.push(newest.block);
      priorBytes = HEADER_OVERHEAD + utf8Bytes(newest.block);
      if (newest.clipped) clippedTurns += 1;

      for (let index = recent.length - 2; index >= 0; index -= 1) {
        const older = priorBlock(recent[index], byteLimit);
        if (!older) break;
        const size = BLOCK_SEPARATOR + utf8Bytes(older.block);
        if (priorBytes + size > byteLimit) break;
        included.unshift(older.block);
        priorBytes += size;
        if (older.clipped) clippedTurns += 1;
      }
    }
  }

  const priorSection = included.length > 0
    ? `${PRIOR_HEADER}\n${included.join("\n\n")}\n\n`
    : "";
  const prompt = `${priorSection}${FOLLOW_UP_LABEL}\n${asked.prompt}`;

  return {
    ok: true,
    prompt,
    stats: {
      questionBytes: asked.questionBytes,
      promptBytes: utf8Bytes(prompt),
      priorIncluded: included.length,
      priorOmitted: recent.length - included.length,
      priorBytes: utf8Bytes(priorSection),
      clipped: clippedTurns > 0,
      clippedTurns,
    },
  };
}
