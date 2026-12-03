import test from "node:test"
import assert from "node:assert/strict"
import {
  compileSearchPattern,
  extractMessageSegments,
  searchCorpus,
  searchGroupTitle,
  searchRoleColor,
  searchRoleLabel,
  searchSnippet,
} from "../shared.js"

test("compileSearchPattern treats empty input as a hint, not an error", () => {
  const compiled = compileSearchPattern("")
  assert.equal(compiled.empty, true)
  assert.equal(compiled.error, null)
  assert.equal(compiled.regex, null)
})

test("compileSearchPattern builds a case-insensitive global regex", () => {
  const compiled = compileSearchPattern("foo.*bar")
  assert.equal(compiled.error, null)
  assert.ok(compiled.regex instanceof RegExp)
  assert.equal(compiled.regex.flags.includes("g"), true)
  assert.equal(compiled.regex.flags.includes("i"), true)
  assert.equal(compiled.regex.test("FOO xx BAR"), true)
})

test("compileSearchPattern reports invalid regular expressions", () => {
  const compiled = compileSearchPattern("(")
  assert.equal(compiled.regex, null)
  assert.equal(typeof compiled.error, "string")
  assert.ok(compiled.error.length > 0)
})

test("extractMessageSegments flattens user, assistant, reasoning, and tool text", () => {
  const user = extractMessageSegments({ type: "user", text: "hello there" })
  assert.deepEqual(user, [{ role: "user", text: "hello there" }])

  const assistant = extractMessageSegments({
    type: "assistant",
    content: [
      { type: "text", text: "the answer" },
      { type: "reasoning", text: "the thought" },
      {
        type: "tool",
        name: "bash",
        state: {
          status: "completed",
          input: { command: "ls -la" },
          content: [{ type: "text", text: "file.txt" }],
          output: "raw output",
        },
      },
    ],
  })
  assert.deepEqual(
    assistant.map((segment) => segment.role),
    ["assistant", "thinking", "tool:bash", "tool:bash", "tool:bash"],
  )
  assert.match(assistant[2].text, /ls -la/)
  assert.equal(assistant[3].text, "file.txt")
  assert.equal(assistant[4].text, "raw output")
})

test("extractMessageSegments indexes shell commands and output", () => {
  const segments = extractMessageSegments({
    type: "shell",
    command: "git status",
    output: { output: "working tree clean" },
  })
  assert.deepEqual(
    segments.map((segment) => segment.role),
    ["shell", "shell"],
  )
  assert.equal(segments[0].text, "git status")
  assert.equal(segments[1].text, "working tree clean")
})

test("extractMessageSegments handles legacy info/parts records", () => {
  const segments = extractMessageSegments({
    info: { role: "assistant" },
    parts: [{ type: "text", text: "legacy text" }],
  })
  assert.deepEqual(segments, [{ role: "assistant", text: "legacy text" }])
})

test("extractMessageSegments indexes compaction summaries and tool errors", () => {
  assert.deepEqual(extractMessageSegments({ type: "compaction", summary: "short recap" }), [
    { role: "summary", text: "short recap" },
  ])
  const segments = extractMessageSegments({
    type: "assistant",
    content: [
      {
        type: "tool",
        name: "read",
        state: { status: "error", input: { filePath: "/x" }, error: { message: "missing" } },
      },
    ],
  })
  assert.equal(segments.length, 2)
  assert.match(segments[1].text, /missing/)
})

test("extractMessageSegments caps long parts", () => {
  const [segment] = extractMessageSegments(
    { type: "user", text: "abcdefghij" },
    { partCap: 4 },
  )
  assert.equal(segment.text, "abcd\n[truncated]")
})

test("extractMessageSegments indexes attachment names but not attachment data", () => {
  const segments = extractMessageSegments({
    type: "user",
    text: "look",
    files: [{ name: "diagram.png", description: "architecture", data: "BASE64SECRET" }],
  })
  assert.deepEqual(
    segments.map((segment) => segment.role),
    ["user", "attachment"],
  )
  assert.match(segments[1].text, /diagram\.png/)
  assert.match(segments[1].text, /architecture/)
  assert.doesNotMatch(segments[1].text, /BASE64SECRET/)
})

test("searchSnippet centers the match, collapses whitespace, and adds ellipses", () => {
  const snippet = searchSnippet("The quick brown fox jumps", 4, 5, 3, 240)
  assert.equal(snippet, "…he quick br…")
  assert.equal(searchSnippet("one\n\n two", 0, 3, 10, 240), "one two")
})

test("searchSnippet clips to the maximum width", () => {
  const snippet = searchSnippet("x".repeat(500), 250, 4, 100, 30)
  assert.ok(snippet.length <= 32)
  assert.ok(snippet.endsWith("…"))
})

test("searchGroupTitle turns a session label into a separator", () => {
  assert.equal(searchGroupTitle("Fix the parser"), "── Fix the parser ──")
  assert.equal(searchGroupTitle("  Fix\n the\tparser  "), "── Fix the parser ──")
  assert.equal(searchGroupTitle(""), "── Untitled session ──")
  assert.equal(searchGroupTitle(null), "── Untitled session ──")
  assert.equal(searchGroupTitle("Child task (child)"), "── Child task (child) ──")
})

