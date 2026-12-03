import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editText, editorCommand } from "../core/editor.js";

function fakeRenderer({ suspendThrows = false, resumeThrows = false } = {}) {
  const calls = { suspend: 0, resume: 0 };
  return {
    calls,
    suspend() {
      calls.suspend += 1;
      if (suspendThrows) throw new Error("suspend failed");
    },
    resume() {
      calls.resume += 1;
      if (resumeThrows) throw new Error("resume failed");
    },
  };
}

/** A child-process stand-in that emits error/exit on a microtask. */
function fakeSpawn({ onStart, exitCode = 0, signal = null, error = null } = {}) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    const handlers = new Map();
    const child = {
      once(event, handler) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return child;
      },
    };
    const emit = (event, ...payload) => {
      for (const handler of handlers.get(event) ?? []) handler(...payload);
    };
    queueMicrotask(() => {
      if (error) {
        emit("error", error);
        return;
      }
      try {
        onStart?.({ command, args, options });
      } catch (failure) {
        emit("error", failure);
        return;
      }
      emit("exit", exitCode, signal);
    });
    return child;
  };
  return { spawnImpl, calls };
}

async function makeTempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "sess-notes-editor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("editorCommand prefers VISUAL and ignores blank values", () => {
  assert.equal(editorCommand({ VISUAL: " /visual/editor --wait ", EDITOR: "/plain/editor" }), "/visual/editor --wait");
  assert.equal(editorCommand({ VISUAL: "   ", EDITOR: " /plain/editor -f " }), "/plain/editor -f");
  assert.equal(editorCommand({}), "");
  assert.equal(editorCommand({ VISUAL: "\t", EDITOR: "  " }), "");
});

test("editText reports no-editor without spawning or suspending", async (t) => {
  const dir = await makeTempDir(t);
  const renderer = fakeRenderer();
  const { spawnImpl, calls } = fakeSpawn();
  const result = await editText({
    value: "keep",
    renderer,
    env: { VISUAL: "  ", EDITOR: "   " },
    tmpDir: dir,
    spawnImpl,
  });
  assert.deepEqual(result, { ok: false, code: "no-editor" });
  assert.equal(calls.length, 0);
  assert.deepEqual(renderer.calls, { suspend: 0, resume: 0 });
});

test("editText writes the note, reads the edited file and cleans up", async (t) => {
  const dir = await makeTempDir(t);
  const renderer = fakeRenderer();
  let original = null;
  let mode = null;
  let file = null;
  const { spawnImpl, calls } = fakeSpawn({
    onStart: ({ args }) => {
      file = args.at(-1);
      original = readFileSync(file, "utf8");
      mode = statSync(file).mode & 0o777;
      writeFileSync(file, "edited\n  note ");
    },
  });

  const result = await editText({
    value: "before\n  note ",
    renderer,
    env: { EDITOR: "/fake/editor" },
    tmpDir: dir,
    spawnImpl,
  });

  assert.deepEqual(result, { ok: true, text: "edited\n  note " });
  assert.equal(original, "before\n  note ");
  assert.equal(mode, 0o600);
  assert.ok(file.endsWith(".md"));
  assert.equal(existsSync(file), false);
  assert.deepEqual(renderer.calls, { suspend: 1, resume: 1 });
  assert.equal(calls.length, 1);
});

test("editText passes editor arguments and cwd through", async (t) => {
  const dir = await makeTempDir(t);
  const { spawnImpl, calls } = fakeSpawn();
  const result = await editText({
    value: "text",
    renderer: fakeRenderer(),
    env: { VISUAL: "/fake/visual --wait -f", EDITOR: "/ignored/editor" },
    cwd: "/work",
    tmpDir: dir,
    spawnImpl,
  });

  assert.equal(result.ok, true);
  assert.equal(calls[0].command, "/fake/visual");
  assert.deepEqual(calls[0].args.slice(0, -1), ["--wait", "-f"]);
  assert.ok(calls[0].args.at(-1).startsWith(join(dir, "sess-notes-")));
  assert.equal(calls[0].options.cwd, "/work");
  assert.equal(calls[0].options.stdio, "inherit");
  assert.equal(calls[0].options.shell, process.platform === "win32");
});

test("editText parses a double-quoted executable", async (t) => {
  const dir = await makeTempDir(t);
  const { spawnImpl, calls } = fakeSpawn();
  const result = await editText({
    value: "text",
    renderer: fakeRenderer(),
    env: { EDITOR: '"/fake/editor with space" --wait' },
    tmpDir: dir,
    spawnImpl,
  });

  assert.equal(result.ok, true);
  assert.equal(calls[0].command, "/fake/editor with space");
  assert.deepEqual(calls[0].args.slice(0, -1), ["--wait"]);
});

