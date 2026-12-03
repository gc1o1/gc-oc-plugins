import test from "node:test";
import assert from "node:assert/strict";
import {
  addShapes,
  analyze,
  clearScene,
  contentBounds,
  curvePoints,
  deleteObjects,
  describeObject,
  emptyScene,
  fillColorAt,
  fillDistance,
  moveObjects,
  normalizeScene,
  normalizeShape,
  objectBBox,
  objectHit,
  objectsAt,
  resolveColor,
  textBlock,
} from "../scene.js";

test("emptyScene has defaults and a sanitized name", () => {
  const scene = emptyScene({ name: "My Sketch!" });
  assert.equal(scene.name, "my-sketch");
  assert.equal(scene.width, 960);
  assert.equal(scene.height, 540);
  assert.deepEqual(scene.objects, []);
});

test("addShapes assigns stable kind-prefixed ids", () => {
  const scene = emptyScene();
  const added = addShapes(scene, [
    { kind: "rect", x: 1, y: 2, w: 10, h: 20 },
    { kind: "circle", cx: 50, cy: 50, r: 5 },
    { kind: "text", x: 0, y: 0, text: "hi" },
  ]);
  assert.deepEqual(added.map((o) => o.id), ["r1", "c2", "t3"]);
  assert.equal(scene.seq, 3);
});

test("kind aliases and square sizing", () => {
  assert.equal(normalizeShape({ kind: "square", x: 0, y: 0, size: 10 }).w, 10);
  assert.equal(normalizeShape({ kind: "square", x: 0, y: 0, size: 10 }).h, 10);
  assert.equal(normalizeShape({ kind: "dot", cx: 1, cy: 1, r: 2 }).kind, "circle");
  assert.equal(normalizeShape({ kind: "point", x: 1, y: 1 }).kind, "pixel");
  assert.equal(normalizeShape({ kind: "oval", cx: 1, cy: 1, rx: 2, ry: 3 }).kind, "ellipse");
});

test("colours accept names, short hex and reject nonsense", () => {
  assert.equal(resolveColor("red"), "#d62728");
  assert.equal(resolveColor("#0f0"), "#00ff00");
  assert.equal(resolveColor("#AABBCC"), "#aabbcc");
  assert.equal(resolveColor("none"), null);
  assert.throws(() => resolveColor("chartreuse-ish"), /bad_color/);
});

test("invalid shapes fail with a readable kind", () => {
  assert.throws(() => normalizeShape({ kind: "banana" }), /bad_shape/);
  assert.throws(() => normalizeShape({ kind: "rect", x: 0, y: 0 }), /bad_shape/);
  assert.throws(() => normalizeShape({ kind: "line", x1: 0, y1: 0 }), /bad_shape/);
  assert.throws(() => normalizeShape({ kind: "polyline", points: [[0, 0]] }), /bad_shape/);
});

test("replace overwrites an object with the same id", () => {
  const scene = emptyScene();
  addShapes(scene, [{ kind: "rect", id: "box", x: 0, y: 0, w: 10, h: 10 }]);
  assert.throws(() => addShapes(scene, [{ kind: "circle", id: "box", cx: 5, cy: 5, r: 2 }]), /duplicate_id/);
  addShapes(scene, [{ kind: "circle", id: "box", cx: 5, cy: 5, r: 2 }], { replace: true });
  assert.equal(scene.objects.length, 1);
  assert.equal(scene.objects[0].kind, "circle");
});

test("delete, move and clear operate by id", () => {
  const scene = emptyScene();
  addShapes(scene, [
    { kind: "line", x1: 0, y1: 0, x2: 10, y2: 10 },
    { kind: "rect", x: 20, y: 20, w: 10, h: 10 },
  ]);
  assert.equal(moveObjects(scene, ["l1"], 5, -5), 1);
  assert.deepEqual([scene.objects[0].x1, scene.objects[0].y1], [5, -5]);
  assert.equal(moveObjects(scene, ["r2"], 10, 10), 1);
  assert.equal(scene.objects[1].x, 30);
  assert.equal(deleteObjects(scene, "l1"), 1);
  assert.equal(scene.objects.length, 1);
  assert.equal(clearScene(scene), 1);
  assert.equal(scene.objects.length, 0);
});

