// canvas/blocks.js — downsample an RGBA raster to a grid of coloured block
// runs for the TUI. One block character covers the average colour of the
// scene pixels under it, so the panel can show the whole drawing at roughly
// one cell per few source pixels, in colour, without an image protocol.
//
// Adjacent cells with the same colour share one run, which keeps the number
// of styled spans low on flat regions.

import { fittedRect } from "./sketch.js";

function hex(r, g, b) {
  const value = (1 << 24) | (Math.round(r) << 16) | (Math.round(g) << 8) | Math.round(b);
  return `#${value.toString(16).slice(1)}`;
}

export function blockRows(image, cols, rows) {
  if (!image || !image.width || !image.height || cols < 1 || rows < 1) return [];

  const { width, height, data } = image;
  const out = [];

  for (let row = 0; row < rows; row += 1) {
    const y0 = Math.min(height - 1, Math.floor((row * height) / rows));
    const y1 = Math.max(y0 + 1, Math.min(height, Math.floor(((row + 1) * height) / rows)));
    const runs = [];

    for (let col = 0; col < cols; col += 1) {
      const x0 = Math.min(width - 1, Math.floor((col * width) / cols));
      const x1 = Math.max(x0 + 1, Math.min(width, Math.floor(((col + 1) * width) / cols)));

      let r = 0;
      let g = 0;
      let b = 0;
      let count = 0;
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          const i = (y * width + x) * 4;
          r += data[i];
          g += data[i + 1];
          b += data[i + 2];
          count += 1;
        }
      }

      const color = hex(r / count, g / count, b / count);
      const last = runs[runs.length - 1];
      if (last && last.color === color) last.text += "\u2588";
      else runs.push({ color, text: "\u2588" });
    }

    out.push(runs);
  }

  return out;
}

// Fit an image into a cols x rows cell box without stretching it. Terminal
// cells are about twice as tall as they are wide, so a square picture needs
// roughly twice as many columns as rows; `fittedRect` applies that ratio and
// centres the result. The letterbox around the picture is filled with blank
// runs so the block view still occupies the whole content box, while `fit`
// tells the mouse mapping which cells actually contain the picture.
export function fittedBlockRows(image, cols, rows, cellAspectRatio = 2) {
  const none = { rows: [], fit: { x: 0, y: 0, width: 0, height: 0 } };
  if (!image || !image.width || !image.height || cols < 1 || rows < 1) return none;

  const fit = fittedRect(cols, rows, image.width, image.height, cellAspectRatio);
  const picture = blockRows(image, fit.width, fit.height);
  const blank = (count) => (count > 0 ? [{ color: "#000000", text: " ".repeat(count) }] : []);
  const left = blank(fit.x);
  const right = blank(Math.max(0, cols - fit.x - fit.width));
  const out = [];
  const blankRow = blank(cols);

  for (let row = 0; row < fit.y; row += 1) out.push(blankRow);
  for (const runs of picture) out.push([...left, ...runs, ...right]);
  while (out.length < rows) out.push(blankRow);

  return { rows: out, fit };
}
