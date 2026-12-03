import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Source-substitution harness: fake the JSX runtime and Solid signals, keep
// the real dialog logic.
const source = (await readFile(new URL("../rung.js", import.meta.url), "utf8"))
  .replace('import { jsx } from "@opentui/solid/jsx-runtime";', 'const jsx = (type, props) => typeof type === "function" ? type(props) : ({ type, props });')
  .replace('import { createSignal } from "solid-js";', 'const createSignal = (initial) => { let v = initial; return [() => v, (next) => { v = typeof next === "function" ? next(v) : next; }]; };');
const { cleanField, showRungEditor } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

function walk(node, visit) {
  if (!node || typeof node !== "object") return;
  visit(node);
  const children = node.props?.children;
  const list = Array.isArray(children) ? children : children == null ? [] : [children];
  for (const child of list) walk(child, visit);
}

function open(label = "", note = "") {
  const layers = [], sets = [], inputs = [];
  let tree;
  const context = {
    renderer: { width: 120 },
    theme: {
      text: { base: "#fff", muted: "#888" },
      hue: { accent: { 200: "#f00" } },
      surface: () => ({ text: { base: "#fff", muted: "#888" } }),
    },
    keymap: { layer: (factory) => { layers.push(factory()); return () => {}; } },
    ui: { dialog: { show: (render) => { tree = render(); }, clear: () => {}, set: (options) => sets.push(options) } },
  };
  const result = showRungEditor(context, { label, note });
  walk(tree, (node) => {
    if (node.type !== "input") return;
    const element = { value: "", focused: 0, focus() { this.focused += 1; } };
    node.props.ref?.(element);
    inputs.push({ props: node.props, element });
  });
  const command = (bind) => layers[0].commands.find((entry) => entry.bind === bind);
  return { result, inputs, sets, command };
}

test("cleanField collapses whitespace, trims, and treats blank as empty", () => {
  assert.equal(cleanField("  slower   but deeper "), "slower but deeper");
  assert.equal(cleanField(""), "");
  assert.equal(cleanField("   \n\t "), "");
  assert.equal(cleanField(null), "");
});

test("both columns are prefilled and enter saves the cleaned values in a wide dialog", async () => {
  const editor = open("deep", "128k · $1/$5");
  assert.deepEqual(editor.sets, [{ size: "xlarge", centered: true }]);
  assert.deepEqual(editor.inputs.map((input) => input.element.value), ["deep", "128k · $1/$5"]);

  editor.inputs[0].props.onInput("  deeper  ");
  editor.inputs[1].props.onInput("  my   note ");
  editor.inputs[0].props.onSubmit();

  assert.deepEqual(await editor.result, { action: "save", label: "deeper", note: "my note" });
});

test("empty fields save as cleared values", async () => {
  const editor = open("deep", "note");
  editor.inputs[0].props.onInput("");
  editor.inputs[1].props.onInput("   ");
  editor.inputs[0].props.onSubmit();

  assert.deepEqual(await editor.result, { action: "save", label: "", note: "" });
});

test("escape cancels without values", async () => {
  const editor = open("deep", "note");
  editor.command("escape").run();

  assert.deepEqual(await editor.result, { action: "cancel" });
});

test("tab and shift+tab move focus between the name and the note", () => {
  const editor = open("deep", "note");
  assert.deepEqual(editor.inputs.map((input) => input.props.focused), [true, false]);

  editor.command("tab").run();
  assert.deepEqual(editor.inputs.map((input) => input.props.focused), [false, true]);

  editor.command("shift+tab").run();
  assert.deepEqual(editor.inputs.map((input) => input.props.focused), [true, false]);
  assert.deepEqual(editor.inputs.map((input) => input.element.value), ["deep", "note"]);
});
