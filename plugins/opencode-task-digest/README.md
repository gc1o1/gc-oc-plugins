# opencode-task-digest

An LLM-generated outline of the current task, shown in its own full-screen
view. Type `/taskdigest` to open it. The view contains only the digest: there
is no todo list, no split pane and no sidebar contribution.

The todo sidebar is a separate plugin (`opencode-todo-list`); install either
one alone or both together.

## Opening the view

- `/taskdigest` is a palette command with no default keybind, so it does not
  compete with an existing shortcut. It is also available from the command
  palette.
- The command reads the active session's messages, then opens the view
  full-screen.
- Closing the view stops all digest work. Summarization is lazy: the plugin
  makes no model calls while the view is closed.

## The view

The digest is rebuilt incrementally as the task progresses. It is shown for
one task at a time:

- `p` / `n` select the previous or next task in the session;
- `l` returns to the latest task and follows it again;
- `1` … `9` choose how much nesting is shown: the view opens at level 1
  (top-level bullets only), `2` adds the second level, `3` the third, and `1`
  collapses back to top-level only. The outline never nests deeper than six
  levels; the current depth is shown as `L<n>` in the footer. Pressing a digit
  clears per-item choices; `←` / `→` step the level down or up by one, with the
  same clearing and clamps at level 1 and 9.
- Items with a sublist show `▸` while their children are hidden and `▾` while
  they are visible. Click any line of that item to expand or collapse only
  that item, revealing one more level even when the global depth is shallower;
- `g` discards the selected task's outline and its coverage, then rebuilds the
  whole task outline from scratch. It costs a full reread of the task;
- `r` reloads the session messages and retries only the missing or failed
  work, keeping the existing outline and its coverage. Use it after a failed,
  truncated or budget-limited update;
