// Terminal-cell measuring and wrapping shared by the digest view.
// Kept local to this plugin so it installs independently of the todo list.

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })
function graphemes(text) {
  return Array.from(graphemeSegmenter.segment(String(text)), (part) => part.segment)
}

function codepointWidth(char) {
    const code = char.codePointAt(0)
    if (/\p{Mark}|\p{Cf}/u.test(char)) return 0
    const wide =
      code >= 0x1100 &&
      (code <= 0x115f ||
        code === 0x2329 ||
        code === 0x232a ||
        (code >= 0x2e80 && code <= 0xa4cf) ||
        (code >= 0xac00 && code <= 0xd7a3) ||
        (code >= 0xf900 && code <= 0xfaff) ||
        (code >= 0xfe30 && code <= 0xfe6f) ||
        (code >= 0xff00 && code <= 0xff60) ||
        (code >= 0xffe0 && code <= 0xffe6) ||
        (code >= 0x1f300 && code <= 0x1f64f) ||
        (code >= 0x1f900 && code <= 0x1f9ff) ||
        // Regional indicators already add up to two cells as a flag pair.
        (!(code >= 0x1f1e6 && code <= 0x1f1ff) && /\p{Emoji_Presentation}/u.test(char)) ||
        (code >= 0x20000 && code <= 0x3fffd))
    return wide ? 2 : 1
}

function graphemeWidth(cluster, widthMethod) {
  const widths = Array.from(cluster, codepointWidth)
  const sum = widths.reduce((total, value) => total + value, 0)
  if (widthMethod === "wcwidth") return sum
  // Unicode mode displays joined emoji, flags, modifiers and combining marks
  // as one cluster. VS16 and keycaps request emoji presentation.
  if (sum && (cluster.includes("\ufe0f") || cluster.includes("\u20e3") || /\p{Emoji_Modifier}/u.test(cluster) ||
      (cluster.includes("\u200d") && /\p{Extended_Pictographic}/u.test(cluster)) ||
      (cluster.match(/\p{Regional_Indicator}/gu)?.length ?? 0) >= 2)) return 2
  if (/\p{Script=Hangul}/u.test(cluster)) return Math.max(0, ...widths)
  return sum
}

export function cellWidth(text, widthMethod = "unicode") {
  let width = 0
  for (const cluster of graphemes(text)) {
    width += graphemeWidth(cluster, widthMethod)
  }
  return width
}

export function truncateCells(text, width, widthMethod = "unicode") {
  const value = String(text ?? "").replace(/\s+/g, " ")
  const limit = Math.max(0, Math.floor(Number(width) || 0))
  if (limit === 0) return ""
  if (cellWidth(value, widthMethod) <= limit) return value
  if (limit === 1) return "\u2026"
  let out = ""
  let used = 0
  for (const char of graphemes(value)) {
    const w = graphemeWidth(char, widthMethod)
    if (used + w > limit - 1) break
    out += char
    used += w
  }
  return out + "\u2026"
}

export function wrapCells(text, width, widthMethod = "unicode") {
  const limit = Math.max(1, Math.floor(Number(width) || 1))
  const words = String(text ?? "").replace(/\s+/g, " ").trim().split(" ").filter(Boolean)
  const lines = []
  let line = ""

  // Split an oversized word into limit-sized cell chunks, push all complete
  // chunks and leave the remaining tail (if any) in `line`.
  const addLongWord = (word) => {
    let rest = word
    while (cellWidth(rest, widthMethod) > limit) {
      let chunk = ""
      for (const char of graphemes(rest)) {
        if (chunk && cellWidth(chunk + char, widthMethod) > limit) break
        // A double-width glyph cannot fit a one-cell pane. Emit it alone
        // rather than looping without consuming it; the full text is more
        // important than replacing it.
        if (!chunk && cellWidth(char, widthMethod) > limit) {
          chunk = char
          break
        }
        chunk += char
      }
      // Defensive fallback: always consume at least one character.
      if (!chunk) chunk = graphemes(rest)[0] ?? ""
      if (!chunk) break
      lines.push(chunk)
      rest = rest.slice(chunk.length)
    }
    line = rest
  }

  for (const word of words) {
    if (!line) {
      if (cellWidth(word, widthMethod) <= limit) line = word
      else addLongWord(word)
      continue
    }
    const next = `${line} ${word}`
    if (cellWidth(next, widthMethod) <= limit) {
      line = next
      continue
    }
    lines.push(line)
    line = ""
    if (cellWidth(word, widthMethod) <= limit) line = word
    else addLongWord(word)
  }
  if (line) lines.push(line)
  return lines.length ? lines : [""]
}
