// Unit tests for the scheduler "When" model picker helpers (two-step
// model + effort), the footer hint fitter, and the symlink-safe options writer
// (../shared.js).  node:test, siblings' convention.  The picker is two-step:
// model, then effort variant; the variant flows into the model ref.
import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  applyWhenModelChoice,
  pickWhenModel,
  readOptionsFile,
  toModelRef,
  userOptionsPath,
  whenEffortChoices,
  whenModelRowFor,
  whenModelRows,
  wrapFooterHints,
  writeSchedulerOptions,
} from "../shared.js";

// Isolated scratch tree: tests never touch the developer's real config.
function withTemp(t) {
  const dir = mkdtempSync(join(tmpdir(), "scheduler-model-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function isolated(dir) {
  return { env: { XDG_CONFIG_HOME: join(dir, "xdg") }, home: join(dir, "home") };
}

test("whenModelRows: filters disabled/unusable, sorts, builds titles/descriptions/values", () => {
  const models = [
    { providerID: "zeta", modelID: "z1", name: "Zebra", enabled: true },
    { providerID: "acme", modelID: "b2", name: "Beta" },
    { providerID: "acme", modelID: "a1", name: "Alpha" },
    { providerID: "acme", modelID: "off", name: "Disabled", enabled: false },
    { providerID: "acme", id: "c3", name: "No modelID" }, // id fallback
    { providerID: "acme", modelID: "no-name" }, // title falls back to id
    { modelID: "no-provider", name: "Unusable" }, // skip: no providerID
    { providerID: "acme", name: "Unusable" }, // skip: no id
    null,
    1,
    "x",
    [],
  ];
  const rows = whenModelRows(models);
  assert.deepEqual(rows.map((r) => r.title), ["Alpha", "Beta", "No modelID", "no-name", "Zebra"]);
  assert.deepEqual(rows.map((r) => r.value), ["0", "1", "2", "3", "4"]); // stable string indices
  assert.deepEqual(rows.map((r) => r.description), [
    "acme/a1",
    "acme/b2",
    "acme/c3",
    "acme/no-name",
    "zeta/z1",
  ]);
  assert.equal(rows[0].model.modelID, "a1"); // model record carried through
  // enabled: undefined counts as enabled; an explicit false is dropped
  assert.equal(whenModelRows([{ providerID: "p", modelID: "m" }]).length, 1);
  // name falls back to the model id
  assert.equal(whenModelRows([{ providerID: "p", modelID: "m" }])[0].title, "m");
});

test("whenModelRows: case-insensitive sort with modelID tiebreak, empty/garbage input", () => {
  const ci = whenModelRows([
    { providerID: "p", name: "Zebra", modelID: "1" },
    { providerID: "p", name: "apple", modelID: "2" },
  ]);
  assert.deepEqual(ci.map((r) => r.title), ["apple", "Zebra"]);
  const tie = whenModelRows([
    { providerID: "p", name: "Same", modelID: "z" },
    { providerID: "p", name: "Same", modelID: "a" },
  ]);
  assert.deepEqual(tie.map((r) => r.description), ["p/a", "p/z"]);
  for (const garbage of [undefined, null, [], "garbage", 42]) {
    assert.deepEqual(whenModelRows(garbage), []);
  }
});

test("whenModelRowFor: matches the configured ref by providerID + modelID and by id", () => {
  const rows = whenModelRows([
    { providerID: "acme", modelID: "model-a", name: "Alpha" },
    { providerID: "acme", modelID: "model-b", name: "Beta" },
  ]);
  assert.equal(whenModelRowFor(rows, { providerID: "acme", id: "model-b" }), rows[1]);
  assert.equal(whenModelRowFor(rows, { providerID: "acme", id: "model-a" }), rows[0]);
  // the record id matches when the record has no modelID
  const fallback = whenModelRows([{ providerID: "p", id: "rec-1" }]);
  assert.equal(whenModelRowFor(fallback, { providerID: "p", id: "rec-1" }), fallback[0]);
  // no match / missing parts / empty rows -> undefined
  assert.equal(whenModelRowFor(rows, { providerID: "other", id: "model-a" }), undefined);
  assert.equal(whenModelRowFor(rows, { providerID: "acme", id: "missing" }), undefined);
  assert.equal(whenModelRowFor(rows, undefined), undefined);
  assert.equal(whenModelRowFor(rows, {}), undefined);
  assert.equal(whenModelRowFor(rows, { providerID: "acme" }), undefined);
  assert.equal(whenModelRowFor(undefined, { providerID: "acme", id: "model-a" }), undefined);
  assert.equal(whenModelRowFor([], { providerID: "acme", id: "model-a" }), undefined);
});

test("applyWhenModelChoice: rewrites model, sets/deletes variant, preserves unrelated keys", () => {
  const raw = {
    model: { providerID: "old", id: "prev" }, // object form, overwritten
    models: ["old/prev"],
    tick_ms: 9000,
    descriptions: { a: "b" },
    unknownKey: "keep",
  };
  // No variant argument => delete any stale variant, keep everything else.
  const next = applyWhenModelChoice(raw, "acme", "model-a");
  assert.equal(next.model, "acme/model-a");
  assert.equal(typeof next.model, "string"); // string overwrites object form
  assert.equal(next.tick_ms, 9000);
  assert.deepEqual(next.descriptions, { a: "b" });
  assert.equal(next.unknownKey, "keep");
  assert.equal(next.models, raw.models); // any models array is left untouched (same ref)
  assert.deepEqual(next.models, ["old/prev"]);
  assert.equal("variant" in next, false); // default: no variant key

  // A variant is set as a top-level key (and trimmed).
  const withVariant = applyWhenModelChoice(raw, "acme", "model-a", " high ");
  assert.equal(withVariant.model, "acme/model-a");
  assert.equal(withVariant.variant, "high");
  assert.equal(withVariant.tick_ms, 9000); // other keys still preserved
  assert.deepEqual(withVariant.descriptions, { a: "b" });
  assert.equal(withVariant.unknownKey, "keep");

  // A stale top-level variant is deleted for the default effort; raw is never mutated.
  const stale = { ...raw, variant: "low" };
  assert.equal("variant" in applyWhenModelChoice(stale, "acme", "model-a", ""), false);
  assert.equal("variant" in applyWhenModelChoice(stale, "acme", "model-a"), false);
  assert.equal("variant" in applyWhenModelChoice(stale, "acme", "model-a", "   "), false);
  assert.equal(stale.variant, "low");

  // ids are trimmed.
  assert.equal(applyWhenModelChoice(raw, " acme ", " model-a ").model, "acme/model-a");
  assert.equal(raw.model.providerID, "old");
  assert.equal(raw.model.id, "prev");
  // a missing/invalid raw still yields a clean object
  assert.deepEqual(applyWhenModelChoice(null, "p", "m"), { model: "p/m" });
  assert.deepEqual(applyWhenModelChoice(null, "p", "m", "x"), { model: "p/m", variant: "x" });
});

test("applyWhenModelChoice: rejects an empty provider or model id", () => {
  assert.throws(() => applyWhenModelChoice({}, "", "m"), TypeError);
  assert.throws(() => applyWhenModelChoice({}, "p", ""), TypeError);
  assert.throws(() => applyWhenModelChoice({}, "  ", "  "), TypeError);
  assert.throws(() => applyWhenModelChoice({}, undefined, undefined), TypeError);
});

test("toModelRef: preserves variant on object refs; strings have none", () => {
  assert.deepEqual(toModelRef("acme/model-a"), { providerID: "acme", id: "model-a" });
  assert.deepEqual(toModelRef({ providerID: "acme", id: "model-a" }), { providerID: "acme", id: "model-a" });
  assert.deepEqual(toModelRef({ providerID: "acme", id: "model-a", variant: "low" }),
    { providerID: "acme", id: "model-a", variant: "low" });
  // variant is trimmed; a blank variant is dropped
  assert.deepEqual(toModelRef({ providerID: "acme", id: "m", variant: " high " }),
    { providerID: "acme", id: "m", variant: "high" });
  assert.deepEqual(toModelRef({ providerID: "acme", id: "m", variant: "  " }),
    { providerID: "acme", id: "m" });
  // a {data: ...} envelope is unwrapped
  assert.deepEqual(toModelRef({ data: { providerID: "acme", id: "m", variant: "low" } }),
    { providerID: "acme", id: "m", variant: "low" });
  // unresolvable
  assert.equal(toModelRef(undefined), undefined);
  assert.equal(toModelRef({ providerID: "acme" }), undefined);
  assert.equal(toModelRef("noslash"), undefined);
});

test("pickWhenModel: applies top-level variant; a ref-pinned variant wins", () => {
  // string model + top-level variant -> variant applied
  assert.deepEqual(pickWhenModel({ model: "acme/model-a", variant: "low" }),
    { providerID: "acme", id: "model-a", variant: "low" });
  // whitespace-only / no variant -> plain ref
  assert.deepEqual(pickWhenModel({ model: "acme/model-a", variant: "  " }),
    { providerID: "acme", id: "model-a" });
  assert.deepEqual(pickWhenModel({ model: "acme/model-a" }),
    { providerID: "acme", id: "model-a" });
  // a variant pinned on the object ref wins over the top-level one
  assert.deepEqual(pickWhenModel({ model: { providerID: "acme", id: "m", variant: "high" }, variant: "low" }),
    { providerID: "acme", id: "m", variant: "high" });
  // models[] fallback also receives the top-level variant
  assert.deepEqual(pickWhenModel({ models: ["acme/model-a", "acme/model-b"], variant: "medium" }),
    { providerID: "acme", id: "model-a", variant: "medium" });
  // no resolvable model -> undefined
  assert.equal(pickWhenModel({ variant: "low" }), undefined);
  assert.equal(pickWhenModel({}), undefined);
  assert.equal(pickWhenModel(), undefined);
});

test("whenEffortChoices: default first, then named variants, blank ids ignored", () => {
  assert.deepEqual(whenEffortChoices({ variants: [{ id: "low" }, { id: "high" }] }), [
    { value: "", title: "default (no effort)" },
    { value: "low", title: "low" },
    { value: "high", title: "high" },
  ]);
  // trims ids, ignores blanks / non-string ids / garbage entries
  assert.deepEqual(whenEffortChoices({ variants: [{ id: " low " }, { id: "" }, { id: "  " }, 5, null, "high"] }), [
    { value: "", title: "default (no effort)" },
    { value: "low", title: "low" },
  ]);
  // no variants / garbage model -> just the default
  for (const m of [undefined, null, {}, { variants: "x" }, { variants: [] }, 42]) {
    assert.deepEqual(whenEffortChoices(m), [{ value: "", title: "default (no effort)" }]);
  }
});

test("two-step picker (pure helpers): row -> effort -> apply -> pickWhenModel round-trip", (t) => {
  const dir = withTemp(t);
  const { env, home } = isolated(dir);
  const models = [
    { providerID: "acme", modelID: "model-a", name: "Alpha", variants: [{ id: "low" }, { id: "high" }] },
    { providerID: "acme", modelID: "model-b", name: "Beta", variants: [{ id: "medium" }] },
  ];
  const rows = whenModelRows(models);
  assert.deepEqual(rows.map((r) => r.title), ["Alpha", "Beta"]);

  // Step one picks "Beta"; step two picks its "medium" effort.
  const row = whenModelRowFor(rows, { providerID: "acme", id: "model-b" });
  assert.equal(row, rows[1]);
  const choices = whenEffortChoices(row.model);
  assert.deepEqual(choices.map((c) => c.value), ["", "medium"]);
  const variant = "medium"; // resolved select value

  // Persist via the writer and read back through the interpret-site resolver.
  const next = applyWhenModelChoice(readOptionsFile(env, home), row.model.providerID, row.model.modelID, variant);
  writeSchedulerOptions(next, env, home);
  assert.deepEqual(pickWhenModel(readOptionsFile(env, home)),
    { providerID: "acme", id: "model-b", variant: "medium" });

  // Re-picking with the default effort clears the variant but keeps the model.
  const next2 = applyWhenModelChoice(readOptionsFile(env, home), row.model.providerID, row.model.modelID, "");
  writeSchedulerOptions(next2, env, home);
  assert.deepEqual(pickWhenModel(readOptionsFile(env, home)),
    { providerID: "acme", id: "model-b" });
});

test("writeSchedulerOptions: creates parent dirs, replaces atomically, validates object, no temp left", (t) => {
  const dir = withTemp(t);
  const { env, home } = isolated(dir);
  const configPath = userOptionsPath(env, home);
  assert.equal(existsSync(dirname(configPath)), false); // parent dirs absent to start
  const returned = writeSchedulerOptions(
    { model: "acme/model-a", tick_ms: 9000 },
    env,
    home,
  );
  assert.equal(returned, configPath); // the resolved user path
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
    model: "acme/model-a",
    tick_ms: 9000,
  });
  assert.ok(readFileSync(configPath, "utf8").endsWith("\n"));
  // second write overwrites; no temp files are left behind
  writeSchedulerOptions({ model: "beta/b" }, env, home);
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { model: "beta/b" });
  assert.deepEqual(readdirSync(dirname(configPath)).filter((f) => f.endsWith(".tmp")), []);
  // non-object payloads are rejected before touching the filesystem
  assert.throws(() => writeSchedulerOptions(null, env, home), TypeError);
  assert.throws(() => writeSchedulerOptions([], env, home), TypeError);
  assert.throws(() => writeSchedulerOptions("x", env, home), TypeError);
});

