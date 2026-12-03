import { test } from "node:test";
import assert from "node:assert/strict";
import { markdownToTex } from "../src/markdown-tex.js";
import plugin from "../index.js";

test("server plugin registers both tools", async () => {
  assert.equal(plugin.id, "latex");
const names = [];
const ctx = { tool: { transform: async (fn) => { const editor = { add: (tool) => names.push(tool.name) }; await fn(editor); return { dispose() {} }; } }, options: {} };
await plugin.setup(ctx);
assert.deepEqual(names.sort(), ["latex_pdf_path", "latex_render"]);

});

test("escapes ordinary text, code and Unicode without changing math", () => {
  const md = String.raw`# Title & 50%

Text # & % _ { } ~ ^ \$ and café. **bold** *italic* \(x_1\) $x^2$.

Inline \`code_%&\`.

\`\`\`js
  x = "a&b_%"; \\end{verbatim}
\`\`\``.replaceAll("\\`", "`");
  const { tex, diagnostics } = markdownToTex(md);
  assert.deepEqual(diagnostics, []);
  assert.match(tex, /\\section\*\{Title \\& 50\\%\}/);
  assert.ok(tex.includes(String.raw`Text \# \& \% \_ \{ \} \textasciitilde{} \textasciicircum{} \$ and café.`));
  assert.ok(tex.includes(String.raw`\textbf{bold} \emph{italic} \(x_1\) $x^2$`));
  assert.ok(tex.includes(String.raw`\texttt{code\_\%\&}`));
  const unbroken = tex.replaceAll(String.raw`\allowbreak{}`, "");
  assert.ok(unbroken.includes(String.raw`\space{}\space{}x\space{}=\space{}"a\&b\_\%";`));
  assert.ok(unbroken.includes(String.raw`\textbackslash{}\textbackslash{}end\{verbatim\}`));
});

test("pdfLaTeX declarations cover prose punctuation and subscripts", () => {
  const { tex, diagnostics } = markdownToTex("A … B — C – D, seed₁ − seed₂ ≈ 0.0063 ‘quoted’ “double” ± × ÷ √S");
  assert.deepEqual(diagnostics, []);
  for (const [code, replacement] of [
    ["2026", String.raw`\ldots{}`], ["2014", "---"], ["2013", "--"],
    ["2081", String.raw`\textsubscript{1}`], ["2082", String.raw`\textsubscript{2}`],
    ["2018", "`"], ["201C", "``"], ["2248", String.raw`\ensuremath{\approx}`],
    ["2212", String.raw`\ensuremath{-}`],
  ]) assert.ok(tex.includes(`\\DeclareUnicodeCharacter{${code}}{${replacement}}`), code);
});

test("unknown Unicode becomes a visible ? with a diagnostic instead of a fatal error", () => {
  const { tex, diagnostics } = markdownToTex("snow ☃ and emoji 😀");
  assert.ok(tex.includes("\\DeclareUnicodeCharacter{2603}{\\ensuremath{?}}"));
  assert.ok(tex.includes("\\DeclareUnicodeCharacter{1F600}{\\ensuremath{?}}"));
  assert.equal(diagnostics.length, 2);
  assert.ok(diagnostics.every((d) => /no glyph for U\+/.test(d.message)));
  assert.deepEqual(diagnostics.map((d) => d.line), [1, 1]);
});

test("display, fenced and raw mathematics remain raw", () => {
  const md = String.raw`$$
\frac{a_1}{b} & c
$$

\[x+y\]

\`\`\`math
E=mc^2
\`\`\`

\begin{align*}
a &= b \\
\end{align*}`.replaceAll("\\`", "`");
  const { tex, diagnostics } = markdownToTex(md);
  assert.deepEqual(diagnostics, []);
  for (const value of [String.raw`\frac{a_1}{b} & c`, String.raw`\[x+y\]`, "E=mc^2", String.raw`\begin{align*}`, String.raw`\end{align*}`]) assert.ok(tex.includes(value));
  assert.ok(tex.includes(String.raw`\IfFileExists{amsmath.sty}`));
});

