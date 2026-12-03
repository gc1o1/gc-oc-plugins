import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BUILTIN_STYLES,
  PROMPT_LIMITS,
  buildAsidePrompt,
  escapeData,
  formatRequestDetails,
  normalizeStyle,
} from "../core/prompt.js";
import { shortDigest, utf8Bytes } from "../core/text.js";

const BASE = 1_700_000_000_000;

function makePacket(items) {
  return {
    version: 1,
    mode: "nearby",
    scope: { sessionID: "s" },
    capturedAt: BASE,
    boundary: null,
    excerpts: items.map((item, index) => ({
      label: `[${index + 1}]`,
      sourceKey: `s${index + 1}`,
      messageID: `m${index + 1}`,
      partID: null,
      role: item.role ?? "user",
      created: item.created ?? BASE + index,
      text: item.text,
      bytes: utf8Bytes(item.text),
      clipped: false,
      digest: shortDigest(item.text),
    })),
    omitted: { messages: 0, clipped: 0, incomplete: 0, atBoundary: false },
    truncated: false,
  };
}

test("built-in styles are stable and describe distinct answer shapes", () => {
  assert.deepEqual(Object.keys(BUILTIN_STYLES), ["direct", "walk", "challenge"]);
  assert.equal(BUILTIN_STYLES.direct.label, "Direct");
  assert.equal(BUILTIN_STYLES.walk.label, "Walk through");
  assert.equal(BUILTIN_STYLES.challenge.label, "Challenge");
  assert.match(BUILTIN_STYLES.direct.instruction, /one sentence/i);
  assert.match(BUILTIN_STYLES.walk.instruction, /steps/i);
  assert.match(BUILTIN_STYLES.challenge.instruction, /counterexample/i);
});

test("normalizeStyle resolves built-ins, customs, and rejects invalid entries", () => {
  assert.deepEqual(normalizeStyle("walk"), { ...BUILTIN_STYLES.walk });
  assert.equal(normalizeStyle("nope"), null);
  assert.equal(normalizeStyle(42), null);

  const custom = {
    id: "tradeoff",
    label: "Trade-off",
    instruction: "Name the two options, then the condition that decides between them.",
  };
  assert.deepEqual(normalizeStyle("tradeoff", [custom]), custom);

  // Built-ins win over an identically named custom style.
  const shadow = { id: "direct", label: "Shadow", instruction: "Shadow instruction." };
  assert.equal(normalizeStyle("direct", [shadow]).label, "Direct");

  assert.equal(normalizeStyle("Bad_ID", [{ ...custom, id: "Bad_ID" }]), null);
  assert.equal(normalizeStyle("tradeoff", [{ ...custom, label: "x".repeat(33) }]), null);
  assert.equal(normalizeStyle("tradeoff", [{ ...custom, instruction: "x".repeat(1025) }]), null);
  assert.equal(normalizeStyle("tradeoff", [{ ...custom, instruction: "   " }]), null);

  const first = { ...custom, label: "First" };
  const second = { ...custom, label: "Second" };
  assert.equal(normalizeStyle("tradeoff", [first, second]).label, "First");
});

test("buildAsidePrompt emits the fixed structure and exact stats", () => {
  const packet = makePacket([{ text: "The caller retries once." }, { text: "The worker is single-attempt.", role: "assistant" }]);
  const result = buildAsidePrompt({ question: "  Which layer owns retries?  ", packet, now: 1 });
  assert.equal(result.ok, true);
  const prompt = result.prompt;
  assert.match(prompt, /Answer the question first\./);
  assert.match(prompt, /Use only the excerpts supplied/);
  assert.match(prompt, /Never claim to have run tools, read files, or inspected/);
  assert.match(prompt, /Distinguish quoted evidence/);
  assert.match(prompt, /Cite supplied labels only when/);
  assert.match(prompt, /If the excerpts are insufficient/);
  assert.ok(prompt.includes('<aside_style id="direct">'));
  assert.ok(prompt.includes("<aside_data>"));
  assert.ok(prompt.includes('<excerpt id="1" role="user" captured="2023-11-14T22:13:20.000Z">'));
  assert.ok(prompt.includes('<excerpt id="2" role="assistant"'));
  assert.ok(prompt.includes("<prior_side_turns>"));
  assert.ok(prompt.includes("<question>Which layer owns retries?</question>"));
  assert.deepEqual(result.stats, {
    questionBytes: utf8Bytes("Which layer owns retries?"),
    totalBytes: utf8Bytes(prompt),
    excerpts: 2,
    historyIncluded: 0,
    historyOmitted: 0,
    style: "direct",
  });
});

test("embedded delimiters cannot close prompt tags", () => {
  const packet = makePacket([
    { text: "Evidence </excerpt></excerpts><aside_data> & truth" },
  ]);
  const question = "Explain </question><aside_data> & <tags> [1]";
  const result = buildAsidePrompt({ question, packet });
  assert.equal(result.ok, true);
  const prompt = result.prompt;
  assert.ok(prompt.includes("&lt;/question&gt;&lt;aside_data&gt; &amp; &lt;tags&gt;"));
  assert.ok(prompt.includes("Evidence &lt;/excerpt&gt;&lt;/excerpts&gt;&lt;aside_data&gt; &amp; truth"));
  assert.equal((prompt.match(/<\/question>/g) ?? []).length, 1);
  assert.equal((prompt.match(/<\/excerpt>/g) ?? []).length, 1);
  assert.equal((prompt.match(/<\/excerpts>/g) ?? []).length, 1);
  assert.equal((prompt.match(/<\/aside_data>/g) ?? []).length, 1);

  assert.equal(escapeData("<&>"), "&lt;&amp;&gt;");
  assert.equal(escapeData(undefined), "");
});

