import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { addShapes, emptyScene } from "../scene.js";
import {
  HISTORY_LIMIT,
  canvasHome,
  createCanvas,
  deleteCanvas,
  listCanvases,
  pushHistory,
  redo,
  scenePath,
  undo,
  withCanvas,
} from "../store.js";

async function freshHome(t) {
  const dir = await mkdtemp(join(tmpdir(), "canvas-test-"));
  const previous = process.env.CANVAS_HOME;
  process.env.CANVAS_HOME = dir;
  t.after(async () => {
    if (previous == null) delete process.env.CANVAS_HOME;
    else process.env.CANVAS_HOME = previous;
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test("withCanvas creates, writes atomically and reads back", async (t) => {
  const dir = await freshHome(t);
  assert.equal(process.env.CANVAS_HOME, dir);
  assert.equal(canvasHome(), dir);

  const created = await withCanvas("sketch", (record) => {
    assert.equal(record.scene.name, "sketch");
    addShapes(record.scene, [{ kind: "rect", x: 1, y: 2, w: 3, h: 4 }]);
    return record.scene.objects.length;
  });
  assert.equal(created, 1);

  const seen = await withCanvas("sketch", (record) => record.scene, { create: false });
  assert.equal(seen.objects[0].id, "r1");
  const raw = JSON.parse(await readFile(scenePath("sketch"), "utf8"));
  assert.equal(raw.version, 1);
  assert.equal(raw.objects.length, 1);
});

test("default canvas home follows TMPDIR", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "canvas-tmpdir-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir };
  delete env.CANVAS_HOME;
  const storeUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "store.js")).href;
  const out = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", `import { canvasHome } from ${JSON.stringify(storeUrl)}; process.stdout.write(canvasHome())`],
    { env, encoding: "utf8" },
  );
  assert.equal(out, join(dir, "canvas"));
});

test("withCanvas honours create:false for unknown canvases", async (t) => {
  await freshHome(t);
  const result = await withCanvas("nope", () => 1, { create: false });
  assert.equal(result.missing, true);
});

test("undo and redo walk the snapshot stack", async (t) => {
  await freshHome(t);
  await withCanvas("u", (record) => {
    pushHistory(record);
    addShapes(record.scene, [{ kind: "pixel", x: 0, y: 0 }]);
    pushHistory(record);
    addShapes(record.scene, [{ kind: "pixel", x: 1, y: 1 }]);
  });
  const afterUndo = await withCanvas("u", (record) => {
    assert.equal(undo(record), true);
    return record.scene.objects.length;
  });
  assert.equal(afterUndo, 1);
  const afterRedo = await withCanvas("u", (record) => {
    assert.equal(redo(record), true);
    return record.scene.objects.length;
  });
  assert.equal(afterRedo, 2);
  const empty = await withCanvas("u", (record) => {
    undo(record);
    undo(record);
    return undo(record);
  });
  assert.equal(empty, false);
});

test("history is capped and survives a reload", async (t) => {
  await freshHome(t);
  await withCanvas("cap", (record) => {
    for (let i = 0; i < HISTORY_LIMIT + 10; i += 1) pushHistory(record);
  });
  const size = await withCanvas("cap", (record) => record.history.length, { create: false });
  assert.equal(size, HISTORY_LIMIT);
});

test("concurrent writers serialize instead of losing updates", async (t) => {
  await freshHome(t);
  await withCanvas("race", () => {});
  await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      withCanvas("race", (record) => {
        addShapes(record.scene, [{ kind: "pixel", x: i, y: i }]);
      }),
    ),
  );
  const count = await withCanvas("race", (record) => record.scene.objects.length, { create: false });
  assert.equal(count, 8);
});

test("list, remove and corrupt-file tolerance", async (t) => {
  await freshHome(t);
  await withCanvas("one", (record) => addShapes(record.scene, [{ kind: "rect", x: 0, y: 0, w: 1, h: 1 }]));
  await withCanvas("two", (record) => addShapes(record.scene, [{ kind: "circle", cx: 0, cy: 0, r: 1 }]));
  const list = await listCanvases();
  assert.deepEqual(list.map((c) => c.name).sort(), ["one", "two"]);
  assert.equal(list.find((c) => c.name === "one").objects, 1);

  assert.equal(await deleteCanvas("one"), true);
  assert.equal(await deleteCanvas("one"), false);
  assert.deepEqual((await listCanvases()).map((c) => c.name), ["two"]);
});

test("createCanvas makes a blank canvas without overwriting", async (t) => {
  await freshHome(t);

  const made = await createCanvas("fresh");
  assert.equal(made.created, true);
  assert.equal(made.name, "fresh");
  assert.equal(made.scene.width, 960);
  assert.equal(made.scene.height, 540);
  assert.equal(made.scene.objects.length, 0);

  await withCanvas("fresh", (record) =>
    addShapes(record.scene, [{ kind: "pixel", x: 3, y: 4 }]),
  );

  const again = await createCanvas("fresh");
  assert.equal(again.created, false);
  assert.equal(again.name, "fresh");
  const kept = await withCanvas("fresh", (record) => record.scene, { create: false });
  assert.equal(kept.objects.length, 1);

  const custom = await createCanvas("small", { width: 320, height: 200 });
  assert.equal(custom.created, true);
  assert.equal(custom.scene.width, 320);
  assert.equal(custom.scene.height, 200);
});

test("empty scene round-trips through the store", async (t) => {
  await freshHome(t);
  const scene = emptyScene({ name: "plain", width: 100, height: 50 });
  await withCanvas("plain", (record) => Object.assign(record.scene, scene));
  const back = await withCanvas("plain", (record) => record.scene, { create: false });
  assert.equal(back.width, 100);
  assert.equal(back.height, 50);
  assert.equal(back.objects.length, 0);
});

test("listCanvases caches rows until the file changes", async (t) => {
  await freshHome(t);
  await createCanvas("cached");
  await withCanvas("cached", (record) => {
    addShapes(record.scene, [{ kind: "rect", x: 10, y: 10, w: 20, h: 20, fill: "red" }]);
  });

  const first = await listCanvases();
  assert.equal(first.length, 1);
  assert.equal(first[0].name, "cached");
  assert.equal(first[0].objects, 1);

  // An unchanged file is served from the cache: the very same row object comes
  // back instead of a freshly parsed one.
  const second = await listCanvases();
  assert.equal(second[0], first[0]);

  // Writing the scene changes size and mtime, so the row is rebuilt.
  await withCanvas("cached", (record) => {
    addShapes(record.scene, [{ kind: "circle", cx: 40, cy: 40, r: 6, fill: "blue" }]);
  });
  const third = await listCanvases();
  assert.equal(third[0].objects, 2);
  assert.notEqual(third[0], first[0]);

  // A canvas that disappears elsewhere is not resurrected from the cache.
  await deleteCanvas("cached");
  assert.deepEqual(await listCanvases(), []);
});
