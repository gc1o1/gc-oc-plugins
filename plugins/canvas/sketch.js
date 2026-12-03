// canvas/sketch.js — geometry and pixel helpers for the mouse drawing mode.
// The TUI half is hard to exercise headlessly, so the coordinate mapping and
// the live-stroke preview live here as pure functions and are unit tested.

import { colorToRgb } from "./scene.js";

// Replicates the host <image fit="fit"> placement in terminal cells. The host
// uses a cell aspect ratio of about 2 (twice as tall as wide); `fittedRect` is
// the fallback used when the renderable does not expose getFittedSize().
export function fittedRect(targetWidth, targetHeight, sourceWidth, sourceHeight, cellAspectRatio = 2) {
  const tw = Math.max(1, Math.floor(Number(targetWidth) || 1));
  const th = Math.max(1, Math.floor(Number(targetHeight) || 1));
  const sw = Math.max(1, Number(sourceWidth) || tw);
  const sh = Math.max(1, Number(sourceHeight) || th);
  const aspect = (sw / sh) * (Number(cellAspectRatio) || 2);

  let width = tw;
  let height = Math.max(1, Math.round(tw / aspect));
  if (height > th) {
    height = th;
    width = Math.max(1, Math.round(th * aspect));
  }
  return {
    x: Math.floor((tw - width) / 2),
    y: Math.floor((th - height) / 2),
    width,
    height,
  };
}

// Map an absolute terminal-cell point through a display rectangle into the
// scene crop. Returns null for clicks in the letterbox area. Cell centres are
// used (+0.5) so an edge cell maps to the edge of the scene rather than the
// whole first pixel.
export function mapPoint(point, target, view) {
  if (!point || !target || !view) return null;
  const fx = (Number(point.x) - Number(target.x) + 0.5) / Math.max(1, Number(target.width));
  const fy = (Number(point.y) - Number(target.y) + 0.5) / Math.max(1, Number(target.height));
  if (!(fx >= 0 && fx <= 1 && fy >= 0 && fy <= 1)) return null;
  const x = Math.round(Number(view.x) + fx * Math.max(1, Number(view.w)));
  const y = Math.round(Number(view.y) + fy * Math.max(1, Number(view.h)));
  return [x, y];
}

function setPixel(data, width, height, x, y, rgb, opacity) {
  if (x < 0 || y < 0 || x >= width || y >= height) return;
  const i = (y * width + x) * 4;
  if (opacity >= 1) {
    data[i] = rgb.r;
    data[i + 1] = rgb.g;
    data[i + 2] = rgb.b;
    data[i + 3] = 255;
    return;
  }
  const a = Math.max(0, Math.min(1, opacity));
  data[i] = Math.round(data[i] * (1 - a) + rgb.r * a);
  data[i + 1] = Math.round(data[i + 1] * (1 - a) + rgb.g * a);
  data[i + 2] = Math.round(data[i + 2] * (1 - a) + rgb.b * a);
  data[i + 3] = 255;
}

function strokeStyle(color, width, opacity) {
  let rgb;
  try {
    rgb = colorToRgb(String(color));
  } catch {
    rgb = { r: 229, g: 72, b: 77 };
  }
  if (![rgb.r, rgb.g, rgb.b].every(Number.isFinite)) rgb = { r: 229, g: 72, b: 77 };
  return {
    rgb,
    radius: Math.max(0.5, Number(width) / 2),
    opacity: Math.max(0, Math.min(1, Number(opacity))),
  };
}

