# fav-models

Open a picker over a hand-editable ladder of **real model ids and explicit
efforts**. F3 opens it at the current or last-used rung; Enter applies
the row. Esc leaves the current model unchanged except when accepting a staged
home-screen automatic opt-in. On the new-session screen,
Enter creates and opens a session with the chosen model and effort. The ladder is a plain JSON file, so it survives server restarts and
can be edited with any text editor.
Nothing is generated: changing the ladder never requires touching provider
aliases or restarting the server.

The plugin has two halves:

- `index.js` — server half: registers tools so the agent can list, validate
  and edit the ladder.
- `tui.js` — TUI half: registers `fav-models.show` and `fav-models.edit`,
  opens a custom picker, and applies the chosen row after Enter or a number key.
  The editor reorders and deletes rungs and adds models from the provider
  catalog. In a session it calls
  `client.session.switchModel({ sessionID, model: { providerID, id, variant } })`;
  on the new-session screen it creates a session with that model and opens it.

In an existing session the picker verifies that the prompt composer reflects
the chosen model before reporting success. If the session switch has not
updated the composer (for example after changing agents before sending a
prompt), the plugin repairs the composer through the TUI's native recent-model
channel: it briefly adds the target to OpenCode's model state file and
dispatches the recent-model cycle until the composer matches. After a
successful switch the chosen model is recorded at the front of the recent
list, with the same dedupe-and-cap rule as the stock model picker, so F2
(`model.cycle_recent`) continues from it instead of jumping to the first
entry. If the composer still does not change, it warns and leaves the ladder
cursor alone; send a prompt in the selected agent, then use F3 again. The
server may already have recorded the requested model; check the composer
before sending your next prompt.

Choosing a rung in an existing session disables automatic switching first and
is blocked if the disable cannot be confirmed. Opening the menu itself does not
change the session control, so its status and enable actions always see the
real state. On the home screen `a` stages the opt-in and applies it to the
session the menu creates; it never touches another session. Reload both halves
after updating; a disconnected or outdated server can make the menu's
automatic-switching actions unavailable until it is reachable and reloaded.

## Automatic model switching (opt-in)

Automatic switching is off by default and independent for each session
(including child sessions). An opt-in is stored in the plugin's durable
storage, so it survives a TUI or server restart for up to seven days; the switch
budget and cooldown are restored too. New sessions still start off, and a manual
model selection removes the opt-in. In an open session, press F3 and press `a`
to enable automatic switching, then explicitly select the allowed labeled
rungs; press `a` again to disable it. Empty or duplicate labels cannot be
enabled. Enabling starts on the first selected rung in ladder order, including
its effort, and verifies the composer in an open session. The initial selection
does not consume the switch limit or start a cooldown. Later the agent may
switch among the selected candidates. The menu header shows the current on/off state, usage and cooldown.
While enabled, candidate rungs use the theme's accent color and a dot (the
focused row keeps the selection color); while disabled, they are not highlighted.
When re-enabling, the previous candidates are preselected and can be changed.
Choices are remembered per session across restarts, even after the opt-in
expires; removed, ambiguous, or identity-changed ladder entries are not
preselected.
Number keys select ladder rungs only.

The same `a` toggle is available on the new-session (home) screen, where there
is no session yet. Pick the candidates, then either choose a rung or press Esc.
In both cases the plugin starts with the first selected candidate in ladder
order, even if a different rung was highlighted or chosen, creates an empty session,
enables automatic switching for exactly those candidates, and only then opens
it, so the first prompt uses the opted-in session. Esc leaves the ladder cursor
and recent-model list untouched. Pressing `a` again before closing the menu
turns the staged opt-in back off; Esc then creates nothing. Candidates are
remembered for the next new session in the same TUI run, but the opt-in is
consumed once: every new session still requires explicitly pressing `a`.
The header says "for the new session" while the choice is staged. Cancelling
candidate selection or closing F3 without enabling creates nothing.

