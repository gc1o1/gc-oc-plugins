# sess-stats

Per-request LLM statistics for the current session, drawn as histograms: how
much each request cost, how large the context window grew, how fast the model
produced tokens, how much of the prompt hit the cache, and request duration
in seconds. It answers "where
did the money and the context go?" without leaving the TUI — a full-screen
panel with five or six plots plus a compact always-on mini in the sidebar.

Press **`a`** in the panel for a text report across **all sessions on the
connected server**, with overall and per-model+effort request/task statistics.
Recorded model aliases are resolved to the actual base model through the
current model catalog, and paired with the effort/variant used by each request.

## All-session report

The report scans every session (all projects, including child sessions) through
the paginated session and full-message APIs. Unlike the charts' active-context
fetch, this reads retained messages before compaction too. `report.js` owns the
read-only scanner, aggregation and text tables; it makes no model calls and
does not write conversation history. Large databases can take time and transfer
substantial message data: progress appears in the footer. Leaving the report
cancels further scanning after the current request returns.

For requests and tasks, the report shows **count, mean, population standard
deviation, median and 90th percentile** of cost (USD), duration (seconds),
context, input/output tokens, output speed and cache-hit percentage. Every
metric has its own known-value count (`n`); missing values never become zero.
Task tables also show the distribution of requests per task.
Known cost totals are shown alongside the distributions. Quantiles use linear
interpolation between sorted observations. Tables appear first for all models
and efforts, then for each provider/actual model · effort bin; mixed
model+effort tasks have a separate bin.
On wide panels, request tables appear on the left and task tables on the
right, aligned by model+effort bin (including an all-bins comparison). Narrow
panels automatically stack the tables; resizing switches layouts without
rescanning.
Before the detailed tables, a model+effort comparison begins with unranked
Tasks and Reqs observation counts for each bin (overall counts in ALL MODELS;
mixed model+effort tasks remain in their own bin). It shows mean cost/time per
task and request, context and input/output tokens per request, output speed,
and cache-hit percentage. Green highlights best and red worst bin means
(including ties): lower cost/time, higher speed/cache hit. Token sizes are not
ranked. Missing values and mixed model+effort tasks are unranked. The final
ALL MODELS row pools observations rather than averaging bin means. Narrow
panels split metrics into blocks without dropping columns.
Token counts (input, output, context) use thousands with one decimal, e.g.
`63345` becomes `63.3k`, in both comparison and detailed tables. Report numbers
never use scientific notation.
Click a comparison-table header to sort model+effort rows; click again to
reverse. Numeric columns initially sort largest first; Model · effort sorts
alphabetically. An arrow marks the active sort. Missing values stay last and
ALL MODELS remains the final row in every metric block. Sorting uses exact values, not rounded labels,
and does not rescan sessions.

Task boundaries use the same inferred prompt/steer grouping as the charts.
Cost, duration and tokens sum the task's requests; context comes from the last
request; speed/cache are unweighted arithmetic means of known request rates.
Unlike the live plots' partial-duration sums, the report requires every request
in a task to be finished and timed before including that task's duration.
Duration is summed request runtime, **not** prompt-to-prompt elapsed wall time.
Missing any constituent cost/token measurement makes that task's corresponding
sum unknown, rather than underestimating it.

The report is a timestamped snapshot, not an atomic database transaction.
It is cached for this TUI/plugin instance and connected client; **`r`** explicitly
rescans. There is no automatic database-wide polling. **`a` or `escape`** returns
to the charts; normal scrolling still works. Display options and chart
zoom do not affect the report.

Coverage includes scanned/failed/empty sessions, message counts, live requests
and skipped duplicate request IDs. Model resolution is best-effort: aliases
present in the current catalog are replaced by their base model ids, while
historical aliases absent from it are shown as recorded and counted in the
coverage line. If the catalog itself is unavailable, the report says so and
keeps every recorded id. Up to three distinct scan errors are shown to explain
failures. The V2 client uses the top-level `client.message.list` API; a missing
full-message API fails immediately with a clear message.
The footer shows the rescan shortcut once, separately from scan status.
Each child session contributes its own
requests once, without adding parent-reported child totals. Inherited fork
requests are deduplicated by ID; tasks overlapping those inherited requests
are omitted to avoid counting partial tasks. Deleted or never-recorded history
cannot be recovered; auxiliary title/generate calls are not counted as assistant
requests. Failed sessions are omitted with a warning. A failed session listing
or non-advancing cursor fails the scan instead of claiming complete coverage.
Each listing is capped at 10,000 pages of 100 records; exceeding this is an error.

## Overview