test("writeSchedulerOptions: writes only the isolated user path (never the real config; no mirror)", (t) => {
  const dir = withTemp(t);
  const { env, home } = isolated(dir);
  const configPath = userOptionsPath(env, home);
  // Explicit env/home guarantee the developer's real config is never a target.
  assert.ok(configPath.startsWith(dir), "user path must be inside the temp sandbox");
  writeSchedulerOptions({ model: "acme/model-a" }, env, home);
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { model: "acme/model-a" });
  // No mirror, no temp: exactly one file in the config directory.
  assert.deepEqual(readdirSync(dirname(configPath)), [basename(configPath)]);
});

test("writeSchedulerOptions: preserves a symlink and writes through to its target", (t) => {
  const dir = withTemp(t);
  const { env, home } = isolated(dir);
  const configPath = userOptionsPath(env, home);
  mkdirSync(dirname(configPath), { recursive: true });
  const target = join(dir, "real", "target.json");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify({ model: "old/x", tick_ms: 9 }) + "\n");
  symlinkSync(target, configPath);
  assert.equal(lstatSync(configPath).isSymbolicLink(), true);

  const returned = writeSchedulerOptions({ model: "acme/new" }, env, home);

  assert.equal(returned, configPath); // unchanged public return value
  assert.equal(lstatSync(configPath).isSymbolicLink(), true); // link still a link
  assert.equal(readlinkSync(configPath), target); // still points at the same target
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { model: "acme/new" });
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { model: "acme/new" });
  assert.deepEqual(readdirSync(dirname(target)).filter((f) => f.endsWith(".tmp")), []);
});

