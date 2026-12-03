// Fake-host UI harness for sess-notes. Run through tests/fixtures/loader.mjs,
// which replaces the host packages with tiny deterministic stand-ins.
//
// It drives the real plugin: `/notes` command, dialog render, textarea
// onContentChange, the dialog keymap layer, session metadata and the
// session.deleted subscription.

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import plugin from "../../tui.js";

let checks = 0;
function check(label, condition) {
  assert.ok(condition, label);
  checks += 1;
  console.log(`ok ${checks} - ${label}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = () => sleep(0);

function makeEditor() {
  return {
    isDestroyed: false,
    plainText: "",
    focusCount: 0,
    setText(value) {
      this.plainText = String(value);
    },
    gotoLineEnd() {},
    focus() {
      this.focusCount += 1;
    },
    blur() {},
    newLine() {
      this.plainText += "\n";
    },
    insertText(value) {
      this.plainText += value;
    },
  };
}

function makeHost(options = {}) {
  const sessionID = options.sessionID ?? "ses_test";
  const route = options.route ?? { type: "session", sessionID };
  const title = options.title ?? "Fix the parser";
  let metadata = structuredClone(options.metadata ?? {});
  let updateError = options.updateError ?? null;
  let holdNextUpdate = false;
  let releaseUpdate = null;

  const updates = [];
  const gets = [];
  const toasts = [];
  const copyCalls = [];
  const suspendCalls = [];
  const resumeCalls = [];
  const slots = [];
  const layers = [];
  const events = new Map();

  const dialog = {
    shown: 0,
    render: null,
    onClose: null,
    size: null,
    cleared: 0,
    order: [],
    show(render, onClose) {
      this.shown += 1;
      this.render = render;
      this.onClose = onClose;
      this.order.push("show");
    },
    set(size) {
      this.size = { ...size };
      this.order.push("set");
    },
    clear() {
      this.cleared += 1;
      this.order.push("clear");
      const callback = this.onClose;
      this.onClose = null;
      if (callback) callback();
    },
  };

  const context = {
    renderer: {
      width: 120,
      height: 40,
      suspend() {
        suspendCalls.push(Date.now());
      },
      resume() {
        resumeCalls.push(Date.now());
      },
      copyToClipboardOSC52(text) {
        copyCalls.push(text);
        return options.copyOk !== false;
      },
    },
    theme: {
      text: { base: "#ffffff", muted: "#888888", feedback: { error: { base: "#ff0000" } } },
      hue: { accent: { 200: "#00ffff" } },
      background: { raised: { high: "#111111" } },
    },
    client: {
      session: {
        async get({ sessionID: id }) {
          gets.push(id);
          if (options.sessionFails) throw new Error("Session not found");
          return { data: { id, title, metadata: structuredClone(metadata) } };
        },
        async update({ sessionID: id, metadata: next }) {
          if (holdNextUpdate) {
            holdNextUpdate = false;
            await new Promise((resolve) => {
              releaseUpdate = resolve;
            });
          }
          if (updateError) throw new Error(updateError);
          updates.push({ sessionID: id, metadata: structuredClone(next) });
          metadata = structuredClone(next);
          return { data: { id, title, metadata: structuredClone(metadata) } };
        },
      },
    },
    data: {
      on(name, handler) {
        events.set(name, handler);
        return () => {
          if (events.get(name) === handler) events.delete(name);
        };
      },
    },
    ui: {
      router: { current: () => route },
      toast: {
        show(toast) {
          toasts.push(toast);
        },
      },
      slot(...args) {
        slots.push(args);
        return () => {};
      },
      dialog,
    },
    keymap: {
      layer(factory) {
        const entry = { factory, disposed: false };
        layers.push(entry);
        return () => {
          entry.disposed = true;
        };
      },
    },
  };

  return {
    context,
    dialog,
    layers,
    updates,
    gets,
    toasts,
    copyCalls,
    suspendCalls,
    resumeCalls,
    slots,
    events,
    metadata: () => metadata,
    fire(name, payload) {
      const handler = events.get(name);
      assert.ok(handler, `subscribed to ${name}`);
      handler(payload);
    },
    setUpdateError(value) {
      updateError = value;
    },
    holdNextUpdate() {
      holdNextUpdate = true;
    },
    releaseUpdate() {
      const release = releaseUpdate;
      releaseUpdate = null;
      if (release) release();
    },
    setCopy(ok) {
      context.renderer.copyToClipboardOSC52 = (text) => {
        copyCalls.push(text);
        return ok;
      };
    },
  };
}

function attachRefs(host, node) {
  if (node == null) return;
  if (Array.isArray(node)) {
    for (const child of node) attachRefs(host, child);
    return;
  }
  if (typeof node === "function") return;
  if (node.type === "textarea" && typeof node.props?.ref === "function") {
    const editor = makeEditor();
    host.editor = editor;
    host.textarea = node;
    node.props.ref(editor);
  }
  attachRefs(host, node.props?.children);
}

async function openOn(host) {
  host.cleanup = await plugin.setup(host.context);
  host.setupLayer = host.layers[0].factory();
  host.openCommand = host.setupLayer.commands.find((command) => command.id === "sess-notes.open");
  assert.ok(host.openCommand, "setup layer exposes sess-notes.open");
  assert.equal(host.openCommand.title, "Session notes");
  assert.equal(host.openCommand.palette, true);
  assert.equal(host.openCommand.slash.name, "notes");
  const result = await host.openCommand.run();
  await settle();
  if (host.dialog.shown > 0 && !host.tree) {
    host.tree = host.dialog.render();
    attachRefs(host, host.tree);
    await settle();
  }
  return result;
}

function texts(node, out = []) {
  if (node == null) return out;
  if (Array.isArray(node)) {
    for (const child of node) texts(child, out);
    return out;
  }
  if (typeof node === "function") {
    texts(node(), out);
    return out;
  }
  if (typeof node === "string") {
    out.push(node);
    return out;
  }
  if (node.props && "children" in node.props) texts(node.props.children, out);
  return out;
}

const allText = (host) => texts(host.tree);
const status = (host) =>
  allText(host).find((value) => /bytes|Session deleted|Session no longer exists|Saving…/.test(value)) ?? "";
const lastToast = (host, message) => [...host.toasts].reverse().find((toast) => toast.message === message);

async function press(host, bind) {
  const entry = host.layers[host.layers.length - 1];
  assert.ok(entry, "dialog keymap layer exists");
  const commands = entry.factory().commands;
  const command = commands.find((item) => item.bind === bind);
  assert.ok(command, `dialog layer binds ${bind}`);
  return command.run();
}

// Mirrors the host keymap's dispatch rule: a `false` result (or `{ok:false}`)
// rejects the binding and lets a lower-priority host binding run. Anything
// else, including `undefined` and promises, consumes the key.
function dispatchWithHostFallback(host, bind, onFallback) {
  const entry = host.layers[host.layers.length - 1];
  assert.ok(entry, "dialog keymap layer exists");
  const command = entry.factory().commands.find((item) => item.bind === bind);
  assert.ok(command, `dialog layer binds ${bind}`);
  const result = command.run();
  const rejected = result === false || (result && typeof result === "object" && "ok" in result && !result.ok);
  if (rejected) onFallback?.();
  return result;
}

// The visible action discards copyAll's return value, so judge its reported
// result from the toast it emits. The keyboard shortcut is covered directly.
function clickCopyAll(host) {
  let action = null;
  const walk = (node) => {
    if (node == null || action) return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (typeof node === "function") {
      walk(node());
      return;
    }
    if (typeof node === "string") return;
    if (node.props?.children === "Copy all" && typeof node.props?.onMouseUp === "function") {
      action = node;
      return;
    }
    walk(node.props?.children);
  };
  walk(host.tree);
  assert.ok(action, "the Copy all action is rendered");
  const before = host.toasts.length;
  action.props.onMouseUp({ stopPropagation() {} });
  return host.toasts.slice(before).some((entry) => entry.message === "Copy requested");
}

function typeInto(host, value) {
  host.editor.plainText = value;
  host.textarea.props.onContentChange(value);
}

// Mirrors OpenTUI 0.6.6: defaults merged with the custom bindings by
// name+modifier flags, then aliases expand (enter -> return). A binding with
// string names such as "shift+return" never matches a Kitty key event.
const DEFAULT_TEXTAREA_BINDINGS = [
  { name: "return", action: "newline" },
  { name: "return", meta: true, action: "submit" },
];
const TEXTAREA_KEY_ALIASES = { enter: "return" };

function keyBindingKey(binding) {
  return `${binding.name}:${binding.ctrl ? 1 : 0}:${binding.shift ? 1 : 0}:${binding.meta ? 1 : 0}:${binding.super ? 1 : 0}`;
}

function textareaAction(host, event) {
  const merged = new Map();
  for (const binding of [...DEFAULT_TEXTAREA_BINDINGS, ...host.textarea.props.keyBindings]) {
    merged.set(keyBindingKey(binding), binding);
  }
  const actions = new Map();
  for (const binding of merged.values()) actions.set(keyBindingKey(binding), binding.action);
  for (const binding of merged.values()) {
    const alias = TEXTAREA_KEY_ALIASES[binding.name];
    if (alias) actions.set(keyBindingKey({ ...binding, name: alias }), binding.action);
  }
  return actions.get(keyBindingKey(event));
}

function pressNewline(host, event) {
  assert.equal(textareaAction(host, event), "newline", `textarea maps ${event.name} modifiers to newline`);
  host.editor.newLine();
  host.textarea.props.onContentChange(host.editor.plainText);
  return host.editor.plainText;
}

function snapshotEditorEnv() {
  return { VISUAL: process.env.VISUAL, EDITOR: process.env.EDITOR };
}

function restoreEditorEnv(saved) {
  for (const name of ["VISUAL", "EDITOR"]) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
}

async function withEditorEnv(values, body) {
  const saved = snapshotEditorEnv();
  for (const name of ["VISUAL", "EDITOR"]) {
    if (values[name] === undefined) delete process.env[name];
    else process.env[name] = values[name];
  }
  try {
    return await body();
  } finally {
    restoreEditorEnv(saved);
  }
}

async function withEditorScript(scriptBody, body) {
  const dir = mkdtempSync(join(tmpdir(), "sess-notes-editor-"));
  const script = join(dir, "editor.sh");
  writeFileSync(script, `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
  chmodSync(script, 0o755);
  try {
    return await withEditorEnv({ VISUAL: undefined, EDITOR: script }, () => body(script));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function scenario(label, options, body) {
  console.log(`# ${label}`);
  const host = makeHost(options);
  try {
    await body(host);
  } finally {
    try {
      host.cleanup?.();
    } catch {}
  }
}

// --- load existing notes, dialog shape, close without changes --------------

await scenario("load and layout", {
  metadata: {
    keep: "yes",
    flag: false,
    sessNotes: { version: 1, sessionID: "ses_test", text: "alpha\n  beta ", updated: 1760000000000 },
  },
}, async (host) => {
  await openOn(host);
  const initial = "alpha\n  beta ";
  check("one dialog is shown", host.dialog.shown === 1);
  check("router sessionID used for session.get", host.gets[0] === "ses_test");
  check("existing note text loaded exactly", host.editor.plainText === initial);
  check("textarea autofocuses", host.editor.focusCount >= 1);
  check("dialog is xlarge and centered", host.dialog.size?.size === "xlarge" && host.dialog.size?.centered === true);
  check("dialog.set runs after show", host.dialog.order.indexOf("show") < host.dialog.order.indexOf("set"));
  check("no footer slot is registered", host.slots.length === 0);
  check(
    "setup layer has no global key bindings",
    host.setupLayer.bindings.length === 0 && host.setupLayer.commands.every((command) => !command.bind),
  );
  check("header names the plugin", allText(host).includes("Session notes"));
  check("header carries the session title", allText(host).includes("Fix the parser"));
  check("textarea wraps words", host.textarea.props.wrapMode === "word");
  check("textarea is 16 rows", host.textarea.props.minHeight === 16 && host.textarea.props.maxHeight === 16);
  check("placeholder is What's left?", host.textarea.props.placeholder === "What's left?");
  check("textarea is focused", host.textarea.props.focused === true);
  check(
    "status shows saved time and exact byte count",
    new RegExp(`^Saved \\d\\d:\\d\\d · ${Buffer.byteLength(initial)} bytes$`).test(status(host)),
  );
  const dialogLayer = host.layers[host.layers.length - 1].factory();
  check(
    "dialog binds ctrl+s, ctrl+c, <leader>y, <leader>e, return and escape",
    dialogLayer.commands.map((command) => command.bind).join(",") ===
      "ctrl+s,ctrl+c,<leader>y,<leader>e,return,escape",
  );
  check(
    "ctrl+c is a copy command",
    dialogLayer.commands.find((command) => command.bind === "ctrl+c")?.id === "sess-notes.copy",
  );
  check(
    "return is the newline command, not a submit",
    dialogLayer.commands.find((command) => command.bind === "return")?.id === "sess-notes.newline",
  );
  check(
    "textarea uses OpenTUI key-binding flags for newline keys",
    host.textarea.props.keyBindings
      .map((binding) => `${binding.name}:${binding.ctrl ? 1 : 0}:${binding.shift ? 1 : 0}:${binding.meta ? 1 : 0}:${binding.super ? 1 : 0}:${binding.action}`)
      .sort()
      .join(",") ===
      [
        "j:1:0:0:0:newline",
        "return:0:0:0:0:newline",
        "return:0:0:1:0:newline",
        "return:0:1:0:0:newline",
        "return:1:0:0:0:newline",
      ].sort().join(","),
  );
  check(
    "plain and modified Enter bindings use the newline action",
    [
      { name: "return" },
      { name: "return", shift: true },
      { name: "return", ctrl: true },
      { name: "return", meta: true },
      { name: "j", ctrl: true },
    ].every((expected) =>
      host.textarea.props.keyBindings.some(
        (binding) =>
          binding.name === expected.name &&
          Boolean(binding.ctrl) === Boolean(expected.ctrl) &&
          Boolean(binding.shift) === Boolean(expected.shift) &&
          Boolean(binding.meta) === Boolean(expected.meta) &&
          binding.action === "newline",
      ),
    ),
  );
  check(
    "OpenTUI lookup maps plain and modified Enter/Ctrl+J to newline",
    [
      { name: "return" },
      { name: "return", shift: true },
      { name: "return", ctrl: true },
      { name: "return", meta: true },
      { name: "j", ctrl: true },
    ].every((event) => textareaAction(host, event) === "newline"),
  );
  check(
    "hint shows enter newline, ctrl+s, esc and leader keys",
    allText(host).includes("enter newline · ctrl+s save · esc close · ctrl+c copy · <leader>e edit"),
  );
  check("copy all is a visible action", allText(host).includes("Copy all"));
  check("close is a visible action", allText(host).includes("Close"));
  await press(host, "escape");
  check("escape with no changes closes immediately", host.dialog.cleared === 1);
  check("dialog keymap layer disposed on close", host.layers[host.layers.length - 1].disposed === true);
  check("session.deleted listener removed on close", host.events.size === 0);
  check("no write happened for unchanged notes", host.updates.length === 0);
});

// --- legacy route, explicit save, empty removal ---------------------------

await scenario("explicit save and empty removal", {
  sessionID: "ses_legacy",
  route: { name: "session", params: { sessionID: "ses_legacy" } },
  metadata: { keep: 1, flag: false },
}, async (host) => {
  await openOn(host);
  check("legacy route spelling is accepted", host.gets[0] === "ses_legacy");
  check("a session with no notes opens empty", host.editor.plainText === "");
  check("empty session status is Unsaved", status(host) === "Unsaved · 0 bytes");
  const value = "hello\n  world ";
  typeInto(host, value);
  check("typing marks the note dirty", status(host) === `Unsaved · ${Buffer.byteLength(value)} bytes`);
  await sleep(600);
  check("typing alone does not write", host.updates.length === 0);
  check("typing alone keeps the note Unsaved", status(host) === `Unsaved · ${Buffer.byteLength(value)} bytes`);
  await press(host, "ctrl+s");
  check("ctrl+s wrote exactly once", host.updates.length === 1);
  check("ctrl+s stored the exact text", host.updates[0].metadata.sessNotes.text === value);
  check("ctrl+s kept the dialog open", host.dialog.cleared === 0);
  check("stored entry is owned by the session", host.updates[0].metadata.sessNotes.sessionID === "ses_legacy");
  check(
    "stored entry has version 1 and a timestamp",
    host.updates[0].metadata.sessNotes.version === 1 &&
      Number.isFinite(host.updates[0].metadata.sessNotes.updated),
  );
  check("unrelated metadata keys survived", host.updates[0].metadata.keep === 1 && host.updates[0].metadata.flag === false);
  check(
    "status switches to Saved with the byte count",
    new RegExp(`^Saved \\d\\d:\\d\\d · ${Buffer.byteLength(value)} bytes$`).test(status(host)),
  );
  typeInto(host, "  \n\t");
  check("whitespace text is dirty", status(host).startsWith("Unsaved · "));
  await sleep(600);
  check("whitespace typing alone does not write", host.updates.length === 1);
  await press(host, "ctrl+s");
  check("ctrl+s wrote the emptiness", host.updates.length === 2);
  check("empty text removed the sessNotes key", !("sessNotes" in host.updates[1].metadata));
  check("removal preserved other keys", host.updates[1].metadata.keep === 1 && host.updates[1].metadata.flag === false);
  await sleep(600);
  check("no extra save after the store is clean", host.updates.length === 2);
});

// --- 32 KiB cap -----------------------------------------------------------

await scenario("32 KiB cap", {}, async (host) => {
  await openOn(host);
  const huge = "x".repeat(32769);
  typeInto(host, huge);
  check("over-limit status says Too long", status(host).startsWith("Too long · 32769 bytes"));
  await press(host, "ctrl+s");
  check("over-limit save is refused", host.updates.length === 0);
  check("exact refusal message shown", Boolean(lastToast(host, "Notes are 32769 bytes; the limit is 32768.")));
  check("refused save keeps the dialog open", host.dialog.cleared === 0);
  check("copy still works while over limit", (await press(host, "<leader>y")) === true);
  check("copy used the exact oversized text", host.copyCalls[host.copyCalls.length - 1] === huge);
  typeInto(host, "small enough");
  await press(host, "ctrl+s");
  check("saving resumes once under the cap", host.updates.length === 1 && host.updates[0].metadata.sessNotes.text === "small enough");
  await press(host, "escape");
  check("successful close after the cap case", host.dialog.cleared === 1);
});

// --- copy success and failure ---------------------------------------------

await scenario("copy all", {}, async (host) => {
  await openOn(host);
  const value = "copy\nexact ";
  typeInto(host, value);
  check("Ctrl+C reports success", (await press(host, "ctrl+c")) === true);
  check("Ctrl+C clipboard received the exact text", host.copyCalls[host.copyCalls.length - 1] === value);
  check("Ctrl+C success toast is Copy requested", Boolean(lastToast(host, "Copy requested")));
  check("Ctrl+C did not save or close", host.updates.length === 0 && host.dialog.cleared === 0);
  check("copy reports success", (await press(host, "<leader>y")) === true);
  check("clipboard received the exact text", host.copyCalls[host.copyCalls.length - 1] === value);
  check("success toast is Copy requested", Boolean(lastToast(host, "Copy requested")));
  check("Copy all button still copies", clickCopyAll(host) === true);
  host.setCopy(false);
  check("copy reports failure when the renderer refuses", (await press(host, "<leader>y")) === false);
  check("failure toast is Clipboard unavailable", Boolean(lastToast(host, "Clipboard unavailable")));
  check("copy did not save by itself", host.updates.length === 0);
});

// --- Ctrl+C consumes the key even when copying fails ----------------------

await scenario("Ctrl+C consumes the key when copying fails", { copyOk: false }, async (host) => {
  await openOn(host);
  typeInto(host, "unsaved note");
  let exitCalls = 0;
  const result = dispatchWithHostFallback(host, "ctrl+c", () => {
    exitCalls += 1;
  });
  await settle();
  check("failed Ctrl+C reports Clipboard unavailable", Boolean(lastToast(host, "Clipboard unavailable")));
  check("failed Ctrl+C consumes the host key", result === true && exitCalls === 0);
  check("failed Ctrl+C kept the dialog open", host.dialog.cleared === 0);
  check("failed Ctrl+C wrote nothing", host.updates.length === 0);
});

// --- external editor ------------------------------------------------------

await scenario("external editor success", {}, async (host) => {
  const edited = "edited\nvia editor ";
  await withEditorScript(`printf '%s\\n%s' 'edited' 'via editor ' > "$1"`, async () => {
    await openOn(host);
    typeInto(host, "original");
    await press(host, "<leader>e");
    await sleep(80);
    check("editor shortcut replaced the dialog text", host.editor.plainText === edited);
    check("editor result was saved immediately", host.updates.length === 1 && host.updates[0].metadata.sessNotes.text === edited);
    check("editor result is stored exactly", host.metadata().sessNotes.text === edited);
    check("editor suspended and resumed once", host.suspendCalls.length === 1 && host.resumeCalls.length === 1);
  });
});

await scenario("external editor failure", {}, async (host) => {
  await withEditorScript("exit 1", async () => {
    await openOn(host);
    typeInto(host, "keep me");
    await press(host, "<leader>e");
    check("editor failure toasts", Boolean(lastToast(host, "Failed to open editor.")));
    check("editor failure leaves the text unchanged", host.editor.plainText === "keep me");
    check("editor failure does not save", host.updates.length === 0);
    check("editor failure still suspends and resumes", host.suspendCalls.length === 1 && host.resumeCalls.length === 1);
  });
});

await scenario("external editor missing", {}, async (host) => {
  await withEditorEnv({ VISUAL: undefined, EDITOR: undefined }, async () => {
    await openOn(host);
    typeInto(host, "keep me too");
    await press(host, "<leader>e");
    check("missing editor toasts the setup hint", Boolean(lastToast(host, "Set $VISUAL or $EDITOR to use the editor.")));
    check("missing editor leaves the text unchanged", host.editor.plainText === "keep me too");
    check("missing editor does not suspend the renderer", host.suspendCalls.length === 0 && host.resumeCalls.length === 0);
    check("missing editor does not save", host.updates.length === 0);
  });
});

// Two <leader>e invocations overlap. The first-run marker makes the output
// deterministic; the second editor does not depend on the first still running.
const overlapScript = `dir="$(dirname "$0")"
if mkdir "$dir/first-run" 2>/dev/null; then
  : > "$dir/started"
  : > "$dir/running"
  printf 'first' > "$1"
  sleep 0.35
  rm -f "$dir/running"
else
  sleep 0.03
  printf 'second' > "$1"
fi`;

await scenario("overlapping editor runs keep the newest text", {}, async (host) => {
  await withEditorScript(overlapScript, async (script) => {
    const started = join(dirname(script), "started");
    const running = join(dirname(script), "running");
    const premature = [];
    const resume = host.context.renderer.resume;
    host.context.renderer.resume = () => {
      premature.push(existsSync(running));
      return resume();
    };
    await openOn(host);
    typeInto(host, "original");
    const first = press(host, "<leader>e");
    for (let attempt = 0; attempt < 200 && !existsSync(started); attempt += 1) await sleep(5);
    check("first editor invocation really started", existsSync(started));
    const second = press(host, "<leader>e");
    await Promise.all([first, second]);
    await sleep(100);
    check("overlapping editor run lets the newest text win", host.editor.plainText === "second");
    check("overlapping editor run saved the newest text", host.metadata().sessNotes?.text === "second");
    check("overlapping editor runs suspended and resumed twice", host.suspendCalls.length === 2 && host.resumeCalls.length === 2);
    check("overlapping editor run shows no stale failure", !lastToast(host, "Failed to open editor."));
    check(
      "overlapping editor runs never resume under a live editor",
      premature.length === 2 && premature.every((value) => value === false),
    );
    check(
      "overlapping editor runs keep suspend and resume phases sequential",
      Math.max(...host.suspendCalls) <= Math.min(...host.resumeCalls),
    );
  });
});

await scenario("overlapping editor runs silence a stale failure", {}, async (host) => {
  const staleFailureScript = `dir="$(dirname "$0")"
if mkdir "$dir/first-run" 2>/dev/null; then
  : > "$dir/started"
  sleep 0.35
  exit 1
else
  sleep 0.03
  printf 'newest' > "$1"
fi`;
  await withEditorScript(staleFailureScript, async (script) => {
    const started = join(dirname(script), "started");
    await openOn(host);
    typeInto(host, "original");
    const first = press(host, "<leader>e");
    for (let attempt = 0; attempt < 200 && !existsSync(started); attempt += 1) await sleep(5);
    check("stale-failure editor invocation really started", existsSync(started));
    const second = press(host, "<leader>e");
    await Promise.all([first, second]);
    await sleep(100);
    check("a stale overlapping failure shows no toast", !lastToast(host, "Failed to open editor."));
    check("a stale overlapping failure leaves the newest text", host.editor.plainText === "newest");
    check("a stale overlapping failure saved the newest text", host.metadata().sessNotes?.text === "newest");
  });
});

await scenario("a pending suspend keeps the terminal reserved", {}, async (host) => {
  const pendingScript = `dir="$(dirname "$0")"
if [ ! -e "$dir/first-started" ]; then
  : > "$dir/first-started"
  printf 'first' > "$1"
  sleep 0.15
  : > "$dir/first-done"
else
  sleep 0.02
  printf 'second' > "$1"
  : > "$dir/second-done"
fi`;
  await withEditorScript(pendingScript, async (script) => {
    const dir = dirname(script);
    const firstStarted = join(dir, "first-started");
    const firstDone = join(dir, "first-done");
    await openOn(host);
    typeInto(host, "original");

    let releaseSuspend;
    let suspendCount = 0;
    const realSuspend = host.context.renderer.suspend;
    host.context.renderer.suspend = () => {
      suspendCount += 1;
      if (suspendCount !== 2) return realSuspend();
      return new Promise((resolve) => {
        releaseSuspend = () => {
          realSuspend();
          resolve();
        };
      });
    };

    const first = press(host, "<leader>e");
    for (let attempt = 0; attempt < 200 && !existsSync(firstStarted); attempt += 1) await sleep(5);
    check("first editor invocation really started", existsSync(firstStarted));
    const second = press(host, "<leader>e");
    for (let attempt = 0; attempt < 200 && suspendCount < 2; attempt += 1) await sleep(5);
    check("the second editor suspend is pending", suspendCount === 2);
    for (let attempt = 0; attempt < 200 && !existsSync(firstDone); attempt += 1) await sleep(5);
    check("the first editor finished while the pending suspend is held", existsSync(firstDone));
    await sleep(50);
    check("a pending suspend blocks the real resume", host.resumeCalls.length === 0);
    releaseSuspend();
    await Promise.all([first, second]);
    await sleep(100);
    check("the terminal resumes after the pending run finishes", host.resumeCalls.length === 2);
    check("the pending-suspend run lets the newest text win", host.editor.plainText === "second");
    check("both editor runs suspended", host.suspendCalls.length === 2);
  });
});

await scenario("an editor waits for a pending resume before it starts", {}, async (host) => {
  const secondScript = `dir="$(dirname "$0")"
: > "$dir/running"
printf 'serialized' > "$1"
sleep 0.1
rm -f "$dir/running"`;
  await withEditorScript(secondScript, async (script) => {
    const running = join(dirname(script), "running");
    process.env.EDITOR = "/usr/bin/true";
    await openOn(host);

    let suspended = false;
    let resumeCount = 0;
    let releaseResume = null;
    let signalResume;
    const resumePending = new Promise((resolve) => {
      signalResume = resolve;
    });
    const realSuspend = host.context.renderer.suspend;
    const realResume = host.context.renderer.resume;
    host.context.renderer.suspend = () => {
      suspended = true;
      return realSuspend();
    };
    host.context.renderer.resume = () => {
      resumeCount += 1;
      suspended = false;
      if (resumeCount === 1) {
        signalResume();
        return new Promise((resolve) => {
          releaseResume = () => {
            realResume();
            resolve();
          };
        });
      }
      return realResume();
    };

    const first = press(host, "<leader>e");
    await resumePending;
    await first;
    check("the first resume is still pending", resumeCount === 1 && host.resumeCalls.length === 0);

    process.env.EDITOR = script;
    const second = press(host, "<leader>e");
    await sleep(100);
    check("no editor starts while the resume transition is pending", !existsSync(running));
    check("waiting for the resume transition shows no editor failure", !lastToast(host, "Failed to open editor."));

    releaseResume();
    for (let attempt = 0; attempt < 200 && !existsSync(running); attempt += 1) await sleep(5);
    check("the editor starts after the resume transition settles", existsSync(running));
    check("the terminal is suspended when the editor starts", suspended === true);
    await second;
    check("the serialized run keeps the editor text", host.editor.plainText === "serialized");
    check("the serialized run pairs suspend and resume", host.suspendCalls.length === 2 && host.resumeCalls.length === 2);
  });
});

await scenario("a rejected suspend fails the editor", {}, async (host) => {
  const firstScript = `dir="$(dirname "$0")"
if mkdir "$dir/first-run" 2>/dev/null; then
  : > "$dir/started"
  printf 'first' > "$1"
  sleep 0.15
else
  printf 'edited' > "$1"
fi`;
  await withEditorScript(firstScript, async (script) => {
    const started = join(dirname(script), "started");
    await openOn(host);
    typeInto(host, "original");

    let suspendCalls = 0;
    const realSuspend = host.context.renderer.suspend;
    const realResume = host.context.renderer.resume;
    host.context.renderer.suspend = () => {
      suspendCalls += 1;
      if (suspendCalls === 2) {
        throw new Error("Native scene suspension requires completed terminal setup and no pending transition");
      }
      return realSuspend();
    };
    host.context.renderer.resume = () => realResume();

    const first = press(host, "<leader>e");
    for (let attempt = 0; attempt < 200 && !existsSync(started); attempt += 1) await sleep(5);
    check("the first editor invocation really started", existsSync(started));
    await press(host, "<leader>e");
    check("a rejected suspend reports the editor failure", Boolean(lastToast(host, "Failed to open editor.")));
    await first;
    await sleep(20);
    check("a rejected suspend is attempted once", suspendCalls === 2);
    check("a rejected suspend leaves one real resume", host.resumeCalls.length === 1);
    check("a rejected suspend leaves the note unchanged", host.editor.plainText === "original");
  });
});

await scenario("a transient resume failure is retried", {}, async (host) => {
  await withEditorScript(`printf 'edited' > "$1"`, async () => {
    await openOn(host);
    typeInto(host, "original");

    let suspended = false;
    let attempts = 0;
    const realSuspend = host.context.renderer.suspend;
    const realResume = host.context.renderer.resume;
    host.context.renderer.suspend = () => {
      suspended = true;
      return realSuspend();
    };
    host.context.renderer.resume = () => {
      attempts += 1;
      if (attempts === 1) throw new Error("temporary resume failure");
      suspended = false;
      return realResume();
    };

    await press(host, "<leader>e");
    await sleep(30);
    check("a failed resume is retried once", attempts === 2);
    check("the terminal is active after the resume retry", suspended === false);
    check("the retried resume keeps the editor result", host.editor.plainText === "edited");
    check("the resume retry shows no editor failure", !lastToast(host, "Failed to open editor."));
  });
});

// --- Esc saves before closing, no post-close save -------------------------

await scenario("escape saves then closes", {}, async (host) => {
  await openOn(host);
  const value = "final\nnote";
  typeInto(host, value);
  await press(host, "escape");
  check("escape saved the exact text", host.updates.length === 1 && host.updates[0].metadata.sessNotes.text === value);
  check("escape closed only after the save", host.dialog.cleared === 1);
  await sleep(500);
  check("no delayed save after close", host.updates.length === 1);
});

// --- Escape saves and closes; Enter inserts a newline ---------------------

await scenario("typing then escape saves and closes", {}, async (host) => {
  await openOn(host);
  typeInto(host, "draft");
  await sleep(600);
  check("typing alone does not write before Escape", host.updates.length === 0);
  check("typing alone leaves the note Unsaved", status(host) === "Unsaved · 5 bytes");
  await press(host, "escape");
  check("escape saved the exact text", host.updates.length === 1 && host.updates[0].metadata.sessNotes.text === "draft");
  check("escape stored the note", host.metadata().sessNotes?.text === "draft");
  check("escape closed the dialog", host.dialog.cleared === 1);
  await sleep(500);
  check("no delayed save after escape", host.updates.length === 1);
});

await scenario("modified enter inserts a newline", {}, async (host) => {
  await openOn(host);
  typeInto(host, "a");
  await sleep(600);
  check("typing alone does not write before Ctrl+Enter", host.updates.length === 0);
  const afterNewline = pressNewline(host, { name: "return", ctrl: true });
  check("Ctrl+Enter inserted a newline", afterNewline === "a\n");
  check("Ctrl+Enter kept the dialog open", host.dialog.cleared === 0);
  await sleep(600);
  check("Ctrl+Enter did not save", host.updates.length === 0);
  check("Ctrl+Enter left the note Unsaved", status(host) === "Unsaved · 2 bytes");
  await press(host, "ctrl+s");
  check("Ctrl+S saved the newline text", host.updates.length === 1 && host.updates[0].metadata.sessNotes.text === "a\n");
  check("Ctrl+S kept the dialog open", host.dialog.cleared === 0);
  typeInto(host, "a\nb");
  await press(host, "escape");
  check("escape saved the newest text", host.updates.length === 2 && host.updates[1].metadata.sessNotes.text === "a\nb");
  check("escape closed the dialog", host.dialog.cleared === 1);
});

// --- plain Enter inserts newlines and never saves --------------------------

await scenario("plain enter inserts a newline", {}, async (host) => {
  await openOn(host);
  const after = pressNewline(host, { name: "return" });
  check("plain enter inserted a newline", after === "\n");
  check("plain enter kept the dialog open", host.dialog.cleared === 0);
  check("plain enter wrote nothing", host.updates.length === 0);
  check("plain enter left the note Unsaved", allText(host).includes("Unsaved · 1 byte"));
});

await scenario("plain enter uses the keymap newline command", {}, async (host) => {
  await openOn(host);
  await press(host, "return");
  host.textarea.props.onContentChange(host.editor.plainText);
  check("the return keymap command inserted a newline", host.editor.plainText === "\n");
  check("the return keymap command kept the dialog open", host.dialog.cleared === 0);
  check("the return keymap command wrote nothing", host.updates.length === 0);
  check("the return keymap command left the note Unsaved", allText(host).includes("Unsaved · 1 byte"));
});

await scenario("plain enter newlines save with Ctrl+S", {}, async (host) => {
  await openOn(host);
  typeInto(host, "a");
  const after = pressNewline(host, { name: "return" });
  check("plain enter kept the typed prefix", after === "a\n");
  typeInto(host, "a\nb");
  check("typing after the newline stays Unsaved", status(host) === "Unsaved · 3 bytes");
  await press(host, "ctrl+s");
  check("Ctrl+S saved the multiline text", host.metadata().sessNotes?.text === "a\nb");
  check("Ctrl+S kept the dialog open", host.dialog.cleared === 0);
  await press(host, "escape");
  check("Escape closed after the multiline save", host.dialog.cleared === 1);
});

await scenario("plain enter on an unchanged note writes nothing", {
  metadata: { sessNotes: { version: 1, sessionID: "ses_test", text: "saved", updated: 1 } },
}, async (host) => {
  await openOn(host);
  check("the saved note loaded", host.editor.plainText === "saved");
  const after = pressNewline(host, { name: "return" });
  check("plain enter appended a newline", after === "saved\n");
  check("plain enter did not write", host.updates.length === 0);
  check("the edited note is Unsaved", status(host).includes("Unsaved"));
  check("the dialog stayed open", host.dialog.cleared === 0);
});

// --- save failures keep the dialog open -----------------------------------

await scenario("missing session on save", {}, async (host) => {
  await openOn(host);
  typeInto(host, "keep this");
  host.setUpdateError("Session not found");
  await press(host, "escape");
  check("failed escape save keeps the dialog open", host.dialog.cleared === 0);
  check("status reports the vanished session", status(host).includes("Session no longer exists."));
  check("toast reports the vanished session", Boolean(lastToast(host, "Session no longer exists.")));
});

await scenario("generic save failure", {}, async (host) => {
  await openOn(host);
  typeInto(host, "keep this too");
  host.setUpdateError("network down");
  await press(host, "ctrl+s");
  check("generic failure keeps the dialog open", host.dialog.cleared === 0);
  check("status says Save failed", status(host).startsWith("Save failed · "));
  check("generic failure toast", Boolean(lastToast(host, "Save failed.")));
});

// --- session.deleted disables saving --------------------------------------

await scenario("session deleted while open", {
  metadata: { sessNotes: { version: 1, sessionID: "ses_test", text: "before", updated: 1 } },
}, async (host) => {
  await openOn(host);
  host.fire("session.deleted", { data: { id: "ses_test" } });
  check("deleted status disables saving", status(host).startsWith("Session deleted · ") && status(host).includes("saving disabled"));
  check("deleted toast is shown", Boolean(lastToast(host, "Session deleted")));
  typeInto(host, "after delete");
  await press(host, "ctrl+s");
  check("no write after the session was deleted", host.updates.length === 0);
  check("copy still works after deletion", (await press(host, "<leader>y")) === true);
  check("copy used the post-delete text", host.copyCalls[host.copyCalls.length - 1] === "after delete");
  await press(host, "escape");
  check("escape closes a deleted session without saving", host.dialog.cleared === 1 && host.updates.length === 0);
});

// --- open guards ----------------------------------------------------------

await scenario("session.get fails on open", { sessionFails: true }, async (host) => {
  const opened = await openOn(host);
  check("failed load returns false", opened === false);
  check("failed load does not open a dialog", host.dialog.shown === 0);
  check("failed load toasts an error", Boolean(lastToast(host, "Could not load session notes.")));
});

await scenario("already open", {}, async (host) => {
  await openOn(host);
  const second = await host.openCommand.run();
  check("second /notes is a no-op", second === false && host.dialog.shown === 1);
});

// --- host-side close flushes ----------------------------------------------

await scenario("host-side close flush", {}, async (host) => {
  await openOn(host);
  typeInto(host, "flush me");
  host.dialog.onClose();
  await sleep(60);
  check("host close flushed the dirty text", host.updates.length === 1 && host.updates[0].metadata.sessNotes.text === "flush me");
  check("host close disposed the dialog layer", host.layers[host.layers.length - 1].disposed === true);
  await sleep(500);
  check("no extra save after a host close", host.updates.length === 1);
});

// --- writes are serialized ------------------------------------------------

await scenario("serialized writes", {}, async (host) => {
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "first");
  const first = press(host, "ctrl+s");
  await settle();
  check("status is Saving while the first write is held", status(host).startsWith("Saving… · "));
  typeInto(host, "second");
  const second = press(host, "ctrl+s");
  host.releaseUpdate();
  await first;
  await second;
  check("both writes ran", host.updates.length === 2);
  check("writes ran in enqueue order", host.updates[0].metadata.sessNotes.text === "first");
  check("the later text wins", host.updates[1].metadata.sessNotes.text === "second");
  check("final metadata holds the later text", host.metadata().sessNotes.text === "second");
  check("status settles on Saved", /^Saved \d\d:\d\d · 6 bytes$/.test(status(host)));
});

// --- typing during a save stays unsaved -----------------------------------

await scenario("typing during a save stays unsaved", {}, async (host) => {
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "first");
  const first = press(host, "ctrl+s");
  await settle();
  check("the held save reports Saving", status(host).startsWith("Saving… · "));
  typeInto(host, "second");
  host.releaseUpdate();
  await first;
  await sleep(200);
  check("the first write kept its own value", host.metadata().sessNotes?.text === "first");
  check("typing during the save did not auto-save", host.updates.length === 1);
  check("the newer text stays Unsaved", status(host) === "Unsaved · 6 bytes");
  await press(host, "ctrl+s");
  check("a second Ctrl+S saved the newer text", host.metadata().sessNotes?.text === "second");
});

// --- typing during a held save read ---------------------------------------

await scenario("typing during a held save read", {}, async (host) => {
  let releaseGet, startedGet;
  const started = new Promise((resolve) => {
    startedGet = resolve;
  });
  let hold = false;
  const get = host.context.client.session.get;
  host.context.client.session.get = async (arg) => {
    if (hold) {
      hold = false;
      startedGet();
      await new Promise((resolve) => {
        releaseGet = resolve;
      });
    }
    return get(arg);
  };
  await openOn(host);
  hold = true;
  typeInto(host, "first");
  const saving = press(host, "ctrl+s");
  await started;
  typeInto(host, "second");
  releaseGet();
  const result = await saving;
  await sleep(200);
  check("the held read returned the explicit save", result.ok === true);
  check("the captured first text was saved", host.metadata().sessNotes?.text === "first");
  check("typing during the read did not write", host.updates.length === 1);
  check("the newer text stays Unsaved", status(host) === "Unsaved · 6 bytes");
  check("the dialog stays open", host.dialog.cleared === 0);
});

// --- notes are bound to their session -------------------------------------

await scenario(
  "inherited note is ignored",
  { metadata: { sessNotes: { version: 1, text: "parent private note", updated: 1 } } },
  async (host) => {
    await openOn(host);
    check("an unowned inherited note is not displayed", host.editor.plainText === "");
    check("an inherited note opens as empty", status(host) === "Unsaved · 0 bytes");
    check("an inherited note causes no write", host.updates.length === 0);
  },
);

await scenario(
  "foreign note is ignored",
  {
    sessionID: "ses_child",
    metadata: {
      sessNotes: { version: 1, sessionID: "ses_parent", text: "parent private note", updated: 1 },
    },
  },
  async (host) => {
    await openOn(host);
    check("a note owned by another session is not displayed", host.editor.plainText === "");
    check("a foreign note opens as empty", status(host) === "Unsaved · 0 bytes");
  },
);

// --- route switches while the load is pending -----------------------------

await scenario("route switch during load", {}, async (host) => {
  let release;
  const get = host.context.client.session.get;
  host.context.client.session.get = async (arg) => {
    await new Promise((resolve) => {
      release = resolve;
    });
    return get(arg);
  };
  host.cleanup = await plugin.setup(host.context);
  const command = host.layers[0].factory().commands.find((item) => item.id === "sess-notes.open");
  const opening = command.run();
  host.context.ui.router.current = () => ({ type: "session", sessionID: "ses_other" });
  release();
  const opened = await opening;
  check("a route switch cancels the open", opened === false);
  check("a route switch shows no dialog", host.dialog.shown === 0);
  check("a route switch shows no toast", host.toasts.length === 0);
});

// --- a reverted edit wins over a held save --------------------------------

await scenario("revert wins over a held save", {}, async (host) => {
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "transient");
  const first = press(host, "ctrl+s");
  await settle();
  typeInto(host, "");
  const closing = press(host, "escape");
  host.releaseUpdate();
  await closing;
  await first;
  await sleep(60);
  check("escape closes while the older write is held", host.dialog.cleared === 1);
  check("the revert was written after the held save", host.updates.length === 2);
  check("the held save wrote the transient text first", host.updates[0].metadata.sessNotes.text === "transient");
  check("the revert left no note behind", !("sessNotes" in host.metadata()));
});

