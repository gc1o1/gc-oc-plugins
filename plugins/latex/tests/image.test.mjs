import { test } from "node:test";
import assert from "node:assert/strict";
import { invertColor, invertLuminance } from "../src/image.js";

test("invertLuminance flips paper and ink without mutating or changing hue", () => {
  const data = Uint8Array.from([
    255, 255, 255, 255, // white paper
    0, 0, 0, 255, // black ink
    128, 128, 128, 255, // mid grey stays mid grey
    0, 0, 255, 128, // blue keeps its hue but becomes lighter
  ]);
  const out = invertLuminance({ width: 4, height: 1, data });
  assert.deepEqual([...out.data.slice(0, 4)], [0, 0, 0, 255]);
  assert.deepEqual([...out.data.slice(4, 8)], [255, 255, 255, 255]);
  assert.ok(Math.abs(out.data[8] - 128) <= 1, "mid grey is nearly unchanged");
  assert.equal(out.data[15], 128, "alpha is preserved");
  assert.ok(out.data[14] > out.data[12] && out.data[14] > out.data[13], "blue stays blue");
  assert.equal(data[0], 255, "input is not mutated");
});

test("invertLuminance validates its input", () => {
  assert.throws(() => invertLuminance({ width: 2, height: 1, data: new Uint8Array(4) }), /bad_image/);
});

test("invertColor mirrors luminance for block rendering", () => {
  assert.equal(invertColor("#000000"), "#ffffff");
  assert.equal(invertColor("#ffffff"), "#000000");
  assert.equal(invertColor("#0000ff"), "#c5c5ff");
  assert.equal(invertColor("currentColor"), "currentColor");
});
