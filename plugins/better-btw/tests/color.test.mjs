import assert from "node:assert/strict";
import { test } from "node:test";
import { mixHex } from "../core/color.js";

test("mixHex blends two hex colours by weight", () => {
  assert.equal(mixHex("#000000", "#ffffff", 0.5), "#808080");
  assert.equal(mixHex("#ff0000", "#0000ff", 0), "#0000ff");
  assert.equal(mixHex("#ff0000", "#0000ff", 1), "#ff0000");
  assert.equal(mixHex("#123456", "#123456", 0.5), "#123456");
});

test("mixHex clamps the weight to [0, 1]", () => {
  assert.equal(mixHex("#ffffff", "#000000", -3), "#000000");
  assert.equal(mixHex("#ffffff", "#000000", 4), "#ffffff");
  assert.equal(mixHex("#ffffff", "#000000", 0), "#000000");
  assert.equal(mixHex("#ffffff", "#000000", 1), "#ffffff");
});

test("mixHex expands three- and four-digit forms", () => {
  assert.equal(mixHex("#f00", "#00f", 1), "#ff0000");
  assert.equal(mixHex("#0f08", "#000000", 1), "#00ff00");
  assert.equal(mixHex("#abc", "#fff", 0.5), "#d5dde6");
});

test("mixHex accepts eight-digit hex and ignores alpha", () => {
  assert.equal(mixHex("#ff000080", "#0000ff00", 1), "#ff0000");
  assert.equal(mixHex("#000000ff", "#ffffff80", 0.5), "#808080");
});

test("mixHex returns null for anything that is not hex", () => {
  assert.equal(mixHex("red", "#000000", 0.5), null);
  assert.equal(mixHex("#000000", "rgb(0, 0, 0)", 0.5), null);
  assert.equal(mixHex(undefined, "#000000", 0.5), null);
  assert.equal(mixHex("#000000", null, 0.5), null);
  assert.equal(mixHex(0xffffff, "#000000", 0.5), null);
  assert.equal(mixHex("#12345", "#000000", 0.5), null);
  assert.equal(mixHex("#gggggg", "#000000", 0.5), null);
  assert.equal(mixHex("", "", 0.5), null);
});

test("mixHex treats a non-finite weight as the foreground", () => {
  assert.equal(mixHex("#112233", "#445566"), "#112233");
  assert.equal(mixHex("#112233", "#445566", Number.NaN), "#112233");
  assert.equal(mixHex("#112233", "#445566", Number.POSITIVE_INFINITY), "#112233");
  assert.equal(mixHex("#112233", "#445566", "0.5"), "#112233");
});
