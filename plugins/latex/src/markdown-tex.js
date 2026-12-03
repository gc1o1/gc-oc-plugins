const specials = {
  "\\": "\\textbackslash{}", "{": "\\{", "}": "\\}", "$": "\\$",
  "&": "\\&", "#": "\\#", "%": "\\%", "_": "\\_",
  "~": "\\textasciitilde{}", "^": "\\textasciicircum{}",
};
const escapeText = (text) => [...text].map((ch) => specials[ch] || ch).join("");
const mathEnvs = new Set(["equation", "align", "gather", "multline", "alignat", "flalign", "displaymath"]);
const listItem = (line) => /^( *)([-+*]|\d+[.)])\s+(.+)$/.exec(line);
const fence = (line) => /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)\s*$/.exec(line);

// pdfLaTeX's default fonts lack many glyphs. Map common prose symbols for
// pdfTeX only; Unicode-aware engines keep the original characters.
const horizontalBoxes = new Set([..."─━┄┅┈┉╌╍═╴╶╸╺"]);
const verticalBoxes = new Set([..."│┃┆┇┊┋╎╏║╵╷╹╻"]);
const mathSymbol = (command) => `\\ensuremath{\\${command}}`;
const codePoint = (ch) => ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
const pdfUnicode = new Map([
  ...Array.from({ length: 128 }, (_, i) => {
    const ch = String.fromCodePoint(0x2500 + i);
    return [codePoint(ch), horizontalBoxes.has(ch) ? "-" : verticalBoxes.has(ch) ? "|" : "+"];
  }),
  ["00A0", "\\nobreakspace{}"], ["00A3", "\\pounds{}"], ["00A9", "\\copyright{}"],
  ["00AE", "\\textregistered{}"], ["00B0", mathSymbol("circ")], ["00B1", mathSymbol("pm")],
  ["00B5", mathSymbol("mu")], ["00D7", mathSymbol("times")], ["00F7", mathSymbol("div")],
  ...Object.entries({
    "0393": "Gamma", "0394": "Delta", "0398": "Theta", "039B": "Lambda", "039E": "Xi",
    "03A0": "Pi", "03A3": "Sigma", "03A5": "Upsilon", "03A6": "Phi", "03A8": "Psi", "03A9": "Omega",
    "03B1": "alpha", "03B2": "beta", "03B3": "gamma", "03B4": "delta", "03B5": "epsilon",
    "03B6": "zeta", "03B7": "eta", "03B8": "theta", "03B9": "iota", "03BA": "kappa",
    "03BB": "lambda", "03BC": "mu", "03BD": "nu", "03BE": "xi", "03C0": "pi",
    "03C1": "rho", "03C2": "varsigma", "03C3": "sigma", "03C4": "tau", "03C5": "upsilon",
    "03C6": "phi", "03C7": "chi", "03C8": "psi", "03C9": "omega",
  }).map(([code, command]) => [code, mathSymbol(command)]),
  ...Object.entries({
    "2190": "leftarrow", "2191": "uparrow", "2192": "rightarrow", "2193": "downarrow",
    "2194": "leftrightarrow", "21A6": "mapsto", "21D0": "Leftarrow", "21D2": "Rightarrow",
    "21D4": "Leftrightarrow",
    "2200": "forall", "2202": "partial", "2203": "exists", "2205": "emptyset",
    "2207": "nabla", "2208": "in", "2209": "notin", "220F": "prod", "2211": "sum",
    "2213": "mp", "2219": "cdot", "221A": "surd", "221D": "propto", "221E": "infty",
    "2220": "angle", "2227": "wedge", "2228": "vee", "2229": "cap", "222A": "cup",
    "222B": "int", "2234": "therefore", "2235": "because", "223C": "sim", "2243": "simeq",
    "2245": "cong", "2248": "approx", "2260": "neq", "2261": "equiv", "2264": "leq",
    "2265": "geq", "226A": "ll", "226B": "gg", "2282": "subset", "2283": "supset",
    "2286": "subseteq", "2287": "supseteq", "2295": "oplus", "2297": "otimes",
    "22A5": "perp", "22C5": "cdot",
    "25B2": "triangle", "25B6": "triangleright", "25BA": "triangleright",
    "25BC": "triangledown", "25C0": "triangleleft", "25C4": "triangleleft",
  }).map(([code, command]) => [code, mathSymbol(command)]),
  ["2010", "-"], ["2011", "\\mbox{-}"], ["2013", "--"], ["2014", "---"],
  ["2018", "`"], ["2019", "'"], ["201C", "``"], ["201D", "''"],
  ["2020", "\\dag{}"], ["2021", "\\ddag{}"], ["2022", "\\textbullet{}"], ["2026", "\\ldots{}"],
  ["2032", mathSymbol("prime")],
  ...Array.from({ length: 10 }, (_, i) => [`207${i.toString(16).toUpperCase()}`, `\\textsuperscript{${i}}`]),
  ...Array.from({ length: 10 }, (_, i) => [`208${i.toString(16).toUpperCase()}`, `\\textsubscript{${i}}`]),
  ["207A", "\\textsuperscript{+}"], ["207B", "\\textsuperscript{\\ensuremath{-}}"],
  ["207C", "\\textsuperscript{=}"], ["207D", "\\textsuperscript{(}"], ["207E", "\\textsuperscript{)}"],
  ["207F", "\\textsuperscript{n}"],
  ["208A", "\\textsubscript{+}"], ["208B", "\\textsubscript{\\ensuremath{-}}"],
  ["208C", "\\textsubscript{=}"], ["208D", "\\textsubscript{(}"], ["208E", "\\textsubscript{)}"],
  ["2122", "\\texttrademark{}"], ["2212", "\\ensuremath{-}"],
]);

