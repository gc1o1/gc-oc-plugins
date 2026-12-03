import { test } from "node:test";
import assert from "node:assert/strict";
import {
  codeSegments,
  genericSegments,
  heredocLang,
  interpreterLang,
  LANG_SPECS,
  pythonSegments,
  sniffLang,
} from "../src/lang-color.mjs";
import { shellSegments } from "../src/shell-color.mjs";

test("pythonSegments colors keywords, def names, strings, comments, numbers", () => {
  const [line] = pythonSegments("def fetch(x) -> int:  # grab");
  assert.deepEqual(line, [
    { text: "def", cls: "keyword" },
    { text: " ", cls: "plain" },
    { text: "fetch", cls: "command" },
    { text: "(x) ", cls: "plain" },
    { text: "->", cls: "operator" },
    { text: " int:  ", cls: "plain" },
    { text: "# grab", cls: "comment" },
  ]);
});

test("pythonSegments carries triple-quoted strings across lines", () => {
  const rows = pythonSegments('s = """a\nb"""\ny = 1');
  assert.deepEqual(rows, [
    [
      { text: "s ", cls: "plain" },
      { text: "=", cls: "operator" },
      { text: " ", cls: "plain" },
      { text: '"""a', cls: "string" },
    ],
    [{ text: 'b"""', cls: "string" }],
    [
      { text: "y ", cls: "plain" },
      { text: "=", cls: "operator" },
      { text: " ", cls: "plain" },
      { text: "1", cls: "variable" },
    ],
  ]);
});

test("pythonSegments colors f-string interpolation as variable", () => {
  const [line] = pythonSegments('f"a{x}b"');
  assert.deepEqual(line, [
    { text: 'f"a', cls: "string" },
    { text: "{x}", cls: "variable" },
    { text: 'b"', cls: "string" },
  ]);
});

test("pythonSegments colors decorators and def/class names", () => {
  const [decorator] = pythonSegments('@app.route("/x")');
  assert.deepEqual(decorator, [
    { text: "@app.route", cls: "variable" },
    { text: "(", cls: "plain" },
    { text: '"/x"', cls: "string" },
    { text: ")", cls: "plain" },
  ]);
  const [cls] = pythonSegments("class Thing(Base):");
  assert.deepEqual(cls, [
    { text: "class", cls: "keyword" },
    { text: " ", cls: "plain" },
    { text: "Thing", cls: "command" },
    { text: "(Base):", cls: "plain" },
  ]);
});

test("genericSegments colors JSON keys, values, and literals", () => {
  const [line] = genericSegments('{"a": 1}', LANG_SPECS.json);
  assert.deepEqual(line, [
    { text: "{", cls: "plain" },
    { text: '"a"', cls: "variable" },
    { text: ": ", cls: "plain" },
    { text: "1", cls: "variable" },
    { text: "}", cls: "plain" },
  ]);
});

test("genericSegments colors SQL keywords case-insensitively", () => {
  const [line] = genericSegments("SELECT a FROM t", LANG_SPECS.sql);
  assert.deepEqual(line, [
    { text: "SELECT", cls: "keyword" },
    { text: " a ", cls: "plain" },
    { text: "FROM", cls: "keyword" },
    { text: " t", cls: "plain" },
  ]);
});

test("genericSegments colors template-literal interpolation", () => {
  const [line] = genericSegments("console.log(`a${x}b`)", LANG_SPECS.javascript);
  assert.deepEqual(line, [
    { text: "console.log(", cls: "plain" },
    { text: "`a", cls: "string" },
    { text: "${x}", cls: "variable" },
    { text: "b`", cls: "string" },
    { text: ")", cls: "plain" },
  ]);
});

test("sniffLang recognizes bodies and shebangs", () => {
  assert.equal(sniffLang("import os\nprint(1)"), "python");
  assert.equal(sniffLang("#!/usr/bin/env python3\nx = 1"), "python");
  assert.equal(sniffLang('{"a": 1}'), "json");
  assert.equal(sniffLang("select a from t"), "sql");
  assert.equal(sniffLang("const x = 1"), "javascript");
  assert.equal(sniffLang("raw $stuff"), null);
});

test("interpreterLang and heredocLang recognize interpreter words and tags", () => {
  assert.equal(interpreterLang("python3"), "python");
  assert.equal(interpreterLang("/usr/bin/python3.11"), "python");
  assert.equal(interpreterLang("node"), "javascript");
  assert.equal(interpreterLang("bash"), "shell");
  assert.equal(interpreterLang("grep"), null);
  assert.equal(heredocLang("PY", "cat <<PY"), "python");
  assert.equal(heredocLang("EOF", "env FOO=1 python3 - <<'EOF'"), "python");
  assert.equal(heredocLang("EOF", "cat <<EOF"), null);
});

