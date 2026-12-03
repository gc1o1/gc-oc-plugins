// Language colorizers for code embedded in shell commands — heredoc bodies
// (`python3 - <<EOF … EOF`) and `python -c` / `node -e` / `bash -c` string
// payloads — plus the small discriminators that pick a language for them.
// Emits the same per-line { text, cls } segment contract and classes as
// shell-color.mjs (its bash tokenizer), so the viewer's codeColor table
// needs no changes:
//   keyword   language keywords                      (purple)
//   command   names after Python def/class           (accent)
//   string    quoted literals incl. triple-quoted    (green)
//   comment   # … / // … / -- … / /* … */            (muted)
//   variable  @decorators, numbers, f-string and     (cyan)
//             template-literal {…} interpolation,
//             and JSON object keys
//   operator  runs of +-*/%=<>!&|^~                  (yellow)
//   plain     identifiers, brackets, punctuation     (base)
// pythonSegments is a dedicated tokenizer (r/b/u/f prefixes, triple-quoted
// strings, f-string interpolation, def/class names, decorators); json,
// javascript and sql run through the small generic tokenizer. Languages
// without a tokenizer fall back to plain rows (the old heredoc behavior).
// Pure and dependency-free.

const PY_KEYWORDS = new Set([
  "False", "None", "True", "and", "as", "assert", "async", "await", "break",
  "class", "continue", "def", "del", "elif", "else", "except", "finally",
  "for", "from", "global", "if", "import", "in", "is", "lambda", "nonlocal",
  "not", "or", "pass", "raise", "return", "try", "while", "with", "yield",
])

const JS_KEYWORDS = new Set([
  "async", "await", "break", "case", "catch", "class", "const", "continue",
  "default", "delete", "do", "else", "export", "extends", "false", "finally",
  "for", "from", "function", "if", "import", "in", "instanceof", "let", "new",
  "null", "return", "static", "super", "switch", "this", "throw", "true",
  "try", "typeof", "undefined", "var", "void", "while", "with", "yield",
])

// Lowercased; SQL keyword matching is case-insensitive.
const SQL_KEYWORDS = new Set([
  "all", "alter", "and", "as", "asc", "between", "by", "case", "column",
  "count", "create", "cross", "default", "delete", "desc", "distinct", "drop",
  "else", "end", "exists", "from", "full", "group", "having", "in", "index",
  "inner", "insert", "into", "is", "join", "key", "left", "like", "limit",
  "max", "min", "not", "null", "offset", "on", "or", "order", "outer", "over",
  "partition", "primary", "references", "right", "select", "set", "sum",
  "table", "then", "union", "unique", "update", "values", "view", "when",
  "where", "with",
])

// Generic-tokenizer specs: line/block comment syntax, string quotes (multi =
// may span lines, interp = interpolation marker colored as variable, keys =
// string followed by `:` is an object key), keyword set, ci = case-insensitive.
export const LANG_SPECS = {
  json: {
    line: null, block: null, keywords: new Set(["true", "false", "null"]),
    quotes: [{ ch: '"', keys: true }],
  },
  javascript: {
    line: "//", block: ["/*", "*/"], keywords: JS_KEYWORDS,
    quotes: [{ ch: '"' }, { ch: "'" }, { ch: "`", multi: true, interp: "${" }],
  },
  sql: {
    line: "--", block: ["/*", "*/"], keywords: SQL_KEYWORDS, ci: true,
    quotes: [{ ch: "'" }],
  },
}

// Number literal at `line[i]` (sticky match), else null. Underscores,
// 0x/0o/0b bases, floats and exponents, Python's j suffix.
const NUM_RE = /(?:0[xXoObB][0-9a-fA-F_]+|[0-9][0-9_]*(?:\.[0-9_]*)?(?:[eE][+-]?[0-9_]+)?[jJ]?|\.[0-9_](?:[0-9_]*)(?:[eE][+-]?[0-9_]+)?[jJ]?)/y

