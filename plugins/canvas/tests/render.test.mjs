import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addShapes, curvePoints, emptyScene, objectBBox } from "../scene.js";
import { asciiPreview, inspectPoint, inspectRegion, renderAscii } from "../ascii.js";
import { encodePng, paintObjectInto, renderScene, sceneAppendOnly } from "../raster.js";
import { clearImageCache } from "../image.js";

function diagram() {
  const scene = emptyScene({ name: "test", width: 200, height: 100, background: "#ffffff" });
  addShapes(scene, [
    { kind: "rect", x: 10, y: 10, w: 60, h: 40, color: "blue" },
    { kind: "circle", cx: 150, cy: 30, r: 20, color: "red", fill: "yellow" },
    { kind: "text", x: 10, y: 60, text: "ok" },
  ]);
  return scene;
}

test("ascii render has header, ruler, legend and warnings", () => {
  const text = renderAscii(diagram());
  assert.match(text, /canvas test\s+200x100 px\s+3 objects/);
  assert.match(text, /cell 10px/);
  assert.match(text, /legend/i);
  assert.match(text, /r1/);
  assert.match(text, /c2/);
  assert.match(text, /#1f77b4/);
});

test("ascii grid reflects geometry", () => {
  const text = renderAscii(diagram(), { ruler: false, legend: false });
  const rows = text.split("\n").filter((line) => /^\s*\d+ \|/.test(line));
  assert.ok(rows.length >= 8, "grid has rows");
  const solid = rows.some((row) => /[#%@]{3,}/.test(row));
  assert.ok(solid, "a filled circle produces solid cells");
});

test("ids mode labels cells with legend letters", () => {
  const scene = emptyScene({ width: 60, height: 30 });
  addShapes(scene, [
    { kind: "rect", x: 0, y: 0, w: 60, h: 30, fill: "red" },
    { kind: "pixel", x: 5, y: 5, color: "blue", size: 3 },
  ]);
  const text = renderAscii(scene, { mode: "ids", cell: 10, legend: true, Ruler: true });
  assert.match(text, /A\s+r1\s+rect/);
  assert.match(text, /B\s+p2\s+pixel/);
  assert.ok(/A+/.test(text), "background rect fills cells with A");
});

test("region view reports its offset and crops", () => {
  const text = renderAscii(diagram(), { region: { x: 100, y: 0, w: 100, h: 100 }, cell: 10 });
  assert.match(text, /region 100,0 100x100/);
  assert.ok(!text.includes("r1"), "objects outside the region are not in the legend");
});

test("inspectPoint and inspectRegion use real hit tests", () => {
  const scene = diagram();
  assert.deepEqual(inspectPoint(scene, 150, 30).hits.map((h) => h.id), ["c2"]);
  assert.deepEqual(inspectPoint(scene, 3, 3).hits, []);
  const region = inspectRegion(scene, 0, 0, 100, 100);
  assert.deepEqual(region.map((r) => r.id), ["r1", "t3"]);
  assert.ok(region[0].overlap > 0);
});

test("raster renders the background and shape colours", () => {
  const { width, height, data } = renderScene(diagram(), { supersample: 2 });
  assert.equal(width, 200);
  assert.equal(height, 100);
  assert.equal(data.length, width * height * 4);
  const at = (x, y) => {
    const i = (y * width + x) * 4;
    return [data[i], data[i + 1], data[i + 2], data[i + 3]];
  };
  assert.deepEqual(at(0, 0), [255, 255, 255, 255], "background");
  assert.deepEqual(at(150, 30), [242, 194, 0, 255], "yellow fill");
  const blue = at(10, 10);
  assert.ok(blue[2] > blue[0], `rect edge is blue, got ${blue}`);
});

test("encodePng emits a valid PNG", () => {
  const png = encodePng(renderScene(diagram(), { supersample: 1 }));
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.subarray(12, 16).toString("ascii"), "IHDR");
  assert.equal(png.readUInt32BE(16), 200);
  assert.equal(png.readUInt32BE(20), 100);
  assert.equal(png.subarray(png.length - 8, png.length - 4).toString("ascii"), "IEND");
});

test("encodePng accepts a compression level for live previews", () => {
  const image = renderScene(diagram(), { supersample: 1 });
  for (const level of [3, -1, "nope"]) {
    const png = encodePng(image, { level });
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(png.subarray(12, 16).toString("ascii"), "IHDR");
    assert.equal(png.readUInt32BE(16), 200);
    assert.equal(png.subarray(png.length - 8, png.length - 4).toString("ascii"), "IEND");
  }
});

test("asciiPreview stays small", () => {
  const lines = asciiPreview(diagram()).split("\n");
  assert.ok(lines.length <= 24, `preview has ${lines.length} lines`);
  assert.ok(lines.every((line) => line.length <= 100));
});

function imageFixture() {
  const dir = mkdtempSync(join(tmpdir(), "canvas-image-test-"));
  const width = 4;
  const height = 2;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      data[i] = x < width / 2 ? 255 : 0;
      data[i + 1] = 0;
      data[i + 2] = x < width / 2 ? 0 : 255;
      data[i + 3] = 255;
    }
  }
  const file = join(dir, "source.png");
  writeFileSync(file, encodePng({ width, height, data }));
  return { dir, file };
}

