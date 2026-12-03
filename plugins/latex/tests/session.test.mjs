import { test } from "node:test";
import assert from "node:assert/strict";
import { pickerEntries, previewLines, sessionMarkdown, sessionTimeline, windowRange } from "../src/messages.js";

test("session export retains inputs and final replies only, in order", () => {
  const messages = [
    { type: "user", text: "First question" },
    { type: "assistant", finish: "tool-calls", content: [{ type: "text", text: "Working on it" }, { type: "tool", text: "tool output" }] },
    { type: "assistant", finish: "stop", content: [{ type: "reasoning", text: "secret thought" }, { type: "text", text: "First answer: $x^2$" }] },
    { type: "idle", outcome: "succeeded" },
    { type: "synthetic", text: "injected message" },
    { role: "user", parts: [{ type: "text", text: "hidden injection", synthetic: true }] },
    { type: "user", text: "Second question" },
    { type: "assistant", finish: "stop", content: [{ type: "text", channel: "commentary", text: "status" }, { type: "text", text: "Second answer" }, { type: "text", synthetic: true, text: "hidden" }] },
    { type: "idle", outcome: "succeeded" },
    { type: "user", text: "Unfinished question" },
    { type: "assistant", content: [{ type: "text", text: "unfinished" }] },
  ];
  assert.equal(sessionMarkdown(messages), "## User\n\nFirst question\n\n## Assistant\n\nFirst answer: $x^2$\n\n## User\n\nSecond question\n\n## Assistant\n\nSecond answer\n\n## User\n\nUnfinished question");
});

test("failed, interrupted and tool steps do not become verdicts", () => {
  assert.equal(sessionMarkdown([
    { type: "user", text: "one" },
    { type: "assistant", finish: "stop", content: [{ type: "text", text: "partial" }] },
    { type: "assistant", finish: "tool-calls", content: [{ type: "text", text: "progress" }] },
    { type: "idle", outcome: "failed" },
    { type: "user", text: "two" },
    { type: "assistant", finish: "stop", content: [{ type: "text", text: "also partial" }] },
    { type: "idle", outcome: "interrupted" },
  ]), "## User\n\none\n\n## User\n\ntwo");
});

test("picker offers the whole session first, then recent assistant texts newest first", () => {
  const messages = [
    { id: "u1", type: "user", text: "question" },
    { id: "a1", type: "assistant", finish: "tool-calls", content: [{ type: "text", text: "progress note" }] },
    { id: "a2", type: "assistant", finish: "stop", content: [{ type: "reasoning", text: "thought" }, { type: "text", text: "first final" }] },
    { id: "a3", type: "assistant", finish: "stop", text: "second final" },
  ];
  assert.deepEqual(pickerEntries(messages, 20).map((entry) => entry.text), [
    "Whole session (all user inputs and final answers)",
    "second final",
    "first final",
    "progress note",
  ]);
  const limited = pickerEntries(messages, 2);
  assert.equal(limited.length, 3);
  assert.equal(limited[0].wholeSession, true);
  assert.deepEqual(limited.slice(1).map((entry) => entry.id), ["a3", "a2"]);
  assert.equal(pickerEntries([], 20).length, 1, "the whole-session entry survives an empty session");
  assert.equal(pickerEntries(messages, 0).length, 1, "a zero limit hides only the replies");
});

test("preview lines collapse whitespace, wrap and pad", () => {
  assert.deepEqual(previewLines("  alpha   beta \n gamma  delta ", 12, 2), ["alpha beta", "gamma delta"]);
  assert.deepEqual(previewLines("short", 20, 2), ["short", ""]);
  assert.deepEqual(previewLines("one two three four", 8, 1), ["one two\u2026"]);
  assert.deepEqual(previewLines("abcdefghij", 4, 1), ["abc\u2026"]);
  assert.deepEqual(previewLines("", 40, 2), ["", ""]);
});

test("wide characters wrap by display width", () => {
  assert.deepEqual(previewLines("漢字漢字漢字", 6, 1), ["漢字\u2026"]);
  assert.deepEqual(previewLines("ab 漢字cd", 6, 2), ["ab", "漢字cd"]);
  assert.deepEqual(previewLines("😀😀😀", 4, 1), ["😀\u2026"]);
});