Every F3-created session preserves the home-screen draft, whether automatic
switching is on or off. The handoff uses OpenCode's native prompt stash to
carry the full draft (text, pasted content, and attachment/mention metadata),
then restores it and the cursor once the new composer is ready. It does not
send the prompt. A failed navigation restores the home draft; if the target
composer cannot be restored safely, a warning tells you to recover the draft
with **Stash pop**, rather than discarding it or overwriting another draft.
If an enable attempt cannot be confirmed, the plugin tries to disable the
session and reports either that switching is off or that it may still be
enabled and how to check. A rung choice disables automatic switching first and
is blocked if that cannot be confirmed.

The agent's `fav_models_switch` tool uses the distinct `fav-models-switch`
permission. Only the selected labels and their snapshotted provider, model and
variant identities are allowed; after ladder identity edits, re-enable to accept
the new identities. Switches do not move the ladder cursor. A manual model
selection disables automatic switching, except that an external selection of
the same model as the last or pending target is indistinguishable.

While enabled, every context build adds a history-aware routing policy and the
allowed candidates. Before substantive work on a new or resumed task, the agent
must assess the active task using the available conversation, summaries, tool
results and user corrections, not just the latest message. A short "Go ahead"
inherits the difficulty of the approved work. The policy prefers the cheapest
permitted model likely to finish reliably, encourages escalation for difficult
reasoning or a flawed approach, and requires reassessment after two substantive
failed attempts at the same problem. Verification, progress and user feedback
are quality signals; confidence and isolated environment errors are not.

The agent also considers cheaper models once the difficult decisions are settled,
and reassesses at task boundaries or material setbacks rather than every tool
call. It must avoid same-model demonstration switches and evidence-free churn,
give a concise reason when switching, and otherwise keep the assessment silent.
This uses the conversation already in context: the plugin does not duplicate the
transcript, independently score answers, or run an extra evaluator model.
Routing remains model-driven rather than guaranteed by an enforced classifier.

By default there is no switch limit and no cooldown. To enable either optional
throttle, set a positive integer `switchLimit` (successful switches per opt-in)
and/or a non-negative integer `switchCooldownMs` (milliseconds) in the plugin's
`options`. Omit `switchLimit` for unlimited switches and use `0` or omit
`switchCooldownMs` for no cooldown. For example:

```jsonc
{ "plugins": [{ "package": "/path/to/fav-models", "options": {
  "switchLimit": 3, "switchCooldownMs": 60000
} }] }
```

The result's `from` is the last automatic switch target, not necessarily the
actual current model. The session API accepting a switch is **not proof** of
the next provider call or the TUI composer behavior.

## Install

Place (or symlink) this directory inside your OpenCode plugins directory, for
example:

```
~/.config/opencode/plugins/fav-models/
```

The plugin is loaded from `package.json` (`main` for the server half and the
`./tui` export for the TUI half). Reload the TUI (`/reload`) or restart
OpenCode after installing or updating it.

## The ladder file

Location:

1. `$FAV_MODELS_LADDER` — a full path to a ladder file (`~` is expanded).
2. `$XDG_CONFIG_HOME/opencode/fav-models/ladder.json`, when
   `$XDG_CONFIG_HOME` is set.
3. `~/.config/opencode/fav-models/ladder.json` otherwise.

When the user file does not exist yet, a `ladder.json` placed next to the
plugin is read as a fallback (the plugin ships only `ladder.example.json`, not
that file). If it is absent too, the built-in ladder is empty; F3 still opens
an empty picker there, and `e` opens the ladder editor so rows can be added
without writing the file by hand.

Writes always go to the user path (1–3), never to the plugin-adjacent
fallback, and are atomic (temp file + rename). The file is re-read whenever the
picker opens, so hand edits take effect immediately.

### Schema

```json
{
  "version": 1,
  "cursor": 0,
  "entries": [
    {
      "label": "mid",
      "providerID": "acme",
      "modelID": "model-mid-2026-01-01",
      "variant": "medium",
      "note": "vision · pdf · cost $0.42 · IQ 41"
    }
  ]
}
```

- `label` — optional display name.
- `providerID` — required. The provider that serves the model.
- `modelID` — required. The **real** model id sent to the provider. `id` is
  accepted as an alias when hand-editing.
- `variant` — optional effort/variant (`low`, `medium`, `high`, `xhigh`,
  `max`, …). Omit it to use the model default. The exact set is provider
  specific.