- **Pure statistics, no model calls.** A server half registers the `sstats`
  RPC (methods `render` and `mini`); both read the session's own message
  stream and compute the numbers locally. One assistant message is one LLM
  request.
- **History survives compaction.** Every fetch merges the session's messages
  into a per-session JSON file under the system temp directory
  (`<tmpdir>/opencode/sess-stats/<sessionID>.json`, the same `opencode` temp
  subdirectory the other plugins log to). Requests the host stops returning
  after a `/compact` stay in the stats; a fresher copy of a message replaces
  the stored one by id. A failed write is logged to the breadcrumb log and
  the panel renders from the live fetch alone.
- **Request numbers count from the session start.** The active-context
  payload can begin after a compaction (or hold only the newest page on some
  hosts), so numbering its first assistant message as `#1` would restart
  mid-session. The TUI's full-history scan — the same paged
  `client.message.list` walk that feeds subagent attribution — sends the
  whole-session number of every message it saw, aligned with the server's
  message list. The server adopts those numbers and changes only the
  displayed indices, so the x-axis labels and hover tips read `#N` from the
  session start while the plotted window and every value stay exactly as
  before. Because each request keeps the number of its own id, a persisted
  history with gaps (missing messages) still numbers later requests
  correctly instead of compressing the gap. A request the paged history no
  longer contains is left unnumbered and shown as `?` rather than borrowing a
  neighbour's number, so two requests never collide. Every index-known
  request keeps its true number even when a newly discovered older request
  makes the persisted order non-monotonic; the server never clamps or invents
  a session number. A request newer than the client's snapshot continues
  after the highest number already assigned. If the index knows none of the
  model's requests, the window keeps its own relative numbering. The
  older first-request base remains as a fallback; a host that cannot page the
  full history keeps window-relative numbers and still renders.
