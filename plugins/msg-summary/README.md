# msg-summary

Digest any transcript message into a short Markdown summary without leaving
the TUI. In a long session you often need to recall what one message, one
reasoning passage, one task, or the whole session was about — without rereading
it, opening a new session, or adding anything to session history. One pinned
cheap model produces the digest; the result appears in a `/btw`-style dialog.

## Overview

- **Right-click to summarize.** Right-click a transcript message row and its
  digest opens directly. Clicking a thought block (its expanded body or the
  "+ N thoughts" toggle) digests just that reasoning passage; clicking a
  user-prompt row digests the whole task that ensued after it
  (acknowledgement rows like "Y" or "ok" ride along instead of starting a
  new task); clicking a session title in the sidebar digests that whole
  session. Unmappable rows fall through to the host; use the `/msgsum`
  command for a filterable message picker.
- **The target is explicit and never guessed from "this message has
  reasoning".** A bare message id is shared by message containers, thought
  groups, first content parts, and footers, so it does not identify a
  reasoning passage. The digest targets reasoning only on positive evidence:
  an explicit reasoning part row, a matching reasoning excerpt, or a short
  unmistakable thought-toggle header. Structural context for an id-less
  thought body is not enough by itself — an indented answer after a toggle
  looks the same — so such a click resolves only when the excerpt identifies
  the passage, otherwise it is reported as ambiguous. A click on the visible
  answer stays a message summary even when the message also has reasoning.
  The dialog header leads with the target —
  `thought 1 · …`, `message · …`, `task digest · …`, `session summary · …`, or `view · …` —
  so a narrow header clip does not hide which target was summarized.
- **Five target kinds.** Message text, one reasoning passage, a whole task
  turn, a whole session (prompts and outputs only — thinking and tool calls
  are omitted), and the visible text of another plugin's full-screen view.
  While such a view is open, right clicks digest the view's on-screen text
  (never the transcript hidden behind it), and the digest presents as an
  overlay inside the view.
- **Grounded digests.** The prompt ranks substantive claims, conclusions,
  decisions, concrete technical details and outcomes above procedural
  narration about what the speaker is about to do, forbids invented facts,
  numbers and outcomes, and asks for an honest one-line "no substantive
  content" answer when the selected passage is only procedural. A reasoning
  digest is labeled and prompted as a reasoning summary, not as the final
  response; model behavior remains best-effort, not a guarantee. The same
  no-invention rule applies to task, session and view digests.
- **Verbosity in one keystroke.** Three levels — brief (1–2 sentences), medium
  (3–6 sentences or bullets), longer (8–12 sentences) — bound to `1`/`2`/`3`;
  each press re-generates at that length. The default is brief. The
  no-substantive-content answer is allowed at every level.
- **Side-effect free.** Summaries run through a server-side RPC on one pinned
  model: no session is created, no tools run, nothing enters session history.
  Long task, session, and view inputs are clipped keeping both ends, so the
  ending of a turn ("tests pass, nothing unfinished") is never the part
  dropped. Message and reasoning inputs are also clipped keeping both ends,
  at 24,000 characters.
- **Host-native rendering.** Digests render as Markdown with the host window's
  syntax colors and concealed markup, in a dialog that mirrors the built-in
  `/btw` window.

## UI

- Message picker dialog — "Summarize which message?" with a "Filter messages…"
  placeholder; rows are labeled `index: role — first line…`, newest first. Its
  host-rendered footer carries an `alt+m Model / effort` action (right side):
  triggering it clears the picker, runs the same two-step model/effort picker,
  then reopens the message list — also after a cancel. The choice is written
  to the plugin-options JSON and applies to the **next** summary; it does not
  change the message list or any already-open summary. It is a
  `dialog.select` action (not a keymap bind) because the native select owns
  its own key layer and does not forward plain keymap binds out of the
  "Filter messages…" field. The `alt+m` chord is a non-letter key, so plain
  `m` stays typeable in the filter field.
- Summary dialog (mirrors the `/btw` window): header row (`/msgsum` | target
  label | `esc`), a scrollable Markdown body (themed colors, concealed
  markers, loose bullet spacing, auto vertical scrollbar while the content
  overflows, up to 60% of the terminal), and a footer with `1 Brief` `2
  Medium` `3 Longer` (the current level in the accent color), `r re-run`, `m
  model`, and a `re-summarizing…` busy marker. The target label starts with
  the target kind and ordinal (`thought 1 · 25: assistant — …`) so the
  fixed-width clip always shows what was summarized.
