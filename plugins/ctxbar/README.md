# ctxbar

A live breakdown of what the model's current context is actually made of.
Long agent sessions fill the context window with a mix of prompts, reminders,
thoughts, tool traffic, and request-side dressing you never see in the
transcript — and before it fills you need to know what is eating it. `ctxbar`
shows a little colored bar in the sidebar for an at-a-glance read and a
full-screen detail view with a per-category table and a per-request history
histogram.

## Overview

- **Accounting.** `total = prompt + generated + trailing`. `prompt` is the
  provider-reported prompt tokens of the last completed request (input +
  cache reads + cache writes) — exact. `generated` is that request's output +
  reasoning — exact. `trailing` is a bytes/4 estimate of anything admitted
  after that request. The context window percentage comes from the model's
  usable window (context limit minus reserved output).
- **Categories.** Input, injected system reminders, attachments and server
  text, thoughts, assistant output, compaction summary, message framing
  (serialization), skill instructions, tool calls and results, agent parts,
  other parts, plus request-side
  rows the transcript never shows: system prompt, instructions, environment
  info, skills catalog, and tool schemas. A residual row — `unaccounted (est
  error + overhead)` or `hidden (system + tools + overhead)` — absorbs the
  rest. Rows always run biggest first.
- **Two accounting sources.** An observer of the outgoing serialized request
  (after context transforms) is preferred and exact per category — it stores
  category totals only, never prompt text, URLs, headers, or credentials.
  Without a capture the plugin reconstructs the sent view from the transcript
  (estimates, plus an empirical per-message framing constant); compaction and
  compression markers are respected so pruned history is not double-counted.
- **Sidebar bar.** One filled-block cell per share of the context, one fixed
  color per category, with a compact caption like `ctx 57.2k/200.0k · 28.6%`.
  Hovering a color swaps the caption to that category's absolute token count
  (e.g. `thoughts 8.2k`); clicking opens the detail view.
- **Detail view.** Totals, the usable window (used/free with percentages), a
  full-width colored bar with labels aligned under its sections, a
  per-category table (`category / tokens / ctx% / win% / count`), an overshoot
  note when estimates exceed the reported totals, and the history histogram:
  one column per request whose height is the exact prompt that request
  carried and whose colors are the estimated composition in one shared stack
  order (biggest component at the bottom). Requests from before the latest
  compaction are replayed from their stored captures; their height is the
  recorded prompt total when available, otherwise an estimate from the
  capture's category totals. Task starts draw as muted `|` marks behind the
  bars; gridlines and request numbers label the axes; columns downsample to
  their range's peak when requests outnumber columns.
- **Live refresh.** Both surfaces auto-refresh (2 s while a request is in
  flight, 5 s idle; the sidebar bar backs off 5→10→15 s while idle and snaps
  back when work resumes) and refit to the measured width so the art never
  wraps.

## UI

- Sidebar bar (`sidebar.content` slot): a colored block-character run plus a
  caption line (`ctx <used>/<window> · <%>`); hovering a segment shows its
  category and token count (e.g. `thoughts 8.2k`) in place of the
  caption, and the caption highlights on hover. Clicking anywhere on it opens
  the detail view.
- Full-screen detail panel (`session.panel` name `ctxbar`): scrollable rows of
  colored text — header (`context composition · provider/model · message`),
  totals, window, colored bar + label row, per-category table, optional
  overshoot note, and the history histogram block filling the rest of the
  view's last screen.
- Footer status line: the hover readout of the bar/table/histogram cell under
  the mouse (category and its token count; histogram cells add the share of
  that request), a `refreshing…` marker,
  the key hints `up/down scroll · left/right or wheel zoom · esc close`,
  and the zoom (`zoom ×N`) / pin state.
- Toasts: "No active session" and "panel API unavailable — restart the TUI";
  fetch failures render as an error row inside the view instead.

## Keys

Keys live while the detail view is open (they fall away when it closes):

| Key | Action |
|-----|--------|
| `down` | Scroll the view down one row |
| `up` | Scroll the view up one row |
| `pagedown` | Page the view down |
| `pageup` | Page the view up |
| `home` | Scroll to the top |
| `end` | Scroll to the bottom |
| `right` | Zoom the history histogram in onto recent requests |
| `left` | Zoom the history histogram back out toward request #1 |
| `escape` | Close the view |

Mouse (not keys, but handled): clicking the sidebar bar opens the view;
hovering any colored run shows its hint in the footer; clicking a histogram
color pins that category to the bottom band of every stack (click the same
color again to release). The wheel over the histogram zooms it in (up) or out
(down), exactly like `right`/`left`; over any other row it scrolls the view
normally.

## How to use

This is a standard OpenCode plugin — installation is covered by the repository
README.

- Glance at the sidebar bar for the current fill: the caption gives used vs.
  usable window and the percentage; the colors show the composition.
- Open the detail view with `/ctxbar` (alias `/ctx`; palette: "Context
  composition") or by clicking the sidebar bar. Read the totals and window
  rows first, the table for the per-category sizes, then the histogram for
  how the context grew per request.
- `right`/`left` — or the wheel over the histogram (up = in, down = out) —
  zoom the histogram (level 0 shows every request back to #1; each `right`
  halves the window onto recent requests, up to 8 levels). Click
  a color to pin its category to the bottom of the stacks for comparison
  across requests. `escape` closes the view.
- Before the first completed request the view says so ("send a prompt first")
  rather than showing empty numbers.

Configuration: none to write — there is no config file. Setting
`enabled: false` in the plugin registration options disables the TUI half.
Sizes clamp server-side: detail width 36–512 columns (default 100), bar width
12–60 columns (default 24), viewport height 16–200 rows (default 40), zoom
level 0–8.

State: per-request request-capture aggregates persist in the plugin's storage
under `requests-v1/<sessionID>` (up to 512 requests per session, category
totals only — never body text). Captures also keep the exact prompt and
generated token totals when they were recorded, so the history survives
compaction: requests no longer present in the transcript are replayed from
storage instead of disappearing. The in-memory cache and hook snapshots are
bounded to 256 sessions; cache eviction does not delete durable history.
On load and hourly, the server scans all persisted request keys and removes
those whose session lookup definitively reports not-found, including sessions
deleted externally. Transient, permission, and server errors preserve data.
Removal drains queued writes to prevent immediately recreating orphaned keys.

## Temporary files

The debug breadcrumb log (`ctxbar.log`) uses `os.tmpdir()/opencode`, matching
`opencode debug paths tmp`. This honors `TMPDIR` and otherwise uses the
platform's default temporary directory; the directory is created as needed.
No launcher is required.
