import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const storeURL = new URL("../ladder-store.js", import.meta.url).href;
const catalogURL = new URL("../catalog.js", import.meta.url).href;
// ladder-editor.js imports JSX/Solid only for its dialog; strip that so the note
// helper can be imported here without the host runtime.
const editorSource = (await readFile(new URL("../ladder-editor.js", import.meta.url), "utf8"))
  .replace('import { jsx } from "@opentui/solid/jsx-runtime";', 'const jsx = (type, props) => typeof type === "function" ? type(props) : ({ type, props });')
  .replace('import { createSignal } from "solid-js";', 'const createSignal = (initial) => { let v = initial; return [() => v, (next) => { v = typeof next === "function" ? next(v) : next; }]; };')
  .replace('import { normalizeLadder } from "./ladder-store.js";', `import { normalizeLadder } from ${JSON.stringify(storeURL)};`);
const editorURL = `data:text/javascript;base64,${Buffer.from(editorSource).toString("base64")}`;
const source = (await readFile(new URL("../tui.js", import.meta.url), "utf8"))
  .replace('import { Plugin } from "@opencode/plugin/tui";', 'const Plugin = { define: (plugin) => plugin };')
  .replace('import { catalogRows, effortChoices, entryFromModel, filterCatalog } from "./catalog.js";', `import { catalogRows, effortChoices, entryFromModel, filterCatalog } from ${JSON.stringify(catalogURL)};`)
  .replace('import { FavModelsRpc } from "./control.js";', 'const FavModelsRpc = { id: "fav-models" };')
  .replace('import { createModelPicker, syncAutoComposer } from "./command.js";', 'const createModelPicker = (context, deps) => { context.deps = deps; return { pick: (delta) => context.picks.push(delta) }; }; const syncAutoComposer = (context, entry) => context.syncComposer(entry);')
  .replace('import { showModelDialog } from "./dialog.js";', 'const showModelDialog = (context, args) => context.select(args);')
  .replace('import { setEntryFields, showLadderEditor } from "./ladder-editor.js";', `import { setEntryFields } from ${JSON.stringify(editorURL)}; const showLadderEditor = (context, args) => context.edit(args);`)
  .replace('import { showRungEditor } from "./rung.js";', 'const showRungEditor = (context, args) => context.rung(args);')
  .replace('import { addEntry, readLadder, writeLadder } from "./ladder-store.js";', `import { addEntry } from ${JSON.stringify(storeURL)}; const readLadder = () => globalThis.__favTestRead ? globalThis.__favTestRead() : globalThis.__favTestLadder; const writeLadder = (next) => { globalThis.__favTestWritten = next; globalThis.__favTestLadder = next; };`);
const { default: plugin } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

// The control starts off and flips as the plugin enables or disables it. The
// pre-check status read is not recorded, so call assertions stay focused on the
// operation under test.
function autoOff(h, allowed = ["fast"]) {
  let enabled = false;
  h.rpc.status = async (input) => {
    if (enabled) h.calls.push(["status", input]);
    return { sessionID: input.sessionID, enabled, allowed: enabled ? allowed : [], used: 0, limit: 3, cooldownEndsAt: 0 };
  };
  const enable = h.rpc.enable;
  h.rpc.enable = async (input) => {
    const result = await enable(input);
    enabled = true;
    return result;
  };
  const disable = h.rpc.disable;
  h.rpc.disable = async (input) => {
    const result = await disable(input);
    enabled = false;
    return result;
  };
}

