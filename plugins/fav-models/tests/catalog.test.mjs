import test from "node:test";
import assert from "node:assert/strict";

import {
  catalogRows,
  effortChoices,
  entryFromModel,
  entryLabel,
  filterCatalog,
  modelNote,
} from "../catalog.js";

function models() {
  return [
    {
      providerID: "zeta",
      modelID: "sort-me",
      name: "Sort Me",
      enabled: true,
    },
    {
      providerID: "acme",
      modelID: "zeta-2026-01-01",
      name: "Zeta 2026-01-01",
      variants: [{ id: "medium" }, { id: "high" }],
      cost: [{ input: 1, output: 5 }],
      limit: { context: 200000 },
      capabilities: { input: ["image", "document_pdf"], output: ["text"] },
      status: "active",
      enabled: true,
    },
    {
      providerID: "acme",
      modelID: "alpha",
      name: "Alpha",
      variants: [],
      enabled: true,
    },
    {
      providerID: "beta",
      modelID: "model-b",
      name: "Model B",
      enabled: false,
    },
    {
      providerID: "beta",
      modelID: "model-c",
      name: "Model C",
      status: "beta",
      limit: { context: 128000 },
      capabilities: { input: ["audio", "video"] },
    },
  ];
}

test("catalogRows filters disabled models and sorts by provider then name", () => {
  const rows = catalogRows(models());
  assert.deepEqual(rows.map((row) => row.model.modelID), [
    "alpha",
    "zeta-2026-01-01",
    "model-c",
    "sort-me",
  ]);
  assert.deepEqual(rows.map((row) => row.value), ["0", "1", "2", "3"]);
  assert.deepEqual(rows.map((row) => row.title), ["Alpha", "Zeta 2026-01-01", "Model C", "Sort Me"]);
});

test("catalogRows describes only present metadata, including a non-active status", () => {
  const rows = catalogRows(models());
  assert.equal(rows[0].description, "acme/alpha");
  assert.equal(
    rows[1].description,
    "acme/zeta-2026-01-01 · ctx 200k · $1/$5 · vision, pdf",
  );
  assert.equal(rows[2].description, "beta/model-c · ctx 128k · audio, video · beta");
  assert.equal(rows[3].description, "zeta/sort-me");
});

