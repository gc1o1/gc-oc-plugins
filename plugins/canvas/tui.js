// canvas/tui.js — TUI half of the canvas plugin. A `/canvas` command opens a
// session panel that draws the saved scene with OpenTUI's <image> element
// (kitty graphics or sixel when the terminal supports it) and can toggle to a
// full-panel coloured block view rendered as text. The panel polls the
// scene file, so a drawing appears as the agent draws it; no external viewer is
// required. Zooming crops the in-memory raster and scales that crop to the
// panel, so +/- and the arrow keys work in both the image and block views.
// `x` exports the full canvas to a directory the user chooses once, remembered
// across restarts. The header carries a clickable "delete canvas" button; `d`
// does the same from the keyboard, and both ask for confirmation first. In the
// canvas list, `d`/space only mark rows and `x` expunges every mark behind one
// confirmation.

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Plugin } from "@opencode/plugin/tui";
import { jsx } from "@opentui/solid/jsx-runtime";
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { fittedBlockRows } from "./blocks.js";
import { exportFileName, normalizeExportDir } from "./export-path.js";
import { clearMarks, isMarked, markedNames, markedSummary, pruneMarks, toggleMark } from "./marks.js";
import { drawOp, edit, stamp } from "./ops.js";
import { encodePng, paintObjectInto, renderScene, sceneAppendOnly } from "./raster.js";
import { normalizeScene } from "./scene.js";
import { readSettings, writeSettings } from "./settings.js";
import { extendStroke, fittedRect, mapPoint, paintShape, shapeFromDrag, textShapeAt } from "./sketch.js";
import { createCanvas, deleteCanvas, listCanvases, scenePath } from "./store.js";
import { clampCenter, cropForView, viewRect, ZOOM_LEVELS } from "./view.js";

// Session-panel selection name (shared value, plugin-prefixed — see the
// session.panel docs).
const PANEL_NAME = "canvas.view";
const POLL_MS = 1000;
const LIST_MS = 5000;
// Drawing tools. Pen stays freehand and is persisted as a polyline; the other
// tools turn a drag into one semantic scene shape, so canvas_read can name it.
const DRAW_TOOLS = [
  { id: "pen", key: "1", label: "pen" },
  { id: "line", key: "2", label: "line" },
  { id: "arrow", key: "3", label: "arrow" },
  { id: "rect", key: "4", label: "rect" },
  { id: "circle", key: "5", label: "circle" },
  { id: "ellipse", key: "6", label: "ellipse" },
  { id: "text", key: "7", label: "text" },
];
// Eight high-contrast colours. Black is the default: most drawings start on the
// white canvas, where a black outline reads best in both views and in ASCII.
const DRAW_COLORS = [
  { name: "black", hex: "#1f2328" },
  { name: "red", hex: "#e5484d" },
  { name: "orange", hex: "#d29922" },
  { name: "green", hex: "#2da44e" },
  { name: "blue", hex: "#1f6feb" },
  { name: "purple", hex: "#8250df" },
  { name: "gray", hex: "#7f7f7f" },
  { name: "white", hex: "#ffffff" },
];
const DRAW_WIDTHS = [1, 2, 3, 5, 8];
const TEXT_SCALES = [1, 2, 3, 4, 6, 8];
const DEFAULT_WIDTH = 3;
const PREVIEW_MS = 90;

// Manual JSX helper (timeline/ctxbar idiom): function props become getters, so
// Solid tracks signals passed as renderable options such as `style`.
function h(type, props, ...children) {
  const p = {};
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      // "ref" must stay a plain prop: the runtime calls it with the new
      // renderable (getter-wrapping would invoke it with no args).
      if (typeof value === "function" && !key.startsWith("on") && key !== "children" && key !== "ref") {
        Object.defineProperty(p, key, { get: value, enumerable: true, configurable: true });
      } else {
        p[key] = value;
      }
    }
  }
  if (children.length >= 1) p.children = children.length === 1 ? children[0] : children;
  return jsx(type, p);
}

