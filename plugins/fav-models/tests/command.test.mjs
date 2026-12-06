import test from "node:test";
import assert from "node:assert/strict";

import { createModelPicker } from "../command.js";
import { draftHost } from "./draft-harness.mjs";

const LADDER = {
  version: 1,
  cursor: 0,
  entries: [
    { providerID: "acme", modelID: "model-a", variant: "low", label: "model-a-low" },
    { providerID: "acme", modelID: "model-b", variant: "xhigh", label: "model-b-xhigh" },
    { providerID: "acme", modelID: "model-c", variant: "max", label: "model-c-max" },
  ],
};

function harness(options = {}) {
  let selection = options.selection ?? LADDER.entries[0];
  let state = structuredClone(options.ladder ?? LADDER);
  const dialogCalls = [];
  const switchCalls = [];
  const createCalls = [];
  const navigateCalls = [];
  const writes = [];
  const toasts = [];
  const keymapCalls = [];
  const composerCalls = [];
  const variantCalls = [];
  const modelStateWrites = [];
  const beforeCalls = [];
  const statusCalls = [];
  const toggleCalls = [];
  const chooseCalls = [];
  const enableForCalls = [];
  const editCalls = [];
  let resolveDialog;
  let dialogState;
  let modelStateText =
    options.modelStateText ??
    JSON.stringify(
      options.modelState ?? {
        recent: [
          { providerID: "acme", modelID: "model-a" },
          { providerID: "acme", modelID: "other" },
        ],
        favorite: [],
        variant: {},
      },
    );

  const context = {
    renderer: options.draftHost?.context.renderer,
    keymap: {
      commands: () => options.draftHost?.context.keymap.commands() ?? [],
      dispatch: (command) => {
        keymapCalls.push(command);
        if (command.startsWith("prompt.stash")) {
          options.draftHost?.context.keymap.dispatch(command);
          return;
        }
        if (command === "model.cycle_recent") {
          if (options.dispatch === false) return;
          let state;
          try {
            state = modelStateText ? JSON.parse(modelStateText) : {};
          } catch {
            return;
          }
          const recent = Array.isArray(state.recent) ? state.recent : [];
          if (!recent.length) return;
          const at = recent.findIndex(
            (r) =>
              r.providerID === selection.providerID &&
              r.modelID === (selection.modelID || selection.id),
          );
          const next = recent[(at + 1) % recent.length];
          selection = {
            providerID: next.providerID,
            modelID: next.modelID,
            variant: undefined,
          };
          return;
        }
        if (!dialogState) return;
        if (command === "dialog.select.home") dialogState.index = 0;
        else if (command === "dialog.select.next") {
          dialogState.index = Math.min(
            dialogState.index + 1,
            dialogState.options.length - 1,
          );
        } else if (command === "dialog.select.submit") {
          const resolve = resolveDialog;
          resolveDialog = undefined;
          if (resolve) resolve(String(dialogState.index));
        }
      },
    },
    location:
      options.location !== undefined ? options.location : { directory: "/work" },
    ui: {
      router: {
        current: () => options.draftHost?.context.ui.router.current() ?? options.route ?? { type: "session", sessionID: "ses_test" },
        navigate: (destination) => {
          navigateCalls.push(destination);
          if (options.navigateError) throw options.navigateError;
          options.draftHost?.context.ui.router.navigate(destination);
          options.onNavigate?.(destination);
        },
      },
      model: {
        current: () => selection,
        variant: {
          list: () => ["low", "medium", "high", "xhigh", "max"],
          set: (variant) => {
            variantCalls.push(variant);
            selection = { ...selection, variant };
            return true;
          },
        },
        ...(options.composerSet
          ? {
              set: (model) => {
                composerCalls.push(model);
                const accepted = options.composerSet(model);
                if (accepted !== false) {
                  selection = {
                    providerID: model.providerID,
                    modelID: model.modelID || model.id,
                    variant: model.variant,
                  };
                }
                return accepted;
              },
            }
          : {}),
      },
      dialog: {
        select: (args) => {
          dialogCalls.push(args);
          dialogState = {
            options: args.options,
            index: Number(args.current ?? 0),
          };
          if (options.select) return options.select(args);
          return new Promise((resolve) => {
            resolveDialog = resolve;
          });
        },
      },
      toast: {
        show: (message) => toasts.push(message),
      },
    },
    data: {
      session: {
        get: () => ({ model: selection }),
      },
      location: {
        default: () => options.defaultLocation ?? { directory: "/work" },
      },
    },
    client: {
      session: {
        switchModel: async (args) => {
          switchCalls.push(args);
          if (options.switchError) throw options.switchError;
          if (!options.staleComposer) selection = args.model;
        },
        create: async (input) => {
          createCalls.push(input);
          if (options.createError) throw options.createError;
          return options.created ?? { id: "ses_created" };
        },
      },
    },
  };

  const deps = {
    readLadder: () => structuredClone(state),
    writeLadder: (next) => {
      writes.push(structuredClone(next));
      state = structuredClone(next);
    },
    modelState: {
      read: () => modelStateText,
      write: (text) => {
        modelStateWrites.push(text);
        modelStateText = text;
      },
      remove: () => {
        modelStateText = undefined;
      },
    },
    wait: async () => {},
  };
  // Automatic switching is toggled with the `a` key; there is no onAction dep.
  if (options.beforeApply !== false) {
    deps.beforeApply = async (sessionID) => {
      beforeCalls.push(sessionID);
      if (options.beforeApply) await options.beforeApply(sessionID);
    };
  }
  // Only install these when the test asks for them: the async status read
  // otherwise delays the dialog by a microtask and changes the timing of the
  // pre-existing tests.
  if (typeof options.getStatus === "function") {
    deps.getStatus = async (sessionID) => {
      statusCalls.push(sessionID);
      return options.getStatus(sessionID);
    };
  }
  if (typeof options.onToggle === "function") {
    deps.onToggle = async (sessionID) => {
      toggleCalls.push(sessionID);
      await options.onToggle(sessionID);
    };
  }
  if (typeof options.chooseLabels === "function") {
    deps.chooseLabels = async (remembered) => {
      chooseCalls.push([...remembered]);
      return options.chooseLabels(remembered);
    };
  }
  if (typeof options.enableForSession === "function") {
    deps.enableForSession = async (sessionID, labels) => {
      enableForCalls.push([sessionID, [...labels]]);
      return options.enableForSession(sessionID, labels);
    };
  }
  if (typeof options.editLadder === "function") {
    deps.editLadder = async () => {
      editCalls.push(true);
      return options.editLadder();
    };
  }
  const picker = createModelPicker(context, deps);

  return {
    picker,
    dialogCalls,
    switchCalls,
    createCalls,
    navigateCalls,
    writes,
    toasts,
    keymapCalls,
    composerCalls,
    variantCalls,
    modelStateWrites,
    beforeCalls,
    statusCalls,
    toggleCalls,
    chooseCalls,
    enableForCalls,
    editCalls,
    modelState: () => modelStateText,
    state: () => state,
    setState: (next) => { state = structuredClone(next); },
    setRoute: (next) => { options.route = next; },
    resolve: (value) => {
      if (!resolveDialog) throw new Error("the picker dialog is not open");
      resolveDialog(value);
    },
  };
}

