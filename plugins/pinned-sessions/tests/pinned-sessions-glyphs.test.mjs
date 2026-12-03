// Every symbol the pinned-sessions UI renders must stay plain ASCII (user
// direction 2026-10-20: renderable even in an old terminal such as PuTTY --
// no fancy Unicode glyphs), with ONE documented exception: GLYPHS.unread, the
// tabs-bar bullet (user request 2026-10-20: "a bullet ... the same way
// bullets are used in the tabs bar" -- the native unreadMarker default
// "small-dot" is U+2022).  Keep this suite as the guard when glyphs get
// retuned.
import test from "node:test";
import assert from "node:assert/strict";
import { GLYPHS, markerFor } from "../shared.js";

test("GLYPHS is plain ASCII except the tabs-bar unread bullet", () => {
  for (const [name, value] of Object.entries(GLYPHS)) {
    const chars = Array.isArray(value) ? value : [value];
    assert.ok(chars.length > 0, `${name} must not be empty`);
    for (const ch of chars) {
      assert.equal(typeof ch, "string", `${name} must be a string`);
      assert.ok(ch.length >= 1, `${name} must not be empty`);
      if (name === "unread") continue;
      for (const c of ch) {
        assert.ok(
          c.charCodeAt(0) < 0x80,
          `${name} must be ASCII, got ${JSON.stringify(ch)}`,
        );
      }
    }
  }
  assert.equal(GLYPHS.unread, "\u2022");
});

test("one column wide, except the multi-dot ellipsis", () => {
  for (const [name, value] of Object.entries(GLYPHS)) {
    if (Array.isArray(value)) continue;
    const want = name === "ellipsis" ? GLYPHS.ellipsis.length : 1;
    assert.equal(value.length, want, `${name} width`);
  }
});

test("gutter markers are distinct from each other", () => {
  const markers = ["!", "?", GLYPHS.unread, markerFor({ running: true }), markerFor({ inTab: true })];
  assert.equal(new Set(markers).size, markers.length);
});
