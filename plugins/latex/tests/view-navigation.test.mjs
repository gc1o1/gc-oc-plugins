import { test } from "node:test";
import assert from "node:assert/strict";
import { contentBounds, pageRect, screenCenter, scrollCenter, textColumnCenter } from "../src/view.js";
import { fittedBlockRows } from "../src/blocks.js";

const image = { width: 1240, height: 1754 };

// A white page with a black text block inset from every margin.
const syntheticPage = (width = 400, height = 600, box = { x: 80, y: 100, w: 240, h: 380 }) => {
  const data = new Uint8Array(width * height * 4).fill(255);
  for (let y = box.y; y < box.y + box.h; y += 1) {
    for (let x = box.x; x < box.x + box.w; x += 1) {
      const at = (y * width + x) * 4;
      data[at] = 0; data[at + 1] = 0; data[at + 2] = 0;
    }
  }
  return { width, height, data };
};

test("first down from the top moves the actual viewport at 1x", () => {
  const rect = pageRect(image, 120, 30, "width", 1, { x: 0.5, y: 0 });
  assert.equal(rect.y, 0);
  const center = scrollCenter(image, rect, 1);
  assert.notEqual(center, null);
  const next = pageRect(image, 120, 30, "width", 1, { x: 0.5, y: center });
  assert.ok(next.y > 0);
  assert.equal(scrollCenter(image, rect, -1), null);
});

test("zoomed page scrolls from top and detects only real boundaries", () => {
  let center = { x: 0.5, y: 0 };
  let rect = pageRect(image, 120, 30, "page", 2, center);
  const y = scrollCenter(image, rect, 1);
  assert.notEqual(y, null);
  center = { ...center, y };
  assert.ok(pageRect(image, 120, 30, "page", 2, center).y > rect.y);
  rect = pageRect(image, 120, 30, "page", 2, { x: 0.5, y: 1 });
  assert.equal(scrollCenter(image, rect, 1), null);
  assert.notEqual(scrollCenter(image, rect, -1), null);
});

test("screen scrolling moves one full viewport in both directions", () => {
  const center = { x: 0.5, y: 0 };
  const rect = pageRect(image, 120, 30, "width", 1, center);
  assert.equal(rect.y, 0);
  const one = screenCenter(image, rect);
  assert.notEqual(one, null);
  let next = pageRect(image, 120, 30, "width", 1, { ...center, y: one });
  assert.equal(next.y, rect.h, "PageDown advances exactly one viewport");
  const zoomed = pageRect(image, 120, 30, "width", 2, center);
  assert.equal(zoomed.h, Math.round(rect.h / 2), "a zoomed screen is smaller");
  next = pageRect(image, 120, 30, "width", 1, { ...center, y: screenCenter(image, next) });
  assert.equal(next.y, image.height - next.h, "the final screen is clipped to the bottom");
  assert.equal(screenCenter(image, next), null, "PageDown at the bottom turns the page");
  const up = screenCenter(image, next, -1);
  assert.notEqual(up, null);
  const upRect = pageRect(image, 120, 30, "width", 1, { ...center, y: up });
  assert.equal(upRect.y, next.y - next.h, "PageUp retreats exactly one viewport");
  assert.equal(screenCenter(image, pageRect(image, 120, 30, "width", 1, center), -1), null,
    "PageUp at the top turns the page");
  assert.equal(screenCenter(image, pageRect(image, 120, 30, "page", 1, center)), null,
    "a whole-page view is already at its bottom");
  assert.equal(screenCenter(image, pageRect(image, 120, 30, "page", 1, center), -1), null,
    "a whole-page view is already at its top");
});

test("content bounds find the text block and pad it", () => {
  const page = syntheticPage();
  // 1% of the page width, at least one pixel, on every side of the ink.
  assert.deepEqual(contentBounds(page), { x: 76, y: 96, w: 248, h: 388 });
});

test("whole-page mode has no scroll at 1x; text mode crops the margins", () => {
  const page = pageRect(image, 120, 30, "page", 1, { x: 0.5, y: 0 });
  assert.equal(page.h, image.height);
  assert.equal(scrollCenter(image, page, 1), null);
  const source = syntheticPage();
  const bounds = contentBounds(source);
  const text = pageRect(source, 120, 30, "text", 1, { x: 0.5, y: 0 });
  assert.equal(text.x, bounds.x, "text mode starts at the text column");
  assert.equal(text.w, bounds.w, "text mode shows exactly the text column");
  assert.ok(text.w < source.width, "text mode crops the left and right margins");
});

