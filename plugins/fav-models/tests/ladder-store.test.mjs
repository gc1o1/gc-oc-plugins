import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ENV_OVERRIDE,
  addEntry,
  adjacentLadderPath,
  chooseStep,
  defaultLadder,
  describeEntry,
  findEntryIndex,
  normalizeLadder,
  readLadder,
  readLadderAt,
  removeEntry,
  resolveLadderPath,
  setEntry,
  writeLadder,
  writeLadderAt,
} from "../ladder-store.js";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "fav-models-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function row(providerID, modelID, variant, label) {
  const entry = { providerID, modelID };
  if (label) entry.label = label;
  if (variant) entry.variant = variant;
  return entry;
}

test("default ladder is empty", () => {
  const ladder = defaultLadder();
  assert.equal(ladder.version, 1);
  assert.equal(ladder.cursor, 0);
  assert.deepEqual(ladder.entries, []);
});

test("normalizeLadder drops invalid rows, accepts id, trims and clamps", () => {
  const ladder = normalizeLadder({
    version: 2,
    cursor: 99,
    entries: [
      {
        providerID: " acme ",
        modelID: " m1 ",
        label: " one ",
        variant: " low ",
        note: " cost $0.42 \n · IQ 41 ",
      },
      { providerID: "acme", id: "m2" },
      null,
      { providerID: "acme" },
      { modelID: "m3" },
      { providerID: "acme", modelID: "m4", variant: "   ", label: "  ", note: "   " },
    ],
  });

  assert.equal(ladder.version, 2);
  assert.equal(ladder.cursor, 2);
  assert.deepEqual(ladder.entries, [
    {
      providerID: "acme",
      modelID: "m1",
      label: "one",
      variant: "low",
      note: "cost $0.42 · IQ 41",
    },
    { providerID: "acme", modelID: "m2" },
    { providerID: "acme", modelID: "m4" },
  ]);
});

test("normalizeLadder handles empty and malformed input", () => {
  assert.deepEqual(normalizeLadder(null), { version: 1, cursor: 0, entries: [] });
  assert.deepEqual(normalizeLadder("nope"), { version: 1, cursor: 0, entries: [] });
  assert.deepEqual(normalizeLadder({ entries: "nope" }), {
    version: 1,
    cursor: 0,
    entries: [],
  });

  const low = normalizeLadder({ cursor: -5, entries: [row("p", "m")] });
  assert.equal(low.cursor, 0);
  const text = normalizeLadder({ cursor: "2", entries: [row("p", "m")] });
  assert.equal(text.cursor, 0);
  const empty = normalizeLadder({ cursor: 5, entries: [] });
  assert.equal(empty.cursor, 0);
});

test("resolveLadderPath honours override, XDG and the home default", () => {
  const home = "/home/tester";
  assert.equal(
    resolveLadderPath({}, home),
    join(home, ".config", "opencode", "fav-models", "ladder.json"),
  );
  assert.equal(
    resolveLadderPath({ XDG_CONFIG_HOME: "/xdg" }, home),
    join("/xdg", "opencode", "fav-models", "ladder.json"),
  );
  assert.equal(
    resolveLadderPath({ XDG_CONFIG_HOME: "   " }, home),
    join(home, ".config", "opencode", "fav-models", "ladder.json"),
  );
  assert.equal(
    resolveLadderPath({ [ENV_OVERRIDE]: "/custom/ladder.json" }, home),
    "/custom/ladder.json",
  );
  assert.equal(
    resolveLadderPath({ [ENV_OVERRIDE]: "~/ladder.json" }, home),
    join(home, "ladder.json"),
  );
  assert.equal(
    resolveLadderPath(
      { [ENV_OVERRIDE]: "/custom/ladder.json", XDG_CONFIG_HOME: "/xdg" },
      home,
    ),
    "/custom/ladder.json",
  );
});

test("adjacent ladder path points at ladder.json beside the plugin", () => {
  assert.ok(adjacentLadderPath().endsWith("/ladder.json"));
});

test("readLadderAt falls back on a missing or corrupt file", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "ladder.json");

  assert.deepEqual(readLadderAt(path), defaultLadder());

  mkdirSync(dir, { recursive: true });
  writeFileSync(path, "{ not json");
  assert.deepEqual(readLadderAt(path), defaultLadder());
});

