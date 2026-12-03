# scheduler

Scheduled prompts for OpenCode sessions. Define a prompt once — a one-time
run, an interval, a weekly rule, or a cron expression — and the plugin fires
it into its session when due. The timer runs in the background service, so
schedules fire even when no TUI is open, and the schedule store is durable
across restarts. This solves the "remind me / run this every morning" problem
without an external cron job or a permanently open terminal.

## Overview

- **Two halves.** The server half (`index.js`) owns one store and a background
  firing loop (tick every 15s by default), a `sched` RPC, and the model-facing
  `scheduler` tool (see below). The TUI half (`tui.js`) provides the dialogs for
  creating and managing entries. The pure rule engine lives in `shared.js` and
  the tool schema/adapter in `tools.js`.
- **When grammar.** A schedule's `When:` value is one of: `ASAP`, `MANUAL`,
  `YYYY-MM-DD HH:mm` (one-time, local, must be in the future), `every N
  minutes|hours|days|weeks` (optionally `starting YYYY-MM-DD HH:mm`), `daily
  at HH:mm`, `weekly <days> at HH:mm` (3-letter weekday names), or `cron
  <minute> <hour> <day-of-month> <month> <weekday>`. `MANUAL` entries never
  become due on their own; you fire them by hand. Daylight-saving transitions
  are handled on the wall clock (ambiguous or nonexistent local minutes are
  skipped or rejected). The chat tool additionally accepts relative delays
  (`in N seconds|minutes|hours|days|weeks`), resolved against the server clock
  to a millisecond-precision one-shot.
- **Idempotent dispatch.** Each occurrence gets a deterministic message id
  allocated *before* the network call and posts the prompt with
  `delivery: "steer"`. Accepted → `fired`; a non-404 4xx rejection → `failed`
  (a recurring rule retries at its next occurrence); anything else → unresolved
  `unknown`, keeping the id so recovery can never duplicate the prompt.
  Reconciliation probes the session transcript: the id visible → settled
  `fired`; a complete scan without it → `missing` (kept unresolved). Unknown
  occurrence states are quarantined on load, never auto re-armed.
- **Gone sessions.** A 404/not-found verdict means the session no longer
  exists: all schedules for that session are deleted rather than marked
  `failed`. An hourly liveness prune does the same for sessions the server no
  longer knows; only non-404 4xx rejections become `failed`.
- **Startup miss policy.** Entries overdue at load are marked `missed`:
  one-shots retire, recurring rules re-arm at their next occurrence. In-flight
  occurrences and `MANUAL` entries are never "missed".
- **Plain-English authoring.** "Describe in plain English…" sends your
  description to a small model (see configuration) with the When grammar and
  the current local time; the parsed result is validated and always confirmed
  by you before use — never implicitly saved.
- **Row ordering** groups entries into buckets: queued/pending first (manual
  priority among ASAP rows), then upcoming runs, the manual stack (newest
  first), missed, and everything else.

## The `scheduler` tool (chat)

The server half also registers a model-facing `scheduler` tool, so you can just
ask — "remind me in 1 hour to check this again" — and the assistant schedules it
through the same store the TUI uses. Chat-created and UI-created entries are one
set of schedules.

- **Actions** — `add`, `list`, `update`, `toggle`, `remove`, `fire`. Strictly
  validated: missing or irrelevant arguments are rejected, not ignored.
- **Targeting** — a schedule created from chat attaches to the current
  conversation (its root session, matching `/schedadd`). The tool only lists and
  manages that conversation's schedules; cross-session management stays in the
  TUI picker.
- **When** — relative delays (`in 30 seconds`, `in 45 minutes`, `in 1 hour`, `in
  2 days`), an absolute `YYYY-MM-DD HH:mm`, or a recurrence (`every 15 minutes`,
  `daily at 09:00`, `weekly mon,fri at 09:00`, `cron 0 9 * * *`). Relative
  delays resolve against the server clock to a millisecond-precision one-shot
  (no rounding to the wall-clock minute).
- **Self-contained prompts** — the scheduled prompt is a future message delivered
  to the session; it should read as the reminder / next action, not as "remind me
  later to …" (which would re-schedule itself).
- **Permission** — the tool runs under the `scheduler` permission action. The
  base policy allows it; add `{ "action": "scheduler", "resource": "*", "effect":
  "deny" | "ask" }` to your permission rules to restrict autonomous use.

## UI

