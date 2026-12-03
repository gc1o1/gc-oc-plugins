import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  normalizeDescription,
  serverDescription,
  candidateLine,
  descriptionsToText,
  parseDescriptionsText,
  withDescription,
} from "../shared.js";

test("normalizeDescription collapses whitespace to one trimmed line", () => {
  assert.equal(normalizeDescription("  a\n  b\tc  "), "a b c");
});

test("normalizeDescription rejects non-strings", () => {
  assert.equal(normalizeDescription(undefined), "");
  assert.equal(normalizeDescription(null), "");
  assert.equal(normalizeDescription(42), "");
  assert.equal(normalizeDescription({ text: "x" }), "");
});

test("normalizeDescription caps at 240 characters with an ellipsis", () => {
  const out = normalizeDescription("x".repeat(300));
  assert.equal(out.length, 240);
  assert.ok(out.endsWith("..."));
  assert.equal(normalizeDescription("x".repeat(240)), "x".repeat(240));
});

test("serverDescription looks up by server name", () => {
  const descriptions = { a: "Use for  a;\n not for b." };
  assert.equal(serverDescription("a", descriptions), "Use for a; not for b.");
  assert.equal(serverDescription("b", descriptions), "");
});

test("serverDescription tolerates a missing map", () => {
  assert.equal(serverDescription("a", undefined), "");
  assert.equal(serverDescription("a", null), "");
});

test("candidateLine without a description keeps the legacy shape", () => {
  assert.equal(
    candidateLine({ name: "s", state: "hidden", tools: ["a", "b"] }),
    "- s [hidden] tools: a, b",
  );
});

test("candidateLine with a description puts the purpose before tools", () => {
  assert.equal(
    candidateLine({
      name: "s",
      state: "enabled",
      tools: ["a"],
      description: "Use for x.",
    }),
    "- s [enabled] Use for x. tools: a",
  );
});

test("candidateLine truncates long tool lists", () => {
  const tools = ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9", "t10"];
  const line = candidateLine({ name: "s", state: "auto", tools });
  assert.equal(
    line,
    "- s [auto] tools: t1, t2, t3, t4, t5, t6, t7, t8 (+2 more)",
  );
  assert.equal(
    candidateLine({ name: "s", state: "auto", tools, maxTools: 1 }),
    "- s [auto] tools: t1 (+9 more)",
  );
});

test("candidateLine marks unknown tool lists", () => {
  assert.equal(candidateLine({ name: "s", state: "hidden" }), "- s [hidden] tools: (unknown)");
  assert.equal(candidateLine({ name: "s", state: "hidden", tools: [] }), "- s [hidden] tools: (unknown)");
});

test("options.example.json documents a decision model and one-line descriptions", () => {
  const raw = readFileSync(new URL("../options.example.json", import.meta.url), "utf8");
  const options = JSON.parse(raw);
  assert.equal(typeof options.model, "string");
  assert.ok(options.model.length > 0);
  const descriptions = options.descriptions ?? {};
  for (const [name, text] of Object.entries(descriptions)) {
    assert.ok(name.trim().length > 0, `empty server name in descriptions`);
    assert.equal(typeof text, "string", `${name} description must be a string`);
    assert.ok(text.trim().length > 0, `${name} description must not be empty`);
    assert.equal(
      normalizeDescription(text),
      text,
      `${name} description must be one pre-normalized line of at most 240 chars`,
    );
  }
});

test("descriptionsToText renders one 'name: description' line per entry", () => {
  assert.equal(
    descriptionsToText({ a: "Use for  x;\n not y.", b: "  ", c: "For z." }),
    "a: Use for x; not y.\nc: For z.",
  );
  assert.equal(descriptionsToText({}), "");
  assert.equal(descriptionsToText(undefined), "");
});

test("descriptionsToText round-trips through parseDescriptionsText", () => {
  const descriptions = { a: "For x, not y.", "b-2": "For z." };
  const parsed = parseDescriptionsText(descriptionsToText(descriptions));
  assert.deepEqual(parsed, { descriptions, skipped: [] });
});

test("parseDescriptionsText splits on the first colon only", () => {
  assert.deepEqual(parseDescriptionsText("s: a: b"), {
    descriptions: { s: "a: b" },
    skipped: [],
  });
});

test("parseDescriptionsText ignores blank and comment lines", () => {
  assert.deepEqual(
    parseDescriptionsText("# comment\n\n   \ns: For x.\n  # indented comment"),
    { descriptions: { s: "For x." }, skipped: [] },
  );
});

test("parseDescriptionsText drops entries with empty descriptions", () => {
  assert.deepEqual(parseDescriptionsText("gone:\nkept: For x."), {
    descriptions: { kept: "For x." },
    skipped: [],
  });
});

test("parseDescriptionsText reports unparsable lines as skipped", () => {
  assert.deepEqual(
    parseDescriptionsText("no colon here\n: orphan\ntwo words: no\nok: For x."),
    {
      descriptions: { ok: "For x." },
      skipped: ["no colon here", ": orphan", "two words: no"],
    },
  );
});

test("withDescription sets one normalized entry without mutating the input", () => {
  const before = { a: "For x." };
  assert.deepEqual(withDescription(before, "b", " y \n z "), {
    a: "For x.",
    b: "y z",
  });
  assert.deepEqual(before, { a: "For x." });
});

test("withDescription drops the entry when the text is empty", () => {
  assert.deepEqual(withDescription({ a: "For x.", b: "For y." }, "a", "   "), {
    b: "For y.",
  });
  assert.deepEqual(withDescription({ a: "For x." }, "zzz", ""), { a: "For x." });
});
