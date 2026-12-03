// Markdown table layout for the full-screen viewer — a port of
// the companion TUI's table module: splitting `|`-rows,
// space-aligned column alignment, display-width slicing/padding, and
// fit-width rendering that shrinks overflowing tables to the viewer width
// (cell contents wrap across physical lines; the longest wrapped column
// truncates with `…` at a line cap). The [cp] button's payload is the full
// space-aligned table regardless of the display mode. Pure and
// dependency-free (widths use the same approximation as
// activity-items.mjs's cellWidth).

// Same wide-code-point approximation as activity-items.mjs (tabs = 4,
// East-Asian wide = 2, everything else = 1).
const WIDE =
  /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/

/** Terminal cell width of `text` (see WIDE). */
export function displayWidth(text) {
  let width = 0
  for (const ch of String(text ?? "")) {
    if (ch === "\t") width += 4
    else width += WIDE.test(ch) ? 2 : 1
  }
  return width
}

/** Split a `| a | b |` row into trimmed cells (drops the outer pipes). */
export function splitTableCells(line) {
  return String(line ?? "")
    .split("|")
    .map((c) => c.trim())
    .filter((c, i, a) => !(i === 0 && c === "") && !(i === a.length - 1 && c === ""))
}

/** True if the line looks like a markdown table separator row, e.g. `|---|---|`. */
export function isTableSeparator(line) {
  const t = String(line ?? "").trim()
  return t.startsWith("|") && t.includes("-") && /^[|\s:\-]+$/.test(t)
}

/**
 * Align a block of consecutive `|`-delimited lines as a markdown table.
 * Returns aligned lines (separator rows rebuilt with the columns' alignment
 * marks), or null if the block isn't a table (needs a header row and a
 * separator row right under it).
 */
export function alignTable(lines) {
  if (lines.length < 2) return null
  if (!lines[0].trim().startsWith("|")) return null
  if (!isTableSeparator(lines[1])) return null

  const rows = lines.map(splitTableCells)
  const ncols = Math.max(...rows.map((r) => r.length))
  const widths = Array(ncols).fill(1)
  for (const r of rows) {
    for (let i = 0; i < r.length; i++) widths[i] = Math.max(widths[i], displayWidth(r[i]))
  }
  return lines.map((line, idx) => {
    const cells = rows[idx]
    if (isTableSeparator(line)) {
      const seps = []
      for (let i = 0; i < ncols; i++) {
        const cell = cells[i] || ""
        const align = cell.startsWith(":") && cell.endsWith(":") ? "center"
          : cell.endsWith(":") ? "right"
          : cell.startsWith(":") ? "left" : "left"
        const dash = "-".repeat(Math.max(1, widths[i] - (align === "center" ? 2 : 1)))
        const inner = align === "center" ? `:${dash}:` : align === "right" ? `${dash}:` : `:${dash}`
        seps.push(inner)
      }
      return "| " + seps.join(" | ") + " |"
    }
    const out = []
    for (let i = 0; i < ncols; i++) {
      const cell = cells[i] || ""
      out.push(cell + " ".repeat(Math.max(0, widths[i] - displayWidth(cell))))
    }
    return "| " + out.join(" | ") + " |"
  })
}

/**
 * Split `body` into alternating text and table parts: { table: [lines] } for
 * each run of consecutive `|`-starting lines (candidates — validate with
 * alignTable), { text } for the text between runs. Text keeps its exact
 * newlines; callers re-wrap it.
 */
export function splitTableRuns(body) {
  const lines = String(body ?? "").replace(/\r\n?/g, "\n").split("\n")
  const parts = []
  let text = []
  const flushText = () => {
    if (text.length) {
      parts.push({ text: text.join("\n") })
      text = []
    }
  }
  for (const line of lines) {
    if (line.trim().startsWith("|")) {
      if (parts.length && parts[parts.length - 1].table) parts[parts.length - 1].table.push(line)
      else {
        flushText()
        parts.push({ table: [line] })
      }
    } else {
      text.push(line)
    }
  }
  flushText()
  return parts
}

/** The [cp] payload: the full space-aligned table, trailing spaces stripped. */
export function tableCopyText(aligned) {
  return (aligned ?? []).map((l) => String(l).replace(/[ \t]+$/, "")).join("\n")
}

// ── Fit-width table rendering ────────────────────────────────────────────
// An overflowing table shrinks its columns to the pane: column targets shrink
// proportionally down to a minimum, cell contents wrap across multiple
// physical lines, and the longest wrapped column truncates with `…` when the
// line cap is reached.
const TABLE_FIT_MIN_COL = 6
const TABLE_FIT_MAX_LINES = 8

