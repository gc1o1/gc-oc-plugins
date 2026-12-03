import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Same source-substitution harness as dialog.test.mjs: keep the real keymap
// and render logic, fake only the rendering primitives and the store import.
const storeURL = new URL("../ladder-store.js", import.meta.url).href;
const source = (await readFile(new URL("../ladder-editor.js", import.meta.url), "utf8"))
  .replace('import { jsx } from "@opentui/solid/jsx-runtime";', 'const jsx = (type, props) => typeof type === "function" ? type(props) : ({type, props});')
  .replace('import { createSignal } from "solid-js";', 'const createSignal = (initial) => { let v = initial; return [() => v, (next) => { v = typeof next === "function" ? next(v) : next; }]; };')
  .replace('import { normalizeLadder } from "./ladder-store.js";', `import { normalizeLadder } from ${JSON.stringify(storeURL)};`);
const { moveEntry, deleteEntry, setEntryFields, editorRows, nextIndex, showLadderEditor } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

function ladder() {
  return {
    version: 1,
    cursor: 0,
    entries: [
      { label: "a", providerID: "acme", modelID: "model-a", variant: "low", note: "fast" },
      { label: "b", providerID: "acme", modelID: "model-b" },
      { label: "c", providerID: "acme", modelID: "model-c", variant: "high", note: "smart" },
    ],
  };
}

function harness() {
  let commands, onClose, view;
  const sizes = [], toasts = [];
  const context = {
    renderer: { width: 120, height: 40 },
    theme: {
      text: { base: "white", muted: "gray", action: { primary: { focused: "onchip" } } },
      hue: { accent: { 200: "blue" } },
      background: {
        raised: { high: "body" },
        action: { primary: { focused: "chip" } },
      },
    },
    keymap: { layer: (factory) => { commands = factory().commands; } },
    ui: {
      dialog: {
        show: (render, close) => { onClose = close; view = render(); },
        set: (size) => sizes.push(size),
        clear: () => onClose?.(),
      },
      toast: { show: (value) => toasts.push(value) },
    },
  };
  return { context, sizes, toasts, get commands() { return commands; }, get view() { return view; }, close: () => onClose?.() };
}

const statusLine = (h) => h.view.props.children[1].props.children.props.children();
const rowNodes = (h) => h.view.props.children[2].props.children.props.children();
const bind = (h, key) => h.commands.find((command) => command.bind === key);

test("moveEntry reorders a copy and the cursor follows the moved row", () => {
  const original = ladder();
  const moved = moveEntry(original, 0, 2);
  assert.deepEqual(moved.entries.map((entry) => entry.label), ["b", "c", "a"]);
  assert.equal(moved.cursor, 2);
  assert.deepEqual(original.entries.map((entry) => entry.label), ["a", "b", "c"], "the input ladder is not mutated");
  assert.notEqual(moved, original);

  const up = moveEntry({ ...ladder(), cursor: 2 }, 2, 0);
  assert.deepEqual(up.entries.map((entry) => entry.label), ["c", "a", "b"]);
  assert.equal(up.cursor, 0);
});

test("moveEntry keeps the cursor on the same logical row when another row moves", () => {
  const down = moveEntry({ ...ladder(), cursor: 1 }, 0, 2);
  assert.deepEqual(down.entries.map((entry) => entry.label), ["b", "c", "a"]);
  assert.equal(down.cursor, 0, "b moved from row 1 to row 0");

  const up = moveEntry({ ...ladder(), cursor: 1 }, 2, 0);
  assert.deepEqual(up.entries.map((entry) => entry.label), ["c", "a", "b"]);
  assert.equal(up.cursor, 2, "b moved from row 1 to row 2");

  const destination = moveEntry({ ...ladder(), cursor: 0 }, 2, 0);
  assert.equal(destination.cursor, 1, "the old first row shifted down");
});