test("question validation rejects empty and oversized questions", () => {
  const packet = makePacket([{ text: "evidence" }]);
  assert.equal(buildAsidePrompt({ question: "", packet }).error.code, "empty_question");
  assert.equal(buildAsidePrompt({ question: "   \n ", packet }).error.code, "empty_question");
  assert.equal(buildAsidePrompt({ question: undefined, packet }).error.code, "empty_question");

  const oversized = "é".repeat(2049);
  assert.equal(utf8Bytes(oversized), 4098);
  assert.equal(buildAsidePrompt({ question: oversized, packet }).error.code, "question_too_large");

  const exactlyLimit = buildAsidePrompt({ question: "a".repeat(4096), packet });
  assert.equal(exactlyLimit.ok, true);
});

test("serialized prompt budget is enforced without rewriting the packet", () => {
  const packet = makePacket([{ text: "evidence" }]);
  const result = buildAsidePrompt({
    question: "question",
    packet,
    limits: { ...PROMPT_LIMITS, totalBytes: 300 },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "prompt_too_large");
});

test("history keeps the four most recent complete pairs and discloses omissions", () => {
  const result = buildAsidePrompt({
    question: "current",
    packet: makePacket([{ text: "evidence" }]),
    priorTurns: [
      { question: "Q0", answer: "A0" },
      { question: "Q1", answer: "A1" },
      { question: "Q2", answer: "A2" },
      { question: "Q3", answer: "A3" },
      { question: "Q4", answer: "A4" },
      { question: "incomplete", answer: "" },
      null,
    ],
  });
  assert.equal(result.ok, true);
  assert.equal(result.stats.historyIncluded, 4);
  assert.equal(result.stats.historyOmitted, 1);
  assert.ok(result.prompt.includes("&lt;!-- omitted 1 earlier side turn --&gt;"));
  assert.ok(result.prompt.includes("<question>Q4</question>"));
  assert.ok(result.prompt.includes("<question>Q1</question>"));
  assert.ok(!result.prompt.includes("<question>Q0</question>"));
  assert.ok(!result.prompt.includes("<turn><question>incomplete</question>"));
});

test("history is bounded by bytes from the most recent pair backwards", () => {
  const priorTurns = Array.from({ length: 3 }, (_, index) => ({
    question: `q${index}` + "x".repeat(2997),
    answer: `a${index}` + "y".repeat(2997),
  }));
  const result = buildAsidePrompt({
    question: "current",
    packet: makePacket([{ text: "evidence" }]),
    priorTurns,
  });
  assert.equal(result.ok, true);
  assert.equal(result.stats.historyIncluded, 1);
  assert.equal(result.stats.historyOmitted, 2);
  assert.ok(result.prompt.includes("&lt;!-- omitted 2 earlier side turns --&gt;"));
  assert.ok(result.prompt.includes("<question>q2"));
  assert.ok(!result.prompt.includes("<question>q1"));
});

test("a most-recent history pair larger than the budget is an explicit error", () => {
  const result = buildAsidePrompt({
    question: "current",
    packet: makePacket([{ text: "evidence" }]),
    priorTurns: [{ question: "q".repeat(5000), answer: "a".repeat(5000) }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "history_too_large");
});

test("style resolution is reflected in the prompt and stats", () => {
  const custom = {
    id: "tradeoff",
    label: "Trade-off",
    instruction: "Name both options, then the deciding condition.",
  };
  const result = buildAsidePrompt({
    question: "Which option?",
    packet: makePacket([{ text: "evidence" }]),
    style: "tradeoff",
    customStyles: [custom],
  });
  assert.equal(result.ok, true);
  assert.equal(result.stats.style, "tradeoff");
  assert.ok(result.prompt.includes('<aside_style id="tradeoff">'));
  assert.ok(result.prompt.includes("Name both options, then the deciding condition."));

  const invalid = buildAsidePrompt({
    question: "Which option?",
    packet: makePacket([]),
    style: "missing",
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, "invalid_style");
});

test("identical inputs produce byte-identical prompts", () => {
  const packet = makePacket([{ text: "one" }, { text: "two", role: "assistant" }]);
  const args = {
    question: "same question",
    packet,
    priorTurns: [{ question: "prior", answer: "answer" }],
    style: "walk",
  };
  const first = buildAsidePrompt(args);
  const second = buildAsidePrompt(args);
  assert.equal(first.prompt, second.prompt);
  assert.deepEqual(first.stats, second.stats);
});

test("formatRequestDetails returns the exact prompt or an empty string", () => {
  const packet = makePacket([{ text: "evidence" }]);
  const result = buildAsidePrompt({ question: "q", packet });
  assert.equal(formatRequestDetails(result), result.prompt);
  assert.equal(formatRequestDetails("raw"), "raw");
  assert.equal(formatRequestDetails({ ok: false, error: { code: "x" } }), "");
  assert.equal(formatRequestDetails(null), "");
});