test("heredoc bodies with a known interpreter are language-colored", () => {
  const rows = shellSegments(
    "python3 - <<EOF\nimport os\ndef f(x):\n    return x + 1\nEOF\necho done",
  );
  assert.deepEqual(rows, [
    [
      { text: "python3", cls: "command" },
      { text: " - ", cls: "plain" },
      { text: "<<EOF", cls: "operator" },
    ],
    [
      { text: "import", cls: "keyword" },
      { text: " os", cls: "plain" },
    ],
    [
      { text: "def", cls: "keyword" },
      { text: " ", cls: "plain" },
      { text: "f", cls: "command" },
      { text: "(x):", cls: "plain" },
    ],
    [
      { text: "    ", cls: "plain" },
      { text: "return", cls: "keyword" },
      { text: " x ", cls: "plain" },
      { text: "+", cls: "operator" },
      { text: " ", cls: "plain" },
      { text: "1", cls: "variable" },
    ],
    [{ text: "EOF", cls: "plain" }],
    [
      { text: "echo", cls: "command" },
      { text: " done", cls: "plain" },
    ],
  ]);
});

test("heredoc tag hints pick the language without an interpreter word", () => {
  const rows = shellSegments("cat <<PY\nimport sys\nPY");
  assert.deepEqual(rows[1], [
    { text: "import", cls: "keyword" },
    { text: " sys", cls: "plain" },
  ]);
});

test("heredoc bodies are sniffed when neither tag nor opener names a language", () => {
  const sql = shellSegments("cat <<EOF\nSELECT a FROM t\nEOF");
  assert.deepEqual(sql[1], [
    { text: "SELECT", cls: "keyword" },
    { text: " a ", cls: "plain" },
    { text: "FROM", cls: "keyword" },
    { text: " t", cls: "plain" },
  ]);
  const json = shellSegments('cat <<EOF\n{"a": 1}\nEOF');
  assert.deepEqual(json[1], [
    { text: "{", cls: "plain" },
    { text: '"a"', cls: "variable" },
    { text: ": ", cls: "plain" },
    { text: "1", cls: "variable" },
    { text: "}", cls: "plain" },
  ]);
});

test("unterminated heredocs at EOF still get body coloring", () => {
  const rows = shellSegments("python3 <<EOF\nimport os");
  assert.deepEqual(rows[1], [
    { text: "import", cls: "keyword" },
    { text: " os", cls: "plain" },
  ]);
});

test("python -c payloads are language-colored inside the shell line", () => {
  const [line] = shellSegments("python3 -c 'import os'");
  assert.deepEqual(line, [
    { text: "python3", cls: "command" },
    { text: " -c ", cls: "plain" },
    { text: "'", cls: "string" },
    { text: "import", cls: "keyword" },
    { text: " os", cls: "plain" },
    { text: "'", cls: "string" },
  ]);
});

test("node -e payloads run through the generic tokenizer", () => {
  const [line] = shellSegments("node -e 'const x = 1'");
  assert.deepEqual(line, [
    { text: "node", cls: "command" },
    { text: " -e ", cls: "plain" },
    { text: "'", cls: "string" },
    { text: "const", cls: "keyword" },
    { text: " x ", cls: "plain" },
    { text: "=", cls: "operator" },
    { text: " ", cls: "plain" },
    { text: "1", cls: "variable" },
    { text: "'", cls: "string" },
  ]);
});

test("bash -c payloads recurse into the shell tokenizer", () => {
  const [line] = shellSegments("bash -c 'echo hi'");
  assert.deepEqual(line, [
    { text: "bash", cls: "command" },
    { text: " -c ", cls: "plain" },
    { text: "'", cls: "string" },
    { text: "echo", cls: "command" },
    { text: " hi", cls: "plain" },
    { text: "'", cls: "string" },
  ]);
});

test("plain -c words without an interpreter stay strings", () => {
  const [line] = shellSegments("grep -c 'x y'");
  assert.deepEqual(line, [
    { text: "grep", cls: "command" },
    { text: " -c ", cls: "plain" },
    { text: "'x y'", cls: "string" },
  ]);
});

test("interpreter tracking resets at operators and line ends", () => {
  // `grep -c 'b'` after `;` must not inherit python from the first command…
  const [same] = shellSegments("python3 -c 'a'; grep -c 'b'");
  assert.deepEqual(same.slice(-1), [{ text: "'b'", cls: "string" }]);
  // …and a -c on a LATER line must not either.
  const rows = shellSegments("python3 x.py\ngrep -c 'y'");
  assert.deepEqual(rows[1], [
    { text: "grep", cls: "command" },
    { text: " -c ", cls: "plain" },
    { text: "'y'", cls: "string" },
  ]);
});

test("codeSegments falls back to plain rows for unknown languages", () => {
  assert.deepEqual(codeSegments(null, "a\n\nb"), [
    [{ text: "a", cls: "plain" }],
    [{ text: "", cls: "plain" }],
    [{ text: "b", cls: "plain" }],
  ]);
  assert.deepEqual(codeSegments("cobol", "move x"), [[{ text: "move x", cls: "plain" }]]);
});