- `note` — optional short reminder shown at the right end of the picker row.
  Use it for the model's input abilities followed by cost and intelligence, for
  example `vision · pdf · cost $0.42 · IQ 41`. Ability tokens come from the
  provider's input modalities (`vision` for images, `pdf`, `audio`, `video`);
  `text-only` means no non-text input. The `pick_LLMs` skill keeps this
  convention when it refreshes the ladder. Whitespace is collapsed to one line;
  an empty value removes the note.
- `cursor` — the row last applied by the plugin. It is updated after a
  successful switch and is only a hint; a missing or out-of-range value is
  clamped.

A missing or unparseable file yields the seed ladder. Invalid rows (no
provider or no model id) are dropped. See `ladder.example.json` for a
template.

## Key bindings

Add this to `~/.config/opencode/cli.json`:

```json
{
  "keybinds": {
    "model.cycle_favorite": "none",
    "model.cycle_favorite_reverse": "none"
  }
}
```

The plugin binds F3 itself from its keymap layer, so it does not need
entries in `cli.json`. Disabling the two native favourite-cycle commands
avoids a double action on the same keys. The commands are also available from
the command palette.

## Commands

| Command | Description |
| --- | --- |
| `fav-models.show` | Open the picker with the current or last-used rung highlighted. |
| `fav-models.edit` | Open the ladder editor (also `e` inside the F3 picker). |

Behaviour:

- The picker lists every rung in ladder order with a number on the left.
  Press `1`–`9` to apply rows 1–9, or `0` for row 10; the number moves the
  highlight to that row and submits it in one keystroke. For more than ten
  rungs, use the arrow keys and Enter. The wide `/btw`-style dialog has no
  search field; notes are right-aligned in muted text. The selected row is
  painted as one full-width accent band, so its title and note read together.
  Esc or F3 normally closes the picker without changing the model. The staged
  home-screen automatic opt-in is the exception described above.
- Selecting automatic switching applies the first allowed model; otherwise a
  row is applied only after Enter or a number key.
- The current model is read from the prompt selection, with the session record
  as a fallback. Matching prefers an exact provider + model + variant row, then
  a provider + model row (the persisted cursor breaks ties between rows that
  share a model at different efforts).
- If the current model is not in the ladder, the picker opens at the last-used
  row, using the persisted cursor when no recent selection is remembered.
- In a session, Enter changes the model immediately. On the new-session
  (home) screen there is no session to switch yet, so Enter creates one with
  the chosen model and effort, opens it, and applies the same model again the
  way the native new-session flow does. A home-screen automatic opt-in instead
  starts the first allowed rung. The unsent draft is carried to the session.
- On any other screen (for example a plugin screen), a warning toast is shown.
- A successful application updates `cursor` in the ladder file. The model
  switch is what matters; a failed cursor write is ignored.
- The plugin remembers the row it just applied, so a prompt selection that has
  not caught up with the last switch does not change the picker's starting
  point. A manual model change becomes the new starting point.
- The model id is sent as-is. A provider may accept an id that is missing from
  the local model catalog; in that case the switch works but the UI may not
  have display metadata (name, cost, context window) until the catalog is
  refreshed.

### Editing the ladder

Press `e` in the F3 picker, or run `fav-models.edit` from the command palette,
to open the ladder editor. Every change is written to the ladder file
immediately and the picker re-reads it on the next open.

- `↑`/`↓` moves the highlight; `shift+↑`/`shift+↓` moves the highlighted rung
  up or down one position.
- `d` arms deletion of the highlighted rung and shows the row it will delete;
  press `d` again to delete it. Any other key cancels the arm.
- `n` edits the highlighted rung in a two-field dialog: the name shown on the
  left and the text shown on the right, both prefilled with their current
  values. `tab`/`shift+tab` switch fields, `enter` saves both and `esc`
  cancels. The catalog seeds the right-hand text from the model's known
  properties, but both fields are ordinary free text: anything can replace
  them, and submitting an empty value removes that field.
- `a` opens the full provider model catalog in the widest dialog. Each row
  keeps the model name on the left and shows its provider/model id, context
  window, cost and input abilities right-aligned in a separate column, so the
  metadata does not wrap under the name. Type to filter by model name,
  provider, model id, metadata or effort variant. Pick a model; when it has
  named variants, pick an effort next (or `default (no effort)`). The new rung is appended, the ladder
  cursor moves to it, and the editor reopens with it highlighted. Cancelling
  either dialog returns to the editor unchanged.
