// raster.js — pure-JS RGBA rasterizer + PNG writer for scene.js shapes.
// No native deps: supersampled coverage is accumulated with the shared
// geometry predicates from scene.js and the PNG is hand-framed around
// node:zlib. Used by the CLI whenever a caller wants a real image.

import { deflateSync } from "node:zlib";
import { FONT_ADVANCE, FONT_HEIGHT, FONT_ROWS } from "./font.js";
import { loadImage } from "./image.js";
import { colorToRgb, fillColorAt, fillDistance, objectBBox, objectHit, resolveColor, strokeDistance, textBlock } from "./scene.js";

const MAX_PNG_SIZE = 2000;
const MAX_PIXELS = 16_000_000;
// Subsample centres sit within ~0.71px of a pixel centre; 2px of slack is
// enough to classify a pixel as wholly inside/outside its shape's distance
// field, even for the ellipse's approximate distance.
const GUARD = 2;

function toRgb(value, fallback = "#000000") {
  const hex = resolveColor(value, fallback);
  return colorToRgb(hex ?? fallback);
}

function clampInt(value, lo, hi, fallback) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fallback;
}

// Composite a decoded image into the canvas. Sampling is bilinear on
// premultiplied alpha to avoid dark fringes around transparent edges; the
// object's opacity multiplies the source alpha. Returns a warning string when
// the file cannot be decoded, in which case a magenta placeholder is drawn.
function paintImage(data, width, height, obj, opacity) {
  const x = coordinate(obj.x);
  const y = coordinate(obj.y);
  const w = coordinate(obj.w);
  const h = coordinate(obj.h);
  if (!(w > 0) || !(h > 0)) return null;
  let img;
  try {
    img = loadImage(obj.src);
  } catch (error) {
    drawImagePlaceholder(data, width, height, x, y, w, h);
    return `image ${JSON.stringify(obj.src)}: ${error instanceof Error ? error.message : String(error)}`;
  }
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(width, Math.ceil(x + w));
  const y1 = Math.min(height, Math.ceil(y + h));
  const src = img.data;
  for (let py = y0; py < y1; py += 1) {
    const v = ((py + 0.5 - y) / h) * img.height - 0.5;
    const v0 = Math.floor(v);
    const fv = v - v0;
    for (let px = x0; px < x1; px += 1) {
      const u = ((px + 0.5 - x) / w) * img.width - 0.5;
      const u0 = Math.floor(u);
      const fu = u - u0;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let j = 0; j < 2; j += 1) {
        const sy = Math.max(0, Math.min(img.height - 1, v0 + j));
        const wy = j ? fv : 1 - fv;
        for (let i = 0; i < 2; i += 1) {
          const sx = Math.max(0, Math.min(img.width - 1, u0 + i));
          const wt = (i ? fu : 1 - fu) * wy;
          const at = (sy * img.width + sx) * 4;
          const alpha = (src[at + 3] / 255) * wt;
          r += src[at] * alpha;
          g += src[at + 1] * alpha;
          b += src[at + 2] * alpha;
          a += alpha;
        }
      }
      if (!(a > 0)) continue;
      blendPixel(data, (py * width + px) * 4, r / a, g / a, b / a, a * opacity, obj.blend);
    }
  }
  return null;
}

function drawImagePlaceholder(data, width, height, x, y, w, h) {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(width, Math.ceil(x + w));
  const y1 = Math.min(height, Math.ceil(y + h));
  if (x1 <= x0 || y1 <= y0) return;
  for (let py = y0; py < y1; py += 1) {
    for (let px = x0; px < x1; px += 1) {
      const edge = px < x0 + 2 || px >= x1 - 2 || py < y0 + 2 || py >= y1 - 2;
      const diagonal = Math.abs((px - x0) * (y1 - y0) - (py - y0) * (x1 - x0)) <= Math.max(x1 - x0, y1 - y0) * 2;
      if (edge || diagonal) blendPixel(data, (py * width + px) * 4, 255, 0, 255, edge ? 0.9 : 0.6);
    }
  }
}

// Clamp raw bbox coordinates before they reach Math.floor: corrupt scenes can
// carry absurd values and we never want to loop over a billion pixels.
function coordinate(value) {
  return Number.isFinite(value) ? Math.max(-1e6, Math.min(1e6, value)) : 0;
}