- **Subagent cost on the parent's cost plot (configurable).** The panel walks the session
  tree and attributes each child request to a task/subagent tool
  invocation using its session ID and recorded times. Nested and resumed
  sessions are supported. A background invocation's tool call returns while
  the child keeps working, so its completion time is not a work boundary.
  Instead the child's recorded `idle` messages are: every step since the
  previous marker belongs to one turn, including prompts steered in while
  busy, and a shutdown/resume of the same turn records no new marker. A
  background work window therefore ends at the first idle marker after its
  launch, and only a marker before a later launch can separate that launch
  from the previous turn. A launch that joins a running turn shares it and
  cannot be separated from the launch that started it; only the earliest
  launch of a turn that had not already produced a request can own that turn.
  A foreground invocation keeps its recorded start/end bounds. A launch
  exactly on a marker instant, a request created exactly at a launch time,
  descendant work outside any ancestor's turn window (including work that
  outlives an ancestor's idle marker, which is then counted but not
  attributed), a missing, duplicated, conflicting, future or non-monotonic
  marker time, overlapping windows, work after a completed foreground
  invocation at any ancestor, duplicated IDs, inherited forks and otherwise
  ambiguous spend stay on the separate **unattributed** line.
  A launch that failed before creating a child session (an error state with no
  session ID) has no child spend and does not by itself make the scan
  incomplete. A launch with no session ID that did not record an error (for
  example a background subagent that has not started yet) is still unknown: it
  keeps the scan incomplete, so totals stay known lower bounds, but it no
  longer disables attribution for the children whose invocations are already
  recorded. An empty-string session ID is treated exactly like a missing one.
  An id-less launch that reports `running` may be a follow-up that resumed an
  already-running child: it cannot extend the earlier invocation, so it fences
  any open background window at its own start and later work outside every
  recorded invocation stays unattributed. A child request that is still
  streaming has no recorded cost yet:
  the total is marked incomplete, but the child's settled requests keep their
  attribution instead of disappearing at the start of every new turn. Mixed or
  invalid costs still make the timelines unusable.
  Completion notices are never treated as turn boundaries. Live windows are
  bounded by the snapshot start. The display menu's
  **subagent cost** row (shared by both views) chooses where observed child
  spend goes: **added to cost plot** (default) folds it into one cost series;
  **separate plot** reserves a sixth histogram (and a sixth mini plot) for
  child spend; **not in charts** keeps the cost plot main-only while the
  details and footer may still report child cost. The separate slot exists
  even with no children, so a first child cannot move the plots, and no mode
  splits one bar between two colours. When the history channel is `agent`,
  the separate bars are colored by the CHILD agent that did the attributed
  subagent work on each request, not by the parent agent that spawned it;
  a request whose child agent is unknown falls back to the parent's color.
  Every other plot and the single history strip row keep the parent
  channel, and the legend gains the child agents. Task grouping and
  cumulative mode retain
  the chosen series (in cumulative mode the bar is a running total, but its
  color is still the request's local child agent). IDs from the full parent
  history are excluded from child
  records. The panel
  shows no child costs until the current server parent IDs have also been
  checked; meanwhile it labels the child cost unknown. Descendants of a newly duplicated
  ancestor remain unattributed. The aggregate line and footer include observed
  child spend independently of attribution. An **incomplete** scan shows known
  amounts only, not a claimed complete total; a combined title then reads
  `≥ … known total`, and only genuinely ambiguous work moves to
  **unattributed**. If child cost is unavailable, the child-inclusive
  total is explicitly unavailable; a genuinely known zero remains zero. A
  session with no children still has a known zero child cost.
- Collection uses the TUI client's paginated session and full-message APIs,
  bounded to 300 sessions, 12 levels, 800 calls and 30,000 records. The panel
  first paints main-session charts from the active context, labelled while
  full server history is loading, before starting the asynchronous scan. The
  panel RPC also runs in the background, so older servers that walk children
  synchronously cannot hold up the first charts. If the active-context API is
  unavailable, the panel shows a loading/unavailable state and attempts the
  server RPC; a full-root snapshot can still supply a main-only chart.
  A successful full-root scan also retains its messages in TUI memory for local
  charts, merging newer active-context messages; those messages are not sent to
  the panel RPC. A newer server returns its current parent IDs so locally reconstructed charts can
  exclude newer parent requests from child spend without losing older history.
  Missing server IDs leave child costs unavailable rather than speculatively
  stacked; server-only messages are labelled incomplete. An older server that
  exposes only a slow blocking panel RPC may leave the parent chart unavailable.
  Opaque remote chart rows cannot prove stable geometry, including on servers
  that return modern attribution fields. The panel keeps a locally rebuilt
  chart where possible; otherwise it explicitly reports the chart unavailable
  and parent-history completeness unknown rather than showing unsafe rows.
  Individual calls
  time out after 1.5 seconds, not the whole scan, so a larger healthy tree can
  finish. A shared two-call circuit bounds SDK calls that ignore cancellation:
  one stuck call leaves a retry slot; if both slots stick the circuit stays open
  until one settles; the panel explicitly says the scan is unavailable and the
  circuit is open. The older-client server fallback has its own two-slot circuit
  with the same limit. The client forwards cancellation to SDK and panel RPC
  calls, but transports may ignore it; no
  bounded implementation can keep retrying forever when calls never settle.
  Closing the panel, switching session or opening the report
  cancels or ignores old results. Completed snapshots refresh after five seconds;
  while the next scan runs the last complete snapshot stays on screen
  (stale-while-revalidate), and failed scans fall back to unknown. Verified
  server parent IDs are reused between refreshes, so the first paint of a
  refresh is identical to the reconciled one and the stacked cost chart does
  not flash. Incomplete counts are lower bounds or unavailable, never exact totals.
  Concurrent refreshes are coalesced and only the latest view is displayed.
  The scan is not atomic. Only IDs, numerical totals and attribution amounts are sent to the panel
  RPC, not prompts or tool contents. When full-message collection is unavailable,
  the client still walks its session-list API for a best-effort count and
  separately labelled session-summary estimate. Missing cost is unknown; an
  estimate may overlap other sessions and is never added to the total. Missing
  summary costs or incomplete discovery mark the estimate partial.
  The server fallback needs a child-list API; when the host does not provide
  one, counts and estimates remain incomplete rather than being guessed.
  An older server's aggregate is sanitized: reported counts are unverified,
  reported child cost is a partial estimate (zero is unavailable because older
  servers cannot distinguish missing cost from zero), legacy token totals are unavailable, and the
  status total is main-session only. The new server also shows a separate token
  estimate only when all observed child summaries contain complete token fields;
  estimates can overlap and are never added to the deduplicated totals.
  That estimate may overlap the parent or other children and is not added to
  the deduplicated total or chart. The
  sidebar mini follows the same subagent-cost setting and reuses the panel's
  child attribution snapshot for its cost rows; its token totals remain
  main-only.
  Missing or partial token accounting is shown as unavailable, not zero, but
  does not prevent attribution of otherwise known costs; complete input,
  output, reasoning and cache read/write fields are required for token totals.
- **Five or six histograms against request number** — cost (per request, or
  the cumulative running total; the menu's "cost values" and "subagent cost"
  govern this plot and the mini alike; "separate plot" adds a sixth
  subagent-cost histogram after it), context window size after each request
  (prompt + output + reasoning, where prompt = input + cache reads + cache
  writes), per-request tokens/sec (output + reasoning per wall second), and
  per-request cache hit rate (cache reads ÷ prompt tokens), and duration in
  seconds (completion time minus creation time; the streamed end time is the
  fallback for hosts that report it instead). Unfinished requests have no
  duration yet. Unknown values
  stay empty — never a fake zero.
- **Request or task x-axis.** Choose **x-axis entries → tasks** in the display
  menu (`o` in the panel, or `/sstats-mini`), or **double-left-click any
  full-screen chart body** to flip between
  requests and tasks (the sidebar mini plots themselves are inert).
  Both views group entire tasks
  before zooming or packing: cost and duration **sum** the requests, context
  is the **final request's context** (not peak or average), and tokens/sec
  and cache hit rate are **arithmetic means** of known request values.
  Duration sums request runtimes, not elapsed task wall time; overlapping
  requests count independently, gaps do not. A task still running shows the
  completed requests' duration so far; an entirely unknown duration stays
  unknown. Unknown final context stays unknown rather than reusing an older
  value. Cumulative cost still works: it shows total spend through each
  task's end. The last request supplies a task's history color. Zoom, packing,
  numbering and hover tips count tasks in this mode; totals and the history
  legend still describe the original requests. Task sums follow the selected
  subagent-cost mode.
- **Task segmentation and history coloring.** A prompt sent while the previous
  response is still unsettled is a steer and continues the current task; a
  prompt from idle starts the next one. Task boundaries show as gridlines and
  `task N` band labels. Every bar carries the color of the active history
  channel: the model that served that request, or the agent that served it.
  Pick exactly one channel with **history by** (`Shared > color > history by`)
  — `model` (default) or `agent` — and how to show it with **history style**
  (`Shared > color > history style`): `bar foreground`, `strip row`, or `off`.
  The two selectors are independent, but only ONE channel is ever shown, so
  model and agent coloring can never cancel each other. The legend prefix
  follows the channel (`models ·` or `agents ·`) and the palette applies to
  whichever channel is active: theme colors by default, or — the menu's
  "history palette" — one fixed, theme-independent set of eight hues, so no
  theme can wash two models (or two agents) into one color. Model names are
  read from every message shape (`model` or `modelID`, flat or
  `{info}`-wrapped); agent names from the message's flat or `{info}`-wrapped
  `agent`; blank and missing names read as `unknown`. Legacy configs that
  stored `modelColor` and `agentColor` are read once and migrated to this
  pair: any old `agentColor` of `bar`/`strip` selects the agent channel and
  supplies its style (so a config with both on becomes agent/bar, exactly
  what it showed), otherwise a valid `modelColor` supplies the style.
  Saving writes only the new keys. On the separate subagent-cost plot the
  agent channel names the child agent per request (see "subagent cost"
  above), so the plot shows who did the work, not who spawned it.
- **Stable plot layout.** The plots share the chart viewport apart from
  the legends, optional history strip, and totals footer, split
  as evenly as integers allow (heights differ by at most one row). Each
  plot's title is a `[+]` button — a click, or keys `1`–`6` (`0` restores)
  — that maximizes that plot over all of those rows. All five (or six)
  charts share one y-label width, so their x axes line up row for row.
  Very short panels scroll to preserve each plot's minimum height. One
  fixed footer line below the charts carries history, circuit/ID, unknown
  or incomplete cost, unattributed spend, overlapping estimates, token and
  count warnings; while a warning is active it replaces the key hints on
  that same line, so plots never move. Full details remain
  scrollable after the plots. The display
  settings (below) are shared with the sidebar mini, so both views render
  uniformly.
- **Zoomable x axis.** Zoom level 0 shows the whole loaded window back to
  its first request (numbered from the session start, see above — `#1` when
  the load reaches that far); each zoom step keeps the last
  `max(2, ceil(requests / 2^level))` requests (level capped at 8), anchored on
  the newest request. Cumulative
  cost keeps its running total regardless — the window only moves the axes.
- **Sidebar mini, shaped by a small menu.** A header row always comes first:
  a `v`/`>` disclosure plus bold `Stats` in one clickable title (a completed
  click — press and release on the same cell, no drag — toggles the whole
  section) on the left, and right-aligned underlined `config` and `full`
  chips. `config` opens this same display menu, `full` opens the full-screen
  stats panel. The section starts expanded; a collapse is saved as
  `sidebarOpen` in the user config file (view state, not a display-menu row)
  and stops the mini's refresh timer until it is expanded again. By default
  ten rows:
  the same five series at TWO rows per plot (8 braille dot levels per bar),
  one request per cell — the most recent `width` requests, one bar per
  request. Each plot carries its own style: `bar` (the height-coded
  histogram, `rows per bar plot` tall), `heat row` (exactly one row of
  solid full-cell blocks whose foreground COLOR is the value — no height
  channel, no range labels, no split braille) or `hidden`. Pack 2 (or fit)
  requests per cell — or pin the window to the
  most recent 20/40/80/100 requests — and each request takes its
  own braille dot column (older left — the full 256-pattern braille set):
  double the x resolution at no height cost (the eighth-blocks option
  folds instead). A bar's height is the coarse level and its cell
  background the fine one (a constant-brightness cold→hot hue ramp painted
  as the
  background — blue→green→red at equal perceived luminance; magnitude
  reads through height and hue position, never brightness). The bar's dots
  carry the color of the active history channel — the model that served its
  request by default, or the request's agent when the channel is `agent` — so
  the switch history reads along every bar plot. A solid heat block cannot
  also carry a history foreground, so history colors are not visible in heat
  rows (the `strip row` style still shows them). Plots are separated by an
  underline at each plot's baseline — so a bar may fill both its rows to
  the ceiling and still never touch the plot above. Each bar plot of two or
  more rows also prints its visible range at the very left — the window's max on its
  top row, its min on the bottom row — as bare whole numbers (cost in
  cents below $1 and in dollars from $1 up, k/M past $999 like the token
  axis — $10.50 reads "$10.5" — with one unit per range, both label ends
  or neither; context in k-tokens, speed and cache as whole values: no
  ¢ / % and no decimals — decimals only to tell the range's two ends apart
  when whole numbers would print both the same, and the ¢ / % glyphs come
  back whenever the label area has a free column for them) in a gutter as
  wide as the widest label that the bars never enter, flush against the
  bars with no wasted separator column (the window gives up those
  columns; below 12 columns the labels drop). In a mixed view that gutter
  is still reserved for every plot so x axes align; a heat row or a one-row
  bar leaves it blank. Braille throughout: unambiguous
  one-column width everywhere, and terminals like PuTTY that lack block
  glyphs entirely still draw it. Every one of these choices is a menu
  option (the `/sstats-mini` menu): rows per bar plot (1–5), each plot's
  style (bar / heat row / hidden, on that plot's Plots detail page; five
  plots, or six when child cost is separate — the separate subagent plot
  shares the cost plot's style), the
  cost plot's values (per request or cumulative up to each request) and the
  subagent-cost mode, both views, the x-axis window (1/2 per cell, the
  whole session, or the last 20–100 requests), fold rule,
  separation (baseline rule, a blank row, or a row with the plot's
  `N req, [min,max] ~avg` — bare whole numbers (dollars once the cost
  range reaches $1), with decimals and a unit only when a value would
  round to 0). The color and scale settings are SHARED by the sidebar and the
  full-screen panel (one uniform set for both): hue ramp
  (blue→green→red / blue→magenta→red / hue per plot / single hue) /
  grayscale / no background, brightness level, the mid-range lift, history
  coloring — one channel (`model` or `agent`) shown as bar foreground / one
  strip row per view / off, the panel showing ONE strip under all its plots
  — bar color for bars with no history (near-black
  or theme), the braille/blocks glyph set — the
  panel's charts pick up the same shade backgrounds, history foregrounds and
  split double-x braille wherever a column folds several requests. The
  panel auto-refreshes
  every 2s while a request is live and 5s when idle; the sidebar mini backs
  off 5s → 10s → 15s while idle and snaps back when a task streams.

## UI

- **Session panel `sstats`** (host-managed full-screen presentation): a
  scrollbox of histogram rows — history legend, five or six titled histograms
  with task bands and a request-number x axis (under **history style →
  strip row**, ONE history strip row for the whole view instead of one per
  plot), followed by
  scrollable subagent details and a totals footer
  (`N requests · M tasks · cost … [+ … subagents = …] · X in / Y out ·
  showing …`). The x axis remains this session's requests; the cost plots
  carry attributable child spend according to the subagent-cost setting.
  Every plot title carries the `[+]` / `[-]` maximize
  button (click it — or press `1`–`6` / `0`). As on the mini, the wheel
  over the chart rows zooms the x window in (up) or out (down); `tab` or a
  left double-click on a chart body flips the shared requests/tasks axis
  (plot titles stay maximize-only, the sidebar mini plots are click-inert,
  and right-click is reserved for full-screen
  view summarization). Report rows keep their native wheel scrolling and
  sort clicks. An empty session says
  `(no requests yet — send a prompt to start a session)`.
- **Panel footer/status line**: one line carries the status, then key hints (`1–5 max · 0 all · left/right
  zoom · tab axis · a all sessions · o options · esc close`). When a
  warning is active (unknown or incomplete cost, unattributed spend,
  circuit/ID, overlap, token or count limits) the warning takes the hints'
  place, so the footer never grows and plots never move; the status readout
  (request/task counts, `$` cost including subagent sessions, the number of
  those sessions, `live`, `zoom ×N`) follows it. Routine refresh indicators
  and transient axis notes are suppressed. While the options menu is open
  the footer carries page-specific hints: `up/down select · enter open ·
  esc done` at the root, change/reset hints on setting pages, and `escape`
  cancels the reset confirmation.
- **Display menu** (the panel's `o`, the sidebar header's `config` chip, or
  the `/sstats-mini` command): a small
  page tree. The root offers **Shared** (every both-view knob, grouped
  layout / history / color / interaction), **Sidebar** (sidebar-only layout,
  history and interaction; per-plot style lives under Plots), **Plots** and
  **Reset all**. Plots lists Cost, Subagent cost (shown only when the Shared
  subagent-cost choice is "separate"), Context, Tokens/sec, Cache rate and
  Duration with a compact `style · height` summary; `enter` opens the plot's
  detail. A detail page edits Style (`bar` / `heat row` / `hidden`; the
  subagent style row is read-only and follows Cost), Height (`Inherit`,
  1–5), Glyphs (`Inherit`, Braille, Blocks) and Value shading (`Inherit`,
  On, Off), and shows the effective inherited value. `r` on an override
  removes just that field, dropping the plot entry once it is empty; other
  entries survive. On an ordinary setting `r` restores its built-in default.
  Reset all asks for confirmation with Cancel selected and clears both the
  ordinary display settings and every per-plot override; the sidebar's
  `sidebarOpen` view state is untouched, because only its header controls it. `escape` backs out one page
  and from the root returns to where the menu was opened from: the charts
  when it was opened with `o`, or the main screen (closing the panel) when it
  was opened from the sidebar `config` chip or `/sstats-mini`. `o` closes the
  menu from any page and reopens at the root; when the menu came from
  outside the panel, `o` closes the whole panel too. Every change is saved to the user config file and
  the sidebar mini and open panel redraw at once — the menu sits beside a
  live preview of itself. The list is height-bounded (the selected row stays
  visible, with `▲`/`▼` scroll indicators) and truncates on narrow panels
  instead of wrapping. The menu sizes itself from the raw host panel — not the
  charts' clamped canvas floor — reserving only its header, description and
  footer rows, so the selected row stays on screen and every line (footer
  included) fits after a resize, even in a very small panel.
- **Sidebar mini block**: a header row comes first (even in an empty
  session, so the controls stay reachable): `v`/`>` plus bold `Stats` in the
  same clickable title toggles
  the block (a completed click: press and release on the same cell, no drag),
  the underlined `config` chip opens the display menu (the same
  menu as `/sstats-mini`; escape at its root closes the panel and returns to
  the main screen), and `full` opens the full panel (the same as
  `/sstats`). The collapsed state persists as `sidebarOpen` in the user
  config file — it is view state, not a display-menu row — and only the
  header remains while collapsed; collapsing stops the mini's polling, and
  expanding fetches at once. When expanded it is 10 rows by default (five
  two-row plots, each
  printing its whole-number visible range at the left of its top and bottom
  rows);
  the underline at each plot's baseline separates the plots, and one
  hover-tip row sits underneath — hovering a cell
  lists its request (`#N value`), or — when the cell folds several
  requests — their range and min/max/avg (`#103–107 [25,50] ~38¢`, units
  only after the average), clipped to the sidebar's width. The plot rows
  themselves are inert: left- or right-clicking them does nothing; only the
  header chips open a surface (the full-screen chart body keeps its own
  double-click x-axis flip — the menu's shared knob, saved like any menu
  change). The
  wheel
  over the plots zooms the window in (up) or out (down) — always the most
  recent requests, newest at the right edge — and the tip row notes the
  level (`zoom +1 · 24 of 470 req`) while it is off its rest position.
- **Toasts** on failures: `No active session`,
  `panel API unavailable — restart the TUI`.
- **Debug breadcrumb log** appended to `$XDG_STATE_HOME/opencode/sess-stats.log`
  (default `~/.local/state/opencode/sess-stats.log`).

## Keys

All keys below are intercepted only while the stats panel is open (its keymap
layer lives and dies with the panel).

| Key | Action |
|-----|--------|
| `down` | Scroll stats down one row. |
| `up` | Scroll stats up one row. |
| `pagedown` | Page stats down one screen. |
| `pageup` | Page stats up one screen. |
| `home` | Stats to top. |
| `end` | Stats to bottom. |
| `right` | Zoom stats to recent entries (requests or tasks; capped at zoom ×256); (menu) step the selected value up. |
| `left` | Zoom stats out to the first loaded entry; (menu) step the selected value down. |
| wheel | (over the charts or sidebar mini, not a key) zoom the window in (up) / out (down); over a report row it scrolls normally. |
| double-click | (over a full-screen chart body, not a key) flip the x axis between requests and tasks (saved to the user config file, shared by both views); the sidebar mini plots are click-inert. |
| `tab` | Flip the x axis between requests and tasks (same as double-clicking a chart body). |
| `1` | Maximize plot 1 (the cost plot) over the whole screen; press again (or `0`) to restore all plots. |
| `2` | Maximize plot 2 (context window). |
| `3` | Maximize plot 3 (tokens/sec). |
| `4` | Maximize plot 4 (cache rate). |
| `5` | Maximize plot 5 (duration in seconds). |
| `6` | Maximize the separate subagent-cost plot (only present when "separate plot" is selected). |
| `0` | Show all plots again. |
| `a` | Open the all-session report, or return to charts. |
| `o` | Open/close the display menu (closes from any page; reopening starts at the root). A menu opened from the sidebar `config` chip or `/sstats-mini` closes the whole panel instead of returning to the charts. |
| `enter` | (menu) open the selected page, choose in the reset confirmation, or change the selected value. |
| `r` | (report) rescan all sessions; (menu) reset the selected setting, or remove just the selected override field. |
| `escape` | Return from the report, back out one settings page (cancelling the reset confirmation), or close the menu at its root — returning to the charts for an `o`-opened menu, or closing the panel for a `config`/`/sstats-mini`-opened one; from the charts it closes stats. |

## How to use

This is a standard OpenCode plugin; installation is covered by the repository
README.

Run `/sstats` (or pick "Session stats" from the command palette under "Stats")
inside a session to open the statistics panel. Scroll with `up`/`down`,
`pageup`/`pagedown`, `home`/`end`; zoom the x axes with `left`/`right` or the
wheel over the charts (up = in, down = out); press `tab`, or double-click a
chart body, to flip between requests and tasks (plot titles
maximize with a single click); `escape` closes. The sidebar mini appears
automatically under the sidebar: hover a cell for its exact per-request
values, and scroll over the plots to zoom
the window in (wheel up) or out (wheel down) — always the most recent
requests, newest at the right edge. The mini's plot rows are click-inert:
use its header `config` chip for the display menu (escape at the root closes
the panel) and `full` for the panel. Double-click a full-screen
chart body to flip the x axis between requests and tasks (the same setting as
the menu's x-axis row). To
taste the mini to your liking,
run `/sstats-mini` (or press `o` in the panel) and work through its pages:
**Shared** — the cost plot's values
(per request or cumulative), the subagent-cost mode (added to the cost plot,
separate plot, or not in charts), fold rule, background
hue/grayscale/none, ramp and brightness, the history channel (`model` or
agent) and style (`bar foreground` / `strip row` / `off` — only one channel
is ever shown), the
history palette (theme colors or a fixed theme-independent set), bar color
for bars with no history, the
mid-range lift, glyph set; **Sidebar** — rows per bar plot (up to five), the
x-axis window, separation (rule / 1 row / 1 row with stats), hover tips; and
**Plots** — a detail page per plot for style (`bar`, `heat row`, or `hidden`),
height, glyphs and value shading. For example, make the cache-rate plot a
one-row bar in block glyphs without the background shade: `Plots > Cache
rate`, then set Style to `bar`, Height to `1`, Glyphs to `Blocks` and Value
shading to `Off`. The common cell background is `Shared > cell background`.
Every change saves and previews immediately; Reset all (with confirmation)
clears every setting and override. The panel refreshes on its
own (2s while a request is live, 5s idle) and refits the charts when the
panel is resized.

The `sstats` RPC (method `render` with `sessionID`/`width`/`height`/`zoom` and
an optional `focus` input — the maximize button — and method `mini` with
`sessionID`/`width`/`zoom` (the wheel zoom level)) is
also available to any RPC client. Both accept an optional sanitized
`attribution` snapshot: the panel's TUI scans the child tree and the mini
reuses that snapshot on later fetches. Both accept optional
`requestNumbers`/`requestNumbersAnchor` for gap-safe session-anchored
numbering: one entry per message the client saw (0 for a non-request, the
absolute request number otherwise), anchored on the first message id. The
server adopts each true number for its own assistant rows, shows an entry
with no number as `?` rather than reusing a neighbour's, and continues any
tail that arrived later after the highest number assigned; a moved anchor is
ignored. It never clamps a number to force an increasing sequence. If no
entry is index-known the
model keeps its window-relative numbering. Both also accept the older
`requestAnchor`/`requestBase` pair (the first visible request's id and how
many requests precede it), which shifts the indices uniformly; it remains as
a fallback for clients without the aligned array. A missing or mismatched
anchor leaves window-relative numbers.
Both answer `{rows, generatedAt, live,
requests, tasks, cost, totalCost, context, subagents}`: `cost` and `context`
are the session's own, `subagents` is `{count, cost, tin, tout}` for its
child sessions (zero when there are none; the mini does not walk the tree
itself), and `totalCost` is `cost + subagents.cost`. Both responses also
include `parentIDs` when every message ID is known; the TUI uses them to
scan the child sessions and pass the sanitized `attribution` snapshot back
to the mini. `firstRequestID` names the window's first request, and
`requestNumbering` is true when the server accepts the aligned
`requestNumbers` input, so a client can send the full numbering on its next
call. The snapshot may report `complete`, `usageComplete` and
`unattributed` within `subagents`; an incomplete total is a known partial
amount. Older RPC callers need not provide the new input. Panel width
is clamped to 36–512 columns (default 100), height to 16–200 rows (default
40), and the mini width to 4–512 columns.

Configuration knobs: the standard plugin option `enabled` (set to `false` to
disable) plus the display menu above. The `sidebarOpen` boolean (default
`true`) records the sidebar header's collapsed state; it is view state, not a
menu row, so it is absent from the display menu and only changes through the
header disclosure. Refresh cadence, zoom limits, and
size clamps are fixed constants. The menu stores its choices in
`$XDG_CONFIG_HOME/opencode/plugin-options/sess-stats.json` (default
`~/.config/opencode/plugin-options/sess-stats.json`), written whole on every
change. An `options.json` beside the plugin modules is read as a fallback when
the user file is absent. Older files that stored the five plot choices as
booleans still load: `true` maps to `bar` and `false` to `hidden` (the
per-plot styles). Delete the file or choose Reset all and confirm to
get the classic look back. Besides that file and the per-session history JSON
above, the plugin writes the debug breadcrumb log at
`$XDG_STATE_HOME/opencode/sess-stats.log` (default
`~/.local/state/opencode/sess-stats.log`).

### Per-plot overrides

Each plot's **Plots** detail page edits the `plotOverrides` map, keyed by
plot id (`cost`, `subagent`, `context`, `tps`, `hit`, `duration`). The same
map is stored in the user config file, so hand-editing remains possible. For
example, just the cache-rate plot as a normal one-row bar while the other
plots keep two rows:

```json
{ "plotHit": "bar", "plotOverrides": { "hit": { "rows": 1 } } }
```

The equivalent menu path is `Plots > Cache rate`: set Style to `bar` and
Height to `1`. For block glyphs and no value shade, add Glyphs `Blocks` and
Value shading `Off` (stored as `"glyphs": "blocks", "shade": false`).

- `rows` (1–5) sets a bar plot's row count; heat plots are always exactly
  one row and ignore this field.
- A one-row bar still paints the value background shade (4 braille levels;
  add `"glyphs": "blocks"` for 8). `"shade": false` drops the color and
  leaves height only. Shading follows the common cell background: when
  `Shared > cell background` is `none`, no bar shade is painted.
- `glyphs` accepts `"braille"` or `"blocks"` for that plot.
- The separate `subagent` plot uses the `cost` plot's style. It falls back
  to the `cost` plot's WHOLE override entry only while it has no entry of its
  own. Once a `subagent` entry exists, any field it omits uses the shared
  default (not Cost's value) — the detail page states this instead of
  implying per-field inheritance.
- In the menu, `r` on an override removes exactly that field and drops the
  entry only when it becomes empty; other plots' entries are untouched.
  Reset all (confirmed) clears the whole map.
- Unknown plot ids, keys and values are ignored, so a bad entry can never
  break a render.

### Files

- `index.js` — server-side RPC plugin: per-request statistics and the mini
  response.
- `shared.js` — shared model, option defaults/sanitizing, plot rendering.
- `settings-menu.js` — dependency-free display-menu page tree, keyboard
  reducer, override edits and windowed-row formatting (tested directly).
- `tui.js` — Solid/OpenTUI panel, sidebar mini and keymap bindings.
- `attribution.js`, `report.js` — subagent attribution and the all-session
  report.
- `tests/` — node:test suites; `options.example.json` — generic example
  settings.