test("Enter switches to the highlighted rung, and only after the dialog resolves", async () => {
  const h = harness({ selection: LADDER.entries[0] });

  const run = h.picker.pick(1);
  assert.equal(h.dialogCalls.length, 1);
  assert.equal(h.dialogCalls[0].current, "1");
  assert.deepEqual(
    h.dialogCalls[0].options.map((option) => option.value),
    ["0", "1", "2"],
  );
  assert.equal(h.dialogCalls[0].numberCount, 3);
  assert.equal(
    h.dialogCalls[0].options[0].description,
    "current · acme · model-a@low",
  );
  assert.equal(h.switchCalls.length, 0, "nothing may switch before Enter");

  h.resolve("2");
  await run;

  assert.deepEqual(h.switchCalls, [
    {
      sessionID: "ses_test",
      model: { providerID: "acme", id: "model-c", variant: "max" },
    },
  ]);
  assert.equal(h.writes.length, 1);
  assert.equal(h.state().cursor, 2);
  assert.equal(h.toasts.at(-1).variant, "info");
});

test("a number key selects the numbered row and submits it", async () => {
  const h = harness({ selection: LADDER.entries[0] });

  const run = h.picker.pick(1);
  const args = h.dialogCalls[0];
  assert.equal(args.renderFilter, false);
  assert.equal(args.numberCount, 3);
  assert.deepEqual(
    args.actions.map((action) => action.bind),
    ["1", "2", "3"],
  );

  args.actions[2].onTrigger();
  await run;

  assert.deepEqual(h.keymapCalls, [
    "dialog.select.home",
    "dialog.select.next",
    "dialog.select.next",
    "dialog.select.submit",
  ]);
  assert.deepEqual(h.switchCalls, [
    {
      sessionID: "ses_test",
      model: { providerID: "acme", id: "model-c", variant: "max" },
    },
  ]);
  assert.equal(h.state().cursor, 2);
});

