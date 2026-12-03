// Unit tests for the mcp-toggle decision-model picker helpers (shared.js)
// and the symlink-safe options writer (config.js).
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
import { dirname, join } from "node:path";
import {
  applyDecisionModelChoice,
  decisionModelRowFor,
  decisionModelRows,
  effortChoices,
  pickDecisionModel,
} from "../shared.js";
import { readOptionsFile, userOptionsPath, writeOptionsFile } from "../config.js";

function withTemp(t) {
  const dir = mkdtempSync(join(tmpdir(), "mcp-toggle-model-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Isolated env/home pair: never the developer's real config.
function isolated(dir) {
  return { env: { XDG_CONFIG_HOME: join(dir, "xdg") }, home: join(dir, "home") };
}

test("decisionModelRows: filters disabled/unusable, sorts, builds titles/descriptions/values", () => {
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
  const rows = decisionModelRows(models);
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
  assert.equal(decisionModelRows([{ providerID: "p", modelID: "m" }]).length, 1);
  // name falls back to the model id
  assert.equal(decisionModelRows([{ providerID: "p", modelID: "m" }])[0].title, "m");
});

test("decisionModelRows: case-insensitive sort with modelID tiebreak, empty input", () => {
  const ci = decisionModelRows([
    { providerID: "p", name: "Zebra", modelID: "1" },
    { providerID: "p", name: "apple", modelID: "2" },
  ]);
  assert.deepEqual(ci.map((r) => r.title), ["apple", "Zebra"]);
  const tie = decisionModelRows([
    { providerID: "p", name: "Same", modelID: "z" },
    { providerID: "p", name: "Same", modelID: "a" },
  ]);
  assert.deepEqual(tie.map((r) => r.description), ["p/a", "p/z"]);
  for (const garbage of [undefined, null, [], "garbage", 42]) {
    assert.deepEqual(decisionModelRows(garbage), []);
  }
});

test("decisionModelRowFor: matches the configured ref by providerID + model id", () => {
  const rows = decisionModelRows([
    { providerID: "acme", modelID: "model-a", name: "Alpha" },
    { providerID: "acme", modelID: "model-b", name: "Beta" },
  ]);
  assert.equal(decisionModelRowFor(rows, { providerID: "acme", id: "model-b" }), rows[1]);
  // a variant on the ref does not affect the match
  assert.equal(
    decisionModelRowFor(rows, { providerID: "acme", id: "model-a", variant: "low" }),
    rows[0],
  );
  // the record id matches when the record has no modelID
  const fallback = decisionModelRows([{ providerID: "p", id: "rec-1" }]);
  assert.equal(decisionModelRowFor(fallback, { providerID: "p", id: "rec-1" }), fallback[0]);
  // no match / missing parts / empty rows -> undefined
  assert.equal(decisionModelRowFor(rows, { providerID: "other", id: "model-a" }), undefined);
  assert.equal(decisionModelRowFor(rows, { providerID: "acme", id: "missing" }), undefined);
  assert.equal(decisionModelRowFor(rows, undefined), undefined);
  assert.equal(decisionModelRowFor(rows, {}), undefined);
  assert.equal(decisionModelRowFor(rows, { providerID: "acme" }), undefined);
  assert.equal(decisionModelRowFor(undefined, { providerID: "acme", id: "model-a" }), undefined);
  assert.equal(decisionModelRowFor([], { providerID: "acme", id: "model-a" }), undefined);
});

test("effortChoices: default first, trims/ignores empty ids, missing variants", () => {
  const model = {
    variants: [{ id: "low" }, { id: "  high  " }, { id: "" }, { id: "   " }, {}, null, "max"],
  };
  assert.deepEqual(effortChoices(model), [
    { value: "", title: "default (no effort)" },
    { value: "low", title: "low" },
    { value: "high", title: "high" },
  ]);
  assert.deepEqual(effortChoices({}), [{ value: "", title: "default (no effort)" }]);
  assert.deepEqual(effortChoices(undefined), [{ value: "", title: "default (no effort)" }]);
  assert.deepEqual(effortChoices({ variants: "nope" }), [{ value: "", title: "default (no effort)" }]);
});

test("applyDecisionModelChoice: preserves descriptions/unknown keys, sets or deletes variant", () => {
  const raw = {
    model: { providerID: "old", id: "prev", variant: "low" }, // object form, own variant
    variant: "minimal",
    descriptions: { github: "repos and issues" },
    decideTimeoutMs: 6000,
    unknownKey: "keep",
  };
  const withVariant = applyDecisionModelChoice(raw, "acme", "model-a", "high");
  assert.deepEqual(withVariant, {
    model: "acme/model-a",
    variant: "high",
    descriptions: { github: "repos and issues" },
    decideTimeoutMs: 6000,
    unknownKey: "keep",
  });
  assert.equal(typeof withVariant.model, "string"); // string overwrites object form
  // default (empty) removes the top-level variant entirely
  const def = applyDecisionModelChoice(raw, "acme", "model-a", "");
  assert.equal(def.model, "acme/model-a");
  assert.equal("variant" in def, false);
  assert.deepEqual(def.descriptions, { github: "repos and issues" });
  assert.equal(def.unknownKey, "keep");
  // ids are trimmed; raw is never mutated
  assert.equal(applyDecisionModelChoice(raw, " acme ", " model-a ", "  low  ").variant, "low");
  assert.equal(raw.variant, "minimal");
  assert.equal(typeof raw.model, "object");
  assert.equal(applyDecisionModelChoice(null, "p", "m", "").model, "p/m");
});

test("applyDecisionModelChoice: rejects an empty provider or model id", () => {
  assert.throws(() => applyDecisionModelChoice({}, "", "m", "low"), TypeError);
  assert.throws(() => applyDecisionModelChoice({}, "p", "", ""), TypeError);
  assert.throws(() => applyDecisionModelChoice({}, "  ", "  ", ""), TypeError);
  assert.throws(() => applyDecisionModelChoice({}, undefined, undefined, ""), TypeError);
});

test("writeOptionsFile: creates parent dirs, replaces content atomically, no temp left", (t) => {
  const dir = withTemp(t);
  const { env, home } = isolated(dir);
  const configPath = userOptionsPath(env, home);
  assert.equal(existsSync(dirname(configPath)), false); // parent dirs absent to start
  const returned = writeOptionsFile(
    { model: "acme/inkling-2-mini", variant: "max", descriptions: { a: "b" } },
    env,
    home,
  );
  assert.equal(returned, configPath); // the user path, as before
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
    model: "acme/inkling-2-mini",
    variant: "max",
    descriptions: { a: "b" },
  });
  assert.ok(readFileSync(configPath, "utf8").endsWith("\n"));
  // second write overwrites; no temp files are left behind
  writeOptionsFile({ model: "beta/b" }, env, home);
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { model: "beta/b" });
  assert.deepEqual(readdirSync(dirname(configPath)).filter((f) => f.endsWith(".tmp")), []);
  // non-object payloads are rejected before touching the filesystem
  assert.throws(() => writeOptionsFile(null, env, home), TypeError);
  assert.throws(() => writeOptionsFile([], env, home), TypeError);
});

