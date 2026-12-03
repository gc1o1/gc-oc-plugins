import { createHash } from "node:crypto";

// Terminal escape sequences: CSI (colors, cursor), OSC (titles, hyperlinks),
// and lone two-byte ESC sequences. The remaining C0 controls (except tab and
// newline) are also removed so captured prose cannot smuggle terminal state
// into a prompt or a rendered panel.
const OSC = /\u001b\][\s\S]*?(?:\u0007|\u001b\\)/g;
const CSI = /\u001b\[[0-9;:?<=>]*[ -/]*[@-~]/g;
const ESC_SINGLE = /\u001b[@-Z\\-_]/g;
const OTHER_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Remove terminal escape sequences, preserving ordinary text and whitespace. */
export function stripAnsi(text) {
  if (typeof text !== "string") return "";
  return text
    .replace(OSC, "")
    .replace(CSI, "")
    .replace(ESC_SINGLE, "")
    .replace(OTHER_CONTROL, "");
}

/** UTF-8 byte length, the unit used by every packet and prompt budget. */
export function utf8Bytes(text) {
  return Buffer.byteLength(typeof text === "string" ? text : String(text ?? ""), "utf8");
}

/** Largest cut <= `end` that ends on a complete UTF-8 sequence boundary. */
function cutEnd(buf, end) {
  if (end >= buf.length) return buf.length;
  if (end <= 0) return 0;
  let i = end - 1;
  while (i > 0 && (buf[i] & 0xc0) === 0x80) i -= 1;
  const lead = buf[i];
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return i + need <= end ? end : i;
}

/** Smallest cut >= `start` that begins on a complete UTF-8 sequence boundary. */
function cutStart(buf, start) {
  if (start <= 0) return 0;
  if (start >= buf.length) return buf.length;
  let i = start;
  while (i < buf.length && (buf[i] & 0xc0) === 0x80) i += 1;
  return i;
}

function bufferText(buf) {
  return buf.toString("utf8");
}

/**
 * Byte-accurate head+tail clipping. The marker is inside the budget, and cuts
 * are made on UTF-8 boundaries so surrogate pairs and multibyte glyphs never
 * split. Returns the untouched string when it already fits.
 */
export function clipText(text, maxBytes, marker = "\n…\n") {
  const source = typeof text === "string" ? text : String(text ?? "");
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
  const bytes = utf8Bytes(source);
  if (bytes <= limit) return { text: source, clipped: false, bytes };

  const markerText = typeof marker === "string" ? marker : "";
  const markerBytes = utf8Bytes(markerText);

  // Degenerate budget: even the marker does not fit. Keep the contract
  // byte-accurate by cutting the marker itself on a UTF-8 boundary.
  if (limit <= markerBytes) {
    const buf = Buffer.from(markerText, "utf8");
    const out = bufferText(buf.subarray(0, cutEnd(buf, limit)));
    return { text: out, clipped: true, bytes: utf8Bytes(out) };
  }

  const budget = limit - markerBytes;
  const buf = Buffer.from(source, "utf8");
  const headBudget = Math.floor(budget * 0.6);
  const tailBudget = budget - headBudget;

  const headEnd = cutEnd(buf, headBudget);
  let tailStart = cutStart(buf, buf.length - tailBudget);
  if (tailStart < headEnd) tailStart = headEnd;

  const out = bufferText(buf.subarray(0, headEnd)) + markerText + bufferText(buf.subarray(tailStart));
  return { text: out, clipped: true, bytes: utf8Bytes(out) };
}

/** Short content-addressed fingerprint used to compare frozen excerpts. */
export function shortDigest(text, length = 16) {
  const size = Number.isFinite(length) ? Math.max(1, Math.min(64, Math.floor(length))) : 16;
  return createHash("sha256")
    .update(typeof text === "string" ? text : String(text ?? ""), "utf8")
    .digest("hex")
    .slice(0, size);
}

/** Collapse every run of whitespace (including newlines) to one space. */
export function oneLine(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

/** First line of a question, shortened for a card title. */
export function titleFromQuestion(text, max = 72) {
  const limit = Number.isFinite(max) ? Math.max(1, Math.floor(max)) : 72;
  const firstLine = oneLine(String(text ?? "").split(/\r?\n/, 1)[0] ?? "");
  const chars = Array.from(firstLine);
  if (chars.length <= limit) return firstLine;
  return chars.slice(0, limit - 1).join("") + "…";
}

function maskRange(masked, start, end) {
  const from = Math.max(0, start);
  const to = Math.min(masked.length, end);
  for (let i = from; i < to; i += 1) masked[i] = 1;
}

/**
 * Find numeric citation references that are real prose.
 *
 * Fenced code, inline code spans, Markdown links, and reference-style
 * `[n][...]` / link-destination `[n](...)` forms are not citations. The parser
 * is deliberately forgiving: malformed brackets simply produce no reference.
 */
export function parseSourceRefs(text) {
  const src = typeof text === "string" ? text : "";
  const length = src.length;
  if (length === 0) return [];

  const masked = new Uint8Array(length);

  // Fenced code blocks, line by line. An unterminated fence runs to EOF.
  let pos = 0;
  let fence = null;
  while (pos <= length) {
    const newline = src.indexOf("\n", pos);
    const lineEnd = newline === -1 ? length : newline;
    const line = src.slice(pos, lineEnd);
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) {
        maskRange(masked, fence.start, lineEnd);
        fence = null;
      }
    } else {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (open) fence = { char: open[1][0], length: open[1].length, start: pos };
    }
    if (newline === -1) break;
    pos = newline + 1;
  }
  if (fence) maskRange(masked, fence.start, length);

  // Inline code spans: a run of N backticks closes at the next run of N.
  for (let i = 0; i < length; i += 1) {
    if (masked[i] || src[i] !== "`") continue;
    let run = 1;
    while (i + run < length && src[i + run] === "`") run += 1;
    let j = i + run;
    let close = -1;
    while (j < length) {
      if (masked[j]) {
        j += 1;
        continue;
      }
      if (src[j] === "`") {
        let other = 1;
        while (j + other < length && src[j + other] === "`") other += 1;
        if (other === run) {
          close = j + other;
          break;
        }
        j += other;
        continue;
      }
      j += 1;
    }
    if (close === -1) {
      i += run - 1;
    } else {
      maskRange(masked, i, close);
      i = close - 1;
    }
  }

  const refs = [];
  const pattern = /\[(\d{1,9})\]/g;
  for (let match = pattern.exec(src); match; match = pattern.exec(src)) {
    const start = match.index;
    const end = start + match[0].length;
    let blocked = false;
    for (let i = start; i < end; i += 1) {
      if (masked[i]) {
        blocked = true;
        break;
      }
    }
    if (blocked) continue;
    if (start > 0 && src[start - 1] === "\\") continue;
    const after = src[end];
    if (after === "(" || after === "[") continue;
    refs.push({ start, end, index: Number(match[1]), label: match[0] });
  }
  return refs;
}
