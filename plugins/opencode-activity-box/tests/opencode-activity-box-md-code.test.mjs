import { test } from "node:test";
import assert from "node:assert/strict";
import { codeBlockCopyText, splitCodeRuns } from "../src/md-code.mjs";
import { SECTION_MAX_ROWS, cellWidth, sectionLines } from "../src/activity-items.mjs";

test("splitCodeRuns alternates text and code parts", () => {
  assert.deepEqual(splitCodeRuns("t1\n```py\ncode\n```\nt2"), [
    { text: "t1" },
    { code: ["code"], lang: "py", open: "```py", close: "```" },
    { text: "t2" },
  ]);
  assert.deepEqual(splitCodeRuns("plain"), [{ text: "plain" }]);
  assert.deepEqual(splitCodeRuns(""), [{ text: "" }]);
});

test("splitCodeRuns handles tilde fences and long closers", () => {
  assert.deepEqual(splitCodeRuns("~~~\nx\n~~~"), [
    { code: ["x"], lang: "", open: "~~~", close: "~~~" },
  ]);
  // The closing fence must be at least as long as the opener.
  assert.deepEqual(splitCodeRuns("````\nx\n```\ny\n````"), [
    { code: ["x", "```", "y"], lang: "", open: "````", close: "````" },
  ]);
});

test("splitCodeRuns treats fence lookalikes as content", () => {
  // A closer with an info string does not close the block...
  assert.deepEqual(splitCodeRuns("```\nx\n``` still open\n```\n"), [
    { code: ["x", "``` still open"], lang: "", open: "```", close: "```" },
    { text: "" },
  ]);
  // ...a 4-space-indented fence is an indented code block (content)...
  assert.deepEqual(splitCodeRuns("    ```\nx"), [{ text: "    ```\nx" }]);
  // ...and a backtick opener whose info string has backticks is not a fence.
  assert.deepEqual(splitCodeRuns("``` a`b\nc"), [{ text: "``` a`b\nc" }]);
});

test("splitCodeRuns keeps an unclosed block to the end of the body", () => {
  assert.deepEqual(splitCodeRuns("t\n```\nx"), [
    { text: "t" },
    { code: ["x"], lang: "", open: "```", close: null },
  ]);
});

test("codeBlockCopyText joins the content verbatim without fences", () => {
  assert.equal(codeBlockCopyText(["a = 1", "  b(2)", ""]), "a = 1\n  b(2)\n");
  assert.equal(codeBlockCopyText([]), "");
});

test("sectionLines renders a fenced block with its fences and an inline [cp] chip", () => {
  const rows = sectionLines(
    [{ label: "thinking", text: "```py\nx = 1\n```" }],
    40,
  );
  assert.deepEqual(rows, [
    { text: "thinking:", role: "label", label: "thinking" },
    { text: "```py", role: "body", label: "thinking" },
    { text: "x = 1", role: "body", label: "thinking" },
    {
      text: "``` [cp]",
      role: "body",
      label: "thinking",
      copyChip: { text: "[cp]", copy: "x = 1" },
    },
  ]);
  // The chip lives on the closing fence row; no separate [cp] row.
  assert.equal(rows.filter((r) => r.role === "table-btn").length, 0);
});

test("sectionLines keeps an unterminated block's [cp] row after the content", () => {
  const rows = sectionLines([{ label: "thinking", text: "```py\nx = 1" }], 40);
  assert.deepEqual(rows, [
    { text: "thinking:", role: "label", label: "thinking" },
    { text: "```py", role: "body", label: "thinking" },
    { text: "x = 1", role: "body", label: "thinking" },
    { text: "[cp]", role: "table-btn", label: "thinking", copy: "x = 1" },
  ]);
  assert.equal(rows.some((r) => r.copyChip), false);
});

test("sectionLines falls back to a separate [cp] row when the chip cannot fit", () => {
  const rows = sectionLines([{ label: "x", text: "```py\nabcdef\n```" }], 5);
  // Nothing overflows the five-column body...
  assert.ok(rows.every((r) => cellWidth(r.text) <= 5));
  // ...and the copy control is still there, as the separate row.
  const controls = rows.filter((r) => r.role === "table-btn" || r.copyChip);
  assert.equal(controls.length, 1);
  assert.equal(controls[0].text, "[cp]");
  assert.equal(controls[0].role, "table-btn");
  assert.equal(controls[0].copy, "abcdef");
});

test("sectionLines keeps the copy control of a block past the row cap", () => {
  const code = Array.from({ length: SECTION_MAX_ROWS + 10 }, (_, i) => `line ${i}`);
  const rows = sectionLines([{ label: "x", text: `\`\`\`\n${code.join("\n")}\n\`\`\`` }], 40);
  // The cap drops the closing fence (and the inline chip with it), but the
  // separate [cp] row still follows the truncation note.
  assert.ok(rows.some((r) => r.role === "diff-note"));
  const controls = rows.filter((r) => r.role === "table-btn" || r.copyChip);
  assert.equal(controls.length, 1);
  assert.equal(controls[0].text, "[cp]");
  assert.equal(controls[0].role, "table-btn");
  assert.equal(controls[0].copy, code.join("\n"));
});

test("sectionLines keeps table-like rows inside a fence as body text", () => {
  const rows = sectionLines(
    [{ label: "output", text: "```\n| a | b |\n| - | - |\n1 | 2\n```" }],
    40,
  );
  assert.deepEqual(rows.map((r) => r.role), [
    "label", "body", "body", "body", "body", "body",
  ]);
  assert.deepEqual(rows.map((r) => r.text), [
    "output:", "```", "| a | b |", "| - | - |", "1 | 2", "``` [cp]",
  ]);
  assert.deepEqual(rows[rows.length - 1].copyChip, {
    text: "[cp]",
    copy: "| a | b |\n| - | - |\n1 | 2",
  });
});

test("sectionLines keeps the table [cp] row and the code block's inline chip apart", () => {
  const rows = sectionLines(
    [{ label: "thinking", text: "| a |\n| - |\n| 1 |\n\n```\nc\n```" }],
    40,
  );
  assert.deepEqual(rows.map((r) => r.role), [
    "label",
    "table-head", "table-sep", "table-row", "table-btn",
    "body",
    "body", "body", "body",
  ]);
  // Tables keep their own [cp] row; the code block's chip rides its closer.
  assert.deepEqual(
    rows.filter((r) => r.role === "table-btn").map((r) => r.copy),
    ["| a |\n| :- |\n| 1 |"],
  );
  assert.deepEqual(rows[rows.length - 1].copyChip, { text: "[cp]", copy: "c" });
});

test("sectionLines wraps long code-block lines to the width", () => {
  const rows = sectionLines(
    [{ label: "thinking", text: "```\nabcdefghij\n```" }],
    8,
  );
  assert.deepEqual(rows.map((r) => r.text), [
    "thinking:", "```", "abcdefgh", "ij", "``` [cp]",
  ]);
  assert.equal(rows[rows.length - 1].copyChip.copy, "abcdefghij");
});
