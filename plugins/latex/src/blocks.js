// Downsample an RGBA raster to coloured block runs for terminals without an
// image protocol. One block character covers the average colour of a cell.
const hex = (r, g, b) => {
  const value = (1 << 24) | (Math.round(r) << 16) | (Math.round(g) << 8) | Math.round(b);
  return `#${value.toString(16).slice(1)}`;
};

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
      let r = 0, g = 0, b = 0, count = 0;
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          const i = (y * width + x) * 4;
          r += data[i]; g += data[i + 1]; b += data[i + 2]; count += 1;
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

// Terminal cells are about twice as tall as wide; fit without stretching.
export function fittedBlockRows(image, cols, rows, cellAspectRatio = 2) {
  const none = { rows: [], fit: { x: 0, y: 0, width: 0, height: 0 } };
  if (!image || !image.width || !image.height || cols < 1 || rows < 1) return none;
  const scale = Math.min(cols / image.width, (rows * cellAspectRatio) / image.height);
  const width = Math.max(1, Math.min(cols, Math.round(image.width * scale)));
  const height = Math.max(1, Math.min(rows, Math.round((image.height * scale) / cellAspectRatio)));
  const fit = {
    x: Math.floor((cols - width) / 2),
    y: Math.floor((rows - height) / 2),
    width,
    height,
  };
  const picture = blockRows(image, fit.width, fit.height);
  const blank = (count) => (count > 0 ? [{ color: "#000000", text: " ".repeat(count) }] : []);
  const left = blank(fit.x);
  const right = blank(Math.max(0, cols - fit.x - fit.width));
  const out = [];
  for (let row = 0; row < fit.y; row += 1) out.push(blank(cols));
  for (const runs of picture) out.push([...left, ...runs, ...right]);
  while (out.length < rows) out.push(blank(cols));
  return { rows: out, fit };
}
