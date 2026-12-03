import { test } from "node:test";
import assert from "node:assert/strict";
import {
  alignTable,
  displayWidth,
  fitTableLines,
  isTableSeparator,
  splitTableCells,
  splitTableRuns,
  tableCopyText,
} from "../src/md-table.mjs";
import { sectionLines } from "../src/activity-items.mjs";

const TABLE_A = ["| ab | c |", "| ---- | - |", "| defgh | ij |"];

test("splitTableCells drops the outer pipes and trims", () => {
  assert.deepEqual(splitTableCells("| ab | c |"), ["ab", "c"]);
  assert.deepEqual(splitTableCells("x | y"), ["x", "y"]);
});

test("isTableSeparator recognizes dash rows only", () => {
  assert.equal(isTableSeparator("|---|---|"), true);
  assert.equal(isTableSeparator("| :--- | ---: |"), true);
  assert.equal(isTableSeparator("| a | b |"), false);
  assert.equal(isTableSeparator("no pipes - here"), false);
});

test("alignTable space-aligns columns and rebuilds the separator", () => {
  assert.deepEqual(alignTable(TABLE_A), [
    "| ab    | c  |",
    "| :---- | :- |",
    "| defgh | ij |",
  ]);
});

test("alignTable preserves per-column alignment marks", () => {
  assert.deepEqual(alignTable(["| a | b | c |", "| :- | -: | :-: |", "| 1 | 2 | 3 |"]), [
    "| a  | b  | c   |",
    "| :- | -: | :-: |",
    "| 1  | 2  | 3   |",
  ]);
});

test("alignTable rejects blocks that are not tables", () => {
  assert.equal(alignTable(["| a | b |", "| c | d |"]), null); // no separator
  assert.equal(alignTable(["| a | b |"]), null); // too short
  assert.equal(alignTable(["plain", "| --- | --- |"]), null); // no leading pipe
});

test("fitTableLines leaves a fitting table unchanged", () => {
  const aligned = alignTable(["| a | bb |", "| - | -- |", "| 1 | 22 |"]);
  assert.equal(fitTableLines(aligned, 80), aligned);
});

test("fitTableLines shrinks columns and wraps cells to the width", () => {
  // Width 12: column targets shrink to 3+2 and `defgh` wraps across rows.
  assert.deepEqual(fitTableLines(alignTable(TABLE_A), 12), [
    "| ab  | c  |",
    "| :-- | :- |",
    "| def | ij |",
    "| gh  |    |",
  ]);
  for (const line of fitTableLines(alignTable(TABLE_A), 12)) {
    assert.ok(displayWidth(line) <= 12, `row too wide: ${JSON.stringify(line)}`);
  }
});

test("fitTableLines caps wrapped rows at 8 and truncates with …", () => {
  const aligned = alignTable(["| a | bb |", "| - | -- |", "| c | abcdefghijklmnopqrst |"]);
  const rows = fitTableLines(aligned, 10);
  assert.deepEqual(rows, [
    "| a | bb |",
    "| :- | :- |",
    "| c | ab |",
    "|   | cd |",
    "|   | ef |",
    "|   | gh |",
    "|   | ij |",
    "|   | kl |",
    "|   | mn |",
    "|   | o… |",
  ]);
  // 1 header + 1 separator + 8 wrapped rows: the cap held.
  assert.equal(rows.length, 10);
  assert.ok(rows[rows.length - 1].includes("…"));
});

test("splitTableRuns alternates text and table parts", () => {
  assert.deepEqual(splitTableRuns("t1\n| a |\nt2"), [
    { text: "t1" },
    { table: ["| a |"] },
    { text: "t2" },
  ]);
  assert.deepEqual(splitTableRuns("plain"), [{ text: "plain" }]);
  assert.deepEqual(splitTableRuns(""), [{ text: "" }]);
});

test("tableCopyText keeps the full aligned table without trailing spaces", () => {
  assert.equal(
    tableCopyText(alignTable(TABLE_A)),
    "| ab    | c  |\n| :---- | :- |\n| defgh | ij |",
  );
});

test("sectionLines renders tables in thoughts with a [cp] copy row", () => {
  const rows = sectionLines(
    [{ label: "thinking", text: "intro\n\n| a | bb |\n| - | -- |\n| 1 | 22 |\n\noutro" }],
    40,
  );
  assert.deepEqual(rows, [
    { text: "thinking:", role: "label", label: "thinking" },
    { text: "intro", role: "body", label: "thinking" },
    { text: "", role: "body", label: "thinking" },
    { text: "| a | bb |", role: "table-head", label: "thinking" },
    { text: "| :- | :- |", role: "table-sep", label: "thinking" },
    { text: "| 1 | 22 |", role: "table-row", label: "thinking" },
    {
      text: "[cp]",
      role: "table-btn",
      label: "thinking",
      copy: "| a | bb |\n| :- | :- |\n| 1 | 22 |",
    },
    { text: "", role: "body", label: "thinking" },
    { text: "outro", role: "body", label: "thinking" },
  ]);
});

test("sectionLines renders tables in output sections too", () => {
  const rows = sectionLines(
    [{ label: "output", text: "| h1 | h2 |\n| -- | -- |\n| v1 | v2 |" }],
    40,
  );
  assert.deepEqual(
    rows.map((r) => r.role),
    ["label", "table-head", "table-sep", "table-row", "table-btn"],
  );
  assert.equal(rows[rows.length - 1].copy, "| h1 | h2 |\n| :- | :- |\n| v1 | v2 |");
});

test("sectionLines keeps pipe runs without a separator as plain body text", () => {
  const rows = sectionLines(
    [{ label: "thinking", text: "| a | b |\n| c | d |" }],
    40,
  );
  assert.deepEqual(rows.map((r) => r.role), ["label", "body", "body"]);
  assert.equal(rows[1].text, "| a | b |");
});
