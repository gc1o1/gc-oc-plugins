import assert from "node:assert/strict";
import { test } from "node:test";
import { PROMPT_LIMITS } from "../core/prompt.js";
import {
  EMPTY_RETRY_INSTRUCTION,
  SESSION_LIMITS,
  buildEmptyRetryPrompt,
  buildSessionAsk,
  buildSessionFollowUp,
} from "../core/session-prompt.js";
import { utf8Bytes } from "../core/text.js";

test("session limits are stable", () => {
  assert.deepEqual(SESSION_LIMITS, { priorTurns: 20, priorBytes: 131072 });
});

test("first session ask is the trimmed question verbatim", () => {
  const built = buildSessionAsk("  Why does the worker retry?  ");
  assert.equal(built.ok, true);
  assert.equal(built.prompt, "Why does the worker retry?");
  assert.equal(built.questionBytes, 26);

  const multiline = buildSessionAsk("\n first line\nsecond line \n");
  assert.equal(multiline.prompt, "first line\nsecond line");

  const tagged = buildSessionAsk("<question>keep & raw</question>");
  assert.equal(tagged.prompt, "<question>keep & raw</question>");
});

test("empty and oversize session questions are rejected", () => {
  assert.equal(buildSessionAsk("").error.code, "empty_question");
  assert.equal(buildSessionAsk("   ").error.code, "empty_question");
  assert.equal(buildSessionAsk(undefined).error.code, "empty_question");
  assert.equal(buildSessionAsk(42).error.code, "empty_question");

  const limit = PROMPT_LIMITS.questionBytes;
  assert.equal(buildSessionAsk("x".repeat(limit)).ok, true);
  const over = buildSessionAsk("x".repeat(limit + 1));
  assert.equal(over.ok, false);
  assert.equal(over.error.code, "question_too_large");
});

test("follow-up labels prior pairs chronologically, then the question", () => {
  const built = buildSessionFollowUp({
    question: "why?",
    priorTurns: [
      { question: "Which layer retries?", answer: "The caller does." },
      { question: "Even on a timeout?", answer: "Yes, the caller still owns it." },
    ],
  });
  assert.equal(built.ok, true);
  assert.equal(
    built.prompt,
    [
      "Earlier aside:",
      "Q: Which layer retries?",
      "A: The caller does.",
      "",
      "Q: Even on a timeout?",
      "A: Yes, the caller still owns it.",
      "",
      "Follow-up:",
      "why?",
    ].join("\n"),
  );
  assert.deepEqual(built.stats.priorIncluded, 2);
  assert.deepEqual(built.stats.priorOmitted, 0);
});

test("turns without a question are skipped; a missing answer is still shown", () => {
  const built = buildSessionFollowUp({
    question: "and then?",
    priorTurns: [
      { question: "kept?", answer: "kept answer" },
      { question: "missing answer?" },
      { question: "", answer: "no question" },
      { answer: "no question field" },
      "not a turn",
      null,
    ],
  });
  assert.equal(built.stats.priorIncluded, 2);
  assert.equal(built.stats.priorOmitted, 0);
  assert.match(built.prompt, /Q: kept\?/);
  assert.match(built.prompt, /Q: missing answer\?\nA: \[no answer\]/);
  assert.doesNotMatch(built.prompt, /no question/);
});

test("at most twenty most recent pairs are included", () => {
  const priorTurns = Array.from({ length: 40 }, (_, index) => ({
    question: `question ${index + 1}`,
    answer: `answer ${index + 1}`,
  }));
  const built = buildSessionFollowUp({ question: "why?", priorTurns });
  assert.equal(built.stats.priorIncluded, 20);
  assert.equal(built.stats.priorOmitted, 0);
  assert.doesNotMatch(built.prompt, /Q: question 20\n/);
  assert.doesNotMatch(built.prompt, /Q: question 19\n/);
  const order = Array.from({ length: 20 }, (_, index) => index + 21)
    .map((number) => built.prompt.indexOf(`Q: question ${number}\n`));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(order.every((index) => index >= 0));
});