const WORD_RE = /[A-Za-z0-9_]/

function makePush(segs) {
  return (text, cls) => {
    if (!text) return
    const last = segs[segs.length - 1]
    if (last && last.cls === cls) last.text += text
    else segs.push({ text, cls })
  }
}

// Index just past the `}` matching the `{` at `k`, or -1 when unterminated.
function braceEnd(line, k) {
  let depth = 0
  for (let i = k; i < line.length; i++) {
    if (line[i] === "{") depth++
    else if (line[i] === "}") {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return -1
}

/**
 * String content scanner shared by the Python and generic tokenizers: from
 * `start` to the closing `delim` (backslash escapes honored), pushing text as
 * `strCls` and `interp`-introduced {…} runs as "variable". Returns the index
 * just past the closing delimiter, or -1 when the line ends inside the
 * string.
 */
function quotedBody(line, start, delim, interp, push, strCls = "string") {
  const n = line.length
  let j = start
  while (j < n) {
    const ch = line[j]
    if (ch === "\\") {
      push(line.slice(j, j + 2), strCls)
      j += 2
      continue
    }
    if (line.startsWith(delim, j)) {
      push(delim, strCls)
      return j + delim.length
    }
    if (interp && line.startsWith(interp, j)) {
      // {{ is a literal brace in f-strings; a lone marker without its
      // matching } stays string text and scanning continues.
      if (interp === "{" && line[j + 1] === "{") {
        push("{{", strCls)
        j += 2
        continue
      }
      const e = braceEnd(line, interp === "{" ? j : j + 1)
      if (e === -1) {
        push(interp, strCls)
        j += interp.length
        continue
      }
      push(line.slice(j, e), "variable")
      j = e
      continue
    }
    if (interp === "{" && line.startsWith("}}", j)) {
      push("}}", strCls)
      j += 2
      continue
    }
    let k = j
    while (
      k < n && line[k] !== "\\" && !line.startsWith(delim, k) &&
      !(interp && line.startsWith(interp, k)) &&
      !(interp === "{" && line.startsWith("}}", k))
    ) k++
    push(line.slice(j, k), strCls)
    j = k
  }
  return -1
}

// A Python string literal starts at `i`: optional r/b/u/f prefix letters in
// front of a quote. Returns { prefix, quote, f } or null. Valid prefixes are
// at most two letters, so identifiers like `buf"…"` are not misread.
function pyStringAt(line, i) {
  for (let p = 0; p <= 2; p++) {
    const q = line[i + p]
    if (q === "'" || q === '"') {
      return { prefix: p, quote: q, f: /f/i.test(line.slice(i, i + p)) }
    }
    if (!/[rbufRBUF]/.test(q ?? "")) return null
  }
  return null
}

function pyLine(line, st) {
  const segs = []
  const push = makePush(segs)
  const n = line.length
  let i = 0
  if (st.block) {
    const end = quotedBody(line, 0, st.block.delim, st.block.f ? "{" : null, push)
    if (end === -1) return segs
    st.block = null
    i = end
  }
  while (i < n) {
    const ch = line[i]
    if (ch === "#") {
      push(line.slice(i), "comment")
      return segs
    }
    const str = pyStringAt(line, i)
    if (str) {
      const triple = line.startsWith(str.quote + str.quote + str.quote, i + str.prefix)
      const delim = triple ? str.quote + str.quote + str.quote : str.quote
      const open = str.prefix + (triple ? 3 : 1)
      push(line.slice(i, i + open), "string")
      const end = quotedBody(line, i + open, delim, str.f ? "{" : null, push)
      if (end === -1) {
        // Triple-quoted strings carry into the next lines; plain quoted
        // strings end at the line (an unterminated one is a syntax error).
        if (triple) st.block = { delim, f: str.f }
        return segs
      }
      i = end
      continue
    }
    // Statement-level @ starts a decorator; mid-line @ is the matmul operator.
    if (ch === "@" && line.slice(0, i).trim() === "" && /[A-Za-z_]/.test(line[i + 1] ?? "")) {
      let j = i + 1
      while (j < n && (WORD_RE.test(line[j]) || line[j] === ".")) j++
      push(line.slice(i, j), "variable")
      i = j
      continue
    }
    NUM_RE.lastIndex = i
    const num = NUM_RE.exec(line)
    if (num) {
      push(num[0], "variable")
      i += num[0].length
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i
      while (j < n && WORD_RE.test(line[j])) j++
      const word = line.slice(i, j)
      if (PY_KEYWORDS.has(word)) {
        push(word, "keyword")
        // The name after def/class rides along as "command" (accent).
        if (word === "def" || word === "class") {
          let k = j
          while (k < n && (line[k] === " " || line[k] === "\t")) k++
          let e = k
          if (/[A-Za-z_]/.test(line[e] ?? "")) {
            while (e < n && WORD_RE.test(line[e])) e++
            push(line.slice(j, k), "plain")
            push(line.slice(k, e), "command")
            j = e
          }
        }
      } else {
        push(word, "plain")
      }
      i = j
      continue
    }
    if (/[+\-*/%=<>!&|^~@]/.test(ch)) {
      let j = i
      while (j < n && /[+\-*/%=<>!&|^~@]/.test(line[j])) j++
      push(line.slice(i, j), "operator")
      i = j
      continue
    }
    push(ch, "plain")
    i++
  }
  return segs
}

/**
 * Tokenize Python `text` into one { text, cls } segment list per line.
 * Triple-quoted string state carries across lines.
 */
export function pythonSegments(text) {
  const st = { block: null }
  const out = []
  for (const line of String(text ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    out.push(pyLine(line, st))
  }
  return out
}

function genLine(line, st, spec) {
  const segs = []
  const push = makePush(segs)
  const n = line.length
  let i = 0
  if (st.block) {
    const close = spec.block[1]
    const k = line.indexOf(close)
    if (k === -1) {
      push(line, "comment")
      return segs
    }
    push(line.slice(0, k + close.length), "comment")
    st.block = false
    i = k + close.length
  }
  if (st.quote) {
    const q = st.quote
    const end = quotedBody(line, 0, q.ch, q.interp ?? null, push)
    if (end === -1) return segs
    st.quote = null
    i = end
  }
  while (i < n) {
    const ch = line[i]
    if (spec.line && line.startsWith(spec.line, i)) {
      push(line.slice(i), "comment")
      return segs
    }
    if (spec.block && line.startsWith(spec.block[0], i)) {
      const close = spec.block[1]
      const k = line.indexOf(close, i + spec.block[0].length)
      if (k === -1) {
        push(line.slice(i), "comment")
        st.block = true
        return segs
      }
      push(line.slice(i, k + close.length), "comment")
      i = k + close.length
      continue
    }
    const q = spec.quotes.find((qp) => qp.ch === ch)
    if (q) {
      // Object keys ("…":) read as variables — look the closing quote up
      // first so the whole key token recolors.
      let strCls = "string"
      if (q.keys) {
        let k = i + 1
        while (k < n && line[k] !== q.ch) k += line[k] === "\\" ? 2 : 1
        let e = k + 1
        while (e < n && line[e] === " ") e++
        if (line[k] === q.ch && line[e] === ":") strCls = "variable"
      }
      push(ch, strCls)
      const end = quotedBody(line, i + 1, q.ch, q.interp ?? null, push, strCls)
      if (end === -1) {
        if (q.multi) st.quote = q
        return segs
      }
      i = end
      continue
    }
    NUM_RE.lastIndex = i
    const num = NUM_RE.exec(line)
    if (num) {
      push(num[0], "variable")
      i += num[0].length
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i
      while (j < n && WORD_RE.test(line[j])) j++
      const word = line.slice(i, j)
      push(word, spec.keywords.has(spec.ci ? word.toLowerCase() : word) ? "keyword" : "plain")
      i = j
      continue
    }
    if (/[+\-*/%=<>!&|^~?]/.test(ch)) {
      let j = i
      while (j < n && /[+\-*/%=<>!&|^~?]/.test(line[j])) j++
      push(line.slice(i, j), "operator")
      i = j
      continue
    }
    push(ch, "plain")
    i++
  }
  return segs
}

/**
 * Tokenize `text` with a LANG_SPECS entry (json / javascript / sql) into one
 * { text, cls } segment list per line. Block-comment and template-literal
 * state carries across lines.
 */
export function genericSegments(text, spec) {
  const st = { block: false, quote: null }
  const out = []
  for (const line of String(text ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    out.push(genLine(line, st, spec))
  }
  return out
}

/**
 * Segment rows for an embedded body in `lang`: python and the LANG_SPECS
 * languages get their tokenizer, anything else (null included) stays plain —
 * one single plain segment per line, the old heredoc behavior.
 */
export function codeSegments(lang, text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n")
  if (lang === "python") return pythonSegments(text)
  const spec = LANG_SPECS[lang]
  if (spec) return genericSegments(text, spec)
  return lines.map((line) => [{ text: line, cls: "plain" }])
}

const SHELL_WORDS = new Set(["sh", "bash", "zsh", "ksh", "dash"])

/**
 * Language of an interpreter word (`python3`, `/usr/bin/node`, `bash`, …) or
 * null. Matched against the word's basename, so paths work.
 */
export function interpreterLang(word) {
  const base = String(word ?? "").replace(/^[="'{]+|[}>"']+$|[;,]$/g, "").split("/").pop().toLowerCase()
  if (/^(python|python[0-9.]+|pypy[0-9.]*)$/.test(base)) return "python"
  if (/^(node|nodejs|deno|bun)$/.test(base)) return "javascript"
  if (SHELL_WORDS.has(base)) return "shell"
  return null
}

// Heredoc tags that name a language (`cat <<PY … PY`).
const TAG_LANGS = {
  PY: "python", PYTHON: "python", PYTHON3: "python", PY3: "python",
  JS: "javascript", JAVASCRIPT: "javascript", NODE: "javascript",
  JSON: "json", SQL: "sql",
  SH: "shell", BASH: "shell", ZSH: "shell", SHELL: "shell",
}

/**
 * Language for a heredoc body from its tag (`<<PY`) or an interpreter word on
 * the opener line (`python3 - <<EOF`), or null when neither names one.
 */
export function heredocLang(tag, opener) {
  const hint = TAG_LANGS[String(tag ?? "").toUpperCase()]
  if (hint) return hint
  for (const word of String(opener ?? "").split(/\s+/)) {
    const lang = interpreterLang(word)
    if (lang) return lang
  }
  return null
}

/**
 * Best-effort language guess from the body text itself: shebang first, then
 * one signature pattern per supported language. Returns a lang code or null.
 */
export function sniffLang(text) {
  const s = String(text ?? "")
  const first = s.split("\n", 1)[0]
  if (first.startsWith("#!")) {
    for (const word of first.slice(2).split(/\s+/).reverse()) {
      const lang = interpreterLang(word)
      if (lang) return lang
    }
  }
  if (/^\s*(?:from\s+\S+\s+import|import\s+\w|def\s+\w+\s*\(|class\s+\w+\s*[(:]|print\s*\()/m.test(s)) return "python"
  const t = s.trim()
  if (t.startsWith("{") || t.startsWith("[")) {
    try {
      JSON.parse(t)
      return "json"
    } catch {}
  }
  if (/^\s*(?:select\s+[\w*]|insert\s+into|update\s+\w+\s+set|delete\s+from|create\s+table)/im.test(s)) return "sql"
  if (/^\s*(?:const\s+\w|let\s+\w|var\s+\w|function\s+\w|=>\s*\{|console\.(?:log|error)|module\.exports|require\s*\()/m.test(s)) return "javascript"
  return null
}