await scenario("host close reconciles a reverted held save", {}, async (host) => {
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "transient");
  const first = press(host, "ctrl+s");
  await settle();
  typeInto(host, "");
  host.dialog.onClose();
  host.releaseUpdate();
  await first;
  await sleep(60);
  check("host close wrote the revert after the held save", host.updates.length === 2);
  check("host close left no note behind", !("sessNotes" in host.metadata()));
});

// --- plugin disposal flushes unsaved text ---------------------------------

await scenario("disposal flushes unsaved text", {}, async (host) => {
  await openOn(host);
  const onClose = host.dialog.onClose;
  typeInto(host, "unsaved");
  host.cleanup();
  await sleep(60);
  check("disposal flushed the dirty text", host.updates.length === 1);
  check("disposal stored the exact text", host.updates[0].metadata.sessNotes.text === "unsaved");
  check("the flushed entry is owned by the session", host.updates[0].metadata.sessNotes.sessionID === "ses_test");
  onClose();
  await sleep(400);
  check("a later host close does not write twice", host.updates.length === 1);
});

// --- a settled revert still wins ------------------------------------------

await scenario("settled revert is persisted on close", {}, async (host) => {
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "transient");
  const first = press(host, "ctrl+s");
  await settle();
  typeInto(host, "");
  host.releaseUpdate();
  await first;
  await sleep(500);
  await press(host, "escape");
  check("the settled write closed the dialog", host.dialog.cleared === 1);
  check("the reverted text removed the note", !("sessNotes" in host.metadata()));
  check(
    "the revert was persisted before close",
    host.updates.length >= 2 && !("sessNotes" in host.updates.at(-1).metadata),
  );
});

