# pinned-sessions

Pin the sessions you care about, jump to them with quick slots, and switch
through recent work with a visited-order "Open" switcher. It solves the
"where is that one busy session?" problem in a long session list: pinned
sessions get a numbered sidebar panel and direct key jumps, and the switcher
puts the sessions that need attention — or that you used most recently —
first.

## Overview

- The plugin is TUI-only (`tui.js`); `index.js` is a no-op server entry so the
  plugin loads through its main entry and keeps its id visible in the server
  plugin list.
- **Pins** live in the TUI's own state file (`session.json`, the `pinned`
  array of session ids) — the same pin file a legacy TUI client writes, so
  both front ends share one pin store. Pin order IS quick-slot assignment:
  the plugin never reorders the store, appends new pins at the end, and
  numbers entries 1..N exactly like the native `<leader>N` derivation (pinned
  order minus unknown ids, first 9 slots).
- **Pin verification** — each pinned id is verified against the server over
  RPC; dead pins drop out of the panel and the slot numbering, while transient
  RPC errors stay optimistic so a stale cache can never hide the whole panel.
  The state directory is watched for changes, so pins toggled elsewhere appear
  immediately.
- **Visited-order switcher** (`ctrl+o`) replaces the native open-menu dialog
  (the native one stays reachable as `/open`). Rows order by: any gutter
  marker first — `!` pending permission, `?` pending form/question, `>` busy,
  `#` open in a tab — then by when you last *visited* the session (falling
  back to the session's update time until the visit history fills in).
  Sessions with unseen results carry an unread bullet (`•`, the tabs-bar
  notion: the session went idle after you last viewed it); pinned sessions
  show `F` in the switcher. A `ctrl+f` action pins/unpins the highlighted
  session. An `alt+i` action copies the highlighted
  session's ID to the terminal clipboard via OSC 52;
  the row stays selected so several IDs can be copied in one visit. A `ctrl+u`
  action marks/unmarks the highlighted session as having new things to see
  (the bullet lights in the switcher, the sidebar and the tabs bar together).
  Workspaces live in a separate `ctrl+w` submenu (and `ctrl+w` there returns
  to the session list), so directory rows never mix into the session filter.
  A `ctrl+d` action
  deletes the highlighted session outright (session plus children, its pin,
  and its visit stamp); an open switcher redraws at once with the row gone.
  `ctrl+o` again closes the dialog (Escape is not a
  substitute — it would also cancel a question pending behind the dialog).
- **Subagent tree** (`alt+s`, off by default): the switcher lists direct child
  sessions indented under each parent it shows (pinned or not); the sidebar
  panel never lists child sessions. An active child shows `>` in the
  switcher; a completed (idle)
  child shows `=` there. In the
  switcher, every child title (active or completed) uses the theme's info
  color, so the marker alone distinguishes state.
  Children are fetched only while
  the tree is on, never recursively (direct children only), and open like any
  other session by clicking the row or selecting it in the switcher. The
  toggle is in-memory: a TUI restart starts with the tree hidden.
- **Visited-session walk** (`alt+left` / `alt+right`, commands
  `session.visited.previous` / `session.visited.next`) moves through the
  sessions you actually visited, browser-style: `alt+left` goes back to the
  session you were in before, `alt+right` goes forward again along the same
  path. A fresh navigation drops the forward tail.
- **Full-text search** (`ctrl+s` from the switcher) opens a second dialog
  that searches the transcript text of every session. The index is built
  client-side from the session and message APIs (there is no server-side
  full-text endpoint), in memory only, newest sessions first. A session's
  text is refreshed when its update time changes. Matches are counted
  case-insensitively as JavaScript regular expressions; up to 100 matching
  sessions are shown, each as one selectable row with a high-contrast title
  separator, its match count, and up to five snippets as non-selectable detail
  lines (further matches are omitted). Each snippet sits beside a right-aligned,
  color-coded role name. Text is capped per message part (16 KiB) and per
  session (512 KiB); tool inputs and outputs, shell output, reasoning,
  attachment names/descriptions (not attachment data), and summaries are
  included.
- **Unread bullets and markers use plain-ASCII glyphs** (`>` running/active
  subagent, `=` completed subagent, `#` in-tab, `...` truncation) so the UI
  renders in old terminals; the single exception is the `•` unread bullet,
  which matches the tabs-bar bullet character. Subagent markers (`>`/`=`)
  now appear in the switcher only; child titles there use the theme's info
  color, so the marker alone distinguishes state.
- With tabs on, the native pin UI is hidden and the native `<leader>N` slots
  are dual-bound to the tab selector, which is why this plugin owns its own
  pin toggle and `<leader>pN` slots that work with tabs on or off.
- One handler remains in the code but is deliberately unbound (a close-tab
  action); it is dormant.

## UI

- **"Pinned" sidebar panel** (registered under both `sidebar_content` and
  `sidebar.content` slot spellings): a bold `Pinned (N)` title row, which
  doubles as a collapse toggle (`>` collapsed / `v` expanded) for any nonempty
  list — click the arrow or title to fold the rows away; the choice persists.
  The same row carries a right-aligned underlined `show` chip that opens the
  visited-order switcher, exactly like `ctrl+o`; the chip stays visible while
  the rows are collapsed.
  Rows show the quick-slot number, the unread bullet `•`, and the session
  title (bold and accent-colored when it is the current session) — no busy
  indicator: busy sessions are deliberately not marked here (the tabs bar and
  the switcher's `>` gutter show that). Titles refresh when a session is
  renamed. Clicking a row switches to that session. The panel lists
  top-level pinned sessions only; a pinned session that is itself a child
  is not shown.
- **Home overlay**: the same pinned panel, pinned to the bottom-right corner
  (42 columns), shown on the home route when the terminal is wider than 120
  columns.
- **"Open" switcher dialog** (`ctrl+o`): a searchable select dialog (title
  `Open`, placeholder `Search sessions...`), widened to the
  xlarge host size (116 columns). Each session row has a bullet/marker/pin
  gutter (`•` unseen, then `!`/`?`/`>`/`#`, then `F` when pinned), the title
  (middle-truncated), and a fixed 30-column right-hand info grid:
  `v<visit-age>  u<update-age>
  <repository>`, e.g. `v 5m  u 2h  app/py`; missing data renders as `-`.
  `ctrl+w` opens a separate Workspaces submenu (title `Workspaces`, placeholder
  `Search workspaces...`) listing only project rows; selecting one opens that
  workspace's home route, `ctrl+w` goes back to sessions, and `ctrl+o` closes
  the switcher. The initial highlight stays on the
  first row (normally the session you are already in); `alt+left` handles
  stepping back through the visited path. The action bar lists `Unread`
  (`ctrl+u`), `Pin`
  (`ctrl+f`), `Copy ID` (`alt+i`), `Subagents` (`alt+s`), `Text search`
  (`ctrl+s`), `Workspaces` (`ctrl+w`), `Delete` (`ctrl+d`) and `Close` (`ctrl+o`). With the subagent
  tree on, each parent row is followed by its direct children, indented and
  marked `>` (active) or `=` (completed); child rows are drawn in the theme's
  info color, so active and completed children stay distinguishable by their
  marker alone. A child's marker sits
  under the parent's title column, past its bullet, marker and pin fields, and
  the child's title follows two columns right of the parent's title, so each
  depth nests cleanly; they share the `Sessions` section,
  and typing a child's title, its ID, its parent's title, or `subagent` finds
  them. Ages use compact labels (`now`, `42m`, `5h`, `3d`, `2mo`, `1y`).
- **"Search session text" dialog** (`ctrl+s` in the switcher): type a word or
  JavaScript regular expression (case-insensitive) to search every session's
  transcript. Each matching session is one selectable row: a high-contrast
  title separator, its total match count in the right-hand column, and up to
  five matching snippets as non-selectable detail lines beneath. The role name
  (user, assistant, thinking, tool, shell, file, summary, error) is
  right-aligned in its own color-coded column, and every snippet starts in a
  shared column beside it. A final detail line
  reports any further matches. Selecting the session row opens that session;
  nothing else in the list is selectable. While the in-memory index is still
  being built, results appear as sessions finish. Invalid regular expressions
  and indexing failures are reported in toasts, and `ctrl+r` rebuilds the
  index from scratch; `ctrl+s` closes the dialog.

## Keys

| Key | Action |
|-----|--------|
| `<leader>p1` … `<leader>p9` | Jump to the Nth pinned session (`session.pinned.go.N`); a no-op when the slot is empty |
| `ctrl+o` | Open the visited-order switcher (command `session.open.visited`); press again to close it |
| `alt+s` | Toggle the subagent tree in the switcher (command `session.subagents.toggle`; off by default) |
| `alt+left` | Go back to the previously visited session (command `session.visited.previous`) |
| `alt+right` | Go forward to the next visited session on the same path (command `session.visited.next`) |
| `ctrl+f` | In the switcher: pin/unpin the highlighted session |
| `ctrl+w` | In the switcher: open the Workspaces submenu; inside it, return to the session list |
| `alt+s` | In the switcher: toggle the subagent tree (same command, dialog-scoped) |
| `alt+i` | In the switcher: copy the highlighted session's ID to the terminal clipboard via OSC 52 |
| `ctrl+s` | In the switcher: open full-text session search (command `session.search.text`) |
| `ctrl+u` | In the switcher: mark/unmark the highlighted session as having new things to see |
| `ctrl+d` | In the switcher: delete the highlighted session |
| `ctrl+o` | In the switcher: close it (same key, dialog-scoped) |
| `ctrl+r` | In the search dialog: rebuild the in-memory index and refresh results |
| `ctrl+s` | In the search dialog: close it (same key, dialog-scoped) |

`alt+left`/`alt+right` are not bound by the default prompt editor, so the walk
works globally without taking anything away from text editing. Terminals or
multiplexers that intercept Alt+arrows need a remap there; the commands can
also be rebound like any other keymap command.

## How to use

This is a standard OpenCode plugin (installation is covered by the repository
README). Pin a session with `ctrl+f` in the `ctrl+o` switcher; it appears in
the "Pinned" sidebar panel numbered by pin order. Jump straight to a pinned session with
`<leader>p1`…`<leader>p9` (these work with tabs on or off; with tabs off the
native `<leader>N` slots match the same numbering). Press
`alt+left`/`alt+right` to walk back and forth through the sessions you
visited, browser-style. Browse everything with
`ctrl+o`: marked and recently visited sessions come first, typing filters
in place, `ctrl+u` marks/unmarks a session as unseen, `alt+i` copies its
ID to the clipboard, `ctrl+d` deletes a session, and `ctrl+o` closes the
dialog. Press `alt+s` (in the switcher) to show each parent's
direct subagent sessions indented beneath it; an active child shows `>`, while
`=` marks a completed one, and selecting a child opens it. The panel stays
flat. From that
switcher, `ctrl+s` searches
the text of every session: type a word or regular expression, read the
per-session match counts and snippets, and select a session to open it. (The mark key is
`ctrl+u`, a non-printable chord, so the filter keeps full typing, spaces
included.)
To keep `ctrl+o` unambiguous, disable
the native open-menu binding in your TUI keybind configuration; the native
dialog stays reachable as `/open`. The plugin introduces no slash commands of
its own — selecting a row switches to it (or opens the project's home
route).

**Configuration knobs** (all read from the TUI state directory, resolved as
`$XDG_STATE_HOME/opencode` when `XDG_STATE_HOME` is set, otherwise
`<OPENCODE_DATA_DIR>/.local/state/opencode` with `OPENCODE_DATA_DIR`
defaulting to the user's home — the standard launcher data-dir mapping):

- `session.json` → `pinned` — the shared pin store (array of session ids, in
  pin order).

**State** — plugin storage keeps `settings` (`sidebarOpen`, default `true`;
the panel collapse choice), `visits` (`{id: epoch-ms}`, pruned to the 500
newest), `history` (`{ids, cursor}`: the visited-session walk — chronological
session ids plus the cursor the arrows move, capped at the 50 newest), and
`flagged` (`{id: epoch-ms}` manual-unread marks from `ctrl+u`, cleared when a
session is opened). Visits are stamped automatically whenever you navigate to
a session; `history` truncates its forward tail on a fresh navigation and
keeps it when you step back and forth. The full-text search index is memory-only: it is
built on first opening the search dialog (and rebuilt by `ctrl+r`) and is
never written to plugin storage.
Sessions can also be deleted out of band (for example by an external cleanup
script, which fires no plugin hook), so an hourly liveness sweep probes every
`visits`/`flagged` key and every `history` id and drops only the entries whose session is provably
gone (definite not-found verdicts); transient errors are kept and retried on
the next sweep. Pinned ids are verified separately and are unpinned when their
session is gone; a deletion redraws an open switcher at once without the row.

Marking seen is persistent: it stamps `time.viewed` through the server API
(`session.view`), which only moves that timestamp forward. Marking unseen has
no server API, so it is a local mark, re-applied against cache refreshes while
the TUI runs; other clients (and a restarted TUI) fall back to the server's
"seen" state.
For debugging, the TUI half appends best-effort breadcrumb lines to
`pinned-sessions-bringup.log` in OpenCode's temporary directory.

## Temporary files

Logs use `os.tmpdir()/opencode`, matching `opencode debug paths tmp`.
This honors `TMPDIR` and otherwise uses the platform's default temporary
directory; the directory is created as needed. No launcher is required.