- **Prompt-footer badge** — `⏱ 3 ⚠1` prepended to the prompt footer status
  strip (before built-in status content): the count of scheduled prompts —
  the same rows and number the picker shows (disabled ones included, since
  spent one-shots disable themselves) — plus a warning count for unresolved /
  failed / missed ones; empty when nothing is scheduled. Hovering highlights
  it; clicking it opens the schedule picker.
- **Schedule picker** (`/sched`) — a list dialog (header `title … esc`,
  scrollable rows up to 60% of the terminal, footer key hints) listing every
  session's schedules in sections: each section header is the title of the
  session that section's prompts fire into, and every row shows a state
  marker and the prompt on the left with the When right-aligned, e.g.
  `[>] Run the report` … `daily at 09:00`. Press `n` to create a new
  schedule (in the current session), `m` to change the model and effort used
  for "Describe in plain English…" (see "When model picker" below), `d` to
  disable/enable or `D` to delete the highlighted prompt (the mutating entry
  actions as single keys), `h` to show its occurrence history, `c` to clear
  its alert (`C` clears every alert after one confirmation), or `x` to purge
  the finished prompts — the rows that are done and will never run again
  (spent one-shots and retired rules), deleted together after one confirmation
  — or `escape` to close; there are no New/Close rows. Picking a row opens its
  entry actions.
- **Row state markers** — `[!]` needs attention: an unresolved occurrence
  or a failed / missed run (even on a disabled row), `[>]` sending/queued,
  `[.]` pending, `[m]` manual, `[-]` disabled, `[ ]` waiting.
- **Entry actions menu** — Fire now · Edit When · Edit prompt ·
  Disable/Enable · Delete… · Back — plus "Clear alert…" (when the entry has
  an alert) and "History…" (when occurrences were recorded).
- **Occurrence history** — every entry remembers its last 20 occurrence
  outcomes (`fired`, `failed`, `unknown`, `missing`, `missed`, `cleared`)
  with the timestamp, the occurrence's due time and the error text.
  "History…" (or `h` in the picker) shows them read-only, newest first.
- **Alerts and clearing** — `[!]` and the badge's `⚠` flag rows needing
  attention (an unresolved occurrence or a failed / missed run); the row
  title says which event it was, e.g. `⚠ missed for 2026-10-07 09:00` or
  `⚠ failed 2026-10-07 09:01`. "Clear alert…" (or `c`) clears one row, `C`
  every alert behind one confirmation. A failed / missed flag simply
  clears; a stuck unresolved occurrence is dropped and the rule
  reschedules — the confirm dialog ("Drop this occurrence and reschedule?")
  warns that the prompt may already have been delivered and is NOT
  re-sent, and a one-time rule then retires to the purgeable "finished"
  pile.
- **When picker** — presets (ASAP, MANUAL, In 1 hour, Tomorrow 09:00, Every
  15 minutes, Every hour, Daily at 09:00, Weekly Mon 09:00) plus "Custom When
  expression…" (single prompt carrying the whole grammar) and "Describe in
  plain English…" (model interpretation with a confirmation step).