test("the twenty-turn window retains the first pair at five follow-ups", () => {
  const priorTurns = [
    { question: "Remember the code word ANCHOR", answer: "Stored." },
    ...Array.from({ length: 5 }, (_, index) => ({
      question: `Follow-up ${index}`,
      answer: `answer ${index}`,
    })),
  ];
  const built = buildSessionFollowUp({ question: "why?", priorTurns });
  assert.equal(built.stats.priorIncluded, 6);
  assert.equal(built.stats.priorOmitted, 0);
  assert.match(built.prompt, /ANCHOR/);
});

test("byte budget keeps the newest contiguous pairs and drops older ones", () => {
  const older = { question: "older?", answer: "OLD-MARKER ".repeat(3000) };
  const newest = { question: "newest?", answer: "NEW-MARKER" };
  const built = buildSessionFollowUp({
    question: "why?",
    priorTurns: [older, newest],
    limits: { priorBytes: 4096 },
  });
  assert.equal(built.ok, true);
  assert.equal(built.stats.priorIncluded, 1);
  assert.equal(built.stats.priorOmitted, 1);
  assert.match(built.prompt, /Q: newest\?/);
  assert.doesNotMatch(built.prompt, /OLD-MARKER/);
  assert.ok(built.stats.priorBytes <= 4096);
});

test("a prior question larger than the budget leaves the prompt question-only", () => {
  const huge = { question: "q".repeat(SESSION_LIMITS.priorBytes), answer: "y".repeat(10) };
  const built = buildSessionFollowUp({ question: "why?", priorTurns: [huge] });
  assert.equal(built.ok, true);
  assert.equal(built.prompt, "Follow-up:\nwhy?");
  assert.equal(built.stats.priorIncluded, 0);
  assert.equal(built.stats.priorOmitted, 1);
  assert.equal(built.stats.clipped, false);
});

test("an oversized newest answer is clipped instead of dropping the thread", () => {
  const built = buildSessionFollowUp({
    question: "Why?",
    priorTurns: [{ question: "Explain the issue", answer: "A".repeat(SESSION_LIMITS.priorBytes + 100) }],
  });
  assert.equal(built.ok, true);
  assert.match(built.prompt, /Earlier aside:\nQ: Explain the issue\nA: A{100}/);
  assert.ok(built.prompt.includes("A".repeat(1000)));
  assert.ok(built.prompt.includes("\n[answer clipped]"));
  assert.ok(built.prompt.endsWith("Follow-up:\nWhy?"));
  const priorSection = built.prompt.slice(0, built.prompt.indexOf("Follow-up:"));
  assert.equal(built.stats.priorBytes, utf8Bytes(priorSection));
  assert.ok(built.stats.priorBytes <= SESSION_LIMITS.priorBytes);
  assert.equal(built.stats.priorIncluded, 1);
  assert.equal(built.stats.priorOmitted, 0);
  assert.equal(built.stats.clipped, true);
  assert.equal(built.stats.clippedTurns, 1);
});

test("a normal pair is unchanged and reports no clipping", () => {
  const built = buildSessionFollowUp({
    question: "why?",
    priorTurns: [{ question: "Which layer retries?", answer: "The caller does." }],
  });
  assert.equal(
    built.prompt,
    [
      "Earlier aside:",
      "Q: Which layer retries?",
      "A: The caller does.",
      "",
      "Follow-up:",
      "why?",
    ].join("\n"),
  );
  assert.doesNotMatch(built.prompt, /\[answer clipped\]/);
  assert.equal(built.stats.clipped, false);
  assert.equal(built.stats.clippedTurns, 0);
});

test("per-answer clipping keeps multiple large pairs chronological", () => {
  const priorTurns = [
    { question: "oldest?", answer: "OLDEST" },
    { question: "too big?", answer: "X".repeat(SESSION_LIMITS.priorBytes) },
    { question: "third?", answer: "third answer" },
    { question: "fourth?", answer: "fourth answer" },
    { question: "newest?", answer: "newest answer" },
  ];
  const built = buildSessionFollowUp({ question: "why?", priorTurns });
  // All five pairs stay inside the 20-turn window and fit once each answer is
  // clipped to 4 KiB; the huge answer is marked, not used to drop older turns.
  assert.equal(built.stats.priorIncluded, 5);
  assert.equal(built.stats.priorOmitted, 0);
  assert.match(built.prompt, /Q: too big\?/);
  assert.match(built.prompt, /Q: oldest\?/);
  assert.ok(built.prompt.includes("X".repeat(1000)));
  assert.ok(built.prompt.includes("[answer clipped]"));
  const order = ["oldest?", "too big?", "third?", "fourth?", "newest?"]
    .map((label) => built.prompt.indexOf(`Q: ${label}`));
  assert.ok(order.every((index) => index >= 0));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.equal(built.stats.clipped, true);
  assert.equal(built.stats.clippedTurns, 1);
});