test("mixed nested lists, quote, table and inline math", () => {
  const md = `> A **quote**\n>\n> - one\n>   - inner $x$\n> - two\n\n| Name | Value |\n| :--- | ---: |\n| a & b | \\|x\\| |\n\n1. first\n2. second`;
  const { tex, diagnostics } = markdownToTex(md);
  assert.deepEqual(diagnostics, []);
  assert.match(tex, /\\begin\{quote\}[\s\S]*\\textbf\{quote\}/);
  assert.match(tex, /\\begin\{itemize\}[\s\S]*\\item one[\s\S]*\\begin\{itemize\}[\s\S]*\\item inner \$x\$/);
  assert.ok(tex.includes(String.raw`\begin{longtable}`));
  assert.ok(tex.includes(String.raw`>{\raggedright\arraybackslash}p{`));
  assert.ok(tex.includes(String.raw`>{\raggedleft\arraybackslash}p{`));
  assert.ok(tex.includes(String.raw`a \& b & |x|`));
  assert.match(tex, /\\begin\{enumerate\}[\s\S]*\\item first[\s\S]*\\item second/);
});

test("ordered list starts use the matching nested counter", () => {
  const { tex, diagnostics } = markdownToTex("3. outer\n  5. inner\n  6. next");
  assert.deepEqual(diagnostics, []);
  assert.ok(tex.includes(String.raw`\setcounter{enumi}{2}`));
  assert.ok(tex.includes(String.raw`\setcounter{enumii}{4}`));
});

test("unsupported and malformed input reports diagnostics without execution", () => {
  const { tex, diagnostics } = markdownToTex('[link](https://example.org)\n\n$$ unclosed\n\\input{file}');
  assert.ok(diagnostics.some((d) => /unsupported inline/.test(d.message)));
  assert.ok(diagnostics.some((d) => /unclosed display/.test(d.message)));
  assert.ok(tex.includes(String.raw`\textbackslash{}input\{file\}`));
  assert.equal(diagnostics[0].line, 1);
});

test("literal escaped delimiters, inline display math and extra preamble", () => {
  const { tex, diagnostics } = markdownToTex(String.raw`Cost \$5, \*literal\*, and $$a_b$$.`, { extraPreamble: String.raw`\usepackage{example}` });
  assert.deepEqual(diagnostics, []);
  assert.ok(tex.includes(String.raw`Cost \$5, *literal*, and \[a_b\].`));
  assert.ok(tex.includes(String.raw`\usepackage{example}`));
});

test("malformed fences and table rows are diagnosed", () => {
  const table = markdownToTex("| a | b |\n| --- | --- |\n| one |");
  assert.ok(table.diagnostics.some((d) => /column count/.test(d.message)));
  const fenced = markdownToTex("```text\nopen & safe");
  assert.ok(fenced.diagnostics.some((d) => /unclosed fenced/.test(d.message)));
  assert.ok(fenced.tex.replaceAll(String.raw`\allowbreak{}`, "").includes(String.raw`open\space{}\&\space{}safe`));
});

test("tables preserve pipes inside math and code without losing later cells", () => {
  const md = String.raw`| A | B |
| --- | --- |
| $|x|$ | value |
| \(a|b\) | next |
| \[c|d\] | display |
| \`a|b\` | code |
| \$5 \| x | escaped |`.replaceAll("\\`", "`");
  const { tex, diagnostics } = markdownToTex(md);
  assert.deepEqual(diagnostics, []);
  for (const value of [String.raw`$|x|$ & value`, String.raw`\(a|b\) & next`, String.raw`\[c|d\] & display`, String.raw`\texttt{a|b} & code`, String.raw`\$5 | x & escaped`]) assert.ok(tex.includes(value), value);
});

