# mcp-toggle

Per-session control over which MCP tool servers are visible to the agent,
plus task-scoped automatic visibility. Every fresh prompt starts a new task
with all auto-managed servers hidden; a small model then reads the task and
enables just the servers it needs — before the first model call, so the chosen
tools are present from the start. This keeps unused MCP tools out of the
context and away from the agent when they are not needed, without you having
to toggle servers by hand before every task.

## Overview

- **Two halves.** The TUI half (`tui.js`) owns the sidebar panel, the toggle
  dialog, and the manual per-session / default toggles. The server half
  (`index.js`) runs the auto-unhide decision engine. Pure helpers live in
  `shared.js`.
- **Visibility as permission rules.** An MCP server is hidden by denying the
  tool-permission actions `<server>_*` (both the raw and the normalized name
  pattern) with resource `*` in the session ruleset; showing a server removes
  those deny rules. All other permission rules are preserved.
- **Tri-state per server.** `hidden` (always off), `visible` (always on),
  `auto` (the decision may enable it). Manual changes always win: a manual
  pin is never reset or managed by the decision, and `hidden` is never
  auto-enabled. The sidebar buttons set a state directly; the dialog offers
  the same controls spelled out and still cycles the selected row with
  `left` / `right`.
- **Task-scoped auto-unhide.** At prompt admission the plugin first hides
  every auto-managed server, then one model decision — a strict
  `{"needed": [...]}` JSON reply, validated against a schema that enumerates
  the candidate names — turns back on only what the task needs. Each
  candidate is presented with a one-line purpose (the `descriptions` option
  below) so the model separates look-alike server names by what they serve,
  not by name similarity. Mid-task
  re-decisions (mode `request`) are additive-only: a server enabled during a
  task stays on until the task ends. Subagent sessions are not managed; they
  keep the rules they inherited.
- **Single decision model, no fallback.** On error, timeout, or a
  non-conformant reply, a mid-task call leaves visibility unchanged and a
  task-start call leaves the reset standing (the task starts with no MCPs);
  the failure is recorded and surfaced in the sidebar.
- **Learning defaults.** Every manual choice (in a session or on the defaults
  dialog) becomes the default for new sessions. Auto-unhide decision picks are
  task-scoped guesses and never learn.