- `m` chooses the digest model and its reasoning effort (see
  [Digest model & effort](#digest-model--effort-m));
- `↑` / `↓`, `PageUp` / `PageDown`, `Home` / `End` scroll the rows. A
  scrollbar on the right shows the page position in the outline and disappears
  when the whole outline fits; the footer carries only state and key hints, not
  an `N/M` position;
- `Esc` closes the view.

A latest-task header says `working` while the session is running and `idle`
otherwise, based on the TUI's cached session status. Idle does not guarantee
that the task succeeded; the cache can also be unhydrated or out of date.
Older tasks do not inherit the current session's status.
This is separate from the outline's own update state. A normal, fully current
outline has no separate status line. One empty row separates the header and goal from the outline, so the
result reads as content rather than another status line. While a call is
pending, `updating outline…` is appended to the `following latest` /
`pinned older task` line (or to the header when only one task exists), so the
outline never shifts up and down between calls.

While the latest task is shown and the session is running, the view polls the
session messages so the outline stays current. A poll that finds no change
pauses the poller, so a finished or quiet task stops refreshing; a new
message/part event, a task switch, `g` or `r` resumes it. A pinned older task
is finished by definition and is never polled. The view reports its own
states: no task yet, waiting for activity, outline queued, generating,
retrying, truncated reply, no model resolved, update budget exhausted, and
digest disabled.

## Model calls

The digest sends the task's user prompts, assistant text, tool names and
compact tool arguments/output to the configured model. Hidden reasoning is
not sent unless `digestIncludeThoughts` is enabled. Do not enable the digest
for sessions whose contents must not leave the machine.

The model resolves in this order:

1. `digestModel` (for example `provider/model`, optionally with `:effort`);
2. the server's default model.

If neither resolves, the view says so and stays usable; `r` retries after the
configuration is fixed. Calls go directly to the provider with the
credentials from the host provider catalog and are never logged. A truncated
reply is kept as the previous outline while the unsummarized events stay
queued for the next attempt.

### Digest model & effort (`m`)

`m` opens two native selects in sequence: a filterable model list, then that
model's reasoning-effort choices. The model list is limited to models the
plugin's direct client can actually call, so a saved model resolves to exactly
the provider/model key shown; effort options are limited to ids the reference
parser accepts. The effort select always
starts with `default (no effort)` and then shows the model's named variants
when it advertises any, otherwise the fixed names the direct client accepts
(`minimal`, `low`, `medium`, `high`, `xhigh`, `max`).

The choice is stored as `digestModel` (`provider/model`, optionally with an
`:effort` suffix) in the user options file described below. The write is
atomic and symlink-following, preserves every other key, and never creates the
adjacent legacy `options.json`. The new pin applies to the next digest model
call without a reload; `g` rebuilds the current outline with it. `Esc` at
either step cancels and changes nothing, and failures are reported as a toast.
When the options passed at registration pin a different model, the toast says
so instead: registration options still win over the file.

### Build speed

A backlog is drained one batch per model call, in order: the next call starts
only after the previous reply, then waits out `digestCooldownMs`. Each call
also re-sends the current outline, so `digestMaxInputChars` is split between
that outline and the new events. The wall-clock time is therefore roughly
`batches × (model latency + cooldown)`.

The largest lever is `digestIncludeThoughts`: hidden reasoning is usually the
longest event stream, and it is off by default. Beyond that:

- raise `digestMaxInputChars` to fit more events per call (fewer calls);
- lower `digestCooldownMs` to shorten the gap between calls;
- keep `digestEffort` low (the default) or pin a fast model with
  `digestModel` (for example `provider/model:low`);
- raise `digestMaxCalls` if a long task reaches the per-task update budget.

There is no parallel drain: the outline is stateful, so batches are applied
in order and cannot be requested concurrently without producing incoherent
results.

## Configuration

The plugin resolves options in this order, highest priority first:

1. options passed at plugin registration;
2. `$XDG_CONFIG_HOME/opencode/plugin-options/opencode-task-digest.json`
   (default `~/.config/opencode/plugin-options/opencode-task-digest.json`);
3. an `options.json` beside the plugin, kept only as a legacy fallback;
4. the defaults below.

Each layer is a whole object: the first usable file wins and its missing keys
fall back to the defaults. A missing, unreadable, malformed or non-object file
is skipped, never fatal. Only the view's model picker (`m`) writes an options
file, and only `digestModel` in the user path above; it creates missing parent
directories, replaces the file atomically, follows a symlinked settings file
and leaves every other key alone. It never creates the adjacent legacy
`options.json` and never ships a real `options.json`; `.gitignore` keeps an
accidental local one out of version control. `options.example.json` documents
the shape.

| Option | Default | Range | Meaning |
| --- | ---: | ---: | --- |
| `digestEnabled` | `true` | bool | Master switch. `false` shows a disabled notice and makes no calls. |
| `digestModel` | `""` | string | `provider/model[:effort]`; empty means the server default. The view's `m` picker writes this key. |
| `digestEffort` | `low` | `""`, minimal–max | Effort for the server-default model. Empty keeps its own effort; a pinned `digestModel` uses the effort in its reference. |
| `digestIncludeThoughts` | `false` | bool | Include hidden reasoning in the digest input. Off keeps the queue small. |
| `digestDebounceMs` | `900` | 200–10000 | Quiet period before rebuilding after new activity. |
| `digestCooldownMs` | `1500` | 0–120000 | Minimum gap between two successful calls. |
| `autoRefreshMs` | `5000` | 1000–60000 | Message poll while the latest task is running. |
| `digestMaxInputChars` | `24000` | 1000–60000 | Target for the running outline plus one batch of events. |
| `digestMaxAttempts` | `3` | 0–10 | Failed attempts before a task waits for `r`. |
| `digestMaxCalls` | `60` | 0–500 | Update budget per task; `r` resets it. |
| `digestTimeoutMs` | `60000` | 5000–300000 | Per-request timeout. |

Example:

```json
{
  "digestEnabled": true,
  "digestModel": "provider/model",
  "digestDebounceMs": 900,
  "autoRefreshMs": 5000
}
```

If you previously kept these keys in `opencode-todo-list.json`, copy them
here; the todo plugin no longer reads them. The old `hideCompleted` option
belonged to the todo plugin's removed viewer and is not used.

## Logging

A best-effort breadcrumb log is appended to
`$XDG_STATE_HOME/opencode/opencode-task-digest.log`
(default `~/.local/state/opencode/opencode-task-digest.log`). It records
catalog sizes and digest lifecycle lines, never prompts, message text,
credentials or model output.

## Layout

```
index.js                 inert server entry (plugin discovery)
tui.js                   TUI entry, compiles src/tui.tsx with the host JSX chain
src/tui.tsx              /taskdigest command and the full-screen DigestViewer
src/viewer-keys.mjs      keymap layer enabled predicate - releases every viewer key (incl. Escape) while a host dialog owns the input (mode "modal")
src/digest-data.mjs      task windows, events, prompt text, digest display text
src/digest-engine.mjs    coverage tracking, batching, caching and task navigation
src/digest-llm.mjs       provider catalog resolution and one direct completion
src/digest-model.mjs     pure model/effort picker rows and reference composition
src/view-rows.mjs        pure rows for every visible digest state
src/viewer-layout.mjs    scroll window, footer and auto-refresh predicate
src/text-cells.mjs       terminal-cell measuring and wrapping
src/session-snapshot.mjs session-scoped state and the refresh serial gate
src/source-state.mjs     source-state merging - content fingerprint and change-aware publish for success/failure reads
src/options.mjs          config resolution and the XDG state log
tests/                   node:test unit tests
```

## Development

```sh
npm test
```