test("Escape leaves the model and the cursor untouched", async () => {
  const h = harness({
    selection: LADDER.entries[0],
    select: async () => undefined,
  });

  await h.picker.pick(1);

  assert.equal(h.dialogCalls.length, 1);
  assert.equal(h.switchCalls.length, 0);
  assert.equal(h.writes.length, 0);
  assert.equal(h.modelStateWrites.length, 0);
  assert.equal(h.toasts.length, 0);
});

test("a null dialog result is also treated as a cancel", async () => {
  const h = harness({
    selection: LADDER.entries[0],
    select: async () => null,
  });

  await h.picker.pick(1);

  assert.equal(h.switchCalls.length, 0);
  assert.equal(h.writes.length, 0);
  assert.equal(h.modelStateWrites.length, 0);
  assert.equal(h.toasts.length, 0);
});

test("a plain pick opens on the current rung; an unknown model uses first/last", async () => {
  const current = harness({
    selection: LADDER.entries[1],
    select: async () => undefined,
  });
  await current.picker.pick(0);
  assert.equal(current.dialogCalls[0].current, "1");

  const unknown = harness({
    selection: { providerID: "other", modelID: "outside-ladder" },
    select: async () => undefined,
  });
  await unknown.picker.pick(1);
  assert.equal(unknown.dialogCalls[0].current, "0");

  const backwards = harness({
    selection: { providerID: "other", modelID: "outside-ladder" },
    select: async () => undefined,
  });
  await backwards.picker.pick(-1);
  assert.equal(backwards.dialogCalls[0].current, "2");
});

test("a second key press while the picker is open does not stack dialogs", async () => {
  const h = harness({ selection: LADDER.entries[0] });

  const first = h.picker.pick(1);
  const second = h.picker.pick(-1);
  assert.equal(h.dialogCalls.length, 1);

  h.resolve("0");
  await first;
  await second;
  assert.equal(h.dialogCalls.length, 1);
});

test("a failed switch reports an error and does not move the cursor", async () => {
  const h = harness({
    selection: LADDER.entries[0],
    switchError: new Error("provider rejected the model"),
  });

  const run = h.picker.pick(1);
  h.resolve("1");
  await run;

  assert.equal(h.writes.length, 0);
  assert.equal(h.modelStateWrites.length, 0);
  assert.equal(h.toasts.at(-1).variant, "error");
  assert.match(h.toasts.at(-1).message, /provider rejected the model/);
});

test("a stale composer warns when no composer channel is available", async () => {
  const h = harness({
    staleComposer: true,
    dispatch: false,
    select: async () => "1",
  });
  await h.picker.pick(1);
  assert.equal(h.switchCalls.length, 1);
  assert.equal(h.writes.length, 0);
  assert.equal(h.toasts.at(-1).variant, "warning");
  assert.match(h.toasts.at(-1).message, /composer did not switch/);
});

test("a stale composer is repaired through the recent-list channel", async () => {
  const original = JSON.stringify({
    recent: [
      { providerID: "acme", modelID: "model-a" },
      { providerID: "acme", modelID: "other" },
    ],
    favorite: [],
    variant: {},
  });
  const h = harness({
    staleComposer: true,
    select: async () => "1",
    modelStateText: original,
  });

  await h.picker.pick(1);

  assert.equal(h.switchCalls.length, 1);
  assert.ok(h.keymapCalls.includes("model.cycle_recent"));
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].cursor, 1);
  assert.deepEqual(h.variantCalls, ["xhigh"]);
  assert.equal(h.toasts.at(-1).variant, "info");
  // The chosen model stays at the front of the recent list, so F2 continues
  // from it instead of jumping back to the old newest entry.
  const state = JSON.parse(h.modelState());
  assert.deepEqual(state.recent, [
    { providerID: "acme", modelID: "model-b" },
    { providerID: "acme", modelID: "model-a" },
    { providerID: "acme", modelID: "other" },
  ]);
  assert.deepEqual(state.favorite, []);
  assert.deepEqual(state.variant, {});
});

test("a successful switch records the model first in the recent list", async () => {
  const h = harness({ select: async () => "1" });

  await h.picker.pick(1);

  assert.equal(h.modelStateWrites.length, 1);
  const state = JSON.parse(h.modelState());
  assert.deepEqual(state.recent, [
    { providerID: "acme", modelID: "model-b" },
    { providerID: "acme", modelID: "model-a" },
    { providerID: "acme", modelID: "other" },
  ]);
  assert.deepEqual(state.favorite, []);
  assert.deepEqual(state.variant, {});
});

