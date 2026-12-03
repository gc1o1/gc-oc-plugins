import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Substitute the rendering primitives to exercise the dialog's real keymap
// and lifecycle without requiring OpenCode's runtime in the test process.
const source = (await readFile(new URL("../dialog.js", import.meta.url), "utf8"))
  .replace('import { jsx } from "@opentui/solid/jsx-runtime";', 'const jsx = (type, props) => typeof type === "function" ? type(props) : ({type, props});')
  .replace('import { createSignal } from "solid-js";', 'const createSignal = (initial) => { let v = initial; return [() => v, (next) => { v = typeof next === "function" ? next(v) : next; }]; };');
const { showModelDialog } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

function harness() {
  let commands, onClose, view;
  const sizes = [];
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
    ui: { dialog: {
      show: (render, close) => { onClose = close; view = render(); },
      set: (size) => sizes.push(size),
      clear: () => onClose(),
    } },
  };
  return { context, sizes, get commands() { return commands; }, get view() { return view; }, close: () => onClose() };
}

function dialogRows(h) {
  return h.view.props.children[1].props.children.props.children;
}

test("custom dialog renders and number keys directly select the matching option", async () => {
  const h = harness();
  const options = [{ title: "1. model-a:low", value: "0", footer: "AA 29 · $0.07/task" }, { title: "2. model-b:high", value: "1" }];
  const result = showModelDialog(h.context, { title: "Models", current: "0", options });
  assert.deepEqual(h.sizes, [{ size: "xlarge", centered: true }]);
  assert.ok(h.view);
  h.commands.find((c) => c.bind === "2").run();
  assert.equal(await result, "1");
});

test("the selected row paints one continuous band across title and note", async () => {
  const h = harness();
  const options = [
    { title: "1. model-a:low", value: "0", footer: "AA 29 · $0.07/task" },
    { title: "2. model-b:high", value: "1", footer: "AA 40 · $0.30/task" },
  ];
  const result = showModelDialog(h.context, { title: "Models", current: "0", options });
  const rows = dialogRows(h);
  const [first, second] = rows;
  const [firstTitle, firstNote] = first.props.children;
  const [secondTitle, secondNote] = second.props.children;

  assert.equal(first.props.backgroundColor, "chip");
  assert.deepEqual(firstTitle.props.style, { fg: "onchip", bg: "chip" });
  assert.deepEqual(firstNote.props.style, { fg: "onchip", bg: "chip" });
  assert.equal(second.props.backgroundColor, "body");
  assert.deepEqual(secondTitle.props.style, { fg: "white", bg: "body" });
  assert.deepEqual(secondNote.props.style, { fg: "gray", bg: "body" });

  assert.equal(firstNote.props.children(), "AA 29 · $0.07/task");
  assert.ok(firstTitle.props.children().endsWith(" "));
  assert.equal(firstTitle.props.children().length + firstNote.props.children().length, 110);

  h.commands.find((c) => c.bind === "down").run();
  assert.equal(first.props.backgroundColor, "body");
  assert.equal(second.props.backgroundColor, "chip");
  assert.deepEqual(firstTitle.props.style, { fg: "white", bg: "body" });
  assert.deepEqual(secondNote.props.style, { fg: "onchip", bg: "chip" });

  h.commands.find((c) => c.bind === "escape").run();
  assert.equal(await result, undefined);
});

test("escape and external dialog close cancel; arrows and enter select", async () => {
  const options = [{ title: "1. A", value: "0" }, { title: "2. B", value: "1" }];
  let h = harness();
  let result = showModelDialog(h.context, { title: "Models", current: "0", options });
  h.commands.find((c) => c.bind === "down").run();
  h.commands.find((c) => c.bind === "enter").run();
  assert.equal(await result, "1");
  h = harness();
  result = showModelDialog(h.context, { title: "Models", current: "0", options });
  h.commands.find((c) => c.bind === "escape").run();
  assert.equal(await result, undefined);
  h = harness();
  result = showModelDialog(h.context, { title: "Models", current: "0", options });
  h.close();
  assert.equal(await result, undefined);
});