- `enter` or `esc` closes the editor.

## Agent tools

The server half registers:

| Tool | Purpose |
| --- | --- |
| `fav_models_list` | List rows, with `current` marking the cursor. |
| `fav_models_add` | Append a row (including its optional `note`), or insert it at a zero-based `index`. |
| `fav_models_remove` | Remove a row by `index` or by `label`/model id. |
| `fav_models_set` | Update a row's `label`, `providerID`, `modelID`, `variant` or `note`. |
| `fav_models_check` | Report duplicate labels and exact duplicate rows. |
| `fav_models_switch` | Request a session-scoped switch to an allowed rung. |

Ladder tools use the `fav-models` permission; switching uses the separate
`fav-models-switch` permission. All use `codemode: true`.
They never contact a provider, so they cannot tell you whether a model id is
currently served — only whether the file is internally consistent.

## Troubleshooting

- **Nothing happens on F3** — confirm the TUI was reloaded after the change
  and check for conflicting keybindings. Some terminals reserve F3;
  try another key to isolate the cause.
- **The picker opens but the model does not change** — press the row's number,
  or move with the arrow keys and press Enter. Esc is a cancel: it closes the
  picker and leaves the current model untouched.
  If you enabled automatic switching on Home, Esc opens the prepared session
  with the first selected candidate and your draft; it does not discard the opt-in.
- **“open a session first”** — the picker applies on a session or on the
  new-session (home) screen. Open or create one.
- **The picker opens with no rows** — the ladder is empty (or every rung was
  removed). Press `e` to open the ladder editor and add rows with `a`, or use
  `fav_models_add`, or put rows back in `ladder.json`.
- **Switch fails with a provider error** — the row's `providerID`/`modelID` is
  not accepted by the provider. `fav_models_check` only validates the file,
  not the provider catalog.

## Tests

```bash
npm test        # node --test tests/*.test.mjs
npm run typecheck
```

The tests cover normalization (including note whitespace), path resolution,
read/write precedence, cursor stepping, duplicate/variant matching, picker
starting rows, labels and right-hand notes, the full-row selected band,
number-key actions, new-session creation and navigation on the home screen,
the stale-composer repair through the recent-model channel, recording the
chosen model in the recent list (dedupe and cap) and the variant-only
fast path, the ladder editor's reorder/delete/add flow, catalog filtering,
metadata, label generation and effort choices, and the add/remove/update
operations, plus a load probe of the server half.

Real-TUI and home-screen regressions cover enabling before navigation, opt-in consumption,
manual and automatic draft handoff, pasted/attachment metadata, cursor
preservation, delayed mounts, cancellation, and safe failure recovery.
`python3 tests/runtime-pty.py /absolute/path/to/raw-v2-binary` also exercises
manual model selection and both automatic home-screen paths in an isolated
real TUI. Set `TMPDIR` to an approved scratch directory. It uses only invented
local models and never submits a prompt or contacts a real provider.

## Files

| File | Purpose |
| --- | --- |
| `index.js` | Server half and tool registration. |
| `tui.js` | TUI registration: commands and key bindings. |
| `control.js` | Session-scoped server control and shared RPC definition. |
| `command.js` | Picker command: read ladder, open dialog, switch in a session or create and open a new one. |
| `draft.js` | Transfer the complete home draft through native stash/restore, with safe failure recovery. |
| `picker.js` | Pure picker helpers: starting row, dialog options and number-key actions. |
| `dialog.js` | Wide themed picker with scoped keyboard and mouse controls. |
| `ladder-editor.js` | Ladder editor dialog: reorder, delete, edit a rung's name/note (`n`) and the `a` add seam. |
| `rung.js` | Two-field dialog that edits a rung's left-hand name and right-hand text. |
| `catalog.js` | Pure catalog helpers: rows, search, effort choices and ladder entries. |
| `ladder-store.js` | File format, precedence, atomic writes and ladder operations. |
| `ladder.example.json` | Template for the user's ladder file. |
| `tests/` | Unit, load, and isolated real-TUI tests. |
