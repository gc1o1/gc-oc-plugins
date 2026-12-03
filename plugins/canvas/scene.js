// canvas/scene.js — the pure scene model behind every canvas tool: shapes in,
// validated shapes out, plus the geometry predicates both renderers share.
// No I/O, no dependencies: raster.js, ascii.js, store.js and the tests all sit
// on top of this file. Coordinates are pixels, y grows downward, and the
// origin is the top-left corner.

import { FONT_ADVANCE, FONT_HEIGHT, FONT_ROWS } from "./font.js";

export const SCENE_VERSION = 1;
export const DEFAULT_WIDTH = 960;
export const DEFAULT_HEIGHT = 540;
export const MAX_DIMENSION = 4000;
export const MAX_OBJECTS = 2000;

export const PALETTE = {
  black: "#000000",
  white: "#ffffff",
  red: "#d62728",
  green: "#2ca02c",
  blue: "#1f77b4",
  yellow: "#f2c200",
  orange: "#ff7f0e",
  purple: "#9467bd",
  cyan: "#17becf",
  magenta: "#e377c2",
  brown: "#8c564b",
  pink: "#ff9ec7",
  gray: "#7f7f7f",
  grey: "#7f7f7f",
  lightgray: "#d9d9d9",
  lightgrey: "#d9d9d9",
  darkgray: "#404040",
  darkgrey: "#404040",
  navy: "#08306b",
  teal: "#008080",
  olive: "#808000",
  lime: "#7fff00",
  maroon: "#800000",
  gold: "#d4af37",
  silver: "#c0c0c0",
  none: null,
};

const KIND_ALIASES = {
  line: "line",
  arrow: "arrow",
  rect: "rect",
  rectangle: "rect",
  box: "rect",
  square: "rect",
  circle: "circle",
  round: "circle",
  dot: "circle",
  ellipse: "ellipse",
  oval: "ellipse",
  pixel: "pixel",
  point: "pixel",
  px: "pixel",
  text: "text",
  label: "text",
  string: "text",
  word: "text",
  polyline: "polyline",
  path: "polyline",
  polygon: "polyline",
  triangle: "polyline",
  curve: "curve",
  spline: "curve",
  image: "image",
  img: "image",
  picture: "image",
  photo: "image",
};

const ID_PREFIX = {
  line: "l",
  arrow: "a",
  rect: "r",
  circle: "c",
  ellipse: "e",
  pixel: "p",
  text: "t",
  polyline: "y",
  curve: "u",
  image: "i",
};

// Rotation applies to shapes whose stored geometry can be queried in local
// space. Circles are rotation-invariant, and text/pixel/image ignore `angle`.
const ROTATABLE_KINDS = new Set(["line", "arrow", "rect", "ellipse", "polyline", "curve"]);

// Feather is a soft edge around painted geometry; text/pixel/image have no
// distance-field edge to soften.
const FEATHER_KINDS = new Set(["line", "arrow", "rect", "circle", "ellipse", "polyline", "curve"]);

const BLEND_MODES = ["normal", "multiply", "screen", "overlay"];

export function shapeKinds() {
  return Object.keys(ID_PREFIX);
}

// ---------------------------------------------------------------------------
// colours

export function resolveColor(value, fallback = "#000000") {
  if (value == null) return fallback;
  if (typeof value !== "string") throw new Error("bad_color: colour must be a string");
  const key = value.trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(PALETTE, key)) return PALETTE[key];
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/.exec(key);
  if (m) {
    const hex = m[1];
    if (hex.length === 3) return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
    return `#${hex}`;
  }
  throw new Error(`bad_color: unknown colour ${JSON.stringify(value)} (use #rrggbb or one of ${Object.keys(PALETTE).join(", ")})`);
}

export function colorToRgb(color) {
  const hex = color.replace("#", "");
  return {
    r: parseInt(hex.slice(0, 2), 16),
    g: parseInt(hex.slice(2, 4), 16),
    b: parseInt(hex.slice(4, 6), 16),
  };
}

export function luminance(color) {
  const { r, g, b } = colorToRgb(color);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

// ---------------------------------------------------------------------------
// fills (plain colours and gradients)

// A fill is either a resolved colour string or a normalised gradient object.
// Gradient geometry lives in the shape's unrotated local space, so a rotated
// shape carries its gradient with it.
export function normalizeFill(value) {
  if (typeof value === "string") return resolveColor(value, null);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("bad_fill: fill must be a colour string or a gradient object");
  }
  const type = String(value.type ?? "").trim().toLowerCase();
  if (type !== "linear" && type !== "radial") {
    throw new Error(`bad_fill: gradient \`type\` must be linear or radial, got ${JSON.stringify(value.type)}`);
  }
  const stops = normalizeStops(value.stops);
  if (type === "linear") {
    return { type, from: normalizePoint(value.from, "from"), to: normalizePoint(value.to, "to"), stops };
  }
  const radius = value.radius ?? value.r;
  const rx = value.rx ?? radius;
  const ry = value.ry ?? radius;
  if (rx == null || ry == null) throw new Error("bad_fill: radial gradient needs `radius` or `rx`/`ry`");
  return {
    type,
    center: normalizePoint(value.center, "center"),
    rx: Math.max(0, pos(rx, "radius")),
    ry: Math.max(0, pos(ry, "ry")),
    stops,
  };
}

function normalizeStops(value) {
  if (!Array.isArray(value) || value.length < 2) throw new Error("bad_fill: gradient needs at least 2 stops");
  const stops = value.map((entry) => {
    if (!Array.isArray(entry) || entry.length < 2) throw new Error("bad_fill: each stop must be [offset, colour]");
    const offset = Math.max(0, Math.min(1, num(entry[0], "stops[].offset", 0)));
    return { offset, color: resolveColor(entry[1], null) };
  });
  stops.sort((a, b) => a.offset - b.offset);
  return stops;
}

function normalizePoint(value, field) {
  if (Array.isArray(value) && value.length >= 2) return [pos(value[0], field), pos(value[1], field)];
  if (value && typeof value === "object") return [pos(value.x, field), pos(value.y, field)];
  throw new Error(`bad_fill: gradient \`${field}\` must be [x,y] or {x,y}`);
}

function normalizeFeather(value, kind) {
  if (value == null || !FEATHER_KINDS.has(kind)) return null;
  return Math.max(0, num(value, "feather", 0));
}

function normalizeBlend(value) {
  if (value == null) return null;
  const mode = String(value).trim().toLowerCase();
  if (!BLEND_MODES.includes(mode)) throw new Error(`bad_shape: \`blend\` must be one of ${BLEND_MODES.join(", ")}`);
  return mode === "normal" ? null : mode;
}