test("F3 cancels and closes the open picker", async () => {
  const h = harness();
  const result = showModelDialog(h.context, { title: "Models", current: "0", options: [{ title: "1. A", value: "0" }] });
  const command = h.commands.find((c) => c.bind === "f3");
  assert.ok(command);
  command.run();
  assert.equal(await result, undefined);
});

test("number shortcuts stop at numberCount while extra rows stay selectable", async () => {
  const h = harness();
  const options = [
    { title: "1. model-a:low", value: "0" },
    { title: "2. model-b:low", value: "1" },
    { title: "3. model-c:high", value: "2" },
  ];
  const result = showModelDialog(h.context, { title: "Models", current: "0", options, numberCount: 1 });
  const binds = h.commands.map((command) => command.bind);
  assert.equal(binds.includes("1"), true);
  assert.equal(binds.includes("2"), false);
  assert.equal(binds.includes("3"), false);
  const footer = h.view.props.children[2].props.children.props.children;
  assert.match(footer, /^1\s/);
  assert.doesNotMatch(footer, /^1 2/);
  h.commands.find((c) => c.bind === "down").run();
  h.commands.find((c) => c.bind === "down").run();
  h.commands.find((c) => c.bind === "enter").run();
  assert.equal(await result, "2");
});

test("automatic-switching status is shown, included rungs are marked, and `a` toggles", async () => {
  const h = harness();
  const options = [{ title: "1. model-a:low", value: "0", label: "fast" }, { title: "2. model-b:high", value: "1", label: "smart" }];
  const result = showModelDialog(h.context, {
    title: "Models", current: "0", options,
    status: { enabled: true, allowed: ["smart"], used: 1, limit: 3, cooldownEndsAt: 0 },
  });
  const header = h.view.props.children[1].props.children.props.children;
  assert.match(header, /Automatic switching: ON/);
  assert.match(header, /1 rung/);
  assert.match(header, /1\/3 used/);
  const rows = h.view.props.children[2].props.children.props.children;
  assert.doesNotMatch(rows[0].props.children[0].props.children(), /●/);
  assert.match(rows[1].props.children[0].props.children(), /●/);
  assert.equal(rows[1].props.children[0].props.style.fg, "blue");
  h.commands.find((c) => c.bind === "down").run();
  assert.equal(rows[1].props.children[0].props.style.fg, "onchip");
  h.commands.find((c) => c.bind === "a").run();
  assert.equal(await result, "@auto:toggle");
});

test("unlimited status displays usage without an artificial limit", async () => {
  const h = harness();
  const result = showModelDialog(h.context, { title: "Models", current: "0", options: [{ title: "A", value: "0" }], status: { enabled: true, allowed: ["a"], used: 4, limit: null, cooldownEndsAt: 0 } });
  const header = h.view.props.children[1].props.children.props.children;
  assert.match(header, /4 switches/);
  assert.doesNotMatch(header, /\/|cooldown/);
  h.commands.find((c) => c.bind === "escape").run();
  await result;
});

test("status off explains the toggle, and no toggle key exists without status", async () => {
  const off = harness();
  const r1 = showModelDialog(off.context, {
    title: "M", current: "0", options: [{ title: "A", value: "a" }],
    status: { enabled: false, allowed: [], used: 0, limit: 3, cooldownEndsAt: 0 },
  });
  const header = off.view.props.children[1].props.children.props.children;
  assert.match(header, /OFF · press a to enable/);
  off.commands.find((c) => c.bind === "a").run();
  assert.equal(await r1, "@auto:toggle");

  const none = harness();
  const r2 = showModelDialog(none.context, { title: "M", current: "0", options: [{ title: "A", value: "a" }] });
  assert.equal(none.commands.some((c) => c.bind === "a"), false);
  none.commands.find((c) => c.bind === "enter").run();
  assert.equal(await r2, "a");
});

test("a pending new-session status says the toggle applies to the new session", async () => {
  const h = harness();
  const result = showModelDialog(h.context, {
    title: "Favourite models · new session", current: "0",
    options: [{ title: "A", value: "0", label: "a" }],
    status: { pending: true, enabled: false, allowed: [], remembered: ["a"], used: 0, limit: null, cooldownEndsAt: 0 },
  });
  const header = h.view.props.children[1].props.children.props.children;
  assert.match(header, /OFF for the new session · press a to enable/);
  assert.doesNotMatch(header, /switches|used/);
  h.commands.find((c) => c.bind === "a").run();
  assert.equal(await result, "@auto:toggle");
});

