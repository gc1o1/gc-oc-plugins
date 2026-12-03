import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clipText,
  oneLine,
  parseSourceRefs,
  shortDigest,
  stripAnsi,
  titleFromQuestion,
  utf8Bytes,
} from "../core/text.js";

test("stripAnsi removes CSI, OSC and lone escapes but keeps prose whitespace", () => {
  const input = "\u001b[31mred\u001b[0m \u001b[1;32mgreen\u001b[0m";
  assert.equal(stripAnsi(input), "red green");

  const link = "See \u001b]8;;https://example.test\u0007the page\u001b]8;;\u0007 now";
  assert.equal(stripAnsi(link), "See the page now");

  const oscSt = "\u001b]0;title\u001b\\body";
  assert.equal(stripAnsi(oscSt), "body");

  assert.equal(stripAnsi("keep\n\tcode  indentation"), "keep\n\tcode  indentation");
  assert.equal(stripAnsi("bell\u0007"), "bell");
  assert.equal(stripAnsi(42), "");
});

test("utf8Bytes measures UTF-8, not UTF-16", () => {
  assert.equal(utf8Bytes("abc"), 3);
  assert.equal(utf8Bytes("é"), 2);
  assert.equal(utf8Bytes("😀"), 4);
  assert.equal(utf8Bytes(""), 0);
});

test("clipText leaves a fitting string untouched", () => {
  const result = clipText("short", 10);
  assert.deepEqual(result, { text: "short", clipped: false, bytes: 5 });
});

test("clipText is byte-accurate, head+tail, and includes the marker", () => {
  const source = "HEAD" + "a".repeat(200) + "TAIL";
  const result = clipText(source, 40);
  assert.equal(result.clipped, true);
  assert.ok(result.bytes <= 40, `bytes ${result.bytes}`);
  assert.ok(result.text.startsWith("HEAD"));
  assert.ok(result.text.endsWith("TAIL"));
  assert.ok(result.text.includes("\n…\n"));
  assert.equal(utf8Bytes(result.text), result.bytes);
});

test("clipText never splits multibyte glyphs or surrogate pairs", () => {
  for (const source of ["é".repeat(200), "😀".repeat(100), "aé😀".repeat(100)]) {
    for (const limit of [8, 9, 10, 15, 21, 64, 101]) {
      const result = clipText(source, limit);
      assert.ok(result.bytes <= limit, `${limit} produced ${result.bytes}`);
      assert.equal(Buffer.from(result.text, "utf8").toString("utf8"), result.text);
      assert.ok(!result.text.includes("\uFFFD"), "replacement character");
      assert.ok(Array.from(result.text).every((char) => char.codePointAt(0) !== 0xfffd));
    }
  }
});

test("clipText keeps its contract when the marker itself exceeds the budget", () => {
  const result = clipText("abcdef", 2);
  assert.equal(result.clipped, true);
  assert.ok(result.bytes <= 2);
  assert.equal(utf8Bytes(result.text), result.bytes);
});

test("shortDigest is a deterministic sha256 prefix", () => {
  assert.equal(shortDigest("hello"), "2cf24dba5fb0a30e");
  assert.equal(shortDigest("hello").length, 16);
  assert.equal(shortDigest("hello", 8), "2cf24dba");
  assert.notEqual(shortDigest("hello"), shortDigest("hello!"));
});

test("oneLine and titleFromQuestion collapse and truncate deterministically", () => {
  assert.equal(oneLine("  a\n\n b\tc  "), "a b c");
  assert.equal(titleFromQuestion("First line\nsecond line"), "First line");
  assert.equal(titleFromQuestion("A".repeat(100), 10).length, 10);
  assert.ok(titleFromQuestion("A".repeat(100), 10).endsWith("…"));

  const emoji = titleFromQuestion("😀".repeat(10), 5);
  assert.equal(Array.from(emoji).length, 5);
  assert.equal(Array.from(emoji).filter((char) => char === "😀").length, 4);
});

test("parseSourceRefs finds prose citations with exact offsets", () => {
  const text = "First [1], second [2] and [12].";
  const refs = parseSourceRefs(text);
  assert.deepEqual(
    refs.map(({ index, label }) => ({ index, label })),
    [
      { index: 1, label: "[1]" },
      { index: 2, label: "[2]" },
      { index: 12, label: "[12]" },
    ],
  );
  for (const ref of refs) {
    assert.equal(text.slice(ref.start, ref.end), ref.label);
    assert.equal(ref.end - ref.start, ref.label.length);
  }
});

test("parseSourceRefs ignores fenced code blocks", () => {
  const text = "before [1]\n```js\nconst x = [2];\n```\nafter [3]\n~~~\n[4]\n~~~\nend";
  const refs = parseSourceRefs(text);
  assert.deepEqual(refs.map((ref) => ref.index), [1, 3]);

  const unterminated = "text [1]\n```\nstill code [2]";
  assert.deepEqual(parseSourceRefs(unterminated).map((ref) => ref.index), [1]);
});

test("parseSourceRefs ignores single and multi-backtick inline spans", () => {
  const text = "`[1]` then [2] and ``[3]`` then [4]";
  assert.deepEqual(parseSourceRefs(text).map((ref) => ref.index), [2, 4]);
});

test("parseSourceRefs ignores Markdown links and reference-style brackets", () => {
  const text = "[1](https://example.test) [2][label] [3] [4]";
  assert.deepEqual(parseSourceRefs(text).map((ref) => ref.index), [3, 4]);
});

test("parseSourceRefs tolerates malformed brackets without throwing", () => {
  assert.doesNotThrow(() => parseSourceRefs("[[1] [x] ]2[ [99999999999999999999] `"));
  assert.deepEqual(parseSourceRefs("").length, 0);
  assert.deepEqual(parseSourceRefs(123).length, 0);
});