test("two 20 KiB answers keep the first visible turn in follow-ups", () => {
  const firstAnswer = `FIRST-PREFIX ${"A".repeat(20000)}`;
  const secondAnswer = `SECOND-PREFIX ${"B".repeat(20000)}`;
  const built = buildSessionFollowUp({
    question: "What is the code?",
    priorTurns: [
      { question: "Remember the code ANCHOR", answer: firstAnswer },
      { question: "Explain more", answer: secondAnswer },
    ],
  });
  assert.equal(built.ok, true);
  assert.equal(built.stats.priorIncluded, 2);
  assert.match(built.prompt, /Q: Remember the code ANCHOR/);
  assert.ok(built.prompt.includes("A: FIRST-PREFIX"));
  assert.match(built.prompt, /Q: Explain more/);
  assert.ok(built.prompt.includes("A: SECOND-PREFIX"));
  assert.ok(built.stats.priorBytes <= SESSION_LIMITS.priorBytes);
  assert.equal(built.stats.clipped, true);
  assert.equal(built.stats.clippedTurns, 2);
});

test("a question without an answer is still represented", () => {
  const built = buildSessionFollowUp({
    question: "why?",
    priorTurns: [{ question: "What failed?", answer: "" }],
  });
  assert.equal(built.ok, true);
  assert.match(built.prompt, /Q: What failed\?/);
  assert.match(built.prompt, /A: \[no answer\]/);
  assert.equal(built.stats.priorIncluded, 1);
  assert.equal(built.stats.clipped, false);
});

test("the question survives when no room remains even for the answer label", () => {
  const priorBytes = 17 + utf8Bytes("Q: What failed?");
  const built = buildSessionFollowUp({
    question: "why?",
    priorTurns: [{ question: "What failed?", answer: "A".repeat(100) }],
    limits: { priorBytes },
  });
  assert.equal(built.ok, true);
  assert.match(built.prompt, /Earlier aside:\nQ: What failed\?\n\nFollow-up:\nwhy\?/);
  assert.equal(built.stats.priorBytes, priorBytes);
  assert.ok(built.stats.priorBytes <= priorBytes);
  assert.equal(built.stats.priorIncluded, 1);
  assert.equal(built.stats.clipped, true);
});

test("the new question is preserved verbatim at the end", () => {
  const question = "why does <this> & that\nstill apply?";
  const built = buildSessionFollowUp({
    question: `  ${question}  `,
    priorTurns: [{ question: "first?", answer: "first answer" }],
  });
  assert.equal(built.ok, true);
  assert.ok(built.prompt.endsWith(`Follow-up:\n${question}`));
});

test("follow-up validates its own question", () => {
  assert.equal(buildSessionFollowUp({ question: "" }).error.code, "empty_question");
  const over = buildSessionFollowUp({
    question: "x".repeat(PROMPT_LIMITS.questionBytes + 1),
    priorTurns: [],
  });
  assert.equal(over.error.code, "question_too_large");
});

test("empty retry repeats the exact request with one prose instruction", () => {
  assert.equal(
    EMPTY_RETRY_INSTRUCTION,
    "Your previous reply was empty. Answer the question above in plain prose without calling any tools.",
  );
  assert.equal(
    buildEmptyRetryPrompt("recover"),
    "recover\n\nYour previous reply was empty. Answer the question above in plain prose without calling any tools.",
  );

  // A multi-line follow-up keeps its prior Q/A block and question verbatim.
  const built = buildSessionFollowUp({
    question: "why?",
    priorTurns: [{ question: "Which layer retries?", answer: "The caller does." }],
  });
  const retried = buildEmptyRetryPrompt(built.prompt);
  assert.equal(retried, `${built.prompt}\n\n${EMPTY_RETRY_INSTRUCTION}`);
  assert.match(retried, /Earlier aside:\nQ: Which layer retries\?\nA: The caller does\./);
  assert.match(retried, /Follow-up:\nwhy\?\n\nYour previous reply was empty/);
});