// --- reopening during a held write repairs the newest text -----------------

await scenario("reopen repairs the newest text", {}, async (host) => {
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "transient");
  const first = press(host, "ctrl+s");
  await settle();
  typeInto(host, "");
  host.dialog.onClose();
  const reopened = await host.openCommand.run();
  check("the dialog reopens after a held save", reopened === true);
  host.tree = host.dialog.render();
  attachRefs(host, host.tree);
  await settle();
  typeInto(host, "newer note");
  await press(host, "ctrl+s");
  host.releaseUpdate();
  await first;
  await sleep(200);
  check(
    "the reopened dialog saved the newer note",
    host.updates.some((update) => update.metadata.sessNotes?.text === "newer note"),
  );
  check("the stale held write was repaired", host.metadata().sessNotes?.text === "newer note");
});

// --- a failed load after a route switch stays silent -----------------------

await scenario("route switch during a failed load", {}, async (host) => {
  let reject;
  host.context.client.session.get = () =>
    new Promise((_, fail) => {
      reject = fail;
    });
  host.cleanup = await plugin.setup(host.context);
  const command = host.layers[0].factory().commands.find((item) => item.id === "sess-notes.open");
  const opening = command.run();
  host.context.ui.router.current = () => ({ type: "session", sessionID: "ses_other" });
  reject(new Error("network error"));
  const opened = await opening;
  check("a failed load after a route switch returns false", opened === false);
  check("a failed load after a route switch shows no toast", host.toasts.length === 0);
  check("a failed load after a route switch shows no dialog", host.dialog.shown === 0);
});