// Declarations are inert outside pdfTeX. Any remaining non-ASCII character
// becomes a visible "?" instead of a fatal inputenc error, and the warning
// points at the Unicode-aware engines that can keep it.
function pdfUnicodeDeclarations(text, warn) {
  const declarations = [...pdfUnicode].map(([code, replacement]) => `\\DeclareUnicodeCharacter{${code}}{${replacement}}`);
  const seen = new Set();
  text.split("\n").forEach((line, index) => {
    for (const ch of line) {
      const code = ch.codePointAt(0);
      if (code < 0xA0) continue;
      // inputenc typesets Latin-1 letters with accents even under OT1.
      if (code <= 0xFF) continue;
      const key = codePoint(ch);
      if (pdfUnicode.has(key) || seen.has(key)) continue;
      seen.add(key);
      declarations.push(`\\DeclareUnicodeCharacter{${key}}{\\ensuremath{?}}`);
      warn(index + 1, `pdfLaTeX has no glyph for U+${key} (${ch}); its output will show "?" — use xelatex or lualatex to keep it`);
    }
  });
  return declarations.join("\n");
}

// Conversion never runs TeX. Raw math and extraPreamble are intentionally raw.
export function markdownToTex(markdown, { extraPreamble = "" } = {}) {
  if (typeof markdown !== "string" || typeof extraPreamble !== "string") throw new TypeError("expected strings");
  const diagnostics = [];
  const warn = (line, message) => diagnostics.push({ line, message });
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n").map((text, i) => ({ text, line: i + 1 }));

  function inline(text, line) {
    let out = "";
    for (let i = 0; i < text.length;) {
      const rest = text.slice(i);
      if (rest.startsWith("\\(") || rest.startsWith("\\[")) {
        const close = rest[1] === "(" ? "\\)" : "\\]";
        const end = text.indexOf(close, i + 2);
        if (end !== -1) { out += text.slice(i, end + 2); i = end + 2; continue; }
        warn(line, "unclosed math delimiter");
      }
      if (text[i] === "\\" && i + 1 < text.length && /[\\`*{}_\[\]()#+.!|$~>%-]/.test(text[i + 1])) {
        out += escapeText(text[i + 1]); i += 2; continue;
      }
      if (text[i] === "`") {
        const ticks = /^`+/.exec(rest)[0];
        const end = text.indexOf(ticks, i + ticks.length);
        if (end !== -1) {
          out += `\\texttt{${escapeText(text.slice(i + ticks.length, end))}}`;
          i = end + ticks.length; continue;
        }
        warn(line, "unclosed inline code");
      }
      if (text[i] === "$") {
        const delim = rest.startsWith("$$") ? "$$" : "$";
        let end = i + delim.length;
        while ((end = text.indexOf(delim, end)) !== -1 && text[end - 1] === "\\") end += delim.length;
        if (end !== -1 && end > i + delim.length) {
          const body = text.slice(i + delim.length, end);
          out += delim === "$$" ? `\\[${body}\\]` : `$${body}$`;
          i = end + delim.length; continue;
        }
        warn(line, "unclosed or empty math delimiter; escape literal dollars as \\$");
      }
      if (text[i] === "*" || text[i] === "_") {
        const ch = text[i];
        const marker = rest.startsWith(ch + ch) ? ch + ch : ch;
        const end = text.indexOf(marker, i + marker.length);
        // Intraword underscores are plain text, not emphasis.
        const intraword = ch === "_" && i > 0 && /\w/.test(text[i - 1]) && /\w/.test(text[i + 1] || "");
        if (!intraword && end > i + marker.length && !/\s/.test(text[i + marker.length])) {
          out += `\\${marker.length === 2 ? "textbf" : "emph"}{${inline(text.slice(i + marker.length, end), line)}}`;
          i = end + marker.length; continue;
        }
      }
      if (/^(?:!?\[[^\]]*\]\(|<\/?[A-Za-z][^>]*>|~~)/.test(rest)) warn(line, "unsupported inline Markdown (link, image, HTML or strikethrough); emitted literally");
      out += escapeText(text[i]); i++;
    }
    return out;
  }

  const tableCells = (text) => {
    text = text.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
    const cells = []; let cell = "";
    for (let i = 0; i < text.length;) {
      const rest = text.slice(i);
      let delimiter, close;
      if (text[i] === "`") delimiter = close = /^`+/.exec(rest)[0];
      else if (text[i] === "$") delimiter = close = rest.startsWith("$$") ? "$$" : "$";
      else if (rest.startsWith("\\(") || rest.startsWith("\\[")) {
        delimiter = rest.slice(0, 2); close = rest[1] === "(" ? "\\)" : "\\]";
      }
      if (delimiter) {
        let end = i + delimiter.length;
        while ((end = text.indexOf(close, end)) !== -1 && text[end - 1] === "\\") end += close.length;
        if (end > i + delimiter.length) {
          cell += text.slice(i, end + close.length); i = end + close.length; continue;
        }
      }
      if (text[i] === "\\" && i + 1 < text.length) { cell += text.slice(i, i + 2); i += 2; continue; }
      if (text[i] === "|") { cells.push(cell.trim()); cell = ""; }
      else cell += text[i];
      i++;
    }
    cells.push(cell.trim());
    return cells;
  };
  const tableRule = (text) => {
    const cells = tableCells(text);
    return text.includes("|") && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
  };
  const isStart = (items, i) => {
    const s = items[i]?.text || "";
    return !s.trim() || fence(s) || /^ {0,3}#{1,6}\s+/.test(s) || /^ {0,3}>/.test(s) ||
      listItem(s) || /^\s*(?:\$\$|\\\[|\\begin\{)/.test(s) ||
      (items[i + 1] && s.includes("|") && tableRule(items[i + 1].text));
  };

  function blocks(items, listDepth = 0, enumDepth = 0, inQuote = false) {
    const out = [];
    for (let i = 0; i < items.length;) {
      const { text, line } = items[i];
      if (!text.trim()) { i++; continue; }
      const f = fence(text);
      if (f) {
        let j = i + 1;
        const closing = new RegExp(`^ {0,3}${f[1][0]}{${f[1].length},}\\s*$`);
        while (j < items.length && !closing.test(items[j].text)) j++;
        if (j === items.length) warn(line, "unclosed fenced block");
        const body = items.slice(i + 1, j).map((x) => x.text).join("\n");
        if (/^(?:math|latex|tex)$/i.test(f[2])) {
          const environments = [...body.matchAll(/\\begin\{([a-zA-Z]+\*?)\}/g)].filter((m) => mathEnvs.has(m[1].replace(/\*$/, "")));
          if (environments.length) {
            let rest = body;
            while (rest.trim()) {
              const start = /^\s*\\begin\{([a-zA-Z]+\*?)\}/.exec(rest);
              if (!start || !mathEnvs.has(start[1].replace(/\*$/, ""))) break;
              const end = `\\end{${start[1]}}`, index = rest.indexOf(end, start[0].length);
              if (index < 0) break;
              rest = rest.slice(index + end.length);
            }
            if (rest.trim()) warn(line, "math fence mixes display environments with other content or has an unclosed environment; passed through as raw TeX");
            out.push(body);
          } else out.push(`\\[\n${body}\n\\]`);
        }
        else {
          // Escape code rather than using a verbatim environment whose end
          // delimiter might itself occur in the input.
          const codeLines = body.split("\n").map((s) => {
            if (!s) return "\\noindent\\mbox{}\\par";
            const escaped = [...s.replace(/\t/g, "    ")]
              .map((ch) => ch === " " ? "\\space{}" : `${escapeText(ch)}\\allowbreak{}`)
              .join("");
            return `\\noindent\\hangindent=1em\\hangafter=1\\texttt{${escaped}}\\par`;
          });
          const label = f[2] ? `Code (${escapeText(f[2])})` : "Code";
          out.push(`\\begin{quote}\n\\noindent{\\footnotesize\\textsf{${label}}}\\par\\smallskip\n{\\small\\raggedright\\parskip=0pt\n${codeLines.join("\n")}\n}\n\\end{quote}`);
        }
        i = j < items.length ? j + 1 : j; continue;
      }
      const raw = /^\s*\\begin\{([a-zA-Z]+\*?)\}/.exec(text);
      if (raw && mathEnvs.has(raw[1].replace(/\*$/, ""))) {
        const end = `\\end{${raw[1]}}`; let j = i;
        while (j < items.length && !items[j].text.includes(end)) j++;
        if (j === items.length) { warn(line, `unclosed ${raw[1]} environment; emitted literally`); out.push(escapeText(text)); i++; continue; }
        const endIndex = items[j].text.indexOf(end) + end.length;
        out.push([...items.slice(i, j).map((x) => x.text), items[j].text.slice(0, endIndex)].join("\n"));
        const suffix = items[j].text.slice(endIndex);
        if (suffix.trim()) { warn(items[j].line, "text after raw math environment emitted as a separate paragraph"); out.push(inline(suffix, items[j].line)); }
        i = j + 1; continue;
      }
      const display = /^\s*(\$\$|\\\[)/.exec(text);
      if (display) {
        const open = display[1], close = open === "$$" ? "$$" : "\\]";
        let body = text.slice(display[0].length), j = i;
        while (!body.includes(close) && j + 1 < items.length) body += "\n" + items[++j].text;
        const end = body.indexOf(close);
        if (end < 0) { warn(line, "unclosed display math; emitted literally"); out.push(escapeText(items.slice(i, j + 1).map((x) => x.text).join("\n"))); }
        else {
          out.push(`\\[${body.slice(0, end)}\\]`);
          if (body.slice(end + close.length).trim()) { warn(items[j].line, "text after display math emitted as a separate paragraph"); out.push(inline(body.slice(end + close.length), items[j].line)); }
        }
        i = j + 1; continue;
      }
      const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(text);
      if (heading) {
        const names = ["section", "subsection", "subsubsection", "paragraph", "subparagraph", "subparagraph"];
        if (heading[1].length === 6) warn(line, "level-six heading mapped to subparagraph");
        out.push(`\\${names[heading[1].length - 1]}*{${inline(heading[2], line)}}`); i++; continue;
      }
      if (/^ {0,3}>/.test(text)) {
        let j = i; const quoted = [];
        while (j < items.length && /^ {0,3}>/.test(items[j].text)) {
          quoted.push({ ...items[j], text: items[j].text.replace(/^ {0,3}> ?/, "") }); j++;
        }
        out.push(`\\begin{quote}\n${blocks(quoted, listDepth, enumDepth, true)}\n\\end{quote}`); i = j; continue;
      }
      const first = listItem(text);
      if (first) {
        const indent = first[1].length, ordered = /^\d/.test(first[2]);
        const environment = ordered ? "enumerate" : "itemize"; const entries = [];
        if (listDepth >= 4) warn(line, "LaTeX supports at most four nested list levels");
        let j = i, expected = ordered ? parseInt(first[2], 10) : 0;
        while (j < items.length) {
          const m = listItem(items[j].text);
          if (!m || m[1].length !== indent || /^\d/.test(m[2]) !== ordered) break;
          if (ordered && parseInt(m[2], 10) !== expected) warn(items[j].line, "nonsequential ordered list numbering");
          expected++;
          const content = [{ ...items[j], text: m[3] }]; j++;
          while (j < items.length && items[j].text.trim() && (items[j].text.match(/^ */)[0].length > indent)) {
            const n = Math.min(indent + 2, items[j].text.match(/^ */)[0].length);
            content.push({ ...items[j], text: items[j].text.slice(n) }); j++;
          }
          entries.push(`\\item ${blocks(content, listDepth + 1, enumDepth + (ordered ? 1 : 0), inQuote)}`);
        }
        const counter = ["enumi", "enumii", "enumiii", "enumiv"][enumDepth];
        const start = ordered && counter && parseInt(first[2], 10) !== 1 ? `\n\\setcounter{${counter}}{${parseInt(first[2], 10) - 1}}` : "";
        out.push(`\\begin{${environment}}${start}\n${entries.join("\n")}\n\\end{${environment}}`); i = j; continue;
      }
      if (items[i + 1] && text.includes("|") && tableRule(items[i + 1].text)) {
        const header = tableCells(text), rules = tableCells(items[i + 1].text);
        let j = i + 2; const rows = [header];
        while (j < items.length && items[j].text.includes("|") && items[j].text.trim()) rows.push(tableCells(items[j++].text));
        if (rules.length !== header.length || rows.some((row) => row.length !== header.length)) warn(line, "table column count mismatch; rows padded or truncated");
        // Paragraph columns wrap to the available width. Only top-level
        // tables use longtable because it cannot safely nest in a list.
        // Prefer more space for columns with longer content, but bound the
        // ratio so short columns remain legible. Widths sum to \linewidth.
        const weights = header.map((_, n) => rows.reduce(
          (weight, row) => Math.max(weight, Math.min(36, (row[n] || "").length)), 12));
        const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
        const columns = header.map((_, n) => {
          const align = rules[n]?.endsWith(":") ? (rules[n].startsWith(":") ? "centering" : "raggedleft") : "raggedright";
          return `>{\\${align}\\arraybackslash}p{\\dimexpr\\linewidth*${weights[n]}/${totalWeight}-2\\tabcolsep\\relax}`;
        }).join("");
        const renderRow = (row, bold = false) => header.map((_, n) => {
          const cell = inline(row[n] || "", line);
          return bold ? `\\textbf{${cell}}` : cell;
        }).join(" & ") + " \\\\";
        const headingRow = renderRow(header, true);
        const bodyRows = rows.slice(1).map((row) => renderRow(row)).join("\n");
        if (header.length > 8) warn(line, "table has more than eight columns; cells may be too narrow");
        const multiPage = listDepth === 0 && !inQuote;
        const env = multiPage ? "longtable" : "tabular";
        const repeated = multiPage ? `\\endfirsthead\n\\toprule\n${headingRow}\n\\midrule\n\\endhead\n` : "";
        out.push(`\\begin{${env}}{${columns}}\n\\toprule\n${headingRow}\n\\midrule\n${repeated}${bodyRows}\n\\bottomrule\n\\end{${env}}`);
        i = j; continue;
      }
      if (/^\s*(?:\\begin\{|```|~~~|\[[^\]]+\]:|---\s*$|___\s*$|\*\*\*\s*$| {4}\S)/.test(text)) warn(line, "unsupported block Markdown or TeX environment; emitted as text");
      let j = i + 1;
      while (j < items.length && !isStart(items, j)) j++;
      out.push(inline(items.slice(i, j).map((x) => x.text.trim()).join(" "), line)); i = j;
    }
    return out.join("\n\n");
  }

  const body = blocks(lines);
  const tex = ["\\documentclass{article}", "\\IfFileExists{amsmath.sty}{\\usepackage{amsmath}}{}", "\\IfFileExists{amssymb.sty}{\\usepackage{amssymb}}{}", "\\usepackage{array,longtable}", "\\IfFileExists{booktabs.sty}{\\usepackage{booktabs}}{\\providecommand{\\toprule}{\\hline}\\providecommand{\\midrule}{\\hline}\\providecommand{\\bottomrule}{\\hline}}", `\\ifdefined\\pdftexversion\n${pdfUnicodeDeclarations(markdown, warn)}\n\\fi`, extraPreamble, "\\begin{document}", body, "\\end{document}"].filter(Boolean).join("\n") + "\n";
  return { tex, diagnostics };
}