test("editText accepts a single-quoted path and arguments with spaces", async (t) => {
  const dir = await makeTempDir(t);
  const { spawnImpl, calls } = fakeSpawn();
  const result = await editText({
    value: "text",
    renderer: fakeRenderer(),
    env: { EDITOR: "'/fake/editor dir/run' --title 'two words'" },
    tmpDir: dir,
    spawnImpl,
  });

  assert.equal(result.ok, true);
  assert.equal(calls[0].command, "/fake/editor dir/run");
  assert.deepEqual(calls[0].args.slice(0, -1), ["--title", "two words"]);
});

test("editText preserves empty quoted arguments", async (t) => {
  const dir = await makeTempDir(t);
  const { spawnImpl, calls } = fakeSpawn();
  const result = await editText({
    value: "text",
    renderer: fakeRenderer(),
    env: { EDITOR: `/fake/editor '' "" plain` },
    tmpDir: dir,
    spawnImpl,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(calls[0].args.slice(0, -1), ["", "", "plain"]);
});

test("editText honours double-quote escapes and escaped whitespace", async (t) => {
  const dir = await makeTempDir(t);
  const { spawnImpl, calls } = fakeSpawn();
  const result = await editText({
    value: "text",
    renderer: fakeRenderer(),
    env: { EDITOR: String.raw`/fake/editor two\ words "a\"b" "c\\d" 'a\b'` },
    tmpDir: dir,
    spawnImpl,
  });

  assert.equal(result.ok, true);
  assert.equal(calls[0].command, "/fake/editor");
  assert.deepEqual(calls[0].args.slice(0, -1), ["two words", 'a"b', "c\\d", "a\\b"]);
});

test("editText fails fast on an unbalanced quote without spawning", async (t) => {
  const commands = [
    ['/fake/editor "unterminated', /unbalanced double quote/i],
    ["/fake/editor 'unterminated", /unbalanced single quote/i],
  ];
  for (const [command, pattern] of commands) {
    const dir = await makeTempDir(t);
    const renderer = fakeRenderer();
    const { spawnImpl, calls } = fakeSpawn();
    const result = await editText({
      value: "keep",
      renderer,
      env: { EDITOR: command },
      tmpDir: dir,
      spawnImpl,
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, "editor-failed");
    assert.match(result.error.message, pattern);
    assert.equal(calls.length, 0);
    assert.deepEqual(renderer.calls, { suspend: 0, resume: 0 });
    assert.deepEqual(readdirSync(dir), []);
  }
});

test("editText accepts an empty edited file", async (t) => {
  const dir = await makeTempDir(t);
  const { spawnImpl } = fakeSpawn({
    onStart: ({ args }) => writeFileSync(args.at(-1), ""),
  });
  const result = await editText({
    value: "remove me",
    renderer: fakeRenderer(),
    env: { EDITOR: "/fake/editor" },
    tmpDir: dir,
    spawnImpl,
  });
  assert.deepEqual(result, { ok: true, text: "" });
});

test("editText reports a non-zero exit, removes the file and resumes", async (t) => {
  const dir = await makeTempDir(t);
  const renderer = fakeRenderer();
  let file = null;
  const { spawnImpl } = fakeSpawn({
    onStart: ({ args }) => {
      file = args.at(-1);
    },
    exitCode: 1,
  });

  const result = await editText({
    value: "unchanged",
    renderer,
    env: { EDITOR: "/fake/editor" },
    tmpDir: dir,
    spawnImpl,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "editor-failed");
  assert.match(result.error.message, /code 1/);
  assert.equal(existsSync(file), false);
  assert.deepEqual(renderer.calls, { suspend: 1, resume: 1 });
});

test("editText reports a spawn error and resumes", async (t) => {
  const dir = await makeTempDir(t);
  const renderer = fakeRenderer();
  const failure = new Error("spawn failed");
  const { spawnImpl } = fakeSpawn({ error: failure });

  const result = await editText({
    value: "unchanged",
    renderer,
    env: { EDITOR: "/missing/editor" },
    tmpDir: dir,
    spawnImpl,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "editor-failed");
  assert.equal(result.error, failure);
  assert.deepEqual(renderer.calls, { suspend: 1, resume: 1 });
});

test("editText reports a suspend failure without spawning", async (t) => {
  const dir = await makeTempDir(t);
  const renderer = fakeRenderer({ suspendThrows: true });
  const { spawnImpl, calls } = fakeSpawn();

  const result = await editText({
    value: "unchanged",
    renderer,
    env: { EDITOR: "/fake/editor" },
    tmpDir: dir,
    spawnImpl,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "editor-failed");
  assert.match(result.error.message, /suspend failed/);
  assert.equal(calls.length, 0);
  assert.deepEqual(renderer.calls, { suspend: 1, resume: 0 });
});

test("editText works without a suspend-capable renderer", async (t) => {
  const dir = await makeTempDir(t);
  const { spawnImpl } = fakeSpawn({
    onStart: ({ args }) => writeFileSync(args.at(-1), "changed"),
  });
  const result = await editText({
    value: "before",
    renderer: {},
    env: { EDITOR: "/fake/editor" },
    tmpDir: dir,
    spawnImpl,
  });
  assert.deepEqual(result, { ok: true, text: "changed" });
});