const GRADIENT_CACHE = new WeakMap();

function planPoint(value) {
  if (Array.isArray(value)) return [Number(value[0]) || 0, Number(value[1]) || 0];
  if (value && typeof value === "object") return [Number(value.x) || 0, Number(value.y) || 0];
  return [0, 0];
}

// Precompute the gradient axis once per fill object: everything the per-pixel
// evaluator needs, including resolved stop colours.
function gradientPlan(fill) {
  if (!fill || typeof fill !== "object") return null;
  let plan = GRADIENT_CACHE.get(fill);
  if (plan !== undefined) return plan;
  const stops = (Array.isArray(fill.stops) ? fill.stops : [])
    .map((stop) => {
      const offset = Array.isArray(stop) ? Number(stop[0]) : Number(stop?.offset);
      const color = Array.isArray(stop) ? stop[1] : stop?.color;
      const rgb = colorToRgb(resolveColor(color, "#000000"));
      return {
        offset: Number.isFinite(offset) ? Math.max(0, Math.min(1, offset)) : 0,
        rgb: [rgb.r, rgb.g, rgb.b],
      };
    })
    .sort((a, b) => a.offset - b.offset);
  if (stops.length < 2) {
    plan = null;
  } else if (String(fill.type ?? "").toLowerCase() === "linear") {
    const from = planPoint(fill.from);
    const to = planPoint(fill.to);
    const dx = to[0] - from[0];
    const dy = to[1] - from[1];
    plan = { type: "linear", from, dx, dy, len2: dx * dx + dy * dy || 1e-12, stops };
  } else {
    plan = {
      type: "radial",
      center: planPoint(fill.center),
      rx: Math.abs(Number(fill.rx ?? fill.radius ?? fill.r)) || 1e-6,
      ry: Math.abs(Number(fill.ry ?? fill.radius ?? fill.r)) || 1e-6,
      stops,
    };
  }
  GRADIENT_CACHE.set(fill, plan);
  return plan;
}

// sRGB interpolation between sorted stops, clamped outside the stop range.
function sampleStops(stops, t) {
  const first = stops[0];
  if (t <= first.offset) return first.rgb;
  const last = stops[stops.length - 1];
  if (t >= last.offset) return last.rgb;
  for (let i = 1; i < stops.length; i += 1) {
    const hi = stops[i];
    if (t > hi.offset) continue;
    const lo = stops[i - 1];
    const span = hi.offset - lo.offset;
    if (span <= 0) return hi.rgb;
    const u = (t - lo.offset) / span;
    return [
      lo.rgb[0] + (hi.rgb[0] - lo.rgb[0]) * u,
      lo.rgb[1] + (hi.rgb[1] - lo.rgb[1]) * u,
      lo.rgb[2] + (hi.rgb[2] - lo.rgb[2]) * u,
    ];
  }
  return last.rgb;
}

// Evaluate a gradient fill at a canvas point. Returns [r,g,b] in sRGB (floats)
// or null when the object's fill is a plain colour. The query point is mapped
// into the shape's local frame first, matching fillDistance/strokeDistance.
export function fillColorAt(obj, x, y) {
  const plan = gradientPlan(obj?.fill);
  if (!plan) return null;
  const [lx, ly] = toLocal(obj, x, y);
  let t;
  if (plan.type === "linear") {
    t = ((lx - plan.from[0]) * plan.dx + (ly - plan.from[1]) * plan.dy) / plan.len2;
  } else {
    t = Math.hypot((lx - plan.center[0]) / plan.rx, (ly - plan.center[1]) / plan.ry);
  }
  return sampleStops(plan.stops, t);
}

// ---------------------------------------------------------------------------
// numbers and ids

function num(value, field, fallback) {
  if (value == null) {
    if (fallback == null) throw new Error(`bad_shape: \`${field}\` is required`);
    return fallback;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`bad_shape: \`${field}\` must be a number`);
  return n;
}

function pos(value, field, fallback) {
  return Math.round(num(value, field, fallback) * 100) / 100;
}

function clampDim(n) {
  return Math.max(0, Math.min(MAX_DIMENSION, n));
}

export function sanitizeName(name, fallback = "main") {
  const raw = String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return raw || fallback;
}

export function nextId(scene, kind) {
  const prefix = ID_PREFIX[kind] || "o";
  let id;
  do {
    scene.seq += 1;
    id = `${prefix}${scene.seq}`;
  } while (scene.objects.some((o) => o.id === id));
  return id;
}

// ---------------------------------------------------------------------------
// scene construction

export function emptyScene({ name = "main", width = DEFAULT_WIDTH, height = DEFAULT_HEIGHT, background = "#ffffff" } = {}) {
  return {
    version: SCENE_VERSION,
    name: sanitizeName(name),
    width: Math.round(Math.min(MAX_DIMENSION, Math.max(16, Number(width) || DEFAULT_WIDTH))),
    height: Math.round(Math.min(MAX_DIMENSION, Math.max(16, Number(height) || DEFAULT_HEIGHT))),
    background: resolveColor(background, "#ffffff"),
    objects: [],
    seq: 0,
    updatedAt: new Date().toISOString(),
  };
}

export function normalizeScene(raw) {
  if (!raw || typeof raw !== "object") throw new Error("bad_scene: canvas state is not an object");
  const base = emptyScene({
    name: raw.name ?? "main",
    width: raw.width ?? DEFAULT_WIDTH,
    height: raw.height ?? DEFAULT_HEIGHT,
    background: raw.background ?? "#ffffff",
  });
  const objects = [];
  const seen = new Set();
  let maxSeq = Number.isFinite(raw.seq) ? Number(raw.seq) : 0;
  for (const obj of Array.isArray(raw.objects) ? raw.objects : []) {
    if (!obj || typeof obj !== "object") continue;
    if (objects.length >= MAX_OBJECTS) break;
    if (typeof obj.kind !== "string") continue;
    const copy = { ...obj };
    const prefix = ID_PREFIX[copy.kind] || "o";
    let id = typeof copy.id === "string" && copy.id ? copy.id : `${prefix}${++maxSeq}`;
    // A hand-edited file can repeat an id. Keep every shape by giving later
    // duplicates a fresh id instead of silently dropping content.
    while (seen.has(id)) id = `${prefix}${++maxSeq}`;
    copy.id = id;
    const m = /(\d+)$/.exec(id);
    if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
    seen.add(id);
    objects.push(copy);
  }
  return { ...base, objects, seq: maxSeq, updatedAt: raw.updatedAt ?? base.updatedAt };
}

