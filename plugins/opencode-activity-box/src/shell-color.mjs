// Shell syntax colorizer — a port of the companion TUI's bash tokenizer
// (bashStyleLineSegments / bashStyleSegments).
// It emits { text, cls } segments per line instead of ANSI strings so the
// viewer can paint each token with its own theme color:
//   keyword   shell keywords in command position   (bold magenta there)
//   command   the command word                     (bold there)
//   string    '...' / "..." spans, multi-line      (green)
//   comment   # ... to end of line                 (gray)
//   variable  $name, ${...}, $(...)                (cyan)
//   operator  | & ; < > ( ) runs, <<TAG heredocs   (yellow)
//   plain     arguments, flags, numbers, heredoc bodies (default)
// Semantics match the Simple TUI exactly: a word is a "command" only at line
// start or right after an operator, and after any word (keyword included)
// the rest of the words on that command line are plain. Unlike there, code
// embedded in the command is language-colored: heredoc bodies and `python
// -c` / `node -e` / `bash -c` string payloads are handed to the colorizers
// in lang-color.mjs (Python, JSON, JavaScript, SQL; shells recurse back in
// here) once their language is recognized from the heredoc tag, an
// interpreter word, or the body itself. Unrecognized bodies stay uncolored,
// like in the Simple TUI. Pure and dependency-free.

import { codeSegments, heredocLang, interpreterLang, sniffLang } from "./lang-color.mjs"

const BASH_KEYWORDS = new Set([
  "if", "then", "elif", "else", "fi", "for", "while", "until", "do", "done",
  "case", "esac", "in", "select", "function", "time", "coproc",
])

