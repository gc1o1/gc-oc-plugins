// take.js — pure helpers for "Take a line": split a finished answer into
// editable candidates and format the edited line for copying or pinning.
// No I/O, no host access, no model calls; the TUI owns the draft.

import { oneLine, utf8Bytes } from "./text.js";

export const TAKE_LIMITS = Object.freeze({ candidates: 50, bytes: 65536 });

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

function titleOf(text) {
  for (const line of text.split(/\r?\n/)) {
    const flat = oneLine(line);
    if (!flat) continue;
    const chars = Array.from(flat);
    if (chars.length <= 60) return flat;
    return `${chars.slice(0, 59).join("").trimEnd()}…`;
  }
  return "";
}

function firstLine(text) {
  const index = text.search(/\r?\n/);
  return index === -1 ? text : text.slice(0, index);
}

/**
 * Top-level Markdown blocks, split on blank lines. A fenced block (``` or ~~~)
 * is one candidate including its fences, even when it contains blank lines or
 * is never closed. Whitespace-only blocks are dropped.
 */
export function takeCandidates(answer) {
  if (typeof answer !== "string" || answer.length === 0) return [];

  const blocks = [];
  let current = [];
  let fence = null;

  const flush = () => {
    if (current.length === 0) return;
    const text = current.join("\n");
    current = [];
    if (!text.trim()) return;
    blocks.push(text);
  };

  for (const line of answer.split(/\r?\n/)) {
    if (fence) {
      current.push(line);
      const close = FENCE_CLOSE.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) {
        fence = null;
        flush();
      }
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open) {
      flush();
      fence = { char: open[1][0], length: open[1].length };
      current.push(line);
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    current.push(line);
  }
  flush();

  const out = [];
  let bytes = 0;
  for (const text of blocks) {
    if (out.length >= TAKE_LIMITS.candidates) break;
    const size = utf8Bytes(text);
    if (bytes + size > TAKE_LIMITS.bytes) break;
    out.push({
      id: `take-${out.length + 1}`,
      kind: FENCE_OPEN.test(firstLine(text)) ? "code" : "paragraph",
      text,
      title: titleOf(text),
    });
    bytes += size;
  }
  return out;
}

/**
 * Format an edited line for the preview, clipboard and pin file. `plain`
 * keeps the text as typed, `quote` marks every line (blank lines stay `>`),
 * and `decision` collapses to one line under a single `Decision:` prefix.
 * Unknown formats fall back to plain.
 */
export function formatTakeaway(text, format) {
  if (typeof text !== "string") return "";
  const body = text.trim();
  if (!body) return "";
  const kind = typeof format === "string" ? format.toLowerCase() : "";

  if (kind === "quote") {
    return body
      .split(/\r?\n/)
      .map((line) => (line.trim() ? `> ${line}` : ">"))
      .join("\n");
  }
  if (kind === "decision") {
    const stripped = body.replace(/^\s*decision\s*:\s*/i, "");
    const line = oneLine(stripped);
    return line ? `Decision: ${line}` : "";
  }
  return body;
}