test("text metrics follow the bitmap font", () => {
  const block = textBlock({ kind: "text", x: 100, y: 10, text: "abcd\nef", scale: 2, align: "center" });
  assert.equal(block.width, 40 * 2);
  assert.equal(block.height, 20 * 2 * 2);
  assert.equal(block.x, 100 - 40);
});

test("bounding boxes cover the painted geometry", () => {
  assert.deepEqual(objectBBox({ kind: "circle", cx: 10, cy: 20, r: 5 }), { x: 5, y: 15, w: 10, h: 10 });
  assert.deepEqual(objectBBox({ kind: "rect", x: 1, y: 2, w: 3, h: 4 }), { x: 1, y: 2, w: 3, h: 4 });
  const text = objectBBox({ kind: "text", x: 0, y: 0, text: "hi" });
  assert.equal(text.w, 20);
  assert.equal(text.h, 20);
  const scene = emptyScene();
  addShapes(scene, [{ kind: "pixel", x: 5, y: 6 }]);
  assert.equal(contentBounds(scene).w, 1);
});

test("hit testing understands fills, strokes and glyphs", () => {
  const circle = normalizeShape({ kind: "circle", cx: 50, cy: 50, r: 20, fill: "yellow", width: 2 });
  assert.equal(objectHit(circle, 50, 50), true, "inside the fill");
  assert.equal(objectHit(circle, 71, 50), true, "on the stroke band");
  assert.equal(objectHit(circle, 75, 50), false, "outside the stroke");
  const line = normalizeShape({ kind: "line", x1: 0, y1: 0, x2: 100, y2: 0, width: 2 });
  assert.equal(objectHit(line, 50, 0.5), true);
  assert.equal(objectHit(line, 50, 10), false);
  const text = normalizeShape({ kind: "text", x: 0, y: 0, text: "H" });
  const painted = [];
  for (let y = 0; y < 19; y += 1) for (let x = 0; x < 10; x += 1) if (objectHit(text, x, y)) painted.push([x, y]);
  assert.ok(painted.length > 10, "the H glyph paints pixels");
});

test("dashes leave gaps in a stroke", () => {
  const solid = normalizeShape({ kind: "line", x1: 0, y1: 0, x2: 100, y2: 0, width: 2 });
  const dashed = normalizeShape({ kind: "line", x1: 0, y1: 0, x2: 100, y2: 0, width: 2, dash: [4, 8] });
  let solidHits = 0;
  let dashHits = 0;
  for (let x = 0; x < 100; x += 1) {
    if (objectHit(solid, x, 0)) solidHits += 1;
    if (objectHit(dashed, x, 0)) dashHits += 1;
  }
  assert.equal(solidHits, 100);
  assert.ok(dashHits < solidHits, `dash should cover less than solid, got ${dashHits} vs ${solidHits}`);
  assert.ok(dashHits < 70, `dash should leave visible gaps, got ${dashHits}`);
});

test("objectsAt returns topmost first", () => {
  const scene = emptyScene();
  addShapes(scene, [
    { kind: "rect", x: 0, y: 0, w: 100, h: 100, fill: "red" },
    { kind: "rect", x: 20, y: 20, w: 20, h: 20, fill: "blue" },
  ]);
  assert.deepEqual(objectsAt(scene, 25, 25).map((o) => o.id), ["r2", "r1"]);
});

test("analyze flags empty, clipped and hidden shapes", () => {
  assert.deepEqual(analyze(emptyScene()), ["canvas is empty"]);
  const scene = emptyScene({ width: 100, height: 100 });
  addShapes(scene, [
    { kind: "rect", x: 90, y: 90, w: 40, h: 40 },
    { kind: "circle", cx: 20, cy: 20, r: 5 },
    { kind: "rect", x: 0, y: 0, w: 100, h: 100, fill: "white" },
  ]);
  const warnings = analyze(scene);
  assert.ok(warnings.some((w) => w.includes("clipped")), warnings.join("\n"));
  assert.ok(warnings.some((w) => w.includes("hidden behind")), warnings.join("\n"));
});