async function harness(route = { type: "session", sessionID: "ses_a" }, options = {}) {
  let commands, disposed = 0;
  const calls = [], toasts = [], picks = [], selections = [], edits = [], rungs = [];
  const dialogs = [], dialogSets = [], syncCalls = [], listCalls = [];
  const rpc = {
    disable: async (input) => {
      calls.push(["disable", input]);
      return { sessionID: input.sessionID, enabled: false };
    },
    enable: async (input) => {
      calls.push(["enable", input]);
      return { sessionID: input.sessionID, enabled: true, allowed: input.labels, initial: globalThis.__favTestLadder.entries.find((entry) => entry.label === input.labels[0]) };
    },
    status: async (input) => {
      calls.push(["status", input]);
      return { sessionID: input.sessionID, enabled: true, allowed: ["fast"], used: 0, limit: 3, cooldownEndsAt: 0 };
    },
  };
  const context = {
    picks, route, calls, selections, edits, rungs, dialogs, rpc,
    renderer: { width: options.width ?? 120 },
    syncComposer: async (entry) => { calls.push(["composer", entry]); return true; },
    select: async (args) => { selections.push(args); return undefined; },
    edit: async (args) => {
      edits.push(args);
      if (Array.isArray(context.editResults) && context.editResults.length) return context.editResults.shift();
      return context.editResult ?? { action: "close" };
    },
    rung: async (args) => {
      rungs.push(args);
      return context.rungResults?.shift() ?? { action: "cancel" };
    },
    dialogSelect: async (args) => {
      dialogs.push(args);
      return context.selectAnswers?.shift();
    },
    ui: {
      router: { current: () => context.route },
      toast: { show: (toast) => toasts.push(toast) },
      dialog: {
        select: (args) => context.dialogSelect(args),
        set: (options) => dialogSets.push(options),
      },
    },
    data: {
      location: {
        default: () => options.location ?? { directory: "/work" },
        model: {
          sync: async (location) => {
            syncCalls.push(location);
            if (options.syncError) throw options.syncError;
          },
          list: (location) => {
            listCalls.push(location);
            return options.models ?? [];
          },
          invalidate: () => {},
        },
      },
    },
    client: { rpc: (definition) => {
      calls.push(["rpc", definition.id]);
      return rpc;
    } },
    keymap: { layer: (factory) => { commands = factory().commands; return () => { disposed++; }; } },
  };
  const cleanup = await plugin.setup(context);
  return { context, commands, rpc, calls, toasts, picks, selections, edits, rungs, dialogs, dialogSets, syncCalls, listCalls, cleanup, disposed: () => disposed };
}

test("F3 and the ladder editor are the menu entries and opening them leaves automatic switching untouched", async () => {
  const h = await harness();
  assert.deepEqual(h.commands.map(({ id, bind, palette }) => [id, bind, palette]), [
    ["fav-models.show", "f3", true],
    ["fav-models.edit", undefined, true],
  ]);
  await h.commands[0].run();
  assert.deepEqual(h.picks, [0]);
  assert.deepEqual(h.calls, [], "opening the menu must not change the session control");
});

test("the palette editor opens on the ladder and persists mutations", async () => {
  globalThis.__favTestLadder = { version: 1, cursor: 0, entries: [{ label: "fast", providerID: "acme", modelID: "a" }] };
  delete globalThis.__favTestWritten;
  const h = await harness();
  h.context.editResult = { action: "close" };

  await h.commands.find((command) => command.id === "fav-models.edit").run();

  assert.equal(h.edits.length, 1);
  assert.equal(h.edits[0].ladder.entries[0].label, "fast");
  h.edits[0].onMove({ version: 1, cursor: 0, entries: [] });
  assert.deepEqual(globalThis.__favTestWritten, { version: 1, cursor: 0, entries: [] });
  h.edits[0].onDelete({ version: 1, cursor: 0, entries: [] });
  assert.deepEqual(globalThis.__favTestWritten, { version: 1, cursor: 0, entries: [] });
  assert.equal(h.toasts.length, 0);
  delete globalThis.__favTestLadder;
  delete globalThis.__favTestWritten;
});

test("n opens the rung editor with both fields and saves the name and right-hand text", async () => {
  globalThis.__favTestLadder = { version: 1, cursor: 1, entries: [
    { label: "fast", providerID: "acme", modelID: "a" },
    { label: "deep", providerID: "acme", modelID: "b", note: "128k · $1/$5" },
  ] };
  delete globalThis.__favTestWritten;
  const h = await harness();
  h.context.editResults = [{ action: "edit", index: 1, label: "deep", note: "128k · $1/$5" }, { action: "close" }];
  h.context.rungResults = [{ action: "save", label: "  deeper  ", note: "  my   note " }];

  await editCommand(h).run();

  assert.deepEqual(h.rungs, [{ label: "deep", note: "128k · $1/$5" }]);
  assert.equal(globalThis.__favTestLadder.entries[1].label, "deeper");
  assert.equal(globalThis.__favTestLadder.entries[1].note, "my note");
  assert.equal(h.edits.length, 2, "the editor reopens after saving the rung");
  assert.equal(h.edits[1].ladder.entries[1].label, "deeper");
  assert.equal(h.edits[1].ladder.entries[1].note, "my note");
  delete globalThis.__favTestLadder;
  delete globalThis.__favTestWritten;
});

