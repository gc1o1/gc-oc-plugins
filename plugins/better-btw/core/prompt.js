import { utf8Bytes } from "./text.js";

export const BUILTIN_STYLES = Object.freeze({
  direct: Object.freeze({
    id: "direct",
    label: "Direct",
    instruction:
      "Answer the question in one sentence first, then expand only if that helps.",
  }),
  walk: Object.freeze({
    id: "walk",
    label: "Walk through",
    instruction:
      "Answer with short causal steps, in order, showing how one step leads to the next.",
  }),
  challenge: Object.freeze({
    id: "challenge",
    label: "Challenge",
    instruction:
      "Give the strongest counterexample to the apparent answer, then say what would distinguish it from the answer.",
  }),
});

/** Local budgets for one stateless request. These are bytes, not tokens. */
export const PROMPT_LIMITS = Object.freeze({
  questionBytes: 4096,
  totalBytes: 32768,
  historyBytes: 8192,
  historyTurns: 4,
});

const STYLE_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function charLength(text) {
  return Array.from(text).length;
}

function validatedCustomStyle(entry) {
  if (!isPlainObject(entry)) return null;
  const id = typeof entry.id === "string" ? entry.id : "";
  if (!STYLE_ID.test(id)) return null;
  if (Object.hasOwn(BUILTIN_STYLES, id)) return null;
  const label = typeof entry.label === "string" ? entry.label : "";
  if (charLength(label) === 0 || charLength(label) > 32) return null;
  const instruction = typeof entry.instruction === "string" ? entry.instruction : "";
  if (!instruction.trim() || utf8Bytes(instruction) > 1024) return null;
  return { id, label, instruction };
}

/** Resolve a built-in or a valid custom style. Built-ins always win. */
export function normalizeStyle(style, customStyles = []) {
  if (typeof style !== "string") return null;
  if (Object.hasOwn(BUILTIN_STYLES, style)) {
    const builtin = BUILTIN_STYLES[style];
    return { id: builtin.id, label: builtin.label, instruction: builtin.instruction };
  }
  const seen = new Set();
  for (const entry of Array.isArray(customStyles) ? customStyles : []) {
    const valid = validatedCustomStyle(entry);
    if (!valid) continue;
    if (seen.has(valid.id)) continue;
    seen.add(valid.id);
    if (valid.id === style) return { ...valid };
  }
  return null;
}