test("writeLadderAt creates directories, writes atomically and clamps", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "nested", "ladder.json");

  writeLadderAt(
    {
      version: 1,
      cursor: 9,
      entries: [row("p", "m", "high", "only")],
    },
    path,
  );

  assert.ok(existsSync(path));
  const text = readFileSync(path, "utf8");
  assert.ok(text.endsWith("\n"));
  const parsed = JSON.parse(text);
  assert.equal(parsed.cursor, 0);
  assert.deepEqual(parsed.entries, [row("p", "m", "high", "only")]);
  assert.deepEqual(readFileSync(path, "utf8"), text);

  // Overwrite with a different content and leave no temp files behind.
  writeLadderAt({ entries: [row("p", "m2")] }, path);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).entries[0].modelID, "m2");
  assert.deepEqual(readdirSync(join(dir, "nested")), ["ladder.json"]);
});

test("readLadder prefers the user file over the adjacent fallback", (t) => {
  const dir = tempDir(t);
  const user = join(dir, "user.json");
  const fallback = join(dir, "fallback.json");

  assert.deepEqual(readLadder({ path: user, fallbackPath: fallback }), defaultLadder());

  writeLadderAt({ entries: [row("p", "fallback")] }, fallback);
  assert.equal(
    readLadder({ path: user, fallbackPath: fallback }).entries[0].modelID,
    "fallback",
  );

  writeLadderAt({ entries: [row("p", "user")] }, user);
  assert.equal(
    readLadder({ path: user, fallbackPath: fallback }).entries[0].modelID,
    "user",
  );

  assert.equal(
    readLadder({ path: user, fallback: false }).entries[0].modelID,
    "user",
  );
  assert.deepEqual(
    readLadder({ path: join(dir, "other.json"), fallback: false }),
    defaultLadder(),
  );
});

test("writeLadder writes to the resolved user path", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "env", "ladder.json");

  writeLadder(
    { entries: [row("p", "m", "low")] },
    { env: { [ENV_OVERRIDE]: path }, home: dir },
  );

  assert.ok(existsSync(path));
  assert.equal(JSON.parse(readFileSync(path, "utf8")).entries[0].modelID, "m");
});

test("findEntryIndex matches variant, model and cursor preference", () => {
  const entries = [
    row("p", "model-a", "low"),
    row("p", "model-b", "max"),
    row("p", "model-a", "medium"),
  ];
  const ladder = { version: 1, cursor: 0, entries };

  assert.equal(findEntryIndex(ladder, { providerID: "p", modelID: "model-a", variant: "low" }), 0);
  assert.equal(findEntryIndex(ladder, { providerID: "p", modelID: "model-a", variant: "medium" }), 2);
  assert.equal(findEntryIndex(ladder, { providerID: "p", modelID: "model-a" }), 0);
  assert.equal(
    findEntryIndex({ ...ladder, cursor: 2 }, { providerID: "p", modelID: "model-a" }),
    2,
  );
  assert.equal(
    findEntryIndex(ladder, { providerID: "p", modelID: "model-a", variant: "high" }),
    0,
  );
  assert.equal(
    findEntryIndex(ladder, { providerID: "p", id: "model-b", variant: "max" }),
    1,
  );
  assert.equal(findEntryIndex(ladder, { providerID: "x", modelID: "model-a" }), -1);
  assert.equal(findEntryIndex(ladder, { providerID: "p" }), -1);
  assert.equal(findEntryIndex(ladder, undefined), -1);
});

test("chooseStep wraps and handles an unknown current model", () => {
  const entries = [row("p", "a"), row("p", "b"), row("p", "c")];
  const ladder = { version: 1, cursor: 0, entries };

  assert.deepEqual(chooseStep(ladder, { providerID: "p", modelID: "a" }, 1), {
    index: 1,
    entry: entries[1],
  });
  assert.deepEqual(chooseStep(ladder, { providerID: "p", modelID: "a" }, -1), {
    index: 2,
    entry: entries[2],
  });
  assert.deepEqual(chooseStep(ladder, { providerID: "p", modelID: "c" }, 1), {
    index: 0,
    entry: entries[0],
  });
  assert.deepEqual(chooseStep(ladder, { providerID: "p", modelID: "zzz" }, 1), {
    index: 0,
    entry: entries[0],
  });
  assert.deepEqual(chooseStep(ladder, { providerID: "p", modelID: "zzz" }, -1), {
    index: 2,
    entry: entries[2],
  });
  assert.deepEqual(chooseStep(ladder, undefined, 1), {
    index: 0,
    entry: entries[0],
  });
  assert.deepEqual(chooseStep(ladder, undefined, -1), {
    index: 2,
    entry: entries[2],
  });
  assert.deepEqual(chooseStep({ entries: [] }, undefined, 1), {
    index: -1,
    entry: null,
  });
});

