import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { CANVAS_TOOL_NAMES, createCanvasTools } from "../tools.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "cli.js");

async function freshHome(t) {
  const dir = await mkdtemp(join(tmpdir(), "canvas-tools-"));
  const previous = process.env.CANVAS_HOME;
  const previousPublish = process.env.CANVAS_PUBLISH_DIR;
  process.env.CANVAS_HOME = dir;
  delete process.env.CANVAS_PUBLISH_DIR;
  t.after(async () => {
    if (previous == null) delete process.env.CANVAS_HOME;
    else process.env.CANVAS_HOME = previous;
    if (previousPublish == null) delete process.env.CANVAS_PUBLISH_DIR;
    else process.env.CANVAS_PUBLISH_DIR = previousPublish;
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function tool(name) {
  const found = createCanvasTools().find((entry) => entry.name === name);
  assert.ok(found, `tool ${name} exists`);
  return found;
}

test("tool definitions share one shape and unique names", () => {
  const tools = createCanvasTools();
  assert.deepEqual(tools.map((entry) => entry.name), CANVAS_TOOL_NAMES);
  for (const entry of tools) {
    assert.equal(entry.input.type, "object");
    assert.equal(entry.input.additionalProperties, false);
    assert.equal(entry.output.type, "string");
    assert.equal(entry.options.codemode, true);
    assert.equal(typeof entry.execute, "function");
    assert.ok(entry.description.length > 40);
  }
});

test("canvas_draw draws, canvas_read reads and canvas_edit edits end to end", async (t) => {
  await freshHome(t);

  const drawn = await tool("canvas_draw").execute(
    {
      canvas: "flow",
      width: 300,
      height: 160,
      clear: true,
      shapes: [
        { kind: "rect", id: "box1", x: 20, y: 20, w: 100, h: 60, color: "blue" },
        { kind: "arrow", x1: 120, y1: 50, x2: 190, y2: 50 },
        { kind: "text", id: "label", x: 20, y: 90, text: "input" },
      ],
    },
    {},
  );
  assert.match(drawn.output, /Drew 3 shapes on canvas "flow" 300x160px, 3 objects/);
  assert.match(drawn.output, /label/);
  assert.match(drawn.output, /box1/);

  const read = await tool("canvas_read").execute({ canvas: "flow", mode: "ids" }, {});
  assert.match(read.output, /label/);
  assert.match(read.output, /input/);
  assert.match(read.output, /mode ids/);

  const json = await tool("canvas_read").execute({ canvas: "flow", format: "json" }, {});
  const parsed = JSON.parse(json.output);
  assert.equal(parsed.objects.length, 3);
  assert.equal(parsed.objects[0].x, 20);

  const moved = await tool("canvas_edit").execute({ canvas: "flow", action: "move", ids: ["label"], dx: 5, dy: -5 }, {});
  assert.match(moved.output, /Moved 1 object/);
  const after = JSON.parse((await tool("canvas_read").execute({ canvas: "flow", format: "json" }, {})).output);
  assert.equal(after.objects.find((o) => o.id === "label").x, 25);

  const undone = await tool("canvas_edit").execute({ canvas: "flow", action: "undo" }, {});
  assert.match(undone.output, /Undid/);
  const restored = JSON.parse((await tool("canvas_read").execute({ canvas: "flow", format: "json" }, {})).output);
  assert.equal(restored.objects.find((o) => o.id === "label").x, 20);
});

test("hit testing and unknown ids are reported, not swallowed", async (t) => {
  await freshHome(t);
  await tool("canvas_draw").execute({ canvas: "hit", shapes: [{ kind: "circle", cx: 50, cy: 50, r: 20, fill: "red" }] }, {});
  const read = await tool("canvas_read").execute({ canvas: "hit", point: { x: 50, y: 50 } }, {});
  assert.match(read.output, /point \(50,50\): c1 circle/);
  const edit = await tool("canvas_edit").execute({ canvas: "hit", action: "delete", ids: ["nope"] }, {});
  assert.match(edit.output, /unknown id\(s\): nope/);
});

test("canvas_list lists and deletes", async (t) => {
  await freshHome(t);
  await tool("canvas_draw").execute({ canvas: "keep", shapes: [{ kind: "pixel", x: 1, y: 1 }] }, {});
  const listed = await tool("canvas_list").execute({}, {});
  assert.match(listed.output, /keep\s+960x540\s+1 objects/);
  const removed = await tool("canvas_list").execute({ canvas: "keep", delete: true }, {});
  assert.match(removed.output, /Deleted canvas "keep"/);
  assert.match((await tool("canvas_list").execute({}, {})).output, /No canvases yet/);
});

test("missing canvases fail with a readable error", async (t) => {
  await freshHome(t);
  await assert.rejects(() => tool("canvas_read").execute({ canvas: "ghost" }, {}), /not_found: no canvas named "ghost"/);
  await assert.rejects(() => tool("canvas_draw").execute({ shapes: [] }, {}), /bad_argument/);
});

test("canvas_show exports locally, then publishes once a directory is remembered", async (t) => {
  const dir = await freshHome(t);
  const publishDir = join(dir, "published");

  await tool("canvas_draw").execute({ canvas: "art", shapes: [{ kind: "rect", x: 0, y: 0, w: 20, h: 20, fill: "green" }] }, {});

  const local = await tool("canvas_show").execute({ canvas: "art", preview: false }, {});
  assert.match(local.output, /Rendered "art" to PNG \(960x540/);
  assert.match(local.output, /export: .*art-.*\.png/);
  assert.match(local.output, /no publish directory set/);
  assert.match(local.output, /canvas_publish_dir/);

  const configured = await tool("canvas_publish_dir").execute({ dir: publishDir }, {});
  assert.match(configured.output, /will publish to .*published/);
  assert.match(configured.output, /remembered/);

  const first = await tool("canvas_show").execute({ canvas: "art", preview: false }, {});
  const second = await tool("canvas_show").execute({ canvas: "art", preview: false }, {});
  assert.match(first.output, /published: /);
  assert.match(second.output, /published: /);
  const firstPath = first.output.match(/published: (.+)/)[1];
  const secondPath = second.output.match(/published: (.+)/)[1];
  assert.notEqual(firstPath, secondPath);

  const files = await readdir(publishDir);
  assert.equal(files.length, 2);
  assert.ok(files.every((file) => file.endsWith(".png")));
});

test("canvas_publish copies an existing image and refuses non-images", async (t) => {
  const dir = await freshHome(t);
  const publishDir = join(dir, "published");
  await tool("canvas_publish_dir").execute({ dir: publishDir }, {});

  const image = join(dir, "plot.png");
  await writeFile(image, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const result = await tool("canvas_publish").execute({ file: image, name: "pnl report" }, {});
  assert.match(result.output, /Published plot\.png as .*pnl-report\.png/);
  assert.equal((await readdir(publishDir)).length, 1);

  const notes = join(dir, "notes.txt");
  await writeFile(notes, "not an image");
  await assert.rejects(() => tool("canvas_publish").execute({ file: notes }, {}), /bad_argument: not an image/);
});

test("canvas_publish_dir reports, sets and clears; publishing without it fails", async (t) => {
  const dir = await freshHome(t);
  assert.match((await tool("canvas_publish_dir").execute({}, {})).output, /No publish directory is set/);

  const image = join(dir, "shot.png");
  await writeFile(image, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await assert.rejects(() => tool("canvas_publish").execute({ file: image }, {}), /no_publish_dir/);

  await tool("canvas_publish_dir").execute({ dir: join(dir, "out") }, {});
  assert.match((await tool("canvas_publish_dir").execute({}, {})).output, /out/);

  const cleared = await tool("canvas_publish_dir").execute({ clear: true }, {});
  assert.match(cleared.output, /Forgot the publish directory/);
  assert.match((await tool("canvas_publish_dir").execute({}, {})).output, /No publish directory is set/);
});

test("the CLI draws and reads the same store", async (t) => {
  const dir = await freshHome(t);
  const env = { ...process.env, CANVAS_HOME: dir, CANVAS_STAMP: "2026-01-01_00_00_00" };

  const draw = spawnSync(process.execPath, [CLI, "draw", JSON.stringify({ shapes: [{ kind: "text", x: 10, y: 10, text: "cli" }] })], {
    encoding: "utf8",
    env,
  });
  assert.equal(draw.status, 0, draw.stderr);
  assert.match(draw.stdout, /Drew 1 shape/);

  const read = spawnSync(process.execPath, [CLI, "read", "--json"], { encoding: "utf8", env });
  assert.equal(read.status, 0, read.stderr);
  const parsed = JSON.parse(read.stdout);
  assert.equal(parsed.scene.objects[0].text, "cli");

  const list = spawnSync(process.execPath, [CLI, "list"], { encoding: "utf8", env });
  assert.match(list.stdout, /main\s+960x540\s+1 objects/);

  const publishDir = join(dir, "channel");
  const setDir = spawnSync(process.execPath, [CLI, "publish-dir", JSON.stringify({ dir: publishDir })], { encoding: "utf8", env });
  assert.equal(setDir.status, 0, setDir.stderr);
  assert.match(setDir.stdout, /remembered/);

  const shown = spawnSync(process.execPath, [CLI, "show", JSON.stringify({ canvas: "main" })], { encoding: "utf8", env });
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /published: /);
  assert.equal((await readdir(publishDir)).length, 1);

  const bad = spawnSync(process.execPath, [CLI, "draw", "{not json"], { encoding: "utf8", env });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /canvas:/);
});

test("the CLI help works and the plugin exports a definition", async () => {
  const help = spawnSync(process.execPath, [CLI, "help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /canvas — draw and read text-friendly diagrams/);

  const mod = await import("../index.js");
  const definition = mod.default;
  assert.equal(definition.id, "canvas");
  assert.equal(typeof definition.setup, "function");
});

test("the draw schema declares curve and rotation fields", () => {
  const props = tool("canvas_draw").input.properties.shapes.items.properties;
  assert.ok(props.kind.enum.includes("curve"), "curve is a known kind");
  assert.equal(props.tension.type, "number");
  assert.equal(props.angle.type, "number");
  assert.equal(props.origin.type, "array");
  assert.deepEqual(props.origin.items, { type: "number" });
});

test("canvas_draw accepts a curved, rotated scene end to end", async (t) => {
  await freshHome(t);
  const drawn = await tool("canvas_draw").execute(
    {
      canvas: "organic",
      width: 120,
      height: 120,
      shapes: [
        { kind: "curve", points: [[10, 60], [40, 10], [70, 60], [100, 20]], closed: true, fill: "green", tension: 0.6 },
        { kind: "rect", x: 80, y: 40, w: 20, h: 10, angle: 30 },
      ],
    },
    {},
  );
  assert.match(drawn.output, /u1/);
  assert.match(drawn.output, /r2/);
  const parsed = JSON.parse((await tool("canvas_read").execute({ canvas: "organic", format: "json" }, {})).output);
  assert.equal(parsed.objects[0].kind, "curve");
  assert.equal(parsed.objects[0].tension, 0.6);
  assert.equal(parsed.objects[1].angle, 30);
});

test("the fill schema accepts gradients and rejects a bad one", async (t) => {
  const props = tool("canvas_draw").input.properties.shapes.items.properties;
  assert.ok(Array.isArray(props.fill.oneOf), "fill is a union of a colour and a gradient");
  assert.equal(props.fill.oneOf[0].type, "string");
  const gradient = props.fill.oneOf.find((entry) => entry.type === "object");
  assert.deepEqual(gradient.properties.type.enum, ["linear", "radial"]);
  assert.equal(gradient.properties.stops.minItems, 2);
  assert.equal(props.feather.type, "number");
  assert.deepEqual(props.blend.enum, ["normal", "multiply", "screen", "overlay"]);

  await freshHome(t);
  await tool("canvas_draw").execute(
    {
      canvas: "glaze",
      width: 60,
      height: 40,
      shapes: [
        { kind: "rect", x: 0, y: 0, w: 30, h: 40, fill: { type: "linear", from: [0, 0], to: [30, 0], stops: [[0, "#000000"], [1, "#ffffff"]] } },
        {
          kind: "ellipse",
          cx: 45,
          cy: 20,
          rx: 12,
          ry: 12,
          fill: { type: "radial", center: [45, 20], radius: 12, stops: [[0, "#ffffff"], [1, "#000000"]] },
          feather: 3,
          blend: "multiply",
        },
      ],
    },
    {},
  );
  const parsed = JSON.parse((await tool("canvas_read").execute({ canvas: "glaze", format: "json" }, {})).output);
  assert.equal(parsed.objects[0].fill.type, "linear");
  assert.equal(parsed.objects[1].fill.rx, 12);
  assert.equal(parsed.objects[1].feather, 3);
  assert.equal(parsed.objects[1].blend, "multiply");
  await assert.rejects(
    () =>
      tool("canvas_draw").execute(
        {
          canvas: "glaze",
          shapes: [{ kind: "rect", x: 0, y: 0, w: 1, h: 1, fill: { type: "spiral", stops: [[0, "#000000"], [1, "#ffffff"]] } }],
        },
        {},
      ),
    /bad_fill/,
  );
});
