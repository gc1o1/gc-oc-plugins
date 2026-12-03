import test from "node:test";
import assert from "node:assert/strict";
import { clearMarks, isMarked, markedNames, markedSummary, pruneMarks, toggleMark } from "../marks.js";

test("toggle marks then unmarks a name and never mutates the input", () => {
  const empty = new Set();
  const marked = toggleMark(empty, "alpha");
  assert.deepEqual([...marked], ["alpha"]);
  assert.deepEqual([...empty], []);
  assert.notStrictEqual(marked, empty);

  const unmarked = toggleMark(marked, "alpha");
  assert.deepEqual([...unmarked], []);
  assert.deepEqual([...marked], ["alpha"]);
  assert.notStrictEqual(unmarked, marked);
});

test("toggling twice is idempotent and keeps other marks", () => {
  let marked = new Set(["beta"]);
  marked = toggleMark(marked, "alpha");
  marked = toggleMark(marked, "alpha");
  assert.deepEqual([...marked], ["beta"]);
  assert.equal(marked.size, 1);
});

test("toggle ignores blank and missing names", () => {
  const marked = new Set(["alpha"]);
  for (const name of ["", null, undefined]) {
    const next = toggleMark(marked, name);
    assert.deepEqual([...next], ["alpha"]);
    assert.notStrictEqual(next, marked);
  }
  assert.equal(isMarked(marked, "alpha"), true);
  assert.equal(isMarked(marked, "beta"), false);
  assert.equal(isMarked(marked, ""), false);
});

test("prune drops vanished names and keeps the rest in order", () => {
  const marked = new Set(["one", "gone", "three", "also-gone"]);
  const pruned = pruneMarks(marked, [{ name: "three" }, { name: "one" }, { name: "two" }]);
  assert.deepEqual([...pruned], ["one", "three"]);
  assert.deepEqual([...marked], ["one", "gone", "three", "also-gone"]);
  assert.notStrictEqual(pruned, marked);
});

test("prune accepts plain name strings and an empty rows list", () => {
  assert.deepEqual([...pruneMarks(new Set(["a", "b"]), ["b", "c"])], ["b"]);
  assert.deepEqual([...pruneMarks(new Set(["a"]), [])], []);
  assert.deepEqual([...pruneMarks(new Set(), [{ name: "a" }])], []);
});

test("clear returns a fresh empty set", () => {
  const marked = new Set(["a", "b"]);
  const cleared = clearMarks();
  assert.equal(cleared.size, 0);
  assert.notStrictEqual(cleared, marked);
  assert.deepEqual([...marked], ["a", "b"]);
});

test("markedNames follows insertion order or the visible row order", () => {
  const marked = new Set(["three", "one", "two"]);
  assert.deepEqual(markedNames(marked), ["three", "one", "two"]);
  assert.deepEqual(
    markedNames(marked, [{ name: "one" }, { name: "two" }, { name: "three" }, { name: "four" }]),
    ["one", "two", "three"],
  );
  assert.deepEqual(markedNames(new Set()), []);
});

test("markedSummary quotes names and caps the dialog list", () => {
  assert.equal(markedSummary(["alpha"]), '"alpha"');
  assert.equal(markedSummary(["a", "b", "c"]), '"a", "b", "c"');
  assert.equal(
    markedSummary(["a", "b", "c", "d", "e", "f", "g", "h"]),
    '"a", "b", "c", "d", "e", "f" +2 more',
  );
  assert.equal(markedSummary([], 6), "");
});