test("a cancelled rung edit is not persisted", async () => {
  globalThis.__favTestLadder = { version: 1, cursor: 0, entries: [
    { label: "fast", providerID: "acme", modelID: "a", note: "keep me" },
  ] };
  delete globalThis.__favTestWritten;
  const h = await harness();
  h.context.editResults = [{ action: "edit", index: 0, label: "fast", note: "keep me" }, { action: "close" }];
  h.context.rungResults = [{ action: "cancel" }];

  await editCommand(h).run();

  assert.equal(h.rungs.length, 1);
  assert.equal(globalThis.__favTestWritten, undefined, "cancel must not write the ladder");
  assert.equal(h.edits[1].ladder.entries[0].label, "fast");
  assert.equal(h.edits[1].ladder.entries[0].note, "keep me");
  delete globalThis.__favTestLadder;
  delete globalThis.__favTestWritten;
});

test("empty fields clear both columns", async () => {
  globalThis.__favTestLadder = { version: 1, cursor: 0, entries: [
    { label: "fast", providerID: "acme", modelID: "a", note: "old" },
  ] };
  delete globalThis.__favTestWritten;
  const h = await harness();
  h.context.editResults = [{ action: "edit", index: 0, label: "fast", note: "old" }, { action: "close" }];
  h.context.rungResults = [{ action: "save", label: "  ", note: "   " }];

  await editCommand(h).run();

  assert.equal("label" in globalThis.__favTestLadder.entries[0], false);
  assert.equal("note" in globalThis.__favTestLadder.entries[0], false);
  assert.equal("label" in h.edits[1].ladder.entries[0], false);
  assert.equal("note" in h.edits[1].ladder.entries[0], false);
  delete globalThis.__favTestLadder;
  delete globalThis.__favTestWritten;
});

const CATALOG = [
  {
    providerID: "acme",
    modelID: "model-a-2026-01-01",
    name: "Model A 2026-01-01",
    variants: [{ id: "medium" }, { id: "high" }],
    cost: [{ input: 1, output: 5 }],
    limit: { context: 200000 },
    capabilities: { input: ["image", "document_pdf"], output: ["text"] },
    status: "active",
    enabled: true,
  },
  {
    providerID: "acme",
    modelID: "model-b",
    name: "Model B",
    variants: [],
    enabled: true,
  },
];

function editCommand(h) {
  return h.commands.find((command) => command.id === "fav-models.edit");
}

test("a adds a catalog model and effort, persists the rung and reopens the editor", async () => {
  globalThis.__favTestLadder = { version: 1, cursor: 0, entries: [{ label: "old", providerID: "acme", modelID: "old-model" }] };
  delete globalThis.__favTestWritten;
  const h = await harness(undefined, { models: CATALOG });
  h.context.editResults = [{ action: "add" }, { action: "close" }];
  h.context.selectAnswers = ["0", "medium"];

  await editCommand(h).run();

  assert.deepEqual(h.syncCalls, [{ directory: "/work" }]);
  assert.deepEqual(h.listCalls, [{ directory: "/work" }]);
  assert.equal(h.edits.length, 2, "the editor reopens after adding");
  assert.equal(h.edits[1].ladder.entries.at(-1).label, "model-a-med");
  assert.equal(h.edits[1].ladder.cursor, 1);
  assert.equal(h.dialogs.length, 2);
  assert.equal(h.dialogs[0].title, "Add a model to the ladder");
  assert.deepEqual(h.dialogs[0].options.map((option) => option.value), ["0", "1"]);
  const catalogRow = h.dialogs[0].options[0];
  assert.match(catalogRow.footer, /^acme\/model-a-2026-01-01 · ctx 200k/);
  assert.equal(catalogRow.searchFooter, catalogRow.footer, "the right column survives filtering");
  assert.equal(catalogRow.description, undefined, "metadata is not stacked under the title");
  assert.equal(catalogRow.titleWidth, 60, "wide terminals reserve room for the right column");
  assert.deepEqual(h.dialogSets, [{ size: "xlarge" }], "the catalog opens at the widest dialog size");
  assert.deepEqual(
    h.dialogs[0].search("vision", h.dialogs[0].options).map((option) => option.value),
    ["0"],
  );
  assert.deepEqual(h.dialogs[1].options, [
    { value: "", title: "default (no effort)" },
    { value: "medium", title: "medium" },
    { value: "high", title: "high" },
  ]);
  assert.deepEqual(globalThis.__favTestWritten.entries.at(-1), {
    label: "model-a-med",
    providerID: "acme",
    modelID: "model-a-2026-01-01",
    variant: "medium",
    note: "ctx 200k · $1/$5 · vision · pdf",
  });
  assert.equal(globalThis.__favTestWritten.cursor, 1);
  assert.equal(h.toasts.at(-1).message, "added model-a-med");
  assert.equal(h.toasts.at(-1).variant, "info");
  delete globalThis.__favTestLadder;
  delete globalThis.__favTestWritten;
});

