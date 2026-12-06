# latex

A standalone OpenCode V2 plugin that typesets Markdown or TeX, shows the
result in a full-screen TUI reader, and can mirror one PDF to a fixed path for
an external viewer. It has no npm dependencies and imports no other plugin;
rendering uses external TeX and PDF tools (see Requirements).

## Installation

From the repository root, run `./install.sh latex` on Linux or in Git Bash
on Windows. The installer copies the plugin to `~/.config/opencode/plugins/latex`
and replaces an installed copy when the local files differ; the separate user
options file is not touched. Restart OpenCode afterwards so it reloads the
plugin. Do not move or remove `plugin-options/latex.json` if you want to keep
your settings.

The default configuration uses `auto` for both commands, so the plugin needs
the external tools below. The installer runs `check-deps.sh` and prints the
install commands for your platform when something is missing. To let it install
the missing programs as well:

```sh
./install.sh --install-deps latex
```

The check also runs for an already up-to-date installation, and the script can
be used on its own from this directory or the installed copy:

```sh
./check-deps.sh            # report missing programs and print commands
./check-deps.sh --install  # install them with the system package manager
```

It checks for a TeX engine and a PDF rasterizer, supports Debian/Ubuntu,
Fedora/RHEL, Arch, openSUSE and Alpine package managers, Homebrew on macOS, and
prints manual instructions on Windows. After installing, ensure the tools are
on OpenCode's `PATH`, restart OpenCode, and run `/latex` in a session with an
assistant reply. No options file is required. If an auto-detected tool is still
missing, `latex_pdf_path` reports the toolchain status and the render error
points at `check-deps.sh`.

## Requirements

The plugin has no npm dependencies, but rendering needs external programs on
`PATH` (or named explicitly in `pdfCommand` / `pngCommand`):

- **TeX engine** — one of `pdflatex`, `xelatex`, `lualatex`, `tectonic`, or
  `latexmk` (which also invokes `pdflatex`). Auto-detection order is
  `pdflatex`, `xelatex`, `lualatex`, `tectonic`, `latexmk`.
- **PDF rasterizer** — one of `pdftoppm` (Poppler), `mutool` (MuPDF), `gs`
  (Ghostscript), or `magick` (ImageMagick 7). Needed for the page-image
  viewer; set `pngCommand` to `"none"` to keep only the PDF.
- **LaTeX packages** — generated documents need `array`, `longtable` and
  `geometry` (for the default page preset);
  `booktabs` is used when installed.

`check-deps.sh` checks the default `auto` configuration and installs a minimal
set: TeX Live and Poppler (`tectonic` and Poppler with Homebrew on macOS). The
script does not apply if you configured explicit `pdfCommand`/`pngCommand`
values, and a missing rasterizer is harmless when `pngCommand` is `"none"`.

Example installs:

| Platform | TeX engine | Rasterizer |
| --- | --- | --- |
| Debian/Ubuntu | `sudo apt install texlive-latex-base texlive-latex-recommended` | `sudo apt install poppler-utils` |
| Fedora | `sudo dnf install texlive-scheme-basic texlive-geometry texlive-tools` | `sudo dnf install poppler-utils` |
| macOS (Homebrew) | `brew install --cask mactex-no-gui`, or `brew install tectonic` | `brew install poppler` |
| Windows | MiKTeX or TeX Live | Poppler, Ghostscript, or MuPDF |

On Windows, make the TeX and rasterizer executable directories available on
`PATH` before starting OpenCode. For MiKTeX, install `geometry` (and any other
missing packages) with MiKTeX Console or `miktex packages install geometry`.
MiKTeX's interactive package installer can fail when a compilation runs without
a usable GUI. `tectonic` downloads the TeX packages it needs on first use.
If a tool is not on `PATH`, use its absolute executable path as the first item
of a complete argv command (see Configuration).

## Tools

- `latex_render` — typeset text. Pass `source` (Markdown by default, or `tex`),
  or omit it to render a previous assistant reply from the current session
  (`messageId` selects one; the latest is the default). `title` labels the
  result. Returns the page count and PDF path, or the failing stage and
  compiler output.
