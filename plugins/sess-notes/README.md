# sess-notes

Quick per-session scratch notes for the OpenCode v2 TUI.

`/notes` opens a modal text editor for the current session. Type what is left
to do, paste a command, or keep a short checklist; the text is saved to the
session itself and disappears when the session does. The same action is in the
palette as **Session notes**.

There is no footer widget, no persistent panel and no global keybinding: the
notes are reachable only through `/notes` (or the palette), so they never take
space from the conversation.

## Usage

```
/notes
```

The editor opens with the session's saved notes (or empty text for a session
with none). The dialog is xlarge, the textarea is focused immediately, and it
wraps at word boundaries. Notes are plain text: newlines, indentation and
trailing whitespace are preserved exactly.

| Key | Action |
| --- | --- |
| `Enter` | Insert a newline |
| `Esc` | Save and close (stays open if the save fails) |
| `Ctrl+S` | Save without closing |
| `Ctrl+Enter` / `Shift+Enter` | Insert a newline (`Alt+Enter` and `Ctrl+J` also work) |
| `Ctrl+C` | Copy the entire note text to the terminal clipboard |
| `<leader>y` | Copy the entire note text (alternate shortcut) |
| `<leader>e` | Edit the note in `$VISUAL`/`$EDITOR`, then save |

The `<leader>` prefix is the OpenCode leader key (`ctrl+x` in the default
keymap). The action row has clickable **Copy all** and **Close** buttons.
Aside from the dialog bindings above, the plugin leaves the textarea's native
key handling alone. Notes stay unsaved until you press `Ctrl+S` or `Esc`;
there is no timed autosave. An explicit save captures the text at the moment
you press the key; typing while it is in flight stays `Unsaved` and is saved
only by the next explicit action.

The status row shows one of:

- `Saved 14:32 · 312 bytes`
- `Unsaved · 312 bytes`
- `Saving… · 312 bytes`
- `Save failed · 312 bytes`
- `Too long · 40000 bytes (limit 32768)`
- `Session deleted · 312 bytes · saving disabled`

Copying reports `Copy requested` only when the renderer actually accepted the
OSC 52 copy; otherwise it reports `Clipboard unavailable`. `Ctrl+C`,
`<leader>y` and the **Copy all** button share that path. They copy the whole
buffer, including unsaved edits, and copying never saves or closes the dialog.
`Ctrl+C` is always consumed by the dialog, even when copying fails, so it
cannot fall through to a host shortcut.

### External editor

`<leader>e` writes the current note to a private temporary Markdown file under
the system temporary directory (mode `0600`), suspends the TUI, and runs
`$VISUAL` (or `$EDITOR`) on it. A successful exit replaces the dialog text and
saves it immediately; an empty file removes the note. The temporary file is
always removed, and the TUI is resumed once even when the editor fails.

The editor command is split shell-like, so quoted paths and arguments work:
single quotes preserve their contents literally, double quotes accept `\"`
and `\\` escapes, and a backslash escapes the next character outside quotes.
For example, `EDITOR="'/path with spaces/editor' '--title' 'two words'"`
works. An unbalanced quote fails before the editor starts.

If `<leader>e` is invoked again while an editor is still open, the newest
invocation owns the textarea: an older run that finishes later applies nothing
and reports nothing. Overlapping runs keep the TUI suspended until the last
editor closes; a run counts from the moment its suspend begins, even while
that suspend is still pending. An editor waits for any pending terminal
transition to settle and suspends before it starts, so it never opens with the
TUI active; a rejected suspend leaves the note unchanged. A failed resume is
retried once.

If no editor is configured, the dialog reports `Set $VISUAL or $EDITOR to use
the editor.` If the editor exits non-zero or cannot start, it reports
`Failed to open editor.` and leaves the note unchanged.

## Storage and lifecycle

Notes are stored inside the session's own metadata, under `sessNotes`:

```json
{
  "sessNotes": {
    "version": 1,
    "sessionID": "ses_...",
    "text": "review the diff\nask about the flaky test",
    "updated": 1760000000000
  }
}
```

Each entry is bound to the session that wrote it. A fork or child session can
inherit its parent's metadata, so an entry whose `sessionID` is missing or
different is ignored and the editor opens empty; inherited notes are never
shown as this session's own. The TUI passes the captured session id on both
load and save.

Every save is a read-modify-write merge: the plugin fetches the session's
current metadata, changes only `sessNotes`, and writes the whole object back.
All other metadata keys are preserved. A save with empty or whitespace-only
text removes the `sessNotes` key entirely; no empty entry is left behind.

The merge is best effort. The host API replaces the whole metadata object, so
a foreign writer that updates the same session exactly between this plugin's
fresh read and its write can still lose its key; retries and speculative
merges cannot close that gap from the client. Keys present when the fresh read
happens are always preserved.

Because the notes live on the session row, they inherit the session's
lifecycle. Deleting a session (including a cleanup that removes rows from the
`session` or `session_v2` table) deletes the metadata, and therefore the notes,
with it. There is no sidecar file, no state directory, no cache and no extra
cleanup step. If the session is deleted while the editor is open, the dialog
shows `Session deleted` and disables further saving; the text remains readable
and copyable.