export function cloneScene(scene) {
  return JSON.parse(JSON.stringify(scene));
}

export function snapshot(scene) {
  return {
    width: scene.width,
    height: scene.height,
    background: scene.background,
    objects: JSON.parse(JSON.stringify(scene.objects)),
    seq: scene.seq,
  };
}

export function restoreSnapshot(scene, snap) {
  scene.width = snap.width;
  scene.height = snap.height;
  scene.background = snap.background;
  scene.objects = JSON.parse(JSON.stringify(snap.objects));
  scene.seq = snap.seq;
  return scene;
}

// ---------------------------------------------------------------------------
// shape normalisation

export function normalizeShape(input) {
  if (!input || typeof input !== "object") throw new Error("bad_shape: each shape must be an object");
  const rawKind = String(input.kind ?? input.type ?? input.shape ?? "").trim().toLowerCase();
  const kind = KIND_ALIASES[rawKind];
  if (!kind) {
    throw new Error(`bad_shape: unknown kind ${JSON.stringify(input.kind ?? input.type)} (use ${shapeKinds().join(", ")})`);
  }
  const color = resolveColor(input.color ?? input.stroke, "#000000");
  const width = clampDim(num(input.width, "width", 1));
  const dash = normalizeDash(input.dash);
  const opacity = Math.max(0, Math.min(1, num(input.opacity, "opacity", 1)));
  const feather = normalizeFeather(input.feather, kind);
  const blend = normalizeBlend(input.blend);
  const common = { kind, color, width: Math.max(0.5, width), dash, opacity };
  if (feather != null) common.feather = feather;
  if (blend) common.blend = blend;
  if (input.id != null && typeof input.id !== "string") throw new Error("bad_shape: `id` must be a string");
  const rotation = rotationFields(input, kind);

  switch (kind) {
    case "line":
    case "arrow": {
      const shape = {
        ...common,
        ...rotation,
        x1: pos(input.x1 ?? input.x, "x1"),
        y1: pos(input.y1 ?? input.y, "y1"),
        x2: pos(input.x2 ?? input.x, "x2"),
        y2: pos(input.y2 ?? input.y, "y2"),
      };
      if (kind === "arrow") shape.head = clampDim(num(input.head, "head", Math.max(8, shape.width * 4)));
      return maybeId(shape, input);
    }
    case "rect": {
      const w = input.w ?? input.width2 ?? input.size;
      const h = rawKind === "square" && input.h == null ? w : (input.h ?? input.height2 ?? input.size);
      const shape = {
        ...common,
        ...rotation,
        x: pos(input.x, "x", 0),
        y: pos(input.y, "y", 0),
        w: clampDim(pos(w, "w")),
        h: clampDim(pos(h, "h")),
        radius: clampDim(num(input.radius ?? input.rx, "radius", 0)),
      };
      shape.fill = input.fill == null || input.filled === false ? null : normalizeFill(input.fill);
      return maybeId(shape, input);
    }
    case "circle": {
      const shape = {
        ...common,
        cx: pos(input.cx ?? input.x, "cx", 0),
        cy: pos(input.cy ?? input.y, "cy", 0),
        r: clampDim(num(input.r ?? input.radius ?? input.size, "r", 0)),
      };
      shape.fill = input.fill == null || input.filled === false ? null : normalizeFill(input.fill);
      return maybeId(shape, input);
    }
    case "ellipse": {
      const shape = {
        ...common,
        ...rotation,
        cx: pos(input.cx ?? input.x, "cx", 0),
        cy: pos(input.cy ?? input.y, "cy", 0),
        rx: clampDim(num(input.rx ?? input.w, "rx", 0)),
        ry: clampDim(num(input.ry ?? input.h, "ry", 0)),
      };
      shape.fill = input.fill == null || input.filled === false ? null : normalizeFill(input.fill);
      return maybeId(shape, input);
    }
    case "pixel": {
      const shape = {
        ...common,
        x: Math.round(num(input.x, "x", 0)),
        y: Math.round(num(input.y, "y", 0)),
        size: Math.max(1, Math.round(num(input.size, "size", 1))),
      };
      shape.dash = null;
      return maybeId(shape, input);
    }
    case "text": {
      const text = String(input.text ?? input.label ?? input.value ?? "");
      const shape = {
        ...common,
        x: pos(input.x, "x", 0),
        y: pos(input.y, "y", 0),
        text,
        scale: Math.max(1, Math.min(8, Math.round(num(input.scale ?? input.size, "scale", 1)))),
        align: normalizeAlign(input.align),
      };
      shape.fill = input.fill == null ? null : normalizeFill(input.fill);
      shape.dash = null;
      return maybeId(shape, input);
    }
    case "image": {
      const src = String(input.src ?? input.path ?? input.file ?? "").trim();
      if (!src) throw new Error("bad_shape: image needs a `src` file path");
      const shape = {
        ...common,
        x: pos(input.x, "x", 0),
        y: pos(input.y, "y", 0),
        w: clampDim(pos(input.w ?? input.width2, "w", 0)),
        h: clampDim(pos(input.h ?? input.height2, "h", 0)),
        src,
      };
      shape.width = 0;
      shape.dash = null;
      shape.fill = null;
      return maybeId(shape, input);
    }
    case "polyline": {
      const pts = Array.isArray(input.points) ? input.points : [];
      if (pts.length < 2) throw new Error("bad_shape: polyline needs at least 2 points");
      const points = pts.map((pt) => {
        if (Array.isArray(pt)) return [pos(pt[0], "points[]"), pos(pt[1], "points[]")];
        if (pt && typeof pt === "object") return [pos(pt.x, "points[].x"), pos(pt.y, "points[].y")];
        throw new Error("bad_shape: each point must be [x,y] or {x,y}");
      });
      const shape = {
        ...common,
        ...rotation,
        points,
        closed: Boolean(input.closed ?? input.fill != null),
      };
      shape.fill = input.fill == null ? null : normalizeFill(input.fill);
      return maybeId(shape, input);
    }
    case "curve": {
      const pts = Array.isArray(input.points) ? input.points : [];
      if (pts.length < 2) throw new Error("bad_shape: curve needs at least 2 points");
      const points = pts.map((pt) => {
        if (Array.isArray(pt)) return [pos(pt[0], "points[]"), pos(pt[1], "points[]")];
        if (pt && typeof pt === "object") return [pos(pt.x, "points[].x"), pos(pt.y, "points[].y")];
        throw new Error("bad_shape: each point must be [x,y] or {x,y}");
      });
      const shape = {
        ...common,
        ...rotation,
        points,
        closed: Boolean(input.closed ?? false),
        tension: Math.max(0, Math.min(1, num(input.tension, "tension", 0.5))),
      };
      shape.fill = input.fill == null ? null : normalizeFill(input.fill);
      return maybeId(shape, input);
    }
    default:
      throw new Error(`bad_shape: unhandled kind ${kind}`);
  }
}

