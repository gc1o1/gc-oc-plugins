# Prompt completion (experimental)

An OpenCode V2 prototype that suggests short continuations of the **user's
prompt**, not answers. Press the trigger key (**Alt+C** by default, customizable
in **/ac**) and up to five continuation candidates
are proposed in a small list above the composer (on the home screen the list
transiently replaces the footer row). Pick one with the arrow keys and insert
it with a key. Nothing is requested or inserted without a key: there is no
automatic mode. A reply that is only a placeholder (such as `(empty)`) counts
as no suggestion.

## Keys

- **Alt+C** (the default trigger key; customize it in **/ac**, see below)
  proposes five continuation candidates for the current draft.
  A letter binding avoids inconsistent terminal encoding of Alt+punctuation.
- **↑ / ↓** moves the pick through the candidate list (wrapping).
- **1 … 5** inserts candidate N at the caret; the row in the list starts with
  that number in a dimmed theme color, so the list doubles as its own key legend.
- **Enter** inserts the picked candidate, leaving the prompt
  editable.
- **Escape** dismisses the list or cancels a request in flight.
- **/autocomplete** (alias **/ac**; also the palette entry **Prompt completion
  settings**) opens a settings dialog. Its first row, **Model / effort**, shows
  the completion model (and its effort as `model@variant`); press **Enter** on
  it (or **m** from any row except the Trigger key row, where it types
  normally) to change the model and effort. Below it are four
  numeric fields — timeout, max draft characters, max suffix characters,
  context characters. Pick a row with the arrow keys (navigation wraps over all
  rows); each numeric field shows its current value and range, and its edit box
  clears when you move to another row. Type a new value and press Enter to apply
  (Esc closes). Numeric values are clamped to safe bounds and saved to the user
  config; they apply immediately, without a restart. The dialog also has a
  **Footer AC chip** row — press Enter to toggle it (or type `on`/`off` and
  press Enter); it is **off by default**, and toggling applies immediately —
  and a **Trigger key** row: type a safe chord such as `alt+c`, `ctrl+.`, `f9`
  or `<leader>c` and press Enter (type `off` to disable the key entirely;
  invalid or blocked chords are refused with a toast). The new trigger key
  replaces the old binding immediately, with no restart.
- **/autocomplete-keys** (alias **/ackeys**; palette entry **Prompt completion
  keys**) opens a one-screen help listing every binding here.
- Command palette: **Request prompt completion** proposes candidates on demand,
  exactly like the trigger key.
- A compact status chip in the prompt footer's status strip is **off by
  default**; enable it with the **Footer AC chip** row in **/ac**. When shown it
  displays the request state: **AC** idle, **AC …** while candidates are being gathered, **AC ✓**
  once the list is ready, **AC ✗** on failure. Left-clicking it asks for
  candidates exactly like the trigger key; right-clicking it opens the settings
  dialog.
- **Tab** is unchanged, so native file/slash completion and other pickers retain it.

Both dialogs use the host's dialog surface and resolve every colour with a
neutral fallback, so a theme missing the optional raised/accent entries still
renders. Dismissing a dialog by any route (Esc, the **esc close** control, or a
host-initiated dismissal) releases it, so its command works again; if the host
cannot open the dialog at all, the plugin reports an error toast instead of
failing silently.

## Installation and configuration

Put this directory in your OpenCode config's `plugins/` directory and reload the
TUI with `/reload` (or restart). It exports both server and TUI entrypoints.
Copy `options.example.json` to
`$XDG_CONFIG_HOME/opencode/plugin-options/prompt-complete.json` (default
`~/.config/opencode/plugin-options/prompt-complete.json`) and replace `model`
with an available **fast, inexpensive** `provider/model` ID. An optional
top-level `variant` key selects a configured effort variant for that model. No
default conversation model is used accidentally. The model is read from that
user config, independently of the main chat model. If that file is absent or empty,
an `options.json` beside `index.js` is used as a fallback. Explicit plugin
registration options override both. When using a remote server, configure both
the local TUI's tuning options and the server's generation options as needed.