test("normalizeScene repairs a hand-edited file", () => {
  const scene = normalizeScene({
    name: "x",
    width: 100,
    height: 50,
    objects: [
      { kind: "rect", x: 0, y: 0, w: 1, h: 1 },
      { kind: "circle", id: "r1", cx: 1, cy: 1, r: 1 },
      { kind: "circle", id: "r1", cx: 2, cy: 2, r: 2 },
    ],
  });
  assert.equal(scene.objects.length, 3);
  assert.equal(new Set(scene.objects.map((o) => o.id)).size, 3);
  assert.equal(scene.width, 100);
  assert.equal(scene.seq, 3);
});

test("image objects use rect geometry and move with the scene", () => {
  const image = normalizeShape({ kind: "photo", src: "sunset.png", x: 10, y: 20, w: 100, h: 50 });
  assert.equal(image.kind, "image");
  assert.equal(image.width, 0);
  assert.equal(image.opacity, 1);
  assert.deepEqual(objectBBox(image), { x: 10, y: 20, w: 100, h: 50 });
  assert.equal(objectHit(image, 15, 25), true);
  assert.equal(objectHit(image, 150, 25), false);
  assert.match(describeObject(image), /image 100x50 at \(10,20\) "sunset\.png"/);

  const scene = emptyScene();
  addShapes(scene, [image]);
  const added = scene.objects[0];
  moveObjects(scene, [added.id], 5, -5);
  assert.equal(added.x, 15);
  assert.equal(added.y, 15);
  assert.deepEqual(analyze(scene), []);
});

test("curve normalisation defaults to open, clamps tension and coerces points", () => {
  const curve = normalizeShape({ kind: "curve", points: [[0, 0], { x: 10, y: 5 }, ["20", "15"]] });
  assert.equal(curve.kind, "curve");
  assert.equal(curve.closed, false);
  assert.equal(curve.tension, 0.5);
  assert.equal(curve.fill, null);
  assert.deepEqual(curve.points, [[0, 0], [10, 5], [20, 15]]);
  assert.equal(normalizeShape({ kind: "curve", points: [[0, 0], [1, 1]], tension: 5 }).tension, 1);
  assert.equal(normalizeShape({ kind: "curve", points: [[0, 0], [1, 1]], tension: -2 }).tension, 0);
  assert.equal(normalizeShape({ kind: "spline", points: [[0, 0], [1, 1]], closed: true }).kind, "curve");
  assert.throws(() => normalizeShape({ kind: "curve", points: [[0, 0]] }), /at least 2 points/);
  assert.throws(() => normalizeShape({ kind: "curve", points: [[0, 0], [1, "x"]] }), /bad_shape/);
});

test("curve bbox covers every sampled point", () => {
  const curve = normalizeShape({ kind: "curve", points: [[10, 40], [30, 5], [55, 45], [80, 10]], tension: 0.6, width: 2 });
  const pts = curvePoints(curve);
  assert.ok(pts.length >= 12, `sampled ${pts.length} points`);
  const box = objectBBox(curve);
  for (const [x, y] of pts) {
    assert.ok(x >= box.x && x <= box.x + box.w, `x ${x} inside ${box.x}..${box.x + box.w}`);
    assert.ok(y >= box.y && y <= box.y + box.h, `y ${y} inside ${box.y}..${box.y + box.h}`);
  }
});

test("curve describe and move keep the control points", () => {
  const scene = emptyScene();
  const [curve] = addShapes(scene, [{ kind: "curve", points: [[0, 0], [10, 20], [20, 0]], closed: true }]);
  assert.equal(curve.id, "u1");
  assert.match(describeObject(curve), /^curve 3 pts closed$/);
  moveObjects(scene, ["u1"], 5, -5);
  assert.deepEqual(curve.points, [[5, -5], [15, 15], [25, -5]]);
  // The sampled geometry cache must be invalidated too.
  assert.deepEqual(objectBBox(curve), objectBBox(normalizeShape(JSON.parse(JSON.stringify(curve)))));
});