// --- held repair must not resurrect a later clear -------------------------

async function reopen(host) {
  await host.openCommand.run();
  host.tree = host.dialog.render();
  attachRefs(host, host.tree);
  await settle();
}

await scenario("held repair does not resurrect a later clear", {}, async (host) => {
  let releaseRepair, repairStarted;
  const started = new Promise((resolve) => {
    repairStarted = resolve;
  });
  const update = host.context.client.session.update;
  let newerUpdates = 0;
  host.context.client.session.update = async (arg) => {
    if (arg.metadata.sessNotes?.text === "newer" && ++newerUpdates === 2) {
      repairStarted();
      await new Promise((resolve) => {
        releaseRepair = resolve;
      });
    }
    return update(arg);
  };
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "transient");
  const old = press(host, "ctrl+s");
  await settle();
  typeInto(host, "");
  host.dialog.onClose();
  await reopen(host);
  typeInto(host, "newer");
  await press(host, "ctrl+s");
  host.releaseUpdate();
  await old;
  await started;
  await sleep(30);
  typeInto(host, "");
  await press(host, "ctrl+s");
  check("the deliberate clear reached the store", !("sessNotes" in host.metadata()));
  releaseRepair();
  await sleep(100);
  check("the held repair did not resurrect the note", !("sessNotes" in host.metadata()));
});