test("catalog rows shrink the title budget on narrow terminals", async () => {
  globalThis.__favTestLadder = { version: 1, cursor: 0, entries: [] };
  delete globalThis.__favTestWritten;
  const h = await harness(undefined, { models: CATALOG, width: 80 });
  h.context.editResults = [{ action: "add" }, { action: "close" }];
  h.context.selectAnswers = ["0", "medium"];

  await editCommand(h).run();

  assert.equal(h.dialogs[0].options[0].titleWidth, 20);
  assert.equal(h.dialogs[0].options[0].footer, h.dialogs[0].options[0].searchFooter);
  delete globalThis.__favTestLadder;
  delete globalThis.__favTestWritten;
});

test("cancelling the catalog select returns to the editor without writing", async () => {
  globalThis.__favTestLadder = { version: 1, cursor: 0, entries: [{ label: "old", providerID: "acme", modelID: "old-model" }] };
  delete globalThis.__favTestWritten;
  const h = await harness(undefined, { models: CATALOG });
  h.context.editResults = [{ action: "add" }, { action: "close" }];
  h.context.selectAnswers = [undefined];

  await editCommand(h).run();

  assert.equal(h.dialogs.length, 1);
  assert.equal(h.edits.length, 2);
  assert.equal(globalThis.__favTestWritten, undefined);
  assert.equal(h.toasts.length, 0);
  delete globalThis.__favTestLadder;
  delete globalThis.__favTestWritten;
});

test("cancelling the effort select returns to the editor without writing", async () => {
  globalThis.__favTestLadder = { version: 1, cursor: 0, entries: [{ label: "old", providerID: "acme", modelID: "old-model" }] };
  delete globalThis.__favTestWritten;
  const h = await harness(undefined, { models: CATALOG });
  h.context.editResults = [{ action: "add" }, { action: "close" }];
  h.context.selectAnswers = ["0", undefined];

  await editCommand(h).run();

  assert.equal(h.dialogs.length, 2);
  assert.equal(h.edits.length, 2);
  assert.equal(globalThis.__favTestWritten, undefined);
  assert.equal(h.toasts.length, 0);
  delete globalThis.__favTestLadder;
  delete globalThis.__favTestWritten;
});

test("a duplicate catalog label gets a -2 suffix", async () => {
  globalThis.__favTestLadder = { version: 1, cursor: 0, entries: [{ label: "model-a-med", providerID: "acme", modelID: "other" }] };
  delete globalThis.__favTestWritten;
  const h = await harness(undefined, { models: CATALOG });
  h.context.editResults = [{ action: "add" }, { action: "close" }];
  h.context.selectAnswers = ["0", "medium"];

  await editCommand(h).run();

  assert.equal(globalThis.__favTestWritten.entries.at(-1).label, "model-a-med-2");
  delete globalThis.__favTestLadder;
  delete globalThis.__favTestWritten;
});

test("a model without variants is added without an effort dialog", async () => {
  globalThis.__favTestLadder = { version: 1, cursor: 0, entries: [{ label: "old", providerID: "acme", modelID: "old-model" }] };
  delete globalThis.__favTestWritten;
  const h = await harness(undefined, { models: CATALOG });
  h.context.editResults = [{ action: "add" }, { action: "close" }];
  h.context.selectAnswers = ["1"];

  await editCommand(h).run();

  assert.equal(h.dialogs.length, 1);
  const entry = globalThis.__favTestWritten.entries.at(-1);
  assert.equal(entry.label, "model-b");
  assert.equal(entry.modelID, "model-b");
  assert.equal("variant" in entry, false);
  delete globalThis.__favTestLadder;
  delete globalThis.__favTestWritten;
});

test("an empty catalog reports it and returns to the editor", async () => {
  const h = await harness(undefined, { models: [] });
  h.context.editResults = [{ action: "add" }, { action: "close" }];

  await editCommand(h).run();

  assert.equal(h.dialogs.length, 0);
  assert.equal(h.edits.length, 2);
  assert.equal(h.toasts.at(-1).variant, "warning");
  assert.match(h.toasts.at(-1).message, /no models are available/);
});