// Segments for one line. `st` = { single, double, heredoc } carries quote and
// heredoc state across lines of the same command; `st.lastWord` / `st.cmdLang`
// remember the last word and the interpreter seen on the current command
// (reset at operators and line ends) so `-c`/`-e` payloads can be recognized.
function lineSegments(line, st) {
  const segs = []
  const push = (text, cls) => {
    if (!text) return
    const last = segs[segs.length - 1]
    if (last && last.cls === cls) last.text += text
    else segs.push({ text, cls })
  }
  let cmd = true
  let word = ""
  const emitWord = () => {
    if (!word) return
    if (cmd) {
      push(word, BASH_KEYWORDS.has(word) ? "keyword" : "command")
      cmd = false
    } else {
      push(word, "plain")
    }
    st.lastWord = word
    st.cmdLang = interpreterLang(word) || st.cmdLang
    word = ""
  }
  let i = 0
  const n = line.length
  while (i < n) {
    const ch = line[i]
    if (st.single) {
      const j = line.indexOf("'", i)
      if (j === -1) {
        push(line.slice(i), "string")
        return segs
      }
      push(line.slice(i, j + 1), "string")
      i = j + 1
      st.single = false
      continue
    }
    if (st.double) {
      let j = i
      while (j < n) {
        if (line[j] === "\\") {
          j += 2
          continue
        }
        if (line[j] === '"') break
        j++
      }
      if (j >= n) {
        push(line.slice(i), "string")
        return segs
      }
      push(line.slice(i, j + 1), "string")
      i = j + 1
      st.double = false
      continue
    }
    if (ch === "#") {
      emitWord()
      push(line.slice(i), "comment")
      return segs
    }
    if (ch === "'" || ch === '"') {
      emitWord()
      let j = i + 1
      while (j < n) {
        if (ch === '"' && line[j] === "\\") {
          j += 2
          continue
        }
        if (line[j] === ch) break
        j++
      }
      if (j >= n) {
        push(line.slice(i), "string")
        if (ch === "'") st.single = true
        else st.double = true
        return segs
      }
      // `python -c '…'` / `node -e '…'` payloads: a quoted string right after
      // a -c/-e word on a command with a known interpreter is colored in that
      // language (quotes stay string-green). Single-line payloads only — a
      // payload spanning lines keeps its plain string coloring.
      const lang = st.lastWord === "-c" || st.lastWord === "-e" ? st.cmdLang : null
      const inner = line.slice(i + 1, j)
      const rows = lang && inner ? langSegments(lang, inner) : null
      if (rows) {
        push(ch, "string")
        for (const seg of rows[0] ?? []) push(seg.text, seg.cls)
        push(ch, "string")
      } else {
        push(line.slice(i, j + 1), "string")
      }
      i = j + 1
      continue
    }
    if (ch === "\\") {
      word += line.slice(i, i + 2)
      i += 2
      continue
    }
    if (ch === "$") {
      emitWord()
      let j = i + 1
      if (line[j] === "{") {
        const k = line.indexOf("}", j)
        j = k === -1 ? n : k + 1
      } else if (line[j] === "(") {
        let deep = 0
        let k = j
        for (; k < n; k++) {
          if (line[k] === "'") {
            const q = line.indexOf("'", k + 1)
            if (q === -1) {
              k = n
              break
            }
            k = q
            continue
          }
          if (line[k] === "(") deep++
          else if (line[k] === ")") {
            deep--
            if (!deep) break
          }
        }
        j = k < n ? k + 1 : n
      } else {
        while (j < n && /[A-Za-z_0-9@*#?$!-]/.test(line[j])) j++
      }
      push(line.slice(i, j), "variable")
      i = j
      cmd = false
      continue
    }
    if (/[|&;<>()]/.test(ch)) {
      emitWord()
      let j = i + 1
      if (j < n && line[j] === ch && ch !== "(" && ch !== ")") j++
      else if (ch === "<" && j < n && (line[j] === "&" || line[j] === ">")) j++
      else if (ch === ">" && j < n && line[j] === "&") j++
      // Heredoc: <<[-] TAG — the tag rides along with the operator token.
      if (ch === "<" && line[i + 1] === "<" && (j >= n || line[j] !== "<")) {
        let k = j
        if (line[k] === "-") k++
        while (k < n && (line[k] === " " || line[k] === "\t")) k++
        const q = line[k] === "'" || line[k] === '"' ? line[k] : null
        if (q) k++
        let tag = ""
        while (k < n && (q ? line[k] !== q : /[A-Za-z_0-9]/.test(line[k]))) {
          tag += line[k]
          k++
        }
        if (tag) st.heredoc = tag
        if (q) k++
        j = k
      }
      push(line.slice(i, j), "operator")
      i = j
      cmd = true
      st.lastWord = ""
      st.cmdLang = null
      continue
    }
    if (ch === " " || ch === "\t") {
      emitWord()
      push(ch, "plain")
      i++
      continue
    }
    word += ch
    i++
  }
  emitWord()
  return segs
}

/**
 * Segment rows for an embedded body in `lang`: shells recurse into
 * shellSegments, everything else goes through lang-color.mjs's codeSegments
 * (whose unknown-language fallback is plain rows).
 */
function langSegments(lang, text) {
  if (lang === "shell") return shellSegments(text)
  return codeSegments(lang, text)
}

/**
 * Tokenize `text` into one { text, cls } segment list per line. Quote state
 * carries across lines. Heredoc bodies get language coloring when the tag
 * (`<<PY`), an interpreter word on the opener line (`python3 - <<EOF`), or
 * the body text itself names a supported language; otherwise they stay
 * plain, matching the Simple TUI. The closing tag line is always plain.
 */
export function shellSegments(text) {
  const st = { single: false, double: false, heredoc: null, lastWord: "", cmdLang: null, opener: null }
  const out = []
  let body = []
  // Body rows for a finished heredoc (closing tag excluded), language-colored
  // when recognized.
  const flushBody = (code, tag, opener) => {
    const lang = heredocLang(tag, opener) || sniffLang(code.join("\n"))
    out.push(...langSegments(lang, code.join("\n")))
  }
  for (const line of String(text ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    if (st.heredoc) {
      body.push(line)
      if (line.trim() === st.heredoc) {
        const tag = st.heredoc
        const opener = st.opener
        st.heredoc = null
        st.opener = null
        flushBody(body.slice(0, -1), tag, opener)
        out.push([{ text: line, cls: "plain" }])
        body = []
      }
      continue
    }
    const opened = st.heredoc
    out.push(lineSegments(line, st))
    if (!opened && st.heredoc) st.opener = line
    // Interpreter/-c tracking spans one command only: reset at line ends
    // unless a quoted string continues onto the next line.
    if (!st.single && !st.double) {
      st.lastWord = ""
      st.cmdLang = null
    }
  }
  if (body.length) flushBody(body, st.heredoc, st.opener)
  return out
}

// ANSI SGR foreground parameters → segment classes (the viewer maps the
// classes onto theme hues). 30-37 are the classic colors, 90-97 the bright
// ones; white/bright-white map to base because terminal white is our
// default text color. Bold/dim/italic are ignored.
const ANSI_FG = {
  30: "ansi-base", 31: "ansi-red", 32: "ansi-green", 33: "ansi-yellow",
  34: "ansi-blue", 35: "ansi-purple", 36: "ansi-cyan", 37: "ansi-base",
  90: "ansi-muted", 91: "ansi-red", 92: "ansi-green", 93: "ansi-yellow",
  94: "ansi-blue", 95: "ansi-purple", 96: "ansi-cyan", 97: "ansi-base",
}

/**
 * Split terminal output into one { text, cls } segment list per line, the
 * way a terminal paints it: SGR color codes (`\x1b[...m`) become `ansi-*`
 * classes and carry across lines until reset, every other escape (cursor
 * moves, OSC titles, lone ESC) is stripped, `\r` is dropped (so CRLF endings
 * collapse to `\n`), and other control characters are removed. Escapes are
 * matched with sticky regexes in place — slicing the remaining source per
 * ESC (the old way) was O(n·escapes) and froze on heavily-colored output.
 */
const CSI_RE = /\x1b\[([0-9;:?]*)([@-~])/y
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/y

export function ansiSegments(text) {
  const rows = []
  let row = []
  let cls = "plain"
  const push = (piece, style) => {
    if (!piece) return
    const last = row[row.length - 1]
    if (last && last.cls === style) last.text += piece
    else row.push({ text: piece, cls: style })
  }
  const source = String(text ?? "")
  let buf = ""
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    if (ch === "\x1b") {
      push(buf, cls)
      buf = ""
      CSI_RE.lastIndex = i
      const csi = CSI_RE.exec(source)
      OSC_RE.lastIndex = i
      const osc = csi ? null : OSC_RE.exec(source)
      if (csi) {
        if (csi[2] === "m") {
          const params = csi[1]
          if (params === "") cls = "plain"
          for (const code of params.split(";")) {
            const n = Number(code)
            if (code === "" ) continue
            if (n === 0 || n === 39) cls = "plain"
            else if (ANSI_FG[n]) cls = ANSI_FG[n]
          }
        }
        i = CSI_RE.lastIndex
      } else if (osc) {
        i = OSC_RE.lastIndex
      } else {
        i += 2
      }
      continue
    }
    if (ch === "\n") {
      push(buf, cls)
      buf = ""
      rows.push(row)
      row = []
      i += 1
      continue
    }
    if (ch === "\r" || (ch < " " && ch !== "\t")) {
      i += 1
      continue
    }
    buf += ch
    i += 1
  }
  push(buf, cls)
  rows.push(row)
  return rows
}