export function renderScene(scene, options = {}) {
  if (!scene || typeof scene !== "object") throw new Error("bad_scene: scene is not an object");
  const width = clampInt(scene.width, 1, 4000, 0);
  const height = clampInt(scene.height, 1, 4000, 0);
  if (!width || !height) throw new Error("bad_scene: width and height must be positive integers");
  if (width * height > MAX_PIXELS) throw new Error(`too_large: ${width}x${height} exceeds ${MAX_PIXELS} pixels`);

  const scale = clampInt(options.supersample ?? 3, 1, 4, 3);
  const data = new Uint8Array(width * height * 4);
  const bg = toRgb(scene.background, "#ffffff");
  for (let i = 0; i < data.length; i += 4) {
    data[i] = bg.r;
    data[i + 1] = bg.g;
    data[i + 2] = bg.b;
    data[i + 3] = 255;
  }

  const objects = Array.isArray(scene.objects) ? scene.objects : [];
  const warnings = [];
  for (const obj of objects) {
    const problem = paintObjectInto(data, width, height, obj, { supersample: scale });
    if (problem) warnings.push(problem);
  }
  return { width, height, data, warnings };
}

// Paint one normalized scene object into an existing opaque RGBA raster.
// Returns a warning string for an undecodable image, otherwise null. The TUI
// uses this to append new shapes to its cached raster instead of re-rendering
// the whole scene, which matters when the canvas contains a large image.
export function paintObjectInto(data, width, height, obj, options = {}) {
  const scale = clampInt(options.supersample ?? 3, 1, 4, 3);
  if (scale < 1 || scale > 4) throw new Error(`bad_supersample: ${scale}`);
  if (!(data instanceof Uint8Array) || data.length !== width * height * 4) {
    throw new Error("bad_raster: data must be width*height*4 RGBA bytes");
  }
  if (!obj || typeof obj !== "object") return null;
  // Instead of materialising a full width*ss layer per object, accumulate
  // that layer's ss x ss samples straight into canvas-space coverage counts
  // for the pixels in the object's clipped bbox: the same box downsample.
  const opacity = Math.max(0, Math.min(1, Number(obj.opacity ?? 1)));
  if (!(opacity > 0)) return null;

  if (obj.kind === "image") {
    return paintImage(data, width, height, obj, opacity);
  }

  const isText = obj.kind === "text";
  const isPixel = obj.kind === "pixel";
  const hasFill = Boolean(obj.fill);
  const hasStroke = !isText && !isPixel && Number(obj.width) > 0;
  if (!hasFill && !hasStroke && !isText && !isPixel) return null;

  // objectBBox doesn't include the stroke half-width for rect/circle/ellipse,
  // so pad by at least 2px (by half the stroke for thick lines, and by half
  // the feather ramp so a soft edge is not cut off at the bbox).
  const bbox = objectBBox(obj);
  const featherPad = Math.ceil((Number(obj.feather) || 0) / 2);
  const pad = Math.max(2, Math.ceil((Number(obj.width) || 1) / 2) + 1, featherPad + 1);
  const x0 = Math.max(0, Math.floor(coordinate(bbox.x - pad)));
  const y0 = Math.max(0, Math.floor(coordinate(bbox.y - pad)));
  const x1 = Math.min(width, Math.ceil(coordinate(bbox.x + bbox.w + pad)));
  const y1 = Math.min(height, Math.ceil(coordinate(bbox.y + bbox.h + pad)));
  if (x1 <= x0 || y1 <= y0) return null;

  const fill = hasFill && typeof obj.fill === "string" ? toRgb(obj.fill) : null;
  const gradient = hasFill && typeof obj.fill === "object" ? obj.fill : null;
  const stroke = toRgb(obj.color, "#000000");
  const blend = obj.blend ?? "normal";
  const feather = Math.max(0, Number(obj.feather) || 0);
  const inkHit = isText ? makeGlyphHit(obj) : isPixel ? (x, y) => objectHit(obj, x, y) : null;
  const step = 1 / scale;
  const hitScale = opacity / (scale * scale);
  const total = scale * scale;
  // A feathered edge needs fractional coverage, so the "wholly inside/outside"
  // guards widen by half the ramp; every other pixel falls through to sampling.
  const guard = GUARD + feather / 2;
  const halfStroke = (Number(obj.width) || 1) / 2;
  // A closed filled polyline/curve shares one boundary between fill and stroke,
  // so one distance scan serves both.
  const sharedBoundary =
    feather > 0 &&
    hasFill &&
    hasStroke &&
    (obj.kind === "polyline" || obj.kind === "curve") &&
    Boolean(obj.closed) &&
    !obj.dash &&
    Array.isArray(obj.points) &&
    obj.points.length > 2;

  for (let py = y0; py < y1; py += 1) {
    const cy = py + 0.5;
    for (let px = x0; px < x1; px += 1) {
      const at = (py * width + px) * 4;
      if (inkHit) {
        let inkHits = 0;
        for (let sy = 0; sy < scale; sy += 1) {
          const y = py + (sy + 0.5) * step;
          for (let sx = 0; sx < scale; sx += 1) {
            if (inkHit(px + (sx + 0.5) * step, y)) inkHits += 1;
          }
        }
        if (inkHits) blendPixel(data, at, stroke.r, stroke.g, stroke.b, inkHits * hitScale, blend);
        continue;
      }

      // Signed distances are 1-Lipschitz, so a pixel centre farther than
      // `guard` from the boundary is wholly inside or wholly outside: one probe
      // replaces the full sample grid there.
      const cx = px + 0.5;
      let fillCov = 0;
      let strokeCov = 0;
      let fillDone = !hasFill;
      let strokeDone = !hasStroke;
      if (hasFill) {
        const d = fillDistance(obj, cx, cy);
        if (d <= -guard) {
          fillCov = total;
          fillDone = true;
        } else if (d > guard) fillDone = true;
        if (sharedBoundary) {
          const sd = Math.abs(d) - halfStroke;
          if (sd <= -guard) {
            strokeCov = total;
            strokeDone = true;
          } else if (sd > guard) strokeDone = true;
        }
        // The stroke lives on the same boundary as the fill for these kinds, so
        // a pixel deep inside a filled shape can skip the segment scan entirely.
        if (hasStroke && !strokeDone && fillBoundsStroke(obj) && d <= -(guard + halfStroke)) strokeDone = true;
      }
      if (hasStroke && !strokeDone) {
        const d = strokeMiss(obj, cx, cy) ? Infinity : strokeDistance(obj, cx, cy);
        if (d <= -guard) {
          strokeCov = total;
          strokeDone = true;
        } else if (d > guard) strokeDone = true;
      }
      if (!(fillDone && strokeDone)) {
        for (let sy = 0; sy < scale; sy += 1) {
          const y = py + (sy + 0.5) * step;
          for (let sx = 0; sx < scale; sx += 1) {
            const x = px + (sx + 0.5) * step;
            if (sharedBoundary) {
              const d = fillDistance(obj, x, y);
              if (!fillDone) fillCov += featherCoverage(d, feather);
              if (!strokeDone) strokeCov += featherCoverage(Math.abs(d) - halfStroke, feather);
              continue;
            }
            if (!fillDone) {
              const d = fillDistance(obj, x, y);
              fillCov += feather > 0 ? featherCoverage(d, feather) : d <= 0 ? 1 : 0;
            }
            if (!strokeDone && !strokeMiss(obj, x, y)) {
              const d = strokeDistance(obj, x, y);
              strokeCov += feather > 0 ? featherCoverage(d, feather) : d <= 0 ? 1 : 0;
            }
          }
        }
      }
      if (fill && fillCov) blendPixel(data, at, fill.r, fill.g, fill.b, fillCov * hitScale, blend);
      else if (gradient && fillCov) {
        const rgb = fillColorAt(obj, cx, cy);
        if (rgb) blendPixel(data, at, rgb[0], rgb[1], rgb[2], fillCov * hitScale, blend);
      }
      if (hasStroke && strokeCov) blendPixel(data, at, stroke.r, stroke.g, stroke.b, strokeCov * hitScale, blend);
    }
  }
  return null;
}