test("a catalog sync failure reports it and returns to the editor", async () => {
  const h = await harness(undefined, { models: CATALOG, syncError: new Error("offline") });
  h.context.editResults = [{ action: "add" }, { action: "close" }];

  await editCommand(h).run();

  assert.equal(h.dialogs.length, 0);
  assert.equal(h.edits.length, 2);
  assert.equal(h.toasts.at(-1).variant, "error");
  assert.match(h.toasts.at(-1).message, /failed to load the model catalog: offline/);
});

test("the F3 menu enables automatic switching with the selected rungs", async () => {
  globalThis.__favTestLadder = { entries: [{ label: "fast", providerID: "acme", modelID: "a", variant: "low", note: "routine" }] };
  const h = await harness();
  autoOff(h);
  h.context.select = async (args) => { h.selections.push(args); return ["fast"]; };
  await h.context.deps.onToggle("ses_a");
  assert.equal(h.selections[0].multi, true);
  assert.equal(h.selections[0].title, "Allow automatic switching");
  assert.equal(h.selections[0].options[0].value, "fast");
  assert.deepEqual(h.calls.filter(([kind]) => kind !== "rpc"), [["enable", { sessionID: "ses_a", labels: ["fast"] }], ["status", { sessionID: "ses_a" }], ["composer", globalThis.__favTestLadder.entries[0]], ["status", { sessionID: "ses_a" }]]);
  assert.match(h.toasts.at(-1).message, /enabled.*fast.*limit 3/);
  delete globalThis.__favTestLadder;
});

test("F3 accepts unlimited status and enables without rollback", async () => {
  globalThis.__favTestLadder = { entries: [{ label: "fast", providerID: "acme", modelID: "a" }] };
  const h = await harness();
  let enabled = false;
  h.rpc.status = async (input) => ({ sessionID: input.sessionID, enabled, allowed: enabled ? ["fast"] : [], remembered: [], used: 0, limit: null, cooldownEndsAt: 0 });
  h.rpc.enable = async (input) => { enabled = true; return { sessionID: input.sessionID, enabled, allowed: input.labels, initial: globalThis.__favTestLadder.entries[0] }; };
  h.context.select = async () => ["fast"];
  assert.equal((await h.context.deps.getStatus("ses_a")).limit, null);
  await h.context.deps.onToggle("ses_a");
  assert.equal(enabled, true);
  assert.match(h.toasts.at(-1).message, /no switch limit/);
  assert.equal(h.calls.some(([kind]) => kind === "disable"), false);
  delete globalThis.__favTestLadder;
});

test("an unconfirmed initial composer switch rolls back automation", async () => {
  globalThis.__favTestLadder = { entries: [{ label: "fast", providerID: "acme", modelID: "a" }] };
  const h = await harness();
  autoOff(h);
  h.context.select = async () => ["fast"];
  h.context.syncComposer = async () => false;
  await assert.rejects(h.context.deps.onToggle("ses_a"), /composer did not switch.*rolled back/);
  assert.equal(h.calls.filter(([kind]) => kind === "disable").length, 1);
  delete globalThis.__favTestLadder;
});

test("automatic mode lost during composer synchronization is not reported enabled", async () => {
  globalThis.__favTestLadder = { entries: [{ label: "fast", providerID: "acme", modelID: "a" }] };
  const h = await harness();
  let enabled = false;
  h.rpc.enable = async (input) => { enabled = true; return { sessionID: input.sessionID, enabled, allowed: input.labels, initial: globalThis.__favTestLadder.entries[0] }; };
  h.rpc.status = async (input) => ({ sessionID: input.sessionID, enabled, allowed: enabled ? ["fast"] : [], used: 0, limit: null, cooldownEndsAt: 0 });
  h.context.select = async () => ["fast"];
  h.context.syncComposer = async () => { enabled = false; return true; };
  await assert.rejects(h.context.deps.onToggle("ses_a"), /disabled during composer synchronization/);
  assert.equal(h.toasts.some((toast) => /enabled/.test(toast.message)), false);
  delete globalThis.__favTestLadder;
});

test("cancelling the enable menu leaves the control off", async () => {
  globalThis.__favTestLadder = { entries: [{ label: "fast", providerID: "acme", modelID: "a", variant: "low" }] };
  const h = await harness();
  autoOff(h);
  await h.context.deps.onToggle("ses_a");
  assert.deepEqual(h.calls.filter(([kind]) => kind !== "rpc"), []);
  assert.deepEqual(h.toasts, []);
  delete globalThis.__favTestLadder;
});

