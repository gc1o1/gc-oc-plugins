# killring

An Emacs-style kill ring for the prompt editor in the OpenCode V2 TUI. Kill
text with `ctrl+k` and it is remembered; yank it back anywhere with `ctrl+y`,
and cycle through older kills with `alt+y`. The built-in `ctrl+k` deletes but
keeps no ring, and the host has no yank binding at all — this plugin adds both.

## Overview

- The plugin is TUI-only: `index.js` is a no-op server entry that keeps the
  plugin id visible in the server plugin list; all behavior lives in `tui.js`.
- Kill capture is snapshot-based: the plugin records the editor's text and
  caret, runs the editor's own kill command (kill to end of line, plus a
  readline-style newline-eat at end of line), records again, and derives the
  killed text from the diff. Whatever the editor's line semantics are, the
  ring gets exactly what disappeared. Anything that does not reduce to one
  contiguous region at the caret (selection deletes, multi-region edits)
  yields nothing, so the ring only ever holds clean kills.
- Consecutive kills merge into a single yankable entry, like readline/Emacs:
  forward kills append to the entry, backward kills prepend, keeping reading
  order. A kill merges only when the editor is exactly where the previous kill
  left it — any typing, yank, or cursor move in between starts a fresh entry,
  and an empty kill breaks the run.
- The ring holds up to `RING_MAX` = 10 entries, most recent first. Yank
  inserts the newest entry; yank-pop replaces the text just yanked with the
  next older entry, cycling from newest through oldest and wrapping. Yank-pop
  validates that the buffer still holds the yanked text and the caret is still
  at its end before replacing.
- The keymap layer registers at priority 100 and consumes `ctrl+k` ahead of
  the host's kill-to-end-of-line binding. When no editor is focused, the
  commands return false and keyboard dispatch continues, so `ctrl+k` elsewhere
  keeps its host meaning.

## UI

- Three command-palette entries under the `Killring` group: "Kill to end of
  line (killring)", "Yank (killring)", "Yank pop (killring)". Otherwise no
  new UI elements — the plugin only changes editor behavior.

## Keys

| Key | Action |
|-----|--------|
| `ctrl+k` | Kill to end of line (at end of line, eat the newline) and record the killed text in the kill ring; consecutive presses merge into one entry |
| `ctrl+y` | Yank — insert the most recent kill at the caret |
| `alt+y` | Yank pop — immediately after a yank, replace the just-yanked text with the next older kill, cycling through the ring |

## How to use

This is a standard OpenCode plugin (install is covered by the repository
README). Everyday workflow: press `ctrl+k` one or more times to kill text
(consecutive kills accumulate into one entry), move the caret, press `ctrl+y`
to paste it back, and press `alt+y` right after a yank to swap in the previous
kill until you get the one you want. The same three actions are available from
the command palette. Slash commands: none.

Configuration: none. The ring size is fixed at 10 entries (`RING_MAX`), and
setting `enabled: false` in the plugin's registration options disables the
plugin.

State: the kill ring lives in in-memory plugin storage (`killring`). It
survives plugin hot reloads and is lost when the TUI exits — a kill buffer
need not outlive the session. Nothing is written to disk, apart from
breadcrumb debug lines appended to `killring.log` in OpenCode's temporary directory.

## Temporary files

Logs use `os.tmpdir()/opencode`, matching `opencode debug paths tmp`.
This honors `TMPDIR` and otherwise uses the platform's default temporary
directory; the directory is created as needed. No launcher is required.
