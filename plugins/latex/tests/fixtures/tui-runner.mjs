import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { decodePng, encodePng } from "../../src/image.js";
import { fittedBlockRows } from "../../src/blocks.js";
import { publishJob, readCurrent } from "../../src/store.js";
import plugin from "../../tui.js";
import * as dimensions from "./dimensions.mjs";

const root = process.env.HOME;
const img = (seed) => {
  const width = 40, height = 80;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4;
    data[i] = y * 3; data[i + 1] = seed; data[i + 2] = x * 5; data[i + 3] = 255;
  }
  return encodePng({ width, height, data });
};
const pdf = join(root, "test.pdf");
const pages = [join(root, "one.png"), join(root, "two.png")];
writeFileSync(pdf, "%PDF-1.4\n");
pages.forEach((path, i) => writeFileSync(path, img(i * 100)));
publishJob({ pdf, pages, tex: "test", env: process.env });

const slots = new Map(), layers = [];
const compiler = join(root, "compiler.cjs");
writeFileSync(compiler, 'require("node:fs").writeFileSync(process.env.LATEX_PDF, "%PDF-1.4 fake")');
const pagesScript = join(root, "pages.cjs");
writeFileSync(pagesScript, [
  'const { copyFileSync } = require("node:fs");',
  'const outdir = process.argv[4];',
  'copyFileSync(process.argv[2], `${outdir}/page-1.png`);',
  'copyFileSync(process.argv[3], `${outdir}/page-2.png`);',
].join("\n"));
const historyCalls = [];
const context = {
  options: { pdfCommand: [process.execPath, compiler], pdfPasses: 1, pngCommand: [process.execPath, pagesScript, pages[0], pages[1], "{outdir}"] }, renderer: { keyInput: new EventEmitter(), width: 120, height: 34 }, theme: {},
  client: { message: { list: async (input) => {
    historyCalls.push(input);
    return input.cursor
      ? { data: [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "The answer" }] }, { type: "idle", outcome: "succeeded" }], cursor: { next: null } }
      : { data: [{ type: "user", text: "The question" }, { type: "assistant", finish: "tool-calls", content: [{ type: "text", text: "Progress" }] }], cursor: { next: "next" } };
  } } },
  data: { session: { message: { list: () => [
    { id: "msg_user", type: "user", text: "Cached question" },
    { id: "msg_old", type: "assistant", finish: "stop", content: [{ type: "text", text: "Older answer" }] },
    { id: "msg_progress", type: "assistant", finish: "tool-calls", content: [{ type: "text", text: "Working note" }] },
    { id: "msg_new", type: "assistant", finish: "stop", content: [{ type: "text", text: "Newest answer" }] },
  ] } } },
  ui: { slot: (slot) => { slots.set(slot.append, slot); return () => {}; },
    panel: { open: () => true, close: () => {} }, toast: { show() {} }, router: { current: () => ({ sessionID: "ses_test" }) } },
  keymap: { layer: (factory) => { layers.push(factory); } },
};
const cleanup = await plugin.setup(context);
try {
  assert.equal(dimensions.calls, 0, "renderer hook must not run during setup");
  slots.get("app").render();
  const seeded = readCurrent().id;
  layers[0]().commands.find((command) => command.id === "latex.viewer.open").run();
  for (let i = 0; i < 100 && readCurrent().id === seeded; i++) await new Promise((resolve) => setTimeout(resolve, 30));
  const opened = readCurrent();
  assert.notEqual(opened.id, seeded, "opening the viewer must compile and publish the latest reply");
  assert.equal(readFileSync(join(root, "state", "opencode", "latex", "jobs", opened.id, "source.md"), "utf8"), "Newest answer", "opening the viewer must compile the latest reply, not the whole session");
  const tree = slots.get("session.panel").render({ name: "latex.viewer", focused: true });
  assert.equal(dimensions.calls, 1, "renderer hook runs when the panel mounts");
  const layer = layers[1]();
  assert.equal(layer.enabled, true, "panel keymap must be enabled as a boolean");
  assert.equal(layer.commands.find((item) => item.id === "latex.viewer.next").bind, "n");
  assert.equal(layer.commands.find((item) => item.id === "latex.viewer.prev").bind, "p");
  assert.equal(layer.commands.find((item) => item.id === "latex.viewer.first").bind, "home");
  assert.equal(layer.commands.find((item) => item.id === "latex.viewer.last").bind, "end");
  assert.equal(layer.commands.find((item) => item.id === "latex.viewer.screen-down").bind, "space,pagedown");
  assert.equal(layer.commands.find((item) => item.id === "latex.viewer.screen-up").bind, "pageup");
  assert.equal(layer.commands.find((item) => item.id === "latex.viewer.down").bind, "down");
  const command = (id) => layer.commands.find((item) => item.id === `latex.viewer.${id}`).run();
  const find = (node, type) => {
    if (!node) return null;
    if (Array.isArray(node)) return node.map((child) => find(child, type)).find(Boolean);
    if (node.type === type) return node;
    return find(node.props?.children, type);
  };
  const strings = (node) => {
    if (!node) return [];
    if (typeof node === "string") return [node];
    if (Array.isArray(node)) return node.flatMap(strings);
    if (typeof node === "function") return strings(node());
    return strings(node.props?.children);
  };
  const picture = find(tree, "image");
  assert.ok(picture, "rendered page has an image");
  const before = Buffer.from(picture.props.source);
  command("down");
  assert.notDeepEqual(Buffer.from(picture.props.source), before, "down must move first-page crop at 1x");
  const scrolled = Buffer.from(picture.props.source);
  picture.props.onMouseScroll({ scroll: { direction: "down" }, preventDefault() {}, stopPropagation() {} });
  assert.notDeepEqual(Buffer.from(picture.props.source), scrolled, "wheel must move crop");
  const luma = (buffer) => {
    const px = decodePng(buffer).data;
    return 299 * px[0] + 587 * px[1] + 114 * px[2];
  };
  const panelBox = find(tree, "box");
  const darkImage = Buffer.from(picture.props.source);
  assert.equal(panelBox.props.backgroundColor, "#101010", "dark mode starts on");
  command("dark");
  assert.equal(panelBox.props.backgroundColor, undefined, "dark mode toggles off");
  assert.ok(luma(picture.props.source) < luma(darkImage), "turning dark mode off lowers page luminance");
  const lit = Buffer.from(picture.props.source);
  command("dark");
  assert.equal(panelBox.props.backgroundColor, "#101010", "dark mode toggles back on");
  assert.deepEqual(Buffer.from(picture.props.source), darkImage, "turning dark mode on restores the inverted page image");
  command("dark");
  assert.equal(panelBox.props.backgroundColor, undefined, "dark mode is off for the rest of the fixture");
  assert.deepEqual(Buffer.from(picture.props.source), lit, "turning dark mode off restores the page image");
  command("next");
  await new Promise((resolve) => setTimeout(resolve, 100));
  const next = Buffer.from(picture.props.source);
  assert.notDeepEqual(next, scrolled, "next must load the second page");
  command("prev");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(decodePng(picture.props.source).data[1], 0, "previous returns to first page");
  const heading = () => strings(find(tree, "text")).join("");
  assert.match(heading(), /text/, "the viewer starts at text width");
  command("fit"); // text -> page
  assert.match(heading(), /page/, "fit cycles from text to page");
  command("fit"); // page -> width
  assert.match(heading(), /width/, "fit cycles from page to width");
  command("fit"); // width -> text
  assert.match(heading(), /text/, "fit cycles from width to text");
  command("fit"); // text -> page
  assert.match(heading(), /page/, "fit cycles from text to page");
  const displayWidth = () => fittedBlockRows(decodePng(picture.props.source), 118, 30).fit.width;
  const originalWidth = displayWidth();
  command("zoom-in");
  assert.ok(displayWidth() > originalWidth, "zoom must enlarge the paper outline in page mode");
  command("zoom-out");
  assert.equal(displayWidth(), originalWidth, "zooming out must restore the paper outline");
  command("zoom-in");
  const zoomed = Buffer.from(picture.props.source);
  command("down");
  assert.notDeepEqual(Buffer.from(picture.props.source), zoomed, "down must pan a zoomed page");
  command("fit"); // page -> width, resetting zoom and pan
  assert.match(heading(), /width/, "fit cycles from page back to width");
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
  const crop = () => decodePng(picture.props.source);
  command("first");
  assert.deepEqual([crop().data[0], crop().data[1]], [0, 0], "home shows the top of the first page");
  command("screen-down");
  assert.equal(crop().data[0], 60, "space scrolls exactly one screen");
  command("screen-down");
  assert.equal(crop().data[0], 120, "space keeps advancing one screen");
  command("screen-down");
  assert.equal(crop().data[0], 180, "the last screen stops at the page bottom");
  command("screen-down");
  await settle();
  assert.deepEqual([crop().data[0], crop().data[1]], [0, 100], "space at the bottom turns to the next page");
  command("first");
  await settle();
  assert.deepEqual([crop().data[0], crop().data[1]], [0, 0], "home returns to the first page");
  command("last");
  await settle();
  assert.deepEqual([crop().data[0], crop().data[1]], [180, 100], "end shows the bottom of the last page");
  command("screen-up");
  assert.equal(crop().data[0], 120, "PageUp scrolls exactly one screen up");
  command("screen-up");
  assert.equal(crop().data[0], 60, "PageUp keeps retreating one screen");
  command("screen-up");
  assert.equal(crop().data[0], 0, "the first screen stops at the page top");
  command("screen-up");
  await settle();
  assert.deepEqual([crop().data[0], crop().data[1]], [180, 0], "PageUp at the top turns to the previous page's bottom");
  const pickerCommand = layer.commands.find((item) => item.id === "latex.viewer.picker");
  assert.equal(pickerCommand.bind, "m");
  pickerCommand.run();
  const pickerTree = slots.get("session.panel").render({ name: "latex.viewer", focused: true });
  const pickerTexts = strings(pickerTree)
    .filter((text) => text.startsWith("> ") || text.startsWith("  "));
  assert.deepEqual(pickerTexts, [
    "  Whole session (all user inputs and final answers)",
    "> Newest answer",
    "  Working note",
    "  Older answer",
  ], "picker lists the whole session first and cached assistant texts newest first");
  const boxes = [];
  const collectBoxes = (node) => {
    if (!node) return;
    if (Array.isArray(node)) { node.forEach(collectBoxes); return; }
    if (node.type === "box") boxes.push(node);
    collectBoxes(node.props?.children);
  };
  collectBoxes(pickerTree);
  const entries = boxes.filter((box) => box.props?.flexDirection === "column" && box.props?.flexShrink === 0);
  assert.equal(entries.length, pickerTexts.length, "each picker candidate renders as one entry box");
  for (const entry of entries) {
    const spacer = entry.props.children?.[2];
    assert.equal(spacer?.type, "box", "candidates are separated by a spacer box");
    assert.equal(spacer.props?.height, 1);
    assert.equal(spacer.props?.children, undefined, "the spacer row is blank");
  }
  const press = (name) => context.renderer.keyInput.emit("keypress", {
    name, preventDefault() {}, stopPropagation() {},
  });
  press("up");
  const previous = readCurrent().id;
  const sessionCommand = layer.commands.find((item) => item.id === "latex.viewer.session");
  assert.equal(sessionCommand.bind, "s");
  press("return");
  for (let i = 0; i < 100 && readCurrent().id === previous; i++) await new Promise((resolve) => setTimeout(resolve, 30));
  const compiled = readCurrent();
  assert.notEqual(compiled.id, previous, "the whole-session picker entry must publish a document");
  assert.equal(compiled.title, "Session");
  assert.equal(readFileSync(join(root, "state", "opencode", "latex", "jobs", compiled.id, "source.md"), "utf8"), "## User\n\nThe question\n\n## Assistant\n\nThe answer");
  assert.deepEqual(historyCalls, [{ sessionID: "ses_test", order: "asc" }, { sessionID: "ses_test", cursor: "next" }]);
} finally {
  cleanup();
}