// --- a reopened baseline clear outranks an old write -----------------------

await scenario("reopened baseline clear wins over an old write", {}, async (host) => {
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "transient");
  const old = press(host, "ctrl+s");
  await settle();
  host.dialog.onClose();
  await reopen(host);
  typeInto(host, "temporary");
  typeInto(host, "");
  await press(host, "escape");
  host.releaseUpdate();
  await old;
  await sleep(100);
  check("the deliberate baseline clear removed the note", !("sessNotes" in host.metadata()));
});

// --- owed repairs still drain after disposal -------------------------------

await scenario("repairs drain after disposal", {}, async (host) => {
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "transient");
  const old = press(host, "ctrl+s");
  await settle();
  typeInto(host, "");
  host.dialog.onClose();
  await reopen(host);
  typeInto(host, "newer");
  await press(host, "ctrl+s");
  host.cleanup();
  host.releaseUpdate();
  await old;
  await sleep(100);
  check("a repair still drains after disposal", host.metadata().sessNotes?.text === "newer");
});

// --- an earlier failure must not erase a newer desired value ---------------

await scenario("failed earlier job keeps the newer desired text", {}, async (host) => {
  let rejectFirst, failureStarted;
  const started = new Promise((resolve) => {
    failureStarted = resolve;
  });
  const update = host.context.client.session.update;
  host.context.client.session.update = async (arg) => {
    if (arg.metadata.sessNotes?.text === "one") {
      failureStarted();
      await new Promise((_, reject) => {
        rejectFirst = reject;
      });
    }
    return update(arg);
  };
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "transient");
  const old = press(host, "ctrl+s");
  await settle();
  typeInto(host, "");
  host.dialog.onClose();
  await reopen(host);
  typeInto(host, "one");
  const failed = press(host, "ctrl+s");
  await started;
  typeInto(host, "two");
  const newer = press(host, "ctrl+s");
  rejectFirst(new Error("network error"));
  await failed;
  await newer;
  check("the newer write survived the earlier failure", host.metadata().sessNotes?.text === "two");
  host.releaseUpdate();
  await old;
  await sleep(100);
  check("the stale write was repaired to the newer text", host.metadata().sessNotes?.text === "two");
});