test("angles normalise into a readable range", () => {
  const rect = (extra) => normalizeShape({ kind: "rect", x: 0, y: 0, w: 1, h: 1, ...extra });
  assert.equal(rect({ angle: 450 }).angle, 90);
  assert.equal(rect({ angle: -450 }).angle, -90);
  assert.equal(rect({ angle: 720 }).angle, 0);
  assert.equal(rect({ angle: 405 }).angle, 45);
  assert.equal(rect({}).angle, undefined);
  assert.equal(normalizeShape({ kind: "text", x: 0, y: 0, text: "a", angle: 45 }).angle, undefined);
  assert.deepEqual(rect({ angle: 10, origin: { x: 5, y: 6 } }).origin, [5, 6]);
  assert.throws(() => rect({ origin: "middle" }), /origin/);
  assert.match(describeObject(rect({ angle: 12 })), /rotated 12deg$/);
});

test("rotated bbox grows and stays centred on the rotation centre", () => {
  const plain = objectBBox(normalizeShape({ kind: "rect", x: 20, y: 30, w: 40, h: 20 }));
  const box = objectBBox(normalizeShape({ kind: "rect", x: 20, y: 30, w: 40, h: 20, angle: 45 }));
  assert.ok(box.w > plain.w && box.h > plain.h);
  assert.ok(Math.abs(box.x + box.w / 2 - (plain.x + plain.w / 2)) < 1e-9);
  assert.ok(Math.abs(box.y + box.h / 2 - (plain.y + plain.h / 2)) < 1e-9);
  assert.ok(Math.abs(box.w - 60 * Math.SQRT1_2) < 1e-9, `rotated width ${box.w}`);

  // An explicit origin pins the pivot: a square spun 90deg about its top-left.
  const pinned = objectBBox(normalizeShape({ kind: "rect", x: 0, y: 0, w: 10, h: 10, angle: 90, origin: [0, 0] }));
  assert.ok(Math.abs(pinned.x - -10) < 1e-9);
  assert.ok(Math.abs(pinned.y) < 1e-9);
  assert.ok(Math.abs(pinned.w - 10) < 1e-9);
  assert.ok(Math.abs(pinned.h - 10) < 1e-9);
});

test("rotation flips the fill test for points that only fit one orientation", () => {
  const rotated = normalizeShape({ kind: "rect", x: 10, y: 10, w: 40, h: 10, angle: 90 });
  const plain = normalizeShape({ kind: "rect", x: 10, y: 10, w: 40, h: 10 });
  assert.ok(fillDistance(plain, 20, 15) < 0, "inside unrotated");
  assert.ok(fillDistance(rotated, 20, 15) > 0, "outside rotated");
  assert.ok(fillDistance(plain, 30, 30) > 0, "outside unrotated");
  assert.ok(fillDistance(rotated, 30, 30) < 0, "inside rotated");
  assert.ok(fillDistance(rotated, 30, 15) < 0, "the centre stays covered");
});

