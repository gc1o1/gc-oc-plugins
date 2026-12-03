// canvas/export-path.js — turn what the user typed in the export dialog into
// an absolute directory. "~" and "~/" use the current home directory; relative
// paths resolve from the TUI's working directory. Kept separate from tui.js so
// it can be tested without the host TUI modules.

import { homedir } from "node:os";
import { join, resolve } from "node:path";

function unquote(text) {
  if (text.length < 2) return text;
  const first = text[0];
  const last = text[text.length - 1];
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
    return text.slice(1, -1).trim();
  }
  return text;
}

export function normalizeExportDir(input) {
  let text = String(input ?? "").trim();
  if (!text) return "";
  text = unquote(text);
  if (!text) return "";
  if (text === "~") return homedir();
  if (text.startsWith("~/")) return resolve(join(homedir(), text.slice(2)));
  return resolve(text);
}

// Same shape as canvas_show's exports: <canvas>-<stamp>.png.
export function exportFileName(name, stampValue) {
  return `${name}-${String(stampValue).replace(/[: ]/g, "_")}.png`;
}
