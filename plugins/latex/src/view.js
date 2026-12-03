// Pure viewport maths for the page viewer's zoom and pan.
export const ZOOM_LEVELS = [1, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32];

const numberOr = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));

// Bounds are the same for a decoded page on every frame, so memoize the scan.
const boundsCache = new WeakMap();

// Non-background ink in a decoded RGBA image, padded slightly and clamped to
// the page. The background is the average of the four corner pixels; a pixel
// counts as ink when it is opaque and differs from that average on a channel.
export function contentBounds(image) {
  const width = Math.max(0, Math.round(numberOr(image?.width, 0)));
  const height = Math.max(0, Math.round(numberOr(image?.height, 0)));
  const full = { x: 0, y: 0, w: width, h: height };
  const data = image?.data;
  if (!(data instanceof Uint8Array) || width < 1 || height < 1 || data.length !== width * height * 4) return full;
  const cached = boundsCache.get(image);
  if (cached) return cached;
  const stride = width * 4;
  const corners = [0, (width - 1) * 4, (height - 1) * stride, (height - 1) * stride + (width - 1) * 4];
  let bgR = 0, bgG = 0, bgB = 0;
  for (const at of corners) { bgR += data[at]; bgG += data[at + 1]; bgB += data[at + 2]; }
  bgR /= corners.length; bgG /= corners.length; bgB /= corners.length;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    for (let x = 0; x < width; x += 1) {
      const at = row + x * 4;
      if (data[at + 3] <= 31) continue;
      const difference = Math.max(Math.abs(data[at] - bgR), Math.abs(data[at + 1] - bgG), Math.abs(data[at + 2] - bgB));
      if (difference <= 28) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  let bounds = full;
  if (maxX >= minX && maxY >= minY) {
    const pad = Math.max(1, Math.round(width * 0.01));
    const x = Math.max(0, minX - pad);
    const y = Math.max(0, minY - pad);
    const right = Math.min(width, maxX + 1 + pad);
    const bottom = Math.min(height, maxY + 1 + pad);
    bounds = { x, y, w: right - x, h: bottom - y };
  }
  boundsCache.set(image, bounds);
  return bounds;
}

export function normalizeZoom(value) {
  const zoom = numberOr(value, 1);
  return zoom >= 1 ? zoom : 1;
}

// The viewport is represented by a crop in image pixels, not by an unclamped
// centre. This matters at 1x: a centre of zero still displays the top crop.
export function pageRect(image, cols, rows, fit, zoom, center) {
  const z = normalizeZoom(zoom);
  const aspect = Math.max(0.2, cols / Math.max(1, rows * 2));
  const textBounds = fit === "text" ? contentBounds(image) : null;
  let baseW = image.width;
  let baseH = image.height;
  if (fit === "width") {
    baseH = Math.min(image.height, image.width / aspect);
  } else if (textBounds) {
    baseW = clamp(textBounds.w, 1, image.width);
    baseH = Math.min(image.height, baseW / aspect);
  } else if (fit === "page") {
    // At 1x the viewport may extend beyond the paper on one axis. Preserve
    // that extra space as zoom grows, until the paper fills that axis too.
    const pageAspect = Math.max(1, cols) / Math.max(1, rows * 2);
    baseW = Math.max(image.width, image.height * pageAspect);
    baseH = Math.max(image.height, image.width / pageAspect);
  }
  const w = Math.max(1, Math.min(image.width, Math.round(baseW / z)));
  const h = Math.max(1, Math.min(image.height, Math.round(baseH / z)));
  let x = clamp(Math.round(numberOr(center?.x, 0.5) * image.width - w / 2), 0, image.width - w);
  if (textBounds) {
    // Keep the whole viewport inside the text column, including when zoomed.
    const lo = textBounds.x + w / 2;
    const hi = textBounds.x + textBounds.w - w / 2;
    const mapped = clamp(numberOr(center?.x, 0.5) * image.width, Math.min(lo, hi), Math.max(lo, hi));
    x = clamp(Math.round(mapped - w / 2), textBounds.x, Math.max(textBounds.x, textBounds.x + textBounds.w - w));
  }
  return {
    x,
    y: clamp(Math.round(numberOr(center?.y, 0.5) * image.height - h / 2), 0, image.height - h),
    w, h,
  };
}

// Centre that puts the text viewport at the text block's top edge, or at its
// bottom edge when paging backwards, so a page turn starts where text starts.
export function textColumnCenter(image, cols, rows, zoom, atBottom = false) {
  const bounds = contentBounds(image);
  const { h } = pageRect(image, cols, rows, "text", zoom, { x: 0.5, y: 0 });
  const maxY = Math.max(0, image.height - h);
  const top = Math.min(maxY, Math.max(0, bounds.y));
  const bottom = Math.min(maxY, Math.max(0, bounds.y + bounds.h - h));
  const y = atBottom ? bottom : top;
  return {
    x: (bounds.x + bounds.w / 2) / Math.max(1, image.width),
    y: (y + h / 2) / Math.max(1, image.height),
  };
}

// Return null only at a true page boundary, otherwise a new normalized centre.
export function scrollCenter(image, rect, direction) {
  const maxY = image.height - rect.h;
  if ((direction < 0 && rect.y <= 0) || (direction > 0 && rect.y >= maxY)) return null;
  const step = Math.max(1, Math.round(rect.h * 0.15));
  const y = clamp(rect.y + Math.sign(direction) * step, 0, maxY);
  return (y + rect.h / 2) / image.height;
}

// One full viewport in either direction. Return null only when the viewport
// already shows that edge of the page, so the caller can turn the page.
export function screenCenter(image, rect, direction = 1) {
  const maxY = image.height - rect.h;
  if ((direction < 0 && rect.y <= 0) || (direction > 0 && rect.y >= maxY)) return null;
  const y = clamp(rect.y + Math.sign(direction) * Math.max(1, rect.h), 0, maxY);
  return (y + rect.h / 2) / image.height;
}

export function clampCenter(scene, zoom, center) {
  const half = 0.5 / normalizeZoom(zoom);
  return {
    x: clamp(numberOr(center?.x, 0.5), half, 1 - half),
    y: clamp(numberOr(center?.y, 0.5), half, 1 - half),
  };
}

export function viewRect(scene, zoom, center) {
  const width = Math.max(1, Math.round(numberOr(scene?.width, 1)));
  const height = Math.max(1, Math.round(numberOr(scene?.height, 1)));
  const z = normalizeZoom(zoom);
  const c = clampCenter({ width, height }, z, center);
  const viewWidth = width / z;
  const viewHeight = height / z;
  let x = clamp(Math.floor(c.x * width - viewWidth / 2), 0, width - 1);
  let y = clamp(Math.floor(c.y * height - viewHeight / 2), 0, height - 1);
  const w = clamp(Math.ceil(c.x * width + viewWidth / 2) - x, 1, width - x);
  const h = clamp(Math.ceil(c.y * height + viewHeight / 2) - y, 1, height - y);
  return { x, y, w, h };
}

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
