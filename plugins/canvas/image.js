// image.js — decode image files into RGBA pixels for scene image objects.
// PNG is decoded in pure JavaScript with node:zlib; other formats (JPEG, GIF,
// BMP, WebP) and unsupported PNG variants fall back to python3 + Pillow when
// it is available. Decoded pixels are cached by path, mtime and size.

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { inflateSync } from "node:zlib";
import { spawnSync } from "node:child_process";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_IMAGE_PIXELS = 40_000_000;
const MAX_CACHE = 12;

const CACHE = new Map();

const PILLOW_SCRIPT = `import sys
from PIL import Image
im = Image.open(sys.argv[1])
im = im.convert("RGBA")
w, h = im.size
out = sys.stdout.buffer
out.write(("CIMG %d %d\\n" % (w, h)).encode("ascii"))
out.write(im.tobytes())
`;

export function resolveImagePath(src) {
  const raw = String(src ?? "").trim();
  if (!raw) throw new Error("bad_image: `src` is required");
  if (raw === "~") return homedir();
  if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
  return isAbsolute(raw) ? raw : resolve(process.cwd(), raw);
}

export function loadImage(src) {
  const path = resolveImagePath(src);
  let info;
  try {
    info = statSync(path);
  } catch (error) {
    throw new Error(`bad_image: cannot read ${path} (${error?.code ?? error?.message ?? error})`);
  }
  if (!info.isFile()) throw new Error(`bad_image: not a file: ${path}`);
  const key = `${info.mtimeMs}:${info.size}`;
  const cached = CACHE.get(path);
  if (cached && cached.key === key) {
    if (cached.error) throw cached.error;
    return cached.image;
  }

  let image;
  try {
    const buffer = readFileSync(path);
    image = decodeBuffer(buffer, path);
    if (!image || !(image.width > 0) || !(image.height > 0)) throw new Error("bad_image: image has no pixels");
    if (image.width * image.height > MAX_IMAGE_PIXELS) {
      throw new Error(`bad_image: ${image.width}x${image.height} exceeds the ${MAX_IMAGE_PIXELS}-pixel limit`);
    }
  } catch (error) {
    CACHE.delete(path);
    CACHE.set(path, { key, error });
    trimCache();
    throw error;
  }

  CACHE.delete(path);
  CACHE.set(path, { key, image });
  trimCache();
  return image;
}

export function probeImage(src) {
  const image = loadImage(src);
  return { width: image.width, height: image.height, path: resolveImagePath(src) };
}

export function clearImageCache() {
  CACHE.clear();
}

function trimCache() {
  while (CACHE.size > MAX_CACHE) {
    const oldest = CACHE.keys().next().value;
    CACHE.delete(oldest);
  }
}

function decodeBuffer(buffer, path) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    try {
      return decodePng(buffer);
    } catch (error) {
      try {
        return decodeWithPillow(path);
      } catch (fallback) {
        throw new Error(`${error.message}; Pillow fallback failed: ${fallback.message}`);
      }
    }
  }
  return decodeWithPillow(path);
}

function decodeWithPillow(path) {
  const result = spawnSync("python3", ["-c", PILLOW_SCRIPT, path], {
    encoding: null,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(
      `bad_image: cannot decode ${path}: ${result.error.code === "ENOENT" ? "python3 is not available" : result.error.message}. ` +
        "PNG works without external tools; JPEG/GIF/BMP/WebP need python3 with Pillow.",
    );
  }
  if (result.status !== 0) {
    const detail = String(result.stderr ?? "").trim().split("\n").slice(-1)[0] || `exit ${result.status}`;
    throw new Error(`bad_image: cannot decode ${path}: ${detail}`);
  }
  const out = result.stdout;
  const nl = out.indexOf(0x0a);
  if (nl < 0) throw new Error(`bad_image: decoder produced no header for ${path}`);
  const header = out.subarray(0, nl).toString("ascii").trim().split(/\s+/);
  if (header[0] !== "CIMG" || header.length !== 3) throw new Error(`bad_image: decoder returned a bad header for ${path}`);
  const width = Number(header[1]);
  const height = Number(header[2]);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`bad_image: decoder returned bad dimensions for ${path}`);
  }
  if (width * height > MAX_IMAGE_PIXELS) {
    throw new Error(`bad_image: ${width}x${height} exceeds the ${MAX_IMAGE_PIXELS}-pixel limit`);
  }
  const pixels = out.subarray(nl + 1);
  const need = width * height * 4;
  if (pixels.length < need) throw new Error(`bad_image: decoder returned ${pixels.length} of ${need} bytes for ${path}`);
  return { width, height, data: new Uint8Array(pixels.subarray(0, need)) };
}