test("raster composites images and lets later shapes draw over them", () => {
  const { dir, file } = imageFixture();
  try {
    const scene = emptyScene({ background: "#ffffff" });
    addShapes(scene, [
      { kind: "image", src: file, x: 0, y: 0, w: 8, h: 4 },
      { kind: "rect", x: 0, y: 0, w: 2, h: 2, fill: "#00ff00", width: 0 },
    ]);
    const { width, data, warnings } = renderScene(scene, { supersample: 1 });
    assert.deepEqual(warnings, []);
    const at = (x, y) => {
      const i = (y * width + x) * 4;
      return [data[i], data[i + 1], data[i + 2], data[i + 3]];
    };
    assert.deepEqual(at(1, 1), [0, 255, 0, 255], "rect paints over the image");
    assert.deepEqual(at(6, 1), [0, 0, 255, 255], "right half is blue");
    assert.deepEqual(at(6, 3), [0, 0, 255, 255], "scaled to the box");
  } finally {
    clearImageCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("image opacity blends with the background", () => {
  const { dir, file } = imageFixture();
  try {
    const scene = emptyScene({ background: "#ffffff" });
    addShapes(scene, [{ kind: "image", src: file, x: 0, y: 0, w: 4, h: 2, opacity: 0.5 }]);
    const { width, data } = renderScene(scene, { supersample: 1 });
    const i = (1 * width + 0) * 4;
    assert.equal(data[i], 255);
    assert.ok(data[i + 1] >= 120 && data[i + 1] <= 135, `green is halved, got ${data[i + 1]}`);
    assert.ok(data[i + 2] >= 120 && data[i + 2] <= 135, `blue is halved, got ${data[i + 2]}`);
  } finally {
    clearImageCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing image renders a placeholder and a warning", () => {
  const dir = mkdtempSync(join(tmpdir(), "canvas-image-test-"));
  try {
    const scene = emptyScene();
    addShapes(scene, [{ kind: "image", src: join(dir, "missing.png"), x: 2, y: 2, w: 10, h: 10 }]);
    const { warnings } = renderScene(scene, { supersample: 1 });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /missing\.png/);
    assert.match(warnings[0], /bad_image/);
  } finally {
    clearImageCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("paintObjectInto appends exactly like a full render", () => {
  const { dir, file } = imageFixture();
  try {
    const base = emptyScene({ background: "#102030" });
    addShapes(base, [{ kind: "image", src: file, x: 5, y: 4, w: 80, h: 40 }]);
    const next = structuredClone(base);
    addShapes(next, [
      { kind: "rect", x: 10, y: 12, w: 50, h: 25, color: "#ff8800", fill: "#224466", width: 4, opacity: 0.75 },
      { kind: "polyline", points: [[3, 3], [40, 30], [70, 8]], color: "#ffffff", width: 6 },
      { kind: "text", x: 20, y: 50, text: "tile", color: "#00ff88", scale: 2 },
    ]);
    assert.equal(sceneAppendOnly(base, next), true);

    const cached = renderScene(base, { supersample: 2 });
    const data = new Uint8Array(cached.data);
    for (const obj of next.objects.slice(base.objects.length)) {
      assert.equal(paintObjectInto(data, cached.width, cached.height, obj, { supersample: 2 }), null);
    }
    const full = renderScene(next, { supersample: 2 });
    assert.deepEqual(data, full.data);

    const removed = structuredClone(next);
    removed.objects.pop();
    assert.equal(sceneAppendOnly(next, removed), false);
    const edited = structuredClone(next);
    edited.objects[0].x += 1;
    assert.equal(sceneAppendOnly(next, edited), false);
  } finally {
    clearImageCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

function pixelAt(image, x, y) {
  const i = (y * image.width + x) * 4;
  return Array.from(image.data.slice(i, i + 4));
}

test("a rotated rect paints a corner the unrotated one cannot reach", () => {
  const paint = (angle) => {
    const scene = emptyScene({ width: 60, height: 60 });
    addShapes(scene, [{ kind: "rect", x: 10, y: 20, w: 40, h: 10, color: "blue", fill: "blue", width: 0, ...(angle ? { angle } : {}) }]);
    return renderScene(scene, { supersample: 1 });
  };
  const plain = paint(0);
  const rotated = paint(45);
  assert.deepEqual(pixelAt(plain, 22, 10), [255, 255, 255, 255], "corner is clear without rotation");
  const corner = pixelAt(rotated, 22, 10);
  assert.ok(corner[2] > 100, `rotated corner is painted blue, got ${corner}`);
  assert.deepEqual(pixelAt(plain, 30, 25), [31, 119, 180, 255], "unrotated centre");
  assert.deepEqual(pixelAt(rotated, 30, 25), [31, 119, 180, 255], "rotated centre stays covered");
});

test("a filled closed curve covers its interior only", () => {
  const scene = emptyScene({ width: 60, height: 60 });
  addShapes(scene, [
    { kind: "curve", points: [[10, 40], [30, 10], [50, 40], [30, 60]], closed: true, fill: "green", color: "green", width: 1 },
  ]);
  const image = renderScene(scene, { supersample: 1 });
  assert.deepEqual(pixelAt(image, 30, 40), [44, 160, 44, 255], "interior is filled");
  assert.deepEqual(pixelAt(image, 2, 2), [255, 255, 255, 255], "outside stays clear");
});

test("a stroked open curve paints its span and leaves its bbox corners clear", () => {
  const scene = emptyScene({ width: 60, height: 60 });
  addShapes(scene, [{ kind: "curve", points: [[10, 50], [30, 10], [50, 50]], color: "red", width: 3 }]);
  const image = renderScene(scene, { supersample: 1 });
  const red = (pixel) => pixel[0] > 150 && pixel[1] < 120 && pixel[2] < 120;
  const painted = curvePoints(scene.objects[0]).filter(([x, y]) => red(pixelAt(image, Math.floor(x), Math.floor(y))));
  assert.ok(painted.length > 0, "the spline paints along its span");
  const box = objectBBox(scene.objects[0]);
  for (const [x, y] of [[box.x + 1, box.y + 1], [box.x + box.w - 1, box.y + 1]]) {
    assert.deepEqual(pixelAt(image, Math.floor(x), Math.floor(y)), [255, 255, 255, 255], `corner ${x},${y} stays clear`);
  }
});

test("a linear gradient fills from dark to light", () => {
  const scene = emptyScene({ width: 60, height: 20 });
  addShapes(scene, [
    {
      kind: "rect",
      x: 0,
      y: 0,
      w: 60,
      h: 20,
      fill: { type: "linear", from: [0, 0], to: [60, 0], stops: [[0, "#000000"], [1, "#ffffff"]] },
      width: 0,
    },
  ]);
  scene.objects[0].width = 0; // measure the fill only
  const image = renderScene(scene, { supersample: 1 });
  const left = pixelAt(image, 2, 10);
  const middle = pixelAt(image, 30, 10);
  const right = pixelAt(image, 57, 10);
  assert.ok(left[0] < 40, `left is dark, got ${left}`);
  assert.ok(right[0] > 215, `right is light, got ${right}`);
  assert.ok(Math.abs(middle[0] - 129) <= 3, `middle is grey, got ${middle}`);
  assert.equal(middle[0], middle[1]);
  assert.equal(middle[1], middle[2]);
});

test("a radial gradient is brightest at its centre", () => {
  const scene = emptyScene({ width: 60, height: 60 });
  addShapes(scene, [
    {
      kind: "ellipse",
      cx: 30,
      cy: 30,
      rx: 20,
      ry: 20,
      fill: { type: "radial", center: [30, 30], radius: 20, stops: [[0, "#ffffff"], [1, "#000000"]] },
      width: 0,
    },
  ]);
  scene.objects[0].width = 0;
  const image = renderScene(scene, { supersample: 1 });
  const centre = pixelAt(image, 30, 30);
  const edge = pixelAt(image, 48, 30);
  assert.ok(centre[0] > 230, `centre is bright, got ${centre}`);
  assert.ok(edge[0] < 40, `edge is dark, got ${edge}`);
  assert.deepEqual(pixelAt(image, 55, 30), [255, 255, 255, 255], "outside stays clear");
});

test("feather ramps alpha across a 10px edge", () => {
  const scene = emptyScene({ width: 60, height: 60 });
  addShapes(scene, [{ kind: "rect", x: 20, y: 20.5, w: 20, h: 20, fill: "black", color: "black", width: 0, feather: 10 }]);
  scene.objects[0].width = 0;
  const image = renderScene(scene, { supersample: 1 });
  assert.deepEqual(pixelAt(image, 30, 30), [0, 0, 0, 255], "full alpha in the middle");
  assert.deepEqual(pixelAt(image, 30, 20), [128, 128, 128, 255], "50% coverage on the edge");
  const fade = pixelAt(image, 30, 16)[0];
  assert.ok(fade > 215 && fade < 240, `the ramp is nearly transparent 4px out, got ${fade}`);
  assert.deepEqual(pixelAt(image, 30, 14), [255, 255, 255, 255], "clear beyond the ramp");
});

test("multiply blend composites against the existing pixel", () => {
  const scene = emptyScene({ width: 20, height: 20, background: "#808080" });
  addShapes(scene, [{ kind: "rect", x: 0, y: 0, w: 20, h: 20, fill: "#808080", width: 0, blend: "multiply" }]);
  scene.objects[0].width = 0;
  const image = renderScene(scene, { supersample: 1 });
  assert.deepEqual(pixelAt(image, 10, 10), [64, 64, 64, 255]);
});