test("the recorded recent list is deduped and capped at ten entries", async () => {
  const recent = Array.from({ length: 12 }, (_, i) => ({
    providerID: "acme",
    modelID: `m${i}`,
  }));
  recent[5] = { providerID: "acme", modelID: "model-b" };
  const h = harness({
    modelState: { recent, favorite: [], variant: {} },
    select: async () => "1",
  });

  await h.picker.pick(1);

  const state = JSON.parse(h.modelState());
  assert.equal(state.recent.length, 10);
  assert.deepEqual(state.recent[0], { providerID: "acme", modelID: "model-b" });
  assert.equal(
    state.recent.filter((r) => r.modelID === "model-b").length,
    1,
  );
});

test("a rung change on the same model uses the variant setter", async () => {
  const ladder = {
    version: 1,
    cursor: 0,
    entries: [
      { providerID: "acme", modelID: "model-a", variant: "low" },
      { providerID: "acme", modelID: "model-a", variant: "high" },
    ],
  };
  const h = harness({
    ladder,
    staleComposer: true,
    select: async () => "1",
  });

  await h.picker.pick(1);

  assert.deepEqual(h.variantCalls, ["high"]);
  assert.equal(h.keymapCalls.includes("model.cycle_recent"), false);
  assert.equal(h.modelStateWrites.length, 0);
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].cursor, 1);
  assert.equal(h.toasts.at(-1).variant, "info");
});

test("a patched composer setter applies the pending agent's model", async () => {
  const h = harness({
    staleComposer: true,
    select: async () => "1",
    composerSet: () => true,
  });

  await h.picker.pick(1);

  assert.deepEqual(h.composerCalls, [
    { providerID: "acme", modelID: "model-b", variant: "xhigh" },
  ]);
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].cursor, 1);
  assert.equal(h.toasts.at(-1).variant, "info");
});

test("a rejected composer setter falls back to the recent-list channel", async () => {
  const h = harness({
    staleComposer: true,
    select: async () => "1",
    composerSet: () => false,
  });

  await h.picker.pick(1);

  assert.equal(h.composerCalls.length, 1);
  assert.equal(h.keymapCalls.includes("model.cycle_recent"), true);
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].cursor, 1);
  assert.equal(h.toasts.at(-1).variant, "info");
});

test("the new-session screen creates a session with the chosen model and opens it", async () => {
  const h = harness({
    route: { type: "home" },
    selection: LADDER.entries[0],
    select: async () => "1",
  });

  await h.picker.pick(1);

  const model = { providerID: "acme", id: "model-b", variant: "xhigh" };
  assert.equal(h.dialogCalls[0].title, "Favourite models · new session");
  assert.deepEqual(h.createCalls, [
    { model, location: { directory: "/work" } },
  ]);
  assert.deepEqual(h.switchCalls, [{ sessionID: "ses_created", model }]);
  assert.deepEqual(h.navigateCalls, [
    { type: "session", sessionID: "ses_created" },
  ]);
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].cursor, 1);
  assert.match(h.toasts.at(-1).message, /^new session · /);
  assert.equal(h.toasts.at(-1).variant, "info");
  assert.deepEqual(JSON.parse(h.modelState()).recent[0], {
    providerID: "acme",
    modelID: "model-b",
  });
});

test("the new-session screen falls back to the default location", async () => {
  const h = harness({
    route: { type: "home" },
    location: null,
    defaultLocation: { directory: "/default" },
    select: async () => "1",
  });

  await h.picker.pick(1);

  assert.deepEqual(h.createCalls[0].location, { directory: "/default" });
});

test("a wrapped create response still yields the created session id", async () => {
  const h = harness({
    route: { type: "home" },
    created: { data: { id: "ses_wrapped" } },
    select: async () => "1",
  });

  await h.picker.pick(1);

  assert.deepEqual(h.navigateCalls, [
    { type: "session", sessionID: "ses_wrapped" },
  ]);
  assert.equal(h.switchCalls[0].sessionID, "ses_wrapped");
});

test("a failed create on the new-session screen does not navigate or move the cursor", async () => {
  const h = harness({
    route: { type: "home" },
    createError: new Error("cannot create"),
    select: async () => "1",
  });

  await h.picker.pick(1);

  assert.equal(h.switchCalls.length, 0);
  assert.equal(h.navigateCalls.length, 0);
  assert.equal(h.writes.length, 0);
  assert.equal(h.modelStateWrites.length, 0);
  assert.equal(h.toasts.at(-1).variant, "error");
  assert.match(h.toasts.at(-1).message, /cannot create/);
});

test("other non-session screens still ask for a session", async () => {
  const h = harness({
    route: { type: "plugin", id: "some-plugin" },
    select: async () => "1",
  });

  await h.picker.pick(1);

  assert.equal(h.dialogCalls.length, 0);
  assert.equal(h.createCalls.length, 0);
  assert.equal(h.toasts.at(-1).message, "fav-models: open a session first");
  assert.equal(h.toasts.at(-1).variant, "warning");
});