Defaults: 10 s timeout, 4,000 draft characters, 240 characters per candidate,
2,000 characters of recent-conversation context, trigger key `alt+c`, and the
footer AC chip hidden.
All of these tuning values are editable from the settings dialog
(**/autocomplete**, alias **/ac**): each field shows its allowed range, edits
are clamped to it, and changes save to the user config and apply immediately to
both the TUI and server halves. The dialog's top **Model / effort** row (or the
**m** key from any row except the Trigger key row, where it types normally)
opens a two-step picker: first choose an enabled model
(the configured one is pre-highlighted), then an effort — `default (no effort)`
or one of that model's configured variants (the configured effort is
pre-highlighted when you keep the same model). The choice is written as
`"model": "provider/model"` plus, for a named effort, a separate top-level
`"variant": "name"` key (deleted for the default), to the user config file
(`$XDG_CONFIG_HOME/opencode/plugin-options/prompt-complete.json`, default
`~/.config/opencode/plugin-options/prompt-complete.json`), preserving every
other key. The server applies that effort variant to the generation model
reference and re-reads the options file for every request, so the change takes
effect on the next completion; the TUI applies the choice live too.
A draft qualifies when it is non-empty and not
a command, an active `@` token, credential-looking text, or oversized.
Requests are single-flight; typing, changing session, Escape, or unloading
aborts obsolete requests (focus moving to an overlay does not). A trigger-key request cancels and replaces
one already in flight, and cancelled or expired requests never block later
ones, even if a transport ignores cancellation. Requests name the exact reason
when they cannot run (unfocused prompt, caret not at end, skipped draft, or
busy), and a reply with nothing to add is reported instead of staying silent. Palette entries keep working while the palette owns focus; Escape
dismissal applies only while the prompt itself has focus.
Responses are rechecked against the exact editor, prompt and caret before they
are listed and again before insertion. Errors and progress are shown only by the
status chip when it is enabled, and by an error toast when it is hidden —
failures are never silent — never as text above the prompt, and there are no automatic retries
for the same draft. Configuration failures use
declared RPC errors. Server setup awaits RPC registration, and unload
aborts active generation. No tools, prompt submission, or session mutation is
used. Generation uses the stateless model API with a bounded digest of the
session's recent conversation (plain "role: text" lines, most recent last,
credential-filtered, up to the "Context (chars)" budget) alongside the draft,
and excludes files, other sessions, and tool results. One generation returns
all the alternatives: the reply is split into candidates, each one unwrapped
from leading blank lines and cleaned individually; placeholder-only lines and
duplicates are dropped, and genuinely multi-line or fenced fragments are
refused as unsafe to insert.

## Privacy and limitations

The current draft and the bounded recent-conversation digest are sent to the
configured model provider **only when you press the trigger key**, left-click the AC
chip (when shown), or run the palette entry. Common credential patterns are skipped, but
this is not a
comprehensive secret scanner. Slash commands, active `@` tokens, dialogs, and
oversized drafts are skipped. The plugin stores no draft or completion logs.

This uses **unsupported OpenTUI editor internals** because V2 does not yet offer
a public prompt-buffer API. The adapter deliberately fails closed if the focused
editor cannot be identified by its host prompt traits. Tested with V2.0.28 and
V2.3.2, including UTF-16 caret offsets. It is not native inline ghost text: the
candidate list is a separate non-focusing row. Model quality/latency determines
whether it helps; providers can still charge for cancelled requests. Timeout
cancellation depends on the model transport honoring its abort signal. Do not
assume compatibility with future versions or simultaneous custom prompt-footer
plugins. Only a bounded digest of the recent conversation is sent, so ambiguous
prefixes may still yield poor guesses.
The completion prompt favors neutral wording over invented specifics, but it
cannot guarantee that suggestions preserve your intent. Always review them.

## Development

`npm test` covers the server RPC (including candidate parsing), the
conversation digest across message layouts, deterministic editor controller
races, the completion-model/effort picker's pure helpers (the visible settings
row, effort choices, model + variant folding), and the symlink-safe options
writer. `npm run typecheck` is a JavaScript syntax check (no compiler or build
step required). Runtime smoke tests require the V2 CLI and its host OpenTUI
modules; ordinary Node cannot resolve the TUI's virtual plugin import. For an
isolated end-to-end check, run `python3 tests/runtime-pty.py
/absolute/path/to/v2-binary`. This uses temporary config/data directories and a
local fake provider returning a numbered five-line reply, and verifies that
nothing is requested without the trigger key, that the candidate list really paints on
the terminal, picking and insertion (a digit + Enter), Unicode caret handling,
Escape dismissal, that the footer status chip is hidden by default and that
enabling it (plus changing the trigger key) in the settings dialog shows it and
lets the new key request candidates, the footer status chip's
idle/request/success states once shown (the
failure chip is covered by unit tests), that left-clicking
the chip requests candidates and right-clicking opens the settings dialog, and
the settings dialog's editing and persistence, and that the key-help dialog
paints and closes. It never submits a prompt or calls a
real model. Diagnostic state, terminal output, and mock requests remain in the
test artifact directory to help identify terminal key-encoding differences.
Test artifacts use a unique subdirectory of OpenCode's temporary directory
(`tempfile.gettempdir()/opencode`), honoring `TMPDIR` and otherwise using the
platform default. The directory is created as needed; no launcher is required.

Files: `index.js` (server RPC), `tui.js` (host adapter/candidate list/keys),
`config.js` (options file resolution and the symlink-safe atomic writer),
`controller.js` (state machine), `shared.js` (contract and pure helpers),
`options.example.json`, and `tests/`.
