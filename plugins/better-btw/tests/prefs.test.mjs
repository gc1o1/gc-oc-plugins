import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PREFS_LIMITS,
  modelSettingFromText,
  optionAt,
  styleIDFromLabel,
  validateCustomStyle,
} from "../core/prefs.js";

test("styleIDFromLabel slugs punctuation, case and outer space", () => {
  assert.deepEqual(styleIDFromLabel("  My Style!  "), { ok: true, id: "my-style" });
  assert.deepEqual(styleIDFromLabel("Trade-off / Risk?"), { ok: true, id: "trade-off-risk" });
  assert.deepEqual(styleIDFromLabel("A__B..C"), { ok: true, id: "a-b-c" });
});

test("styleIDFromLabel rejects labels with no usable characters", () => {
  const result = styleIDFromLabel("!!! ---", []);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "invalid_label");
});

test("styleIDFromLabel avoids built-in and drafted custom ids", () => {
  assert.deepEqual(styleIDFromLabel("Direct"), { ok: true, id: "direct-2" });
  assert.deepEqual(styleIDFromLabel("Walk", [{ id: "walk-2" }]), { ok: true, id: "walk-3" });
  assert.deepEqual(styleIDFromLabel("  My Style!  ", [{ id: "my-style" }]), {
    ok: true,
    id: "my-style-2",
  });
});

test("styleIDFromLabel caps ids at 32 characters and keeps suffixes inside the cap", () => {
  const long = "a".repeat(40);
  assert.equal(styleIDFromLabel(long).id, "a".repeat(PREFS_LIMITS.styleID));
  const collided = styleIDFromLabel(long, [{ id: "a".repeat(PREFS_LIMITS.styleID) }]);
  assert.equal(collided.ok, true);
  assert.equal(collided.id.length, PREFS_LIMITS.styleID);
  assert.match(collided.id, /-2$/);
});

test("validateCustomStyle returns the stored style for a valid draft", () => {
  assert.deepEqual(
    validateCustomStyle({ label: "  Trade-off  ", instruction: "Name both options." }, []),
    {
      ok: true,
      style: { id: "trade-off", label: "Trade-off", instruction: "Name both options." },
    },
  );
});

test("validateCustomStyle enforces label length and presence", () => {
  for (const label of ["", "   ", "x".repeat(33)]) {
    const result = validateCustomStyle({ label, instruction: "Explain." }, []);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "invalid_label");
    assert.ok(result.error.message.length > 0);
  }
});

test("validateCustomStyle enforces the UTF-8 instruction budget", () => {
  const empty = validateCustomStyle({ label: "Fine", instruction: "  \n " }, []);
  assert.equal(empty.ok, false);
  assert.equal(empty.error.code, "invalid_instruction");

  const multibyte = "é".repeat(512); // 1024 bytes exactly
  assert.equal(validateCustomStyle({ label: "Bytes", instruction: multibyte }, []).ok, true);
  const over = `${multibyte}x`;
  const result = validateCustomStyle({ label: "Bytes", instruction: over }, []);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "instruction_too_long");
  assert.match(result.error.message, /1025 bytes/);
});

test("validateCustomStyle enforces at most 20 custom styles", () => {
  const list = Array.from({ length: PREFS_LIMITS.customStyles }, (_, index) => ({
    id: `style-${index}`,
    label: `Style ${index}`,
    instruction: "Explain.",
  }));
  const result = validateCustomStyle({ label: "One more", instruction: "Explain." }, list);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "too_many_styles");
});

test("modelSettingFromText treats blank and inherit as following the main model", () => {
  assert.deepEqual(modelSettingFromText(""), { ok: true, value: "inherit" });
  assert.deepEqual(modelSettingFromText("inherit"), { ok: true, value: "inherit" });
  assert.deepEqual(modelSettingFromText("  InHeRiT  "), { ok: true, value: "inherit" });
});

test("modelSettingFromText parses provider/model and an optional variant", () => {
  assert.deepEqual(modelSettingFromText("acme/model-a"), {
    ok: true,
    value: { providerID: "acme", id: "model-a" },
  });
  assert.deepEqual(modelSettingFromText("  acme/model-a#high  "), {
    ok: true,
    value: { providerID: "acme", id: "model-a", variant: "high" },
  });
  assert.deepEqual(modelSettingFromText("local/model-b:30b#thinking"), {
    ok: true,
    value: { providerID: "local", id: "model-b:30b", variant: "thinking" },
  });
});

test("modelSettingFromText rejects missing parts, whitespace and unknown # shapes", () => {
  for (const text of [
    "   ",
    "model-a",
    "/model-a",
    "acme/",
    "#high",
    "acme/model-a#",
    "acme/model-a#high#fast",
    "acme/model-a # ",
  ]) {
    const result = modelSettingFromText(text);
    assert.equal(result.ok, false, text);
    assert.equal(result.error.code, "invalid_model");
  }
});

test("optionAt cycles forward and backward with wraparound", () => {
  const list = ["nearby", "blank"];
  assert.equal(optionAt(list, "nearby", 1), "blank");
  assert.equal(optionAt(list, "blank", 1), "nearby");
  assert.equal(optionAt(list, "nearby", -1), "blank");
  assert.equal(optionAt(list, "blank", -1), "nearby");
  assert.equal(optionAt([6], 6, 1), 6);
});

test("optionAt tolerates an empty list and an unknown current value", () => {
  assert.equal(optionAt([], "auto", 1), null);
  assert.equal(optionAt(null, "auto", 1), null);
  assert.equal(optionAt(["a", "b"], "missing", 1), "a");
  assert.equal(optionAt(["a", "b"], "missing", -1), "b");
});
