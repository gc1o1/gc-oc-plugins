# Clean old sessions

An OpenCode TUI command for removing old top-level sessions from the connected
server. **Deletion is irreversible.** Removing a parent also removes its
subagent sessions. Preview the run before confirming.

## Usage

| Command | Behavior |
| --- | --- |
| `/clean-old-sessions` | Open the settings menu using the configured defaults. |
| `/clean-old-sessions 45` | Use a 45-day cutoff without opening the menu. |
| `/clean-old-sessions dry` | Report candidate count, cutoff and activity range without a menu, confirmation, or deletion. |
| `/clean-old-sessions dry 10` | Report directly with a 10-day cutoff (`10 dry` also works). |

The command is also available in the Session palette as **Clean old sessions**.
A live run requires the configured minimum and explicit confirmation. There is
no batch cap: confirmed candidates are removed sequentially, oldest first.

### Settings menu

- **Days** and **Minimum candidates** offer presets and a **Custom...** field.
  Custom values must be positive integers. The minimum's `0` preset disables
  the minimum, but there must still be a candidate to delete.
- **Protect pinned**, **Protect tabs**, **Protect current session**, and
  **Protect busy sessions** toggle the protections. Any protection
  left on still stops the run if it cannot be checked.
- **Show matches (N)** opens a wide (`xlarge`), read-only list. It shows the
  cutoff and each candidate's title, workspace, and time since its last visit
  and modification, oldest candidates first. Rows are text, not selectable;
  Enter does nothing. Scroll with Up/Down or `j`/`k`, Page Up/Page Down, or
  Home/End. Escape returns to settings without deleting anything, as
  does dismissal by a host that supports dialog close callbacks.
  On hosts without dismissal callbacks, opening the list ends the command;
  Escape closes the list without reopening settings.
  If there are no matches, a toast appears instead. The direct
  `/clean-old-sessions dry` command still shows only a summary.
- **Delete** asks for confirmation and then closes the menu, even on
  cancellation or a failed recheck. If the minimum is not met, it shows a toast
  and keeps the menu open. If `dryRun` is configured, Delete also reports
  without removing anything.
- **Close** or Escape from the menu, any preset picker, or any custom prompt
  exits without deleting anything.

The candidate count is refreshed each time the menu opens or is redrawn.
Changes take effect immediately and are saved as defaults. Escape does not
revert a saved change. If saving fails, a warning appears and the new settings
still apply to the current run. Runs with explicit days or `dry` arguments
do not write the options file.

## Configuration

Copy `options.example.json` to
`$XDG_CONFIG_HOME/opencode/plugin-options/clean-old-sessions.json` (or
`$HOME/.config/opencode/plugin-options/clean-old-sessions.json` if
`XDG_CONFIG_HOME` is unset or empty). The user options file is shared across
TUIs and is read fresh on each run. Its values override the host's startup
options, which may be stale. Startup options fill keys the file does not set;
built-in defaults fill the rest. A malformed file falls back to startup
options and defaults. An adjacent `options.json` is not read; move any such
file to the user config path.

The menu saves only the keys below: `days`, `minCandidates`, and the four
protection flags are editable in the menu; `enabled` and `dryRun` are saved
with their current effective values.

| Option | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Allow the command to run. |
| `days` | `30` | Age cutoff in days (positive integer). |
| `minCandidates` | `50` | Minimum top-level candidate count for deletion (non-negative integer). |
| `dryRun` | `false` | Always report instead of deleting. |
| `protectPinned` | `true` | Protect IDs in the TUI's pin store. |
| `protectTabs` | `true` | Protect sessions in this TUI's live tabs. |
| `protectCurrent` | `true` | Protect the current session. |
| `protectBusy` | `true` | Protect sessions reported as busy, retrying, or running. |

## Protections and limitations

- A family is eligible only if the parent and every descendant have a known
  last activity (the later of update and view times), strictly before the
  cutoff. A protected member protects its entire family.
- A run, including a dry run, stops if it cannot check an enabled protection.
  A missing pin file means there are no pins; an unreadable or malformed pin
  file stops the run. The plugin rechecks the exact candidate set after
  confirmation and aborts if it changes. Listing, checking protections and
  deleting are not a single server transaction. Avoid concurrent activity in
  sessions you plan to clean.
- Pins are read-only. The best-effort run manifest includes IDs, titles and
  failures, not session contents: `$XDG_STATE_HOME/opencode/clean-old-sessions/<timestamp>.json`.
  If `XDG_STATE_HOME` is unset, the base state path is
  `${OPENCODE_DATA_DIR:-$HOME}/.local/state/opencode`, also used to find the pin
  store. A manifest is not a backup and cannot restore sessions.
- This does not back up or VACUUM SQLite, sweep orphaned `session_diff` files
  or tool output, clean multiple stores, read another TUI's persisted tabs,
  or run from cron. Those out-of-band maintenance tasks remain with the shell
  cleanup script; this plugin never invokes it.