// --- the newest setup owns writes after a reload ---------------------------

await scenario("a new setup outranks an old in-flight write", {}, async (host) => {
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "transient");
  const old = press(host, "ctrl+s");
  await settle();
  typeInto(host, "");
  host.dialog.onClose();
  await reopen(host);
  typeInto(host, "before reload");
  await press(host, "ctrl+s");
  host.cleanup();
  host.cleanup = await plugin.setup(host.context);
  host.openCommand = host.layers.at(-1).factory().commands.find((item) => item.id === "sess-notes.open");
  await host.openCommand.run();
  host.tree = host.dialog.render();
  attachRefs(host, host.tree);
  await settle();
  typeInto(host, "after reload");
  await press(host, "ctrl+s");
  check("the new setup saved its own text", host.metadata().sessNotes?.text === "after reload");
  host.releaseUpdate();
  await old;
  await sleep(150);
  check("the old in-flight write did not overwrite the new setup", host.metadata().sessNotes?.text === "after reload");
});

// --- typing during the close save stays unsaved ---------------------------

await scenario("typing during the close save stays unsaved", {}, async (host) => {
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "first");
  const closing = press(host, "escape");
  await settle();
  typeInto(host, "second");
  host.releaseUpdate();
  await closing;
  await sleep(550);
  check("the close save left the dialog open", host.dialog.cleared === 0);
  check(
    "only the captured text was written",
    host.updates.length === 1 && host.updates[0].metadata.sessNotes.text === "first",
  );
  check("the newer edit is marked Unsaved", status(host) === "Unsaved · 6 bytes");
  await press(host, "escape");
  check(
    "a second Escape saved the newer text and closed",
    host.dialog.cleared === 1 && host.metadata().sessNotes?.text === "second" && host.updates.length === 2,
  );
});

// --- an immediate reload keeps the disposal flush --------------------------

await scenario("disposal flush survives an immediate reload", {}, async (host) => {
  await openOn(host);
  typeInto(host, "unsaved");
  host.cleanup();
  host.cleanup = await plugin.setup(host.context);
  await sleep(100);
  check("the disposal flush was written", host.updates.length === 1);
  check("the flush survived the reload without a new intent", host.metadata().sessNotes?.text === "unsaved");
});

// --- a held cross-reload repair honours a later clear ----------------------

await scenario("held cross-reload repair honours a later clear", {}, async (host) => {
  let repairStarted, releaseRepair;
  const started = new Promise((resolve) => {
    repairStarted = resolve;
  });
  const update = host.context.client.session.update;
  let newWrites = 0;
  host.context.client.session.update = async (arg) => {
    if (arg.metadata.sessNotes?.text === "new" && ++newWrites === 2) {
      repairStarted();
      await new Promise((resolve) => {
        releaseRepair = resolve;
      });
    }
    return update(arg);
  };
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "transient");
  const old = press(host, "ctrl+s");
  await settle();
  typeInto(host, "");
  host.dialog.onClose();
  host.cleanup();
  host.cleanup = await plugin.setup(host.context);
  host.openCommand = host.layers.at(-1).factory().commands.find((item) => item.id === "sess-notes.open");
  await host.openCommand.run();
  host.tree = host.dialog.render();
  attachRefs(host, host.tree);
  await settle();
  typeInto(host, "new");
  await press(host, "ctrl+s");
  host.releaseUpdate();
  await started;
  typeInto(host, "");
  await press(host, "ctrl+s");
  check("the clear is stored before the held repair lands", !("sessNotes" in host.metadata()));
  releaseRepair();
  await old;
  await sleep(100);
  check("the held repair reconciled to the cleared state", !("sessNotes" in host.metadata()));
});

// --- an owed repair survives a reload --------------------------------

await scenario("an owed repair survives a reload", {}, async (host) => {
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "transient");
  const old = press(host, "ctrl+s");
  await settle();
  typeInto(host, "");
  host.dialog.onClose();
  await reopen(host);
  typeInto(host, "newer");
  await press(host, "ctrl+s");
  host.cleanup();
  host.cleanup = await plugin.setup(host.context);
  host.releaseUpdate();
  await old;
  await sleep(100);
  check("the old write's owed repair survived the reload", host.metadata().sessNotes?.text === "newer");
});

// --- a held repair get still applies the newest clear ---------------------

await scenario("a held repair get still applies the newest clear", {}, async (host) => {
  let holdRepairGet = false;
  let releaseGet;
  let getStarted;
  const started = new Promise((resolve) => {
    getStarted = resolve;
  });
  const get = host.context.client.session.get;
  const update = host.context.client.session.update;
  host.context.client.session.get = async (arg) => {
    if (holdRepairGet) {
      holdRepairGet = false;
      getStarted();
      await new Promise((resolve) => {
        releaseGet = resolve;
      });
    }
    return get(arg);
  };
  host.context.client.session.update = async (arg) => {
    const result = await update(arg);
    if (arg.metadata.sessNotes?.text === "transient") holdRepairGet = true;
    return result;
  };
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "transient");
  const old = press(host, "ctrl+s");
  await settle();
  typeInto(host, "");
  host.dialog.onClose();
  host.cleanup();
  host.cleanup = await plugin.setup(host.context);
  host.openCommand = host.layers.at(-1).factory().commands.find((item) => item.id === "sess-notes.open");
  await host.openCommand.run();
  host.tree = host.dialog.render();
  attachRefs(host, host.tree);
  await settle();
  typeInto(host, "new");
  host.releaseUpdate();
  await started;
  typeInto(host, "");
  await press(host, "escape");
  releaseGet();
  await old;
  await sleep(100);
  check("the held repair get reconciled the newest clear", !("sessNotes" in host.metadata()));
});