// Automatic switching is toggled with the `a` key inside the dialog, so the F3
// menu no longer carries enable/disable action rows.
test("a manual rung choice disables automatic switching before switching", async () => {
  const h = harness();

  const run = h.picker.pick(1);
  h.resolve("1");
  await run;

  assert.deepEqual(h.beforeCalls, ["ses_test"]);
  assert.equal(h.switchCalls.length, 1);
});

test("a failed disable confirmation blocks the manual switch", async () => {
  const h = harness({
    beforeApply: async () => {
      throw new Error("offline");
    },
  });

  const run = h.picker.pick(1);
  h.resolve("1");
  await run;

  assert.deepEqual(h.beforeCalls, ["ses_test"]);
  assert.equal(h.switchCalls.length, 0);
  assert.equal(h.writes.length, 0);
  assert.equal(h.toasts.at(-1).variant, "error");
  assert.match(h.toasts.at(-1).message, /offline/);
});

test("the new-session screen applies without a disable confirmation", async () => {
  const h = harness({ route: { type: "home" }, select: async () => "1" });

  await h.picker.pick(1);

  assert.deepEqual(h.beforeCalls, []);
  assert.equal(h.createCalls.length, 1);
});

test("the new-session menu offers the automatic-switching toggle", async () => {
  const h = harness({ route: { type: "home" }, select: async () => undefined });

  await h.picker.pick(1);

  const status = h.dialogCalls[0].status;
  assert.equal(status.pending, true);
  assert.equal(status.enabled, false);
  assert.deepEqual(status.allowed, []);
  assert.deepEqual(status.remembered, []);
  assert.equal(h.createCalls.length, 0);
});

test("the new-session toggle enables the chosen candidates on the created session", async () => {
  const answers = ["@auto:toggle", "1"];
  const h = harness({
    route: { type: "home" },
    select: async () => answers.shift(),
    chooseLabels: async () => ["model-b-xhigh"],
    enableForSession: async () => {},
  });

  await h.picker.pick(1);

  assert.deepEqual(h.chooseCalls, [[]]);
  assert.equal(h.dialogCalls.length, 2);
  assert.equal(h.dialogCalls[1].status.pending, true);
  assert.equal(h.dialogCalls[1].status.enabled, true);
  assert.deepEqual(h.dialogCalls[1].status.allowed, ["model-b-xhigh"]);
  assert.deepEqual(h.dialogCalls[1].status.remembered, ["model-b-xhigh"]);
  assert.deepEqual(h.enableForCalls, [["ses_created", ["model-b-xhigh"]]]);
  assert.equal(h.toasts.at(-1).message, "automatic switching enabled · model-b-xhigh");
  assert.equal(h.toasts.at(-1).variant, "info");
});

test("home opt-in starts the first allowed rung even when a different rung is chosen", async () => {
  const answers = ["@auto:toggle", "2"];
  const h = harness({ route: { type: "home" }, select: async () => answers.shift(), chooseLabels: async () => ["model-a-low", "model-b-xhigh"], enableForSession: async () => {} });
  await h.picker.pick(0);
  assert.deepEqual(h.createCalls[0].model, { providerID: "acme", id: "model-a", variant: "low" });
  assert.deepEqual(h.enableForCalls, [["ses_created", ["model-a-low", "model-b-xhigh"]]]);
});

for (const cancel of [undefined, null]) {
  test(`home opt-in survives closing F3 with ${cancel} without choosing a rung`, async () => {
    const answers = ["@auto:toggle", cancel];
    let enabled = false;
    const selection = { providerID: "acme", modelID: "outside-ladder", variant: "high" };
    const h = harness({
      route: { type: "home" },
      selection,
      select: async () => answers.shift(),
      chooseLabels: async () => ["model-b-xhigh"],
      enableForSession: async (sessionID, labels) => {
        assert.equal(sessionID, "ses_created");
        assert.deepEqual(labels, ["model-b-xhigh"]);
        enabled = true;
      },
      onNavigate: () => assert.equal(enabled, true, "the first prompt must see an enabled session"),
    });

    await h.picker.pick(0);

    assert.deepEqual(h.createCalls, [{
      model: { providerID: "acme", id: "model-b", variant: "xhigh" },
      location: { directory: "/work" },
    }]);
    assert.deepEqual(h.navigateCalls, [{ type: "session", sessionID: "ses_created" }]);
    assert.deepEqual(h.enableForCalls, [["ses_created", ["model-b-xhigh"]]]);
    assert.equal(h.writes.length, 0, "Esc must not change the ladder cursor");
    assert.equal(h.modelStateWrites.length, 0, "Esc must not change recent models");
    assert.equal(h.toasts.at(-1).message, "automatic switching enabled · model-b-xhigh");

    // A separate new-session screen must not inherit the previous opt-in.
    await h.picker.pick(0);
    assert.equal(h.dialogCalls.at(-1).status.enabled, false);
    assert.deepEqual(h.dialogCalls.at(-1).status.remembered, ["model-b-xhigh"]);
    assert.equal(h.createCalls.length, 1);
  });
}

