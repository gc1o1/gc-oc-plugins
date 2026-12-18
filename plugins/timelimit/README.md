# timelimit

A per-session task time limit for the OpenCode V2 TUI: one clock that runs
"from your prompt until the agent is done and all its owned work is idle", and
one limit. The clock stays active while the session waits on its running shell
commands or subagents (owned background jobs) and ends only when the session
and all that work are idle. A task still running at its deadline gets a polite
wrap-up note steered into it — plus an "about N minutes left" warning when a
quarter of the budget remains — so long agent runs wrap up on schedule instead
of running unbounded. The turn is never aborted.

## Overview

- The plugin is TUI-only: `index.js` is a no-op server entry; everything runs
  in `tui.js`. There is deliberately no per-action budget: one clock, one
  limit.
- Durations accept a bare number or `<n>m` (minutes), `<n>s` (seconds, as
  fractional minutes), `<n>h` (hours), and combinations like `1h30m` / `2h15s`
  (case-insensitive). The cap is 1440 minutes (24h); 0, empty, and over-cap
  values are invalid.
- Task detection: a 1 s status scan watches each session. A task is active
  while the session's own execution is working, it owns a running background
  job (shell, subagent, or codemode), or a session in its family tree is
  still working. An idle→active transition starts the task clock and arms the limit
  (parking an immediate "about N minutes left" note as visible proof it is
  armed); active→idle — only when the session and all owned jobs/subagents are
  idle — drops the timer. Idle gaps while waiting on owned work keep the same
  clock and timer. A wake caused by one of the plugin's own "timekeeper" notes
  is not a new task — counting continues from the last real prompt.
- At ¼ of the budget remaining, the agent gets a warning note ("about N
  minutes left"). At the deadline, if the task is still running, a wrap-up
  note is parked and a toast plus a desktop notification (when the window is
  blurred) fire. If the task already ended, the deadline drops silently. The
  label keeps ticking in its overdue form until the task ends or the limit is
  turned off.
- Notes are parked with `delivery: "steer"` and `resume: false`: the running
  task reads them at its next step boundary and they never start a turn of
  their own. Notes carry a `timekeeper` persona prefix so they re-identify in
  transcripts. Identical notes are deduped within 90 s across all open TUI
  instances by checking the session's actual recent messages — every instance
  enforces the shared stored limit.
- Arming a limit mid-task is retro-billed from the task's start (with an
  immediate warning); turning it off mid-task parks a "limit lifted" note.
- Armed limits persist in shared plugin storage and re-arm at the next task
  start. Timers are process-lifetime and cleared on reload so stale instances
  never fire. Stale budgets (sessions the server no longer knows, or idle over
  24 h) are swept shortly after setup and then hourly.

## UI

- Status-bar counter, prepended to `prompt.footer.status` at the left of the
  status strip. Always present and clickable (opens the picker). Shows:
  `0s` when idle and nothing armed; `0s/30m` when idle with a limit armed for
  the next task; elapsed (`1m34s`) while a task runs without a limit;
  elapsed/limit (`1m34s/1h`) while running under a limit; and it keeps
  ticking past the limit in the overdue form (`1h1m0s/1h`) in error color.
  Muted when no timer is armed; hover highlights it.
- Picker dialog "Time limit" (`dialog.select`): a disabled "current:" status
  row, "off", a "timekeeper messages: shown/hidden" toggle, a `Presets`
  category (`5m`, `10m`, `15m`, `30m`, `1h`, `2h`, `4h`, `8h`), and
  "custom…" which opens a prompt dialog ("Time limit (e.g. 90s, 2h, 1h30m)",
  placeholder `45m`).
- Toasts (title `timelimit`): wrap-up parked at the limit ("time limit reached
  (…) — wrap-up note parked"), usage help on invalid input, note-park
  failures, and "no active session" errors.
- A desktop notification titled "Time limit" when the deadline fires (delivered
  when the window is blurred).
- "timekeeper" notes in the transcript — visible user messages by default,
  hidden synthetic messages when the visibility toggle is set to hidden.

## Keys

No new keys. The plugin binds no keyboard shortcuts (its keymap layer has an
empty `bindings` list); everything is driven by the slash command, the
picker, and the status counter.

## How to use

This is a standard OpenCode plugin (install is covered by the repository
README). Arm a limit before or during a task:

- `/timelimit 30`, `/timelimit 2h`, `/timelimit 1h30m`, `/timelimit 90s` —
  arm the task limit for the current session (alias: `/tl`; bare numbers are
  minutes).
- `/timelimit off` — cancel the limit; a running task is told the limit is
  lifted.
- `/timelimit` (or clicking the status counter) — open the preset picker;
  "custom…" accepts any duration, and "timekeeper messages: shown/hidden"
  toggles whether notes appear in the transcript (hidden notes still reach
  the agent as synthetic messages).
- Legacy `task` / `action` target words are accepted and ignored (`action`
  warns that per-action limits were removed and this sets the task limit).

Invalid input shows: `usage: /timelimit <n>[h|m|s] (e.g. 90s, 2h, 1h30m) | /timelimit off`.
At the deadline the agent receives the wrap-up message — by default
"It's taking long, please wrap up. Don't run more long tests, stop and summarize your progress."

Configuration is read from
`$XDG_CONFIG_HOME/opencode/plugin-options/timelimit.json` (default
`~/.config/opencode/plugin-options/timelimit.json`), field `message` (default
`""`, meaning the built-in wrap-up message above). An `options.json` next to
the plugin is used as a fallback; `options.example.json` shows the shape.
Explicit plugin registration options override both. Limits are capped at
1440 minutes (24 h).

State: persisted in plugin store `timelimit` — per-session limit minutes
(`sessions`), the last parked note per session (`notes`, for dedupe), and the
note-visibility flag (`show`). Timers themselves are process-lifetime and
re-arm from the stored limits when a new task starts. Breadcrumb debug lines
go to `timelimit.log` in OpenCode's temporary directory.

## Temporary files

Logs use `os.tmpdir()/opencode`, matching `opencode debug paths tmp`.
This honors `TMPDIR` and otherwise uses the platform's default temporary
directory; the directory is created as needed. No launcher is required.