test("turning on preselects remembered labels and cancellation does not enable", async () => {
  globalThis.__favTestLadder = { entries: [{ label: "fast", providerID: "acme", modelID: "a" }, { label: "smart", providerID: "acme", modelID: "b" }] };
  const h = await harness();
  h.rpc.status = async (input) => ({ sessionID: input.sessionID, enabled: false, allowed: [], remembered: ["smart"], used: 0, limit: 3, cooldownEndsAt: 0 });
  await h.context.deps.onToggle("ses_a");
  assert.deepEqual(h.selections[0].initialChecked, ["smart"]);
  assert.equal(h.calls.some(([kind]) => kind === "enable"), false);
  delete globalThis.__favTestLadder;
});

test("an empty ladder and a home screen fail closed", async () => {
  globalThis.__favTestLadder = { entries: [] };
  const h = await harness();
  autoOff(h);
  await assert.rejects(h.context.deps.onToggle("ses_a"), /ladder is empty/);
  assert.deepEqual(h.calls.filter(([kind]) => kind !== "rpc"), []);
  delete globalThis.__favTestLadder;
});

test("enable rejects an invalid confirmation and rolls back", async () => {
  globalThis.__favTestLadder = { entries: [{ label: "fast", providerID: "acme", modelID: "a", variant: "low" }] };
  const h = await harness();
  autoOff(h);
  h.context.select = async () => ["fast"];
  h.rpc.enable = async (input) => {
    h.calls.push(["enable", input]);
    return { sessionID: input.sessionID, enabled: true, allowed: ["other"] };
  };
  await assert.rejects(h.context.deps.onToggle("ses_a"), /invalid enable confirmation; automatic switching is off \(disable confirmed\)/);
  assert.deepEqual(h.calls.filter(([kind]) => kind === "disable"), [["disable", { sessionID: "ses_a" }]]);
  delete globalThis.__favTestLadder;
});

test("post-enable status failure rolls back; a failed rollback says it may still be on", async () => {
  globalThis.__favTestLadder = { entries: [{ label: "fast", providerID: "acme", modelID: "a", variant: "low" }] };
  const h = await harness();
  autoOff(h);
  h.context.select = async () => ["fast"];
  let reads = 0;
  h.rpc.status = async (input) => {
    reads += 1;
    h.calls.push(["status", input]);
    if (reads > 1) throw new Error("status offline");
    return { sessionID: input.sessionID, enabled: false, allowed: [], used: 0, limit: 3, cooldownEndsAt: 0 };
  };
  await assert.rejects(h.context.deps.onToggle("ses_a"), /status offline; automatic switching was rolled back/);

  const stuck = await harness();
  reads = 0;
  autoOff(stuck);
  stuck.context.select = async () => ["fast"];
  stuck.rpc.status = async (input) => {
    reads += 1;
    if (reads > 1) throw new Error("status offline");
    return { sessionID: input.sessionID, enabled: false, allowed: [], used: 0, limit: 3, cooldownEndsAt: 0 };
  };
  stuck.rpc.disable = async () => { throw new Error("offline"); };
  await assert.rejects(stuck.context.deps.onToggle("ses_a"), /status offline; automatic switching may be enabled/);
  delete globalThis.__favTestLadder;
});

test("disable reports the confirmed result", async () => {
  const h = await harness();
  await h.context.deps.onToggle("ses_a");
  assert.deepEqual(h.calls.filter(([kind]) => kind !== "rpc"), [
    ["status", { sessionID: "ses_a" }],
    ["disable", { sessionID: "ses_a" }],
  ]);
  assert.equal(h.toasts.at(-1).message, "Automatic switching disabled");
});

test("the picker's status reader hides an invalid or failed status", async () => {
  const h = await harness();
  const status = await h.context.deps.getStatus("ses_a");
  assert.equal(status.enabled, true);
  assert.deepEqual(h.calls.filter(([kind]) => kind !== "rpc"), [["status", { sessionID: "ses_a" }]]);

  const bad = await harness();
  bad.rpc.status = async () => ({ nope: true });
  assert.equal(await bad.context.deps.getStatus("ses_a"), undefined);

  const offline = await harness();
  offline.rpc.status = async () => { throw new Error("offline"); };
  assert.equal(await offline.context.deps.getStatus("ses_a"), undefined);
});