test("fenced display environments are not nested in display math", () => {
  for (const env of ["align", "align*", "equation", "gather*"]) {
    const body = `\\begin{${env}}x&=y\\end{${env}}`;
    const { tex, diagnostics } = markdownToTex("```math\n" + body + "\n```");
    assert.deepEqual(diagnostics, []);
    assert.ok(tex.includes(body));
    assert.ok(!tex.includes("\\[\n" + body));
  }
  const mixed = markdownToTex("```math\nstart\n\\begin{align}x&=y\\end{align}\n```");
  assert.ok(mixed.diagnostics.some((d) => /mixes display environments/.test(d.message)));
  assert.ok(mixed.tex.includes("start\n\\begin{align}"));
  const two = "\\begin{align}a&=b\\end{align}\n\\begin{align}c&=d\\end{align}";
  assert.deepEqual(markdownToTex("```math\n" + two + "\n```").diagnostics, []);
  assert.ok(markdownToTex("```math\n" + two.replace("\n", "\ntext\n") + "\n```").diagnostics.some((d) => /mixes display environments/.test(d.message)));
  assert.ok(markdownToTex("```math\n\\begin{align}x\n```").diagnostics.some((d) => /unclosed environment/.test(d.message)));
  const plain = markdownToTex("```math\nx+y\n```");
  assert.ok(plain.tex.includes("\\[\nx+y\n\\]"));
});

test("text after raw math is escaped on the closing line", () => {
  for (const md of [String.raw`\begin{equation}x\end{equation} text & 50%`, "\\begin{align*}\nx&=y\n\\end{align*} text & 50%"]) {
    const { tex, diagnostics } = markdownToTex(md);
    assert.ok(tex.includes(String.raw`text \& 50\%`));
    assert.ok(diagnostics.some((d) => /text after raw math/.test(d.message)));
  }
  assert.deepEqual(markdownToTex(String.raw`\begin{equation}x\end{equation}`).diagnostics, []);
});

test("table uses wrapping aligned columns, bold repeated headers and rules", () => {
  const { tex, diagnostics } = markdownToTex("| Name | Value | Center |\n| :--- | ---: | :---: |\n| words here | $x^2$ | ok |");
  assert.deepEqual(diagnostics, []);
  assert.ok(tex.includes(String.raw`\usepackage{array,longtable}`));
  assert.ok(tex.includes(String.raw`\begin{longtable}`));
  for (const align of ["raggedright", "raggedleft", "centering"]) assert.ok(tex.includes(`\\${align}\\arraybackslash`));
  assert.ok(tex.includes(String.raw`\textbf{Name} & \textbf{Value} & \textbf{Center}`));
  assert.ok(tex.includes(String.raw`\endfirsthead`));
  assert.ok(tex.includes(String.raw`\toprule`));
  assert.ok(tex.includes(String.raw`words here & $x^2$ & ok`));
});

test("tables in quotes and list items use a nestable table", () => {
  const quoted = markdownToTex("> | Name | Value |\n> | --- | --- |\n> | x | 1 |");
  const listed = markdownToTex("- | Name | Value |\n  | --- | --- |\n  | x | 1 |");
  for (const output of [quoted, listed]) {
    assert.ok(output.tex.includes(String.raw`\begin{tabular}`));
    assert.ok(!output.tex.includes(String.raw`\begin{longtable}`));
  }
});

test("fenced code uses labelled, escaped, wrappable lines including blanks", () => {
  const source = "```python\n\tprint('a_%&')\n\n\\end{verbatim}\n" + "x".repeat(200) + "\n```";
  const { tex, diagnostics } = markdownToTex(source);
  assert.deepEqual(diagnostics, []);
  assert.ok(tex.includes("Code (python)"));
  assert.ok(tex.includes(String.raw`\allowbreak{}`));
  assert.ok(tex.includes(String.raw`\noindent\mbox{}\par`));
  const unbroken = tex.replaceAll(String.raw`\allowbreak{}`, "");
  assert.ok(unbroken.includes(String.raw`\space{}\space{}\space{}\space{}print('a\_\%\&')`));
  assert.ok(unbroken.includes(String.raw`\textbackslash{}end\{verbatim\}`));
  assert.ok(!tex.includes(String.raw`\begin{verbatim}`));
});