test("gradient fills normalise stops, geometry and colours", () => {
  const linear = normalizeShape({
    kind: "rect",
    x: 0,
    y: 0,
    w: 60,
    h: 20,
    fill: { type: "linear", from: [0, 0], to: [60, 0], stops: [[1, "#ffffff"], [0, "#000000"]] },
  });
  assert.equal(linear.fill.type, "linear");
  assert.deepEqual(linear.fill.from, [0, 0]);
  assert.deepEqual(linear.fill.to, [60, 0]);
  assert.deepEqual(linear.fill.stops.map((stop) => stop.offset), [0, 1], "stops sort ascending");
  assert.equal(linear.fill.stops[0].color, "#000000", "colours resolve at normalise time");

  const radial = normalizeShape({
    kind: "ellipse",
    cx: 5,
    cy: 5,
    rx: 4,
    ry: 4,
    fill: { type: "radial", center: [5, 5], radius: 4, stops: [[0, "#fff"], [1, "#000"]] },
  });
  assert.equal(radial.fill.type, "radial");
  assert.deepEqual(radial.fill.center, [5, 5]);
  assert.equal(radial.fill.rx, 4);
  assert.equal(radial.fill.ry, 4);
  const oval = normalizeShape({
    kind: "ellipse",
    cx: 5,
    cy: 5,
    rx: 4,
    ry: 4,
    fill: { type: "radial", center: [5, 5], rx: 8, ry: 3, stops: [[0, "#fff"], [1, "#000"]] },
  });
  assert.equal(oval.fill.rx, 8);
  assert.equal(oval.fill.ry, 3);

  assert.throws(
    () => normalizeShape({ kind: "rect", x: 0, y: 0, w: 1, h: 1, fill: { type: "linear", from: [0, 0], to: [1, 0], stops: [[0, "#000"]] } }),
    /at least 2 stops/,
  );
  assert.throws(
    () => normalizeShape({ kind: "rect", x: 0, y: 0, w: 1, h: 1, fill: { type: "spiral", from: [0, 0], to: [1, 0], stops: [[0, "#000"], [1, "#fff"]] } }),
    /bad_fill/,
  );
  assert.throws(
    () => normalizeShape({ kind: "rect", x: 0, y: 0, w: 1, h: 1, fill: { type: "linear", from: [0, 0], to: [1, 0], stops: [[0, "chartreuse-ish"], [1, "#fff"]] } }),
    /bad_color/,
  );
  assert.throws(
    () => normalizeShape({ kind: "rect", x: 0, y: 0, w: 1, h: 1, fill: { type: "radial", center: [0, 0], stops: [[0, "#000"], [1, "#fff"]] } }),
    /radius/,
  );
  assert.equal(normalizeShape({ kind: "rect", x: 0, y: 0, w: 1, h: 1, fill: "red" }).fill, "#d62728", "plain fills unchanged");
});

test("fillColorAt interpolates linear and radial gradients", () => {
  const linear = normalizeShape({
    kind: "rect",
    x: 0,
    y: 0,
    w: 60,
    h: 20,
    fill: { type: "linear", from: [0, 0], to: [60, 0], stops: [[0, "#000000"], [1, "#ffffff"]] },
  });
  assert.deepEqual(fillColorAt(linear, 0, 10), [0, 0, 0]);
  assert.deepEqual(fillColorAt(linear, 30, 10), [127.5, 127.5, 127.5]);
  assert.deepEqual(fillColorAt(linear, 60, 10), [255, 255, 255]);
  assert.deepEqual(fillColorAt(linear, -50, 10), [0, 0, 0], "clamped below the first stop");
  assert.deepEqual(fillColorAt(linear, 600, 10), [255, 255, 255], "clamped above the last stop");

  const radial = normalizeShape({
    kind: "ellipse",
    cx: 30,
    cy: 30,
    rx: 20,
    ry: 20,
    fill: { type: "radial", center: [30, 30], radius: 20, stops: [[0, "#ffffff"], [1, "#000000"]] },
  });
  assert.deepEqual(fillColorAt(radial, 30, 30), [255, 255, 255]);
  assert.deepEqual(fillColorAt(radial, 40, 30), [127.5, 127.5, 127.5]);
  assert.deepEqual(fillColorAt(radial, 50, 30), [0, 0, 0]);
  assert.equal(fillColorAt(normalizeShape({ kind: "rect", x: 0, y: 0, w: 1, h: 1, fill: "red" }), 0, 0), null);
});

test("feather and blend default quietly, clamp and validate", () => {
  const base = { kind: "rect", x: 0, y: 0, w: 10, h: 10 };
  assert.equal(normalizeShape(base).feather, undefined);
  assert.equal(normalizeShape(base).blend, undefined);
  assert.equal(normalizeShape({ ...base, feather: 4 }).feather, 4);
  assert.equal(normalizeShape({ ...base, feather: -3 }).feather, 0, "negative feather clamps to 0");
  assert.equal(normalizeShape({ ...base, feather: "2.5" }).feather, 2.5);
  assert.equal(normalizeShape({ kind: "text", x: 0, y: 0, text: "a", feather: 4 }).feather, undefined);
  assert.equal(normalizeShape({ ...base, blend: "multiply" }).blend, "multiply");
  assert.equal(normalizeShape({ ...base, blend: "normal" }).blend, undefined);
  assert.throws(() => normalizeShape({ ...base, blend: "glaze" }), /blend/);
  assert.match(describeObject(normalizeShape({ ...base, feather: 3, blend: "screen" })), /feather 3px screen blend$/);
});
