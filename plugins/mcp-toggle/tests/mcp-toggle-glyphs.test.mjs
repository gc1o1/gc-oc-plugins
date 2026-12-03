// Every symbol the TUI renders must stay plain ASCII (user direction
// 2026-10-20: renderable even in an old terminal such as PuTTY — no fancy
// Unicode glyphs). Keep this suite as the guard when glyphs get retuned.
import test from "node:test";
import assert from "node:assert/strict";
import { GLYPHS, normalizeState, cycleState } from "../shared.js";

test("GLYPHS is plain ASCII and one column wide", () => {
  for (const [name, value] of Object.entries(GLYPHS)) {
    const chars = Array.isArray(value) ? value : [value];
    assert.ok(chars.length > 0, `${name} must not be empty`);
    for (const ch of chars) {
      assert.equal(typeof ch, "string", `${name} must be a string`);
      assert.equal(ch.length, 1, `${name} must be one column wide, got ${JSON.stringify(ch)}`);
      assert.ok(
        ch.charCodeAt(0) < 0x80,
        `${name} must be ASCII, got ${JSON.stringify(ch)}`,
      );
    }
  }
});

test("spinner frames are distinct from each other", () => {
  assert.equal(new Set(GLYPHS.spin).size, GLYPHS.spin.length);
});

test("tri-state bullets and the flash mark are distinct", () => {
  const marks = [GLYPHS.visible, GLYPHS.auto, GLYPHS.hidden, GLYPHS.chosen];
  assert.equal(new Set(marks).size, marks.length);
});

test("every tri-state has its own bullet", () => {
  const states = ["hidden", "visible", "auto"];
  const bullets = states.map((s) =>
    s === "visible" ? GLYPHS.visible : s === "auto" ? GLYPHS.auto : GLYPHS.hidden,
  );
  assert.equal(new Set(bullets).size, states.length);
  // cycleState visits every state, so no bullet is dead weight
  let cur = "hidden";
  const seen = new Set();
  for (let i = 0; i < states.length; i += 1) {
    seen.add(cur);
    cur = cycleState(cur);
  }
  assert.deepEqual([...seen].sort(), [...states].sort());
  assert.equal(normalizeState(cur), "hidden");
});