/** Escape data so an embedded delimiter can never close a prompt tag. */
export function escapeData(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function toIso(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === "string" && value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

function excerptId(excerpt, index) {
  const label = typeof excerpt?.label === "string" ? excerpt.label : "";
  const match = /\[(\d{1,9})\]/.exec(label);
  if (match) return match[1];
  const bare = /^(\d{1,9})$/.exec(label);
  return bare ? bare[1] : String(index + 1);
}

function priorPair(turn) {
  if (!isPlainObject(turn)) return null;
  if (typeof turn.question !== "string" || typeof turn.answer !== "string") return null;
  if (!turn.question.trim() || !turn.answer.trim()) return null;
  return { question: turn.question, answer: turn.answer };
}

function turnXml(pair) {
  return `<turn><question>${escapeData(pair.question)}</question><answer>${escapeData(pair.answer)}</answer></turn>`;
}

function omittedLine(count) {
  const noun = count === 1 ? "turn" : "turns";
  return escapeData(`<!-- omitted ${count} earlier side ${noun} -->`);
}

function promptError(code, message) {
  return { ok: false, error: { code, message } };
}

/**
 * Build the exact single string sent to stateless generation. Everything
 * inside <aside_data> is escaped data; the fixed instructions and style are
 * the only plugin-authored prose.
 */
export function buildAsidePrompt({
  question,
  packet,
  priorTurns = [],
  style = "direct",
  customStyles = [],
  limits = PROMPT_LIMITS,
} = {}) {
  const lim = { ...PROMPT_LIMITS, ...(isPlainObject(limits) ? limits : {}) };
  const trimmed = typeof question === "string" ? question.trim() : "";
  if (!trimmed) return promptError("empty_question", "Enter a question to ask.");
  const questionBytes = utf8Bytes(trimmed);
  if (questionBytes > lim.questionBytes) {
    return promptError(
      "question_too_large",
      `The question is ${questionBytes} bytes; the limit is ${lim.questionBytes}.`,
    );
  }

  const resolvedStyle = normalizeStyle(style, customStyles);
  if (!resolvedStyle) {
    return promptError("invalid_style", `Unknown response style: ${String(style)}.`);
  }

  // Complete pairs only, chronological, most recent first for budgeting.
  const complete = (Array.isArray(priorTurns) ? priorTurns : [])
    .map(priorPair)
    .filter(Boolean);
  const turnLimit = Number.isFinite(lim.historyTurns) ? Math.max(0, Math.floor(lim.historyTurns)) : 4;
  const recent = turnLimit === 0 ? [] : complete.slice(-turnLimit);
  const serialized = recent.map(turnXml);
  if (serialized.length > 0 && typeof serialized[serialized.length - 1] === "string") {
    const newestSize = utf8Bytes(serialized[serialized.length - 1]);
    if (newestSize > lim.historyBytes) {
      return promptError(
        "history_too_large",
        "The most recent side turn is larger than the history budget; start a new side conversation.",
      );
    }
  }

  const included = [];
  let historyBytes = 0;
  for (let i = serialized.length - 1; i >= 0; i -= 1) {
    const size = utf8Bytes(serialized[i]);
    if (historyBytes + size > lim.historyBytes) break;
    included.unshift(serialized[i]);
    historyBytes += size;
  }

  const historyOmitted = complete.length - included.length;
  const excerptLines = (Array.isArray(packet?.excerpts) ? packet.excerpts : []).map((excerpt, index) => {
    const role = excerpt?.role === "assistant" ? "assistant" : "user";
    const captured = toIso(excerpt?.created) ?? toIso(packet?.capturedAt);
    const capturedAttr = captured ? ` captured="${escapeData(captured)}"` : "";
    return `<excerpt id="${excerptId(excerpt, index)}" role="${role}"${capturedAttr}>${escapeData(excerpt?.text ?? "")}</excerpt>`;
  });

  const priorLines = [];
  if (historyOmitted > 0) priorLines.push(omittedLine(historyOmitted));
  priorLines.push(...included);

  const lines = [
    "You are answering an aside question about a conversation the user is having elsewhere.",
    "Answer the question first.",
    "Use only the excerpts supplied in <aside_data> as evidence about the user's conversation; do not assume parent-context details outside them.",
    "Never claim to have run tools, read files, or inspected the user's system: you have no tool access.",
    "Distinguish quoted evidence, with a supplied label such as [1], from your own inference.",
    "Cite supplied labels only when that helps the reader check the evidence.",
    "If the excerpts are insufficient for a question about the conversation, say what is missing instead of inventing it.",
    "",
    `<aside_style id="${escapeData(resolvedStyle.id)}">`,
    escapeData(resolvedStyle.instruction),
    "</aside_style>",
    "<aside_data>",
    "<excerpts>",
    ...excerptLines,
    "</excerpts>",
    "<prior_side_turns>",
    ...priorLines,
    "</prior_side_turns>",
    `<question>${escapeData(trimmed)}</question>`,
    "</aside_data>",
  ];
  const prompt = lines.join("\n");
  const totalBytes = utf8Bytes(prompt);
  if (totalBytes > lim.totalBytes) {
    return promptError(
      "prompt_too_large",
      `The serialized request is ${totalBytes} bytes; the limit is ${lim.totalBytes}.`,
    );
  }

  return {
    ok: true,
    prompt,
    stats: {
      questionBytes,
      totalBytes,
      excerpts: excerptLines.length,
      historyIncluded: included.length,
      historyOmitted,
      style: resolvedStyle.id,
    },
  };
}

/** The prompt shown in Sources → Request details; empty when there is none. */
export function formatRequestDetails(result) {
  if (typeof result === "string") return result;
  if (isPlainObject(result) && typeof result.prompt === "string") return result.prompt;
  return "";
}