// Paint a polyline onto `out` in place. `painted` is the number of leading
// points already on the raster: 0 paints the whole line, a larger value only
// paints the segments added since the last call. Live previews of a long
// freehand stroke use this to avoid repainting every segment on every update.
function paintStrokeInto(out, list, style, painted = 0) {
  const { rgb, radius, opacity } = style;
  const radiusSq = radius * radius;
  const drawDot = (cx, cy) => {
    const minX = Math.floor(cx - radius);
    const maxX = Math.ceil(cx + radius);
    const minY = Math.floor(cy - radius);
    const maxY = Math.ceil(cy + radius);
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const dx = x - cx;
        const dy = y - cy;
        if (dx * dx + dy * dy <= radiusSq) setPixel(out.data, out.width, out.height, x, y, rgb, opacity);
      }
    }
  };

  if (list.length === 1) {
    if (painted < 1) drawDot(Number(list[0][0]), Number(list[0][1]));
    return out;
  }

  const first = Math.max(1, Math.trunc(Number(painted) || 0));
  for (let index = first; index < list.length; index += 1) {
    const ax = Number(list[index - 1][0]);
    const ay = Number(list[index - 1][1]);
    const bx = Number(list[index][0]);
    const by = Number(list[index][1]);
    if (![ax, ay, bx, by].every(Number.isFinite)) continue;
    const dx = bx - ax;
    const dy = by - ay;
    const lengthSq = dx * dx + dy * dy;
    if (lengthSq === 0) {
      drawDot(ax, ay);
      continue;
    }
    const minX = Math.floor(Math.min(ax, bx) - radius);
    const maxX = Math.ceil(Math.max(ax, bx) + radius);
    const minY = Math.floor(Math.min(ay, by) - radius);
    const maxY = Math.ceil(Math.max(ay, by) + radius);
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / lengthSq));
        const px = ax + t * dx;
        const py = ay + t * dy;
        const ddx = x - px;
        const ddy = y - py;
        if (ddx * ddx + ddy * ddy <= radiusSq) setPixel(out.data, out.width, out.height, x, y, rgb, opacity);
      }
    }
  }
  return out;
}

// Return a copy of an RGBA raster with a freehand polyline painted on top.
// This is only a preview; the committed stroke is rendered by raster.js from
// the scene, so no preview pixels ever reach the saved canvas.
export function paintStroke(image, points, color, width = 3, opacity = 1) {
  if (!image?.data) return image;
  const out = { width: image.width, height: image.height, data: new Uint8Array(image.data) };
  const list = Array.isArray(points) ? points : [];
  if (!list.length) return out;
  paintStrokeInto(out, list, strokeStyle(color, width, opacity), 0);
  return out;
}

// Extend an already-painted preview in place. `painted` counts the leading
// points already on the raster, so a growing stroke only costs its newest
// segments instead of the whole polyline.
export function extendStroke(image, points, color, width = 3, opacity = 1, painted = 0) {
  if (!image?.data) return image;
  const list = Array.isArray(points) ? points : [];
  if (!list.length) return image;
  paintStrokeInto(image, list, strokeStyle(color, width, opacity), painted);
  return image;
}

// Build a clean semantic shape from a drag on the canvas. The TUI uses this
// for everything but freehand pen strokes and text, so the saved scene gets a
// rect/circle/ellipse/line/arrow instead of an opaque polyline. Style defaults
// keep the function usable from tests without the TUI.
export function shapeFromDrag(tool, start, end, style = {}) {
  if (!Array.isArray(start) || !Array.isArray(end)) return null;
  const sx = Math.round(Number(start[0]));
  const sy = Math.round(Number(start[1]));
  const ex = Math.round(Number(end[0]));
  const ey = Math.round(Number(end[1]));
  if (![sx, sy, ex, ey].every(Number.isFinite)) return null;

  const color = typeof style.color === "string" && style.color ? style.color : "#1f2328";
  const width = Math.max(1, Number(style.width) || 3);
  const opacity = Math.max(0, Math.min(1, Number(style.opacity ?? 1)));
  const dx = ex - sx;
  const dy = ey - sy;
  const aw = Math.abs(dx);
  const ah = Math.abs(dy);
  const common = { color, width, opacity };
  const id = String(tool ?? "").toLowerCase();

  if (id === "line" || id === "arrow") {
    if (Math.hypot(dx, dy) < 2) return null;
    const shape = { kind: id, x1: sx, y1: sy, x2: ex, y2: ey, ...common };
    if (id === "arrow") shape.head = Math.max(8, Math.round(4 * width));
    return shape;
  }

  if (id === "rect") {
    if (aw < 2 || ah < 2) return null;
    return { kind: "rect", x: Math.min(sx, ex), y: Math.min(sy, ey), w: aw, h: ah, ...common };
  }

  if (id === "circle") {
    // A circle starts at the click point and grows with the drag distance,
    // unlike the ellipse tool, which fits an oval inside the drag box.
    const radius = Math.round(Math.hypot(dx, dy));
    if (radius < 2) return null;
    return {
      kind: "circle",
      cx: sx,
      cy: sy,
      r: Math.max(1, radius),
      ...common,
    };
  }

  if (id === "ellipse") {
    if (aw < 2 || ah < 2) return null;
    return {
      kind: "ellipse",
      cx: Math.round((sx + ex) / 2),
      cy: Math.round((sy + ey) / 2),
      rx: Math.max(1, Math.round(aw / 2)),
      ry: Math.max(1, Math.round(ah / 2)),
      ...common,
    };
  }

  return null;
}