- **ASCII-only symbols** (`*`, `o`, `-`, `+`, `| / - \`, `v`, `>`) so every
  glyph renders even on old, non-UTF-8 terminals.

## UI

- **Sidebar "MCP" panel** (`sidebar.content` slot) — a collapsible section
  (disclosure `v` expanded / `>` collapsed when there are more than two
  servers; collapsed shows `(N active, N errors)`) listing every configured
  server on one line, with the controls right-aligned:
  - the server name, then an explicit `on` / `off` connection switch
    (on when connected, off otherwise, clickable in both states) and
    three state buttons, `Vis` / `Auto` / `Hide` (Visible / Auto / Hidden),
    with the active state shown in the accent colour. The buttons set the
    state directly (nothing to cycle through) and also work while the server
    is disconnected, since they edit the stored permission rule. The control
    columns are fixed-width so they line up vertically down the panel.
    Disabled servers stay on one line: a muted `off` switch that is still
    clickable (a refused connection surfaces as an error toast) and no state
    buttons — there is nothing to auto-unhide until the server is enabled.
    Long names truncate instead of pushing the controls out. The switch uses a
    warning colour while a connection or disconnection is in progress, in both
    the sidebar and dialog; repeated clicks during the operation are ignored;
  - a `failed` or `needs_auth` server adds a short explanation on a second,
    indented line below the name (a failed connection includes its error;
    disabled servers need none — their `off` switch already says it);
  - title row: the bold `MCP` title in the theme's default foreground and a
    right-aligned `config` chip that opens
    the options dialog. The status marks appear to its left, so it never shifts
    when they come and go: an animated spinner (`|`, `/`, `-`, `\`) while a decision
    is in flight. Once seen, the wheel keeps turning for at least 700ms so a
    fast decision still registers; it then clears immediately, including when
    the last frame shown was `|`. An `X` follows a failed decision (only while
    at least one connected server is in the `Auto` state — with nothing left
    to decide, no retry would ever clear it), and `+N` while a "just chosen"
    flash runs.
    The servers that decision picked also turn their names green during the
    flash; an `Auto` server keeps that green name after the flash ends, until
    the next decision starts, so you can still tell which Auto MCPs the
    current request left visible;
  - the `Sidebar` section of the options dialog can hide every server whose
    switch reads `off` (`Hide off servers: On`), so an installation with many
    inactive MCPs costs only the rows that are on. The preference is stored
    with the panel settings, not per session. If nothing connected is left,
    the panel keeps its title row (so `config` stays reachable) and says
    `N off servers hidden`; the dialog always lists every server, so the
    filter can be turned off again from there.
- **Home overlay** (`app` slot) — the same panel pinned top-right on the home
  route when the terminal is wider than 120 columns; it shows and edits the
  new-session defaults.
- **Toggle dialog** — `Toggle MCP Visibility` inside a session, `MCP Defaults
  (applies to new sessions)` outside one. `/btw`-style chrome: constant
  accent title with an `esc close` hint, a raised row band that fills a fixed
  70-column by 36-row surface, and a key-hint footer. The surface is drawn by
  a plugin overlay (the host dialog only offers 60/88/116-column presets), so
  it is 0.8x as wide and 1.5x as tall as the old large dialog and floats
  centred over the live UI without hiding what is behind it. Clearly separated
  sections: `Auto-unhide decision options` (`When: Each request` / `When: Task start`,
  `Timeout: 4s`), a `Sidebar` section whose `Hide off servers: On/Off` row
  filters the panel (a display preference, not a permission: the dialog still
  lists every server), and `Servers (N)` — an `All servers` row (an `on` /
  `off` switch for every server, plus `Visible` / `Auto` / `Hidden`
  for all of them), then one row per server: the name, then an `on` /
  `off` connection switch and `Visible` / `Auto` / `Hidden` buttons
  right next to it, with the active state shown in the accent colour (the same
  controls as the sidebar, spelled out because the dialog has room while the
  sidebar abbreviates the states to `Vis` / `Auto` / `Hide`). Keyboard use is
  unchanged: the selected row still cycles with left / right or enter. Footer
  hint: `up/down move left/right cycle  enter toggle  e edit  m model  esc close`.
  `m` opens the two-step decision model picker (see below).
- **Decision model picker (`m`)** — the options dialog closes (the host
  dialog surface is single), a `Decision model` select lists the enabled
  models (provider/name, filterable), then an `Effort for <model>` select
  offers `default (no effort)` plus that model's variants. The currently
  configured model and, for that model only, its effort are preselected, so
  re-opening the picker and pressing enter twice changes nothing. On
  confirmation the plugin re-reads its options and writes only `model`
  (`"provider/model-id"`, a string) and the top-level `variant` (removed for
  the default effort) to the user's
  `plugin-options/mcp-toggle.json`, preserving every other key (the
  `descriptions` map included); the server half re-reads that file before
  each decision, so the new model applies without a restart. Cancelling
  either select, or any error, leaves the old value untouched; the options
  dialog reopens either way.
- **Toasts** — change confirmations (suffixed `new-session default` when the
  choice also became the default) and error toasts.

Mouse: the `config` chip at the right of the `MCP` title row opens the options UI (the
toggle dialog in a session, the defaults dialog from the home overlay);
clicking the `MCP` title row itself (not the chip) collapses/expands the panel
when there are more than two servers; each row's `on` / `off`
switch connects or disconnects that server (it stays clickable in both
states, including for disabled servers); the `Vis` / `Auto` / `Hide` buttons
(Visible / Auto / Hidden) set that state directly; a disabled server shows
the switch but no state buttons. Clicking a dialog row selects it (clicking the
selected row cycles it); a dialog server row also has the same `on` /
`off` switch and `Visible` / `Auto` / `Hidden` buttons as the sidebar, and
those act immediately without selecting the row. All chips, header clicks
and dialog hints act on a COMPLETED click (press and release of one button on
the same element): the
options dialog opens only after the click is finished, so the leftover release
of the opening click can never land on the dialog and close it the instant it
appears, and the `esc close` / `esc save` hints ignore any release whose press
did not start on them (a stray release, or a text-selection drag ending
there).

## Keys

The plugin registers no default chord. Open the dialog with `/mcp` or the
command palette ("Toggle MCP visibility"); the `mcp.toggle` command can be
bound to any chord yourself via config keybinds if you want one.

| Key | Action |
|-----|--------|
| `up` | Move up in the dialog |
| `down` | Move down in the dialog |
| `left` | Cycle the row's value backwards |
| `right` | Cycle the row's value forwards |
| `enter` / `return` | Activate / toggle the selected row |
| `e` | Edit the selected server's description (on other rows: the whole map; Enter inserts a newline, Esc saves) |
| `m` | Pick the auto-unhide decision model and effort (two selects: model, then effort) |
| `escape` | Close the dialog (save and exit inside the descriptions editor) |

## How to use

This is a standard OpenCode plugin; installation is covered by the repository
README.

Workflow: run `/mcp-toggle` (alias `/mcp`, also in the command palette as
"Toggle MCP visibility") to open the dialog for the current session — or the
defaults dialog when no session is open. Set each server to Visible, Hidden,
or Auto with the arrow keys or clicks; the `All servers` row under the
`Servers` header applies the same switch and state buttons to every server. The `When:` row picks the re-decide scope
(`Task start` = decide only at prompt admission, `Each request` = also before
every LLM request within a task, at the price of a short pause), and the
`Timeout:` row walks the decision budget through 1s, 2s, 3s, 4s, 6s, 8s, 12s.
Servers set to `Auto` participate in task-scoped auto-unhide; `Visible` and
`Hidden` pins are absolute. Every manual change also becomes the default for
new sessions (the toast says `new-session default`).

Each server has its own edit option: with a server row selected, `e` opens
the editor for just that server's purpose line (the text only; blank text
drops the entry).

Pressing `e` on any other row opens the whole map: a growing multi-line
editor prefilled with the descriptions as plain `name: description` lines.
Enter
inserts a newline, Esc saves and exits, and an empty edit leaves the map
unchanged. Blank lines and `#` comment lines are ignored, a description may
itself contain colons (only the first colon splits name from text), and
removing a line deletes that entry; lines without a usable name are skipped
(counted in the save toast). The result is written to the user config file
described below (its other keys are preserved), or to an optional copy named
by `MCP_TOGGLE_OPTIONS_MIRROR`.

Configuration is read from
`$XDG_CONFIG_HOME/opencode/plugin-options/mcp-toggle.json` (default
`~/.config/opencode/plugin-options/mcp-toggle.json`). If that file is absent
or empty, an `options.json` beside `index.js` is used as a fallback, so a
self-contained checkout can carry its own settings. No real options file is
shipped; `options.example.json` documents the shape. Registration options
win over both files.

The file accepts:

- `enabled: false` — disable the plugin.
- `unhideMode` — `"prompt"` or `"request"`. Default `"request"` (overridden
  by the learned default once you change `When:` manually).
- `model` / `models` — `"provider/model"` of the single decision model
  (`model` wins; otherwise `models[0]`). No fallback chain: a mid-task
  failure leaves visibility unchanged and a task-start failure leaves the
  reset standing. This has no portable default, so set it for automatic
  decisions; without it a task starts with every auto-managed server hidden.
- `variant` — optional effort variant for the decision model, e.g. `"low"`.
  The `m` picker writes it and removes it for the default effort.
- `decideTimeoutMs` — decision budget in milliseconds. Default `4000`
  (`DEFAULT_TIMEOUT_MS`), accepted range 250–120000.
- `descriptions` — map of server name → one-line purpose text shown to the
  decision model beside each candidate (values are whitespace-normalized and
  capped at 240 characters). This is the decision model's only prose about a
  server — it never sees tool descriptions — so phrase each entry as what the
  server is for *and* what it is not for, especially for servers with
  look-alike names. `options.example.json` has one placeholder entry.
- `debug: true` — verbose decision logging.

Environment: `MCP_TOGGLE_DEBUG=<file>` appends the server-side decision trace
to that file; `MCP_TOGGLE_TRACE=<file>` appends a TUI state-transition trace;
`MCP_TOGGLE_OPTIONS_MIRROR=<file>` makes the descriptions editor also write
its config copy to that path. All are inert when unset.

State is kept in three places: plugin storage (`…/opencode/storage/plugin/
mcp-toggle/`, key `settings`: `sidebarOpen` (default `true`), `defaultHidden`
(`[]`), `defaultAutoUnhide` (`false`), `defaultUnhideMode` (`"request"`),
`defaultTimeoutMs` (`4000`), `hideOff` (`false`; sidebar hides servers whose
switch reads off), `defaultStates`); session metadata under
`mcpToggle` (`states`, `mode`, `timeoutMs`, `auto`, plus the transient
`deciding`, `error`, `chosen` feedback keys); and the session permission
ruleset (the per-server deny rules).
