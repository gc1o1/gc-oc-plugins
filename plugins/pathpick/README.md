# pathpick

Inline fuzzy path completion for the OpenCode v2 prompt composer. The native
`@` popup only searches the working directory; pathpick searches under your
home directory, and the picked path is inserted at the caret wrapped in
backquotes (`~/projects/demo/x.txt`) — the path itself is formatted exactly as if you
had typed it. It solves the everyday "I need a file path in
my prompt but the file lives outside the project" problem without menus,
attachments, or any change to the native `@` behavior.

## Overview

- **One list above the composer.** The trigger opens a small list in the same
  strip the native `@` popup floats over (on the home screen it transiently
  replaces the footer row). Whatever you type next *is* the query — it lands
  in the composer at the caret — and the list re-ranks on every keystroke.
- **Fuzzy matching over `~`-relative paths.** Matching runs against the path
  relative to your home directory, so `projects/de` finds `~/projects/demo/`. A
  slash-terminated query (`projects/reports/`) finds the directory itself, not just
  its contents. Enclosing backquotes in the query are ignored (so typing
  `` `src/app/x`` completes normally, and Enter replaces the whole span
  with a balanced `` `src/app/x.js``). Path-shaped queries also resolve against the real filesystem
  (split at the last slash), so completion stays exact and complete at any
  depth even while the background index is still building.
- **Bounded background index.** A fair-share breadth-first walk indexes the
  session's working-directory subtree first, then the rest of `~`, skipping
  junk directories (`node_modules`, `.git`, caches, virtualenvs, …),
  dot-directories, and configured name substrings. Directory listings are
  async and timeout-guarded so slow storage never blocks typing.
- **Backquoted insertion.** Enter replaces the typed span with the picked path
  wrapped in backquotes (the path is cwd-relative inside the working directory,
  else `~`-relative under home, else absolute). Tab adopts the pick into the
  query as bare text — it is a live query fragment, so matching and deeper
  browsing keep working — and keeps the list open; directories get a trailing
  `/` so you can browse deeper. Esc restores the text exactly as it was when
  the picker opened.
- **Recents pin to the top.** Recently picked paths that still match the query
  float above the fuzzy results in recency order (the native `@` idiom). The
  memory is shared across running TUIs — concurrent saves merge by true
  recency.
- **The native `@` is never disturbed.** Inside an `@mention` word or a
  first-word `/`- or `:`-command being typed, Tab falls through to the native
  autocomplete untouched.

## UI

- **Completion popup** above the composer (session view) or replacing the
  footer row (home screen): a themed body box with up to 8 visible rows, each
  showing the display path (directories with a trailing `/`), the selection as
  an inverted accent chip spanning the row. Paths that exceed the available
  width are middle-truncated: the leading and trailing path segments are kept
  and a `…` replaces the omitted middle. Empty states read
  `type to search under ~` or `no matches for “query”`.
- **Status footer** inside the popup: match count and key hints
  (`tab adopts · enter inserts · esc closes` / `esc restores the string`), and
  while work is in flight a right-aligned animated busy note
  (`⠋ building the index of ~…` / `⠙ checking the filesystem…`).
- **Toasts** on failures: `Focus the prompt first`, `No prompt editor`,
  `Insert failed: …`.
- **Debug breadcrumb log** appended to `pathpick.log` in OpenCode's temporary directory.
- **Note (opencode 2.2+):** dynamic box backgrounds must be passed as
  getters (`get backgroundColor() { ... }`), not function-valued props;
  the 2.2 host crashes while applying function props to box elements.

## Keys

| Key | Action |
|-----|--------|
| `<leader>i` | Open the picker; while it is open, adopt the selected match and stay open. (`<leader>` is the leader chord — `ctrl+x` by default, so `ctrl+x` then `i`.) Also available as `/f` and via the command palette. |
| `tab` | While open: adopt the selected match into the query and keep the picker open (directories get a trailing `/`). Inside a native `@mention` or a leading `/`- or `:`-command, or while closed: falls through to the native autocomplete untouched. |
| `return` | Insert the selected path at the caret, wrapped in backquotes, and close. With nothing matched it dismisses and returns false, so `return` keeps its normal submit meaning. |
| `down` | Select the next match (wraps around). |
| `up` | Select the previous match (wraps around). |
| `escape` | Close the picker and restore the query span to exactly its original text. |

## How to use

This is a standard OpenCode plugin; installation is covered by the repository
README.

Focus the prompt and press `<leader>i` (or run `/f` — aliases `at`,
`pathpick` — or pick "Insert path (fuzzy search under ~)" from the command
palette under "Path Pick"). Type a query, move with `up`/`down`, then press
`return` to insert the path (backquoted) or `tab` to fold it into the query and keep
browsing (repeat `tab` to descend into directories). `escape` cancels and puts
back whatever was there before. Invoked at the end of (or inside) a word, the
picker adopts that word as its starting query. `/f` and its aliases open
with an empty query.

Configuration knobs (plugin registration options; `options.example.json`
shows a suggested shape but is never loaded automatically) with their defaults:

| Knob | Default | Meaning |
|------|---------|---------|
| `maxDepth` | `8` | Maximum directory depth of the index walk. |
| `maxDirs` | `2500` | Maximum directories visited per walk. |
| `maxEntries` | `30000` | Maximum entries kept per walk. |
| `maxResults` | `50` | Maximum rows returned per query. |
| `showHidden` | `false` | Include dot-files and dot-directories. |
| `skipDirSubstrings` | `[]` | Directory names containing any of these substrings are never descended. |
| `enabled` | `true` | Set to `false` to disable the plugin. |

A fixed skip list (`node_modules`, `.git`, `.cache`, `.npm`, `.nvm`,
`.cargo`, `.rustup`, `.venv`, `venv`, `.tox`, `__pycache__`, `.Trash`,
`.local`) is never descended regardless of the knobs.

State lives in `~/.config/opencode/pathpick-mru.json`: a small JSON array of
`{path, isDir, at}` pick records (capped at 20), bumped on every accepted
pick, merged by recency across concurrent TUIs, and pruned of paths that no
longer exist on load. A debug breadcrumb log is appended to
`pathpick.log` in OpenCode's temporary directory.

## Temporary files

Logs use `os.tmpdir()/opencode`, matching `opencode debug paths tmp`.
This honors `TMPDIR` and otherwise uses the platform's default temporary
directory; the directory is created as needed. No launcher is required.
Home-directory discovery skips the platform temporary directory, including
when it is overridden to a directory under the user's home.