// --- a clear during the last held repair wins -----------------------------

await scenario("a clear during the last held repair wins", {}, async (host) => {
  const start = {};
  const resolveStart = {};
  const release = {};
  const count = {};
  for (const name of ["v0", "v1", "v2"]) {
    start[name] = new Promise((resolve) => {
      resolveStart[name] = resolve;
    });
    count[name] = 0;
  }
  const update = host.context.client.session.update;
  host.context.client.session.update = async (arg) => {
    const value = arg.metadata.sessNotes?.text;
    if (value in start && ++count[value] === 2) {
      resolveStart[value]();
      await new Promise((resolve) => {
        release[value] = resolve;
      });
    }
    return update(arg);
  };
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "transient");
  const old = press(host, "ctrl+s");
  await settle();
  typeInto(host, "");
  host.dialog.onClose();
  host.cleanup();
  host.cleanup = await plugin.setup(host.context);
  host.openCommand = host.layers.at(-1).factory().commands.find((item) => item.id === "sess-notes.open");
  await host.openCommand.run();
  host.tree = host.dialog.render();
  attachRefs(host, host.tree);
  await settle();
  typeInto(host, "v0");
  await press(host, "ctrl+s");
  host.releaseUpdate();
  await start.v0;
  typeInto(host, "v1");
  await press(host, "ctrl+s");
  release.v0();
  await start.v1;
  typeInto(host, "v2");
  await press(host, "ctrl+s");
  release.v1();
  await start.v2;
  typeInto(host, "");
  await press(host, "ctrl+s");
  release.v2();
  await old;
  await sleep(100);
  check("the clear during the last held repair won", !("sessNotes" in host.metadata()));
});

// --- a no-op explicit save still converges a drifted store ------------------

await scenario("a no-op explicit save repairs a drifted store", {}, async (host) => {
  await openOn(host);
  typeInto(host, "first");
  await press(host, "ctrl+s");
  check("the first save reached the store", host.metadata().sessNotes?.text === "first");
  // An older writer's repair can clear the store after this dialog observed
  // its baseline. The phase still believes the note is saved.
  await host.context.client.session.update({ sessionID: "ses_test", metadata: {} });
  check("the store drifted behind the dialog", !("sessNotes" in host.metadata()));
  check("the dialog still matches its saved baseline", status(host).includes("Saved"));
  const resave = await press(host, "ctrl+s");
  check("the no-op resave reported success", resave.ok === true);
  await sleep(50);
  check("the no-op resave repaired the store", host.metadata().sessNotes?.text === "first");
  await press(host, "escape");
  await sleep(50);
  check("Escape closed the dialog", host.dialog.cleared === 1);
  check("the repaired text survived close", host.metadata().sessNotes?.text === "first");
});

// --- a no-op Escape close still converges a drifted store ------------------

await scenario("a no-op Escape close repairs a drifted store", {}, async (host) => {
  await openOn(host);
  typeInto(host, "first");
  await press(host, "ctrl+s");
  check("the first save reached the store", host.metadata().sessNotes?.text === "first");
  await host.context.client.session.update({ sessionID: "ses_test", metadata: {} });
  check("the store drifted behind the dialog", !("sessNotes" in host.metadata()));
  await press(host, "escape");
  await sleep(50);
  check("Escape closed the dialog", host.dialog.cleared === 1);
  check("the no-op Escape close repaired the store", host.metadata().sessNotes?.text === "first");
});

// --- host dismissal converges a drifted baseline ---------------------------

await scenario("host dismissal repairs a drifted baseline", {}, async (host) => {
  await openOn(host);
  typeInto(host, "first");
  await press(host, "ctrl+s");
  check("the first save reached the store", host.metadata().sessNotes?.text === "first");
  await host.context.client.session.update({ sessionID: "ses_test", metadata: {} });
  check("the store drifted behind the dialog", !("sessNotes" in host.metadata()));
  host.dialog.onClose();
  await sleep(50);
  check("host dismissal saved the editor text", host.metadata().sessNotes?.text === "first");
});

// --- a failed no-op close repair keeps the dialog open ---------------------

await scenario("a failed no-op Escape repair stays open", {}, async (host) => {
  await openOn(host);
  typeInto(host, "first");
  await press(host, "ctrl+s");
  check("the first save reached the store", host.metadata().sessNotes?.text === "first");
  await host.context.client.session.update({ sessionID: "ses_test", metadata: {} });
  check("the store drifted behind the dialog", !("sessNotes" in host.metadata()));
  host.setUpdateError("temporary save failure");
  await press(host, "escape");
  check("the failed repair kept the dialog open", host.dialog.cleared === 0);
  check("the failure is marked in the status", status(host).includes("Save failed"));
  check("the failure is reported", Boolean(lastToast(host, "Save failed.")));
  check("the failed repair left the store empty", !("sessNotes" in host.metadata()));
});

// --- a superseding in-flight save keeps the no-op close open ---------------

await scenario("a superseded no-op close stays open", {}, async (host) => {
  await openOn(host);
  const get = host.context.client.session.get;
  let releaseGet;
  let startedGet;
  const began = new Promise((resolve) => {
    startedGet = resolve;
  });
  let calls = 0;
  host.context.client.session.get = async (arg) => {
    const snapshot = await get(arg);
    if (++calls === 1) {
      startedGet();
      await new Promise((resolve) => {
        releaseGet = resolve;
      });
    }
    return snapshot;
  };
  const close = press(host, "escape");
  await began;
  host.holdNextUpdate();
  typeInto(host, "first");
  const save = press(host, "ctrl+s");
  await settle();
  typeInto(host, "");
  releaseGet();
  await close;
  check("a superseded close stayed open", host.dialog.cleared === 0);
  check("the superseded close is marked Unsaved", status(host).includes("Unsaved"));
  host.releaseUpdate();
  await save;
  await sleep(100);
  check("the newer in-flight save still landed", host.metadata().sessNotes?.text === "first");
  check("the dialog stayed open after the newer save", host.dialog.cleared === 0);
});

// --- a failed no-op Ctrl+S reports failure --------------------------------

await scenario("a failed no-op Ctrl+S save reports failure", {}, async (host) => {
  await openOn(host);
  typeInto(host, "first");
  await press(host, "ctrl+s");
  check("the first save reached the store", host.metadata().sessNotes?.text === "first");
  await host.context.client.session.update({ sessionID: "ses_test", metadata: {} });
  check("the store drifted behind the dialog", !("sessNotes" in host.metadata()));
  host.setUpdateError("temporary save failure");
  const result = await press(host, "ctrl+s");
  check("the failed no-op save did not report success", result.ok !== true);
  check("the failure is marked in the status", status(host).includes("Save failed"));
  check("the failure is reported", Boolean(lastToast(host, "Save failed.")));
  check("the rejected save left the store empty", !("sessNotes" in host.metadata()));
});

// --- a superseded no-op save cannot mark an edit Saved ---------------------

await scenario("a superseded no-op Ctrl+S stays Unsaved", {}, async (host) => {
  await openOn(host);
  const get = host.context.client.session.get;
  let releaseGet;
  let startedGet;
  const began = new Promise((resolve) => {
    startedGet = resolve;
  });
  let calls = 0;
  host.context.client.session.get = async (arg) => {
    const snapshot = await get(arg);
    if (++calls === 1) {
      startedGet();
      await new Promise((resolve) => {
        releaseGet = resolve;
      });
    }
    return snapshot;
  };
  const old = press(host, "ctrl+s");
  await began;
  typeInto(host, "first");
  const recent = await press(host, "ctrl+s");
  typeInto(host, "");
  check("the newer save reached the store", host.metadata().sessNotes?.text === "first");
  releaseGet();
  const result = await old;
  await sleep(50);
  check("the superseded no-op save reports stale", result.code === "stale");
  check("the superseded no-op save leaves the phase Unsaved", status(host).includes("Unsaved"));
  check("the store still holds the newer text", host.metadata().sessNotes?.text === "first");
});

// --- a stale no-op missing-session error stays inert -----------------------

await scenario("a stale no-op missing-session error stays inert", {}, async (host) => {
  await openOn(host);
  const get = host.context.client.session.get;
  let rejectGet;
  let startedGet;
  const began = new Promise((resolve) => {
    startedGet = resolve;
  });
  let calls = 0;
  host.context.client.session.get = async (arg) => {
    if (++calls === 1) {
      startedGet();
      await new Promise((_, reject) => {
        rejectGet = reject;
      });
    }
    return get(arg);
  };
  const old = press(host, "ctrl+s");
  await began;
  typeInto(host, "first");
  await press(host, "ctrl+s");
  rejectGet(new Error("Session not found"));
  const earlier = await old;
  await sleep(30);
  check("the stale no-op repair reports stale", earlier.code === "stale");
  check("the stale error did not disable saving", !status(host).includes("no longer exists"));
  check("the stale error raised no toast", !lastToast(host, "Session no longer exists."));
  typeInto(host, "second");
  const save = await press(host, "ctrl+s");
  check("a later valid save succeeds", save.ok === true);
  check("the later save wrote the newest text", host.metadata().sessNotes?.text === "second");
});

// --- a stale no-op completion preserves a newer failure --------------------