// ---------------------------------------------------------------------------
// PNG

export function decodePng(buffer) {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("bad_image: not a PNG file");
  }
  let offset = 8;
  let header = null;
  let palette = null;
  let transparency = null;
  const idat = [];
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString("ascii");
    const start = offset + 8;
    const end = start + length;
    if (end + 4 > buffer.length) throw new Error(`bad_image: truncated PNG chunk ${type}`);
    const data = buffer.subarray(start, end);
    if (type === "IHDR") {
      if (length !== 13) throw new Error("bad_image: bad PNG IHDR");
      header = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        depth: data[8],
        colorType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "tRNS") {
      transparency = data;
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset = end + 4;
  }
  if (!header) throw new Error("bad_image: PNG has no IHDR");
  const { width, height, depth, colorType, compression, filter, interlace } = header;
  if (!(width > 0) || !(height > 0)) throw new Error("bad_image: PNG has zero dimensions");
  if (width * height > MAX_IMAGE_PIXELS) {
    throw new Error(`bad_image: ${width}x${height} exceeds the ${MAX_IMAGE_PIXELS}-pixel limit`);
  }
  if (compression !== 0 || filter !== 0) throw new Error("bad_image: unsupported PNG compression or filter method");
  if (interlace !== 0) throw new Error("bad_image: interlaced PNG is not supported by the built-in decoder");
  if (!idat.length) throw new Error("bad_image: PNG has no image data");

  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`bad_image: unsupported PNG colour type ${colorType}`);
  const allowed = {
    0: [1, 2, 4, 8, 16],
    2: [8, 16],
    3: [1, 2, 4, 8],
    4: [8, 16],
    6: [8, 16],
  }[colorType];
  if (!allowed.includes(depth)) throw new Error(`bad_image: unsupported PNG bit depth ${depth} for colour type ${colorType}`);
  if (colorType === 3 && !palette) throw new Error("bad_image: palette PNG has no PLTE chunk");

  const bitsPerPixel = channels * depth;
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  let raw;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch (error) {
    throw new Error(`bad_image: corrupt PNG image data (${error?.message ?? error})`);
  }
  if (raw.length < (rowBytes + 1) * height) {
    throw new Error("bad_image: PNG image data is shorter than its dimensions");
  }

  const pixels = new Uint8Array(width * height * 4);
  let previous = new Uint8Array(rowBytes);
  let source = 0;
  const maxValue = depth === 16 ? 65535 : (1 << depth) - 1;

  for (let y = 0; y < height; y += 1) {
    const filterType = raw[source];
    source += 1;
    const row = raw.subarray(source, source + rowBytes);
    source += rowBytes;
    unfilterRow(row, previous, bpp, filterType);
    if (colorType === 6 && depth === 8) {
      pixels.set(row.subarray(0, width * 4), y * width * 4);
    } else {
      expandRow(row, pixels, y * width * 4, {
        width,
        depth,
        colorType,
        channels,
        palette,
        transparency,
        maxValue,
      });
    }
    previous = row;
  }
  return { width, height, data: pixels };
}