test("the picker's toggle disables an active control and enables an inactive one", async () => {
  const h = await harness();
  await h.context.deps.onToggle("ses_a");
  assert.deepEqual(h.calls.filter(([kind]) => kind !== "rpc"), [
    ["status", { sessionID: "ses_a" }],
    ["disable", { sessionID: "ses_a" }],
  ]);
  assert.equal(h.toasts.at(-1).message, "Automatic switching disabled");

  const off = await harness();
  let enabled = false;
  globalThis.__favTestLadder = { entries: [{ label: "fast", providerID: "acme", modelID: "a", variant: "low" }] };
  off.rpc.enable = async (input) => {
    off.calls.push(["enable", input]);
    enabled = true;
    return { sessionID: input.sessionID, enabled: true, allowed: input.labels, initial: globalThis.__favTestLadder.entries[0] };
  };
  off.rpc.status = async (input) => ({ sessionID: input.sessionID, enabled, allowed: enabled ? ["fast"] : [], used: 0, limit: 3, cooldownEndsAt: 0 });
  off.context.select = async () => ["fast"];
  await off.context.deps.onToggle("ses_a");
  assert.ok(off.calls.some(([kind]) => kind === "enable"));
  assert.match(off.toasts.at(-1).message, /Automatic switching enabled: fast/);
  delete globalThis.__favTestLadder;
});

test("a manual rung choice disables automatic switching and rechecks the session", async () => {
  const h = await harness();
  await h.context.deps.beforeApply("ses_a");
  assert.deepEqual(h.calls.filter(([kind]) => kind !== "rpc"), [["disable", { sessionID: "ses_a" }]]);

  let resolve;
  const slow = await harness();
  slow.rpc.disable = (input) => {
    slow.calls.push(["disable", input]);
    return new Promise((r) => { resolve = r; });
  };
  const pending = slow.context.deps.beforeApply("ses_a");
  slow.cleanup();
  resolve({ sessionID: "ses_a", enabled: false });
  await assert.rejects(pending, /plugin unloaded/);

  const invalid = await harness();
  invalid.rpc.disable = async () => ({ sessionID: "ses_a", enabled: true });
  await assert.rejects(invalid.context.deps.beforeApply("ses_a"), /invalid disable confirmation/);

  const moved = await harness();
  moved.rpc.disable = async (input) => {
    moved.context.route = { type: "session", sessionID: "ses_b" };
    return { sessionID: input.sessionID, enabled: false };
  };
  await assert.rejects(moved.context.deps.beforeApply("ses_a"), /session changed/);
});

test("disposal removes the keymap layer", async () => {
  const h = await harness();
  h.cleanup();
  assert.equal(h.disposed(), 1);
});

test("the home picker chooses candidate labels without enabling anything", async () => {
  globalThis.__favTestLadder = { entries: [
    { label: "fast", providerID: "acme", modelID: "a", variant: "low" },
    { label: "smart", providerID: "acme", modelID: "b", variant: "high" },
  ] };
  const h = await harness({ type: "home" });
  h.context.select = async (args) => { h.selections.push(args); return ["smart"]; };

  assert.deepEqual(await h.context.deps.chooseLabels(["fast"]), ["smart"]);
  assert.equal(h.selections[0].title, "Allow automatic switching");
  assert.equal(h.selections[0].multi, true);
  assert.deepEqual(h.selections[0].initialChecked, ["fast"]);
  assert.equal(h.calls.some(([kind]) => kind === "enable" || kind === "status"), false);
});

test("the new-session enable attaches labels to the created session quietly", async () => {
  const h = await harness({ type: "session", sessionID: "ses_new" });

  await h.context.deps.enableForSession("ses_new", ["fast"]);

  assert.deepEqual(h.calls.filter(([kind]) => kind !== "rpc"), [
    ["enable", { sessionID: "ses_new", labels: ["fast"] }],
    ["status", { sessionID: "ses_new" }],
  ]);
  assert.equal(h.toasts.length, 0, "command.js reports the outcome");
});

test("the new-session enable rejects a bad confirmation and rolls back", async () => {
  const h = await harness({ type: "session", sessionID: "ses_new" });
  h.rpc.enable = async (input) => {
    h.calls.push(["enable", input]);
    return { sessionID: input.sessionID, enabled: true, allowed: ["other"] };
  };

  await assert.rejects(
    h.context.deps.enableForSession("ses_new", ["fast"]),
    /invalid enable confirmation; automatic switching is off \(disable confirmed\)/,
  );
  assert.equal(h.calls.at(-1)[0], "disable");
});

