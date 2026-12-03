import { test } from "node:test"
import assert from "node:assert/strict"
import { editorCommand, pathSpans, splitCommand, viewText, withSuspendedRenderer } from "../src/editor.mjs"

test("editorCommand prefers $VISUAL over $EDITOR", () => {
  assert.equal(editorCommand({ VISUAL: "nvim -f", EDITOR: "vi" }), "nvim -f")
  assert.equal(editorCommand({ EDITOR: " vi " }), "vi")
  assert.equal(editorCommand({}), "")
  assert.equal(editorCommand(undefined), "")
  assert.equal(editorCommand({ VISUAL: 42 }), "")
})

test("splitCommand splits the command line into argv", () => {
  assert.deepEqual(splitCommand("nvim -f"), ["nvim", "-f"])
  assert.deepEqual(splitCommand("  x   y  "), ["x", "y"])
  assert.deepEqual(splitCommand(""), [])
})

test("viewText builds the header, sections, and diff", () => {
  const item = {
    turn: 2,
    prompt: "fix bug",
    icon: ">",
    label: "npm test",
    status: "completed",
    sections: [
      { label: "command", text: "npm test" },
      { label: "output", text: "ok" },
    ],
  }
  assert.equal(
    viewText(item),
    "#2 \u00b7 fix bug\n> npm test  [completed]\n\ncommand:\nnpm test\n\noutput:\nok",
  )
})

test("viewText appends the unified diff for edit items", () => {
  const item = {
    turn: 1,
    prompt: "edit a",
    icon: "\u0394",
    label: "a.ts",
    status: "completed",
    sections: [{ label: "output", text: "done" }],
    diff: { path: "a.ts", lines: ["-x", "+y"] },
  }
  assert.equal(
    viewText(item),
    "#1 \u00b7 edit a\n\u0394 a.ts  [completed]\n\noutput:\ndone\n\ndiff a.ts:\n-x\n+y",
  )
})

test("pathSpans finds clickable absolute and home paths", () => {
  assert.deepEqual(pathSpans('  "path": "/home/u/x.mjs"'), [
    { text: '  "path": "', path: null },
    { text: "/home/u/x.mjs", path: "/home/u/x.mjs" },
    { text: '"', path: null },
  ]);
  assert.deepEqual(pathSpans("open ~/projects/a.md now"), [
    { text: "open ", path: null },
    { text: "~/projects/a.md", path: "~/projects/a.md" },
    { text: " now", path: null },
  ]);
});

test("pathSpans keeps sentence punctuation and skips URLs and prose", () => {
  assert.deepEqual(pathSpans("see /a/b.txt."), [
    { text: "see ", path: null },
    { text: "/a/b.txt", path: "/a/b.txt" },
    { text: ".", path: null },
  ]);
  assert.deepEqual(pathSpans("http://x/y here"), [{ text: "http://x/y here", path: null }]);
  assert.deepEqual(pathSpans('{"pattern":"x"}'), [{ text: '{"pattern":"x"}', path: null }]);
  assert.deepEqual(pathSpans(""), []);
});

test("pathSpans links project-relative paths but not slashy prose", () => {
  assert.deepEqual(pathSpans("Edited agent/x/y.test.mjs (1 replacement)"), [
    { text: "Edited ", path: null },
    { text: "agent/x/y.test.mjs", path: "agent/x/y.test.mjs" },
    { text: " (1 replacement)", path: null },
  ]);
  assert.deepEqual(pathSpans("see and/or here"), [{ text: "see and/or here", path: null }]);
  assert.deepEqual(pathSpans("docs/README is prose"), [{ text: "docs/README is prose", path: null }]);
});

test("viewText tolerates a bare item", () => {
  assert.equal(viewText({}), "")
  assert.equal(viewText(undefined), "")
})

// A renderer double shaped like the host's: suspension/resumption are async
// terminal transitions, and peeking at the next frame's buffer throws (the
// opentui error that wedged the terminal).
const fakeRenderer = (calls, options = {}) => {
  let suspended = false
  return {
    currentRenderBuffer: {
      clear() {
        calls.push("buffer-clear")
        throw new Error("Session scene drawing requires an active next frame")
      },
    },
    async suspend() {
      calls.push("suspend-start")
      if (options.suspendThrows) throw new Error("Native scene suspension requires completed terminal setup")
      await Promise.resolve()
      suspended = true
      calls.push("suspend-end")
    },
    async resume() {
      calls.push("resume-start")
      if (!suspended) throw new Error("Native scene resume requires completed suspension")
      if (options.resumeThrows) throw new Error("Native scene resume requires completed suspension")
      await Promise.resolve()
      suspended = false
      calls.push("resume-end")
    },
    requestRender() {
      calls.push("render")
    },
  }
}

test("withSuspendedRenderer awaits suspend, runs the editor, awaits resume", async () => {
  const calls = []
  const errors = []
  const result = await withSuspendedRenderer(
    fakeRenderer(calls),
    async () => {
      calls.push("editor")
      return "done"
    },
    (stage, error) => errors.push([stage, error.message]),
  )
  assert.equal(result, "done")
  assert.deepEqual(calls, ["suspend-start", "suspend-end", "editor", "resume-start", "resume-end", "render"])
  assert.deepEqual(errors, [])
  assert.deepEqual(calls.filter((call) => call === "buffer-clear"), [])
})

test("withSuspendedRenderer resumes even when the editor fails", async () => {
  const calls = []
  await assert.rejects(
    withSuspendedRenderer(fakeRenderer(calls), async () => {
      calls.push("editor")
      throw new Error("editor exited with code 1")
    }),
    /editor exited with code 1/,
  )
  assert.deepEqual(calls, ["suspend-start", "suspend-end", "editor", "resume-start", "resume-end", "render"])
})

test("withSuspendedRenderer does not spawn when the suspend fails", async () => {
  const calls = []
  const errors = []
  await assert.rejects(
    withSuspendedRenderer(
      fakeRenderer(calls, { suspendThrows: true }),
      async () => {
        calls.push("editor")
      },
      (stage, error) => errors.push([stage, error.message]),
    ),
    /Native scene suspension requires completed terminal setup/,
  )
  // No editor is spawned onto a terminal the TUI still owns; the resume is
  // attempted anyway and its guard failure is only logged.
  assert.deepEqual(calls, ["suspend-start", "resume-start", "render"])
  assert.deepEqual(errors, [["editor-resume", "Native scene resume requires completed suspension"]])
})

test("withSuspendedRenderer reports a resume failure without masking the editor error", async () => {
  const calls = []
  const errors = []
  await assert.rejects(
    withSuspendedRenderer(
      fakeRenderer(calls, { resumeThrows: true }),
      async () => {
        throw new Error("editor exited with code 2")
      },
      (stage, error) => errors.push([stage, error.message]),
    ),
    /editor exited with code 2/,
  )
  assert.deepEqual(calls, ["suspend-start", "suspend-end", "resume-start", "render"])
  assert.deepEqual(errors, [["editor-resume", "Native scene resume requires completed suspension"]])
})

test("withSuspendedRenderer runs the editor directly without a renderer", async () => {
  for (const renderer of [undefined, null, {}]) {
    assert.equal(
      await withSuspendedRenderer(renderer, async () => "plain"),
      "plain",
    )
  }
})