for (const selected of [undefined, "1"]) {
  test(`home opt-in is confirmed before session navigation (${selected ?? "Esc"})`, async () => {
    const answers = ["@auto:toggle", selected];
    let release, started;
    const startedEnable = new Promise((resolve) => { started = resolve; });
    const confirmed = new Promise((resolve) => { release = resolve; });
    const h = harness({
      route: { type: "home" },
      select: async () => answers.shift(),
      chooseLabels: async () => ["model-b-xhigh"],
      enableForSession: async () => { started(); await confirmed; },
    });

    const pending = h.picker.pick(0);
    // Yield without hanging if a regression never even attempts enablement.
    await Promise.race([startedEnable, pending]);
    assert.equal(h.enableForCalls.length, 1);
    assert.equal(h.navigateCalls.length, 0, "do not expose the session before enable confirmation");
    release();
    await pending;
    assert.equal(h.navigateCalls.length, 1);
  });
}

test("turning the home opt-in back off then Esc creates no session", async () => {
  const answers = ["@auto:toggle", "@auto:toggle", undefined];
  const h = harness({
    route: { type: "home" },
    select: async () => answers.shift(),
    chooseLabels: async () => ["model-b-xhigh"],
    enableForSession: async () => {},
  });
  await h.picker.pick(0);
  assert.equal(h.createCalls.length, 0);
  assert.deepEqual(h.enableForCalls, []);
});

for (const automatic of [false, true]) {
  for (const selected of automatic ? [undefined, "1"] : ["1"]) {
    test(`F3 preserves the full home draft (${automatic ? "automatic" : "manual"}, ${selected ?? "Esc"})`, async () => {
      const draft = {
        text: "Please review\n@file.js [pasted text] 😀",
        files: [{ url: "file:///work/file.js", mention: { start: 14, end: 22 } }],
        pasted: [{ text: "the complete pasted content", source: { start: 23, end: 36 } }],
      };
      const host = draftHost(draft, [{ text: "previous saved prompt" }]);
      host.home.cursorOffset = 7;
      const answers = automatic ? ["@auto:toggle", selected] : [selected];
      const h = harness({
        draftHost: host,
        select: async () => answers.shift(),
        chooseLabels: async () => ["model-b-xhigh"],
        enableForSession: async () => {},
      });
      await h.picker.pick(0);
      assert.equal(h.createCalls.length, 1);
      assert.equal(h.navigateCalls.length, 1);
      assert.deepEqual(host.target.prompt, draft);
      assert.equal(host.target.cursorOffset, 7);
      assert.deepEqual(host.stash, [{ text: "previous saved prompt" }]);
      assert.equal(h.enableForCalls.length, automatic ? 1 : 0);
      assert.equal(h.toasts.at(-1).variant, "info");
    });
  }
}

test("plain F3 cancellation leaves the home draft and stash untouched", async () => {
  const host = draftHost({ text: "unsent draft" }, [{ text: "saved" }]);
  const h = harness({ draftHost: host, select: async () => undefined });
  await h.picker.pick(0);
  assert.equal(host.home.plainText, "unsent draft");
  assert.deepEqual(host.stash, [{ text: "saved" }]);
  assert.equal(h.createCalls.length, 0);
  assert.deepEqual(host.calls, []);
});

test("home opt-in with Esc reports create failure and retains the choice for retry", async () => {
  const answers = ["@auto:toggle", undefined, undefined];
  const options = {
    route: { type: "home" },
    createError: new Error("cannot create"),
    select: async () => answers.shift(),
    chooseLabels: async () => ["model-b-xhigh"],
    enableForSession: async () => {},
  };
  const h = harness(options);
  await h.picker.pick(0);
  assert.equal(h.navigateCalls.length, 0);
  assert.equal(h.enableForCalls.length, 0);
  assert.match(h.toasts.at(-1).message, /cannot create/);
  delete options.createError;
  await h.picker.pick(0);
  assert.equal(h.dialogCalls.at(-1).status.enabled, true);
  assert.equal(h.enableForCalls.length, 1);
  assert.equal(h.navigateCalls.length, 1);
});