/** Slice a plain string into chunks of at most `width` display cells each,
 *  never splitting a double-width character across chunks. */
export function sliceByDisplayWidth(text, width) {
  const chunks = []
  let chunk = ""
  let used = 0
  for (const ch of String(text ?? "")) {
    const cw = WIDE.test(ch) ? 2 : ch === "\t" ? 4 : 1
    if (used > 0 && used + cw > width) {
      chunks.push(chunk)
      chunk = ""
      used = 0
    }
    chunk += ch
    used += cw
  }
  chunks.push(chunk)
  return chunks
}

export function sliceToDisplayWidth(text, width) {
  let out = ""
  let used = 0
  for (const ch of String(text ?? "")) {
    const cw = WIDE.test(ch) ? 2 : ch === "\t" ? 4 : 1
    if (used + cw > width) break
    out += ch
    used += cw
  }
  return out
}

export function padToDisplayWidth(text, width) {
  const gap = width - displayWidth(text)
  return gap > 0 ? text + " ".repeat(gap) : text
}

/** Fit-width rendering for an overflowing space-aligned markdown table.
 *  Returns new display lines — rows wrap their cell contents across as many
 *  physical lines as they need (capped at 8; the widest overflowing cell then
 *  truncates with `…`) — or `aligned` unchanged when it already fits. */
export function fitTableLines(aligned, w, ellipsis = "\u2026") {
  const rows = aligned.map(splitTableCells)
  const ncols = Math.max(...rows.map((r) => r.length))
  const natural = Array(ncols).fill(1)
  for (const r of rows) {
    for (let i = 0; i < ncols; i++)
      natural[i] = Math.max(natural[i], displayWidth(r[i] || ""))
  }
  const overhead = 3 * (ncols - 1) + 4 // "| " + " | " gaps + " |"
  const budget = Math.max(ncols, w - overhead)
  if (natural.reduce((a, b) => a + b, 0) <= budget) return aligned

  // Column targets: proportional above the minimum floor.
  const extra = natural.map((n) => Math.max(0, n - TABLE_FIT_MIN_COL))
  const extraSum = extra.reduce((a, b) => a + b, 0)
  const share = Math.max(0, budget - natural.reduce(
    (a, n) => a + Math.min(n, TABLE_FIT_MIN_COL), 0))
  const target = natural.map((n, i) => n <= TABLE_FIT_MIN_COL ? n
    : TABLE_FIT_MIN_COL + Math.floor(share * extra[i] / Math.max(1, extraSum)))
  // Even the floors exceed the width (very narrow pane): shave the widest
  // targets until the columns fit.
  while (target.reduce((a, b) => a + b, 0) > budget && Math.max(...target) > 1) {
    target[target.indexOf(Math.max(...target))] -= 1
  }

  const separatorLine = (cells) => {
    const aligns = Array(ncols).fill("left").map((_, i) => {
      const cell = cells[i] || ""
      return cell.startsWith(":") && cell.endsWith(":") ? "center"
        : cell.endsWith(":") ? "right" : "left"
    })
    const cols = Array(ncols).fill("").map((_, i) => {
      const width = Math.max(1, target[i])
      const align = aligns[i]
      const dash = "-".repeat(Math.max(1, width - (align === "center" ? 2 : 1)))
      const inner = align === "center" ? `:${dash}:`
        : align === "right" ? `${dash}:` : `:${dash}`
      return padToDisplayWidth(inner, width)
    })
    return "| " + cols.join(" | ") + " |"
  }

  return rows.map((cells, idx) => {
    if (isTableSeparator(aligned[idx])) return [separatorLine(cells)]
    const k = Math.min(TABLE_FIT_MAX_LINES, Math.max(1,
      ...cells.map((c, i) => Math.ceil(displayWidth(c || "") / Math.max(1, target[i])))))
    const slices = Array(k).fill(null).map(() => Array(ncols).fill(""))
    for (let i = 0; i < ncols; i++) {
      const chunks = sliceByDisplayWidth(cells[i] || "", Math.max(1, target[i]))
      const shown = Math.min(k, chunks.length)
      for (let j = 0; j < shown; j++) {
        let piece = chunks[j] ?? ""
        if (j === shown - 1 && j === k - 1 && chunks.length > k)
          piece = sliceToDisplayWidth(piece, Math.max(1, target[i] - displayWidth(ellipsis))) + ellipsis
        slices[j][i] = piece
      }
    }
    return slices.map((s) => "| " + s.map((piece, i) =>
      padToDisplayWidth(piece, Math.max(1, target[i]))).join(" | ") + " |")
  }).flat()
}