test("writeOptionsFile: preserves a symlink and writes through to its target", (t) => {
  const dir = withTemp(t);
  const { env, home } = isolated(dir);
  const configPath = userOptionsPath(env, home);
  mkdirSync(dirname(configPath), { recursive: true });
  const target = join(dir, "real", "target.json");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify({ model: "old/x", decideTimeoutMs: 9 }) + "\n");
  symlinkSync(target, configPath);
  assert.equal(lstatSync(configPath).isSymbolicLink(), true);

  const returned = writeOptionsFile({ model: "acme/new", variant: "low" }, env, home);

  assert.equal(returned, configPath); // unchanged public return value
  assert.equal(lstatSync(configPath).isSymbolicLink(), true); // link still a link
  assert.equal(readlinkSync(configPath), target); // still points at the same target
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { model: "acme/new", variant: "low" });
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { model: "acme/new", variant: "low" });
  assert.deepEqual(readdirSync(dirname(target)).filter((f) => f.endsWith(".tmp")), []);
});

test("writeOptionsFile: writes to a dangling symlink's final target", (t) => {
  const dir = withTemp(t);
  const { env, home } = isolated(dir);
  const configPath = userOptionsPath(env, home);
  mkdirSync(dirname(configPath), { recursive: true });
  const target = join(dir, "not-yet", "created.json");
  symlinkSync(target, configPath); // dangling: target does not exist yet
  assert.equal(existsSync(configPath), false);

  writeOptionsFile({ model: "acme/dangling" }, env, home);

  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { model: "acme/dangling" });
  assert.equal(lstatSync(configPath).isSymbolicLink(), true); // link preserved
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { model: "acme/dangling" });
});

test("writeOptionsFile: preserves the existing file mode", (t) => {
  const dir = withTemp(t);
  const { env, home } = isolated(dir);
  const configPath = userOptionsPath(env, home);
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, "{}\n");
  chmodSync(configPath, 0o640);
  const expected = 0o640 & ~process.umask();
  assert.equal(statSync(configPath).mode & 0o777, expected);

  writeOptionsFile({ model: "p/m" }, env, home);

  assert.equal(statSync(configPath).mode & 0o777, expected);
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { model: "p/m" });
});

test("writeOptionsFile: the mirror branch is symlink-safe too", (t) => {
  const dir = withTemp(t);
  const { env, home } = isolated(dir);
  const mirrorTarget = join(dir, "mirror", "real.json");
  mkdirSync(dirname(mirrorTarget), { recursive: true });
  writeFileSync(mirrorTarget, JSON.stringify({ model: "old/m" }) + "\n");
  const mirrorLink = join(dir, "mirror-link.json");
  symlinkSync(mirrorTarget, mirrorLink);

  writeOptionsFile({ model: "beta/b", variant: "max" }, { ...env, MCP_TOGGLE_OPTIONS_MIRROR: mirrorLink }, home);

  assert.equal(lstatSync(mirrorLink).isSymbolicLink(), true);
  assert.equal(readlinkSync(mirrorLink), mirrorTarget);
  const expected = { model: "beta/b", variant: "max" };
  assert.deepEqual(JSON.parse(readFileSync(mirrorTarget, "utf8")), expected);
  assert.deepEqual(JSON.parse(readFileSync(userOptionsPath(env, home), "utf8")), expected);
  assert.deepEqual(readdirSync(dirname(mirrorTarget)).filter((f) => f.endsWith(".tmp")), []);
});

test("written options round-trip through the picker: pickDecisionModel honours the write", (t) => {
  const dir = withTemp(t);
  const { env, home } = isolated(dir);
  const rows = decisionModelRows([
    { providerID: "acme", modelID: "model-a", name: "Alpha", variants: [{ id: "low" }, { id: "high" }] },
  ]);
  const currentRow = decisionModelRowFor(rows, pickDecisionModel({ model: "acme/model-a", variant: "low" }));
  assert.equal(currentRow, rows[0]);
  const next = applyDecisionModelChoice(
    readOptionsFile(env, home),
    rows[0].model.providerID,
    rows[0].model.modelID,
    "high",
  );
  writeOptionsFile(next, env, home);
  assert.deepEqual(pickDecisionModel(readOptionsFile(env, home)), {
    providerID: "acme",
    id: "model-a",
    variant: "high",
  });
});
