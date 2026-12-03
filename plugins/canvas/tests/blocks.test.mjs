import test from "node:test";
import assert from "node:assert/strict";

import { blockRows, fittedBlockRows } from "../blocks.js";

function image(width, height, pixel) {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a = 255] = pixel(x, y);
      const i = (y * width + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = a;
    }
  }
  return { width, height, data };
}

test("a flat image becomes one colour run per row", () => {
  const rows = blockRows(image(4, 4, () => [10, 20, 30]), 2, 2);
  assert.deepEqual(rows, [
    [{ color: "#0a141e", text: "██" }],
    [{ color: "#0a141e", text: "██" }],
  ]);
});

test("cells average the pixels under them and keep row boundaries", () => {
  const rows = blockRows(
    image(4, 2, (x, y) => (x < 2 ? [255, 0, 0] : [0, 0, 255])),
    2,
    1,
  );
  assert.deepEqual(rows, [
    [
      { color: "#ff0000", text: "█" },
      { color: "#0000ff", text: "█" },
    ],
  ]);
});

test("adjacent equal colours are grouped into one run", () => {
  const rows = blockRows(
    image(3, 1, (x) => (x === 1 ? [255, 255, 255] : [0, 0, 0])),
    3,
    1,
  );
  assert.deepEqual(rows, [
    [
      { color: "#000000", text: "█" },
      { color: "#ffffff", text: "█" },
      { color: "#000000", text: "█" },
    ],
  ]);
});

test("empty input yields no rows", () => {
  assert.deepEqual(blockRows(null, 10, 5), []);
  assert.deepEqual(blockRows(image(1, 1, () => [0, 0, 0]), 0, 5), []);
});

test("fittedBlockRows letterboxes a square image instead of stretching it", () => {
  const { rows, fit } = fittedBlockRows(image(10, 10, () => [10, 20, 30]), 40, 40);
  assert.deepEqual(fit, { x: 0, y: 10, width: 40, height: 20 });
  assert.equal(rows.length, 40);
  assert.deepEqual(rows[0], [{ color: "#000000", text: " ".repeat(40) }]);
  assert.deepEqual(rows[10], [{ color: "#0a141e", text: "\u2588".repeat(40) }]);
  assert.deepEqual(rows[29], [{ color: "#0a141e", text: "\u2588".repeat(40) }]);
  assert.deepEqual(rows[30], [{ color: "#000000", text: " ".repeat(40) }]);
});

test("fittedBlockRows pads both sides of a wide image", () => {
  const { rows, fit } = fittedBlockRows(image(200, 100, () => [255, 0, 0]), 100, 20);
  assert.deepEqual(fit, { x: 10, y: 0, width: 80, height: 20 });
  assert.equal(rows.length, 20);
  for (const runs of rows) {
    assert.equal(runs.map((run) => run.text).join("").length, 100);
    assert.equal(runs[0].text, " ".repeat(10));
    assert.equal(runs.at(-1).text, " ".repeat(10));
    assert.equal(runs[1].text, "\u2588".repeat(80));
  }
});

test("fittedBlockRows keeps the picture aspect ratio for terminal cells", () => {
  const { fit } = fittedBlockRows(image(960, 540, () => [0, 0, 0]), 120, 30);
  assert.deepEqual(fit, { x: 6, y: 0, width: 107, height: 30 });
  const displayed = fit.width / (fit.height * 2);
  assert.ok(Math.abs(displayed - 960 / 540) < 0.02);
});

test("fittedBlockRows rejects empty input", () => {
  assert.deepEqual(fittedBlockRows(null, 10, 5), {
    rows: [],
    fit: { x: 0, y: 0, width: 0, height: 0 },
  });
  assert.deepEqual(fittedBlockRows(image(1, 1, () => [0, 0, 0]), 0, 5), {
    rows: [],
    fit: { x: 0, y: 0, width: 0, height: 0 },
  });
});