test("moveEntry ignores out-of-range and non-integer indexes", () => {
  const original = ladder();
  for (const [from, to] of [[-1, 1], [0, 3], [1, 1], [0.5, 1]]) {
    assert.deepEqual(moveEntry(original, from, to), original);
  }
  assert.deepEqual(moveEntry({ version: 1, cursor: 0, entries: [] }, 0, 1).entries, []);
});

test("deleteEntry removes a row and clamps the cursor to the same logical row", () => {
  const removed = deleteEntry(ladder(), 1);
  assert.deepEqual(removed.entries.map((entry) => entry.label), ["a", "c"]);
  assert.equal(removed.cursor, 0);

  const afterCursor = deleteEntry({ ...ladder(), cursor: 2 }, 0);
  assert.deepEqual(afterCursor.entries.map((entry) => entry.label), ["b", "c"]);
  assert.equal(afterCursor.cursor, 1, "the last row stays last");

  const onCursor = deleteEntry({ ...ladder(), cursor: 1 }, 1);
  assert.deepEqual(onCursor.entries.map((entry) => entry.label), ["a", "c"]);
  assert.equal(onCursor.cursor, 1, "the highlight stays on the row that followed");

  const last = deleteEntry({ ...ladder(), cursor: 2 }, 2);
  assert.equal(last.cursor, 1);

  const empty = deleteEntry({ version: 1, cursor: 0, entries: [{ label: "only", providerID: "acme", modelID: "m" }] }, 0);
  assert.deepEqual(empty.entries, []);
  assert.equal(empty.cursor, 0);

  assert.deepEqual(deleteEntry(ladder(), 9), ladder());
});

test("nextIndex wraps in both directions and tolerates an empty list", () => {
  assert.equal(nextIndex(0, -1, 3), 2);
  assert.equal(nextIndex(2, 1, 3), 0);
  assert.equal(nextIndex(1, 0, 3), 1);
  assert.equal(nextIndex(1, 1, 0), 0);
  assert.equal(nextIndex(5, 1, 3), 0);
});

test("editorRows renders numbered titles, notes and the persisted cursor", () => {
  const rows = editorRows({ ...ladder(), cursor: 1 });
  assert.deepEqual(rows.map((row) => row.index), [0, 1, 2]);
  assert.equal(rows[0].title, "1. a · acme/model-a@low");
  assert.equal(rows[1].title, "2. b · acme/model-b");
  assert.equal(rows[2].title, "3. c · acme/model-c@high");
  assert.equal(rows[0].footer, "fast");
  assert.equal(rows[1].footer, "");
  assert.deepEqual(rows.map((row) => row.current), [false, true, false]);
  assert.equal(rows[0].label, "a");
  assert.equal(rows[0].providerID, "acme");
  assert.equal(rows[0].modelID, "model-a");
  assert.equal(rows[0].variant, "low");
});

test("editorRows stays unambiguous with duplicate labels and clips long text", () => {
  const rows = editorRows({
    version: 1,
    cursor: 0,
    entries: [
      { label: "dup", providerID: "acme", modelID: "model-a" },
      { label: "dup", providerID: "acme", modelID: "model-b" },
      { providerID: "acme", modelID: "x".repeat(400), note: "n".repeat(400) },
    ],
  });
  assert.equal(rows[0].title, "1. dup · acme/model-a");
  assert.equal(rows[1].title, "2. dup · acme/model-b");
  assert.equal(new Set(rows.map((row) => row.index)).size, 3);
  assert.ok(rows[2].title.length <= 160);
  assert.ok(rows[2].footer.length <= 120);
  assert.match(rows[2].title, /^3\. \(unlabeled\)/);
});