// True when `next` is the same scene plus objects appended to the end. The TUI
// can then paint just the tail onto its cached raster; any removal, edit,
// resize or background change needs a full render.
export function sceneAppendOnly(previous, next) {
  if (!previous || !next) return false;
  if (previous.width !== next.width || previous.height !== next.height) return false;
  if ((previous.background ?? "#ffffff") !== (next.background ?? "#ffffff")) return false;
  const before = Array.isArray(previous.objects) ? previous.objects : [];
  const after = Array.isArray(next.objects) ? next.objects : [];
  if (after.length < before.length) return false;
  for (let i = 0; i < before.length; i += 1) {
    if (JSON.stringify(before[i]) !== JSON.stringify(after[i])) return false;
  }
  return true;
}

// Cheap conservative rejection for round strokes: |k-1| * min(rx,ry) is a
// lower bound on the distance to the boundary, so far pixels skip the full
// segment scan (circles are tessellated into up to 256 segments).
function strokeMiss(obj, x, y) {
  // The cheap test uses the unrotated circle/ellipse parameters; a rotated
  // shape must go through the full local-space segment scan.
  if (Number(obj.angle)) return false;
  const half = (Number(obj.width) || 1) / 2 + 0.5 + (Number(obj.feather) || 0) / 2;
  if (obj.kind === "circle") {
    return Math.abs(Math.hypot(x - obj.cx, y - obj.cy) - obj.r) > half;
  }
  if (obj.kind === "ellipse") {
    const rx = Number(obj.rx) || 0;
    const ry = Number(obj.ry) || 0;
    if (!(rx > 0) || !(ry > 0)) return false;
    const k = Math.hypot((x - obj.cx) / rx, (y - obj.cy) / ry);
    return Math.abs(k - 1) * Math.min(rx, ry) > half;
  }
  return false;
}