test("a pending enabled status marks candidates without switch counters", async () => {
  const h = harness();
  const result = showModelDialog(h.context, {
    title: "Favourite models · new session", current: "0",
    options: [{ title: "A", value: "0", label: "a" }, { title: "B", value: "1", label: "b" }],
    status: { pending: true, enabled: true, allowed: ["a"], remembered: ["a"], used: 0, limit: null, cooldownEndsAt: 0 },
  });
  const header = h.view.props.children[1].props.children.props.children;
  assert.match(header, /ON for the new session/);
  assert.match(header, /1 rung/);
  assert.doesNotMatch(header, /switches|used|cooldown/);
  const rows = h.view.props.children[2].props.children.props.children;
  assert.match(rows[0].props.children[0].props.children(), /●/);
  assert.doesNotMatch(rows[1].props.children[0].props.children(), /●/);
  h.commands.find((c) => c.bind === "escape").run();
  await result;
});

test("remembered candidates are not colored or marked while disabled", async () => {
  const h = harness();
  const result = showModelDialog(h.context, { title: "M", current: "0", options: [{ title: "A", value: "0", label: "a" }, { title: "B", value: "1", label: "b" }], status: { enabled: false, allowed: ["b"], remembered: ["b"], used: 0, limit: 3, cooldownEndsAt: 0 } });
  const row = h.view.props.children[2].props.children.props.children[1];
  assert.equal(row.props.children[0].props.style.fg, "white");
  assert.doesNotMatch(row.props.children[0].props.children(), /●/);
  h.commands.find((c) => c.bind === "escape").run();
  await result;
});

test("multi-select prechecks remembered choices and allows changing them", async () => {
  const h = harness();
  const result = showModelDialog(h.context, { title: "Allow", multi: true, initialChecked: ["b", "removed"], options: [{ title: "A", value: "a" }, { title: "B", value: "b" }] });
  const rows = dialogRows(h);
  assert.match(rows[0].props.children[0].props.children(), /\[ \]/);
  assert.match(rows[1].props.children[0].props.children(), /\[x\]/);
  h.commands.find((c) => c.bind === "1").run();
  h.commands.find((c) => c.bind === "2").run();
  h.commands.find((c) => c.bind === "enter").run();
  assert.deepEqual(await result, ["a"]);
});

test("multi-select toggles with space, numbers and mouse, then returns values", async () => {
  const h = harness();
  const result = showModelDialog(h.context, { title: "Allow", current: "0", multi: true, options: [{ title: "A", value: "a" }, { title: "B", value: "b" }] });
  const rows = dialogRows(h);
  assert.match(rows[0].props.children[0].props.children(), /\[ \]/);
  h.commands.find((c) => c.bind === "space").run();
  assert.match(rows[0].props.children[0].props.children(), /\[x\]/);
  h.commands.find((c) => c.bind === "2").run();
  rows[0].props.onMouseUp();
  h.commands.find((c) => c.bind === "enter").run();
  assert.deepEqual(await result, ["b"]);
  const canceled = harness();
  const pending = showModelDialog(canceled.context, { title: "Allow", multi: true, options: [{ title: "A", value: "a" }] });
  canceled.commands.find((c) => c.bind === "f3").run();
  assert.equal(await pending, undefined);
});

test("the edit key is opt-in and resolves the edit sentinel", async () => {
  const options = [{ title: "1. A", value: "0" }];
  const h = harness();
  const result = showModelDialog(h.context, { title: "Models", current: "0", options, edit: true });
  const edit = h.commands.find((command) => command.bind === "e");
  assert.ok(edit);
  assert.match(h.view.props.children[2].props.children.props.children, /e edit/);
  edit.run();
  assert.equal(await result, "@edit");

  const plain = harness();
  const canceled = showModelDialog(plain.context, { title: "Models", current: "0", options });
  assert.equal(plain.commands.some((command) => command.bind === "e"), false);
  assert.doesNotMatch(plain.view.props.children[2].props.children.props.children, /e edit/);
  plain.commands.find((command) => command.bind === "escape").run();
  assert.equal(await canceled, undefined);
});