test("catalogRows tolerates missing lists and nameless models", () => {
  assert.deepEqual(catalogRows(undefined), []);
  const rows = catalogRows([
    { providerID: "acme", modelID: "nameless-2026-01-01" },
    null,
    "not-a-model",
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, "nameless-2026-01-01");
});

test("filterCatalog matches title, metadata, provider, id and variants", () => {
  const rows = catalogRows(models());
  assert.equal(filterCatalog(rows, ""), rows);
  assert.equal(filterCatalog(rows, "   "), rows);
  assert.deepEqual(filterCatalog(rows, "VISION").map((row) => row.model.modelID), ["zeta-2026-01-01"]);
  assert.deepEqual(filterCatalog(rows, "acme").map((row) => row.model.modelID), ["alpha", "zeta-2026-01-01"]);
  assert.deepEqual(filterCatalog(rows, "beta model-c").map((row) => row.model.modelID), ["model-c"]);
  assert.deepEqual(filterCatalog(rows, "ctx 128k").map((row) => row.model.modelID), ["model-c"]);
  assert.deepEqual(filterCatalog(rows, "high").map((row) => row.model.modelID), ["zeta-2026-01-01"]);
  assert.deepEqual(filterCatalog(rows, "nothing-here"), []);
});

test("effortChoices starts with the default and lists every named variant", () => {
  assert.deepEqual(effortChoices({ variants: [{ id: "medium" }, { id: "high" }] }), [
    { value: "", title: "default (no effort)" },
    { value: "medium", title: "medium" },
    { value: "high", title: "high" },
  ]);
  assert.deepEqual(effortChoices({ variants: [] }), [
    { value: "", title: "default (no effort)" },
  ]);
  assert.deepEqual(effortChoices(undefined), [
    { value: "", title: "default (no effort)" },
  ]);
});

test("entryLabel slugifies, strips snapshot dates and maps medium to med", () => {
  assert.equal(entryLabel({ name: "Zeta 2026-01-01", modelID: "zeta-2026-01-01" }, "medium"), "zeta-med");
  assert.equal(entryLabel({ name: "Orion 4.5 Turbo", modelID: "orion" }, "high"), "orion-4.5-turbo-high");
  assert.equal(entryLabel({ name: "Model / A  (beta)", modelID: "m" }, ""), "model-a-beta");
  assert.equal(entryLabel({ modelID: "model-a-2026-01-01" }, ""), "model-a");
  assert.equal(entryLabel({ modelID: "model-a-2026-01-01" }, "xhigh"), "model-a-xhigh");
  assert.equal(entryLabel({ name: "!!!", modelID: "fallback" }, ""), "fallback");
  assert.equal(entryLabel({}, ""), "model");
});

test("entryLabel dedupes case-insensitively with -2, -3, ...", () => {
  assert.equal(entryLabel({ name: "Alpha" }, "med", []), "alpha-med");
  assert.equal(entryLabel({ name: "Alpha" }, "med", ["alpha-med"]), "alpha-med-2");
  assert.equal(entryLabel({ name: "Alpha" }, "med", ["ALPHA-MED", "alpha-med-2"]), "alpha-med-3");
  assert.equal(entryLabel({ name: "Alpha" }, "med", ["other"]), "alpha-med");
});

test("entryLabel keeps the effort suffix within the 48-character cap", () => {
  const long = "x".repeat(80);
  const label = entryLabel({ name: long }, "medium");
  assert.equal(label.length, 48);
  assert.equal(label, `${"x".repeat(44)}-med`);
  const deduped = entryLabel({ name: long }, "medium", [label]);
  assert.equal(deduped.length, 48);
  assert.equal(deduped, `${"x".repeat(42)}-med-2`);

  const high = entryLabel({ name: long }, "high");
  assert.equal(high.length, 48);
  assert.match(high, /-high$/);
  const highDeduped = entryLabel({ name: long }, "high", [high]);
  assert.equal(highDeduped.length, 48);
  assert.match(highDeduped, /-high-2$/);
});

test("missing cost tiers are not reported as zero", () => {
  assert.equal(modelNote({ cost: [{ input: null, output: 4 }] }), "$4 out");
  assert.equal(modelNote({ cost: [{ input: 2, output: null }] }), "$2 in");
  assert.equal(modelNote({ cost: [{}] }), "");
});

test("modelNote omits the provider and id and uses dot-separated abilities", () => {
  const [alpha, zeta, modelC] = catalogRows(models());
  assert.equal(modelNote(alpha.model), "");
  assert.equal(modelNote(zeta.model), "ctx 200k · $1/$5 · vision · pdf");
  assert.equal(modelNote(modelC.model), "ctx 128k · audio · video · beta");
  assert.equal(modelNote(undefined), "");
});

test("entryFromModel returns the ladder shape and omits empty optional fields", () => {
  const [alpha, zeta] = catalogRows(models());
  assert.deepEqual(entryFromModel(zeta.model, "medium", []), {
    label: "zeta-med",
    providerID: "acme",
    modelID: "zeta-2026-01-01",
    variant: "medium",
    note: "ctx 200k · $1/$5 · vision · pdf",
  });
  const plain = entryFromModel(alpha.model, "", []);
  assert.deepEqual(plain, {
    label: "alpha",
    providerID: "acme",
    modelID: "alpha",
  });
  assert.equal("variant" in plain, false);
  assert.equal("note" in plain, false);
  assert.equal(entryFromModel(zeta.model, "high", ["zeta-med"]).label, "zeta-high");
});