- **When model picker** (`m` in `/sched`) — a two-step picker. Step one is a
  single, filterable list of the host's enabled models, with the current one
  pre-highlighted. Step two picks an **effort variant** for the chosen model
  (`default (no effort)` first, then the model's configured variants); the
  current variant is pre-highlighted only when the chosen model is the
  configured one. The choice is written atomically to
  `plugin-options/scheduler.json` as `"model": "provider/id"` plus a
  top-level `"variant": "<id>"` (omitted for the default effort); every other
  setting is preserved. The server re-reads that file on every interpretation
  and passes the `{providerID, id, variant}` ref to `generate.text` — the host
  honours the variant — so the new model/effort takes effect on the **next**
  "Describe in plain English…" call — no `/reload` or restart needed. The
  confirmation toast shows the effort as `model@variant`. Cancel either step
  with `escape`; the schedule picker reopens on the same row.
- **Footer hints** — the list dialog's footer advertises the active key hints,
  most important first. When the hints are wider than the dialog's interior
  they wrap onto extra rows instead of overflowing the box: no hint is ever
  truncated, dropped or replaced by an ellipsis, and a single hint wider than
  the whole interior gets its own row and stays intact. The list body gives
  back the rows the wrapped footer needs.
- **Multi-line prompt editor** — a growing textarea (4 rows, up to 12) for
  prompt text on create and edit, replacing the single-line core prompt.
  It behaves like a normal text box: `enter` (or `shift+enter`) inserts a
  newline; `escape` exits and saves the current text (leaving with empty
  text keeps the old prompt / cancels creation).
- **Confirmation dialogs** — "Use this schedule?", "Schedule this prompt?",
  "Delete scheduled prompt?", "Purge finished prompts?", "Drop this
  occurrence and reschedule?", "Clear every alert?".
- **Toasts** (title `scheduler`) — scheduling results, fire outcomes, and
  server-side dispatch notifications ("A scheduled prompt fired" / "…
  rejected" / "… unknown outcome (kept for recovery)").

Mouse: rows in list dialogs select on hover and pick on click; clicking `esc`
in a dialog header closes the dialog (in the prompt editor it exits and
saves the text); clicking the footer badge opens the picker.

## Keys

| Key | Action |
|-----|--------|
| `enter` | Select the highlighted row in a list dialog; in the prompt editor, insert a newline |
| `shift+enter` | In the prompt editor, same as `enter` (insert a newline) |
| `escape` | Close the dialog; in the prompt editor, exit and save the text |
| `n` | New scheduled prompt (schedule picker) |
| `m` | Change the When model and effort (two-step picker, schedule picker) |
| `d` | Disable/enable the highlighted scheduled prompt (schedule picker) |
| `D` | Delete the highlighted scheduled prompt — asks to confirm (schedule picker) |
| `x` | Purge the finished prompts (done, never running again) — asks to confirm (schedule picker) |
| `h` | Show the occurrence history of the highlighted prompt (schedule picker) |
| `c` | Clear the alert of the highlighted prompt (schedule picker) |
| `C` | Clear every alert — asks to confirm (schedule picker) |
| `up` | Move to the previous row |
| `down` | Move to the next row |
| `k` | Move to the previous row |
| `j` | Move to the next row |
| `pageup` | Page up |
| `pagedown` | Page down |
| `home` | First row |
| `end` | Last row |

## How to use

This is a standard OpenCode plugin; installation is covered by the repository
README.

The quickest path is just to ask: "remind me in 1 hour to check this again" —
the assistant creates the schedule through the `scheduler` tool. You can also do
everything by hand:

Workflow: open a session (schedules fire into a session), then run `/schedadd`
("New scheduled prompt") to create one — pick or type the When, write the
prompt, confirm. Run `/sched` ("Scheduled prompts") to browse and manage every
schedule across sessions, grouped in sections by the session each prompt fires
into (prompt on the left, When on the right): press `n` to create one, `x`
to purge the finished ones (done, never running again), pick a row to fire
now, edit the When or prompt, read its occurrence history, clear its alert,
enable/disable, or delete. Both are
also in the command palette under "Scheduler".
Manual (`MANUAL`) entries only run when you pick "Fire now". When due, the
prompt is delivered into its session as a steering message, whether or not a
TUI is open.

Configuration is read from
`$XDG_CONFIG_HOME/opencode/plugin-options/scheduler.json` (default
`~/.config/opencode/plugin-options/scheduler.json`). An `options.json`
placed next to `index.js` is used as a fallback when that file is absent or
empty; `options.example.json` shows the shape. Registration options override
both. The `model` and its effort `variant` can be set from the TUI with `m`
in the schedule picker — no manual JSON editing; writes go to the user file
above, atomically. The server re-reads the file on each interpretation, so a
change made in the TUI applies to the next "Describe in plain English…" call
without a `/reload`.

- `model` / `models` — `"provider/model"` reference for the plain-English
  interpretation call (`model` wins; otherwise `models[0]`). There is no
  built-in model; without a resolvable one, "Describe in plain English…"
  fails with `no_model`. The `m` picker writes a single `model` string and
  leaves any `models` array (and every other key) untouched.
- `variant` — optional effort id for the interpretation model (one of the
  chosen model's configured variants). When set, it is passed to
  `generate.text` inside the model ref as `{providerID, id, variant}`; when
  omitted or empty the model's default effort is used. The `m` picker writes
  (or deletes) this key; a `variant` already pinned on an object-form model
  ref takes precedence over the top-level key.
- `tick_ms` — firing-loop interval in milliseconds. Default `15000`; values
  of 4000 or below fall back to the default.
- `enabled: false` — registration option that disables the TUI half (the
  server keeps firing stored schedules).

State is kept in the plugin storage (`…/opencode/storage/plugin/scheduler/`)
under the `store` key: per-session entry lists with rules, due times, pending
occurrences, last outcomes and a capped occurrence history (the last 20) —
durable across restarts. A breadcrumb debug
log (`scheduler.log`) is appended in OpenCode's temporary directory.

## Temporary files

Logs use `os.tmpdir()/opencode`, matching `opencode debug paths tmp`.
This honors `TMPDIR` and otherwise uses the platform's default temporary
directory; the directory is created as needed. No launcher is required.
