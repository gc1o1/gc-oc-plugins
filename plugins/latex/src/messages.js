// Extract assistant text from the several message shapes the runtime emits.
export function messageRole(message) {
  return message?.type ?? message?.role ?? message?.info?.role ?? "";
}
export function messageId(message) {
  return message?.id ?? message?.info?.id ?? null;
}
function parts(message) {
  const value = message?.parts ?? message?.info?.parts ?? message?.content ?? [];
  return Array.isArray(value) ? value : [];
}
export function messageText(message) {
  if (typeof message?.text === "string" && message.text.trim()) return message.text;
  return parts(message)
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
}
export function assistantMessages(messages) {
  return (Array.isArray(messages) ? messages : [])
    .map((message, index) => ({ message, index }))
    .filter(({ message }) => messageRole(message) === "assistant" && messageText(message))
    .map(({ message, index }) => ({
      id: messageId(message), index,
      time: message?.time?.created ?? message?.info?.time?.created ?? null,
      text: messageText(message),
    }));
}
/** Picker list: the whole-session action first, then recent replies newest first. */
export function pickerEntries(messages, limit = 20) {
  const max = Math.max(0, Math.floor(Number(limit) || 0));
  const recent = max ? assistantMessages(messages).slice(-max).reverse() : [];
  return [{ wholeSession: true, text: "Whole session (all user inputs and final answers)" }, ...recent];
}
/** Pick one assistant message by id, or the latest one. */
export function pickAssistant(messages, { messageId: wanted } = {}) {
  const list = assistantMessages(messages);
  if (wanted) return list.find((item) => item.id === wanted) ?? null;
  return list[list.length - 1] ?? null;
}
const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
const graphemes = (text) => [...segmenter.segment(text)].map(({ segment }) => segment);
const markPattern = /\p{Mark}/u;
const ignorablePattern = /\p{Default_Ignorable_Code_Point}/u;

function charWidth(cp) {
  if ((cp >= 0x0300 && cp <= 0x036f) || (cp >= 0xfe00 && cp <= 0xfe0f) || cp === 0x200d || cp === 0x20e3) return 0;
  if (cp >= 0x1f3fb && cp <= 0x1f3ff) return 0;
  const char = String.fromCodePoint(cp);
  if (markPattern.test(char) || ignorablePattern.test(char)) return 0;
  if (cp >= 0x1160 && cp <= 0x11ff) return 0;
  if ((cp >= 0x1f000 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd)) return 2;
  if ((cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0x231a && cp <= 0x231b) || (cp >= 0x2329 && cp <= 0x232a) ||
    (cp >= 0x23e9 && cp <= 0x23ec) || cp === 0x23f0 || cp === 0x23f3 ||
    (cp >= 0x25fd && cp <= 0x25fe) ||
    (cp >= 0x2600 && cp <= 0x27bf) || (cp >= 0x2b00 && cp <= 0x2bff) ||
    (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) || (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6)) return 2;
  return 1;
}

const isEmojiPresentation = (cp) =>
  (cp >= 0x1f000 && cp <= 0x1faff && !(cp >= 0x1f3fb && cp <= 0x1f3ff)) ||
  (cp >= 0x2600 && cp <= 0x27bf) ||
  (cp >= 0x2b00 && cp <= 0x2bff) ||
  (cp >= 0x231a && cp <= 0x231b) ||
  (cp >= 0x2329 && cp <= 0x232a) ||
  (cp >= 0x23e9 && cp <= 0x23ec) ||
  cp === 0x23f0 || cp === 0x23f3 ||
  (cp >= 0x25fd && cp <= 0x25fe);

function textWidth(cluster) {
  const points = Array.from(cluster, (char) => char.codePointAt(0));
  if (points.includes(0xfe0f) || points.includes(0x20e3) || points.includes(0x200d)) return 2;
  if (points.some((point) => isEmojiPresentation(point))) return 2;
  let width = 0;
  for (const point of points) width += charWidth(point);
  if (width === 0) {
    return points.every((point) => ignorablePattern.test(String.fromCodePoint(point))) ? 0 : 1;
  }
  return width;
}

function charsWidth(chars) {
  let width = 0;
  for (const char of chars) width += textWidth(char);
  return width;
}

function fitPrefix(chars, cols) {
  let width = 0, end = 0;
  while (end < chars.length) {
    const next = width + textWidth(chars[end]);
    if (next > cols) break;
    width = next;
    end += 1;
  }
  return end;
}