- `latex_pdf_path` — report the current rendered PDF, page count, title, live
  mirror setting and recent diagnostics without rendering anything.

`latex_render` writes the state that the `/latex` viewer and `latex_pdf_path`
read; `latex_pdf_path` changes nothing.

## Viewer

`/latex` (also in the command palette) opens a full-screen reader and, the
first time it opens, compiles the latest assistant reply exactly as `l` does.
It then polls the state file, so a new render appears without closing it.
Invoking `/latex` while the reader is already open only refreshes it, without
recompiling or moving the current page.

| Key | Action |
| --- | --- |
| `n` / `p` | next / previous page |
| `space`, PageDown | scroll one screen down; at the page bottom, turn the page |
| PageUp | scroll one screen up; at the page top, turn to the previous page |
| Home / End | first page at the top / last page at the bottom |
| `f` | cycle page width, text width (crop page margins, start at the text block), and whole page |
| `+` / `-` | zoom in / out (panning already works at 1x) |
| up/down, mouse wheel | scroll within the page; at the edge, turn the page |
| left/right | pan horizontally when the view is cropped |
| `b` | toggle image protocol and coloured block rendering |
| `d` | dark mode: invert page colours and darken the panel |
| `l` | compile the latest assistant reply (no model call) |
| `m` | pick a previous assistant reply, or the whole session, to compile |
| `s` | compile the whole session (no model call) |
| `e` | copy the current PDF to `livePdfPath` now |
| `esc` | close |

The reader uses OpenTUI's image element when the terminal supports a graphics
protocol and falls back to coloured blocks when it does not (or when `b`
selects it). Page images are rendered from the PDF at `dpi`.
Page-width mode fits the paper width to the viewport. Text-width mode detects
the non-background text block, crops the page margins and fits that block to
the viewport width; it starts at the block's top edge and page turns land on
the text top or bottom. At 1x it shows exactly the text column, and panning
stays inside it when zoomed. Whole-page mode at 1x shows the entire page, so
scrolling changes pages rather than panning. Zooming in expands the paper
outline as well as its contents, until it fills the viewport; further zoom
crops the page for panning. The viewer opens in dark mode at text width; `d`
and `f` change from there. Page navigation stops at the first and last page;
moving to a previous page shows
its bottom, ready for continued upward scrolling. `space` and PageDown advance
by one full viewport and turn the page only when the bottom is already visible;
PageUp moves one full viewport up and turns to the previous page at the top.
`Home` returns to the top of the first page and `End` shows the bottom of the
last page.

Whole-session compilation reads the complete paginated session history via the
connected client's `message.list` API and typesets user text and completed
final assistant replies in order, labeled
User and Assistant. Reasoning, tool calls/results, intermediate assistant
commentary, synthetic messages and attachments are omitted. Incomplete or
failed turns have no final reply in the document. If history cannot be read
completely, compilation fails instead of silently using the partial TUI cache.
The usual 2,000,000-byte source limit and trusted-content precautions apply.
The rendered transcript and its Markdown source are retained in the job state
directory, and the PDF is mirrored if `livePdfPath` is configured.

The `m` picker reads the current session's cached message list, never another
session. It lists assistant messages that contain text, newest first, up to
20; user messages, reasoning and tool output are absent, but intermediate
assistant commentary appears alongside final replies. Its first entry,
Whole session, compiles the same final-reply transcript as `s`. The newest
reply is preselected, so press up once to choose the whole session. Each
candidate shows up to two wrapped preview lines, with a blank line between
candidates. When the list is longer than the panel, it scrolls a window that
keeps the selection visible, and the header shows the selected position as
N/TOTAL, shortened when the panel is narrow.
For Markdown rendered with pdfLaTeX, Unicode box-drawing characters are
approximated with ASCII; common arrows, triangles, Greek letters, math
symbols, prose punctuation (dashes, curly quotes, ellipsis, bullets) and
sub/superscripts are mapped to LaTeX equivalents. A character with no mapping
is shown as `?` and reported as a diagnostic; use a Unicode-aware engine and
fonts to keep it. Unicode-aware engines keep the original characters.
When compilation fails, the viewer shows the compiler's error on its status line
when available.

