import assert from "node:assert/strict";
import { test } from "node:test";
import { TAKE_LIMITS, formatTakeaway, takeCandidates } from "../core/take.js";

test("takeCandidates returns nothing for empty or non-string input", () => {
  assert.deepEqual(takeCandidates(""), []);
  assert.deepEqual(takeCandidates("   \n\n\t\n"), []);
  assert.deepEqual(takeCandidates(null), []);
  assert.deepEqual(takeCandidates(undefined), []);
  assert.deepEqual(takeCandidates(42), []);
});

test("takeCandidates splits top-level blocks on blank lines", () => {
  const answer = "First paragraph.\n\nSecond paragraph,\nstill second.\n\n\nThird.";
  const blocks = takeCandidates(answer);
  assert.equal(blocks.length, 3);
  assert.deepEqual(blocks.map((block) => block.kind), ["paragraph", "paragraph", "paragraph"]);
  assert.equal(blocks[0].text, "First paragraph.");
  assert.equal(blocks[1].text, "Second paragraph,\nstill second.");
  assert.equal(blocks[2].text, "Third.");
  assert.deepEqual(blocks.map((block) => block.id), ["take-1", "take-2", "take-3"]);
});

test("takeCandidates keeps headings and lists as blocks without inventing splits", () => {
  const answer = "# Heading\n\n- one\n- two\n\nTail paragraph";
  const blocks = takeCandidates(answer);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].title, "# Heading");
  assert.equal(blocks[1].text, "- one\n- two");
  assert.equal(blocks[2].text, "Tail paragraph");
});

test("takeCandidates keeps a fenced block together, including inner blank lines", () => {
  const answer = "Before.\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\n\nAfter.";
  const blocks = takeCandidates(answer);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[1].kind, "code");
  assert.equal(blocks[1].text, "```js\nconst a = 1;\n\nconst b = 2;\n```");
  assert.equal(blocks[0].kind, "paragraph");
  assert.equal(blocks[2].text, "After.");
});

test("takeCandidates treats an unclosed fence as one candidate to EOF", () => {
  const answer = "Intro\n\n```\nline one\n\nline two";
  const blocks = takeCandidates(answer);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[1].kind, "code");
  assert.equal(blocks[1].text, "```\nline one\n\nline two");
});

test("takeCandidates accepts tilde fences and fence-like text inside them", () => {
  const answer = "~~~\na\n```\nb\n~~~\n\nDone";
  const blocks = takeCandidates(answer);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].kind, "code");
  assert.equal(blocks[0].text, "~~~\na\n```\nb\n~~~");
  assert.equal(blocks[1].text, "Done");
});

test("takeCandidates ends a paragraph when a fence starts without a blank line", () => {
  const blocks = takeCandidates("intro\n```js\nx\n```");
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].kind, "paragraph");
  assert.equal(blocks[1].kind, "code");
});

test("takeCandidates shortens long titles to 60 characters", () => {
  const long = "a".repeat(70);
  const [candidate] = takeCandidates(`${long}\nbody`);
  assert.equal(Array.from(candidate.title).length, 60);
  assert.ok(candidate.title.endsWith("…"));
  assert.ok(candidate.title.startsWith("a".repeat(59)));
});

test("takeCandidates caps the candidate count", () => {
  const answer = Array.from({ length: 55 }, (_, index) => `Paragraph ${index + 1}.`).join("\n\n");
  const blocks = takeCandidates(answer);
  assert.equal(blocks.length, TAKE_LIMITS.candidates);
  assert.equal(blocks[0].id, "take-1");
  assert.equal(blocks.at(-1).id, `take-${TAKE_LIMITS.candidates}`);
});

test("takeCandidates stops at the 64 KiB budget and never splits a block", () => {
  const first = "a".repeat(40000);
  const second = "b".repeat(40000);
  const blocks = takeCandidates(`${first}\n\n${second}`);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].text, first);

  const multibyte = "é".repeat(20000);
  assert.equal(takeCandidates(`${multibyte}\n\n${"c".repeat(30000)}`).length, 1);
});

test("formatTakeaway keeps plain text exactly, after outer trim", () => {
  assert.equal(formatTakeaway("  one\n  two  \n", "plain"), "one\n  two");
  assert.equal(formatTakeaway("one", "unknown"), "one");
  assert.equal(formatTakeaway("one", undefined), "one");
});

test("formatTakeaway quotes every line and marks blank lines", () => {
  assert.equal(formatTakeaway("a\n\nb", "quote"), "> a\n>\n> b");
  assert.equal(formatTakeaway("x\n  indented\n\tcode", "quote"), "> x\n>   indented\n> \tcode");
  assert.equal(formatTakeaway("", "quote"), "");
});

test("formatTakeaway builds a single-line Decision and drops an existing prefix", () => {
  assert.equal(formatTakeaway("do the thing", "decision"), "Decision: do the thing");
  assert.equal(formatTakeaway("Decision: do the thing", "decision"), "Decision: do the thing");
  assert.equal(formatTakeaway("DECISION:do the thing", "decision"), "Decision: do the thing");
  assert.equal(formatTakeaway("  decision :   do\n  the   thing ", "decision"), "Decision: do the thing");
  assert.equal(formatTakeaway("", "decision"), "");
  assert.equal(formatTakeaway("   ", "plain"), "");
  assert.equal(formatTakeaway(null, "quote"), "");
});