test("the editor opens xlarge and shift+down moves the highlighted row", async () => {
  const h = harness();
  const moves = [], deletes = [];
  const original = ladder();
  const result = showLadderEditor(h.context, {
    ladder: original,
    onMove: (next) => moves.push(next),
    onDelete: (next) => deletes.push(next),
  });
  assert.deepEqual(h.sizes, [{ size: "xlarge", centered: true }]);
  assert.match(statusLine(h), /row 1\/3/);

  await bind(h, "shift+down").run();
  assert.equal(moves.length, 1);
  assert.deepEqual(moves[0].entries.map((entry) => entry.label), ["b", "a", "c"]);
  assert.equal(moves[0].cursor, 1);
  assert.deepEqual(original.entries.map((entry) => entry.label), ["a", "b", "c"], "the input is untouched");
  assert.match(statusLine(h), /row 2\/3/);
  const movedRows = editorRows(moves[0]);
  assert.deepEqual(movedRows.map((row) => row.label), ["b", "a", "c"]);
  assert.equal(movedRows[1].current, true, "the cursor followed the moved row");
  assert.equal(movedRows[0].current, false);

  await bind(h, "shift+up").run();
  assert.equal(moves.length, 2);
  assert.deepEqual(moves[1].entries.map((entry) => entry.label), ["a", "b", "c"]);
  assert.equal(moves[1].cursor, 0);
  assert.match(statusLine(h), /row 1\/3/);

  bind(h, "escape").run();
  assert.deepEqual(await result, { action: "close" });
});

test("shift+up at the top and shift+down at the bottom do nothing", async () => {
  const h = harness();
  const moves = [];
  const result = showLadderEditor(h.context, { ladder: ladder(), onMove: (next) => moves.push(next), onDelete: () => {} });
  await bind(h, "shift+up").run();
  assert.equal(moves.length, 0);
  await bind(h, "down").run();
  await bind(h, "down").run();
  await bind(h, "shift+down").run();
  assert.equal(moves.length, 0);
  bind(h, "escape").run();
  await result;
});

test("delete needs two presses; a navigation key disarms it", async () => {
  const h = harness();
  const deletes = [];
  const result = showLadderEditor(h.context, { ladder: ladder(), onMove: () => {}, onDelete: (next) => deletes.push(next) });

  await bind(h, "d").run();
  assert.equal(deletes.length, 0);
  assert.match(statusLine(h), /press d again to delete a/);

  await bind(h, "down").run();
  assert.doesNotMatch(statusLine(h), /press d again/);
  await bind(h, "d").run();
  assert.equal(deletes.length, 0, "the arrow disarmed the first press");
  assert.match(statusLine(h), /press d again to delete b/);

  await bind(h, "d").run();
  assert.equal(deletes.length, 1);
  assert.deepEqual(deletes[0].entries.map((entry) => entry.label), ["a", "c"]);
  assert.match(statusLine(h), /row 2\/2/);

  await bind(h, "d").run();
  await bind(h, "d").run();
  assert.deepEqual(deletes[1].entries.map((entry) => entry.label), ["a"]);
  assert.match(statusLine(h), /row 1\/1/);

  bind(h, "escape").run();
  assert.deepEqual(await result, { action: "close" });
});

test("move and add do not delete the armed row", async () => {
  const h = harness();
  const deletes = [];
  showLadderEditor(h.context, { ladder: ladder(), onMove: () => {}, onDelete: (next) => deletes.push(next) });
  await bind(h, "d").run();
  await bind(h, "shift+down").run();
  assert.doesNotMatch(statusLine(h), /press d again/);
  await bind(h, "d").run();
  assert.equal(deletes.length, 0, "the move disarmed deletion and this press only re-arms");

  const add = harness();
  const added = showLadderEditor(add.context, { ladder: ladder(), onMove: () => {}, onDelete: (next) => deletes.push(next) });
  await bind(add, "d").run();
  bind(add, "a").run();
  assert.deepEqual(await added, { action: "add" });
  assert.equal(deletes.length, 0);
});

