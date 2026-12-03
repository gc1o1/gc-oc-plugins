
// Deterministic word wrapping for dialog rows.  The TUI text nodes never wrap
// on their own: a long intrinsic line makes Yoga widen the box and push the
// header hints out of it (the msg-summary finding behind `clip`), and the
// one-line `clip` cut hid the tail of every long description behind an
// ellipsis.  Rows are therefore wrapped here, ahead of layout, into lines
// that each fit the row budget; the caller sizes rows to the wrapped count.

/**
 * Wrap `text` to lines of at most `width` columns (string length, the same
 * measure `clip` uses).  Words are kept whole when they fit; a word longer
 * than the width is hard-sliced across lines.  Explicit newlines are honored
 * (blank lines stay blank), and no text is ever dropped — only moved down.
 * Leading/trailing whitespace of the text is not significant.
 */
export function wrapLines(text: string, width: number): string[] {
  const w = Math.max(1, Math.floor(width))
  const out: string[] = []
  for (const paragraph of String(text).split("\n")) {
    let line = ""
    for (const word of paragraph.trimEnd().split(" ")) {
      if (line.length > 0 && line.length + 1 + word.length <= w) {
        line += ` ${word}`
        continue
      }
      if (line.length > 0) {
        out.push(line.trimEnd())
        line = ""
      }
      let piece = word
      while (piece.length > w) {
        out.push(piece.slice(0, w))
        piece = piece.slice(w)
      }
      line = piece
    }
    out.push(line.trimEnd())
  }
  return out
}
