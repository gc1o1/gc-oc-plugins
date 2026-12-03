import test from "node:test";
import assert from "node:assert/strict";
import { extendStroke, fittedRect, mapPoint, paintShape, paintStroke, shapeFromDrag, textShapeAt } from "../sketch.js";

function whiteImage(width = 20, height = 20) {
  return { width, height, data: new Uint8Array(width * height * 4).fill(255) };
}

function pixel(image, x, y) {
  const i = (y * image.width + x) * 4;
  return [image.data[i], image.data[i + 1], image.data[i + 2], image.data[i + 3]];
}

test("fittedRect letterboxes a wide image vertically", () => {
  // 2:1 source on a 100x20 target with the usual 2:1 cell aspect gives a
  // display aspect of 4:1, so the fitted image is 80x20 and centred.
  assert.deepEqual(fittedRect(100, 20, 200, 100, 2), { x: 10, y: 0, width: 80, height: 20 });
});

test("fittedRect letterboxes a square image horizontally", () => {
  // 1:1 source on a 40x40 target has a 2:1 display aspect, so 40x20 and a
  // ten-cell top/bottom letterbox.
  assert.deepEqual(fittedRect(40, 40, 100, 100, 2), { x: 0, y: 10, width: 40, height: 20 });
});

test("fittedRect never returns a zero-sized picture", () => {
  const rect = fittedRect(1, 1, 4000, 16, 2);
  assert.ok(rect.width >= 1);
  assert.ok(rect.height >= 1);
});

test("mapPoint maps display cells through the current scene crop", () => {
  const target = { x: 10, y: 0, width: 80, height: 20 };
  const view = { x: 0, y: 0, w: 800, h: 200 };
  assert.deepEqual(mapPoint({ x: 50, y: 10 }, target, view), [405, 105]);
  assert.deepEqual(mapPoint({ x: 10, y: 0 }, target, view), [5, 5]);
});

test("mapPoint rejects clicks in the letterbox and outside the view", () => {
  const target = { x: 10, y: 0, width: 80, height: 20 };
  const view = { x: 0, y: 0, w: 800, h: 200 };
  assert.equal(mapPoint({ x: 9, y: 10 }, target, view), null);
  assert.equal(mapPoint({ x: 50, y: -1 }, target, view), null);
  assert.equal(mapPoint({ x: 91, y: 10 }, target, view), null);
});

test("paintStroke draws a line and leaves the source raster untouched", () => {
  const source = whiteImage();
  const preview = paintStroke(source, [[2, 5], [17, 5]], "#ff0000", 1);

  assert.notEqual(preview, source);
  assert.notEqual(preview.data, source.data);
  assert.deepEqual(pixel(source, 5, 5), [255, 255, 255, 255]);
  assert.deepEqual(pixel(preview, 5, 5), [255, 0, 0, 255]);
  assert.deepEqual(pixel(preview, 2, 5), [255, 0, 0, 255]);
  assert.deepEqual(pixel(preview, 17, 5), [255, 0, 0, 255]);
  assert.deepEqual(pixel(preview, 5, 4), [255, 255, 255, 255]);
});

test("extendStroke paints only appended segments and matches paintStroke", () => {
  const source = whiteImage(24, 12);
  const points = [[2, 6], [8, 6], [14, 6], [20, 6]];
  const whole = paintStroke(source, points, "#ff0000", 1);

  const incremental = { width: source.width, height: source.height, data: new Uint8Array(source.data) };
  extendStroke(incremental, points.slice(0, 2), "#ff0000", 1, 0);
  extendStroke(incremental, points, "#ff0000", 1, 2);

  assert.deepEqual(incremental.data, whole.data);
  assert.deepEqual(pixel(source, 5, 6), [255, 255, 255, 255]);
});

test("paintStroke draws a dot for a single point", () => {
  const preview = paintStroke(whiteImage(10, 10), [[4, 4]], "#1f6feb", 3);
  assert.deepEqual(pixel(preview, 4, 4), [31, 111, 235, 255]);
  assert.deepEqual(pixel(preview, 0, 0), [255, 255, 255, 255]);
});

test("paintStroke clips strokes to the raster bounds", () => {
  const preview = paintStroke(whiteImage(8, 8), [[-20, 4], [20, 4]], "#000000", 1);
  assert.deepEqual(pixel(preview, 0, 4), [0, 0, 0, 255]);
  assert.deepEqual(pixel(preview, 7, 4), [0, 0, 0, 255]);
  assert.deepEqual(pixel(preview, 7, 0), [255, 255, 255, 255]);
});

function isRed(image, x, y) {
  const [r, g, b] = pixel(image, x, y);
  return r > 200 && g < 80 && b < 80;
}

function anyRed(image, x, y, radius = 1) {
  for (let dy = -radius; dy <= radius; dy += 1) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      const px = x + dx;
      const py = y + dy;
      if (px >= 0 && py >= 0 && px < image.width && py < image.height && isRed(image, px, py)) return true;
    }
  }
  return false;
}