function normalizeAlign(value) {
  const align = String(value ?? "left").trim().toLowerCase();
  if (align === "left" || align === "start") return "left";
  if (align === "center" || align === "middle") return "center";
  if (align === "right" || align === "end") return "right";
  throw new Error("bad_shape: `align` must be left, center or right");
}

function normalizeDash(value) {
  if (value == null || value === false) return null;
  if (value === true) return [6, 4];
  const list = Array.isArray(value) ? value : [value];
  const dash = list.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 0);
  if (dash.length === 0 || dash.every((n) => n === 0)) return null;
  return dash;
}

function maybeId(shape, input) {
  if (input.id != null) shape.id = input.id;
  return shape;
}

// `angle` is clockwise degrees; normalising keeps stored scenes readable
// (0..180 stays positive, 180..360 becomes negative).
function normalizeAngle(value) {
  const raw = num(value, "angle", 0);
  const turn = ((raw % 360) + 360) % 360;
  return turn > 180 ? turn - 360 : turn;
}

function normalizeOrigin(value) {
  if (Array.isArray(value)) return [pos(value[0], "origin[0]"), pos(value[1], "origin[1]")];
  if (value && typeof value === "object") return [pos(value.x, "origin.x"), pos(value.y, "origin.y")];
  throw new Error("bad_shape: `origin` must be [x,y] or {x,y}");
}

// Only rotatable kinds keep `angle`/`origin`; other kinds ignore them so an
// existing payload that happens to carry an angle keeps its old rendering.
function rotationFields(input, kind) {
  if (!ROTATABLE_KINDS.has(kind)) return {};
  const angle = normalizeAngle(input.angle);
  if (input.angle == null && input.origin == null) return {};
  const rotation = { angle };
  if (input.origin != null) rotation.origin = normalizeOrigin(input.origin);
  return rotation;
}

// ---------------------------------------------------------------------------
// text metrics

export function textBlock(obj) {
  const text = String(obj.text ?? "");
  const scale = Math.max(1, Math.round(obj?.scale ?? 1));
  const lines = text.split("\n");
  const lineHeight = FONT_HEIGHT * scale;
  const plan = lines.map((line) => ({ text: line, width: line.length * FONT_ADVANCE * scale }));
  const width = Math.max(0, ...plan.map((l) => l.width));
  const height = lines.length * lineHeight;
  let x0 = obj.x ?? 0;
  if (obj.align === "center") x0 -= width / 2;
  else if (obj.align === "right") x0 -= width;
  return { lines: plan, scale, lineHeight, width, height, x: x0, y: obj.y ?? 0 };
}

// ---------------------------------------------------------------------------
// bounding boxes

function baseBBox(obj) {
  const pad = (obj.width ?? 1) / 2;
  switch (obj.kind) {
    case "rect":
    case "image":
      return { x: obj.x, y: obj.y, w: obj.w, h: obj.h };
    case "circle":
      return { x: obj.cx - obj.r, y: obj.cy - obj.r, w: obj.r * 2, h: obj.r * 2 };
    case "ellipse":
      return { x: obj.cx - obj.rx, y: obj.cy - obj.ry, w: obj.rx * 2, h: obj.ry * 2 };
    case "pixel":
      return { x: obj.x, y: obj.y, w: obj.size ?? 1, h: obj.size ?? 1 };
    case "text": {
      const block = textBlock(obj);
      return { x: block.x, y: block.y, w: block.width, h: block.height };
    }
    case "line":
    case "arrow": {
      const xs = [obj.x1, obj.x2];
      const ys = [obj.y1, obj.y2];
      const pad2 = obj.kind === "arrow" ? (obj.head ?? 8) : pad;
      return {
        x: Math.min(...xs) - Math.max(pad, pad2),
        y: Math.min(...ys) - Math.max(pad, pad2),
        w: Math.abs(obj.x2 - obj.x1) + 2 * Math.max(pad, pad2),
        h: Math.abs(obj.y2 - obj.y1) + 2 * Math.max(pad, pad2),
      };
    }
    case "polyline": {
      const xs = obj.points.map((p) => p[0]);
      const ys = obj.points.map((p) => p[1]);
      return {
        x: Math.min(...xs) - pad,
        y: Math.min(...ys) - pad,
        w: Math.max(...xs) - Math.min(...xs) + 2 * pad,
        h: Math.max(...ys) - Math.min(...ys) + 2 * pad,
      };
    }
    case "curve": {
      const pts = curvePoints(obj);
      if (!pts.length) return { x: 0, y: 0, w: 0, h: 0 };
      const xs = pts.map((p) => p[0]);
      const ys = pts.map((p) => p[1]);
      return {
        x: Math.min(...xs) - pad,
        y: Math.min(...ys) - pad,
        w: Math.max(...xs) - Math.min(...xs) + 2 * pad,
        h: Math.max(...ys) - Math.min(...ys) + 2 * pad,
      };
    }
    default:
      return { x: 0, y: 0, w: 0, h: 0 };
  }
}

function rotationAngle(obj) {
  return Number(obj?.angle) || 0;
}

// The default rotation centre is the middle of the shape's own geometry, so
// rotating does not move a centred shape. An explicit `origin` overrides it.
function rotationCenter(obj) {
  const origin = obj?.origin;
  if (Array.isArray(origin) && Number.isFinite(origin[0]) && Number.isFinite(origin[1])) return origin;
  const box = baseBBox(obj);
  return [box.x + box.w / 2, box.y + box.h / 2];
}