// A text label placed at a scene point. Text is a first-class scene object, so
// canvas_read and inspectPoint can identify the label without vision.
export function textShapeAt(point, text, style = {}) {
  if (!Array.isArray(point)) return null;
  const label = String(text ?? "");
  if (!label.trim()) return null;
  const x = Math.round(Number(point[0]));
  const y = Math.round(Number(point[1]));
  if (![x, y].every(Number.isFinite)) return null;
  return {
    kind: "text",
    x,
    y,
    text: label,
    scale: Math.max(1, Math.min(8, Math.round(Number(style.scale) || 2))),
    align: style.align === "center" || style.align === "right" ? style.align : "left",
    color: typeof style.color === "string" && style.color ? style.color : "#1f2328",
    width: 1,
    opacity: Math.max(0, Math.min(1, Number(style.opacity ?? 1))),
  };
}

function ellipseLoop(cx, cy, rx, ry) {
  const steps = Math.max(48, Math.min(256, Math.round((rx + ry) * 0.9)));
  const points = [];
  for (let index = 0; index <= steps; index += 1) {
    const angle = (index / steps) * Math.PI * 2;
    points.push([cx + Math.cos(angle) * rx, cy + Math.sin(angle) * ry]);
  }
  return points;
}

// Preview a semantic shape on a copied RGBA raster. Only the TUI's live
// preview uses this; the saved canvas is always rendered by raster.js from the
// scene, so preview pixels never reach disk.
export function paintShape(image, shape, options = {}) {
  if (!image?.data || !shape) return image;
  const color = shape.color ?? options.color ?? "#1f2328";
  const width = Math.max(1, Number(shape.width ?? options.width) || 3);
  const opacity = Math.max(0, Math.min(1, Number(shape.opacity ?? options.opacity ?? 1)));

  switch (shape.kind) {
    case "line":
      return paintStroke(image, [[shape.x1, shape.y1], [shape.x2, shape.y2]], color, width, opacity);
    case "arrow": {
      let out = paintStroke(image, [[shape.x1, shape.y1], [shape.x2, shape.y2]], color, width, opacity);
      const angle = Math.atan2(shape.y2 - shape.y1, shape.x2 - shape.x1);
      const head = Math.max(6, Number(shape.head) || Math.max(8, 4 * width));
      const spread = Math.PI / 7;
      out = paintStroke(
        out,
        [[shape.x2, shape.y2], [shape.x2 - Math.cos(angle - spread) * head, shape.y2 - Math.sin(angle - spread) * head]],
        color,
        width,
        opacity,
      );
      return paintStroke(
        out,
        [[shape.x2, shape.y2], [shape.x2 - Math.cos(angle + spread) * head, shape.y2 - Math.sin(angle + spread) * head]],
        color,
        width,
        opacity,
      );
    }
    case "rect":
      return paintStroke(
        image,
        [
          [shape.x, shape.y],
          [shape.x + shape.w, shape.y],
          [shape.x + shape.w, shape.y + shape.h],
          [shape.x, shape.y + shape.h],
          [shape.x, shape.y],
        ],
        color,
        width,
        opacity,
      );
    case "circle":
      return paintStroke(image, ellipseLoop(shape.cx, shape.cy, shape.r, shape.r), color, width, opacity);
    case "ellipse":
      return paintStroke(image, ellipseLoop(shape.cx, shape.cy, shape.rx, shape.ry), color, width, opacity);
    case "pixel": {
      const size = Math.max(1, Number(shape.size) || width);
      return paintStroke(image, [[shape.x + size / 2, shape.y + size / 2]], color, size, opacity);
    }
    case "polyline":
      return paintStroke(image, shape.points, color, width, opacity);
    default:
      return image;
  }
}