test("shapeFromDrag normalises a backwards rectangle drag", () => {
  assert.deepEqual(shapeFromDrag("rect", [90, 60], [30, 20], { color: "#ff0000", width: 2 }), {
    kind: "rect",
    x: 30,
    y: 20,
    w: 60,
    h: 40,
    color: "#ff0000",
    width: 2,
    opacity: 1,
  });
});

test("shapeFromDrag keeps line direction and sizes the arrow head", () => {
  const line = shapeFromDrag("line", [10, 20], [110, 60]);
  assert.equal(line.kind, "line");
  assert.deepEqual([line.x1, line.y1, line.x2, line.y2], [10, 20, 110, 60]);
  assert.equal(line.head, undefined);

  const arrow = shapeFromDrag("arrow", [10, 20], [110, 60], { width: 4 });
  assert.equal(arrow.kind, "arrow");
  assert.equal(arrow.head, 16);
});

test("shapeFromDrag centres circles on the start point and sizes them by drag distance", () => {
  assert.deepEqual(shapeFromDrag("circle", [10, 10], [50, 30]), {
    kind: "circle",
    cx: 10,
    cy: 10,
    r: 45,
    color: "#1f2328",
    width: 3,
    opacity: 1,
  });
  const horizontal = shapeFromDrag("circle", [20, 20], [70, 20]);
  assert.deepEqual([horizontal.cx, horizontal.cy, horizontal.r], [20, 20, 50]);
  const vertical = shapeFromDrag("circle", [20, 20], [20, 70]);
  assert.deepEqual([vertical.cx, vertical.cy, vertical.r], [20, 20, 50]);
});

test("shapeFromDrag fits ellipses inside the drag box", () => {
  const ellipse = shapeFromDrag("ellipse", [10, 10], [50, 30]);
  assert.equal(ellipse.cx, 30);
  assert.equal(ellipse.cy, 20);
  assert.equal(ellipse.rx, 20);
  assert.equal(ellipse.ry, 10);
});

test("shapeFromDrag rejects tiny drags and unknown tools", () => {
  assert.equal(shapeFromDrag("rect", [10, 10], [11, 11]), null);
  assert.equal(shapeFromDrag("line", [10, 10], [10, 11]), null);
  assert.equal(shapeFromDrag("circle", [10, 10], [11, 11]), null);
  assert.equal(shapeFromDrag("triangle", [0, 0], [40, 40]), null);
  assert.equal(shapeFromDrag("rect", null, [1, 1]), null);
});

test("textShapeAt needs real text and clamps the scale", () => {
  const shape = textShapeAt([12.4, 30.6], "  hello  ", { scale: 99, color: "#2da44e" });
  assert.equal(shape.kind, "text");
  assert.equal(shape.text, "  hello  ");
  assert.equal(shape.x, 12);
  assert.equal(shape.y, 31);
  assert.equal(shape.scale, 8);
  assert.equal(shape.color, "#2da44e");
  assert.equal(textShapeAt([0, 0], "   "), null);
  assert.equal(textShapeAt(null, "x"), null);
});

test("paintShape outlines a rectangle and leaves the source untouched", () => {
  const source = whiteImage(30, 30);
  const preview = paintShape(source, { kind: "rect", x: 5, y: 5, w: 10, h: 10, color: "#ff0000", width: 1 });

  assert.notEqual(preview, source);
  assert.deepEqual(pixel(source, 5, 5), [255, 255, 255, 255]);
  for (const [x, y] of [[5, 5], [15, 5], [15, 15], [5, 15], [10, 5], [10, 15]]) {
    assert.ok(isRed(preview, x, y), `expected red at ${x},${y}`);
  }
  assert.deepEqual(pixel(preview, 10, 10), [255, 255, 255, 255]);
});

test("paintShape draws an arrow shaft and head", () => {
  const preview = paintShape(whiteImage(30, 30), {
    kind: "arrow",
    x1: 4,
    y1: 15,
    x2: 24,
    y2: 15,
    color: "#ff0000",
    width: 1,
    head: 8,
  });
  assert.ok(isRed(preview, 10, 15), "shaft should be red");
  // The head sweeps back from the tip at roughly 26 degrees; allow a pixel of
  // slack around the mathematically expected point.
  assert.ok(anyRed(preview, 17, 12, 2), "upper head stroke should be red");
  assert.ok(anyRed(preview, 17, 18, 2), "lower head stroke should be red");
});

test("paintShape draws a circle circumference with a clear centre", () => {
  const preview = paintShape(whiteImage(30, 30), {
    kind: "circle",
    cx: 15,
    cy: 15,
    r: 8,
    color: "#ff0000",
    width: 1,
  });
  assert.ok(anyRed(preview, 23, 15), "right edge should be red");
  assert.ok(anyRed(preview, 15, 23), "bottom edge should be red");
  assert.deepEqual(pixel(preview, 15, 15), [255, 255, 255, 255]);
});