test("a resolves the add seam, enter and escape close", async () => {
  const add = harness();
  const added = showLadderEditor(add.context, { ladder: ladder(), onMove: () => {}, onDelete: () => {} });
  bind(add, "a").run();
  assert.deepEqual(await added, { action: "add" });

  const enter = harness();
  const entered = showLadderEditor(enter.context, { ladder: ladder(), onMove: () => {}, onDelete: () => {} });
  bind(enter, "enter").run();
  assert.deepEqual(await entered, { action: "close" });

  const escape = harness();
  const escaped = showLadderEditor(escape.context, { ladder: ladder(), onMove: () => {}, onDelete: () => {} });
  bind(escape, "escape").run();
  assert.deepEqual(await escaped, { action: "close" });

  const external = harness();
  const closed = showLadderEditor(external.context, { ladder: ladder(), onMove: () => {}, onDelete: () => {} });
  external.close();
  assert.deepEqual(await closed, { action: "close" });
});

test("an empty ladder renders a hint and keeps escape working", async () => {
  const h = harness();
  const moves = [], deletes = [];
  const result = showLadderEditor(h.context, { ladder: { version: 1, cursor: 0, entries: [] }, onMove: (next) => moves.push(next), onDelete: (next) => deletes.push(next) });
  assert.match(statusLine(h), /the ladder is empty/);
  assert.equal(rowNodes(h).length, 1);
  assert.match(rowNodes(h)[0].props.children, /the ladder is empty/);
  await bind(h, "shift+down").run();
  await bind(h, "shift+up").run();
  await bind(h, "d").run();
  await bind(h, "d").run();
  assert.equal(moves.length, 0);
  assert.equal(deletes.length, 0);
  bind(h, "escape").run();
  assert.deepEqual(await result, { action: "close" });
});

test("a failed persist shows an error toast and keeps the original ladder", async () => {
  const h = harness();
  const result = showLadderEditor(h.context, {
    ladder: ladder(),
    onMove: () => { throw new Error("disk full"); },
    onDelete: () => {},
  });
  await bind(h, "shift+down").run();
  assert.equal(h.toasts.length, 1);
  assert.equal(h.toasts[0].variant, "error");
  assert.match(h.toasts[0].message, /disk full/);
  assert.match(statusLine(h), /row 1\/3/);

  // The next move retries from the unchanged ladder.
  await bind(h, "shift+down").run();
  assert.equal(h.toasts.length, 2);
  bind(h, "escape").run();
  await result;
});

test("the footer lists the editor keys", async () => {
  const h = harness();
  const result = showLadderEditor(h.context, { ladder: ladder(), onMove: () => {}, onDelete: () => {} });
  const footer = h.view.props.children[3].props.children.props.children;
  assert.match(footer, /↑\/↓ select/);
  assert.match(footer, /shift\+↑\/↓ move/);
  assert.match(footer, /d delete/);
  assert.match(footer, /a add/);
  assert.match(footer, /enter\/esc done/);
  bind(h, "escape").run();
  await result;
});

test("two shift+down presses in the same tick apply both moves", async () => {
  const h = harness();
  const writes = [];
  const result = showLadderEditor(h.context, {
    ladder: ladder(),
    onMove: (next) => writes.push(next),
    onDelete: () => {},
  });

  const first = bind(h, "shift+down").run();
  const second = bind(h, "shift+down").run();
  await Promise.all([first, second]);

  assert.equal(writes.length, 2);
  assert.deepEqual(writes.map((write) => write.entries.map((entry) => entry.label)), [
    ["b", "a", "c"],
    ["b", "c", "a"],
  ]);
  assert.equal(writes.at(-1).cursor, 2);
  assert.match(statusLine(h), /row 3\/3/);

  bind(h, "escape").run();
  await result;
});

test("overlapping asynchronous moves preserve both changes and write the newest last", async () => {
  const h = harness();
  const writes = [];
  let release;
  const barrier = new Promise((resolve) => { release = resolve; });
  const result = showLadderEditor(h.context, {
    ladder: ladder(),
    onMove: async (next) => {
      await barrier;
      writes.push(next);
    },
    onDelete: () => {},
  });

  const first = bind(h, "shift+down").run();
  const second = bind(h, "shift+down").run();
  release();
  await Promise.all([first, second]);

  assert.deepEqual(writes.at(-1).entries.map((entry) => entry.label), ["b", "c", "a"]);
  assert.match(statusLine(h), /row 3\/3/);

  bind(h, "escape").run();
  await result;
});