function unfilterRow(row, previous, bpp, filterType) {
  switch (filterType) {
    case 0:
      return;
    case 1:
      for (let i = bpp; i < row.length; i += 1) row[i] = (row[i] + row[i - bpp]) & 0xff;
      return;
    case 2:
      for (let i = 0; i < row.length; i += 1) row[i] = (row[i] + previous[i]) & 0xff;
      return;
    case 3:
      for (let i = 0; i < row.length; i += 1) {
        const left = i >= bpp ? row[i - bpp] : 0;
        row[i] = (row[i] + ((left + previous[i]) >> 1)) & 0xff;
      }
      return;
    case 4:
      for (let i = 0; i < row.length; i += 1) {
        const left = i >= bpp ? row[i - bpp] : 0;
        const up = previous[i];
        const upLeft = i >= bpp ? previous[i - bpp] : 0;
        row[i] = (row[i] + paeth(left, up, upLeft)) & 0xff;
      }
      return;
    default:
      throw new Error(`bad_image: unknown PNG filter ${filterType}`);
  }
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function sampleAt(row, index, depth) {
  if (depth === 8) return row[index];
  if (depth === 16) return (row[index * 2] << 8) | row[index * 2 + 1];
  const bit = index * depth;
  const byte = row[bit >> 3];
  const shift = 8 - depth - (bit & 7);
  return (byte >> shift) & ((1 << depth) - 1);
}

function toEightBit(value, depth, maxValue) {
  if (depth === 8) return value;
  if (depth === 16) return value >> 8;
  return Math.round((value * 255) / maxValue);
}

function expandRow(row, out, base, { width, depth, colorType, channels, palette, transparency, maxValue }) {
  for (let x = 0; x < width; x += 1) {
    const at = base + x * 4;
    if (colorType === 0) {
      const value = sampleAt(row, x, depth);
      const gray = toEightBit(value, depth, maxValue);
      const clear = transparency && transparency.length >= 2 && value === transparency.readUInt16BE(0);
      out[at] = gray;
      out[at + 1] = gray;
      out[at + 2] = gray;
      out[at + 3] = clear ? 0 : 255;
    } else if (colorType === 2) {
      const r = sampleAt(row, x * 3, depth);
      const g = sampleAt(row, x * 3 + 1, depth);
      const b = sampleAt(row, x * 3 + 2, depth);
      const clear =
        transparency &&
        transparency.length >= 6 &&
        r === transparency.readUInt16BE(0) &&
        g === transparency.readUInt16BE(2) &&
        b === transparency.readUInt16BE(4);
      out[at] = toEightBit(r, depth, maxValue);
      out[at + 1] = toEightBit(g, depth, maxValue);
      out[at + 2] = toEightBit(b, depth, maxValue);
      out[at + 3] = clear ? 0 : 255;
    } else if (colorType === 3) {
      const index = sampleAt(row, x, depth);
      const p = index * 3;
      out[at] = palette[p] ?? 0;
      out[at + 1] = palette[p + 1] ?? 0;
      out[at + 2] = palette[p + 2] ?? 0;
      out[at + 3] = transparency && index < transparency.length ? transparency[index] : 255;
    } else if (colorType === 4) {
      const value = sampleAt(row, x * 2, depth);
      const gray = toEightBit(value, depth, maxValue);
      out[at] = gray;
      out[at + 1] = gray;
      out[at + 2] = gray;
      out[at + 3] = toEightBit(sampleAt(row, x * 2 + 1, depth), depth, maxValue);
    } else if (colorType === 6) {
      out[at] = toEightBit(sampleAt(row, x * 4, depth), depth, maxValue);
      out[at + 1] = toEightBit(sampleAt(row, x * 4 + 1, depth), depth, maxValue);
      out[at + 2] = toEightBit(sampleAt(row, x * 4 + 2, depth), depth, maxValue);
      out[at + 3] = toEightBit(sampleAt(row, x * 4 + 3, depth), depth, maxValue);
    }
  }
}