## Configuration

Resolution order, highest first:

1. options passed to the plugin at registration (`ctx.options`);
2. `$XDG_CONFIG_HOME/opencode/plugin-options/latex.json`
   (fallback `~/.config/opencode/plugin-options/latex.json`);
3. an adjacent legacy `options.json` beside the plugin;
4. built-in defaults.

Unknown keys and invalid values are reported and ignored, keeping the
lower-priority value. A missing or corrupt file falls back instead of breaking
a render. `saveOptions` writes the user path atomically and follows an existing
final-component symlink rather than replacing it, so a configuration file kept
elsewhere can be linked into place.

`options.example.json` is a generic starting point; copy it to the user path
(or link it) and edit. No real config is shipped. To migrate an older adjacent
`options.json`, move it to the user path and remove the adjacent file.

| Option | Default | Meaning |
| --- | --- | --- |
| `pdfCommand` | `"auto"` | `"auto"`, `"none"`, a trusted shell string, or an argv array. Auto tries `pdflatex`, `xelatex`, `lualatex`, `tectonic`, `latexmk` in that order. |
| `pngCommand` | `"auto"` | Same forms. Auto tries `pdftoppm`, `mutool`, `gs`, `magick`. `"none"` keeps the PDF but renders no page images. |
| `markdownCommand` | `"none"` | Reserved for a future external Markdown preprocessor; currently unused. |
| `pdfPasses` | `2` | Compiler passes; auto-detected `latexmk` and `tectonic` always run once. Set to `1` for a custom Tectonic command. |
| `dpi` | `150` | Page raster resolution. |
| `pagePreset` | `"a4"` | `a4`, `letter` or `legal` for generated documents. Raw TeX with its own `\documentclass` keeps its own page setup. |
| `extraPreamble` | `""` | Raw TeX inserted before `\begin{document}` in generated documents. |
| `livePdfPath` | `null` | Fixed PDF path mirrored after every successful render, for an external viewer. `~` is expanded. |
| `defaultFit` | `"text"` | `width`, `text` or `page`; initial viewer fit. |
| `defaultDark` | `true` | Start the viewer with inverted page colours and a dark panel. |
| `timeoutMs` | `30000` | Limit for each external command. |

Auto-detection searches absolute `PATH` entries for an existing executable; it
does not run a shell, probe the current directory, or execute tools merely to
guess. Detection does not verify a tool's optional dependencies.

### Commands and placeholders

Argv commands run without a shell and support literal placeholder substitution:

For example, to select Tectonic explicitly on either Windows or Linux, put the
following in the user options file:

```json
{
  "pdfCommand": ["tectonic", "--keep-logs", "--outdir", "{outdir}", "{tex}"],
  "pdfPasses": 1
}
```

Replace `tectonic` with an absolute path if it is not on `PATH` (use escaped
backslashes or forward slashes in JSON on Windows). A bare string such as
`"pdfCommand": "tectonic"` is a shell command and receives no automatic
arguments; it cannot compile a document by itself. Auto-detection supplies the
correct arguments when `pdfCommand` is `"auto"`.

| Placeholder | Environment variable | Value |
| --- | --- | --- |
| `{tex}` | `LATEX_TEX` | TeX source file |
| `{pdf}` | `LATEX_PDF` | PDF to produce or consume |
| `{outdir}` | `LATEX_OUTDIR` | isolated build directory |
| `{jobname}` | `LATEX_JOBNAME` | job name (`main`) |
| `{dpi}` | `LATEX_DPI` | raster resolution |
| `{outPattern}` | `LATEX_OUT_PATTERN` | page pattern, e.g. `<outdir>/page-%d.png` |
| `{outPrefix}` | `LATEX_OUT_PREFIX` | page prefix, e.g. `<outdir>/page` |