test("chooseStep steps between two efforts of the same model", () => {
  const entries = [
    row("p", "model-a", "low"),
    row("p", "model-a", "medium"),
    row("p", "model-a", "high"),
  ];
  const ladder = { version: 1, cursor: 0, entries };

  assert.equal(
    chooseStep(ladder, { providerID: "p", modelID: "model-a", variant: "low" }, 1).entry.variant,
    "medium",
  );
  assert.equal(
    chooseStep(ladder, { providerID: "p", modelID: "model-a", variant: "medium" }, -1).entry.variant,
    "low",
  );
});

test("addEntry appends without mutating the input", () => {
  const base = {
    version: 1,
    cursor: 0,
    entries: [row("p", "a", null, "a"), row("p", "b", null, "b")],
  };

  const added = addEntry(base, {
    ...row("p", "c", "high", "c"),
    note: "cost $0.10 · IQ 30",
  });
  assert.equal(added.entries.length, 3);
  assert.equal(added.entries[2].modelID, "c");
  assert.equal(added.entries[2].note, "cost $0.10 · IQ 30");
  assert.equal(base.entries.length, 2);

  assert.throws(() => addEntry(base, { providerID: "p" }), /providerID and modelID/);
  assert.throws(() => addEntry(base, { modelID: "m" }), /providerID and modelID/);
});

test("removeEntry removes by index or label and keeps the cursor in range", () => {
  const base = {
    version: 1,
    cursor: 0,
    entries: [row("p", "a", null, "a"), row("p", "b", null, "b"), row("p", "c", null, "c")],
  };

  assert.deepEqual(removeEntry(base, 1).entries.map((e) => e.modelID), ["a", "c"]);
  assert.deepEqual(removeEntry(base, 2).entries.map((e) => e.modelID), ["a", "b"]);
  assert.deepEqual(removeEntry(base, "c").entries.map((e) => e.modelID), ["a", "b"]);
  assert.equal(removeEntry({ ...base, cursor: 2 }, 2).cursor, 1);

  const only = { version: 1, cursor: 0, entries: [row("p", "a")] };
  assert.equal(removeEntry(only, 0).cursor, 0);
  assert.equal(removeEntry(only, 0).entries.length, 0);

  assert.throws(() => removeEntry(base, 99), /no ladder entry/);
  assert.throws(() => removeEntry(base, "zzz"), /no ladder entry/);
});

test("setEntry patches and validates a row", () => {
  const base = {
    version: 1,
    cursor: 0,
    entries: [row("p", "a", null, "a"), row("p", "b", null, "b")],
  };

  const updated = setEntry(base, 1, {
    label: "bee",
    variant: "max",
    note: "cost $1.00 · IQ 55",
  });
  assert.deepEqual(updated.entries[1], {
    providerID: "p",
    modelID: "b",
    label: "bee",
    variant: "max",
    note: "cost $1.00 · IQ 55",
  });
  assert.equal(base.entries[1].label, "b");

  const cleared = setEntry(updated, 1, { variant: "", note: "" });
  assert.equal(cleared.entries[1].variant, undefined);
  assert.equal(cleared.entries[1].note, undefined);

  assert.throws(() => setEntry(base, 5, { label: "x" }), /no ladder entry at index/);
  assert.throws(() => setEntry(base, 0, { modelID: "" }), /providerID and modelID/);
});

test("describeEntry is a readable one-liner", () => {
  const entry = { label: "mid", providerID: "p", modelID: "m", variant: "high" };
  const text = describeEntry(entry, 1, 3);
  assert.ok(text.includes("2/3"));
  assert.ok(text.includes("mid"));
  assert.ok(text.includes("m"));
  assert.ok(text.includes("@high"));
  assert.equal(describeEntry(null), "no entries");
});