for (const stage of ["model", "effort"]) {
  test(`a route change during the ${stage} dialog does not reopen the editor`, async () => {
    globalThis.__favTestLadder = { version: 1, cursor: 0, entries: [] };
    delete globalThis.__favTestWritten;
    const h = await harness(undefined, { models: CATALOG });
    h.context.editResults = [{ action: "add" }, { action: "close" }];
    if (stage === "model") {
      h.context.dialogSelect = async (args) => {
        h.dialogs.push(args);
        h.context.route = { type: "session", sessionID: "ses_b" };
        return undefined;
      };
    } else {
      let calls = 0;
      h.context.dialogSelect = async (args) => {
        h.dialogs.push(args);
        calls += 1;
        if (calls === 1) return "0";
        h.context.route = { type: "session", sessionID: "ses_b" };
        return undefined;
      };
    }

    await editCommand(h).run();

    assert.equal(h.edits.length, 1, "the editor must not reopen on another screen");
    assert.equal(globalThis.__favTestWritten, undefined);
    delete globalThis.__favTestLadder;
    delete globalThis.__favTestWritten;
  });
}

test("catalog labels remain unique when the ladder changes between reads", async () => {
  let reads = 0;
  globalThis.__favTestLadder = { version: 1, cursor: 0, entries: [] };
  delete globalThis.__favTestWritten;
  const h = await harness(undefined, { models: [{ providerID: "acme", modelID: "a", name: "A" }] });
  h.context.editResults = [{ action: "add" }, { action: "close" }];
  h.context.selectAnswers = ["0"];
  globalThis.__favTestRead = () => {
    if (++reads === 3) {
      globalThis.__favTestLadder = {
        version: 1,
        cursor: 0,
        entries: [{ label: "a", providerID: "acme", modelID: "other" }],
      };
    }
    return globalThis.__favTestLadder;
  };

  await editCommand(h).run();

  assert.deepEqual(
    globalThis.__favTestWritten.entries.map((entry) => entry.label),
    ["a", "a-2"],
  );
  delete globalThis.__favTestRead;
  delete globalThis.__favTestLadder;
  delete globalThis.__favTestWritten;
});

test("a route change during the catalog sync never opens a dialog or writes", async () => {
  globalThis.__favTestLadder = { version: 1, cursor: 0, entries: [] };
  delete globalThis.__favTestWritten;
  const h = await harness(undefined, { models: CATALOG });
  h.context.editResults = [{ action: "add" }, { action: "close" }];
  h.context.data.location.model.sync = async () => {
    h.context.route = { type: "session", sessionID: "ses_b" };
  };

  await editCommand(h).run();

  assert.equal(h.dialogs.length, 0, "the catalog must not open on the new session");
  assert.equal(h.edits.length, 1);
  assert.equal(globalThis.__favTestWritten, undefined);
  delete globalThis.__favTestLadder;
  delete globalThis.__favTestWritten;
});

test("moving between plugin routes during the catalog select does not reopen the editor", async () => {
  globalThis.__favTestLadder = { version: 1, cursor: 0, entries: [] };
  delete globalThis.__favTestWritten;
  const h = await harness({ type: "plugin", name: "alpha" }, { models: CATALOG });
  h.context.editResults = [{ action: "add" }, { action: "close" }];
  h.context.dialogSelect = async (args) => {
    h.dialogs.push(args);
    h.context.route = { type: "plugin", name: "beta" };
    return undefined;
  };

  await editCommand(h).run();

  assert.equal(h.edits.length, 1, "the editor must not reopen on the other plugin route");
  assert.equal(globalThis.__favTestWritten, undefined);
  delete globalThis.__favTestLadder;
  delete globalThis.__favTestWritten;
});

test("a route change during the effort select does not write or reopen the editor", async () => {
  globalThis.__favTestLadder = { version: 1, cursor: 0, entries: [] };
  delete globalThis.__favTestWritten;
  const h = await harness(undefined, {
    models: [{ providerID: "acme", modelID: "a", name: "A", variants: [{ id: "high" }] }],
  });
  h.context.editResults = [{ action: "add" }, { action: "close" }];
  let calls = 0;
  h.context.dialogSelect = async (args) => {
    h.dialogs.push(args);
    calls += 1;
    if (calls === 1) return "0";
    h.context.route = { type: "session", sessionID: "ses_b" };
    return "high";
  };

  await editCommand(h).run();

  assert.equal(h.dialogs.length, 2);
  assert.equal(globalThis.__favTestWritten, undefined, "a stale effort must not write the ladder");
  assert.equal(h.edits.length, 1, "the editor must not reopen on the new session");
  delete globalThis.__favTestLadder;
  delete globalThis.__favTestWritten;
});