test("writeSchedulerOptions: writes to a dangling symlink's final target", (t) => {
  const dir = withTemp(t);
  const { env, home } = isolated(dir);
  const configPath = userOptionsPath(env, home);
  mkdirSync(dirname(configPath), { recursive: true });
  const target = join(dir, "not-yet", "created.json");
  symlinkSync(target, configPath); // dangling: target does not exist yet
  assert.equal(existsSync(configPath), false);

  writeSchedulerOptions({ model: "acme/dangling" }, env, home);

  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { model: "acme/dangling" });
  assert.equal(lstatSync(configPath).isSymbolicLink(), true); // link preserved
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { model: "acme/dangling" });
  // a brand-new file is private (0o600), subject to the process umask
  assert.equal(statSync(target).mode & 0o777, 0o600 & ~process.umask());
});

test("writeSchedulerOptions: preserves the existing file mode", (t) => {
  const dir = withTemp(t);
  const { env, home } = isolated(dir);
  const configPath = userOptionsPath(env, home);
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, "{}\n");
  chmodSync(configPath, 0o640);

  writeSchedulerOptions({ model: "p/m" }, env, home);

  const expected = 0o640 & ~process.umask();
  assert.equal(statSync(configPath).mode & 0o777, expected);
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { model: "p/m" });
});