test("text mode zooms and pans without leaving the text column", () => {
  const source = syntheticPage();
  const bounds = contentBounds(source);
  const rect = (zoom, x) => pageRect(source, 120, 30, "text", zoom, { x, y: 0 });
  for (const x of [0, 0.5, 1]) {
    for (const zoom of [1, 2, 4, 8]) {
      const view = rect(zoom, x);
      assert.ok(view.x >= bounds.x, `zoom ${zoom}, centre ${x}: viewport starts inside the column`);
      assert.ok(view.x + view.w <= bounds.x + bounds.w, `zoom ${zoom}, centre ${x}: viewport ends inside the column`);
      assert.ok(view.w <= bounds.w, "a zoomed text viewport is never wider than the column");
    }
  }
  assert.equal(rect(4, 0).x, bounds.x, "panning left stops at the column's left edge");
  assert.equal(rect(4, 1).x, bounds.x + bounds.w - rect(4, 1).w, "panning right stops at its right edge");
  assert.ok(rect(4, 0.5).x > bounds.x, "a zoomed view can move inside the column");
});

test("text column centre starts at the text top and ends at its bottom", () => {
  const source = syntheticPage();
  const bounds = contentBounds(source);
  const cols = 120, rows = 30;
  const top = textColumnCenter(source, cols, rows, 1, false);
  const topRect = pageRect(source, cols, rows, "text", 1, top);
  assert.equal(topRect.y, bounds.y, "1x text mode starts at the text block");
  assert.equal(topRect.x, bounds.x, "the centre keeps the horizontal text column");
  const bottom = textColumnCenter(source, cols, rows, 1, true);
  const bottomRect = pageRect(source, cols, rows, "text", 1, bottom);
  assert.equal(bottomRect.y + bottomRect.h, bounds.y + bounds.h, "paging back ends at the text bottom");
  // A text block shorter than the viewport cannot reach the page bottom.
  const short = syntheticPage(400, 200, { x: 80, y: 50, w: 240, h: 40 });
  const shortBottom = pageRect(short, cols, rows, "text", 1, textColumnCenter(short, cols, rows, 1, true));
  assert.equal(shortBottom.y, 0, "a short text block clamps the bottom view to the page top");
});

test("blank pages and images without data fall back to the full page", () => {
  const blank = { width: 40, height: 80, data: new Uint8Array(40 * 80 * 4).fill(255) };
  assert.deepEqual(contentBounds(blank), { x: 0, y: 0, w: 40, h: 80 });
  assert.deepEqual(contentBounds({ width: 40, height: 80 }), { x: 0, y: 0, w: 40, h: 80 });
  assert.deepEqual(contentBounds({ width: 40, height: 80, data: new Uint8Array(3) }), { x: 0, y: 0, w: 40, h: 80 });
  const rect = pageRect(blank, 120, 30, "text", 1, { x: 0.5, y: 0 });
  assert.equal(rect.x, 0);
  assert.equal(rect.w, blank.width, "a blank page keeps the full width");
});

test("whole-page zoom expands the paper before cropping its other axis", () => {
  for (const [width, height] of [[40, 80], [160, 40]]) {
    const image = { width, height, data: new Uint8Array(width * height * 4) };
    const cols = 120, rows = 30;
    const rect = (zoom) => pageRect(image, cols, rows, "page", zoom, { x: 0.5, y: 0.5 });
    const display = (zoom) => {
      const { w, h } = rect(zoom);
      return fittedBlockRows({ width: w, height: h, data: new Uint8Array(w * h * 4) }, cols, rows).fit;
    };
    const one = rect(1), two = rect(2), eight = rect(8);
    assert.deepEqual([one.w, one.h], [width, height]);
    if (width < height) {
      assert.equal(two.w, width);
      assert.ok(two.h < height);
      assert.ok(display(2).width > display(1).width);
      assert.ok(eight.w < width);
    } else {
      assert.equal(two.h, height);
      assert.ok(two.w < width);
      assert.ok(display(2).height > display(1).height);
      assert.ok(eight.h < height);
    }
  }
});