test("home opt-in with Esc reports enable failure instead of silently dropping it", async () => {
  const answers = ["@auto:toggle", undefined];
  const h = harness({
    route: { type: "home" },
    select: async () => answers.shift(),
    chooseLabels: async () => ["model-b-xhigh"],
    enableForSession: async () => { throw new Error("control offline"); },
  });
  await h.picker.pick(0);
  assert.equal(h.navigateCalls.length, 1);
  assert.equal(h.toasts.at(-1).variant, "warning");
  assert.match(h.toasts.at(-1).message, /automatic switching was not enabled: control offline/);
});

test("cancelling the new-session candidate list reopens the toggle still off", async () => {
  const answers = ["@auto:toggle", undefined];
  const h = harness({
    route: { type: "home" },
    select: async () => answers.shift(),
    chooseLabels: async () => undefined,
    enableForSession: async () => {},
  });

  await h.picker.pick(1);

  assert.equal(h.dialogCalls.length, 2);
  assert.equal(h.dialogCalls[1].status.enabled, false);
  assert.equal(h.createCalls.length, 0);
  assert.deepEqual(h.enableForCalls, []);
});

test("the new-session toggle remembers the last candidates across menus", async () => {
  const answers = ["@auto:toggle", "1", "@auto:toggle", "2"];
  const h = harness({
    route: { type: "home" },
    select: async () => answers.shift(),
    chooseLabels: async () => ["model-b-xhigh"],
    enableForSession: async () => {},
  });

  await h.picker.pick(1);
  await h.picker.pick(1);

  assert.deepEqual(h.chooseCalls, [[], ["model-b-xhigh"]]);
  assert.deepEqual(h.enableForCalls, [
    ["ses_created", ["model-b-xhigh"]],
    ["ses_created", ["model-b-xhigh"]],
  ]);
  assert.deepEqual(h.dialogCalls.map((call) => call.status.enabled), [false, true, false, true]);
});

test("the new-session toggle can be switched back off before creating", async () => {
  const answers = ["@auto:toggle", "@auto:toggle", "1"];
  const h = harness({
    route: { type: "home" },
    select: async () => answers.shift(),
    chooseLabels: async () => ["model-b-xhigh"],
    enableForSession: async () => {},
  });

  await h.picker.pick(1);

  assert.equal(h.dialogCalls[1].status.enabled, true);
  assert.equal(h.dialogCalls[2].status.enabled, false);
  assert.equal(h.createCalls.length, 1);
  assert.deepEqual(h.enableForCalls, []);
  assert.equal(h.toasts.at(-1).message.startsWith("new session · "), true);
});

test("a failed enable after create keeps the session and reports it", async () => {
  const answers = ["@auto:toggle", "1"];
  const h = harness({
    route: { type: "home" },
    select: async () => answers.shift(),
    chooseLabels: async () => ["model-b-xhigh"],
    enableForSession: async () => {
      throw new Error("control offline");
    },
  });

  await h.picker.pick(1);

  assert.equal(h.createCalls.length, 1);
  assert.equal(h.navigateCalls.length, 1);
  assert.equal(h.toasts.at(-1).variant, "warning");
  assert.match(h.toasts.at(-1).message, /session created, but automatic switching was not enabled: control offline/);
});

test("the new-session toggle reports when the label chooser is unavailable", async () => {
  const h = harness({
    route: { type: "home" },
    select: async () => "@auto:toggle",
    chooseLabels: undefined,
  });

  await h.picker.pick(1);

  assert.equal(h.createCalls.length, 0);
  assert.equal(h.toasts.at(-1).variant, "warning");
  assert.match(h.toasts.at(-1).message, /automatic switching is unavailable here/);
});

test("the edit sentinel reopens the picker with the edited ladder and never switches", async () => {
  const edited = {
    version: 1,
    cursor: 0,
    entries: [
      { providerID: "acme", modelID: "model-z", variant: "low", label: "model-z-low" },
      { providerID: "acme", modelID: "model-y", label: "model-y" },
    ],
  };
  const answers = ["@edit", undefined];
  const h = harness({
    select: async () => answers.shift(),
    editLadder: async () => {
      // Yield first: reopening with the new rows proves the picker awaited.
      await Promise.resolve();
      h.setState(edited);
    },
  });

  await h.picker.pick(0);

  assert.equal(h.editCalls.length, 1);
  assert.equal(h.dialogCalls.length, 2);
  assert.equal(h.dialogCalls[0].edit, true);
  assert.equal(h.dialogCalls[1].edit, true);
  assert.deepEqual(h.dialogCalls[1].options.map((option) => option.value), ["0", "1"]);
  assert.match(h.dialogCalls[1].options[0].title, /model-z-low/);
  assert.equal(h.dialogCalls[1].current, "0");
  assert.equal(h.switchCalls.length, 0, "editing must not switch models");
  assert.equal(h.writes.length, 0);
  assert.equal(h.toasts.length, 0);
  assert.deepEqual(h.state(), edited);
});