test("searchRoleLabel names every transcript origin in upper case", () => {
  assert.equal(searchRoleLabel("user"), "USER")
  assert.equal(searchRoleLabel("assistant"), "ASSISTANT")
  assert.equal(searchRoleLabel("thinking"), "THINKING")
  assert.equal(searchRoleLabel("tool:bash"), "TOOL:BASH")
  assert.equal(searchRoleLabel("shell"), "SHELL")
  assert.equal(searchRoleLabel("attachment"), "FILE")
  assert.equal(searchRoleLabel("file"), "FILE")
  assert.equal(searchRoleLabel("unknown"), "UNKNOWN")
  assert.equal(searchRoleLabel(""), "TEXT")
  assert.equal(searchRoleLabel(undefined), "TEXT")
})

test("searchRoleColor gives every transcript origin its own color", () => {
  const colors = ["user", "assistant", "thinking", "tool:bash", "shell", "file", "summary", "error"]
    .map((role) => searchRoleColor(role))
  assert.equal(new Set(colors).size, colors.length)
  for (const color of colors) assert.match(color, /^#[0-9a-f]{6}$/)
  assert.equal(searchRoleColor("user"), "#58a6ff")
  assert.equal(searchRoleColor("tool:bash"), "#f0883e")
  assert.equal(searchRoleColor("attachment"), "#39c5cf")
  assert.equal(searchRoleColor("system"), "#8b949e")
  assert.equal(searchRoleColor(""), "#8b949e")
})

test("searchCorpus counts every match and returns one sample per match", () => {
  const result = searchCorpus(
    [
      { id: "ses_a", title: "Alpha", updated: 1, segments: [{ role: "user", text: "Foo foo bar" }] },
      { id: "ses_b", title: "Beta", updated: 2, segments: [{ role: "user", text: "nothing here" }] },
    ],
    "foo",
  )
  assert.equal(result.error, null)
  assert.equal(result.matchedSessions, 1)
  assert.equal(result.totalMatches, 2)
  assert.equal(result.sessions.length, 1)
  assert.equal(result.sessions[0].count, 2)
  assert.equal(result.sessions[0].samples.length, 2)
  assert.equal(result.sessions[0].truncated, false)
})

test("searchCorpus sorts sessions by match count and then recency", () => {
  const result = searchCorpus(
    [
      { id: "ses_old", title: "Old", updated: 1, segments: [{ role: "user", text: "foo" }] },
      { id: "ses_new", title: "New", updated: 2, segments: [{ role: "user", text: "foo" }] },
      { id: "ses_many", title: "Many", updated: 0, segments: [{ role: "user", text: "foo foo foo" }] },
    ],
    "foo",
  )
  assert.deepEqual(
    result.sessions.map((session) => session.id),
    ["ses_many", "ses_new", "ses_old"],
  )
})

test("searchCorpus treats the query as a regular expression", () => {
  const result = searchCorpus(
    [{ id: "ses_a", title: "A", updated: 1, segments: [{ role: "user", text: "aXb and aYb" }] }],
    "a.b",
  )
  assert.equal(result.totalMatches, 2)
})

test("searchCorpus caps samples per session and marks truncation", () => {
  const result = searchCorpus(
    [{ id: "ses_a", title: "A", updated: 1, segments: [{ role: "user", text: "foo foo foo foo foo" }] }],
    "foo",
    { maxSamplesPerSession: 2 },
  )
  assert.equal(result.sessions[0].count, 5)
  assert.equal(result.sessions[0].samples.length, 2)
  assert.equal(result.sessions[0].truncated, true)
  assert.equal(result.truncatedMatches, true)
})

test("searchCorpus caps the number of matching sessions", () => {
  const result = searchCorpus(
    [
      { id: "ses_a", title: "A", updated: 2, segments: [{ role: "user", text: "foo" }] },
      { id: "ses_b", title: "B", updated: 1, segments: [{ role: "user", text: "foo" }] },
    ],
    "foo",
    { maxSessions: 1 },
  )
  assert.equal(result.matchedSessions, 2)
  assert.equal(result.sessions.length, 1)
  assert.equal(result.truncatedSessions, true)
})

test("searchCorpus returns empty/error metadata instead of throwing", () => {
  const entries = [{ id: "ses_a", title: "A", updated: 1, segments: [{ role: "user", text: "foo" }] }]
  const empty = searchCorpus(entries, "")
  assert.equal(empty.empty, true)
  assert.equal(empty.sessions.length, 0)

  const invalid = searchCorpus(entries, "(")
  assert.equal(typeof invalid.error, "string")
  assert.equal(invalid.sessions.length, 0)
})

test("searchCorpus survives zero-width matches", () => {
  const result = searchCorpus(
    [{ id: "ses_a", title: "A", updated: 1, segments: [{ role: "user", text: "abc" }] }],
    "^",
  )
  assert.equal(result.totalMatches, 1)
  assert.equal(result.sessions[0].count, 1)
})