function safe(fn) {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

function zoomLabel(value) {
  return Number.isInteger(value) ? `${value}x` : `${value.toFixed(1)}x`;
}

export default Plugin.define({
  id: "canvas",
  async setup(context) {
    if (context.options?.enabled === false) return;

    const cleanups = [];

    // A full-screen session panel gets no usable width/height props from the
    // host (the panel store only carries a width for split panels, and there is
    // no height at all). Follow the terminal instead. useTerminalDimensions is
    // exported by one of the OpenTUI runtime modules and is reactive.
    let useTerminalDimensions = null;
    for (const spec of ["@opentui/solid", "@opentui/core"]) {
      try {
        const mod = await import(spec);
        if (typeof mod.useTerminalDimensions === "function") {
          useTerminalDimensions = mod.useTerminalDimensions;
          break;
        }
      } catch {
        // Try the next runtime module.
      }
    }

    // Escape closes the canvas even while the chat prompt owns the keyboard.
    // Plugin keymap layers only run while a plugin surface has focus, so a
    // global keyInput listener is used: it runs before renderable handlers and
    // can consume the key. Intercept only while our panel is open and none of
    // our dialogs is up, so overlays keep their own Escape.
    let canvasOpen = false;
    let canvasDismiss = null;
    let canvasDialogOpen = () => false;
    {
      const keyInput = safe(() => context.renderer?.keyInput);
      const onKey = (event) => {
        if (!canvasOpen || event?.name !== "escape") return;
        if (safe(canvasDialogOpen) === true) return;
        event.preventDefault?.();
        event.stopPropagation?.();
        const close = canvasDismiss;
        if (typeof close === "function") safe(close);
      };
      if (keyInput && typeof keyInput.on === "function") {
        keyInput.on("keypress", onKey);
        cleanups.push(() => safe(() => keyInput.off?.("keypress", onKey)));
      }
    }

    // The publish directory is user-chosen and remembered across sessions. It
    // is the same setting canvas_show and canvas_publish use, and no default
    // path is baked into the plugin.

    const CanvasPanel = (props) => {
      const panel = props.panel;
      const theme = () => context.theme;
      const muted = () => theme().text?.muted ?? theme().text?.base ?? "#888888";
      const accent = () => theme().hue?.accent?.[200] ?? theme().text?.base ?? "#ffffff";
      const danger = () => theme().text?.feedback?.error?.base ?? theme().hue?.red?.[200] ?? "#ff5555";
      const base = () => theme().text?.base ?? "#ffffff";
      // A fullscreen panel has no useful width/height props, so size the view
      // from the terminal itself. dims() is reactive and updates on resize.
      const dims = typeof useTerminalDimensions === "function" ? useTerminalDimensions() : null;
      const termWidth = () => {
        const d = Number(safe(() => (typeof dims === "function" ? dims() : dims)?.width));
        if (Number.isFinite(d) && d > 0) return d;
        const rw = Number(safe(() => context.renderer?.width));
        return Number.isFinite(rw) && rw > 0 ? rw : 0;
      };
      const termHeight = () => {
        const d = Number(safe(() => (typeof dims === "function" ? dims() : dims)?.height));
        if (Number.isFinite(d) && d > 0) return d;
        const rh = Number(safe(() => context.renderer?.height));
        return Number.isFinite(rh) && rh > 0 ? rh : 0;
      };
      const width = () => {
        const w = termWidth();
        return w ? Math.max(20, w - 4) : Math.max(20, (Number(panel.width) || 100) - 4);
      };
      const height = () => {
        const h = termHeight();
        // Leave the bottom status row alone; +6 is the root's padding and
        // header/rule/hint chrome.
        return h ? Math.max(6, h - 1 - 6) : Math.max(6, (Number(panel.height) || 30) - 6);
      };
      // `focused` may be a value or an accessor, depending on the host build.
      const focused = () => (typeof panel.focused === "function" ? panel.focused() : panel.focused) !== false;
      // The canvas has a single full-screen presentation; there is no side
      // view. Escape and the header [ x ] both close the panel.
      const closePanel = () => {
        if (closing()) return;
        // Marks are ephemeral list state; a closed panel must not keep them.
        setMarked(clearMarks());
        // Paint the panel blank first, then close the outer panel store. The
        // sidebar that replaces the panel paints no background, so without the
        // blank the old canvas cells would stay on screen.
        setClosing(true);
        setTimeout(() => {
          safe(() => context.ui?.panel?.close?.());
          setTimeout(() => {
            if (!disposed) setClosing(false);
          }, 1000);
        }, 100);
      };
      const dismiss = () => {
        closePanel();
      };
      const leadHint = () => "esc close \u00b7 ";

      const [name, setName] = createSignal(
        typeof context.options?.canvas === "string" && context.options.canvas ? context.options.canvas : "main",
      );
      const [canvases, setCanvases] = createSignal([]);
      const [scene, setScene] = createSignal(null);
      const [raster, setRaster] = createSignal(null);
      const [fullPng, setFullPng] = createSignal(null);
      const [zoom, setZoom] = createSignal(1);
      const [pan, setPan] = createSignal({ x: 0.5, y: 0.5 });
      const [mode, setMode] = createSignal("image");
      const [status, setStatus] = createSignal("");
      const [error, setError] = createSignal("");
      const [dialogOpen, setDialogOpen] = createSignal(false);
      const [closing, setClosing] = createSignal(false);
      // The panel opens on the canvas list. Rendering the current canvas at
      // mount is the expensive part of starting up, and the list is the
      // natural entry point: nothing is loaded until a row is opened.
      const [listOpen, setListOpen] = createSignal(true);
      const [listIndex, setListIndex] = createSignal(0);
      const [listOffset, setListOffset] = createSignal(0);
      // Canvases ticked for bulk deletion. Pure view state: marks never reach
      // disk, are pruned against the live list and cleared when it closes.
      const [marked, setMarked] = createSignal(new Set());
      // Expose the backing-out action to the global Escape listener in setup.
      canvasDismiss = dismiss;
      canvasDialogOpen = () => dialogOpen() || listOpen();
      onCleanup(() => {
        if (canvasDismiss === dismiss) canvasDismiss = null;
        canvasDialogOpen = () => false;
      });
      const [drawMode, setDrawMode] = createSignal(false);
      const [drawTool, setDrawTool] = createSignal("pen");
      const [drawColor, setDrawColor] = createSignal(DRAW_COLORS[0].hex);
      const [drawWidth, setDrawWidth] = createSignal(DEFAULT_WIDTH);
      const [textScale, setTextScale] = createSignal(2);
      const [draft, setDraft] = createSignal(null);

      // The block view fills the whole panel. panel.width/height are reactive
      // host props; the outer frame uses them directly and reserves exactly the
      // header, two rules, hint and padding, so the content box is left with
      // width() x height() cells. The grid follows that space instead of
      // measuring the content box, whose height would otherwise be driven by
      // the number of text rows it already contains.
      // The toolbar is only present while drawing, so it takes its two rows
      // from the content area instead of growing the panel: the grid tracks the
      // real content height and pictureRect keeps mapping the mouse correctly.
      const toolbarRows = () => (!listOpen() && drawMode() ? 2 : 0);
      const rows = () => Math.max(4, height() - toolbarRows());

      let disposed = false;
      // The startup list seats its cursor once, when the first listing lands.
      let listSeeded = false;
      let measureTimer = null;
      let content;
      let imageEl;
      let drawing = false;
      let saving = false;
      let stroke = [];
      let dragFrom = null;
      let previewAt = 0;
      const [grid, setGrid] = createSignal({ cols: 100, rows: 20 });
      createEffect(() => {
        const cols = width();
        const rowCount = rows();
        setGrid((old) => (old.cols === cols && old.rows === rowCount ? old : { cols, rows: rowCount }));
      });
      // While the mouse is down, show the pending stroke or shape immediately on
      // top of the normal raster. This is never written to disk; the committed
      // object is a scene shape rendered by raster.js. A freehand preview is
      // painted incrementally into one cached copy: repainting thousands of
      // points from scratch on every preview makes long strokes quadratic.
      let previewCache = null;
      const display = createMemo(() => {
        const image = raster();
        const shape = draft();
        if (!image || !shape) {
          previewCache = null;
          return image;
        }
        if (shape.kind !== "polyline" || !Array.isArray(shape.points)) {
          previewCache = null;
          return paintShape(image, shape);
        }
        const color = shape.color ?? "#1f2328";
        const width = shape.width ?? 3;
        const opacity = shape.opacity ?? 1;
        const points = shape.points;
        const styleKey = `${color}|${width}|${opacity}`;
        const cache = previewCache;
        if (cache && cache.base === image && cache.styleKey === styleKey && points.length >= cache.painted) {
          if (points.length > cache.painted) {
            extendStroke(cache.image, points, color, width, opacity, cache.painted);
            cache.painted = points.length;
          }
          // A fresh wrapper lets the memo propagate even though the preview
          // pixels live in the same buffer.
          return { width: cache.image.width, height: cache.image.height, data: cache.image.data };
        }
        const painted = { width: image.width, height: image.height, data: new Uint8Array(image.data) };
        extendStroke(painted, points, color, width, opacity, 0);
        previewCache = { base: image, styleKey, painted: points.length, image: painted };
        return painted;
      });
      // The block grid is fitted to the picture instead of stretched across
      // the whole content box: terminal cells are about twice as tall as they
      // are wide, so a wide canvas would otherwise appear too tall.
      const blockView = createMemo(() => {
        const image = display();
        if (!image) return { rows: [], fit: null };
        try {
          return fittedBlockRows(cropForView(image, zoom(), pan()), grid().cols, grid().rows);
        } catch {
          return fittedBlockRows(image, grid().cols, grid().rows);
        }
      });
      const blocks = () => blockView().rows;
      // Re-encode only the visible crop. At 1x the original full-scene PNG is
      // reused as-is unless a live stroke is being previewed.
      const png = createMemo(() => {
        const image = display();
        if (!image) return null;
        if (zoom() === 1 && !draft()) return fullPng();
        try {
          return encodePng(cropForView(image, zoom(), pan()), { level: 3 });
        } catch {
          return fullPng();
        }
      });

      let lastKey = "";
      let loadedName = "";
      let forceFull = false;

      // Drawing a shape only appends an object. Copying the cached raster and
      // painting that object is much cheaper than re-rendering a canvas that
      // contains a large image (about 1 s at 1920x1080 with supersampling 2).
      function appendRaster(base, previous, next) {
        if (!base || base.width !== next.width || base.height !== next.height) {
          return renderScene(next, { supersample: 2 });
        }
        const image = {
          width: base.width,
          height: base.height,
          data: new Uint8Array(base.data),
          warnings: [],
        };
        const start = Array.isArray(previous?.objects) ? previous.objects.length : 0;
        const objects = Array.isArray(next.objects) ? next.objects : [];
        for (let i = start; i < objects.length; i += 1) {
          const problem = paintObjectInto(image.data, image.width, image.height, objects[i], { supersample: 2 });
          if (problem) image.warnings.push(problem);
        }
        return image;
      }

      async function fetchList() {
        try {
          const rows = await listCanvases();
          // Newest first: cycling starts at the canvas that changed last.
          rows.sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")));
          if (disposed) return;
          setCanvases(rows);
          // A canvas deleted elsewhere must not stay marked for expunge.
          setMarked((current) => pruneMarks(current, rows));
          // First run: if the configured/initial canvas does not exist, fall
          // back to the newest one instead of showing an empty panel.
          // Never auto-load a canvas behind the list: the row the user opens is
          // the only thing that starts a render at startup.
          if (!listOpen() && !scene() && rows.length && !rows.some((row) => row.name === name())) {
            switchTo(rows[0].name, false);
          }
          // Seat the cursor on the current canvas (or the first row) the first
          // time the list is populated, so the first paint has a valid index.
          if (listOpen() && !listSeeded) {
            listSeeded = true;
            const index = rows.findIndex((row) => row.name === name());
            const selected = index >= 0 ? index : 0;
            setListIndex(selected);
            const page = listPage();
            setListOffset(Math.max(0, Math.min(selected, Math.max(0, rows.length - page))));
          }
        } catch (err) {
          if (!disposed) setError(String(err?.message ?? err));
        }
      }

      async function load() {
        const current = name();
        try {
          const raw = await readFile(scenePath(current), "utf8");
          const next = normalizeScene(JSON.parse(raw));
          if (disposed || name() !== current) return;
          const previousScene = scene();
          const previousRaster = raster();
          const canAppend = Boolean(
            !forceFull && previousRaster && previousScene && loadedName === current && sceneAppendOnly(previousScene, next),
          );
          const image = canAppend
            ? appendRaster(previousRaster, previousScene, next)
            : renderScene(next, { supersample: 2 });
          setScene(next);
          setRaster(image);
          setFullPng(encodePng(image, { level: 3 }));
          setPan((center) => clampCenter(next, zoom(), center));
          setError("");
          loadedName = current;
          forceFull = false;
        } catch (err) {
          if (disposed) return;
          loadedName = "";
          forceFull = false;
          setScene(null);
          setRaster(null);
          setFullPng(null);
          setZoom(1);
          setPan({ x: 0.5, y: 0.5 });
          setError(err?.code === "ENOENT" ? `no canvas "${current}" yet` : String(err?.message ?? err));
        }
      }

      async function tick() {
        // While the list is on screen nothing is loaded or painted: opening a
        // row is what triggers the first render.
        if (listOpen()) return;
        const current = name();
        let key;
        try {
          const info = await stat(scenePath(current));
          key = `${current}:${info.mtimeMs}:${info.size}`;
        } catch {
          key = `${current}:missing`;
        }
        if (key === lastKey) return;
        lastKey = key;
        await load();
      }

      function switchTo(next, announce = true) {
        if (!next || next === name()) return;
        setName(next);
        lastKey = "";
        loadedName = "";
        drawing = false;
        stroke = [];
        dragFrom = null;
        setDraft(null);
        setZoom(1);
        setPan({ x: 0.5, y: 0.5 });
        setStatus(announce ? `switched to ${next}` : "");
        void tick();
      }

      function cycle(delta) {
        const rows = canvases();
        if (!rows.length) return;
        const index = rows.findIndex((row) => row.name === name());
        switchTo(rows[(index + delta + rows.length) % rows.length].name);
      }

      // The list replaces the canvas content but stays inside the same
      // full-screen panel. Only whole rows are shown, and the window follows
      // the selection as it moves past either edge.
      function listPage() {
        return Math.max(1, rows() - 1);
      }

      function listWindow() {
        const all = canvases();
        const page = listPage();
        const selected = Math.max(0, Math.min(listIndex(), Math.max(0, all.length - 1)));
        let start = listOffset();
        if (selected < start) start = selected;
        if (selected >= start + page) start = selected - page + 1;
        start = Math.max(0, Math.min(start, Math.max(0, all.length - page)));
        return { rows: all.slice(start, start + page), start, page };
      }

      function selectListIndex(next) {
        const all = canvases();
        if (!all.length) return;
        const index = Math.max(0, Math.min(all.length - 1, Number(next) || 0));
        setListIndex(index);
        const page = listPage();
        let start = listOffset();
        if (index < start) start = index;
        if (index >= start + page) start = index - page + 1;
        setListOffset(Math.max(0, Math.min(start, Math.max(0, all.length - page))));
      }

      function moveList(delta) {
        selectListIndex(listIndex() + delta);
      }

      function wheelList(event) {
        const dir = event?.scroll?.direction
          ?? (event?.button === 4 ? "up" : event?.button === 5 ? "down" : null);
        if (dir !== "up" && dir !== "down") return;
        event?.preventDefault?.();
        event?.stopPropagation?.();
        moveList(dir === "up" ? -3 : 3);
      }

      function closeList() {
        if (!listOpen()) return;
        setMarked(clearMarks());
        setListOpen(false);
        // Nothing has been rendered yet: leaving the list closes the panel
        // instead of painting a canvas the user never asked for.
        if (!scene()) {
          dismiss();
          return;
        }
        void tick();
      }

      async function showList() {
        if (listOpen()) return;
        await fetchList();
        if (disposed || listOpen()) return;
        const all = canvases();
        const index = all.findIndex((row) => row.name === name());
        const selected = index >= 0 ? index : 0;
        setListIndex(selected);
        const page = listPage();
        setListOffset(Math.max(0, Math.min(selected, Math.max(0, all.length - page))));
        // A half-finished stroke would otherwise be committed after switching
        // out of the list.
        drawing = false;
        stroke = [];
        dragFrom = null;
        setDraft(null);
        setListOpen(true);
      }

      function toggleList() {
        if (listOpen()) closeList();
        else void showList();
      }

      function openSelectedCanvas() {
        const row = canvases()[listIndex()];
        if (!row) return;
        setMarked(clearMarks());
        setListOpen(false);
        if (row.name !== name()) switchTo(row.name);
      }

      // In the list, `d`/space only tick a row. Deletion is deferred to `x`,
      // which expunges the whole mark set behind one confirm dialog. Both keys
      // and their footer buttons share these helpers.
      function selectedMarked() {
        const row = canvases()[listIndex()];
        return Boolean(row) && isMarked(marked(), row.name);
      }

      function toggleMarkedRow() {
        const row = canvases()[listIndex()];
        if (!row) return;
        const wasMarked = isMarked(marked(), row.name);
        setMarked((current) => toggleMark(current, row.name));
        setStatus(wasMarked ? `unmarked ${row.name}` : `marked ${row.name}`);
      }

      function expungeLabel() {
        const count = marked().size;
        return count ? `[ delete ${count} ]` : "[ delete ]";
      }

      function zoomTo(next) {
        const current = scene();
        if (!current || next === zoom()) return;
        setZoom(next);
        setPan((center) => (next === 1 ? { x: 0.5, y: 0.5 } : clampCenter(current, next, center)));
      }

      function zoomIn() {
        const current = zoom();
        const next = ZOOM_LEVELS.find((level) => level > current);
        if (next != null) zoomTo(next);
      }

      function zoomOut() {
        const current = zoom();
        const next = [...ZOOM_LEVELS].reverse().find((level) => level < current);
        zoomTo(next ?? 1);
      }

      // The wheel zooms instead of scrolling; the canvas is the zoom surface.
      function wheelZoom(event) {
        if (listOpen()) return;
        const dir = event?.scroll?.direction
          ?? (event?.button === 4 ? "up" : event?.button === 5 ? "down" : null);
        if (dir !== "up" && dir !== "down") return;
        event?.preventDefault?.();
        event?.stopPropagation?.();
        if (dir === "up") zoomIn();
        else zoomOut();
      }

      // Arrows move by a tenth of the visible area, so panning feels the same
      // at every zoom level. clampCenter keeps the crop inside the scene.
      function panBy(dx, dy) {
        const current = scene();
        if (!current || zoom() === 1) return;
        setPan((center) =>
          clampCenter(current, zoom(), {
            x: center.x + dx * (0.1 / zoom()),
            y: center.y + dy * (0.1 / zoom()),
          }),
        );
      }

      let exportOpen = false;

      function openExportDialog(initial) {
        const dialog = safe(() => context.ui.dialog);
        if (typeof dialog?.show === "function") {
          return new Promise((resolvePromise) => {
            let settled = false;
            let editor;
            let shadow = initial ?? "";

            const finish = (value) => {
              if (settled) return;
              settled = true;
              exportOpen = false;
              resolvePromise(value);
              safe(() => dialog.clear());
              setDialogOpen(false);
            };
            const cancel = () => finish(undefined);
            const readText = () => {
              const live = safe(() => editor?.plainText);
              return typeof live === "string" ? live : shadow;
            };
            const save = () => finish(readText().trim());

            const View = () => {
              context.keymap.layer(() => ({
                mode: "global",
                priority: 20,
                commands: [
                  { id: "canvas.export.cancel", title: "Cancel export", bind: "escape", run: cancel },
                  { id: "canvas.export.save", title: "Save export path", bind: "enter", run: save },
                  { id: "canvas.export.save.return", title: "Save export path", bind: "return", run: save },
                ],
              }));

              return h(
                "box",
                { flexDirection: "column", gap: 1, width: 72 },
                h("text", { style: () => ({ fg: accent() }) }, `Export full canvas PNG`),
                h(
                  "text",
                  { style: () => ({ fg: muted() }) },
                  `${name()}  \u00b7  ${scene()?.width ?? 0}x${scene()?.height ?? 0}  \u00b7  directory:`,
                ),
                h("textarea", {
                  ref: (el) => {
                    editor = el;
                    queueMicrotask(() => {
                      if (!el || el.isDestroyed) return;
                      safe(() => {
                        if (el.plainText !== shadow) el.setText?.(shadow);
                        el.gotoLineEnd?.();
                        el.focus?.();
                      });
                    });
                  },
                  width: 68,
                  minHeight: 2,
                  maxHeight: 3,
                  wrapMode: "word",
                  focused: true,
                  focusable: true,
                  placeholder: "absolute path, or ~/some/directory",
                  keyBindings: [],
                  onContentChange: (value) => {
                    if (typeof value === "string") shadow = value;
                  },
                  onKeyDown: (key) => {
                    if (key?.name === "escape") cancel();
                  },
                }),
                h(
                  "text",
                  { style: () => ({ fg: muted() }) },
                  "Enter save \u00b7 Esc cancel \u00b7 ~ expands to home \u00b7 relative paths use the TUI working directory",
                ),
              );
            };

            exportOpen = true;
            setDialogOpen(true);
            try {
              dialog.show(() => h(View, {}), () => finish(undefined));
              safe(() => dialog.set?.({ size: "large", centered: true }));
            } catch {
              exportOpen = false;
              setDialogOpen(false);
              settled = true;
              resolvePromise(undefined);
            }
          });
        }

        if (typeof dialog?.prompt === "function") {
          setDialogOpen(true);
          try {
            return Promise.resolve(
              dialog.prompt({
                title: "Export full canvas PNG \u2014 directory",
                placeholder: initial || "absolute path, or ~/some/directory",
              }),
            ).finally(() => setDialogOpen(false));
          } catch {
            setDialogOpen(false);
            return Promise.resolve(undefined);
          }
        }

        context.ui.toast.show({
          title: "canvas",
          message: "dialog API unavailable \u2014 restart the TUI",
          variant: "error",
        });
        return Promise.resolve(undefined);
      }

      async function exportPng() {
        if (exportOpen) return;
        if (!scene() || !fullPng()) {
          context.ui.toast.show({ title: "canvas", message: "No canvas to export yet", variant: "warning" });
          return;
        }

        const remembered = (await readSettings()).publishDir;
        const answer = await openExportDialog(typeof remembered === "string" ? remembered : "");
        if (answer == null) return;

        const dir = normalizeExportDir(answer);
        if (!dir) {
          context.ui.toast.show({ title: "canvas", message: "No export directory set", variant: "warning" });
          return;
        }

        try {
          await mkdir(dir, { recursive: true });
          const file = join(dir, exportFileName(name(), stamp()));
          await writeFile(file, encodePng(raster(), { level: 9 }));
          setError("");
          setStatus(`exported ${file}`);
          context.ui.toast.show({
            title: "canvas exported",
            message: file,
            variant: "success",
            duration: 4000,
          });
          try {
            await writeSettings({ publishDir: dir });
          } catch (err) {
            setStatus(`exported ${file}  \u00b7  directory not saved: ${String(err?.message ?? err)}`);
          }
        } catch (err) {
          const message = String(err?.message ?? err);
          setError(`export failed: ${message}`);
          context.ui.toast.show({
            title: "canvas export failed",
            message,
            variant: "error",
            duration: 5000,
          });
        }
      }

      // Deleting is destructive and cannot be undone, so the current-canvas
      // button, `d` outside the list and the list's `x` all go through the
      // host's confirm dialog. The panel layer is unmounted while it is open
      // so its printable binds cannot steal keys.
      let deleteOpen = false;
      async function deleteNamed(target) {
        if (deleteOpen || !target) return false;
        const dialog = safe(() => context.ui.dialog);
        if (typeof dialog?.confirm !== "function") {
          context.ui.toast.show({
            title: "canvas",
            message: "confirm dialog API unavailable \u2014 restart the TUI",
            variant: "error",
          });
          return false;
        }

        // One guard covers the confirm, the removal and the refresh, and is
        // shared with expungeMarked, so the two deletion paths cannot overlap.
        // It is released on every exit path; a second trigger returns above.
        deleteOpen = true;
        setDialogOpen(true);
        try {
          let ok = false;
          try {
            ok = await dialog.confirm({
              title: "Delete canvas?",
              message: `Delete "${target}"? This removes the saved drawing and cannot be undone.`,
              label: { confirm: "Delete", cancel: "Keep" },
            });
          } catch (err) {
            setError(`delete failed: ${String(err?.message ?? err)}`);
          }
          if (!ok) return false;

          const wasCurrent = target === name();
          try {
            const existed = await deleteCanvas(target);
            // Only a confirmed removal resets the open canvas. A delete that
            // failed or found nothing must leave the view untouched.
            if (wasCurrent && existed) {
              setScene(null);
              setRaster(null);
              setFullPng(null);
              setZoom(1);
              setPan({ x: 0.5, y: 0.5 });
              setError("");
              lastKey = `${target}:missing`;
            }
            if (!existed) {
              setStatus(`canvas "${target}" was already gone`);
              context.ui.toast.show({
                title: "canvas",
                message: `No canvas named "${target}"`,
                variant: "warning",
              });
            } else {
              setStatus(`deleted ${target}`);
              context.ui.toast.show({
                title: "canvas deleted",
                message: target,
                variant: "success",
                duration: 3000,
              });
            }
            await fetchList();
            if (listOpen()) {
              // Keep the list open and move the cursor to the canvas that
              // fetchList switched to, or to the nearest surviving row.
              const all = canvases();
              const currentIndex = all.findIndex((row) => row.name === name());
              selectListIndex(currentIndex >= 0 ? currentIndex : Math.min(listIndex(), all.length - 1));
            }
            // fetchList switches to the newest remaining canvas when the
            // current one is gone; with none left, keep the name and show the
            // empty state.
            if (wasCurrent && existed && !canvases().length) setError(`no canvas "${target}" yet`);
            return existed;
          } catch (err) {
            const message = String(err?.message ?? err);
            setError(`delete failed: ${message}`);
            context.ui.toast.show({
              title: "canvas delete failed",
              message,
              variant: "error",
              duration: 5000,
            });
            return false;
          }
        } finally {
          deleteOpen = false;
          setDialogOpen(false);
        }
      }

      async function deleteCurrent() {
        return deleteNamed(name());
      }

      // `x` in the list expunges every marked canvas. It resolves the marks
      // against the live list, asks once for the whole batch, then reuses the
      // same per-canvas state reset as deleteNamed so the panel never keeps a
      // raster for a canvas that is gone.
      async function expungeMarked() {
        if (deleteOpen) return;
        const targets = markedNames(marked(), canvases());
        if (!targets.length) {
          context.ui.toast.show({
            title: "canvas",
            message: "No canvases marked \u2014 press d to mark a row",
            variant: "warning",
          });
          return;
        }
        const dialog = safe(() => context.ui.dialog);
        if (typeof dialog?.confirm !== "function") {
          context.ui.toast.show({
            title: "canvas",
            message: "confirm dialog API unavailable \u2014 restart the TUI",
            variant: "error",
          });
          return;
        }

        const plural = targets.length === 1 ? "" : "s";
        // One guard covers the confirm and the whole deletion batch, including
        // the refresh. A second x (or a current-canvas delete) that arrives
        // while this runs returns at the entry check above; the finally
        // releases the guard on every exit path: cancel, failure or throw.
        deleteOpen = true;
        setDialogOpen(true);
        try {
          let ok = false;
          try {
            ok = await dialog.confirm({
              title: `Delete ${targets.length} canvas${plural}?`,
              message: `Delete ${markedSummary(targets)}? This removes the saved drawing${plural} and cannot be undone.`,
              label: { confirm: "Delete", cancel: "Keep" },
            });
          } catch (err) {
            setError(`delete failed: ${String(err?.message ?? err)}`);
          }
          // Cancelling keeps every mark, so the selection can be adjusted and
          // x pressed again without re-marking.
          if (!ok) return;

          const removing = new Set(targets);
          const currentName = name();
          const wasCurrent = removing.has(currentName);
          const removed = [];
          const failed = [];
          for (const target of targets) {
            try {
              if (await deleteCanvas(target)) removed.push(target);
            } catch (err) {
              failed.push(`${target}: ${String(err?.message ?? err)}`);
            }
          }
          // Reset only when the open canvas was actually removed; a failed or
          // already-gone canvas must leave the view untouched.
          const currentRemoved = wasCurrent && removed.includes(currentName);
          if (currentRemoved) {
            setScene(null);
            setRaster(null);
            setFullPng(null);
            setZoom(1);
            setPan({ x: 0.5, y: 0.5 });
            setError("");
            lastKey = `${currentName}:missing`;
          }
          setMarked(clearMarks());
          await fetchList();
          const all = canvases();
          if (all.length) selectListIndex(Math.min(listIndex(), all.length - 1));
          else {
            setListIndex(0);
            setListOffset(0);
          }
          if (currentRemoved && !all.length) setError(`no canvas "${currentName}" yet`);
          if (removed.length) {
            setStatus(`deleted ${removed.length} canvas${removed.length === 1 ? "" : "s"}`);
            context.ui.toast.show({
              title: removed.length === 1 ? "canvas deleted" : "canvases deleted",
              message: removed.length === 1 ? removed[0] : `${removed.length} canvases`,
              variant: "success",
              duration: 3000,
            });
          }
          if (failed.length) {
            setError(`delete failed: ${failed[0]}`);
            context.ui.toast.show({
              title: "canvas delete failed",
              message: failed.join("; "),
              variant: "error",
              duration: 5000,
            });
          } else if (!removed.length) {
            setStatus("no canvases were deleted");
            context.ui.toast.show({
              title: "canvas",
              message: "No canvases were deleted \u2014 they were already gone",
              variant: "warning",
            });
          }
        } finally {
          deleteOpen = false;
          setDialogOpen(false);
        }
      }

      // New canvases are created by name. `N` and the header button both use
      // the host's prompt dialog; an existing name is never overwritten.
      let createOpen = false;

      function suggestedCanvasName() {
        const taken = new Set(canvases().map((row) => row.name));
        if (!taken.has("canvas")) return "canvas";
        let index = 2;
        while (taken.has(`canvas-${index}`)) index += 1;
        return `canvas-${index}`;
      }

      async function createNewCanvas() {
        if (createOpen) return;
        const dialog = safe(() => context.ui.dialog);
        if (typeof dialog?.prompt !== "function") {
          context.ui.toast.show({
            title: "canvas",
            message: "prompt dialog API unavailable \u2014 restart the TUI",
            variant: "error",
          });
          return;
        }

        const suggestion = suggestedCanvasName();
        createOpen = true;
        setDialogOpen(true);
        let answer;
        try {
          answer = await dialog.prompt({
            title: "New canvas \u2014 name",
            placeholder: suggestion,
          });
        } catch (err) {
          setError(`create failed: ${String(err?.message ?? err)}`);
        } finally {
          createOpen = false;
          setDialogOpen(false);
        }
        if (answer == null) return;
        if (typeof answer !== "string") return;

        const requested = answer.trim() || suggestion;
        try {
          const result = await createCanvas(requested);
          if (!result.created) {
            const message = `canvas "${result.name}" already exists; choose another name`;
            setStatus(message);
            context.ui.toast.show({ title: "canvas", message, variant: "warning", duration: 4000 });
            return;
          }
          setError("");
          await fetchList();
          setListOpen(false);
          switchTo(result.name);
          setStatus(`created ${result.name}`);
          context.ui.toast.show({
            title: "canvas created",
            message: `${result.name}  \u00b7  ${result.scene.width}x${result.scene.height}`,
            variant: "success",
            duration: 3000,
          });
        } catch (err) {
          const message = String(err?.message ?? err);
          setError(`create failed: ${message}`);
          context.ui.toast.show({
            title: "canvas create failed",
            message,
            variant: "error",
            duration: 5000,
          });
        }
      }

      // ---------------------------------------------------------------------
      // Mouse drawing. Pen turns a drag into a polyline; the other tools turn
      // it into one semantic scene shape (line, arrow, rect, circle, ellipse)
      // so canvas_read can name what was drawn. Text is placed with a click and
      // a prompt. The viewer raster is only a preview: coordinates are mapped
      // back into scene space and committed through drawOp() on mouse-up.
      // ---------------------------------------------------------------------

      const paletteIndex = () => {
        const index = DRAW_COLORS.findIndex((entry) => entry.hex === drawColor());
        return index < 0 ? 0 : index;
      };
      const colorName = () => DRAW_COLORS[paletteIndex()]?.name ?? drawColor();
      const drawStyle = () => ({ color: drawColor(), width: drawWidth(), opacity: 1 });

      // The rectangle occupied by the picture inside the content box. In image
      // mode the renderable is letterboxed and centred by ImageRenderable; in
      // block mode the rows fill the measured grid exactly.
      function pictureRect(view) {
        const left = Number(safe(() => content?.x));
        const top = Number(safe(() => content?.y));
        const availableW = Math.max(1, Math.floor(Number(safe(() => content?.width)) || width()));
        const availableH = Math.max(1, Math.floor(Number(safe(() => content?.height)) || rows()));
        if (mode() === "blocks") {
          const fit = blockView().fit;
          if (!fit) {
            return {
              x: Number.isFinite(left) ? left : 0,
              y: Number.isFinite(top) ? top : 0,
              width: Math.max(1, grid().cols),
              height: Math.max(1, grid().rows),
            };
          }
          return {
            x: (Number.isFinite(left) ? left : 0) + fit.x,
            y: (Number.isFinite(top) ? top : 0) + fit.y,
            width: Math.max(1, fit.width),
            height: Math.max(1, fit.height),
          };
        }

        const element = imageEl;
        const ex = Number(safe(() => element?.x));
        const ey = Number(safe(() => element?.y));
        const ew = Math.max(1, Math.floor(Number(safe(() => element?.width)) || availableW));
        const eh = Math.max(1, Math.floor(Number(safe(() => element?.height)) || availableH));
        let size;
        if (typeof element?.getFittedSize === "function") {
          try {
            size = element.getFittedSize(ew, eh, element.cellAspectRatio, view.w, view.h);
          } catch {}
        }
        if (!size || !Number.isFinite(size.width) || !Number.isFinite(size.height)) {
          size = fittedRect(ew, eh, view.w, view.h, Number(safe(() => element?.cellAspectRatio)) || 2);
        }
        const fittedW = Math.max(1, Math.floor(size.width));
        const fittedH = Math.max(1, Math.floor(size.height));
        return {
          x: (Number.isFinite(ex) ? ex : Number.isFinite(left) ? left : 0) + Math.floor((ew - fittedW) / 2),
          y: (Number.isFinite(ey) ? ey : Number.isFinite(top) ? top : 0) + Math.floor((eh - fittedH) / 2),
          width: fittedW,
          height: fittedH,
        };
      }

      function scenePoint(event) {
        const current = scene();
        if (!current) return null;
        const view = viewRect(current, zoom(), pan());
        return mapPoint(event, pictureRect(view), view);
      }

      function addStrokePoint(event, force) {
        const point = scenePoint(event);
        if (!point) return false;
        const last = stroke[stroke.length - 1];
        if (!force && last && Math.hypot(point[0] - last[0], point[1] - last[1]) < 0.75) return true;
        if (stroke.length >= 6000) return true;
        stroke.push(point);
        const now = Date.now();
        if (force || now - previewAt >= PREVIEW_MS) {
          previewAt = now;
          const style = drawStyle();
          setDraft(
            stroke.length === 1
              ? { kind: "pixel", x: point[0], y: point[1], size: style.width, color: style.color }
              : { kind: "polyline", points: stroke.slice(), ...style },
          );
        }
        return true;
      }

      function beginStroke(event) {
        if (listOpen() || !drawMode() || saving || drawing || dialogOpen() || event?.button !== 0) return;
        if (!scene()) return;
        const point = scenePoint(event);
        if (!point) return;
        event.stopPropagation?.();
        if (drawTool() === "text") {
          void addText(point);
          return;
        }
        drawing = true;
        stroke = [];
        dragFrom = point;
        previewAt = 0;
        if (drawTool() === "pen") {
          if (!addStrokePoint(event, true)) {
            drawing = false;
            dragFrom = null;
          }
        }
      }

      function moveStroke(event) {
        if (!drawing || !dragFrom) return;
        event.stopPropagation?.();
        if (drawTool() === "pen") {
          addStrokePoint(event, false);
          return;
        }
        const point = scenePoint(event);
        if (!point) return;
        // Shape previews are throttled like freehand ones: every mousemove
        // would otherwise repaint and re-encode the whole picture, which is
        // the slow path in image mode. The committed shape is recomputed from
        // the release point in endStroke, so skipped frames cannot alter it.
        const now = Date.now();
        if (now - previewAt < PREVIEW_MS) return;
        previewAt = now;
        setDraft(shapeFromDrag(drawTool(), dragFrom, point, drawStyle()));
      }

      // Shape labels keep the status line readable and tell the user what the
      // scene actually stored (for example "rect 120x80").
      function describeShape(shape) {
        if (!shape) return "nothing";
        switch (shape.kind) {
          case "polyline":
            return `stroke (${shape.points.length} points)`;
          case "pixel":
            return "dot";
          case "rect":
            return `rect ${shape.w}x${shape.h}`;
          case "circle":
            return `circle r=${shape.r}`;
          case "ellipse":
            return `ellipse ${shape.rx * 2}x${shape.ry * 2}`;
          case "text": {
            const label = shape.text.length > 24 ? `${shape.text.slice(0, 24)}\u2026` : shape.text;
            return `text "${label}"`;
          }
          default:
            return shape.kind;
        }
      }

      async function commitShape(shape) {
        if (!shape) {
          setDraft(null);
          return;
        }
        const label = describeShape(shape);
        saving = true;
        setError("");
        setStatus(`saving ${label}...`);
        try {
          const result = await drawOp({ canvas: name(), shapes: [shape], preview: false });
          if (result && result.ok === false) throw new Error(result.text || "draw failed");
          lastKey = "";
          await tick();
          setError("");
          setStatus(`drew ${label}`);
        } catch (err) {
          const message = String(err?.message ?? err);
          setError(`draw failed: ${message}`);
          context.ui.toast.show({
            title: "canvas draw failed",
            message,
            variant: "error",
            duration: 5000,
          });
        } finally {
          saving = false;
          setDraft(null);
        }
      }

      function endStroke(event) {
        if (!drawing) return;
        drawing = false;
        event?.stopPropagation?.();
        if (drawTool() === "pen") {
          if (event) addStrokePoint(event, true);
          const points = stroke.slice();
          stroke = [];
          commitShape(
            points.length === 0
              ? null
              : points.length === 1
                ? { kind: "pixel", x: points[0][0], y: points[0][1], size: drawWidth(), color: drawColor() }
                : { kind: "polyline", points, color: drawColor(), width: drawWidth(), opacity: 1 },
          );
          return;
        }
        const from = dragFrom;
        const point = (event && scenePoint(event)) || from;
        dragFrom = null;
        const shape = from && point ? shapeFromDrag(drawTool(), from, point, drawStyle()) : null;
        if (!shape) {
          setDraft(null);
          setStatus(`${drawTool()} too small \u2014 drag a larger area`);
          return;
        }
        commitShape(shape);
      }

      // Text is a first-class scene object, so the label is readable by
      // canvas_read and hit-testable later. A click places it at that point.
      let textOpen = false;
      async function addText(point) {
        if (textOpen) return;
        const dialog = safe(() => context.ui.dialog);
        if (typeof dialog?.prompt !== "function") {
          context.ui.toast.show({
            title: "canvas",
            message: "prompt dialog API unavailable \u2014 restart the TUI",
            variant: "error",
          });
          return;
        }
        textOpen = true;
        setDialogOpen(true);
        let answer;
        try {
          answer = await dialog.prompt({
            title: `Canvas text \u2014 scale ${textScale()}`,
            placeholder: "label",
          });
        } catch (err) {
          setError(`text failed: ${String(err?.message ?? err)}`);
        } finally {
          textOpen = false;
          setDialogOpen(false);
        }
        if (typeof answer !== "string" || !answer.trim()) return;
        const shape = textShapeAt(point, answer, { color: drawColor(), scale: textScale() });
        if (shape) await commitShape(shape);
      }

      function selectTool(id) {
        if (!DRAW_TOOLS.some((tool) => tool.id === id)) return;
        setDrawTool(id);
        drawing = false;
        stroke = [];
        dragFrom = null;
        setDraft(null);
        if (!drawMode()) setDrawMode(true);
        setStatus(
          id === "text"
            ? `tool text \u00b7 click to place \u00b7 scale ${textScale()} \u00b7 s scale`
            : `tool ${id} \u00b7 width ${drawWidth()} \u00b7 drag to draw`,
        );
      }

      function chooseColor(hex) {
        if (!DRAW_COLORS.some((entry) => entry.hex === hex)) return;
        setDrawColor(hex);
        setStatus(`colour ${colorName()}`);
      }

      function toggleDraw() {
        const next = !drawMode();
        setDrawMode(next);
        drawing = false;
        stroke = [];
        dragFrom = null;
        setDraft(null);
        setStatus(
          next
            ? `draw mode on \u00b7 ${drawTool()} \u00b7 ${colorName()} \u00b7 width ${drawWidth()}`
            : "draw mode off",
        );
      }

      function cycleDrawColor() {
        const next = DRAW_COLORS[(paletteIndex() + 1) % DRAW_COLORS.length];
        setDrawColor(next.hex);
        setStatus(`draw colour ${next.name} ${next.hex}`);
      }

      function cycleDrawWidth() {
        const index = DRAW_WIDTHS.indexOf(drawWidth());
        const next = DRAW_WIDTHS[(index < 0 ? 0 : index + 1) % DRAW_WIDTHS.length];
        setDrawWidth(next);
        setStatus(`stroke width ${next}`);
      }

      function cycleTextScale() {
        const index = TEXT_SCALES.indexOf(textScale());
        const next = TEXT_SCALES[(index < 0 ? 0 : index + 1) % TEXT_SCALES.length];
        setTextScale(next);
        setStatus(`text scale ${next}`);
      }

      async function undoStroke() {
        if (saving || drawing || !scene()) return;
        setStatus("undoing...");
        try {
          const result = await edit({ canvas: name(), action: "undo" });
          lastKey = "";
          await tick();
          setError("");
          setStatus(String(result?.text ?? "undone").split("\n")[0] || "undone");
        } catch (err) {
          setError(`undo failed: ${String(err?.message ?? err)}`);
        }
      }

      // Both views show the same crop while zoomed, so the arrows pan either
      // one. At 1x there is nothing to pan.
      const PanKeys = () => {
        context.keymap.layer(() => ({
          mode: "global",
          priority: 20,
          // Arrows move the list selection while the list is open.
          enabled: focused() && !listOpen() && !dialogOpen(),
          commands: [
            { id: "canvas.view.pan.up", title: "Pan up", bind: "up", run: () => panBy(0, -1) },
            { id: "canvas.view.pan.down", title: "Pan down", bind: "down", run: () => panBy(0, 1) },
            { id: "canvas.view.pan.left", title: "Pan left", bind: "left", run: () => panBy(-1, 0) },
            { id: "canvas.view.pan.right", title: "Pan right", bind: "right", run: () => panBy(1, 0) },
          ],
        }));
        return null;
      };

      // Layers registered from a mounted component die with it, so these binds
      // only exist while the panel owns input. The panel layer is unmounted
      // while the export dialog is open: otherwise its printable binds (n, p,
      // x, ...) could swallow characters meant for the dialog's textarea.
      // Escape is handled by its own layer as a fallback for hosts without a
      // global renderer key listener; the setup-scope listener normally
      // consumes it first.
      const BackKeys = () => {
        context.keymap.layer(() => ({
          mode: "global",
          priority: 20,
          // Escape backs out of the list first; the list layer owns it then.
          enabled: !listOpen() && !dialogOpen(),
          commands: [
            { id: "canvas.view.back", title: "Close canvas", bind: "escape", run: dismiss },
          ],
        }));
        return null;
      };

      const PanelKeys = () => {
        context.keymap.layer(() => ({
          mode: "global",
          priority: 20,
          // Only take panel shortcuts while the panel actually owns focus,
          // otherwise ordinary typing (and the command palette) loses
          // n/p/x/d/v/... . The list is a separate mode with its own binds.
          enabled: focused() && !listOpen() && !dialogOpen(),
          commands: [
            { id: "canvas.view.next", title: "Next canvas", bind: "n,pagedown", run: () => cycle(1) },
            { id: "canvas.view.prev", title: "Previous canvas", bind: "p,pageup", run: () => cycle(-1) },
            { id: "canvas.view.new", title: "New canvas", bind: "shift+n", run: () => void createNewCanvas() },
            { id: "canvas.view.list", title: "Canvas list", bind: "l", run: toggleList },
            {
              id: "canvas.view.refresh",
              title: "Refresh canvas",
              bind: "r",
              run: () => {
                // A full reload is required here: an image file may have
                // changed without any scene-object change to diff.
                forceFull = true;
                lastKey = "";
                void tick();
              },
            },
            {
              id: "canvas.view.mode",
              title: "Toggle image/blocks",
              bind: "v",
              run: () => setMode((value) => (value === "image" ? "blocks" : "image")),
            },
            { id: "canvas.view.draw", title: "Toggle mouse drawing", bind: "m", run: toggleDraw },
            { id: "canvas.view.draw.pen", title: "Draw tool: pen", bind: "1", run: () => selectTool("pen") },
            { id: "canvas.view.draw.line", title: "Draw tool: line", bind: "2", run: () => selectTool("line") },
            { id: "canvas.view.draw.arrow", title: "Draw tool: arrow", bind: "3", run: () => selectTool("arrow") },
            { id: "canvas.view.draw.rect", title: "Draw tool: rectangle", bind: "4", run: () => selectTool("rect") },
            { id: "canvas.view.draw.circle", title: "Draw tool: circle", bind: "5", run: () => selectTool("circle") },
            { id: "canvas.view.draw.ellipse", title: "Draw tool: ellipse", bind: "6", run: () => selectTool("ellipse") },
            { id: "canvas.view.draw.text", title: "Draw tool: text", bind: "7", run: () => selectTool("text") },
            { id: "canvas.view.draw.color", title: "Cycle draw colour", bind: "c", run: cycleDrawColor },
            { id: "canvas.view.draw.width", title: "Cycle stroke width", bind: "w", run: cycleDrawWidth },
            { id: "canvas.view.draw.scale", title: "Cycle text scale", bind: "s", run: cycleTextScale },
            { id: "canvas.view.draw.undo", title: "Undo last change", bind: "u", run: () => void undoStroke() },
            { id: "canvas.view.zoom.in", title: "Zoom in", bind: "=", run: zoomIn },
            { id: "canvas.view.zoom.in.plus", title: "Zoom in", bind: "+", run: zoomIn },
            { id: "canvas.view.zoom.out", title: "Zoom out", bind: "-", run: zoomOut },
            { id: "canvas.view.export", title: "Export canvas PNG", bind: "x", run: () => void exportPng() },
            { id: "canvas.view.delete", title: "Delete canvas", bind: "d", run: () => void deleteCurrent() },
          ],
        }));
        return null;
      };

      // The canvas list is a separate mode: escape/q/l leaves the list rather
      // than the panel, and arrows/j/k move the selection. Enter opens the
      // selected canvas; d/space toggle a deletion mark and x expunges every
      // marked canvas behind one confirmation.
      const ListKeys = () => {
        context.keymap.layer(() => ({
          mode: "global",
          priority: 30,
          enabled: focused() && listOpen() && !dialogOpen(),
          commands: [
            { id: "canvas.list.close", title: "Close canvas list", bind: "escape,q,l", run: closeList },
            { id: "canvas.list.up", title: "Select previous canvas", bind: "up,k", run: () => moveList(-1) },
            { id: "canvas.list.down", title: "Select next canvas", bind: "down,j", run: () => moveList(1) },
            { id: "canvas.list.pageup", title: "Previous page", bind: "pageup", run: () => moveList(-listPage()) },
            { id: "canvas.list.pagedown", title: "Next page", bind: "pagedown", run: () => moveList(listPage()) },
            { id: "canvas.list.home", title: "First canvas", bind: "home", run: () => selectListIndex(0) },
            {
              id: "canvas.list.end",
              title: "Last canvas",
              bind: "end",
              run: () => selectListIndex(canvases().length - 1),
            },
            { id: "canvas.list.open", title: "Open selected canvas", bind: "enter,return", run: openSelectedCanvas },
            {
              id: "canvas.list.mark",
              title: "Mark/unmark selected canvas",
              bind: "d,delete,space",
              run: toggleMarkedRow,
            },
            {
              id: "canvas.list.expunge",
              title: "Delete marked canvases",
              bind: "x",
              run: () => void expungeMarked(),
            },
            { id: "canvas.list.refresh", title: "Refresh canvas list", bind: "r", run: () => void fetchList() },
            { id: "canvas.list.new", title: "New canvas", bind: "n", run: () => void createNewCanvas() },
          ],
        }));
        return null;
      };

      const sceneTimer = setInterval(() => { void tick(); }, POLL_MS);
      const listTimer = setInterval(() => {
        // While the list is open it owns its own refresh (r) so rows do not
        // reorder under the selection every second.
        if (!listOpen()) void fetchList();
      }, LIST_MS);
      onCleanup(() => {
        disposed = true;
        canvasOpen = false;
        clearTimeout(measureTimer);
        clearInterval(sceneTimer);
        clearInterval(listTimer);
      });

      void fetchList();
      void tick();

      const rule = () => "\u2500".repeat(Math.max(20, width()));
      // The glyph legend rides on the heading row, which has no footer buttons
      // competing for space. It is added only while a readable name column
      // remains, so narrow panels fall back to the plain heading.
      const LIST_LEGEND = "   x = marked";
      const LIST_LEGEND_MIN_NAME = 16;
      const listColumns = () => {
        const wide = width() >= 110;
        const base = wide ? 52 : 34;
        const full = Math.max(10, Math.min(42, width() - base));
        const withLegend = Math.min(42, width() - base - LIST_LEGEND.length);
        const legend = withLegend >= LIST_LEGEND_MIN_NAME;
        return { wide, legend, nameWidth: legend ? withLegend : full };
      };
      const truncateText = (value, max) => {
        const text = String(value ?? "");
        return text.length > max ? `${text.slice(0, Math.max(1, max - 1))}\u2026` : text;
      };
      const formatListBytes = (value) => {
        const bytes = Number(value);
        if (!Number.isFinite(bytes) || bytes <= 0) return "";
        if (bytes < 1024) return `${bytes} B`;
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
        return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
      };
      const listHeading = () => {
        const { wide, legend, nameWidth } = listColumns();
        const columns = `   ${"NAME".padEnd(nameWidth)} ${"SIZE".padEnd(9)} ${"OBJ".padEnd(7)} ${"BYTES".padEnd(8)}${wide ? "  UPDATED" : ""}`;
        return legend ? `${columns}${LIST_LEGEND}` : columns;
      };
      const listRowText = (row, index) => {
        const { wide, nameWidth } = listColumns();
        const selected = index === listIndex() ? ">" : " ";
        // The mark shares the open-canvas cell, so the name keeps its old
        // column: `x` marks, `*` is the open canvas, blank is neither.
        const current = isMarked(marked(), row.name) ? "x" : row.name === name() ? "*" : " ";
        const label = truncateText(row.name, nameWidth).padEnd(nameWidth);
        const size = `${row.width ?? "?"}x${row.height ?? "?"}`.padEnd(9);
        const objects = `${row.objects ?? 0} obj`.padEnd(7);
        const bytes = formatListBytes(row.bytes).padEnd(8);
        const updated = wide ? `  ${String(row.updatedAt ?? "").slice(0, 16).replace("T", " ")}` : "";
        return `${selected}${current} ${label} ${size} ${objects} ${bytes}${updated}${row.corrupt ? "  ! corrupt" : ""}`;
      };
      // The footer buttons and the list header share one row, so the header
      // must fit in what the buttons leave. Measure the actual labels rather
      // than guessing: `[ unmark ]` and a multi-digit count are the widest.
      const listFooterWidth = () => {
        return [
          "[ open ]",
          "[ back ]",
          "[ new ]",
          selectedMarked() ? "[ unmark ]" : "[ mark ]",
          expungeLabel(),
          "[ x ]",
        ].join(" ").length;
      };
      const listHeaderText = () => {
        const count = canvases().length;
        const marks = marked().size;
        const noun = `canvas${count === 1 ? "" : "es"}`;
        const full = `canvas list  ${count} ${noun}${marks ? `  ${marks} marked` : ""}`;
        const plain = `canvas list  ${count} ${noun}`;
        const room = width() - listFooterWidth();
        if (full.length <= room) return full;
        if (plain.length <= room) return plain;
        return `list ${count}`;
      };
      const header = () => {
        if (listOpen()) {
          return listHeaderText();
        }
        const current = scene();
        const meta = current
          ? `  ${current.width}x${current.height}  ${current.objects.length} object${current.objects.length === 1 ? "" : "s"}  ${zoomLabel(zoom())}`
          : "";
        return `canvas  ${name()}${meta}`;
      };
      const hint = () => {
        const suffix = error() ? `  \u00b7  ${error()}` : status() ? `  \u00b7  ${status()}` : "";
        if (listOpen()) {
          return `esc/q back \u00b7 up/down or j/k select \u00b7 enter open \u00b7 n new \u00b7 d/space mark \u00b7 x delete marked \u00b7 r refresh \u00b7 click a row to select${suffix}`;
        }
        return (drawMode()
          ? `${leadHint()}DRAW ${drawTool()} \u00b7 ${colorName()} \u00b7 w${drawWidth()} s${textScale()} \u00b7 ${drawTool() === "text" ? "click canvas to place text" : "drag canvas to draw"} \u00b7 1-7 tools c colour w width s scale u undo m off \u00b7 =/- or wheel zoom n/p canvas x export v ${mode() === "image" ? "blocks" : "image"}`
          : `${leadHint()}=/- or wheel zoom \u00b7 arrows pan (zoomed) \u00b7 N new \u00b7 n/p or pgup/pgdn canvas \u00b7 l list \u00b7 r refresh \u00b7 x export \u00b7 m draw \u00b7 u undo \u00b7 d delete \u00b7 v ${mode() === "image" ? "blocks" : "image"}`)
          + suffix;
      };

      const listView = () =>
        h(
          "box",
          {
            flexDirection: "column",
            flexGrow: 1,
            flexShrink: 1,
            flexBasis: 0,
            minHeight: 0,
            overflow: "hidden",
            onMouseScroll: wheelList,
          },
          h(
            "text",
            { style: () => ({ fg: muted() }), height: 1, flexShrink: 0, wrapMode: "none" },
            listHeading,
          ),
          h(
            Show,
            { when: () => canvases().length === 0 },
            () =>
              h(
                "text",
                { style: () => ({ fg: muted() }), height: 1, flexShrink: 0 },
                "no canvases yet \u00b7 press n to create one",
              ),
          ),
          h(For, { each: () => listWindow().rows }, (row, index) => {
            const absolute = () => listWindow().start + index();
            return h(
              "text",
              {
                height: 1,
                flexShrink: 0,
                wrapMode: "none",
                style: () => ({
                  fg: absolute() === listIndex()
                    ? accent()
                    : isMarked(marked(), row.name)
                      ? danger()
                      : base(),
                  attributes: row.name === name() ? 1 : 0,
                }),
                onMouseUp: () => setTimeout(() => selectListIndex(absolute()), 50),
              },
              () => listRowText(row, absolute()),
            );
          }),
        );

      const panelBody = () =>
        h(
        "box",
        { flexDirection: "column", flexGrow: 1, flexShrink: 1, minHeight: 0 },
        h(
          Show,
          { when: () => !dialogOpen() && focused() && zoom() > 1 },
          () => h(PanKeys),
        ),
        h(Show, { when: () => !dialogOpen() }, () => h(BackKeys)),
        h(Show, { when: () => !dialogOpen() }, () => h(PanelKeys)),
        h(Show, { when: () => !dialogOpen() }, () => h(ListKeys)),
        h(
          "box",
          { flexDirection: "row", justifyContent: "space-between", height: 1, flexShrink: 0 },
          h("text", { style: () => ({ fg: accent() }), flexShrink: 1 }, header),
          h(
            "box",
            { flexDirection: "row", height: 1, flexShrink: 0, gap: 1 },
            h(
              Show,
              { when: listOpen },
              () =>
                h(
                  "text",
                  {
                    style: () => ({ fg: accent() }),
                    height: 1,
                    onMouseUp: () => setTimeout(openSelectedCanvas, 50),
                  },
                  "[ open ]",
                ),
            ),
            h(
              "text",
              {
                style: () => ({ fg: muted() }),
                height: 1,
                onMouseUp: () => setTimeout(toggleList, 50),
              },
              () => (listOpen() ? "[ back ]" : "[ list ]"),
            ),
            h(
              "text",
              {
                style: () => ({ fg: muted() }),
                height: 1,
                onMouseUp: () => setTimeout(() => void createNewCanvas(), 50),
              },
              "[ new ]",
            ),
            h(
              Show,
              { when: () => !listOpen() },
              () =>
                h(
                  "text",
                  {
                    style: () => ({ fg: drawMode() ? accent() : muted() }),
                    height: 1,
                    onMouseUp: () => setTimeout(toggleDraw, 50),
                  },
                  () => (drawMode() ? "[ draw on ]" : "[ draw ]"),
                ),
            ),
            h(
              Show,
              { when: listOpen },
              () =>
                h(
                  "text",
                  {
                    style: () => ({ fg: selectedMarked() ? danger() : muted() }),
                    height: 1,
                    onMouseUp: () => setTimeout(toggleMarkedRow, 50),
                  },
                  () => (selectedMarked() ? "[ unmark ]" : "[ mark ]"),
                ),
            ),
            h(
              Show,
              { when: listOpen },
              () =>
                h(
                  "text",
                  {
                    style: () => ({ fg: danger() }),
                    height: 1,
                    onMouseUp: () => setTimeout(() => void expungeMarked(), 50),
                  },
                  expungeLabel,
                ),
            ),
            h(
              Show,
              { when: () => !listOpen() },
              () =>
                h(
                  "text",
                  {
                    style: () => ({ fg: danger() }),
                    height: 1,
                    onMouseUp: () => setTimeout(() => void deleteCurrent(), 50),
                  },
                  "[ delete ]",
                ),
            ),
            // Mouse users need a visible way out that does not depend on
            // Escape.
            h(
              "text",
              {
                style: () => ({ fg: muted() }),
                height: 1,
                onMouseUp: () => setTimeout(() => closePanel(), 50),
              },
              "[ x ]",
            ),
          ),
        ),
        h("text", { style: () => ({ fg: muted() }), height: 1, flexShrink: 0, wrapMode: "none" }, rule),
        h(
          Show,
          { when: () => !listOpen() && drawMode() },
          () =>
            h(
              "box",
              { flexDirection: "column", height: 2, flexShrink: 0 },
              h(
                "box",
                { flexDirection: "row", height: 1, flexShrink: 0, gap: 1, overflow: "hidden" },
                ...DRAW_TOOLS.map((tool) =>
                  h(
                    "text",
                    {
                      key: `tool-${tool.id}`,
                      style: () => ({
                        fg: drawTool() === tool.id ? accent() : muted(),
                        attributes: drawTool() === tool.id ? 1 : 0,
                      }),
                      height: 1,
                      flexShrink: 0,
                      wrapMode: "none",
                      onMouseUp: () => setTimeout(() => selectTool(tool.id), 50),
                    },
                    `${tool.label}`,
                  ),
                ),
              ),
              h(
                "box",
                { flexDirection: "row", height: 1, flexShrink: 0, gap: 1, overflow: "hidden" },
                ...DRAW_COLORS.map((entry) =>
                  h(
                    "text",
                    {
                      key: `colour-${entry.name}`,
                      style: () => ({ fg: entry.hex }),
                      height: 1,
                      flexShrink: 0,
                      wrapMode: "none",
                      onMouseUp: () => setTimeout(() => chooseColor(entry.hex), 50),
                    },
                    () => (drawColor() === entry.hex ? "\u2588\u2588" : "\u2500\u2500"),
                  ),
                ),
                h("text", { style: () => ({ fg: muted() }), height: 1, flexShrink: 0 }, "\u00b7"),
                h(
                  "text",
                  {
                    style: () => ({ fg: muted(), attributes: 1 }),
                    height: 1,
                    flexShrink: 0,
                    wrapMode: "none",
                    onMouseUp: () => setTimeout(cycleDrawWidth, 50),
                  },
                  () => `w ${drawWidth()}`,
                ),
                h(
                  "text",
                  {
                    style: () => ({ fg: muted(), attributes: 1 }),
                    height: 1,
                    flexShrink: 0,
                    wrapMode: "none",
                    onMouseUp: () => setTimeout(cycleTextScale, 50),
                  },
                  () => `s ${textScale()}`,
                ),
                h(
                  "text",
                  {
                    style: () => ({ fg: muted() }),
                    height: 1,
                    flexShrink: 0,
                    wrapMode: "none",
                    onMouseUp: () => setTimeout(toggleDraw, 50),
                  },
                  "m off",
                ),
              ),
            ),
        ),
        h(
          "box",
          {
            ref: (el) => {
              content = el;
            },
            flexGrow: 1,
            flexShrink: 1,
            flexBasis: 0,
            overflow: "hidden",
            flexDirection: "column",
            minHeight: 0,
            onMouseDown: beginStroke,
            onMouseDrag: moveStroke,
            onMouseUp: endStroke,
            onMouseDragEnd: endStroke,
            onMouseScroll: wheelZoom,
          },
          h(Show, { when: listOpen }, listView),
          h(
            Show,
            {
              when: () => !listOpen() && mode() === "image" && png() != null,
              fallback: () => {
                if (listOpen()) return null;
                return raster()
                  ? blocks().map((runs, index) =>
                      h(
                        "text",
                        { key: `row-${index}`, wrapMode: "none", height: 1, flexShrink: 0 },
                        ...runs.map((run) => h("span", { style: () => ({ fg: run.color }) }, run.text)),
                      ),
                    )
                  : h(
                      "text",
                      { wrapMode: "none", style: () => ({ fg: base() }) },
                      error() || "no canvas yet",
                    );
              },
            },
            () =>
              h("image", {
                ref: (el) => {
                  imageEl = el;
                },
                source: () => png(),
                fit: "fit",
                width: "100%",
                height: "100%",
                flexGrow: 1,
                flexShrink: 1,
                flexBasis: 0,
                minHeight: 0,
                onMouseDown: beginStroke,
                onMouseDrag: moveStroke,
                onMouseUp: endStroke,
                onMouseDragEnd: endStroke,
                onMouseScroll: wheelZoom,
                onError: (err) => setError(`image unavailable: ${String(err?.message ?? err)}`),
              }),
          ),
        ),
        h("text", { style: () => ({ fg: muted() }), height: 1, flexShrink: 0, wrapMode: "none" }, rule),
        h("text", { style: () => ({ fg: muted() }), height: 1, flexShrink: 0, wrapMode: "none" }, hint),
      );
      return h(
        "box",
        {
          flexDirection: "column",
          padding: 1,
          width: () => width() + 4,
          height: () => height() + 6,
          flexShrink: 0,
          position: "relative",
          backgroundColor: () => (closing() ? (theme().background?.base ?? "#000000") : undefined),
        },
        h(Show, { when: () => !closing() }, panelBody),
      );
    };

    // Panel contribution: every panel invocation sees this slot; the Show gate
    // renders ours only (the session.panel docs pattern).
    cleanups.push(
      context.ui.slot({
        append: "session.panel",
        render: (panel) =>
          h(Show, { when: () => panel.name === PANEL_NAME }, () => h(CanvasPanel, { panel })),
      }),
    );

    // Commands register their keymap layer from a mounted component (layers
    // resolve the Keymap through Solid context, not setup()).
    cleanups.push(
      context.ui.slot({
        append: "app",
        render: () => {
          context.keymap.layer(() => ({
            mode: "global",
            priority: 10,
            commands: [
              {
                id: "canvas.view.open",
                title: "Canvas viewer",
                group: "Canvas",
                palette: true,
                slash: { name: "canvas" },
                run: () => {
                  const api = safe(() => context.ui.panel);
                  if (typeof api?.open !== "function") {
                    context.ui.toast.show({
                      title: "canvas",
                      message: "panel API unavailable \u2014 restart the TUI",
                      variant: "error",
                    });
                    return;
                  }
                  // Opening outside a session returns false.
                  let ok;
                  try {
                    ok = api.open(PANEL_NAME, { presentation: "fullscreen" });
                  } catch {
                    ok = false;
                  }
                  if (ok === false) {
                    context.ui.toast.show({ title: "canvas", message: "No active session", variant: "error" });
                  } else {
                    canvasOpen = true;
                  }
                },
              },
            ],
          }));
          return null;
        },
      }),
    );

    return () => {
      for (const fn of cleanups) {
        try {
          fn?.();
        } catch {}
      }
    };
  },
});