test("a stale failed write does not roll back a newer move", async () => {
  const h = harness();
  const writes = [];
  let calls = 0;
  const result = showLadderEditor(h.context, {
    ladder: ladder(),
    onMove: async (next) => {
      calls += 1;
      if (calls === 1) throw new Error("first write failed");
      writes.push(next);
    },
    onDelete: () => {},
  });

  const first = bind(h, "shift+down").run();
  const second = bind(h, "shift+down").run();
  await Promise.all([first, second]);

  assert.equal(h.toasts.length, 1);
  assert.match(h.toasts[0].message, /first write failed/);
  assert.deepEqual(writes.at(-1).entries.map((entry) => entry.label), ["b", "c", "a"]);
  assert.match(statusLine(h), /row 3\/3/);

  bind(h, "escape").run();
  await result;
});

test("escape waits for pending writes and persists both moves", async () => {
  const h = harness();
  const writes = [];
  let release;
  const barrier = new Promise((resolve) => { release = resolve; });
  const result = showLadderEditor(h.context, {
    ladder: ladder(),
    onMove: async (next) => {
      await barrier;
      writes.push(next);
    },
    onDelete: () => {},
  });

  const first = bind(h, "shift+down").run();
  const second = bind(h, "shift+down").run();
  bind(h, "escape").run();

  let closed = false;
  result.then(() => { closed = true; });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(closed, false, "closing must wait for the queued writes");
  assert.equal(writes.length, 0);

  release();
  assert.deepEqual(await result, { action: "close" });
  await Promise.resolve();
  assert.equal(closed, true);
  assert.deepEqual(writes.map((write) => write.entries.map((entry) => entry.label)), [
    ["b", "a", "c"],
    ["b", "c", "a"],
  ]);
  await Promise.all([first, second]);
});

test("a failed move disarms a pending delete instead of deleting the row now at that index", async () => {
  const h = harness();
  const deletes = [];
  const result = showLadderEditor(h.context, {
    ladder: ladder(),
    onMove: () => { throw new Error("disk full"); },
    onDelete: (next) => deletes.push(next),
  });

  const move = bind(h, "shift+down").run();
  bind(h, "up").run();
  bind(h, "d").run();
  assert.match(statusLine(h), /press d again to delete b/);

  await move;
  assert.match(statusLine(h), /row 1\/3/);

  const del = bind(h, "d").run();
  await del;
  assert.equal(deletes.length, 0, "the rollback must clear the armed index");
  assert.match(statusLine(h), /press d again to delete a/);

  bind(h, "escape").run();
  await result;
});

test("setEntryFields replaces, sanitizes and clears both columns", () => {
  const original = ladder();
  const edited = setEntryFields(original, 0, { label: "  slower   deeper ", note: "  new   note " });
  assert.equal(edited.entries[0].label, "slower deeper");
  assert.equal(edited.entries[0].note, "new note");
  assert.equal(original.entries[0].label, "a", "the input ladder is not mutated");
  assert.equal(original.entries[0].note, "fast");

  const cleared = setEntryFields(original, 0, { label: "   ", note: "" });
  assert.equal("label" in cleared.entries[0], false);
  assert.equal("note" in cleared.entries[0], false);

  assert.deepEqual(setEntryFields(original, 9, { label: "x" }), original);
  assert.deepEqual(setEntryFields(original, -1, { note: "x" }), original);
});

test("n resolves with the edit seam for the selected row", async () => {
  const h = harness();
  const result = showLadderEditor(h.context, {
    ladder: ladder(),
    onMove: () => {},
    onDelete: () => {},
  });

  bind(h, "down").run();
  bind(h, "n").run();

  assert.deepEqual(await result, { action: "edit", index: 1, label: "b", note: "" });
});
