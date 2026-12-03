import test from "node:test";
import assert from "node:assert/strict";

import { pickerActions, pickerOptions, pickerStart } from "../picker.js";

function row(providerID, modelID, variant, label, note) {
  const entry = { providerID, modelID };
  if (label) entry.label = label;
  if (variant) entry.variant = variant;
  if (note) entry.note = note;
  return entry;
}

function ladder(entries, cursor = 0) {
  return { version: 1, cursor, entries };
}

test("pickerStart opens on the current row for a plain pick", () => {
  const rows = [row("p", "a"), row("p", "b"), row("p", "c")];
  assert.equal(pickerStart(ladder(rows, 2), 1, 0), 1);
  assert.equal(pickerStart(ladder(rows, 2), -1, 0), 2);
  assert.equal(pickerStart(ladder(rows, 99), -1, 0), 2);
  assert.equal(pickerStart(ladder(rows, -5), -1, 0), 0);
  assert.equal(pickerStart({ entries: [] }, 0, 0), -1);
});

test("pickerStart keeps the next/previous starting rule", () => {
  const rows = [row("p", "a"), row("p", "b"), row("p", "c")];
  assert.equal(pickerStart(ladder(rows), 0, 1), 1);
  assert.equal(pickerStart(ladder(rows), 0, -1), 2);
  assert.equal(pickerStart(ladder(rows), 2, 1), 0);
  assert.equal(pickerStart(ladder(rows), 2, -1), 1);

  // An unknown current model starts at the first/last row, like the native
  // favourite cycle used to.
  assert.equal(pickerStart(ladder(rows, 1), -1, 1), 0);
  assert.equal(pickerStart(ladder(rows, 1), -1, -1), 2);
});

test("pickerStart clamps an out-of-range base before stepping", () => {
  const rows = [row("p", "a"), row("p", "b")];
  assert.equal(pickerStart(ladder(rows), 5, 1), 0);
  assert.equal(pickerStart(ladder(rows), 5, -1), 1);
});

test("pickerOptions renders labels, model ids, efforts and the current mark", () => {
  const rows = [
    row("acme", "model-a", "low", "model-a-low", "cost $0.42 · IQ 41"),
    row("other", "model-b", "xhigh"),
  ];
  const options = pickerOptions(ladder(rows), 1);

  assert.equal(options.length, 2);
  assert.deepEqual(options[0], {
    title: "1. model-a-low",
    value: "0",
    label: "model-a-low",
    description: "acme · model-a@low",
    footer: "cost $0.42 · IQ 41",
    searchFooter: "cost $0.42 · IQ 41",
  });
  assert.deepEqual(options[1], {
    title: "2. model-b@xhigh",
    value: "1",
    label: undefined,
    description: "current · other · model-b@xhigh",
  });
});

test("pickerOptions does not mark a row when the current model is unknown", () => {
  const options = pickerOptions(ladder([row("p", "a")]), -1);
  assert.equal(options[0].description, "p · a");
});

test("pickerActions binds the first ten rows to digit keys", () => {
  const calls = [];
  const actions = pickerActions(3, (command) => calls.push(command));

  assert.equal(actions.length, 3);
  assert.deepEqual(
    actions.map(({ title, label, command, bind, selection, group }) => ({
      title,
      label,
      command,
      bind,
      selection,
      group,
    })),
    [
      {
        title: "1",
        label: "1",
        command: "fav-models.select-1",
        bind: "1",
        selection: "none",
        group: "secondary",
      },
      {
        title: "2",
        label: "2",
        command: "fav-models.select-2",
        bind: "2",
        selection: "none",
        group: "secondary",
      },
      {
        title: "3",
        label: "3",
        command: "fav-models.select-3",
        bind: "3",
        selection: "none",
        group: "secondary",
      },
    ],
  );

  actions[2].onTrigger();
  assert.deepEqual(calls, [
    "dialog.select.home",
    "dialog.select.next",
    "dialog.select.next",
    "dialog.select.submit",
  ]);
});

test("pickerActions uses 0 for row 10 and caps at ten rows", () => {
  const actions = pickerActions(12, () => {});
  assert.equal(actions.length, 10);
  assert.equal(actions[8].bind, "9");
  assert.equal(actions[9].bind, "0");
  assert.equal(actions[9].title, "0");
});

test("pickerActions is empty for no rows and tolerates a missing dispatcher", () => {
  assert.deepEqual(pickerActions(0, () => {}), []);
  assert.equal(pickerActions(3, null)[0].onTrigger(), undefined);
});
