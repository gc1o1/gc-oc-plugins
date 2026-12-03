// ascii.js — cell-resolution readback for scenes: a character grid plus
// point/region hit tests, so an agent can "see" a canvas without an image.
// One character cell is `cell` x `cell` pixels of the scene.

import { analyze, colorToRgb, describeObject, objectBBox, objectHit, objectsAt, resolveColor, round } from "./scene.js";

const RAMP = " .:-=+*#%@";
const LEGEND_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const MAX_LEGEND_ROWS = 60;
const MAX_COLS = 400;
const MAX_ROWS = 400;

function n1(value) {
  return round(value);
}

function boxText(b) {
  return `${n1(b.x)},${n1(b.y)} ${n1(b.w)}x${n1(b.h)}`;
}

function truncate(text, max) {
  const s = String(text ?? "");
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

function integerOr(value, fallback) {
  if (value == null) return fallback;
  const n = Math.floor(Number(value));
  return Number.isFinite(n) ? n : fallback;
}

function paintText(obj) {
  const fill = obj.fill;
  if (!fill) return `stroke ${obj.color ?? "#000000"}`;
  if (typeof fill === "string") return `fill ${fill}`;
  // A gradient has no single colour; average its stops so the legend still
  // reads as "what this shape mostly looks like".
  const stops = Array.isArray(fill.stops) ? fill.stops : [];
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (const stop of stops) {
    const value = Array.isArray(stop) ? stop[1] : stop?.color;
    try {
      const rgb = colorToRgb(resolveColor(value, "#000000"));
      r += rgb.r;
      g += rgb.g;
      b += rgb.b;
      n += 1;
    } catch {
      // A malformed stop must not break the text readback.
    }
  }
  const hex = n
    ? `#${[r, g, b].map((v) => Math.round(v / n).toString(16).padStart(2, "0")).join("")}`
    : "#000000";
  return `fill ${hex} ${fill.type ?? "linear"} gradient`;
}

// Sample grid. A plain 4x4 grid across a 10px cell leaves 2.5px gaps and a 1px
// stroke can fall entirely between sample lines and disappear. K therefore
// grows to one sample per pixel for cells up to 16px (K = cell), which makes
// thin strokes reliable; bigger cells cap at 16x16 so one cell never costs
// more than 256 probes.
function sampleCount(cell) {
  return Math.max(4, Math.min(16, Math.ceil(cell)));
}

// Coverage rule: a cell is painted when at least one of its K*K samples hits an
// object. shade ramps paintedSamples/(K*K) through RAMP after a x3 gain, capped
// at full coverage; the gain makes a 1px line (1 sample row of 10 -> 0.1) land
// on '=' instead of vanishing and keeps filled areas at '@'.
function shadeChar(painted, samples) {
  if (!painted) return " ";
  const coverage = Math.min(1, (painted / samples) * 3);
  const index = Math.max(1, Math.min(RAMP.length - 1, Math.floor(coverage * (RAMP.length - 1) + 0.5)));
  return RAMP[index];
}

export function renderAscii(scene, options = {}) {
  const opts = options ?? {};
  if (!scene || typeof scene !== "object") throw new Error("bad_scene: scene is not an object");
  const mode = opts.mode ?? "shade";
  if (mode !== "shade" && mode !== "ids" && mode !== "plain") {
    throw new Error(`bad_option: mode must be shade, ids or plain (got ${JSON.stringify(mode)})`);
  }

  const canvasW = Math.max(1, Math.round(Number(scene.width) || 1));
  const canvasH = Math.max(1, Math.round(Number(scene.height) || 1));
  const objects = Array.isArray(scene.objects) ? scene.objects : [];

  // View: the requested region clipped to the canvas, or the whole canvas.
  const region = opts.region && typeof opts.region === "object" ? opts.region : null;
  let viewX = 0;
  let viewY = 0;
  let viewW = canvasW;
  let viewH = canvasH;
  if (region) {
    const rx = Math.round(Number(region.x) || 0);
    const ry = Math.round(Number(region.y) || 0);
    const rw = Math.round(Number(region.w));
    const rh = Math.round(Number(region.h));
    if (!(rw > 0) || !(rh > 0)) throw new Error("bad_region: region needs positive w and h");
    viewX = Math.max(0, Math.min(canvasW - 1, rx));
    viewY = Math.max(0, Math.min(canvasH - 1, ry));
    viewW = Math.max(1, Math.min(canvasW, rx + rw) - viewX);
    viewH = Math.max(1, Math.min(canvasH, ry + rh) - viewY);
  }

  const requestedCell = Math.max(1, Math.round(Number(opts.cell) || 10));
  const maxCols = Math.max(1, Math.min(MAX_COLS, integerOr(opts.maxCols, 100)));
  const maxRows = Math.max(1, Math.min(MAX_ROWS, integerOr(opts.maxRows, 60)));

  let cell = requestedCell;
  let cols = Math.ceil(viewW / cell);
  let rows = Math.ceil(viewH / cell);
  if (cols > maxCols || rows > maxRows) {
    cell = Math.max(cell, Math.ceil(viewW / maxCols), Math.ceil(viewH / maxRows));
    cols = Math.ceil(viewW / cell);
    rows = Math.ceil(viewH / cell);
  }

  const K = sampleCount(cell);
  const samples = K * K;
  const cellCount = cols * rows;
  const counts = new Int32Array(cellCount);
  const owner = new Int32Array(cellCount);
  const paintedMask = new Uint8Array(cellCount * samples);

  for (let z = 0; z < objects.length; z += 1) {
    const obj = objects[z];
    if (!obj || typeof obj !== "object") continue;
    if (Number(obj.opacity ?? 1) <= 0) continue;
    const b = objectBBox(obj);
    const pad = Math.max(1, (Number(obj.width) || 1) / 2 + 1);
    const bx0 = b.x - pad;
    const by0 = b.y - pad;
    const bx1 = b.x + b.w + pad;
    const by1 = b.y + b.h + pad;
    if (!Number.isFinite(bx0) || !Number.isFinite(by0) || !Number.isFinite(bx1) || !Number.isFinite(by1)) continue;
    if (bx1 < viewX || by1 < viewY || bx0 > viewX + viewW || by0 > viewY + viewH) continue;

    let cx0 = Math.floor((bx0 - viewX) / cell);
    let cx1 = Math.floor((bx1 - viewX) / cell);
    if (cx0 > cols - 1 || cx1 < 0) continue;
    cx0 = Math.max(0, cx0);
    cx1 = Math.min(cols - 1, cx1);

    let cy0 = Math.floor((by0 - viewY) / cell);
    let cy1 = Math.floor((by1 - viewY) / cell);
    if (cy0 > rows - 1 || cy1 < 0) continue;
    cy0 = Math.max(0, cy0);
    cy1 = Math.min(rows - 1, cy1);

    for (let cy = cy0; cy <= cy1; cy += 1) {
      const cellY = viewY + cy * cell;
      for (let cx = cx0; cx <= cx1; cx += 1) {
        const cellX = viewX + cx * cell;
        const at = (cy * cols + cx) * samples;
        for (let j = 0; j < K; j += 1) {
          // Clamp to the view so the last (partial) cell cannot sample shapes
          // that live just outside a requested region.
          const y = Math.min(viewY + viewH - 1e-6, cellY + ((j + 0.5) * cell) / K);
          if (y < by0 || y > by1) continue;
          for (let i = 0; i < K; i += 1) {
            const x = Math.min(viewX + viewW - 1e-6, cellX + ((i + 0.5) * cell) / K);
            if (x < bx0 || x > bx1) continue;
            if (!objectHit(obj, x, y)) continue;
            const sampleAt = at + j * K + i;
            if (!paintedMask[sampleAt]) {
              paintedMask[sampleAt] = 1;
              counts[cy * cols + cx] += 1;
            }
            owner[cy * cols + cx] = z + 1;
          }
        }
      }
    }
  }

  const grid = [];
  for (let cy = 0; cy < rows; cy += 1) {
    let line = "";
    for (let cx = 0; cx < cols; cx += 1) {
      const at = cy * cols + cx;
      const painted = counts[at];
      if (mode === "ids") {
        line += painted ? LEGEND_CHARS[owner[at] - 1] ?? "?" : " ";
      } else if (mode === "plain") {
        line += painted ? "#" : " ";
      } else {
        line += shadeChar(painted, samples);
      }
    }
    grid.push(line);
  }

  const border = opts.border !== false;
  const lines = [];

  if (opts.header !== false) {
    const asked = cell !== requestedCell ? ` (auto, asked ${requestedCell}px)` : "";
    lines.push(
      `canvas ${scene.name ?? "main"}  ${canvasW}x${canvasH} px  ${objects.length} objects  background ${scene.background ?? "#ffffff"}`,
    );
    lines.push(
      `view ${viewW}x${viewH} px at ${viewX},${viewY}  cell ${cell}px${asked}  1 cell = ${cell}x${cell} px  mode ${mode}`,
    );
    if (region) {
      lines.push(
        `region ${viewX},${viewY} ${viewW}x${viewH} px  (column 0 = x ${viewX}, row 0 = y ${viewY}; clipped to the canvas)`,
      );
    }
  }

  if (opts.ruler !== false && cols > 0) {
    const tens = new Array(cols).fill(" ");
    const units = new Array(cols).fill(" ");
    for (let c = 0; c < cols; c += 1) {
      units[c] = String(c % 10);
      if (c % 10 === 0) {
        const label = String(Math.floor(c / 10));
        for (let k = 0; k < label.length && c + k < cols; k += 1) tens[c + k] = label[k];
      }
    }
    const indent = " ".repeat(4 + (border ? 1 : 0));
    lines.push(indent + tens.join(""));
    lines.push(indent + units.join(""));
  }

  if (border) {
    lines.push(`${" ".repeat(4)}+${"-".repeat(cols)}+`);
    grid.forEach((line, row) => lines.push(`${String(row).padStart(3, " ")} |${line}|`));
    lines.push(`${" ".repeat(4)}+${"-".repeat(cols)}+`);
  } else {
    grid.forEach((line, row) => lines.push(`${String(row).padStart(3, " ")} ${line}`));
  }

  // The legend follows the view: a cropped read should not advertise objects
  // that cannot appear in the grid. Letters still use the scene-wide index so
  // they match ids mode.
  const legend = [];
  for (let z = 0; z < objects.length; z += 1) {
    const obj = objects[z];
    if (!obj || typeof obj !== "object") continue;
    if (region) {
      const b = objectBBox(obj);
      if (![b.x, b.y, b.w, b.h].every(Number.isFinite)) continue;
      const ix1 = Math.min(b.x + b.w, viewX + viewW);
      const iy1 = Math.min(b.y + b.h, viewY + viewH);
      if (ix1 <= Math.max(b.x, viewX) || iy1 <= Math.max(b.y, viewY)) continue;
    }
    legend.push({ obj, z });
  }

  if (opts.legend !== false && legend.length > 0) {
    const shown = Math.min(legend.length, MAX_LEGEND_ROWS);
    lines.push("legend:");
    for (let k = 0; k < shown; k += 1) {
      const { obj, z } = legend[k];
      const b = objectBBox(obj);
      const ch = LEGEND_CHARS[z] ?? "?";
      const desc = truncate(describeObject(obj), 52);
      lines.push(
        `${ch}  ${String(obj.id ?? "?").slice(0, 10).padEnd(6)} ${String(obj.kind ?? "?").slice(0, 8).padEnd(8)} ${desc.padEnd(52)} ${boxText(b).padEnd(22)} ${paintText(obj)}`,
      );
    }
    if (legend.length > shown) lines.push(`... ${legend.length - shown} more objects not listed`);
  }

  if (opts.warnings !== false && Array.isArray(scene.objects)) {
    for (const warning of analyze(scene)) lines.push(`! ${warning}`);
  }

  lines.push('blank cells are background; characters rank coverage low->high: " .:-=+*#%@"');
  return lines.join("\n");
}

export function inspectPoint(scene, x, y, options = {}) {
  const px = Number(x);
  const py = Number(y);
  if (!Number.isFinite(px) || !Number.isFinite(py)) throw new Error("bad_point: x and y must be numbers");
  const opts = options ?? {};
  const hits = objectsAt(scene, px, py, {
    tolerance: Number(opts.tolerance) || 0,
    topmost: opts.topmost !== false,
  }).map((obj) => ({
    id: obj.id,
    kind: obj.kind,
    summary: describeObject(obj),
    z: obj.z,
  }));
  return { point: { x: px, y: py }, hits };
}

export function inspectRegion(scene, x, y, w, h, options = {}) {
  const rx = Number(x);
  const ry = Number(y);
  const rw = Number(w);
  const rh = Number(h);
  if (![rx, ry, rw, rh].every(Number.isFinite) || rw <= 0 || rh <= 0) {
    throw new Error("bad_region: x, y, w and h must be numbers with positive w and h");
  }
  const objects = Array.isArray(scene?.objects) ? scene.objects : [];
  const out = [];
  for (const obj of objects) {
    if (!obj || typeof obj !== "object") continue;
    const b = objectBBox(obj);
    if (![b.x, b.y, b.w, b.h].every(Number.isFinite)) continue;
    const ix = Math.max(b.x, rx);
    const iy = Math.max(b.y, ry);
    const ix1 = Math.min(b.x + b.w, rx + rw);
    const iy1 = Math.min(b.y + b.h, ry + rh);
    if (ix1 <= ix || iy1 <= iy) continue;
    out.push({
      id: obj.id,
      kind: obj.kind,
      summary: describeObject(obj),
      bbox: b,
      overlap: (ix1 - ix) * (iy1 - iy),
    });
  }
  return out;
}

export function asciiPreview(scene, options = {}) {
  return renderAscii(scene, { ...options, maxRows: 20, maxCols: 60, ruler: false, legend: false });
}