Shell strings are trusted configuration. They must use the `LATEX_*`
environment variables rather than placeholders; the plugin rejects placeholder
interpolation in shell strings. On Windows, `cmd.exe` percent expansion can
turn untrusted values into shell syntax even inside quotes, so prefer argv
commands and programs that read the environment directly.

A custom `pngCommand` can run with `"pdfCommand": "none"` to support a direct
TeX-to-PNG toolchain; pages are then published without a PDF. If either the PDF
or the PNG stage fails, the previous successful job and live PDF are left
untouched. Set `pngCommand` to `"none"` deliberately when you want PDF-only
updates; an auto-detected rasterizer that cannot be found is reported but does
not fail a successful PDF build.

## State

Everything durable lives under `$XDG_STATE_HOME/opencode/latex`
(fallback `~/.local/state/opencode/latex`):

- `current.json` — the most recent successful job;
- `jobs/<id>/` — `document.pdf`, `page-N.png`, `main.tex`, and optional
  `source.md`;
- `tmp/` — isolated scratch build directories, removed after each build.

The newest ten jobs are kept. A failed build never replaces the current job.

The live PDF is replaced by writing a sibling temporary file and renaming it
over the target. If the platform refuses that rename, the previous live file is
left untouched and the refusal is reported; it is never overwritten with a
partial copy.

## Markdown subset and safety

Supports ATX headings, simple bold/italic, inline code, fenced code, nested
indented ordered/unordered lists, blockquotes, pipe tables with alignment,
inline `$...$` and `\(...\)`, display `$$...$$` and `\[...\]`, fenced
`math`/`tex`/`latex`, and raw standard display environments: equation, align,
gather, multline, alignat, flalign, displaymath (including starred forms).
Math content is passed through verbatim. Fenced math containing a recognized
display environment is passed through without an additional display wrapper;
mixed content is diagnosed. Text following a raw environment on the same line
is escaped and emitted as a separate paragraph with a diagnostic. Ordinary text
and code escape TeX special characters. Literal Markdown dollars must be
escaped as `\$`.

This is deliberately a small subset, not CommonMark. Links, images, HTML,
strikethrough, reference links, thematic breaks, indented code, nonstandard raw
environments, complex emphasis and other unsupported syntax are not rendered
as their Markdown meaning. Some recognizable unsupported forms, malformed
delimiters, table shape mismatches and numbering issues produce diagnostics;
other unsupported forms are emitted as ordinary text, so review input and
output. Soft line breaks become spaces; paragraphs need blank lines. List
continuations need indentation; blank lines end lists. LaTeX supports at most
four nested list levels; deeper nesting is diagnosed. Tables have bold headers,
horizontal rules and aligned, wrapping columns sized according to their
contents. Top-level tables can span pages and repeat their headers; tables in
lists or blockquotes cannot split across pages. Pipes in paired math or inline
code delimiters stay inside the cell; escape other literal pipes as `\|`.
Display math is not valid inside cells, and very long unbroken words or formulas
may still overflow. Very wide tables may be too narrow to read.

Fenced code is shown in smaller monospaced text with a language label when
given. Long lines can wrap, with continuation lines indented; blocks can span
pages. Spaces and blank lines are preserved and tabs expand to four spaces.
There is no syntax highlighting or line numbering. Level-six headings map to
subparagraph.

Generated Markdown documents require the standard LaTeX `array` and
`longtable` packages; they use `booktabs` when installed and plain rules
otherwise. Unicode text is passed through
unchanged; pdfLaTeX maps a standard set of symbols and shows any unmapped
character as `?` with a diagnostic. Use a Unicode-capable engine and fonts for
arbitrary non-ASCII content.
Optional packages alone cannot make every mathematical command available.

**Security:** the plugin runs external TeX and raster programs and is not a
sandbox. `-no-shell-escape` and file-access restrictions are hardening flags,
not an OS sandbox. Math, recognized raw environments, `extraPreamble` and
`\input` in raw TeX can reference files or run dangerous commands depending on
the engine. Render only content you trust, or run OpenCode itself inside a real
sandbox. Custom shell commands are likewise trusted configuration.

Run `npm test` for the isolated Node test suite.