// Map a canvas point into the shape's unrotated frame. Rotation is an
// isometry, so every distance predicate can keep working on the stored
// geometry and only the query point moves.
export function toLocal(obj, x, y) {
  const angle = rotationAngle(obj);
  if (!angle || !ROTATABLE_KINDS.has(obj?.kind)) return [x, y];
  const [cx, cy] = rotationCenter(obj);
  const rad = (-angle * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = x - cx;
  const dy = y - cy;
  return [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos];
}

export function objectBBox(obj) {
  const box = baseBBox(obj);
  const angle = rotationAngle(obj);
  if (!angle || !ROTATABLE_KINDS.has(obj?.kind)) return box;
  const [cx, cy] = rotationCenter(obj);
  const rad = (angle * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const corners = [
    [box.x, box.y],
    [box.x + box.w, box.y],
    [box.x + box.w, box.y + box.h],
    [box.x, box.y + box.h],
  ];
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const [x, y] of corners) {
    const dx = x - cx;
    const dy = y - cy;
    const rx = cx + dx * cos - dy * sin;
    const ry = cy + dx * sin + dy * cos;
    x1 = Math.min(x1, rx);
    y1 = Math.min(y1, ry);
    x2 = Math.max(x2, rx);
    y2 = Math.max(y2, ry);
  }
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

export function contentBounds(scene) {
  if (!scene.objects.length) return null;
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const obj of scene.objects) {
    const b = objectBBox(obj);
    x1 = Math.min(x1, b.x);
    y1 = Math.min(y1, b.y);
    x2 = Math.max(x2, b.x + b.w);
    y2 = Math.max(y2, b.y + b.h);
  }
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

// ---------------------------------------------------------------------------
// geometry predicates (shared by ascii.js and raster.js)

const SEGMENT_CACHE = new WeakMap();
const OUTLINE_CACHE = new WeakMap();
const FILL_SEGMENT_CACHE = new WeakMap();
const SEGMENT_TREE = new WeakMap();

// Bounding-volume tree over a segment list: branch-and-bound distance queries
// cut the linear scan that dominates polygon/curve hit tests.
function bboxDistance2(node, x, y) {
  const dx = x < node.x1 ? node.x1 - x : x > node.x2 ? x - node.x2 : 0;
  const dy = y < node.y1 ? node.y1 - y : y > node.y2 ? y - node.y2 : 0;
  return dx * dx + dy * dy;
}

function buildSegmentTree(segs, lo, hi) {
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (let i = lo; i < hi; i += 1) {
    const [ax, ay, bx, by] = segs[i];
    if (ax < x1) x1 = ax;
    if (bx < x1) x1 = bx;
    if (ax > x2) x2 = ax;
    if (bx > x2) x2 = bx;
    if (ay < y1) y1 = ay;
    if (by < y1) y1 = by;
    if (ay > y2) y2 = ay;
    if (by > y2) y2 = by;
  }
  if (hi - lo <= 4) return { x1, y1, x2, y2, lo, hi, left: null, right: null };
  const mid = (lo + hi) >> 1;
  return { x1, y1, x2, y2, lo: -1, hi: -1, left: buildSegmentTree(segs, lo, mid), right: buildSegmentTree(segs, mid, hi) };
}

function nearestSegmentDistance(node, segs, x, y, best) {
  if (bboxDistance2(node, x, y) >= best * best) return best;
  if (node.lo >= 0) {
    for (let i = node.lo; i < node.hi; i += 1) {
      const [x1, y1, x2, y2] = segs[i];
      const d = distToSegment(x, y, x1, y1, x2, y2);
      if (d < best) best = d;
    }
    return best;
  }
  // Visit the nearer child first; its tighter `best` prunes the other one.
  if (bboxDistance2(node.left, x, y) <= bboxDistance2(node.right, x, y)) {
    best = nearestSegmentDistance(node.left, segs, x, y, best);
    return nearestSegmentDistance(node.right, segs, x, y, best);
  }
  best = nearestSegmentDistance(node.right, segs, x, y, best);
  return nearestSegmentDistance(node.left, segs, x, y, best);
}

function minSegmentDistance(segs, x, y) {
  if (!segs.length) return Infinity;
  let tree = SEGMENT_TREE.get(segs);
  if (tree === undefined) {
    tree = buildSegmentTree(segs, 0, segs.length);
    SEGMENT_TREE.set(segs, tree);
  }
  return nearestSegmentDistance(tree, segs, x, y, Infinity);
}

// Dash-free outline, cached per object so the fill distance, the stroke and
// the BVH all share one segment list.
function rawOutlineSegments(obj) {
  let segs = OUTLINE_CACHE.get(obj);
  if (!segs) {
    segs = outlineSegments(obj);
    OUTLINE_CACHE.set(obj, segs);
  }
  return segs;
}

// The closed chain that bounds a polygon/curve fill (the implicit closing edge
// is part of the filled region even for an open polyline).
function fillBoundarySegments(obj) {
  let segs = FILL_SEGMENT_CACHE.get(obj);
  if (!segs) {
    const pts = obj.kind === "curve" ? curvePoints(obj) : Array.isArray(obj.points) ? obj.points : [];
    segs = [];
    for (let i = 1; i < pts.length; i += 1) {
      segs.push([pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]]);
    }
    if (pts.length > 2) {
      segs.push([pts[pts.length - 1][0], pts[pts.length - 1][1], pts[0][0], pts[0][1]]);
    }
    FILL_SEGMENT_CACHE.set(obj, segs);
  }
  return segs;
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - x1) * dx + (py - y1) * dy) / len2;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function pointInPolygon(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// ---------------------------------------------------------------------------
// curves

const CURVE_CACHE = new WeakMap();
// Dense enough for smooth strokes, small enough that a hit test stays cheap.
const CURVE_MAX_SAMPLES = 400;

function cubicAt(b0, b1, b2, b3, t) {
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const c = 3 * u * t * t;
  const d = t * t * t;
  return [
    a * b0[0] + b * b1[0] + c * b2[0] + d * b3[0],
    a * b0[1] + b * b1[1] + c * b2[1] + d * b3[1],
  ];
}

// Standard Catmull-Rom -> cubic Bezier conversion. `tension` 0 makes the
// control points collapse onto the endpoints (straight segments) and 0.5 is
// the classic spline; open ends duplicate the first/last point as tangents.
function curveSpans(points, closed, tension) {
  const n = points.length;
  const k = 2 * Math.max(0, Math.min(1, tension));
  const spans = [];
  const count = closed ? n : n - 1;
  for (let i = 0; i < count; i += 1) {
    const p0 = points[closed ? (i - 1 + n) % n : Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[closed ? (i + 1) % n : i + 1];
    const p3 = points[closed ? (i + 2) % n : Math.min(n - 1, i + 2)];
    const b1 = [p1[0] + ((p2[0] - p0[0]) * k) / 6, p1[1] + ((p2[1] - p0[1]) * k) / 6];
    const b2 = [p2[0] - ((p3[0] - p1[0]) * k) / 6, p2[1] - ((p3[1] - p1[1]) * k) / 6];
    const hull =
      Math.hypot(b1[0] - p1[0], b1[1] - p1[1]) +
      Math.hypot(b2[0] - b1[0], b2[1] - b1[1]) +
      Math.hypot(p2[0] - b2[0], p2[1] - b2[1]);
    spans.push({ b0: [p1[0], p1[1]], b1, b2, b3: [p2[0], p2[1]], samples: Math.max(4, Math.min(24, Math.round(hull / 4))) });
  }
  return spans;
}

function sampleCurve(obj) {
  const points = (Array.isArray(obj?.points) ? obj.points : [])
    .filter((p) => Array.isArray(p) && p.length >= 2)
    .map(([x, y]) => [Number(x) || 0, Number(y) || 0]);
  if (points.length < 2) return points;
  const closed = Boolean(obj.closed);
  const tension = Number.isFinite(Number(obj.tension)) ? Number(obj.tension) : 0.5;
  const spans = curveSpans(points, closed, tension);
  const total = spans.reduce((sum, span) => sum + span.samples, 0);
  const factor = total > CURVE_MAX_SAMPLES ? CURVE_MAX_SAMPLES / total : 1;
  const sampled = [];
  for (const span of spans) {
    const steps = Math.max(1, Math.floor(span.samples * factor));
    for (let i = 0; i < steps; i += 1) sampled.push(cubicAt(span.b0, span.b1, span.b2, span.b3, i / steps));
  }
  // An open curve ends exactly on its last control point.
  if (!closed) sampled.push(points[points.length - 1]);
  return sampled;
}

// Sampled Catmull-Rom polyline for one curve object, cached per object.
export function curvePoints(obj) {
  let sampled = CURVE_CACHE.get(obj);
  if (!sampled) {
    sampled = sampleCurve(obj);
    CURVE_CACHE.set(obj, sampled);
  }
  return sampled;
}

function dashSegments(segs, dash) {
  if (!dash) return segs;
  const total = dash.reduce((a, b) => a + b, 0);
  if (total <= 0) return segs;
  const out = [];
  let idx = 0;
  let remaining = dash[0];
  let on = true;
  for (const seg of segs) {
    const [x1, y1, x2, y2] = seg;
    const len = Math.hypot(x2 - x1, y2 - y1);
    let t0 = 0;
    while (t0 < len - 1e-9) {
      const step = Math.min(remaining, len - t0);
      const t1 = t0 + step;
      if (on) {
        out.push([
          x1 + ((x2 - x1) * t0) / len,
          y1 + ((y2 - y1) * t0) / len,
          x1 + ((x2 - x1) * t1) / len,
          y1 + ((y2 - y1) * t1) / len,
        ]);
      }
      t0 = t1;
      remaining -= step;
      if (remaining <= 1e-9) {
        idx = (idx + 1) % dash.length;
        remaining = dash[idx];
        on = !on;
      }
    }
  }
  return out;
}

function outlineSegments(obj) {
  switch (obj.kind) {
    case "line":
      return [[obj.x1, obj.y1, obj.x2, obj.y2]];
    case "rect": {
      const { x, y, w, h } = obj;
      return [
        [x, y, x + w, y],
        [x + w, y, x + w, y + h],
        [x + w, y + h, x, y + h],
        [x, y + h, x, y],
      ];
    }
    case "circle":
    case "ellipse": {
      const rx = obj.kind === "circle" ? obj.r : obj.rx;
      const ry = obj.kind === "circle" ? obj.r : obj.ry;
      const n = Math.max(24, Math.min(256, Math.round((rx + ry) * 0.9)));
      const segs = [];
      for (let i = 0; i < n; i += 1) {
        const a1 = (i / n) * Math.PI * 2;
        const a2 = ((i + 1) / n) * Math.PI * 2;
        segs.push([
          obj.cx + Math.cos(a1) * rx,
          obj.cy + Math.sin(a1) * ry,
          obj.cx + Math.cos(a2) * rx,
          obj.cy + Math.sin(a2) * ry,
        ]);
      }
      return segs;
    }
    case "polyline": {
      const segs = [];
      for (let i = 1; i < obj.points.length; i += 1) {
        segs.push([...obj.points[i - 1], ...obj.points[i]]);
      }
      if (obj.closed && obj.points.length > 2) {
        const first = obj.points[0];
        const last = obj.points[obj.points.length - 1];
        segs.push([last[0], last[1], first[0], first[1]]);
      }
      return segs;
    }
    case "curve": {
      const pts = curvePoints(obj);
      const segs = [];
      for (let i = 1; i < pts.length; i += 1) {
        segs.push([...pts[i - 1], ...pts[i]]);
      }
      if (obj.closed && pts.length > 2) {
        segs.push([...pts[pts.length - 1], ...pts[0]]);
      }
      return segs;
    }
    case "arrow": {
      const { x1, y1, x2, y2 } = obj;
      const ang = Math.atan2(y2 - y1, x2 - x1);
      const len = Math.max(6, obj.head ?? 8);
      const spread = Math.PI / 7;
      return [
        [x1, y1, x2, y2],
        [x2, y2, x2 - Math.cos(ang - spread) * len, y2 - Math.sin(ang - spread) * len],
        [x2, y2, x2 - Math.cos(ang + spread) * len, y2 - Math.sin(ang + spread) * len],
      ];
    }
    default:
      return [];
  }
}

export function strokeSegments(obj) {
  let geo = SEGMENT_CACHE.get(obj);
  if (!geo) {
    geo = dashSegments(rawOutlineSegments(obj), obj.dash ?? null);
    SEGMENT_CACHE.set(obj, geo);
  }
  return geo;
}

// Signed distance to a circle/ellipse boundary, negative inside. The ellipse
// form is the standard first-order approximation and is accurate near the edge.
function ellipseBoundaryDistance(obj, x, y) {
  if (obj.kind === "circle") return Math.hypot(x - obj.cx, y - obj.cy) - obj.r;
  const rx = obj.rx || 1e-6;
  const ry = obj.ry || 1e-6;
  const dx = (x - obj.cx) / rx;
  const dy = (y - obj.cy) / ry;
  const k = Math.hypot(dx, dy);
  const gx = dx / rx;
  const gy = dy / ry;
  const g = Math.hypot(gx, gy) || 1e-6;
  return (k - 1) / g;
}

// Distance to the closed chain through `pts` (the implicit closing edge is
// part of a polygon fill even when the stored polyline is open).
function polygonBoundaryDistance(obj, x, y) {
  const segs = fillBoundarySegments(obj);
  if (segs.length < 3) return 1;
  return minSegmentDistance(segs, x, y);
}

// Signed distance to the closest stroked segment: negative means the point is
// inside the painted stroke band. The query point is moved into the shape's
// unrotated frame, so rotation costs nothing extra here.
export function strokeDistance(obj, x, y) {
  const [lx, ly] = toLocal(obj, x, y);
  // A feathered round stroke only needs the analytic boundary distance; the
  // tessellated scan would cost up to 256 segment tests per sample.
  if ((Number(obj.feather) || 0) > 0 && (obj.kind === "circle" || obj.kind === "ellipse")) {
    return Math.abs(ellipseBoundaryDistance(obj, lx, ly)) - (obj.width ?? 1) / 2;
  }
  const segs = strokeSegments(obj);
  if (!segs.length) return Infinity;
  return minSegmentDistance(segs, lx, ly) - (obj.width ?? 1) / 2;
}

export function fillDistance(obj, x, y) {
  const [lx, ly] = toLocal(obj, x, y);
  return localFillDistance(obj, lx, ly);
}

function localFillDistance(obj, x, y) {
  switch (obj.kind) {
    case "rect":
    case "image": {
      const cx = obj.x + obj.w / 2;
      const cy = obj.y + obj.h / 2;
      const dx = Math.abs(x - cx) - obj.w / 2;
      const dy = Math.abs(y - cy) - obj.h / 2;
      const d = Math.max(dx, dy);
      if ((obj.radius ?? 0) > 0) {
        const r = obj.radius;
        const qx = Math.abs(x - cx) - (obj.w / 2 - r);
        const qy = Math.abs(y - cy) - (obj.h / 2 - r);
        return Math.min(Math.max(qx, qy), 0) + Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - r;
      }
      return d;
    }
    case "circle":
    case "ellipse":
      return ellipseBoundaryDistance(obj, x, y);
    case "pixel":
      return Math.max(obj.x - x, x - (obj.x + (obj.size ?? 1)), obj.y - y, y - (obj.y + (obj.size ?? 1))) > 0 ? 1 : -1;
    case "polyline": {
      if (!Array.isArray(obj.points) || obj.points.length < 3) return 1;
      const d = polygonBoundaryDistance(obj, x, y);
      return pointInPolygon(x, y, obj.points) ? -d : d;
    }
    case "curve": {
      if (fillBoundarySegments(obj).length < 3) return 1;
      const d = polygonBoundaryDistance(obj, x, y);
      return pointInPolygon(x, y, curvePoints(obj)) ? -d : d;
    }
    case "text": {
      return glyphHit(obj, x, y) ? -1 : 1;
    }
    default:
      return 1;
  }
}

function glyphHit(obj, x, y) {
  const block = textBlock(obj);
  if (x < block.x || y < block.y) return false;
  const scale = block.scale;
  const row = Math.floor((y - block.y) / scale);
  const lineIndex = Math.floor(row / FONT_HEIGHT);
  if (lineIndex < 0 || lineIndex >= block.lines.length) return false;
  const localY = row - lineIndex * FONT_HEIGHT;
  const colPx = Math.floor((x - block.x) / scale);
  if (colPx < 0) return false;
  const charIndex = Math.floor(colPx / FONT_ADVANCE);
  const line = block.lines[lineIndex];
  if (charIndex >= line.text.length) return false;
  const glyph = FONT_ROWS[line.text.charCodeAt(charIndex) - 32];
  if (!glyph || localY >= glyph.length) return false;
  const bit = FONT_ADVANCE - 1 - (colPx % FONT_ADVANCE);
  return ((glyph[localY] >> bit) & 1) === 1;
}

// True when the point lands on anything the shape paints.
export function objectHit(obj, x, y, tolerance = 0) {
  if (obj.opacity === 0) return false;
  const tol = tolerance || 0;
  if (obj.fill && fillDistance(obj, x, y) <= tol) return true;
  if (obj.kind === "image") {
    return x >= obj.x - tol && x <= obj.x + obj.w + tol && y >= obj.y - tol && y <= obj.y + obj.h + tol;
  }
  if (obj.kind === "text" || obj.kind === "pixel") {
    if (obj.kind === "pixel") {
      const s = obj.size ?? 1;
      return x >= obj.x - tol && x <= obj.x + s + tol && y >= obj.y - tol && y <= obj.y + s + tol;
    }
    return glyphHit(obj, x, y);
  }
  if ((obj.width ?? 0) <= 0) return false;
  return strokeDistance(obj, x, y) <= tol;
}

export function objectsAt(scene, x, y, { tolerance = 0, topmost = true } = {}) {
  const hits = [];
  for (let i = scene.objects.length - 1; i >= 0; i -= 1) {
    const obj = scene.objects[i];
    if (objectHit(obj, x, y, tolerance)) hits.push({ ...obj, z: i, distance: objectHit(obj, x, y, tolerance) ? 0 : 0 });
  }
  if (!topmost) hits.reverse();
  return hits;
}

// ---------------------------------------------------------------------------
// editing

export function addShapes(scene, shapes, { replace = false } = {}) {
  if (!Array.isArray(shapes)) throw new Error("bad_shape: `shapes` must be an array");
  if (scene.objects.length + shapes.length > MAX_OBJECTS) throw new Error(`too_many_shapes: canvas limit is ${MAX_OBJECTS} objects`);
  const added = [];
  for (const input of shapes) {
    const shape = normalizeShape(input);
    if (shape.id) {
      const at = scene.objects.findIndex((o) => o.id === shape.id);
      if (at >= 0) {
        if (!replace) throw new Error(`duplicate_id: ${shape.id} already exists (pass replace:true to overwrite it)`);
        shape.kind = shape.kind;
        scene.objects[at] = shape;
        added.push(shape);
        continue;
      }
    } else {
      shape.id = nextId(scene, shape.kind);
    }
    scene.objects.push(shape);
    added.push(shape);
  }
  scene.updatedAt = new Date().toISOString();
  return added;
}

export function deleteObjects(scene, ids) {
  const set = new Set(Array.isArray(ids) ? ids : [ids]);
  const before = scene.objects.length;
  scene.objects = scene.objects.filter((o) => !set.has(o.id));
  scene.updatedAt = new Date().toISOString();
  return before - scene.objects.length;
}

export function moveObjects(scene, ids, dx, dy) {
  const set = new Set(Array.isArray(ids) ? ids : [ids]);
  const deltaX = Number(dx) || 0;
  const deltaY = Number(dy) || 0;
  let moved = 0;
  for (const obj of scene.objects) {
    if (!set.has(obj.id)) continue;
    moved += 1;
    switch (obj.kind) {
      case "line":
      case "arrow":
        obj.x1 += deltaX;
        obj.y1 += deltaY;
        obj.x2 += deltaX;
        obj.y2 += deltaY;
        break;
      case "rect":
      case "image":
      case "pixel":
      case "text":
        obj.x += deltaX;
        obj.y += deltaY;
        break;
      case "circle":
      case "ellipse":
        obj.cx += deltaX;
        obj.cy += deltaY;
        break;
      case "polyline":
      case "curve":
        obj.points = obj.points.map(([x, y]) => [x + deltaX, y + deltaY]);
        break;
      default:
        break;
    }
    // An explicit rotation centre is part of the shape, so it travels with it.
    if (Array.isArray(obj.origin)) obj.origin = [obj.origin[0] + deltaX, obj.origin[1] + deltaY];
    // The geometry caches are keyed by object identity; a move invalidates them.
    SEGMENT_CACHE.delete(obj);
    CURVE_CACHE.delete(obj);
    OUTLINE_CACHE.delete(obj);
    FILL_SEGMENT_CACHE.delete(obj);
  }
  scene.updatedAt = new Date().toISOString();
  return moved;
}

export function clearScene(scene) {
  const n = scene.objects.length;
  scene.objects = [];
  scene.updatedAt = new Date().toISOString();
  return n;
}

// ---------------------------------------------------------------------------
// analysis

export function analyze(scene) {
  const warnings = [];
  const { width, height } = scene;
  if (!scene.objects.length) {
    warnings.push("canvas is empty");
    return warnings;
  }
  for (const obj of scene.objects) {
    const b = objectBBox(obj);
    const off = b.x + b.w < 0 || b.y + b.h < 0 || b.x > width || b.y > height;
    if (off) warnings.push(`${obj.id}: entirely outside the canvas (${fmtBox(b)}) and will not be visible`);
    else if (b.x < 0 || b.y < 0 || b.x + b.w > width || b.y + b.h > height) {
      warnings.push(`${obj.id}: clipped by the canvas edge (${fmtBox(b)} vs ${width}x${height})`);
    }
    if (obj.kind === "text" && !String(obj.text ?? "").trim()) warnings.push(`${obj.id}: text is empty`);
    if (obj.kind === "line" && obj.x1 === obj.x2 && obj.y1 === obj.y2) warnings.push(`${obj.id}: zero-length line`);
    if (obj.kind === "rect" && (obj.w === 0 || obj.h === 0) && !obj.fill) warnings.push(`${obj.id}: rect has zero width or height`);
    if (obj.kind === "image" && (obj.w <= 0 || obj.h <= 0)) warnings.push(`${obj.id}: image has zero width or height`);
    if ((obj.kind === "circle" && obj.r === 0) || (obj.kind === "ellipse" && (obj.rx === 0 || obj.ry === 0))) {
      warnings.push(`${obj.id}: zero-radius ${obj.kind}`);
    }
  }
  // Text-on-text overlaps make labels unreadable.
  const texts = scene.objects.filter((o) => o.kind === "text");
  for (let i = 0; i < texts.length; i += 1) {
    for (let j = i + 1; j < texts.length; j += 1) {
      const a = objectBBox(texts[i]);
      const b = objectBBox(texts[j]);
      if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) {
        warnings.push(`${texts[i].id} and ${texts[j].id}: labels overlap`);
      }
    }
  }
  // Shapes fully hidden behind a later filled shape.
  for (let i = 0; i < scene.objects.length; i += 1) {
    const obj = scene.objects[i];
    const b = objectBBox(obj);
    for (let j = i + 1; j < scene.objects.length; j += 1) {
      const cover = scene.objects[j];
      if (!cover.fill) continue;
      const cb = objectBBox(cover);
      if (b.x >= cb.x && b.y >= cb.y && b.x + b.w <= cb.x + cb.w && b.y + b.h <= cb.y + cb.h) {
        warnings.push(`${obj.id}: hidden behind the fill of ${cover.id} (later shapes paint on top)`);
        break;
      }
    }
  }
  if (scene.objects.length > 400) warnings.push(`${scene.objects.length} objects: consider reading a region or using ids mode`);
  return warnings;
}

function fmtBox(b) {
  return `${round(b.x)},${round(b.y)} ${round(b.w)}x${round(b.h)}`;
}

function round(n) {
  return Math.round(n * 10) / 10;
}

export function describeObject(obj) {
  const text = describeBase(obj);
  const notes = [];
  const angle = rotationAngle(obj);
  if (angle && ROTATABLE_KINDS.has(obj?.kind)) notes.push(`rotated ${round(angle)}deg`);
  const feather = Number(obj?.feather) || 0;
  if (feather > 0) notes.push(`feather ${round(feather)}px`);
  if (obj?.blend && obj.blend !== "normal") notes.push(`${obj.blend} blend`);
  return notes.length ? `${text} ${notes.join(" ")}` : text;
}

function describeFill(fill) {
  if (!fill) return "";
  if (typeof fill === "string") return ` fill ${fill}`;
  return ` fill ${fill.type ?? "linear"} gradient`;
}

function describeBase(obj) {
  switch (obj.kind) {
    case "line":
    case "arrow":
      return `${obj.kind} (${round(obj.x1)},${round(obj.y1)})->(${round(obj.x2)},${round(obj.y2)})`;
    case "rect":
      return `rect ${round(obj.x)},${round(obj.y)} ${round(obj.w)}x${round(obj.h)}${describeFill(obj.fill)}`;
    case "image": {
      const src = String(obj.src ?? "");
      const shown = src.length > 48 ? `${src.slice(0, 45)}...` : src;
      return `image ${round(obj.w)}x${round(obj.h)} at (${round(obj.x)},${round(obj.y)}) "${shown}"`;
    }
    case "circle":
      return `circle r=${round(obj.r)} at (${round(obj.cx)},${round(obj.cy)})${describeFill(obj.fill)}`;
    case "ellipse":
      return `ellipse ${round(obj.rx)}x${round(obj.ry)} at (${round(obj.cx)},${round(obj.cy)})`;
    case "pixel":
      return `pixel (${obj.x},${obj.y}) size ${obj.size ?? 1}`;
    case "text": {
      const shown = String(obj.text ?? "").replace(/\n/g, "\\n");
      const clipped = shown.length > 40 ? `${shown.slice(0, 37)}...` : shown;
      return `text "${clipped}" at (${round(obj.x)},${round(obj.y)}) scale ${obj.scale ?? 1} ${obj.align ?? "left"}`;
    }
    case "polyline":
      return `polyline ${obj.points.length} pts ${obj.closed ? "closed" : "open"}`;
    case "curve":
      return `curve ${obj.points.length} pts ${obj.closed ? "closed" : "open"}`;
    default:
      return obj.kind;
  }
}

export { distToSegment, pointInPolygon, round };
