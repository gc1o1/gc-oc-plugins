# opencode-todo-list

A sidebar todo list for OpenCode V2. It replaces the built-in todo sidebar
when the built-in sidebar todo plugin is disabled, and it renders the list
only.

This plugin is deliberately small: it renders the list only, for the one task
that currently owns it. It does not draw a full-screen view, register a slash
command or generate a digest. The LLM task digest lives in the separate
[`opencode-task-digest`](../opencode-task-digest) plugin, which provides
`/taskdigest`.

## What appears in the sidebar

The block exists only while its list is the current task's list:

- the newest `todowrite` snapshot has at least one item;
- that snapshot is not older than the newest genuine user prompt, so a list
  from an earlier task disappears as soon as a new task begins without writing
  a new list;
- a confirmed idle observation does not contradict unfinished items. An
  unfinished list observed as idle is treated as a leftover from an older task
  and hidden, so a crashed or interrupted run does not leave a permanent
  sidebar block behind.

A completed list stays visible until the next prompt starts a new task. An
empty list, an old list and a stale unfinished list all leave the sidebar
empty; there is no placeholder or "open" control.

## Mouse and keyboard

- The arrow, `Todo` title and done/total count form one collapse target. The
  header wraps the count onto a second line only when the sidebar is too
  narrow for `▾ Todo 10/10`.
- Clicking an item expands or collapses that item. Item state survives status
  refreshes, reordering when items keep their content and priority, and
  switching sessions.
- Dragging selects text; releasing a selection over a control does not
  activate it. Modified clicks (Shift, Alt, Ctrl) and non-left buttons are
  left to the terminal.
- The `+N more …` row is informational. It is not clickable, because this
  plugin has no larger view to open.

## Configuration

The plugin resolves options in this order, highest priority first:

1. options passed at plugin registration;
2. `$XDG_CONFIG_HOME/opencode/plugin-options/opencode-todo-list.json`
   (default `~/.config/opencode/plugin-options/opencode-todo-list.json`);
3. an `options.json` beside the plugin, kept only as a legacy fallback;
4. the defaults below.

Each layer is a whole object: the first usable file wins and its missing keys
fall back to the defaults. A missing, unreadable, malformed or non-object file
is skipped, never fatal. The plugin never writes an options file and never
ships a real `options.json`; `.gitignore` keeps an accidental local one out of
version control. `options.example.json` documents the shape.

| Option | Default | Range | Meaning |
| --- | ---: | ---: | --- |
| `maxSidebarItems` | `8` | 3–20 | Maximum list items rendered before the informational overflow row. |

Example:

```json
{
  "maxSidebarItems": 8
}
```

If you previously kept digest settings in this plugin's options file, move
`digestEnabled`, `digestModel`, `digestDebounceMs`, `digestCooldownMs`,
`digestMaxInputChars`, `digestMaxAttempts`, `digestMaxCalls`,
`digestTimeoutMs` and `autoRefreshMs` to
`$XDG_CONFIG_HOME/opencode/plugin-options/opencode-task-digest.json`. They are
ignored here. `hideCompleted` was removed with the full-screen view.

## Logging

A best-effort breadcrumb log is appended to
`$XDG_STATE_HOME/opencode/opencode-todo-list.log`
(default `~/.local/state/opencode/opencode-todo-list.log`). Logging failures
never break the sidebar.

## Layout

```
index.js                 inert server entry (plugin discovery)
tui.js                   TUI entry, compiles src/tui.tsx with the host JSX chain
src/tui.tsx              sidebar slot, refresh, status tracker, TodoSidebar
src/todo-data.mjs        message -> snapshots, row layout, text cells
src/task-window.mjs      newest genuine prompt / revert cutoff
src/session-status.mjs   execution-status tracker and stale-list notice
src/session-snapshot.mjs session-scoped state and the refresh serial gate
src/options.mjs          config resolution and the XDG state log
tests/                   node:test unit tests plus renderer fixtures
```

## Development

```sh
npm test
```

The renderer fixtures run only when Bun and the OpenTUI packages are
available; the pure suite skips them otherwise.
