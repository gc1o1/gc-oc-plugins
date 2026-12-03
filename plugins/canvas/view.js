// view.js — pure viewport maths for the TUI viewer's zoom and pan. The panel
// keeps the whole scene raster in memory and crops this rectangle out of it;
// the terminal image element then scales that crop to the panel.

export const ZOOM_LEVELS = [1, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32];

function numberOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

export function normalizeZoom(value) {
  const zoom = numberOr(value, 1);
  return zoom >= 1 ? zoom : 1;
}

// center is normalised scene coordinates (0..1). Keep the viewport wholly
// inside the scene, which also pins it to the middle when zoom is 1.
export function clampCenter(scene, zoom, center) {
  const z = normalizeZoom(zoom);
  const half = 0.5 / z;
  const x = numberOr(center?.x, 0.5);
  const y = numberOr(center?.y, 0.5);
  return {
    x: clamp(x, half, 1 - half),
    y: clamp(y, half, 1 - half),
  };
}

// Integer source-pixel rectangle for a zoom/pan pair. Floor/ceil the edges so
// the crop covers the visible viewport rather than clipping a pixel off it.
export function viewRect(scene, zoom, center) {
  const width = Math.max(1, Math.round(numberOr(scene?.width, 1)));
  const height = Math.max(1, Math.round(numberOr(scene?.height, 1)));
  const z = normalizeZoom(zoom);
  const c = clampCenter({ width, height }, z, center);
  const viewWidth = width / z;
  const viewHeight = height / z;

  let x = Math.floor(c.x * width - viewWidth / 2);
  let y = Math.floor(c.y * height - viewHeight / 2);
  x = clamp(x, 0, width - 1);
  y = clamp(y, 0, height - 1);
  const w = clamp(Math.ceil(c.x * width + viewWidth / 2) - x, 1, width - x);
  const h = clamp(Math.ceil(c.y * height + viewHeight / 2) - y, 1, height - y);
  return { x, y, w, h };
}

// Copy the rectangle out of an RGBA raster (the shape renderScene returns).
export function cropImage(image, rect) {
  if (!image || !(image.data instanceof Uint8Array)) throw new Error("bad_image: data must be a Uint8Array");
  const width = Math.max(1, Math.round(numberOr(image.width, 0)));
  const height = Math.max(1, Math.round(numberOr(image.height, 0)));
  if (image.data.length !== width * height * 4) throw new Error("bad_image: data must be width*height*4 RGBA bytes");

  const x = clamp(Math.round(numberOr(rect?.x, 0)), 0, width - 1);
  const y = clamp(Math.round(numberOr(rect?.y, 0)), 0, height - 1);
  const w = clamp(Math.round(numberOr(rect?.w, width)), 1, width - x);
  const h = clamp(Math.round(numberOr(rect?.h, height)), 1, height - y);

  const out = new Uint8Array(w * h * 4);
  const sourceStride = width * 4;
  const targetStride = w * 4;
  for (let row = 0; row < h; row += 1) {
    const from = (y + row) * sourceStride + x * 4;
    out.set(image.data.subarray(from, from + targetStride), row * targetStride);
  }
  return { width: w, height: h, data: out };
}

export function cropForView(image, zoom, center) {
  return cropImage(image, viewRect(image, zoom, center));
}
