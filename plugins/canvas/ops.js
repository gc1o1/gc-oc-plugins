// canvas/ops.js — the canvas operations themselves, independent of how they
// are reached (model tool, CLI, tests). Each op returns { ok, text, data } so
// callers can either show `text` to a human/model or consume `data`.

import { mkdir, stat, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import {
  addShapes,
  analyze,
  clearScene,
  contentBounds,
  deleteObjects,
  describeObject,
  emptyScene,
  moveObjects,
  objectBBox,
  resolveColor,
  sanitizeName,
} from "./scene.js";
import { renderAscii, asciiPreview, inspectPoint, inspectRegion } from "./ascii.js";
import { renderScene, encodePng } from "./raster.js";
import { probeImage } from "./image.js";
import { withCanvas, pushHistory, undo, redo, listCanvases, deleteCanvas, canvasHome, exportDir, scenePath } from "./store.js";
import { normalizeExportDir } from "./export-path.js";
import { resolvePublishDir, writeSettings } from "./settings.js";
import { installFile } from "./publish.js";

const HINT_SHOW = "call canvas_show to publish a PNG to the visual channel";
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp"]);

function fail(kind, message) {
  throw new Error(`${kind}: ${message}`);
}

function asList(value) {
  if (value == null) return [];
  if (Array.isArray(value)) return value.map(String);
  return String(value)
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function canvasLine(scene) {
  return `canvas "${scene.name}" ${scene.width}x${scene.height}px, ${scene.objects.length} object${scene.objects.length === 1 ? "" : "s"}`;
}

const IMAGE_KINDS = new Set(["image", "img", "picture", "photo"]);

// Fill in image geometry before validation: omitted dimensions come from the
// file itself, scaled down to fit the canvas when both are omitted.
function prepareImages(shapes, canvasWidth, canvasHeight) {
  return shapes.map((shape) => {
    const kind = String(shape?.kind ?? "").toLowerCase();
    if (!IMAGE_KINDS.has(kind)) return shape;
    const src = shape.src ?? shape.path ?? shape.file;
    if (!src) return shape;
    let probe;
    try {
      probe = probeImage(String(src));
    } catch (err) {
      fail("bad_argument", `cannot read image "${src}": ${err.message}`);
    }
    let w = Number(shape.w) > 0 ? Number(shape.w) : null;
    let h = Number(shape.h) > 0 ? Number(shape.h) : null;
    if (w == null && h == null) {
      const scale = Math.min(1, canvasWidth / probe.width, canvasHeight / probe.height);
      w = Math.max(1, Math.round(probe.width * scale));
      h = Math.max(1, Math.round(probe.height * scale));
    } else if (w == null) {
      w = Math.max(1, Math.round((h * probe.width) / probe.height));
    } else if (h == null) {
      h = Math.max(1, Math.round((w * probe.height) / probe.width));
    }
    return { ...shape, src: String(src), w, h };
  });
}

export async function drawOp(opts = {}) {
  const name = sanitizeName(opts.canvas ?? opts.name ?? "main");
  const shapes = Array.isArray(opts.shapes) ? opts.shapes : [];
  if (!shapes.length) fail("bad_argument", "canvas_draw needs a non-empty `shapes` array");
  let added = [];
  let warnings = [];
  let scene = null;

  await withCanvas(name, (record) => {
    const live = record.scene;
    if (opts.clear) {
      pushHistory(record);
      const fresh = emptyScene({
        name,
        width: opts.width ?? live.width,
        height: opts.height ?? live.height,
        background: opts.background ?? live.background,
      });
      Object.assign(live, fresh);
    } else {
      if (opts.width != null || opts.height != null) {
        pushHistory(record);
        live.width = Math.max(16, Math.round(Number(opts.width ?? live.width)));
        live.height = Math.max(16, Math.round(Number(opts.height ?? live.height)));
      }
      if (opts.background != null) {
        pushHistory(record);
        live.background = resolveColor(opts.background, live.background);
      }
    }
    pushHistory(record);
    added = addShapes(live, prepareImages(shapes, live.width, live.height), { replace: Boolean(opts.replace) });
    warnings = analyze(live);
    scene = JSON.parse(JSON.stringify(live));
  });

  const lines = [`Drew ${added.length} shape${added.length === 1 ? "" : "s"} on ${canvasLine(scene)}.`];
  lines.push(`ids: ${added.map((o) => o.id).join(", ")}`);
  if (opts.preview !== false) lines.push("", asciiPreview(scene));
  if (warnings.length) lines.push("", ...warnings.map((w) => `! ${w}`));
  lines.push("", `hint: ${HINT_SHOW}, or canvas_read for the full labelled grid.`);
  return { ok: true, text: lines.join("\n"), data: { canvas: name, scene, added, warnings } };
}

export async function edit(opts = {}) {
  const name = sanitizeName(opts.canvas ?? opts.name ?? "main");
  const action = String(opts.action ?? "").toLowerCase();
  const ids = asList(opts.ids ?? opts.id);

  const result = await withCanvas(
    name,
    (record) => {
      const { scene } = record;
      if (action === "delete") {
        if (!ids.length) fail("bad_argument", "delete needs `ids`");
        const known = new Set(scene.objects.map((o) => o.id));
        const missing = ids.filter((id) => !known.has(id));
        pushHistory(record);
        const removed = deleteObjects(scene, ids);
        return { message: `Deleted ${removed} object${removed === 1 ? "" : "s"} from "${name}".`, missing, scene };
      }
      if (action === "move") {
        if (!ids.length) fail("bad_argument", "move needs `ids`");
        const dx = Number(opts.dx ?? 0);
        const dy = Number(opts.dy ?? 0);
        if (!Number.isFinite(dx) || !Number.isFinite(dy)) fail("bad_argument", "dx/dy must be numbers");
        const known = new Set(scene.objects.map((o) => o.id));
        const missing = ids.filter((id) => !known.has(id));
        pushHistory(record);
        const moved = moveObjects(scene, ids, dx, dy);
        return { message: `Moved ${moved} object${moved === 1 ? "" : "s"} by (${dx},${dy}).`, missing, scene };
      }
      if (action === "clear") {
        pushHistory(record);
        const removed = clearScene(scene);
        return { message: `Cleared ${removed} object${removed === 1 ? "" : "s"} from "${name}".`, missing: [], scene };
      }
      if (action === "resize") {
        const width = Math.max(16, Math.round(Number(opts.width)));
        const height = Math.max(16, Math.round(Number(opts.height)));
        if (!Number.isFinite(width) || !Number.isFinite(height)) fail("bad_argument", "resize needs numeric width and height");
        pushHistory(record);
        scene.width = width;
        scene.height = height;
        if (opts.background != null) scene.background = resolveColor(opts.background, scene.background);
        return { message: `Resized "${name}" to ${width}x${height}px.`, missing: [], scene };
      }
      if (action === "background") {
        if (opts.background == null) fail("bad_argument", "background needs a colour");
        pushHistory(record);
        scene.background = resolveColor(opts.background, scene.background);
        return { message: `Background of "${name}" is now ${scene.background}.`, missing: [], scene };
      }
      if (action === "undo") {
        const ok = undo(record);
        return {
          message: ok ? `Undid the last change on "${name}" (${scene.objects.length} objects now).` : "Nothing to undo.",
          missing: [],
          scene,
        };
      }
      if (action === "redo") {
        const ok = redo(record);
        return {
          message: ok ? `Redid the last change on "${name}" (${scene.objects.length} objects now).` : "Nothing to redo.",
          missing: [],
          scene,
        };
      }
      if (action === "list") {
        return { message: canvasLine(scene), missing: [], scene, listOnly: true };
      }
      fail("bad_argument", `unknown action ${JSON.stringify(opts.action)} (use delete, move, clear, resize, background, undo, redo, list)`);
      return null;
    },
    { create: action === "list" || action === "undo" || action === "redo" ? false : true },
  );

  if (result?.missing === true) fail("not_found", `no canvas named "${name}"`);
  const lines = [result.message];
  if (result.missing?.length) lines.push(`! unknown id(s): ${result.missing.join(", ")} (canvas_read --objects lists the real ids)`);
  lines.push("", asciiPreview(result.scene));
  const warnings = result.listOnly ? [] : analyze(result.scene);
  if (warnings.length) lines.push("", ...warnings.map((w) => `! ${w}`));
  return { ok: true, text: lines.join("\n"), data: { canvas: name, scene: result.scene } };
}

export async function read(opts = {}) {
  const name = sanitizeName(opts.canvas ?? opts.name ?? "main");
  const scene = await withCanvas(name, (record) => JSON.parse(JSON.stringify(record.scene)), { create: false });
  if (scene?.missing) fail("not_found", `no canvas named "${name}" (draw something first)`);

  if (String(opts.format ?? "").toLowerCase() === "json") {
    return {
      ok: true,
      text: JSON.stringify(
        {
          name: scene.name,
          width: scene.width,
          height: scene.height,
          background: scene.background,
          bounds: contentBounds(scene),
          objects: scene.objects,
        },
        null,
        2,
      ),
      data: { scene },
    };
  }

  const sections = [];
  if (opts.point && Number.isFinite(Number(opts.point.x ?? opts.point[0])) && Number.isFinite(Number(opts.point.y ?? opts.point[1]))) {
    const x = Number(opts.point.x ?? opts.point[0]);
    const y = Number(opts.point.y ?? opts.point[1]);
    const hit = inspectPoint(scene, x, y, { tolerance: Number(opts.tolerance ?? 0) });
    sections.push(`point (${x},${y}): ${hit.hits.length ? hit.hits.map((h) => `${h.id} ${h.kind}`).join(" above ") : "nothing"}`);
  }
  if (opts.region && Number.isFinite(Number(opts.region.x))) {
    const region = opts.region;
    sections.push(
      inspectRegion(scene, Number(region.x), Number(region.y), Number(region.w), Number(region.h))
        .map((r) => `${r.id} ${r.kind} overlap ${Math.round(r.overlap)}px2`)
        .join("\n"),
    );
  }

  const ascii = renderAscii(scene, {
    cell: opts.cell,
    maxCols: opts.maxCols,
    maxRows: opts.maxRows,
    mode: opts.mode,
    ruler: opts.ruler,
    legend: opts.legend,
    warnings: opts.warnings,
    region: opts.region,
  });
  return { ok: true, text: [ascii, ...sections].filter(Boolean).join("\n\n"), data: { scene } };
}

export function stamp() {
  if (process.env.CANVAS_STAMP) return process.env.CANVAS_STAMP;
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}_${p(d.getMinutes())}_${p(d.getSeconds())}`;
}

export async function show(opts = {}) {
  const name = sanitizeName(opts.canvas ?? opts.name ?? "main");
  const scene = await withCanvas(name, (record) => JSON.parse(JSON.stringify(record.scene)), { create: false });
  if (scene?.missing) fail("not_found", `no canvas named "${name}" (draw something first)`);

  const raster = renderScene(scene, { supersample: opts.supersample });
  const png = encodePng(raster);
  const dir = exportDir();
  await mkdir(dir, { recursive: true });
  const stampValue = stamp();
  const file = join(dir, `${name}-${stampValue.replace(/[: ]/g, "_")}.png`);
  await writeFile(file, png);

  let installed = null;
  let note = "";
  const target = await resolvePublishDir();
  if (!target.dir) {
    note = "no publish directory set; ask the user for a folder they can open, then call canvas_publish_dir with it (the choice is remembered). PNG exported locally";
  } else {
    try {
      installed = await installFile(file, target.dir, opts.filename ?? name, stampValue);
    } catch (error) {
      note = `could not publish to ${target.dir} (${error?.message ?? error}); PNG exported locally`;
    }
  }

  const lines = [
    `Rendered "${name}" to PNG (${raster.width}x${raster.height}, ${png.length} bytes).`,
    `export: ${file}`,
  ];
  if (installed) lines.push(`published: ${installed}`);
  if (note) lines.push(`! ${note}`);
  if (raster.warnings?.length) lines.push(...raster.warnings.map((warning) => `! ${warning}`));
  if (opts.preview !== false) lines.push("", asciiPreview(scene), "", `hint: readback above is enough to verify the layout without looking at the PNG.`);
  return {
    ok: true,
    text: lines.join("\n"),
    data: { canvas: name, file, installed, publishDir: target.dir || null, scene, bytes: png.length, warnings: raster.warnings ?? [] },
  };
}

// Publish an image that already exists (matplotlib output, a screenshot, ...).
export async function publish(opts = {}) {
  const input = String(opts.file ?? "").trim();
  if (!input) fail("bad_argument", "publish needs a file path");

  const file = normalizeExportDir(input);
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) fail("not_found", `no file at ${file}`);

  const extension = extname(file).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(extension)) {
    fail("bad_argument", `not an image file (${extension || "no extension"}); expected ${[...IMAGE_EXTENSIONS].join(", ")}`);
  }

  const target = await resolvePublishDir();
  if (!target.dir) {
    fail("no_publish_dir", "no publish directory set; ask the user for a folder they can open, then call canvas_publish_dir with it (the choice is remembered)");
  }

  let installed;
  try {
    installed = await installFile(file, target.dir, opts.name ?? basename(file, extension), stamp());
  } catch (error) {
    fail("publish_failed", `could not publish to ${target.dir}: ${error?.message ?? error}`);
  }

  const source = target.source === "env" ? " (directory from CANVAS_PUBLISH_DIR)" : "";
  return {
    ok: true,
    text: `Published ${basename(file)} as ${installed}${source}.`,
    data: { source: file, installed, dir: target.dir },
  };
}

// canvas_publish_dir reports, sets or clears the remembered directory.
export async function publishDirOp(opts = {}) {
  const fromEnv = normalizeExportDir(process.env.CANVAS_PUBLISH_DIR);

  if (opts.clear) {
    await writeSettings({ publishDir: "" });
    const note = fromEnv ? ` CANVAS_PUBLISH_DIR is still set to ${fromEnv}.` : "";
    return {
      ok: true,
      text: `Forgot the publish directory.${note}`,
      data: { publishDir: fromEnv, source: fromEnv ? "env" : "none" },
    };
  }

  const input = String(opts.dir ?? "").trim();
  if (!input) {
    const current = await resolvePublishDir();
    const text = current.dir
      ? `Canvas images publish to ${current.dir}${current.source === "env" ? " (from CANVAS_PUBLISH_DIR)" : ""}.`
      : "No publish directory is set. Ask the user for a folder they can open, then call canvas_publish_dir with that path; the choice is remembered.";
    return { ok: true, text, data: { publishDir: current.dir, source: current.source } };
  }

  const dir = normalizeExportDir(input);
  if (!dir) fail("bad_argument", "publish directory is empty");
  try {
    await mkdir(dir, { recursive: true });
  } catch (error) {
    fail("publish_dir_failed", `cannot create ${dir}: ${error?.message ?? error}`);
  }
  await writeSettings({ publishDir: dir });

  const note = fromEnv ? ` Note: CANVAS_PUBLISH_DIR is set to ${fromEnv} and overrides this setting.` : "";
  return {
    ok: true,
    text: `Canvas images will publish to ${dir} (remembered).${note}`,
    data: { publishDir: dir, source: fromEnv ? "env" : "settings" },
  };
}

export async function list() {
  const canvases = await listCanvases();
  if (!canvases.length) {
    return { ok: true, text: `No canvases yet under ${canvasHome()}.`, data: { canvases } };
  }
  const rows = canvases.map((c) => {
    if (c.corrupt) return `${c.name}  (unreadable)`;
    return `${c.name}  ${c.width}x${c.height}  ${c.objects} objects  ${c.updatedAt}`;
  });
  return { ok: true, text: [`Canvases under ${canvasHome()}:`, ...rows].join("\n"), data: { canvases } };
}

export async function remove(opts = {}) {
  const name = sanitizeName(opts.canvas ?? opts.name ?? "main");
  const existed = await deleteCanvas(name);
  return {
    ok: true,
    text: existed ? `Deleted canvas "${name}".` : `No canvas named "${name}".`,
    data: { name, existed },
  };
}

export { canvasHome, exportDir, scenePath, objectBBox, describeObject };