function nextLine(chars, cols) {
  const end = fitPrefix(chars, cols);
  if (end >= chars.length) return { line: chars.join(""), rest: [] };
  const keep = Math.max(1, end);
  let cut = -1;
  for (let i = keep; i > 0; i -= 1) {
    if (chars[i] === " ") { cut = i; break; }
  }
  if (cut > 0) return { line: chars.slice(0, cut).join(""), rest: chars.slice(cut + 1) };
  return { line: chars.slice(0, keep).join(""), rest: chars.slice(keep) };
}

/** Wrap a preview into exactly `rows` lines of at most `width` terminal columns. */
export function previewLines(text, width = 80, rows = 2) {
  const cols = Math.max(4, Math.floor(Number(width) || 0));
  const count = Math.max(1, Math.floor(Number(rows) || 0));
  let rest = graphemes(String(text ?? "").replace(/\s+/g, " ").trim());
  const lines = [];
  while (rest.length && lines.length < count) {
    const next = nextLine(rest, cols);
    lines.push(next.line);
    rest = next.rest;
  }
  if (rest.length) {
    let last = graphemes(lines[lines.length - 1] ?? "");
    if (charsWidth(last) + 1 > cols) last = last.slice(0, fitPrefix(last, Math.max(0, cols - 1)));
    lines[lines.length - 1] = `${last.join("")}\u2026`;
  }
  while (lines.length < count) lines.push("");
  return lines.slice(0, count);
}

/** Sliding picker window that keeps the selected index visible. */
export function windowRange(index, total, size) {
  const count = Math.max(0, Math.floor(Number(total) || 0));
  const span = Math.max(0, Math.floor(Number(size) || 0));
  if (!count || !span) return { start: 0, end: 0 };
  const selected = Math.min(count - 1, Math.max(0, Math.floor(Number(index) || 0)));
  const start = Math.max(0, Math.min(selected - span + 1, count - span, selected));
  return { start, end: Math.min(count, start + span) };
}

// Kept as a re-exported helper for callers outside the viewer; the picker uses
// previewLines so it can show wrapped rows.
export function preview(text, limit = 80) {
  const line = String(text).replace(/\s+/g, " ").trim();
  return line.length > limit ? `${line.slice(0, limit - 1)}\u2026` : line;
}

/** Read the complete timeline, not the TUI's potentially truncated cache. */
export async function sessionTimeline(client, sessionID) {
  if (!sessionID) throw new Error("no active session");
  const list = client?.message?.list;
  if (typeof list !== "function") throw new Error("session history access is unavailable");
  const messages = [], seen = new Set();
  let cursor;
  do {
    const page = await list.call(client.message, cursor
      ? { sessionID, cursor }
      : { sessionID, order: "asc" });
    if (!Array.isArray(page?.data) || !page.cursor || typeof page.cursor !== "object") {
      throw new Error("invalid session history page");
    }
    messages.push(...page.data);
    cursor = page.cursor.next;
    if (cursor != null && (typeof cursor !== "string" || !cursor || seen.has(cursor))) {
      throw new Error("invalid or repeated session history cursor");
    }
    if (cursor) seen.add(cursor);
  } while (cursor);
  return messages;
}

// Only a terminal assistant step is a verdict. Text in a tool-calling step
// is progress commentary, not the final answer, even though it is visible.
function finalText(message) {
  const finish = message?.finish ?? message?.info?.finish;
  if (finish !== "stop") return "";
  if (message?.synthetic || message?.ignored || ["analysis", "reasoning", "commentary"].includes(message?.channel)) return "";
  const content = parts(message);
  if (content.some((part) => ["tool", "tool-call", "tool_call"].includes(part?.type))) return "";
  if (content.length) return content
    .filter((part) => part?.type === "text" && !part.synthetic && !part.ignored &&
      !["analysis", "reasoning", "commentary"].includes(part.channel) && typeof part.text === "string")
    .map((part) => part.text).join("\n").trim();
  return messageText(message);
}

/** Format user inputs and the last completed verdict in each turn. */
export function sessionMarkdown(messages) {
  const entries = [];
  let candidate = null;
  const flush = () => {
    if (candidate) entries.push({ role: "Assistant", text: candidate });
    candidate = null;
  };
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = messageRole(message);
    if (role === "user") {
      flush();
      const text = typeof message?.text === "string" ? message.text.trim() : parts(message)
        .filter((part) => part?.type === "text" && !part.synthetic && !part.ignored && typeof part.text === "string")
        .map((part) => part.text).join("\n").trim();
      if (text && !message?.synthetic && !message?.ignored && !message?.info?.synthetic) entries.push({ role: "User", text });
    } else if (role === "assistant") {
      candidate = finalText(message) || null;
    } else if (role === "idle") {
      if (message.outcome && message.outcome !== "succeeded") candidate = null;
      flush();
    }
  }
  flush();
  return entries.map(({ role, text }) => `## ${role}\n\n${text}`).join("\n\n");
}
