import test from "node:test";
import assert from "node:assert/strict";
import { clampCenter, cropForView, cropImage, normalizeZoom, viewRect, ZOOM_LEVELS } from "../view.js";

test("zoom levels are ordered and start at 1", () => {
  assert.deepEqual(ZOOM_LEVELS, [1, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32]);
  assert.equal(normalizeZoom(0.25), 1);
  assert.equal(normalizeZoom("2"), 2);
  assert.equal(normalizeZoom("nope"), 1);
});

test("clampCenter pins the centre at 1x and keeps the crop inside when zoomed", () => {
  assert.deepEqual(clampCenter({ width: 200, height: 100 }, 1, { x: 0, y: 1 }), { x: 0.5, y: 0.5 });
  assert.deepEqual(clampCenter({ width: 200, height: 100 }, 2, { x: 0, y: 1 }), { x: 0.25, y: 0.75 });
  assert.deepEqual(clampCenter({ width: 200, height: 100 }, 2, { x: 0.6, y: 0.4 }), { x: 0.6, y: 0.4 });
});

test("viewRect covers the whole scene at 1x and a centred half at 2x", () => {
  assert.deepEqual(viewRect({ width: 200, height: 100 }, 1, { x: 0, y: 0 }), { x: 0, y: 0, w: 200, h: 100 });
  assert.deepEqual(viewRect({ width: 200, height: 100 }, 2, { x: 0.5, y: 0.5 }), { x: 50, y: 25, w: 100, h: 50 });
  assert.deepEqual(viewRect({ width: 200, height: 100 }, 2, { x: 0, y: 0 }), { x: 0, y: 0, w: 100, h: 50 });
});

test("viewRect never leaves the source image", () => {
  for (const zoom of ZOOM_LEVELS) {
    for (const center of [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 0.3, y: 0.7 }]) {
      const rect = viewRect({ width: 201, height: 99 }, zoom, center);
      assert.ok(rect.x >= 0 && rect.y >= 0);
      assert.ok(rect.w >= 1 && rect.h >= 1);
      assert.ok(rect.x + rect.w <= 201);
      assert.ok(rect.y + rect.h <= 99);
    }
  }
});

test("cropImage copies the requested RGBA rows", () => {
  const image = {
    width: 3,
    height: 2,
    data: new Uint8Array([
      1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255,
      10, 11, 12, 255, 13, 14, 15, 255, 16, 17, 18, 255,
    ]),
  };
  const cropped = cropImage(image, { x: 1, y: 0, w: 1, h: 2 });
  assert.equal(cropped.width, 1);
  assert.equal(cropped.height, 2);
  assert.deepEqual([...cropped.data], [4, 5, 6, 255, 13, 14, 15, 255]);
});

test("cropImage rejects a raster with the wrong byte count", () => {
  assert.throws(() => cropImage({ width: 2, height: 2, data: new Uint8Array(15) }, { x: 0, y: 0, w: 1, h: 1 }), /width\*height\*4/);
});

test("cropForView works on a supersampled raster", () => {
  const width = 400;
  const height = 200;
  const image = { width, height, data: new Uint8Array(width * height * 4) };
  const cropped = cropForView(image, 2, { x: 0.5, y: 0.5 });
  assert.equal(cropped.width, 200);
  assert.equal(cropped.height, 100);
  assert.equal(cropped.data.length, 200 * 100 * 4);
});