test("emoji-presentation symbols are wide", () => {
  assert.deepEqual(previewLines("☕".repeat(5), 8, 2), ["☕☕☕☕", "☕"]);
  assert.deepEqual(previewLines("✅".repeat(5), 8, 2), ["✅✅✅✅", "✅"]);
});

test("grapheme clusters keep emoji intact", () => {
  assert.deepEqual(previewLines("⌚".repeat(5), 8, 2), ["⌚⌚⌚⌚", "⌚"]);
  assert.deepEqual(previewLines("1️⃣".repeat(5), 6, 2), ["1️⃣1️⃣1️⃣", "1️⃣1️⃣"]);
  assert.deepEqual(previewLines("🇺🇸".repeat(3), 4, 2), ["🇺🇸🇺🇸", "🇺🇸"]);
  assert.deepEqual(previewLines("👨‍👩‍👧‍👦".repeat(3), 4, 2), ["👨‍👩‍👧‍👦👨‍👩‍👧‍👦", "👨‍👩‍👧‍👦"]);
});

test("Devanagari conjuncts and vowel signs use code-point widths", () => {
  const conjunct = "\u0915\u094d\u0937";
  assert.deepEqual(previewLines(conjunct.repeat(5), 8, 2), [conjunct.repeat(4), conjunct]);
  assert.deepEqual(previewLines("\u0915\u093e".repeat(8), 8, 2), ["\u0915\u093e".repeat(8), ""]);
});

test("decomposed Hangul jamo measure two cells", () => {
  const hangul = "\u1100\u1161\u11a8";
  assert.deepEqual(previewLines(hangul.repeat(5), 8, 2), [hangul.repeat(4), hangul]);
});

test("standalone zero-width clusters occupy one cell", () => {
  const jamo = "\u1161\u11a8";
  assert.deepEqual(previewLines(jamo.repeat(21), 20, 2), [jamo.repeat(20), jamo]);
  const zwsp = "\u200b";
  const lines = previewLines(zwsp.repeat(30), 8, 2);
  assert.equal(lines.length, 2);
  assert.equal(lines[1], "");
  assert.equal(lines[0].split(zwsp).join(""), "", "default-ignorable text has no visible cells");
});

test("window range keeps the selection visible", () => {
  assert.deepEqual(windowRange(0, 3, 8), { start: 0, end: 3 });
  assert.deepEqual(windowRange(8, 21, 8), { start: 1, end: 9 });
  assert.deepEqual(windowRange(19, 21, 8), { start: 12, end: 20 });
  assert.deepEqual(windowRange(20, 21, 8), { start: 13, end: 21 });
  assert.deepEqual(windowRange(-5, 21, 8), { start: 0, end: 8 });
  assert.deepEqual(windowRange(99, 21, 8), { start: 13, end: 21 });
  assert.deepEqual(windowRange(0, 0, 8), { start: 0, end: 0 });
  assert.deepEqual(windowRange(2, 5, 0), { start: 0, end: 0 });
});

test("reads every history page in ascending order", async () => {
  const calls = [];
  const client = { message: { async list(input) {
    calls.push(input);
    return input.cursor ? { data: [{ type: "user", text: "new" }], cursor: { next: null } }
      : { data: [{ type: "user", text: "old" }], cursor: { next: "next-page" } };
  } } };
  assert.deepEqual((await sessionTimeline(client, "ses_test")).map((m) => m.text), ["old", "new"]);
  assert.deepEqual(calls, [{ sessionID: "ses_test", order: "asc" }, { sessionID: "ses_test", cursor: "next-page" }]);
});

test("refuses incomplete, invalid or looping history", async () => {
  await assert.rejects(sessionTimeline({}, "ses_test"), /unavailable/);
  await assert.rejects(sessionTimeline({ message: { list: async () => ({ data: [] }) } }, "ses_test"), /invalid/);
  await assert.rejects(sessionTimeline({ message: { list: async () => ({ data: [], cursor: { next: "same" } }) } }, "ses_test"), /repeated/);
  let n = 0;
  await assert.rejects(sessionTimeline({ message: { list: async () => {
    if (++n === 2) throw new Error("network error");
    return { data: [], cursor: { next: "next" } };
  } } }, "ses_test"), /network error/);
});
