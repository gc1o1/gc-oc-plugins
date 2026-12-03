import { test } from "node:test";
import assert from "node:assert/strict";
import { ansiSegments, shellSegments } from "../src/shell-color.mjs";

test("keywords, commands, and arguments get distinct classes", () => {
  const [line] = shellSegments("if grep -q 'x y' file; then echo $HOME; fi");
  assert.deepEqual(line, [
    { text: "if", cls: "keyword" },
    { text: " grep -q ", cls: "plain" },
    { text: "'x y'", cls: "string" },
    { text: " file", cls: "plain" },
    { text: ";", cls: "operator" },
    { text: " ", cls: "plain" },
    { text: "then", cls: "keyword" },
    { text: " echo ", cls: "plain" },
    { text: "$HOME", cls: "variable" },
    { text: ";", cls: "operator" },
    { text: " ", cls: "plain" },
    { text: "fi", cls: "keyword" },
  ]);
});

test("words after operators are commands", () => {
  const [line] = shellSegments("a || b && c");
  assert.deepEqual(line, [
    { text: "a", cls: "command" },
    { text: " ", cls: "plain" },
    { text: "||", cls: "operator" },
    { text: " ", cls: "plain" },
    { text: "b", cls: "command" },
    { text: " ", cls: "plain" },
    { text: "&&", cls: "operator" },
    { text: " ", cls: "plain" },
    { text: "c", cls: "command" },
  ]);
});

test("comments run to end of line; # inside a string is not a comment", () => {
  const [line] = shellSegments('echo "#x" # note');
  assert.deepEqual(line, [
    { text: "echo", cls: "command" },
    { text: " ", cls: "plain" },
    { text: '"#x"', cls: "string" },
    { text: " ", cls: "plain" },
    { text: "# note", cls: "comment" },
  ]);
});

test("strings continue across lines", () => {
  const lines = shellSegments('echo "a\nb"');
  assert.deepEqual(lines, [
    [
      { text: "echo", cls: "command" },
      { text: " ", cls: "plain" },
      { text: '"a', cls: "string" },
    ],
    [{ text: 'b"', cls: "string" }],
  ]);
});

test("heredoc bodies stay plain and end at the tag", () => {
  const lines = shellSegments("cat <<EOF\nraw $stuff\nEOF\necho done");
  assert.deepEqual(lines, [
    [
      { text: "cat", cls: "command" },
      { text: " ", cls: "plain" },
      { text: "<<EOF", cls: "operator" },
    ],
    [{ text: "raw $stuff", cls: "plain" }],
    [{ text: "EOF", cls: "plain" }],
    [
      { text: "echo", cls: "command" },
      { text: " done", cls: "plain" },
    ],
  ]);
});

test("variables cover $name, ${...}, and $(...)", () => {
  const [line] = shellSegments("echo ${HOME:-x} $(ls -l)");
  assert.deepEqual(line, [
    { text: "echo", cls: "command" },
    { text: " ", cls: "plain" },
    { text: "${HOME:-x}", cls: "variable" },
    { text: " ", cls: "plain" },
    { text: "$(ls -l)", cls: "variable" },
  ]);
});

test("empty lines produce no segments", () => {
  assert.deepEqual(shellSegments("a\n\nb"), [
    [{ text: "a", cls: "command" }],
    [],
    [{ text: "b", cls: "command" }],
  ]);
});

test("ansiSegments keeps SGR colors and strips the escapes", () => {
  assert.deepEqual(ansiSegments("\u001b[31mred\u001b[0m plain"), [
    [
      { text: "red", cls: "ansi-red" },
      { text: " plain", cls: "plain" },
    ],
  ]);
  assert.deepEqual(ansiSegments("\u001b[32ma\u001b[m b"), [
    [
      { text: "a", cls: "ansi-green" },
      { text: " b", cls: "plain" },
    ],
  ]);
});

test("ansiSegments carries style across lines and drops other escapes", () => {
  assert.deepEqual(ansiSegments("\u001b[1;36mone\r\ntwo\u001b[39m\n3"), [
    [{ text: "one", cls: "ansi-cyan" }],
    [{ text: "two", cls: "ansi-cyan" }],
    [{ text: "3", cls: "plain" }],
  ]);
  assert.deepEqual(ansiSegments("\u001b]0;title\u0007x\u001b[2Ky"), [
    [{ text: "xy", cls: "plain" }],
  ]);
  assert.deepEqual(ansiSegments("plain"), [[{ text: "plain", cls: "plain" }]]);
});

test("ansiSegments stays linear across heavy escape traffic", () => {
  const text = "\u001b[31mred\u001b[0m ".repeat(20_000); // 40k escapes in one line
  const started = Date.now();
  const rows = ansiSegments(text);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000, `ansiSegments took ${elapsed}ms (must stay linear)`);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0][0], { text: "red", cls: "ansi-red" });
  assert.deepEqual(rows[0][rows[0].length - 1], { text: " ", cls: "plain" });
});
