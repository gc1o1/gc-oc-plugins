// Fenced code block layout for the full-screen viewer — splitting ``` / ~~~
// runs out of a section body so every block can carry a [cp] copy button the
// way md-table.mjs's tables do. The viewer does not beautify the source: the
// fence lines render as ordinary rows; the [cp] payload is the block's
// content verbatim, without them. Pure and
// dependency-free.

/** Opening fence: up to 3 leading spaces, 3+ backticks/tildes, info string. */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/
/** Closing fence: same run with nothing after it (CommonMark). */
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/

/**
 * Split `body` into alternating text and code parts: { code: [lines], lang,
 * open, close } for each fenced block (`open` is the opener line verbatim,
 * `close` the closer line verbatim or null when the block runs to the end;
 * `code` holds only the content between them — the opener's info string is
 * the `lang`; a shorter or info-carrying lookalike is content, and an
 * unclosed block runs to the end like markdown), { text } for the text
 * between blocks. Text keeps its exact newlines; callers re-wrap it. Code
 * lines are kept verbatim so tables and other markup inside a block stay
 * untouched.
 */
export function splitCodeRuns(body) {
  const lines = String(body ?? "").replace(/\r\n?/g, "\n").split("\n")
  const parts = []
  let text = []
  let fence = null
  let code = null
  const flushText = () => {
    if (text.length) {
      parts.push({ text: text.join("\n") })
      text = []
    }
  }
  const flushCode = (close) => {
    parts.push({ code, lang: fence.lang, open: fence.line, close: close ?? null })
    fence = null
    code = null
  }
  for (const line of lines) {
    if (code) {
      const close = FENCE_CLOSE.exec(line)
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) {
        flushCode(line)
        continue
      }
      code.push(line)
      continue
    }
    const open = FENCE_OPEN.exec(line)
    // CommonMark: a backtick opener's info string may not contain backticks.
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      flushText()
      fence = { char: open[1][0], len: open[1].length, lang: open[2].trim(), line }
      code = []
      continue
    }
    text.push(line)
  }
  if (code) flushCode(null) // unclosed block runs to the end
  flushText()
  return parts
}

/** The [cp] payload: the block's content verbatim (fence lines excluded). */
export function codeBlockCopyText(lines) {
  return (lines ?? []).map((line) => String(line)).join("\n")
}