// Same test as scene.js's private glyphHit, but the text layout is computed
// once per object rather than once per sample (textBlock splits the string).
function makeGlyphHit(obj) {
  const block = textBlock(obj);
  const glyphStrings = block.lines.map((line) => line.text);
  return (x, y) => {
    if (x < block.x || y < block.y) return false;
    const row = Math.floor((y - block.y) / block.scale);
    const lineIndex = Math.floor(row / FONT_HEIGHT);
    if (lineIndex < 0 || lineIndex >= glyphStrings.length) return false;
    const localY = row - lineIndex * FONT_HEIGHT;
    const colPx = Math.floor((x - block.x) / block.scale);
    if (colPx < 0) return false;
    const charIndex = Math.floor(colPx / FONT_ADVANCE);
    const line = glyphStrings[lineIndex];
    if (charIndex >= line.length) return false;
    const glyph = FONT_ROWS[line.charCodeAt(charIndex) - 32];
    if (!glyph || localY >= glyph.length) return false;
    const bit = FONT_ADVANCE - 1 - (colPx % FONT_ADVANCE);
    return ((glyph[localY] >> bit) & 1) === 1;
  };
}

// Linear alpha ramp of width `feather`, centred on the signed-distance edge.
function featherCoverage(d, feather) {
  const a = 0.5 - d / feather;
  return a <= 0 ? 0 : a >= 1 ? 1 : a;
}

// Kinds whose fill boundary contains every stroked segment, so a pixel that is
// far inside the fill cannot be touched by the stroke.
function fillBoundsStroke(obj) {
  if (obj.kind === "rect" || obj.kind === "circle") return true;
  return (obj.kind === "polyline" || obj.kind === "curve") && Array.isArray(obj.points) && obj.points.length > 2;
}

// Blend the source channel over the destination channel for one blend mode.
// `normal` is handled by the caller so its arithmetic stays byte-identical.
function blendChannel(s, d, mode) {
  const sn = s / 255;
  const dn = d / 255;
  if (mode === "multiply") return sn * dn * 255;
  if (mode === "screen") return (1 - (1 - sn) * (1 - dn)) * 255;
  if (mode === "overlay") return (dn < 0.5 ? 2 * sn * dn : 1 - 2 * (1 - sn) * (1 - dn)) * 255;
  return s;
}

// Source-over onto an opaque destination. The alpha of the destination stays
// 255, so only the colour channels need the blend. Non-normal modes first map
// source and destination through the blend formula, then composite normally.
function blendPixel(data, at, r, g, b, alpha, mode = "normal") {
  if (alpha <= 0) return;
  if (mode === "normal") {
    if (alpha >= 1) {
      data[at] = r;
      data[at + 1] = g;
      data[at + 2] = b;
      return;
    }
    const keep = 1 - alpha;
    data[at] = (r * alpha + data[at] * keep + 0.5) | 0;
    data[at + 1] = (g * alpha + data[at + 1] * keep + 0.5) | 0;
    data[at + 2] = (b * alpha + data[at + 2] * keep + 0.5) | 0;
    return;
  }
  const keep = 1 - alpha;
  data[at] = (blendChannel(r, data[at], mode) * alpha + data[at] * keep + 0.5) | 0;
  data[at + 1] = (blendChannel(g, data[at + 1], mode) * alpha + data[at + 1] * keep + 0.5) | 0;
  data[at + 2] = (blendChannel(b, data[at + 2], mode) * alpha + data[at + 2] * keep + 0.5) | 0;
}

// ---------------------------------------------------------------------------
// PNG

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, payload) {
  const body = Buffer.concat([Buffer.from(type, "ascii"), payload]);
  const chunk = Buffer.alloc(body.length + 8);
  chunk.writeUInt32BE(payload.length, 0);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(body), body.length + 4);
  return chunk;
}

export function encodePng({ width, height, data } = {}, options = {}) {
  // Screens re-encode on every pan/drag and only need a small file; exports
  // and scene loads keep the default maximum compression.
  const requested = Number(options.level ?? 9);
  const level = Number.isFinite(requested) ? Math.max(0, Math.min(9, Math.round(requested))) : 9;
  const w = Math.round(Number(width));
  const h = Math.round(Number(height));
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new Error("bad_png: width and height must be positive integers");
  }
  if (w > MAX_PNG_SIZE || h > MAX_PNG_SIZE) {
    throw new Error(`too_large: ${w}x${h} exceeds the ${MAX_PNG_SIZE}x${MAX_PNG_SIZE} PNG limit`);
  }
  if (!(data instanceof Uint8Array) || data.length !== w * h * 4) {
    throw new Error("bad_png: data must be a Uint8Array of width*height*4 RGBA bytes");
  }

  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: none
    Buffer.from(data.buffer, data.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filtering
  ihdr[12] = 0; // no interlace

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