test("writeSchedulerOptions: rejects a symlink cycle", (t) => {
  const dir = withTemp(t);
  const { env, home } = isolated(dir);
  const configPath = userOptionsPath(env, home);
  mkdirSync(dirname(configPath), { recursive: true });
  symlinkSync(configPath, configPath); // self-referential cycle
  assert.throws(
    () => writeSchedulerOptions({ model: "p/m" }, env, home),
    /cycle/,
  );
});

// The interpret-site merge in index.js is not directly unit-testable here (no
// importable plugin runtime), but the shared pieces line up: after a picker
// choice is applied and written, reading the file back through pickWhenModel
// resolves to exactly the newly chosen model — what the NEXT interpretation
// would use.  Other keys (e.g. tick_ms) survive the write.
test("pickWhenModel honours a written choice (server reads the file per call)", (t) => {
  const dir = withTemp(t);
  const { env, home } = isolated(dir);
  const rows = whenModelRows([
    { providerID: "acme", modelID: "model-a", name: "Alpha" },
    { providerID: "acme", modelID: "model-b", name: "Beta" },
  ]);
  writeSchedulerOptions({ model: "acme/model-a", tick_ms: 9000 }, env, home);
  assert.deepEqual(pickWhenModel(readOptionsFile(env, home)), { providerID: "acme", id: "model-a" });

  const chosen = rows[1];
  const next = applyWhenModelChoice(
    readOptionsFile(env, home),
    chosen.model.providerID,
    chosen.model.modelID,
  );
  writeSchedulerOptions(next, env, home);

  assert.deepEqual(pickWhenModel(readOptionsFile(env, home)), {
    providerID: "acme",
    id: "model-b",
  });
  assert.equal(JSON.parse(readFileSync(userOptionsPath(env, home), "utf8")).tick_ms, 9000);
});