test("the edit sentinel without an editor reports an error and keeps the picker open", async () => {
  const answers = ["@edit", undefined];
  const h = harness({ select: async () => answers.shift() });

  await h.picker.pick(0);

  assert.equal(h.dialogCalls.length, 2);
  assert.equal(h.toasts.at(-1).variant, "error");
  assert.match(h.toasts.at(-1).message, /ladder editor is unavailable/);
  assert.equal(h.switchCalls.length, 0);
});

test("an empty ladder still opens the picker with an empty list", async () => {
  const h = harness({
    ladder: { version: 1, cursor: 0, entries: [] },
    select: async () => undefined,
  });

  await h.picker.pick(0);

  assert.equal(h.dialogCalls.length, 1);
  assert.deepEqual(h.dialogCalls[0].options, []);
  assert.equal(h.dialogCalls[0].current, "0");
  assert.equal(h.dialogCalls[0].edit, true);
  assert.equal(h.toasts.length, 0);
  assert.equal(h.switchCalls.length, 0);
});

test("the empty picker's editor can add the first rung", async () => {
  const answers = ["@edit", undefined];
  const h = harness({
    ladder: { version: 1, cursor: 0, entries: [] },
    select: async () => answers.shift(),
    editLadder: async () => {
      await Promise.resolve();
      h.setState({
        version: 1,
        cursor: 0,
        entries: [{ providerID: "acme", modelID: "model-z", label: "model-z" }],
      });
    },
  });

  await h.picker.pick(0);

  assert.equal(h.editCalls.length, 1);
  assert.equal(h.dialogCalls.length, 2);
  assert.deepEqual(h.dialogCalls[0].options, []);
  assert.deepEqual(h.dialogCalls[1].options.map((option) => option.value), ["0"]);
  assert.equal(h.toasts.length, 0);
  assert.equal(h.switchCalls.length, 0);
});

test("editing the ladder down to empty reopens the empty picker", async () => {
  const answers = ["@edit", undefined];
  const h = harness({
    select: async () => answers.shift(),
    editLadder: async () => h.setState({ version: 1, cursor: 0, entries: [] }),
  });

  await h.picker.pick(0);

  assert.equal(h.dialogCalls.length, 2);
  assert.deepEqual(h.dialogCalls[1].options, []);
  assert.equal(h.dialogCalls[1].current, "0");
  assert.equal(h.toasts.length, 0);
  assert.equal(h.switchCalls.length, 0);
});

test("a route change during editing abandons the picker", async () => {
  const answers = ["@edit", "0"];
  const h = harness({
    select: async () => answers.shift(),
    editLadder: async () => {
      h.setRoute({ type: "session", sessionID: "ses_other" });
    },
  });

  await h.picker.pick(0);

  assert.equal(h.dialogCalls.length, 1);
  assert.equal(h.switchCalls.length, 0);
  assert.equal(h.toasts.length, 0);
});

test("a route change during the post-editor status refresh does not reopen the picker", async () => {
  let selects = 0;
  let h;
  h = harness({
    select: async () => (selects++ === 0 ? "@edit" : undefined),
    editLadder: async () => {},
    getStatus: async () => {
      if (selects === 1) h.setRoute({ type: "session", sessionID: "ses_other" });
      return undefined;
    },
  });

  await h.picker.pick(0);

  assert.equal(h.dialogCalls.length, 1);
  assert.equal(h.switchCalls.length, 0);
});

test("an edit invalidates the cached applied row for later picker opens", async () => {
  const answers = ["1", "@edit", undefined, undefined];
  const h = harness({
    select: async () => answers.shift(),
    editLadder: async () => h.setState({
      version: 1,
      cursor: 0,
      entries: [LADDER.entries[0], LADDER.entries[2]],
    }),
  });

  await h.picker.pick(0);
  await h.picker.pick(0);
  assert.equal(h.dialogCalls[2].current, "0", "the picker immediately after the edit follows the cursor");

  await h.picker.pick(0);
  assert.equal(h.dialogCalls[3].current, "0", "a later picker must not use the stale applied row");
});

test("an external ladder change invalidates the cached applied row", async () => {
  const answers = ["1", undefined];
  const h = harness({ select: async () => answers.shift() });

  await h.picker.pick(0);
  // Simulate a hand edit or a palette-editor write between two F3 presses.
  h.setState({
    version: 1,
    cursor: 0,
    entries: [LADDER.entries[0], LADDER.entries[2]],
  });
  await h.picker.pick(0);

  assert.equal(h.dialogCalls[1].current, "0", "the stale applied row must not win");
});
