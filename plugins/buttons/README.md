# buttons

A small, **configurable** sidebar panel of clickable buttons for OpenCode V2 TUI
sessions. Each button does exactly one thing when clicked: it either runs a
command or sends a stored prompt. You define which buttons appear and what each
one does — no code edits required.

## Overview

- The plugin is TUI-only: `index.js` is a no-op server entry that keeps the
  plugin id visible in the server plugin list; all behavior lives in `tui.js`.
- Buttons render as a compact, wrapping row in the sidebar. A button is one of
  two kinds:
  - **command** — runs a slash command exactly as typing its slash line would
    (for example `/sstats`, `/tline`, `/cz`, `/sched`, `/mcp`, `/ac`).
  - **prompt** — sends a stored text to the current session as a normal user
    message, exactly as typing it and pressing Enter would.
- The button table is user-editable and persists to a hand-editable
  `buttons.json` (see [Configuration](#configuration)). A fresh install starts
  from a default set of command buttons; change them freely.
- Buttons fire on mouse-**up**, deferred 50 ms past the release event. A dialog
  opened while the activating click is still in flight would otherwise catch
  that click's release and dismiss itself as an outside click; firing after the
  click is consumed avoids it. A 250 ms per-button debounce swallows the second
  release of a double-click, so one physical intent fires once.
- Compact by design: no header row and no brackets. Each label ends with a
  non-breaking space so hovering never changes the row's width, and the row
  wraps without a gap between folded lines.
- Setting `enabled: false` in the plugin's registration options disables it.

## UI

- **Sidebar panel** (appended to `sidebar.content`): a wrapping row of clickable
  labels — one per configured button — styled with the theme's accent color and
  flipping to the action highlight colors plus bold on hover. The default table
  ends with a `⚙` button that runs `/buttons` and opens the manager; it is an
  ordinary button, so it can be moved, edited, or deleted like any other.
- **Hover info row** (one line directly under the chips): while the pointer is
  over a chip, it describes what clicking it does — the command with its stored
  argument, or the prompt text flattened to one line. It is blank when nothing
  is hovered and truncates to the panel width, so the panel height stays
  stable.
- **Manager** (add / edit / delete / reorder buttons): a list dialog showing
  each button's label, its shortcut, and what it does. Open it with the
  default `⚙` button (or any button pointing at `/buttons`), the `/buttons`
  command, or by **right-clicking** any button, which opens the manager on
  that button. The
  highlight follows real pointer movement and stays on the moved button after
  `shift+↑`/`shift+↓`, so it can be moved repeatedly; a stationary pointer
  resting over the list does not steal it, and a click still picks the clicked
  row. The edit wizard asks for an optional shortcut (blank = none); the
  `/buttons` command works regardless of the gear button's fate.
- **Edit wizard** (new or edit): pick the button's symbol (its label; blank
  derives one from the target), then what it does (run a command / send a
  prompt), then its target (the command, or the prompt text + delivery), then
  an optional keyboard shortcut.
- Toasts (title `buttons`) on errors — an unavailable keymap dispatch API, a
  failed dispatch, a failed prompt, or a config write failure.

## Keys

No global keys. The plugin binds one slash command and dialog-scoped keys:

- `/buttons` (alias `/btn`) — open the button manager. Also in the command
  palette as "Configure buttons".
- Manager list: `↑/↓` select a button, `enter` edit it, `n` new, `d` delete,
  `shift+↑`/`shift+↓` reorder the selected button, `esc` close.
- Button shortcuts: a button may carry an optional TUI key binding (`f5`,
  `ctrl+o`, `<leader>7`); pressing it runs the button like a click. Only
  F-keys, modified keys, and `<leader>` sequences are accepted, so ordinary
  typing is never swallowed; host and dialog bindings take precedence.
- Field editor: `enter` saves a single-line field; in the multi-line prompt
  editor `enter`/`shift+enter` add a line and `ctrl+s` saves; `esc` cancels.
  A footer spells out the active key map, and `Save`/`Cancel` chips mirror it
  for the mouse.

## How to use

This is a standard OpenCode plugin (install is covered by the repository README).
Once loaded, click a button in the sidebar to run it. To change the buttons,
click the `⚙` button (it runs `/buttons`), type `/buttons`, or right-click a
button.

Building a button is a short wizard:

1. **Button symbol** — the glyph or short word shown on the chip (for example
   `▶`, `S`, `Summarize`). It is the button's face, so the wizard leads with it.
   Leave it blank to have one derived automatically from the target.
2. **This button…** — choose `Runs a command` or `Sends a prompt`.
3. **Target** — for a command, pick one from the live slash-command list (or
   type a command name/id); commands that declare an argument then offer an
   optional argument field. For a prompt, type the prompt text and choose a
   delivery.

If you left the symbol blank, the chip shows the command's `/name` (or the
prompt's first line) by default.

### Command buttons and dispatch

Slash commands are keymap commands (keymap layer descriptors with a `slash`
field), and dispatch targets a keymap command **id**, not a slash name. The id is
resolved at press time against the live `context.keymap.commands()` snapshot by
slash name or alias, with the button's stored `fallback` id behind it — so a
renamed command still dispatches correctly, and a missing command falls back to
the stored id (a dispatch miss surfaces a toast). Picking a command from the live
list stores both its name and its id automatically.

Some commands declare that they take an argument: the slash line stays in the
prompt and the text after it is passed to the command. When you add or edit a
button for such a command, the wizard offers an optional argument field. A
non-blank value is stored verbatim as `arg` and passed when the button is
clicked, so one click runs `/name <arg>`; leave it blank to store nothing and be
asked at click time instead. A hand-written `arg` is passed even when the
command's live metadata does not advertise an argument, so manually entered
command targets work too.

When a button has no stored argument and its command declares one, clicking it
opens a one-line argument field: `enter` runs the command with the typed text,
Enter on a blank field runs it without an argument (so the command can show its
own prompt or picker), and `esc` cancels the press without dispatching anything.
Commands that declare no argument metadata and have no stored `arg` run
immediately, as before — no configuration is needed either way.

### Prompt buttons

A prompt button sends its text with `session.prompt`, the same call a typed-and-
Enter prompt becomes. **Delivery** picks the inbox semantic:

- `queue` (default) — a normal queued turn.
- `steer` — delivered to a running task at its next step boundary, starting no
  turn of its own.

A prompt button needs a session: on the home screen it shows a "open a session"
toast instead.

## Configuration

The button table lives in a hand-editable `buttons.json`:

- **Primary:** the shared plugin-options directory —
  `$XDG_CONFIG_HOME/opencode/plugin-options/buttons.json`
  (default `~/.config/opencode/plugin-options/buttons.json`). Created on first
  save. This lives outside the plugin tree, so a plugin redeploy never drops
  your buttons.
- **Legacy fallback:** a `buttons.json` directly in the OpenCode config dir
  (`$XDG_CONFIG_HOME/opencode/buttons.json`), where older releases stored it,
  is still read if the primary is absent or does not parse. Move that file into
  `plugin-options/` to migrate.
- **Fallback:** a `buttons.json` placed beside the plugin entry is read if
  neither config-dir file parses to a valid button table.
- **Default:** if none is valid, a default set of command buttons is used.

All UI edits are written to the primary file, atomically (a temporary sibling
is renamed into place), creating its directory on first save. If the path is a
symlink, the write goes through to its target and the link is preserved, so a
config kept in a version-controlled tree stays linked. A template ships as
[`buttons.example.json`](./buttons.example.json) — copy it to the config path
to start from a documented example.

Schema (a top-level array, or an object with a `buttons` array, is accepted):

```json
{
  "version": 1,
  "buttons": [
    { "kind": "command", "slash": "sstats", "fallback": "sstats.open", "key": "f5" },
    { "kind": "command", "label": "context-zip", "slash": "cz", "fallback": "cz.panel" },
    {
      "label": "Summarize this session",
      "kind": "prompt",
      "text": "Summarize what we did in this session so far.",
      "delivery": "queue"
    }
  ]
}
```

Per button:

| Field | Kind | Meaning |
|-------|------|---------|
| `kind` | both | `"command"` or `"prompt"`. Omitted → inferred (a bare `text` with no command target is a prompt). |
| `label` | both | Chip text — the button's symbol. Optional — leave it out (or blank in the wizard) to derive one: a command shows `/<slash>`, a prompt its clipped first line. |
| `key` | both | Optional keyboard shortcut in TUI bind syntax (`f5`, `ctrl+o`, `<leader>7`). Only F-keys, modified keys (`ctrl+`/`alt+`/`shift+`/`meta+`/`super+`), or `<leader>` sequences are accepted; blank/absent means none. An unsafe hand-edited value is kept in the file but not registered. |
| `slash` | command | Slash command name (without `/`). Alias: `command`. Used for the label and live resolution. |
| `fallback` | command | The command id to dispatch when the live lookup misses. At least one of `slash`/`fallback` is required. |
| `arg` | command | Optional argument passed verbatim when the button is clicked. Blank/absent means ask at click time for commands that declare an argument. |
| `text` | prompt | The prompt to send. Required. |
| `delivery` | prompt | `"queue"` (default) or `"steer"`. |

Malformed entries are dropped; an explicitly empty `buttons` list means "show no
buttons" (an empty panel; `/buttons` still opens the manager). A missing/invalid
file falls back to the defaults.

State: the only persisted state is `buttons.json`. The plugin appends breadcrumb
debug lines to `buttons.log` in OpenCode's temporary directory to show which
setup stages ran.

## Temporary files

Logs use `os.tmpdir()/opencode`, matching `opencode debug paths tmp`. This honors
`TMPDIR` and otherwise uses the platform's default temporary directory; the
directory is created as needed. No launcher is required.

## Example Configuration

The plugin ships with a template `buttons.example.json` that contains a minimal, documented set of buttons. To get started:

1. Copy `buttons.example.json` to your configuration directory as `buttons.json` (e.g., `~/.config/opencode/plugin-options/buttons.json`). This creates the initial button set.

2. Edit `buttons.json` to add, remove, or change buttons.
   - To modify an existing button, edit its fields (`kind`, `label`, `slash`, `fallback`, `text`, `delivery`, `key`, etc.).
   - To add a new button, append an object to the `buttons` array following the schema described in the Configuration section.
   - To remove a button, delete its object from the array.

3. Save the file; the plugin will automatically reload the updated button table. You can also open the button manager (`/buttons`) to edit buttons via the UI.

The example includes a prompt button (`?` — "Remind me in 2-3 lines what we have been doing here. Intention and progress.") and a gear button (`⚙` — opens the button manager), demonstrating both prompt and command kinds.