// ---- footer hint wrapper ---------------------------------------------------

const lineWidth = (arr, gap = 3) =>
  arr.reduce((total, h) => total + h.length, 0) + gap * Math.max(0, arr.length - 1);

// The picker's hints as the footer advertises them (enter actions, the
// caller's hotkeys, then the navigation hint last).  The screenshot showed
// this list cut off after "c clear" with an ellipsis.
const PICKER_HINTS = [
  "enter actions",
  "n new",
  "m model",
  "x purge done",
  "d disable/enable",
  "D delete",
  "h hist",
  "c clear",
  "↑/↓ move",
];

test("wrapFooterHints: the picker's hints wrap into ordered rows, none dropped", () => {
  const lines = wrapFooterHints(PICKER_HINTS, 60);
  assert.ok(lines.length > 1);
  assert.deepEqual(lines.flat(), PICKER_HINTS);
  assert.equal(lines.flat().includes("↑/↓ move"), true); // the last hint survives
  for (const line of lines) assert.ok(lineWidth(line) <= 60);
  assert.equal(JSON.stringify(lines).includes("…"), false);
});

test("wrapFooterHints: rows stay within the budget; only a lone over-long hint may exceed it", () => {
  for (const budget of [24, 30, 42, 60, 80, 108]) {
    const lines = wrapFooterHints(PICKER_HINTS, budget);
    assert.deepEqual(lines.flat(), PICKER_HINTS);
    for (const line of lines) {
      if (lineWidth(line) > budget) assert.equal(line.length, 1, `budget ${budget}: ${lineWidth(line)}`);
      if (line.length === 1) assert.equal(lineWidth(line), line[0].length);
      else assert.ok(lineWidth(line) <= budget, `budget ${budget}: ${lineWidth(line)}`);
    }
  }
});

