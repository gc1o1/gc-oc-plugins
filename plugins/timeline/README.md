# timeline

A task timeline for the current session: where the wall-clock time went across
LLM requests, first-token latency, thinking, answers, tool calls, and gaps the
transcript cannot attribute. It answers "why was this session slow?" at a
glance — no model call, no new sessions, no history writes; everything is
derived from the recorded message stream.

## Overview

- The plugin has two halves. The server half (`index.js`) registers the `tline`
  RPC with one method, `render`, which loads the session's messages and returns
  plain timeline rows. The TUI half (`tui.js`) fetches those rows and paints
  them in a full-screen session panel.
- **Request lanes** — one assistant message is one LLM request: it starts when
  the message was created and ends at completion (or "now" while in flight).
  `T0` is the first recorded content start (time to first token; reasoning
  counts as a first token). The lane is dotted up to `T0`, then a line for the
  rest of the request, with the request's own phases overdrawn: `█` thinking
  (`thnk`), `=` answer (`ans`), `⣿` tool phases.
- **Task windows** — messages are grouped into tasks with busy-window
  semantics: a prompt sent while a response is still streaming is a steer and
  continues the same task; only a real prompt after a settled response opens
  the next task; idle/compaction records close a turn. Tasks render newest
  first, each with its metrics (cost, requests, tool calls, tokens in/out,
  plus model and agent once the task completes), its prompt anchor (or
  `continued from task N`), a time ruler,
  its action rows, and `unattributed` time — time no measured span covers.
  User waits (permission/question prompts) are not recorded in the transcript
  and are deliberately omitted; unmeasured phases stay unmeasured rather than
  being guessed.
- The panel auto-refreshes while open: every 2s while a task is in flight,
  every 5s while idle (a new prompt should appear without a manual refresh).
  Rows are clipped to the measured panel width so the bar art never wraps, and
  the bars are re-fit whenever the panel resizes.
- Panel width is clamped to 36–512 columns (default 100) so a bogus value can
  never build absurd bars. Durations under one second show as `<1s`; a `+`
  suffix means still running, `+?` means partially unmeasured.
- The `tline` RPC (`render({sessionID, width})` → `{rows, generatedAt, live,
  tasks}`) is a public contract, so other plugins or clients can render the
  same timeline.

## UI

- **Task timeline session panel** (`tline`): a full-screen scrollbox panel with
  a `task timeline` header, rule lines, and a footer hint line
  (`up/down/pgup/pgdn · esc close`, plus a status suffix such as
  `2 tasks · 10:41:02 · live` and `refreshing…` while fetching).
- **Timeline rows** (color-toned): the legend block; per-task headers
  (`task N · <time> · <duration> in flight|complete`); a metrics line
  (`42¢ · 1 request · 1 tool call · 1.5k in / 300 out · model · agent`);
  prompt anchors (`prompt: …`, `continued from task N · prompt: …`); a time
  ruler (labels plus `┬` ticks); LLM request lanes (`req1`, `req2`, …) with
  `T0=` and `thnk=`/`ans=` summaries; tool rows (the tool's name); subagent
  rows; `unattributed` gap rows; `between tasks ·` gap rows; and an empty-state
  line `(no task timeline yet — send a prompt to start a task)`.
- **Command palette entry** `Task timeline` (group `Timeline`).
- **Toasts** (title `timeline`): `panel API unavailable — restart the TUI` and
  `No active session` (both error variants).
- Transient panel states: `computing timeline…` while the first render loads,
  and a `timeline failed: …` error row on fetch failure.

## Keys

These bindings exist only while the timeline panel owns input (registered as a
priority-20 keymap layer that lives and dies with the panel):

| Key | Action |
|-----|--------|
| `down` | Scroll timeline down one step |
| `up` | Scroll timeline up one step |
| `pagedown` | Page timeline down |
| `pageup` | Page timeline up |
| `home` | Scroll timeline to top |
| `end` | Scroll timeline to bottom |
| `escape` | Close timeline |

## How to use

This is a standard OpenCode plugin (installation is covered by the repository
README). Open a session and run the `/tline` slash command (or pick
`Task timeline` from the command palette) to open the timeline panel. Scroll
with the keys above and press `escape` to close. The panel keeps itself up to
date while open; closing it stops the polling.

There are no configuration files, environment variables, or persisted
settings; the only option is `enabled: false` at registration, which disables
the TUI half. Width, layout, and refresh cadence adapt automatically. Nothing
is persisted; each view is computed on demand from the session transcript.
For debugging, both halves append best-effort breadcrumb lines to
`timeline.log` in OpenCode's temporary directory.

Plain JS is loaded directly by OpenCode — no build step. Run the tests with
Node's built-in test runner: `node --test tests/*.test.mjs`.

## Temporary files

Logs use `os.tmpdir()/opencode`, matching `opencode debug paths tmp`.
This honors `TMPDIR` and otherwise uses the platform's default temporary
directory; the directory is created as needed. No launcher is required.