- Model/effort picker (press `m` or click `m model` in the summary dialog, or
  trigger `alt+m Model / effort` in the message picker footer): closes the current
  dialog and opens two filterable selects — pick an enabled model from the
  catalog, then its effort (a configured variant, or `default (no effort)`).
  The choice is written to the user options JSON as `model:
  "provider/model-id"` plus an optional top-level `variant`; all other fields
  (context, caps, …) are kept and any config symlink is preserved. It takes
  effect on the **next** summary — the server re-reads the options file on
  every `summarize` call, so no restart or reload is needed. Cancelling either
  step reopens what was closed: the summary dialog, or the message picker.
- In-view overlay card (when another plugin's full-screen view is open): dim
  background with the same digest card centered between rule rows.
- Toasts: progress ("Summarizing …", "Re-summarizing (…)…") and errors
  ("Summary failed: …", "Re-summarize failed: …", "No active session", "No
  messages in this session").
- `/msgsum-probe` writes a renderable-tree / message-shape dump file and shows
  its path in a toast (developer aid for click mapping).

## Keys

Keys live while the summary dialog is open (they fall away when it closes):

| Key | Action |
|-----|--------|
| `down` | Scroll the digest down one row |
| `up` | Scroll the digest up one row |
| `j` | Scroll the digest down one row |
| `k` | Scroll the digest up one row |
| `pagedown` | Page the digest down |
| `pageup` | Page the digest up |
| `home` | Scroll the digest to the top |
| `end` | Scroll the digest to the bottom |
| `1` | Re-summarize at verbosity brief |
| `2` | Re-summarize at verbosity medium |
| `3` | Re-summarize at verbosity longer |
| `r` | Re-summarize at the current verbosity |
| `m` | Choose the summary model and effort (two-step picker) |
| `escape` | Close the summary |

The message picker is a native host `dialog.select`, not this dialog, so its
`alt+m` is a separate footer action (`alt+m Model / effort`) rather than one of
the keymap binds above. It runs the same model/effort chooser and reopens the
picker afterward. The picker action is a non-letter chord, so the filter field
still accepts plain `m`.

Mouse (not keys, but intercepted/handled): **right click** on a transcript
message row, thought block, user-prompt row, sidebar session title, or inside
a full-screen plugin view summarizes that target (swallowing the host's
context menu on mapped rows); the mouse wheel scrolls the digest; clicking a
footer verbosity entry re-generates; clicking `esc` in the header closes.
Right-click is intentionally ignored (swallowed) while the `activity-box`
full-screen viewer is open, because that plugin owns summarization there;
every other full-screen view still digests.

## How to use

This is a standard OpenCode plugin — installation is covered by the repository
README.

- `/msgsum` (alias `/summarize`; palette: "Summarize a message") opens the
  message picker — choose a message and its digest appears.
- Or just right-click a transcript row for a direct digest of that message,
  its reasoning passage, or its whole task. Right-click a sidebar session
  title for a whole-session summary; right-click inside another plugin's
  full-screen view to digest what the view shows.
- In the dialog, press `1`/`2`/`3` to re-generate at that verbosity, `r` to
  re-run, `escape` to close.
- `/msgsum-probe` dumps the renderable tree and message shapes to a timestamped
  log file (debugging aid).

## Target selection and grounding

Right-click routing is deliberately conservative:

- A `session-part` reasoning row is a reasoning target; a `session-part`
  text row is the message; a tool part is the visible message.
- A bare message id is not enough to select reasoning: the same id is used by
  message containers, thought groups, first content parts, and footers.
  Reasoning is selected only on positive evidence:
  - an explicit reasoning part id;
  - a clicked excerpt that occurs in exactly one reasoning part and not the
    visible message (or only in the visible message). Excerpts shorter than
    eight characters must match exactly, since containment would be too
    loose;
  - a short thought-toggle header that is unmistakable (`+ N thoughts`,
    bare `Thought`/`Thinking…`, or a titled header with a step count). A
    title-only `Thought: …` row is NOT accepted on indentation alone,
    because an indented answer can begin the same way.
- A caller-detected id-less expanded thought body is necessary but not
  sufficient: an indented answer directly below a toggle has the same shape.
  Such a click is ambiguous unless the excerpt identifies a passage, in which
  case the unique match supplies both the target and its ordinal. Structural
  context alone never selects reasoning.
- A unique excerpt match also carries the reasoning ordinal, so a message
  with several thoughts sends only the selected passage. If the excerpt
  matches several reasoning parts, or both the reasoning and the visible
  message, the click is reported as ambiguous and no summary opens. The TUI
  shows an explicit "cannot identify the exact target" message instead of
  silently choosing a target.
- If evidence is absent, the target is the visible message. An unloaded row
  stays `auto`: the server resolves a user prompt to a task digest and
  anything else to the visible message. It never falls back to reasoning
  when the message text is missing; that reports "no text to summarize"
  instead of silently swapping in private reasoning. The header then says
  `message`, not `thought`; the plugin does not claim reasoning it cannot
  establish.
- Once the server resolves an `auto` target, the TUI pins that kind and
  thought index for every verbosity regeneration, so the same dialog cannot
  switch scope while keeping its original label.

The message/reasoning prompt tells the model to summarize what the selected
passage actually says: substantive claims, decisions, concrete technical
details, errors and outcomes first; procedural intentions and meta-commentary
are dropped. It explicitly forbids inventing facts, names, numbers, outcomes
or quotations, and asks for a short honest "no substantive content" answer
when the passage is only procedural. The prompt asks the model to keep a
reasoning digest distinct from the final response, and the header labels the
target; both are best-effort model/UI behavior rather than a semantic
guarantee. Documented routing limits: formatting-dependent excerpt matching;
title-only single-step toggles are not accepted as positive evidence; an
id-less body of an unloaded message has no ordinal information and is
reported as ambiguous; and genuinely ambiguous clicks never open a summary.

Tests in `tests/` cover the host's `session-part:<messageID>:<partID>` ids,
per-type thought ordinals, content/structural/toggle routing (including
id-less thought bodies that stay ambiguous without an excerpt match, short
indented answers beginning with "Thought:", multiple-thought ordinals and
ambiguous clicks), short exact-match excerpts, unloaded user→task resolution
and `auto` never falling back to reasoning, target pinning across
regeneration, target labels under clipping, quality instructions at every
verbosity, and the real RPC request/response path with an invented messages
fixture, an isolated user config, and a fake model.

## Configuration

Configuration is read from
`$XDG_CONFIG_HOME/opencode/plugin-options/msg-summary.json` (default
`~/.config/opencode/plugin-options/msg-summary.json`). An `options.json`
placed next to the plugin is used as a fallback when that file is absent or
empty; `options.example.json` shows the shape. Registration options override
both.

| Key | Default | Meaning |
|-----|---------|---------|
| `model` | — | The single summary model as `provider/model-id` (a real model id, not a config alias). Alternatively `models: [...]` — only its first entry is used. If neither is set, the model of the session's latest assistant message is used. |
| `variant` | — | Optional configured variant of the summary model (for example `low`). A variant named by an object `model` reference wins; empty keeps the model's own setting. |
| `context` | `2` | Preceding messages quoted as reference context for the digest (`0` disables) |
| `taskCap` | `60000` | Max characters of a task turn fed to the digest |
| `sessionCap` | `60000` | Max characters of the session thread fed to a session summary |

`taskCap` and `sessionCap` are clamped to 60,000 characters; larger configured
values have no effect. `enabled: false` in the plugin registration options
disables the TUI half.
Summary generation times out after 60 seconds. On a reasoning model, set
`variant` to a low-effort variant (for example `low`) so a short summary does
not wait for the model's full reasoning effort.

Pressing `m` in the summary dialog — or triggering `alt+m Model / effort` in
the message picker footer — persists the chosen model and effort back to this
same file: `model` becomes a `provider/model-id` string and the
top-level `variant` is set to the picked variant (or removed for
`default (no effort)`). All other keys are preserved, the file is replaced
atomically, and a symlinked config path stays a symlink — its target is
rewritten, not the link itself. The server re-reads the options file on every
`summarize` call, so the new model applies to the next summary with no restart
or `/reload`. Registration options still take precedence over the file.

State: apart from the user config file above (written only when you pick a
model), nothing durable is persisted at runtime. A debug breadcrumb log
(`msg-summary.log`) and optional probe dumps
(`msg-summary-probe-<timestamp>.log`) are appended in OpenCode's temporary
directory.

## Temporary files

Logs and probe dumps use `os.tmpdir()/opencode`, matching
`opencode debug paths tmp`. This honors `TMPDIR` and otherwise uses the
platform's default temporary directory; the directory is created as needed.
No launcher is required.