test("wrapFooterHints: the gap is counted between hints only", () => {
  assert.deepEqual(wrapFooterHints(["aaaa", "bbbb"], 11, 3), [["aaaa", "bbbb"]]); // exact fit
  assert.deepEqual(wrapFooterHints(["aaaa", "bbbb"], 10, 3), [["aaaa"], ["bbbb"]]);
  assert.deepEqual(wrapFooterHints(["aaaa", "bbbb"], 9, 0), [["aaaa", "bbbb"]]);
  assert.deepEqual(wrapFooterHints(["aaaa", "bbbb"], 7, 0), [["aaaa"], ["bbbb"]]);
  assert.deepEqual(wrapFooterHints(["a", "b", "c"], 4, 1), [["a", "b"], ["c"]]);
});

test("wrapFooterHints: filters empty hints and always returns at least one line", () => {
  assert.deepEqual(wrapFooterHints(["a", null, "", undefined, "b"], 20), [["a", "b"]]);
  assert.deepEqual(wrapFooterHints(["", null], 20), [[]]);
  assert.deepEqual(wrapFooterHints([], 20), [[]]);
  for (const junk of [undefined, null, "x", 42, {}]) {
    assert.deepEqual(wrapFooterHints(junk, 20), [[]]);
  }
  // Invalid budgets are clamped and never throw; every hint is still emitted.
  for (const budget of [NaN, -5, undefined, null, "x"]) {
    assert.deepEqual(wrapFooterHints(["a", "b"], budget).flat(), ["a", "b"]);
  }
});

test("wrapFooterHints: never mutates its input", () => {
  const hints = ["aaaa", "bbbb", "", "cccc"];
  const snapshot = JSON.stringify(hints);
  const lines = wrapFooterHints(hints, 9);
  assert.equal(JSON.stringify(hints), snapshot);
  assert.notEqual(lines, hints);
  assert.notEqual(lines[0], hints);
  assert.equal(JSON.stringify(lines).includes("…"), false);
});

test("wrapFooterHints: a single over-long hint owns its row, whole and intact", () => {
  const long = "a very very long hint";
  assert.deepEqual(wrapFooterHints(["short", long], 10), [["short"], [long]]);
  assert.deepEqual(wrapFooterHints([long], 10), [[long]]);
  assert.equal(lineWidth(wrapFooterHints([long], 10)[0]), long.length);
  assert.equal(wrapFooterHints([long], 10)[0][0].endsWith("…"), false);
});

test("wrapFooterHints: no ellipsis, no duplicate or omitted hint at any budget", () => {
  for (const budget of [0, 1, 4, 8, 12, 16, 20, 24, 42, 60, 106]) {
    const lines = wrapFooterHints(PICKER_HINTS, budget, 3);
    assert.ok(lines.length >= 1);
    assert.deepEqual(lines.flat(), PICKER_HINTS, `budget ${budget}`);
    assert.equal(lines.flat().filter((hint) => hint.includes("…")).length, 0);
  }
});