await scenario("a stale no-op completion preserves a newer failure", {}, async (host) => {
  await openOn(host);
  const get = host.context.client.session.get;
  let releaseGet;
  let startedGet;
  const began = new Promise((resolve) => {
    startedGet = resolve;
  });
  let calls = 0;
  host.context.client.session.get = async (arg) => {
    const snapshot = await get(arg);
    if (++calls === 1) {
      startedGet();
      await new Promise((resolve) => {
        releaseGet = resolve;
      });
    }
    return snapshot;
  };
  const old = press(host, "ctrl+s");
  await began;
  typeInto(host, "first");
  host.setUpdateError("temporary save failure");
  const newer = await press(host, "ctrl+s");
  check("the newer save failed", newer.ok === false);
  check("the failure is visible before release", status(host).includes("Save failed"));
  releaseGet();
  const earlier = await old;
  await sleep(30);
  check("the stale no-op reports stale", earlier.code === "stale");
  check("the stale completion preserved the failure status", status(host).includes("Save failed"));
  check("the stale completion raised no toast", host.toasts.length === 1);
});

// --- a stale no-op does not retry a newer failed save ----------------------

await scenario("a stale no-op does not retry a newer failed save", {}, async (host) => {
  await openOn(host);
  const get = host.context.client.session.get;
  let releaseGet;
  let startedGet;
  const began = new Promise((resolve) => {
    startedGet = resolve;
  });
  let calls = 0;
  host.context.client.session.get = async (arg) => {
    const snapshot = await get(arg);
    if (++calls === 1) {
      startedGet();
      await new Promise((resolve) => {
        releaseGet = resolve;
      });
    }
    return snapshot;
  };
  const update = host.context.client.session.update;
  let attempts = 0;
  host.context.client.session.update = async (arg) => {
    if (++attempts === 1) throw new Error("temporary save failure");
    return update(arg);
  };
  const old = press(host, "ctrl+s");
  await began;
  typeInto(host, "first");
  const newer = await press(host, "ctrl+s");
  check("the newer save failed on one attempt", newer.ok === false && attempts === 1);
  releaseGet();
  const earlier = await old;
  await sleep(50);
  check("the stale no-op reports stale", earlier.code === "stale");
  check("the failed intent was not retried", attempts === 1);
  check("the failed save left no note", !("sessNotes" in host.metadata()));
  check("the failure status survived release", status(host).includes("Save failed"));
});

// --- a failed background repair preserves the newer save -------------------

await scenario("a failed background repair preserves the newer save", {}, async (host) => {
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "old");
  const old = press(host, "ctrl+s");
  await settle();
  typeInto(host, "");
  host.dialog.onClose();
  await reopen(host);
  const get = host.context.client.session.get;
  const update = host.context.client.session.update;
  let failNext = false;
  let failedReads = 0;
  host.context.client.session.update = async (arg) => {
    const result = await update(arg);
    if (arg.metadata.sessNotes?.text === "new") failNext = true;
    return result;
  };
  host.context.client.session.get = async (arg) => {
    if (failNext) {
      failNext = false;
      failedReads += 1;
      throw new Error("transient read failure");
    }
    return get(arg);
  };
  typeInto(host, "new");
  const latest = await press(host, "ctrl+s");
  await sleep(50);
  check("the newer save succeeded", latest.ok === true && host.metadata().sessNotes?.text === "new");
  check("a background repair read failed once", failedReads === 1);
  check("the failed repair did not poison the phase", status(host).includes("Saved"));
  host.releaseUpdate();
  await old;
  await sleep(100);
  check("the older write did not win", host.metadata().sessNotes?.text === "new");
  check("the dialog still shows Saved", status(host).includes("Saved"));
});

// --- a stale close missing-session error stays inert -----------------------

await scenario("a stale close missing-session error stays inert", {}, async (host) => {
  await openOn(host);
  const get = host.context.client.session.get;
  let rejectGet;
  let startedGet;
  const began = new Promise((resolve) => {
    startedGet = resolve;
  });
  let calls = 0;
  host.context.client.session.get = async (arg) => {
    if (++calls === 1) {
      startedGet();
      await new Promise((_, reject) => {
        rejectGet = reject;
      });
    }
    return get(arg);
  };
  const close = press(host, "escape");
  await began;
  typeInto(host, "first");
  const newer = await press(host, "ctrl+s");
  check("the newer save succeeded", newer.ok === true && host.metadata().sessNotes?.text === "first");
  rejectGet(new Error("Session not found"));
  await close;
  await sleep(30);
  check("the stale close stayed open", host.dialog.cleared === 0);
  check("the stale close did not disable saving", !status(host).includes("no longer exists"));
  typeInto(host, "second");
  const save = await press(host, "ctrl+s");
  check("a later valid save succeeds", save.ok === true);
  check("the later save wrote the newest text", host.metadata().sessNotes?.text === "second");
});

// --- a dirty close superseded by a no-op clear stays open ------------------

await scenario("a dirty close superseded by a no-op clear stays open", {}, async (host) => {
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "first");
  const close = press(host, "escape");
  await settle();
  typeInto(host, "");
  const newer = await press(host, "ctrl+s");
  check("the no-op clear reported success", newer.ok === true);
  host.releaseUpdate();
  await close;
  await sleep(100);
  check("the superseded close stayed open", host.dialog.cleared === 0);
  check("the newer clear won", !("sessNotes" in host.metadata()));
  check("the dialog is marked Unsaved", status(host).includes("Unsaved"));
  check("the editor still holds the clear", host.editor.plainText === "");
});

// --- a superseded write error keeps saving enabled ------------------------

await scenario("a superseded write error keeps saving enabled", {}, async (host) => {
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "first");
  const old = press(host, "ctrl+s");
  await settle();
  typeInto(host, "");
  const newer = await press(host, "ctrl+s");
  check("the newer no-op reported success", newer.ok === true);
  host.setUpdateError("Session not found");
  host.releaseUpdate();
  const earlier = await old;
  await sleep(30);
  check("the superseded write reports stale", earlier.code === "stale");
  check("the stale error did not disable saving", !status(host).includes("no longer exists"));
  host.setUpdateError(null);
  typeInto(host, "second");
  const next = await press(host, "ctrl+s");
  check("a later valid save succeeds", next.ok === true);
  check("the later save wrote the newest text", host.metadata().sessNotes?.text === "second");
});

// --- a dirty close superseded by a newer queued save stays open -----------

await scenario("a dirty close superseded by a newer queued save stays open", {}, async (host) => {
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "first");
  const close = press(host, "escape");
  await settle();
  typeInto(host, "second");
  const save = press(host, "ctrl+s");
  typeInto(host, "first");
  host.releaseUpdate();
  await close;
  await save;
  await sleep(100);
  check("the superseded close stayed open", host.dialog.cleared === 0);
  check("the editor kept the reverted text", host.editor.plainText === "first");
  check("the newer save won", host.metadata().sessNotes?.text === "second");
  check("the dialog is marked Unsaved", status(host).includes("Unsaved"));
});

// --- a delayed response cannot revive an older queued write --------------

await scenario("delayed newer response repairs after an older write clobbers", {}, async (host) => {
  let releaseResponse, responseStarted;
  const committed = new Promise((resolve) => {
    responseStarted = resolve;
  });
  const update = host.context.client.session.update;
  host.context.client.session.update = async (arg) => {
    const result = await update(arg);
    if (arg.metadata.sessNotes?.text === "newer") {
      responseStarted();
      await new Promise((resolve) => {
        releaseResponse = resolve;
      });
    }
    return result;
  };
  await openOn(host);
  host.holdNextUpdate();
  typeInto(host, "transient");
  const old = press(host, "ctrl+s");
  await settle();
  typeInto(host, "");
  host.dialog.onClose();
  await reopen(host);
  typeInto(host, "newer");
  const newer = press(host, "ctrl+s");
  await committed;
  check("the newer commit reached the store before its response", host.metadata().sessNotes?.text === "newer");
  host.releaseUpdate();
  await old;
  await sleep(50);
  releaseResponse();
  await newer;
  await sleep(150);
  check("the delayed older responses did not overwrite the newer note", host.metadata().sessNotes?.text === "newer");
});

// --- editing during Escape's save read stays open -------------------------

await scenario("editing during the escape save read stays unsaved", {}, async (host) => {
  let releaseGet, startedGet;
  const started = new Promise((resolve) => {
    startedGet = resolve;
  });
  let hold = false;
  const get = host.context.client.session.get;
  host.context.client.session.get = async (arg) => {
    if (hold) {
      hold = false;
      startedGet();
      await new Promise((resolve) => {
        releaseGet = resolve;
      });
    }
    return get(arg);
  };
  await openOn(host);
  hold = true;
  typeInto(host, "first");
  const closing = press(host, "escape");
  await started;
  typeInto(host, "second");
  releaseGet();
  await closing;
  await sleep(550);
  check("the dialog stayed open after the held escape save", host.dialog.cleared === 0);
  check("the captured text is the stored text", host.metadata().sessNotes?.text === "first");
  check("the newer edit is marked Unsaved", status(host) === "Unsaved · 6 bytes");
  await press(host, "escape");
  check("a second Escape saved the newer text", host.metadata().sessNotes?.text === "second");
  check("a second Escape closed the dialog", host.dialog.cleared === 1);
});

console.log(`# PASS ${checks} checks`);
