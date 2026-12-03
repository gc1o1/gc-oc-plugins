// Pure-JS PNG decode/encode for page rasters. Copied behaviour from the
// canvas plugin so the latex plugin has no cross-plugin import.
import { deflateSync, inflateSync } from "node:zlib";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_IMAGE_PIXELS = 40_000_000;
const MAX_PNG_SIZE = 4000;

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

// Dark mode flips page luminance while preserving hue, so paper becomes dark
// and ink light without turning coloured plots into their complements.
export function invertLuminance({ width, height, data } = {}) {
  if (!(data instanceof Uint8Array) || data.length !== width * height * 4) {
    throw new Error("bad_image: expected RGBA data of width*height*4 bytes");
  }
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const delta = 255 - 2 * Math.floor((299 * r + 587 * g + 114 * b) / 1000);
    out[i] = Math.max(0, Math.min(255, r + delta));
    out[i + 1] = Math.max(0, Math.min(255, g + delta));
    out[i + 2] = Math.max(0, Math.min(255, b + delta));
    out[i + 3] = data[i + 3];
  }
  return { width, height, data: out };
}

export function invertColor(color) {
  const match = /^#?([0-9a-f]{6})$/i.exec(color ?? "");
  if (!match) return color;
  const value = parseInt(match[1], 16);
  const r = value >> 16, g = (value >> 8) & 0xff, b = value & 0xff;
  const delta = 255 - 2 * Math.floor((299 * r + 587 * g + 114 * b) / 1000);
  const clamp = (channel) => Math.max(0, Math.min(255, channel + delta));
  return `#${[clamp(r), clamp(g), clamp(b)].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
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