Closing the dialog, dismissing it from the host, and plugin disposal all flush
the current text best effort. A dismissal whose text matches the saved baseline
still asks the reconciler to converge the store, because that baseline is only
the dialog's last observed persisted value. When an older save is still in
flight and the editor has moved on (including a revert to the previously saved
text), a forced write of the current text is queued before a host dismissal or
disposal so the latest text wins there. `Esc` makes exactly one explicit save
of the text captured when pressed. If typing changes the editor while that
save is in flight, the dialog stays open with the newer text marked `Unsaved`;
press `Esc` again to save it. A newer explicit save with
different text also keeps it open, even if the editor returns to the captured
text.

A successful write always becomes the editor's saved baseline, even when a
revert or more typing has already moved the editor on. The differing text
stays dirty and is saved on the next explicit save or on close, rather than
being treated as clean against an older baseline.

If a write from a dialog that has since closed lands after a newer dialog has
saved, a per-session reconciliation task restores the newest desired text:
tasks from old and new setups share one serialized queue, re-read the intent,
and repeat (bounded) until the store matches it. Repairs never block the
editor. Most are best effort and fail silently; an explicit save or close
that depends on a repair waits for it and reports `Save failed.` instead of
claiming success or closing with the note missing. A save whose intent was
superseded by a newer explicit action ignores its own repair outcome and
touches no UI state; the newer decision owns the phase. A failed explicit
save is not retried automatically: only a later explicit save, close or
lifecycle flush starts a fresh attempt. A confirmed save is not invalidated
by a later transient repair failure, and an older write that lands later
does not reset the newer baseline; a later repair still restores the newest
text. A close also waits until
the text it captured was verified in the store and is still the newest
explicit intent; a newer save that is still in flight leaves the dialog open
and `Unsaved`. A deliberate clear or a return to the saved baseline counts as
the newest intent. After a plugin reload, the newest instance owns writes: an
older instance's write is skipped once a newer epoch or a same-epoch newer
generation has recorded an intent for that session; without one, an
already-queued disposal flush still lands. A delayed write response that
arrives after a newer write clobbered the store repairs it even when the
newest intent belongs to the same dialog. Queued reconciliations keep draining
after a reload, so the last state the user chose wins over older in-flight
writes.

If a save discovers that the session is gone, the dialog shows
`Session no longer exists.` and stays open rather than discarding the text.

## Limits

- **32 KiB UTF-8.** The cap is measured on the byte length of the text, not on
  character count. Beyond it, editing and copying still work, but saving is
  refused with `Notes are X bytes; the limit is 32768.`
- **One dialog.** Invoking `/notes` while the editor is open does nothing, so
  dialogs never stack.
- **Session-specific.** Notes are not shared between sessions and there is no
  cross-session list or export. Each entry names its owning session; inherited
  metadata from a parent session is ignored. Use `Ctrl+C`, `<leader>y` or
  `Copy all` to take the text out.

## Configuration

None. The plugin has no options file, no configuration keys and no server
entry point; it is TUI-only.

## Install

Place the `sess-notes` directory in the OpenCode plugins directory and restart
the TUI (or run `/reload`). It is discovered as a normal global TUI plugin
from its `package.json` `exports` (`"./tui": "./tui.js"`); no `cli.json` entry
is required.

## Troubleshooting

- **`Could not load session notes.`** The initial `session.get` failed, so the
  editor did not open. Check that the session still exists and retry.
- **`Session no longer exists.`** The session was deleted between opening the
  editor and saving. Copy the text out and close.
- **`Save failed.`** A transient write error. The dialog stays open; retry with
  `Ctrl+S`.
- **`Too long` / `Notes are X bytes…`** The text exceeds 32 KiB of UTF-8.
  Shorten it, or copy it out and keep a smaller note.
- **`Clipboard unavailable`** The terminal renderer refused the OSC 52 copy.
  Select the text manually or use a terminal with clipboard support.
- **`Set $VISUAL or $EDITOR to use the editor.`** No editor command is
  configured. Set one of those variables and retry `<leader>e`.
- **`Failed to open editor.`** The editor exited non-zero or could not start.
  The note is unchanged; fix the command and retry `<leader>e`.

## Tests

```
npm test
```

The suite covers the pure metadata and external-editor helpers and a fake-host
UI harness: open, load, ownership checks (inherited and foreign entries
ignored), explicit saves with captured text (`Esc`, `Ctrl+S`), no timed
autosave, plain Enter and modified-key newlines, empty removal, copying from the
shortcuts and the button, external-editor success, failure and missing-editor
handling, quoted editor commands, overlapping editor runs, close-after-save,
the byte cap, session deletion, failure handling, a route switch during load
(success and failure), revert-versus-held-save reconciliation, reopening while
an old write
is held, disposal and host-close flushes, serialization and cleanup.
