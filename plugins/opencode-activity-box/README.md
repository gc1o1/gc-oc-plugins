# opencode-activity-box

CLI plugin for the native OpenCode V2 TUI: a compact, clickable **activity
list** pinned in the sidebar and **full-screen viewers** for any command,
thought, or tool call — the activity-box idea from a companion TUI
project, brought inside the native TUI.

## What it does

- **Sidebar activity list** (placed after `sidebar.content`, i.e. right under
  the other sidebar plugin widgets, not pinned to the very bottom):
  - **Title row** — `Activity (n/m)`: the shown task's number out of the
    session's tasks, so it ticks along as you page. The title is left-aligned
    and opens the full-screen viewer at the latest action of the latest task,
    just like `<leader>v` or the `/activity` slash command; `< > >>` navigation
    sits at the right edge.
  - **Current task** — the prompt naming the task (first line of the latest
    user prompt), set in the theme's purple (the same hue the host paints
    agent names with, `hue.purple[300]`, so it follows the theme).
  - **Glyph field** — the shown task only: a packed field of single-cell
    glyphs, one per item in execution order (oldest first), folding across
    lines: `@` thought, `»` agent reply, `>` shell command, `Δ` file edit,
    `*` todo write, and per-tool symbols for other tools (nothing hides
    until the icons fill 3 rows; `…` marks older ones beyond that — it
    takes one glyph cell, so one fewer glyph shows and the field never
    spills into an extra row). Successful tools carry their own symbol —
    `Δ` for file edits, otherwise normally the tool's first letter (`r`
    read, `g` grep, `o` glob, `f` webfetch, `s` websearch, `k` skill, `x`
    execute, `?` question, …); shell calls show `>`. An orange `:` marks where
    a model request's batch of actions starts (one request = one model
    call, and it may run several actions): hovering the marker reads
    `req 32` — the request's number since the session start — and a press
    opens the request card (below). The viewer's `o` menu can remap every
    one of those glyphs (one cell each), switch the background tile between
    duration, request cost and off, pick the shading ramp, and set a
    foreground/background pair per action; a foreground paints in every
    mode, while a background paints only when the tile shading is off. The
    choice is shared with the full-screen strip and survives a restart. The
    `:` marker is the `request` colour category, configurable like any other
    action.
  - **Duration heat** — glyphs are color-coded by how long the action took:
    every finished action — tools and agent replies alike — paints its
    glyph's background tile on a heat ramp relative to the actions shown —
    the longer it ran the hotter its tile, since slow is the badness — a
    faint tint (fading toward the panel) for the quickest up to the hottest
    color its symbol survives for the slowest, so the field reads as a
    per-task "where did the time go" map. The default ramp is
    `black→red`; the `o` menu can switch it to `blue→red`, `black→yellow`,
    `black→white`, `green→yellow`, `navy→cyan` or `purple→orange`, and one
    ramp setting colors both the duration and the request-cost shading. A
    symbol uses its configured per-action foreground — or its failure/running
    status foreground — in every mode; unset symbols paint their category's
    concrete palette default: `orange` for `:` request markers, `white` for
    `»` replies, `red` for `?` questions and `X` failures, `yellow` for `…`
    in-flight calls and green for successes and every other action (none of
    those first four take a tile). On a tile, heat and symbol compete and the TILE
    yields: the ramp is capped at whatever its ink reads against (WCAG
    4.5:1) instead of washing the glyph toward white or black, so the glyph
    colour never changes. An explicit foreground outranks that cap: if the
    chosen colour is too dark for any shade of the ramp, the glyph still
    keeps the user's colour (and may be hard to read) — the plugin never
    silently substitutes a different one. The `X`/`…`
    status decorations are configurable (`failure`/`running` in the display
    options), and the paint follows the configured glyph, so a remapped
    failure stays red and a remapped in-flight glyph stays yellow. The
    viewer's
    action strip uses the same ramp, so an action generally wears the same
    tile in both places; because the sidebar computes heat from its visible
    glyph window, a task longer than that window can shift the scale. The
    viewer's `o` menu can replace this ramp with the request-cost ramp (all
    actions of one request share that request's charge, log-spaced between
    the cheapest and costliest known charge among the glyphs drawn — the
    sidebar's visible window, the viewer's whole run — and unknown or zero
    charges draw no tile) or turn tiles off entirely; with the background
    off, the menu's per-action `bg` colors apply as well (foregrounds apply
    in every mode; unset actions paint their category's concrete default
    colour, the same token the menu shows).
  - **Detail row** — when no glyph is hovered, the first row shows the request
    count (`12:`) followed by action glyph counts (`3@ 2>`, etc.), most
    frequent first (ties in first-seen order). Counts cover the whole task,
    including glyphs outside the visible window. Request markers are counted
    only in `12:`. If needed, spaces are removed, then the row is cropped on
    the right. The second row shows recorded cost, wall-clock duration and
    completion time (`1.2¢ · 3m05s · 09:12:34`). Like glyph
    hover timing, the time is the end time; a running task shows `…` instead.
    Duration runs
    from the prompt to the last recorded completion, or updates every second
    with a `*` while the latest task is running. Requests without visible
    glyphs count too; `+` marks a partial total when some request costs are
    missing. The date follows on the same row when the completion falls on a
    different local day; narrow widths can truncate it. Missing cost or duration shows `?`, and a missing completion shows
    `--:--:--`. Hovering a glyph previews a brief description in the
    bottom detail row, followed by the action's age: the action's kind or
    tool plus its salient object. Thoughts report their size instead of
    their text (`@ thought: 123 char`); replies and commands keep a one-line
    preview (`» reply: <first line>`, `> command: ls -la`); tools name what
    they acted on (`r read foo.mjs`, `Δ edit tui.tsx`, `grep hover`,
    `x execute canvas_draw`, `k skill paint-canvas`); a task/subagent glyph
    names only the subagent it ran, never its prompt or description
    (`t doer`, `t reviewer`); a request marker's `:`
    is just `req N`.
    Below it sits a timing row ordered like the task summary: a request
    marker's bare charge, duration, then completion time (`1.2¢ · 4.2s · 14:02:35`);
    individual actions omit the charge. In flight, it shows `12s* · …`.
    A `≈` on the duration (`≈4.2s`) marks a reconstructed window — see **Timing
    windows** below. A completion from an earlier local day carries its date
    too (`4.2s · 14:02:35 2026-11-05`), so a multi-day session never shows an
    ambiguous bare clock time. The full start → end span is still shown in the
    full-screen viewer's header.
  - **Task navigation** — the title row's `<`/`>` icons page the main
    conversation to the previous/next user prompt and pin the panel to that
    task's activity; landing on the newest prompt engages follow mode
    automatically, like `>>` (which also jumps the conversation to the very
    end). `>>` (lit while pinned) jumps back to — and sticks with — the
    latest prompt. Ctrl+PgUp/Ctrl+PgDn (or Alt+PgUp/Alt+PgDn) run the same
    `<`/`>` actions and Ctrl+End is the `>>` twin (unpin + jump to the very
    end + follow the latest task) while the plugin is active (a global
    keymap layer, priority 100, owns those keys — it outranks the native
    `session.message.user.previous/next` keybinds that `cli.json` maps to
    the same keys, which otherwise race the wrapper and leave the sidebar
    behind the conversation). Navigation is **absolute and self-healing**:
    each press anchors the host at its last user prompt and steps back to
    the target task's prompt, so the sidebar and the conversation land on
    the same task by construction — after any drift (scrolling, `>>`,
    alt+End, `/timeline` jumps) the next press snaps the conversation back
    to the task the sidebar shows, and a press off either end resyncs the
    two views instead of doing nothing. (The host shows the sidebar only
    where `session.sidebar` permits — with `auto`, on wide-enough
    terminals.)
- **Full-screen viewer** (`session.panel` slot, opened fullscreen):
  - **Request card** — what a `:` request marker opens (instead of one of
    its actions): the request's full prompt (the whole turn's prompt text,
    not the 60-char summary), an LLM gist of the request — what was asked,
    what this request did, and what came out of its actions (distilled by
    the plugin's aux model from brief excerpts of each action's input and
    output, plus its errors and diff stats; arriving async and slotting in
    right after the prompt section when ready; one distill per request batch,
    cached on
    disk by content — re-opens and reloads are free, a request first viewed
    mid-run re-distills once when it completes, and failures show a note
    row instead of a gist), a metadata
    line (`req 32 · acme/model-a · turn 5 · 4 actions
    (1 command, 3 tools) · 8.3s`) — the model is shown as a
    `provider/model` segment after `req N` when the message carries it —
    with `≈` for reconstructed windows and `running` while the batch is in
    flight, and the request's action list (one line per action). `←`/`→`
    walk the viewer's stream one stop at a time — actions and request cards
    alike — moving the yellow mark along the strip at once and putting the
    screen on the marked stop half a second after the walk stops: hold a
    key and the mark skips several glyphs while the screen holds still (no
    flickering through every stop), settling on the last one. `p`/`n` show
    their stop at once instead. The card sits exactly where its marker sits
    in the strip: one step left lands on the action before the request, one
    step right on the request's first action.
  - **Action panel** — the rightmost part of the viewer holds the entire
    session's action sequence, oldest first, packed exactly as many glyphs per
    row as the sidebar field holds (its measured row width, so a panel row
    mirrors a sidebar row column for column; capped on small terminals so the
    body keeps a usable width). Scroll it independently with the mouse wheel
    or its vertical scrollbar; the selected glyph is brought into
    view on keyboard navigation. Glyphs retain the sidebar's colors and duration
    heat, and the selected stop is highlighted yellow. `←`/`→` walk actions
    and request markers one stop at a time; Ctrl+`←`/`→` (or Ctrl+`↑`/`↓`)
    hop one whole panel row — the cell directly above/below the mark, so the
    mark keeps its column — landing on a request card when the row lands on
    its `:` marker, and on the first/last stop when no whole row is left.
    Clicking a
    glyph opens it. A muted ` | ` separates tasks; orange `:` markers open
    request cards and show request timing and cost on hover. The scrollbar
    appears only when the run exceeds the panel height. The glyphs, the ` | `
    separators, the `│` body separator and the scrollbar are excluded from
    mouse text selection, so selecting or copying body text never drags panel
    chrome into the selection.
  - **Header** — the **task** (`#N · <prompt>`), then the activity's
    identity (`<icon> <brief description>  [status]`), using the same
    description as the sidebar's hover row (above). The identity row ends
    with the action's age, timing and owned cost — when it started and
    completed, how long it took, and the recorded total of the task it
    belongs to (`3m ago 14:02:31 → 14:02:35 (4.2s) task cost 1.2¢`) — in
    gray at the row's end. A `task`/`subagent` action whose tool result
    recorded a child session shows that particular sub-agent's recorded
    total instead (`… 14:02:31 → 14:02:35 (4.2s) subagent cost 0.4¢`); the
    owning task's `task cost` is the fallback when no child total is
    available. Request cards show their own `request cost` instead (below),
    and an unknown total adds nothing.
    An action from an earlier local day dates its start time
    (`4d ago 2026-11-05 14:02:31 → 14:02:35 (4.2s) task cost 1.2¢`); a span
    that crosses midnight dates its end too.
  - **Body** — the item's text (`thinking:`, `command:`, `input:`, `error:`,
    `output:`, `metadata:` sections). A `task`/`subagent` call renders its
    input as `key: value` fields in the `input:` section, with the long-form
    text (always the `prompt`) in its own `prompt:` section, so its real line
    breaks survive instead of collapsing into JSON escapes; other tools show
    the input as JSON. Sections are color-coded (per-section
    label and body colors, error text in red) for readability; result
    sections (`output:`, `error:`) and `metadata:` open with a full-width
    `───` rule separating them from the section above (a matching rule
    divides the header from the content). Absolute, home, and
    project-relative file paths appearing in the text are clickable and
    open that file in the editor (relative ones resolve against the
    session's directory) — the same external-editor session as `e` below,
    so the same terminal handshake applies. Markdown tables (runs of `|`
    rows in `thinking:`,
    `output:`, and the other body sections) render as tables: columns
    space-aligned, and when the table is wider than the view its columns
    shrink and cell contents wrap across physical lines (the widest wrapped
    column truncates with `…`); each table is followed by a clickable `[cp]`
    button that copies the full aligned table to the clipboard (OSC 52, with
    the tmux/screen passthrough wrapper) and reports the result in the
    status row. The body text is shown as written — the only markdown
    touches are the table alignment and the `[cp]` buttons. Fenced code
    blocks (triple-backquote / `~~~` runs) therefore render WITH their fence
    lines (a `|` table inside a block is never table-split); a closed block
    carries a clickable `[cp]` chip on the same row as its closing fence
    (`` ``` [cp] ``), and an unterminated block keeps a separate `[cp]` row
    after the content; when the chip would overflow the body width, or its
    fence row falls past the row cap, that separate `[cp]` row is used
    instead. Either way the control copies the block's content without the
    fence lines. The `[cp]` controls are keyboard-reachable too: Tab /
    Shift+Tab mark the next/previous one (table button or code-block chip)
    and scroll it into view, a click marks one as well, and Enter / Space
    copy the marked payload through the same path as a click. Enormous
    texts — MBs of base64 image
    data and the like — are truncated with a visible note (at most 200k
    characters and 5000 rows per section), and only the visible rows are ever
    rendered, so the viewer always opens and scrolls instantly even on giant
    payloads.
  - **Status row** — a keyboard-only row (item/line counters + key hints —
    no clickable buttons) pinned to the bottom. Scroll the text with the
    mouse wheel, `↑/↓`, `PgUp/PgDn`, or `Home/End`; `←`/`→` walk to the
    previous (older) / next (newer) stop in the stream — an activity item
    or a `:` request card — moving the yellow mark at once and switching to
    the marked stop half a second after the walk stops (so a held key skips
    several stops at once), while `p`/`n` switch at once; Ctrl+`←`/`→` (or
    Ctrl+`↑`/`↓`) hop one panel row of the action strip (the cell directly
    above/below the mark, or the first/last stop), Tab/Shift+Tab mark the
    next/previous `[cp]` control (table button or code-block chip) and
    Enter/Space copy the marked payload, `d` opens the native diff viewer,
    `b` toggles raw/pretty commands, `s` opens the item summary card (see
    **Activity summary (`s`)** below), `e` opens the
    whole view in `$VISUAL`/`$EDITOR`, `o` opens the display options menu,
    `m` chooses the model and effort for the beautify/gist aux jobs (see
    **Activity model & effort (`m`)** below), and `Esc` closes. The row leads with
    `Esc closes · o options` before the scrolling hints, so a narrow terminal
    keeps the way out and the display menu visible; `· m model · s summary`
    hints are appended at the row's end and are clipped by the existing
    truncation on a narrow terminal. `Tab/Enter copy` appears only when the
    current view actually has a `[cp]` control the Tab walk can reach (the
    native diff widget renders none); pressing Enter/Space with controls
    present but none marked shows `Tab focuses a [cp] button` in the same
    transient notice slot as copy outcomes, instead of doing nothing.
    Clicking the text
    focuses the panel so keys route here. The external editor takes over
    the TUI's terminal: its renderer suspension and resumption are awaited
    around it (one editor session at a time, so a second click cannot
    start another one) and exiting the editor repaints the viewer.
  - **Display options (`o`)** — a compact keyboard menu over the body; the
    action strip stays visible beside it, so every change previews live in
    the place it applies. `↑`/`↓` move between rows, `←`/`→` change the
    selected value (on a colour row they move the highlight along that row's
    swatch strip), Enter sets/applies it (or opens a one-line prompt on a
    glyph/color row), `r` resets everything to the defaults, and `o` or `Esc`
    closes (reopening starts at the first row). Mouse: clicking a colour
    block in any row applies that colour to that row immediately, through the
    same live-preview and save path as the keyboard; the click never changes
    which row is selected. Rows:
    `Glyph background` (`off`, `time` — the duration heat above — or
    `cost`), `Shading ramp` (the palette that paints both shaded modes;
    `←`/`→` cycle `black→red` (default), `blue→red`, `black→yellow`,
    `black→white`, `green→yellow`, `navy→cyan` and `purple→orange`; the row
    is greyed and inert while the background is `off`), `Action glyphs` —
    one row per action kind: Shell `>`, Thought `@`, Reply `»`,
    Read `r`, Edit `Δ`, Todo `*`, Grep `g`, Glob `o`, Webfetch `f`,
    Websearch `s`, Skill `k`, Task/subagent `t`, Question `?`, Execute `x`,
    Compress `c`, Request marker `:` — `Status glyphs` — the `Failure` and
    `Running` rows — `Foreground colours` — an
    `All foregrounds` row first, then one `fg` row per action kind, in the
    same order; these rows stay usable in every mode, because a foreground
    paints on the ramp tile too — `Background colours` — an
    `All backgrounds` row first, then one `bg` row per action kind, in the
    same order; those rows are greyed and inert while `time`/`cost` shading
    is on, because a background paints only with the background off — and
    `Reset all to defaults`. On a
    glyph row, `←`/`→`
    cycle a small palette and Enter opens a one-line prompt for any other
    character; input is normalized to one terminal cell (longer text keeps
    its first cell; a character measuring two cells — CJK, emoji-presentation
    or another East-Asian-wide code point — is rejected, as are astral,
    combining and control characters, and the current glyph stays). On a
    color row the single cycling value is replaced by a swatch strip: one
    coloured `■` block per palette colour (`red`, `green`, `yellow`, `blue`,
    `magenta`, `cyan`, `white`, `black`, `gray`, `orange`, `purple`), then `…`
    for a custom value. Every row resolves to a concrete colour: when the
    config has no value for that slot it resolves to the category default —
    `red` for questions and failures, `yellow` for running calls, `white` for
    replies, `orange` for `:` request markers and `green` for every other
    action — and that block is selected,
    with the colour's name after the strip rather than a placeholder. The
    highlighted block is bracketed and washed in the selection gray;
    `←`/`→` move that highlight (clamped at both ends) and Enter applies it
    as an explicit colour, while Enter on the already-stored block or on `…`
    opens the prompt for any other named color or a `#rgb`/`#rrggbb` value
    (an empty or unparseable answer is rejected and keeps the current
    colour). The stored colour's name (or hex) follows the strip where the
    row is wide enough; narrow rows scroll the strip around the highlight and
    mark a clipped side with `‹`/`›` instead of overflowing. Picking a block
    stores that literal token; `r` resets the display and every row returns
    to its category default. The keyboard highlight
    belongs to the row under the cursor only: every other strip stays on its
    own colour (and its own scroll window), so a pick on one row never
    brackets, recolours or scrolls any other row's strip. Each `■` always
    paints the palette colour it stands for, never the row's current value.
    The two bulk rows change a whole channel at once: a pick on
    `All foregrounds` (or `All backgrounds`) stores that literal colour for
    every action kind and both status decorations (`failure`, `running`),
    overriding earlier per-row choices; later per-row picks still override
    individual categories. A bulk row names a colour and selects its block
    only when every category currently paints the same colour (`gray` and
    `grey` count as equal, and the row names the strip block with that
    paint); otherwise it reads `mixed` and selects no block, and its strip
    still takes `←`/`→`, Enter and clicks, applying the highlighted block to
    every category. For backgrounds only explicitly stored colours count: a
    row with nothing set — or with any category left unset — reads `mixed`,
    even though each per-category row still shows its display default. The
    backgrounds bulk row is inert while shading is on, exactly like every
    other `bg` row. Clicking a
    block applies it to that row even when the row is not the keyboard
    cursor.
    Foregrounds paint in every mode (on a tile they are the glyph's ink,
    and the tile yields to them; an explicit colour is never substituted).
    Backgrounds paint only while the background is `off`; both slots are
    kept (and still validated) while `time`/`cost` shading is active, so
    switching back to `off` restores a saved background. Every
    change is written atomically to the plugin's user options file, so both
    glyph fields and the sidebar pick it up immediately and the setting
    survives a TUI restart.
- **Edit diffs**: `Δ` items present the action the way the native TUI shows
  edits inline — a `← Edit <path>` header followed by the unified diff of
  exactly this edit: line-number gutter, ` +` / ` -` signs, added rows
  tinted green, removed rows red, `@@` separators between hunks (rebuilt
  from the edit's before/after strings when the tool state carries no patch
  — multiedit entries become `@@ edit N` hunks, writes show as pure
  additions). The `d` key still opens **OpenCode's own diff viewer** (the
  `/diff` command) for the session as an
  optional extra; the built-in viewer has no deep link to a single tool
  call, so its scope picker (branch / committed / working / last turn)
  applies. The hand-off closes this viewer first and opens the host one on
  the next tick — stacking the two full-screen diff UIs exhausted opentui's
  native text buffers and froze the TUI (2026-10-20), so the viewer's rows
  are released before the host viewer mounts. Patches over 200k characters
  skip the native `<diff>` widget and fall back to the wrapped edit rows
  for the same reason.
- **Beautified commands** (like the companion TUI's bash view): shell
  commands that are multi-line or over 100 chars (and under 20k — enormous
  data-blob commands, e.g. base64 heredocs, stay raw) are re-sent to the beautify
  model, which reformats them with consistent indentation and brief
  comments (semantics preserved exactly); the viewer's `command:` section
  swaps to the beautified text when it lands (raw shown meanwhile); the `b`
  key toggles between raw and pretty. The
  request demands exactly one reformatted listing back — no questions, no
  prose, no fences — and a prose reply (e.g. a clarifying question) is
  treated as a failed beautify and degrades to the raw view instead of being
  shown as a command. The
  request goes out through the plugin's own direct-model client
  (`src/llm.mjs`, a self-contained port of the companion TUI's direct stack
  — house rule: every plugin stands alone, no cross-plugin imports). The
  model is pinned through the plugin config:
  `$XDG_CONFIG_HOME/opencode/plugin-options/opencode-activity-box.json`
  (default `~/.config/opencode/plugin-options/opencode-activity-box.json`),
  with an `options.json` next to the plugin root as a fallback
  (`{"model": "provider/model-id"}`; see `options.example.json`). The
  viewer's `m` key picks this model and its effort without editing the file
  by hand (see **Activity model & effort (`m`)** below); a chosen effort is
  stored as an omp-style `:effort` suffix on the same `model` string
  (`"provider/model-id:high"`) and rides in the request's reasoning field.
  Explicit registration options win, `ACTIVITY_BEAUTIFY_MODEL` is a debug
  fallback when no file pin exists, and unpinned falls back to the server
  default model. No output-token cap
  is sent (a reasoning model spends a capped budget on hidden thinking and
  returns nothing). Results are cached per command for the TUI run. Command
  text (raw or beautified) is syntax-colored with the plugin's own shell
  palette (a port of the companion TUI's): keyword purple, command accent,
  string green, comment gray, variable cyan, operator yellow. Code embedded
  in the command is colored in its own language (Python, JSON, JavaScript,
  SQL) with the same palette: heredoc bodies (`python3 - <<EOF … EOF`) and
  `python -c` / `node -e` / `bash -c` string payloads, recognized from the
  heredoc tag, an interpreter word, or the body itself. Tool outputs
  render as the terminal showed
  them: text payloads are unwrapped (no JSON quoting) and their ANSI colors
  are kept.
- **Activity model & effort (`m`)** — from the full-screen viewer, `m` opens a
  two-step picker for the small model behind the beautify and gist aux jobs:
  first the model (the host's enabled catalog, filterable, with the current
  pin pre-highlighted), then its reasoning-effort variant (the model's named
  variants plus `default (no effort)`). The choice is persisted to the same
  plugin config as a single `model` string in `provider/model` form, with an
  omp-style `:effort` suffix when a non-default variant is chosen
  (`"provider/model-id:high"`) — there is no separate `effort`/`variant` key,
  and the suffix is honored as the request's reasoning effort. The write keeps
  every other key in the file and is atomic, symlink-following and
  mode-preserving (like the `o` menu). Both jobs read the pin fresh on every
  request, so the new model and effort apply to the **next** beautify/gist job
  without a TUI reload or any manual JSON editing; a toast confirms the pick
  and an error toast reports a failed model lookup or write. `Esc` cancels
  either step and leaves the current pin untouched, and the picker cannot open
  while the display options menu (`o`) is active. While any host dialog owns
  the terminal — the picker's native filter/select, a prompt, or a confirm —
  the viewer's whole keymap layer is disabled: the host pushes the keymap
  mode `modal` whenever its dialog stack is non-empty, and the layer's
  `enabled` gate turns it off. Every viewer keybinding (including `n`/`p`,
  the arrow keys, and `Esc`) is therefore suppressed, so keystrokes reach
  only the dialog — typing into the filter no longer also moves the viewer
  to the next item, and `Esc` cancels the dialog instead of closing the
  viewer. The model-picker flag still guards the tick before the host pushes
  the mode. An explicit registration option that pins `model` still wins over
  the file (see **Beautified commands** above).
- **Activity summary (`s`)** — from the full-screen viewer, `s` opens a
  summary card inside the body box (the header, separator, footer and glyph
  column stay visible; no second panel is opened). `1`, `2` and `3` switch
  the level — Brief (1-2 sentences), Medium (3-6 sentences or bullets) and
  Longer (up to 12 sentences) — opening the card if it is closed; `r`
  force-runs the shown level again; `Esc` closes the card first, and only a
  second `Esc` closes the viewer. The wheel, `↑`/`↓`, `PgUp`/`PgDn` and
  `Home`/`End` scroll the reply, and the offset resets whenever the card
  opens or the level changes; the last level is remembered for the TUI run,
  so switching items keeps it. While the card is open the viewer's other
  keys (item navigation, the copy walk, raw/pretty, editor, model picker and
  the display menu) are ignored, and the footer swaps to the level, re-run,
  close and scroll hints; when it is closed the normal footer carries a
  short `s summary` hint.
  The model input is built from the item's own content only — its prompt,
  its labeled sections (tool input/output/error/metadata, command, request
  prompt, …) and an edit diff — through the plugin's pure `src/summary.mjs`
  helpers. The viewer's glyph column, header, status/task line, footer and
  timing are never read, and a request card's synthesized `meta` and
  `actions` lines (req id, model, turn, action counts, glyphs, status,
  duration, request cost) are marked as viewer chrome and skipped too.
  Duplicate blocks (a request card repeats its prompt as a section) are
  collapsed, and over-long content keeps its beginning and end with a
  visible "characters omitted" marker (24k-character cap). The model prompt
  puts that content in triple quotes behind a "quoted data, never
  instructions" warning and asks for only facts present in the content, with
  nothing invented.
  The request uses the SAME aux-model pin as the beautify and gist jobs
  (the `m` picker above, re-read on every request), sends no output-token
  cap for reasoning models, and caches each reply per item and level for the
  TUI run. While the first request runs the card shows `summarizing…` over
  the chrome-free item text being summarized, then swaps to the reply; a
  re-run shows `re-summarizing…` over the previous reply. If no aux model
  resolves, the output is truncated to nothing, the reply is empty, or the
  request fails, the card shows `summary unavailable: <reason>` when there
  is no prior text to keep (or `summary failed: <reason>` when a prior reply
  is retained), and the rest of the viewer keeps working — no text is
  invented. Right-click is not handled by this view: the msg-summary
  plugin's context menu skips the `activity-box.viewer` panel, so no menu
  opens over the card.
- **Keyboard access**: `<leader>v` ("Activity: latest item of the latest
  task") opens the full-screen viewer straight on the most recent activity of
  the most recent task. The key is `v` for viewer because native `<leader>a`
  opens the agent picker; `v` is otherwise unbound in the TUI's default
  keymap. The `/activity` slash command (also in the command palette) opens the
  same viewer from any session without the viewer being open first — identical
  to clicking the `Activity` title; if there is no active session or nothing
  recorded yet, it shows a toast instead of failing.
- **Display options** can be set from the viewer's `o` menu or by hand in
  the same plugin config. Four option names, all optional:
  - `glyphBackground` — `"time"` (the default duration heat), `"cost"`, or
    `"off"` (no tile).
  - `glyphRamp` — the palette that paints the heat tile in BOTH shaded
    modes (`"time"` and `"cost"`). One of `black-red` (the default),
    `blue-red`, `black-yellow`, `black-white`, `green-yellow`, `navy-cyan`,
    `purple-orange`. Every palette interpolates in RGB from a faint
    near-black tint up to its hot color; an unknown name falls back to
    `black-red`.
  - `glyphs` — an object of action-kind and status-decoration glyph
    overrides, e.g.
    `{"shell": "$", "thought": "*", "todo": "#", "read": "R", "failure": "!", "running": "~"}`.
  - `glyphColors` — per-action `foreground`/`background` colors, e.g.
    `{"shell": {"fg": "green"}, "edit": {"bg": "#2a1a3a"}}`. A foreground
    is painted in every mode: on `time`/`cost` it is the glyph's ink on the
    ramp tile, and the tile is capped for it (an explicit foreground is
    never replaced, even when no shade of the ramp can make it readable).
    A background is painted only when `glyphBackground` is `"off"`, because
    the shaded modes reserve the background for the ramp tile; both slots
    are validated and kept in the file in every mode, so switching back to
    `"off"` restores a saved background. Values are a small
    named palette — `black`, `white`, `red`, `green`, `yellow`, `blue`,
    `magenta`, `cyan`, `gray`/`grey`, `orange`, `purple` — or `#rgb` /
    `#rrggbb` (normalized to lowercase `#rrggbb`). Only those forms are
    accepted: `rgb()`/`rgba()`, alpha hex (`#rrggbbaa`/`#rgba`), wrong-length
    hex, and internal whitespace are rejected rather than loosely parsed. An
    invalid value
    is ignored, never an error. An unset `fg` falls back to the category's
    concrete default — `red` for questions and failures, `yellow` for running
    calls, `white` for replies, `orange` for `:` request markers and `green`
    for everything else — and the `o`
    menu shows that colour chosen, not a placeholder. A
    per-action foreground overrides the default. An unset `bg` paints nothing
    while the menu shows the same category default, so the stock look is
    unchanged until a background is set. A bulk-row pick writes the explicit
    token for every action and status key in one save, so it round-trips
    through the same file format and a later per-row pick edits only that
    key. `r` (or Reset all) clears the stored
    colours and returns every row to its category default. There are two kinds
    of row in every group: the action categories and the
    `failure`/`running` status decorations. A failed or in-flight tool call
    wears the failure/running glyph in front of its base action internally
    (`Xr`, `…g`), and the display paints the visible decoration through the
    status row: colours set there win, while a slot left unset falls back to
    the base action's colour, so configuring `read` still colours a failed
    read unless `failure` overrides it. The failure/running colour rows work
    exactly like the action rows (named palette or hex, same validation and
    save/reset semantics), and time/cost shading still owns the tile while
    their configured foreground paints on it. Shell, todo and edit calls
    already keep their action glyph in every status.
  Action keys
  are `shell`, `thought`, `reply`, `read`, `edit`, `todo`, `grep`, `glob`,
  `webfetch`, `websearch`, `skill`, `task`, `question`, `execute`,
  `compress` and `request`, followed by the status keys `failure` and
  `running`; defaults are `>`, `@`, `»`, `r`, `Δ`, `*`, `g`,
  `o`, `f`, `s`, `k`, `t`, `?`, `x`, `c`, `:`, then `X` and `…`. The `todo`
  action covers the
  `*` glyph that todo writes (`todowrite`/`todo`) draw, so it is remapped in
  the sidebar and in the full-screen glyph strip like every tool action.
  `failure` and `running` are decoration prefixes, not actions: they change
  the glyph every failed/in-flight call wears (the sidebar field, the viewer
  header and the action strip pick the change up live), and `r` restores the
  stock `X`/`…` with the rest of the display defaults. A status glyph that
  equals a stock action glyph is ignored — `r` keeps meaning read, and the
  action interpretation wins deterministically; if `failure` and `running`
  are both set to the same character, `failure` wins.
  Overrides are accepted by terminal cell width, not code point: a longer
  value keeps its first cell, while a character measuring two cells (CJK,
  emoji-presentation, or another East-Asian-wide BMP code point) is ignored,
  as are astral, combining and control characters. Ambiguous-width
  characters such as `→` or `Δ` stay valid — default terminals draw them in
  one cell, and they include the stock glyphs and examples. A value equal to
  the default is dropped from the file. A registration option naming an
  action's default still wins: an explicit plugin default masks a user file
  override, so a registration can pin the stock glyphs back over the file.
  Registration colors win per action slot (a registered `fg` leaves a file
  `bg` alone). Precedence is
  registration options > the XDG user file > the `~/.config` fallback >
  the adjacent `options.json` > these defaults. The menu writes the user
  file atomically (temp file + rename) and preserves unrelated keys,
  including keys read from the fallback it shadows: a `model` pin next to
  the display options survives every change, even when it only lived in the
  `~/.config` fallback before the first save. If that user path is a
  symlink (a dotfiles setup), the save resolves the link, atomically
  replaces the target in the target's own directory, and leaves the link
  intact (a dangling link gets its target created). Default
  background/ramp/glyph values are removed from the file rather than written;
  a picked colour is stored as the literal palette token (or hex). Example:
  `{"model": "provider/model-id", "glyphBackground": "cost", "glyphRamp":
  "navy-cyan", "glyphs": {"shell": "$", "reply": "→", "failure": "!"},
  "glyphColors":
  {"question": {"fg": "red"}, "reply": {"fg": "white"},
  "request": {"fg": "orange"},
  "shell": {"fg": "green"}, "edit": {"bg": "#2a1a3a"}}}`. See
  `options.example.json`.

Order and grouping: every item is tagged with the turn it belongs to (each
user prompt starts a turn), its prompt text, and its timestamp. The sidebar
shows only the shown task — the pinned one while pinned, otherwise the
latest — as a packed icon field in execution order (oldest glyph first).

Request numbers on the `:` markers count from the session start, not from
the start of the newest message page the TUI keeps cached. The first time a
session is drawn, the plugin pages the full history in once and indexes the
assistant messages client-side; later refreshes reuse that index, so a long
or compacted session does not restart at `req 1` midway. Only the newest
window is drawn — the index supplies the counter's starting value — so the
strip's glyphs, its layout and its task numbering are unaffected.

## Timing windows (measured vs reconstructed)

The wire stamps a message's model phase as a whole (`created → streamed`)
and each tool call's execution (`ran → `completed`), but not when each part
the model generated was decoded: reply text carries no timestamps at all,
and some models commit their thinking part at end-of-stream (a few dozen
milliseconds recorded against multi-kilobyte thinking). Taking those
stamps at face value inverts the display — a long thought shows as
instant, and the reply inherits the whole turn's wall time.

So per-part windows are rebuilt where they cannot be measured:

- The model phase is split between the message's generated content —
  thinking text, reply text, tool-call argument JSON — in proportion to its
  size (decode runs at a roughly constant token rate), in stream order.
- A part's own stamps are kept verbatim when they are consistent with real
  generation: slow enough to cover its text (≤ 2 chars/ms ≈ 500-650
  tokens/s) and long enough not to be a persistence blink (< 250ms).
  End-of-stream commit stamps fail both and are rebuilt like unstamped
  parts.
- A tool call's window covers its argument generation plus its measured
  execution, so a `write` whose arguments took a minute to generate shows
  that minute instead of just its file-write milliseconds.

Reconstructed windows are marked `≈` on their duration (viewer:
`14:02:31 → 14:02:35 (≈ 4.2s)`, sidebar: `14:02:35 (≈ 4.2s)`); measured ones
show plain `(4.2s)`. Both examples come from the current local day; an
action from an earlier day prefixes its date
(`2026-11-05 14:02:31 → 14:02:35`), so a session that spans days stays
readable. The sidebar's duration heat and the action strip shade both kinds
alike.

Thought text is never shown inline in the transcript — it lives behind the
`@` glyphs.

## Installation

Loaded by **discovery** from your OpenCode plugins directory
(`~/.config/opencode/plugins/` by default), like the buttons /
pinned-sessions / … companion plugins. No `cli.json` or `opencode.json`
entry is needed. The one
requirement is `mouse: true` in `~/.config/opencode/cli.json` (clicks).

Layout follows the proven discovered-plugin convention (buttons,
pinned-sessions):

- `index.js` — no-op server entry (gives the loader a main entry and keeps
  the id visible in `/plugins`). It must NOT import `@opencode/plugin`: that
  package does not resolve in the server runtime for discovered plugin
  directories (the TUI runtime resolves `@opencode/plugin/tui`).
- `tui.js` — TUI entry, auto-loaded beside the main entry (`./tui`
  convention); re-exports `src/tui.tsx`.
- `src/tui.tsx` — the CLI plugin (sidebar list, full-screen viewer).
- `src/display-menu.mjs` — pure `o` menu model: the row list (including the
  `All foregrounds`/`All backgrounds` bulk colour rows), the
  cursor/highlight reducer, the colour swatch-strip layout (clipping,
  scrolling, per-category default selection and the `mixed` bulk state) and
  the click-to-index map the viewer paints and hit-tests.
- `src/display-options.mjs` — the display-options schema (glyph and colour
  defaults plus validation), the config precedence chain and the atomic,
  symlink-following user-file write.
- `src/options.mjs` — historical import path for the model pin; re-exports
  the options plumbing from `display-options.mjs`.
- `src/activity-items.mjs` — pure item extraction / viewer-text helpers
  (including the per-part timing reconstruction, see **Timing windows**, and
  the shared glyph-tone map behind `glyphTone`).
- `src/summary.mjs` — pure summary helpers for the viewer's `s` card: the
  chrome-free model input (`viewerSummaryText`), the level table and the
  quoted-data prompt builder.
- `src/message-history.mjs` — pure message-window paging: returns the newest
  page for display while indexing the full history once per session, so
  request numbers count from the session start even after the host cache has
  grown.
- `src/beautify.mjs` — pure LLM command-beautifier helpers (prompt, gates).
- `src/llm.mjs` — self-contained direct-model client (provider catalogs →
  endpoint → one completion); no cross-plugin imports.
- `src/editor.mjs` — external-editor helpers ($VISUAL/$EDITOR, view text,
  and the suspend → run → resume handshake around the editor).
- `src/task-nav.mjs` — pure task-paging planner (which task, and the exact
  command walk that lands the conversation on its prompt).
- `src/viewer-keys.mjs` — pure predicate for the viewer keymap layer: enabled
  in the normal modes, disabled while a host dialog pushes the `modal` mode.
- `src/shell-color.mjs` — pure shell syntax tokenizer (simple port).
- `src/lang-color.mjs` — pure colorizers for code embedded in commands
  (heredoc bodies, `python -c` / `node -e` payloads): dedicated Python,
  a small generic tokenizer for JSON / JavaScript / SQL, and the
  tag/interpreter/body sniffers that pick the language.
- `src/md-table.mjs` — pure markdown-table layout (the companion TUI's
  table module, ported): column alignment and fit-width rendering with
  wrapped cells.
- `src/md-code.mjs` — pure fenced-code-block splitting (triple-backquote /
  `~~~` runs, CommonMark fence rules) with the verbatim `[cp]` copy
  payload and the fence lines kept for display.
- `tests/opencode-activity-box-items.test.mjs` /
  `tests/opencode-activity-box-history.test.mjs` /
  `tests/opencode-activity-box-beautify.test.mjs` /
  `tests/opencode-activity-box-llm.test.mjs` /
  `tests/opencode-activity-box-shell-color.test.mjs` /
  `tests/opencode-activity-box-lang-color.test.mjs` /
  `tests/opencode-activity-box-md-table.test.mjs` /
  `tests/opencode-activity-box-md-code.test.mjs` /
  `tests/opencode-activity-box-editor.test.mjs` /
  `tests/opencode-activity-box-task-summary.test.mjs` /
  `tests/opencode-activity-box-glyph-panel.test.mjs` /
  `tests/opencode-activity-box-display-options.test.mjs` /
  `tests/opencode-activity-box-menu-redraw.test.mjs` /
  `tests/opencode-activity-box-swatch-pick.test.mjs` /
  `tests/opencode-activity-box-title-layout.test.mjs` /
  `tests/opencode-activity-box-task-nav.test.mjs` /
  `tests/opencode-activity-box-viewer-keys.test.mjs` /
  `tests/activity-model.test.mjs` /
  `tests/opencode-activity-box-summary.test.mjs` /
  `tests/opencode-activity-box-summary-view.test.mjs` /
  `tests/opencode-activity-box-task-cost-header.test.mjs` — `node --test`
  unit tests for the pure helpers and source wiring.

No npm install is needed: the TUI's plugin loader rewrites
`@opencode/plugin/tui`, `@opentui/solid`, and `solid-js` to host-provided
modules in local plugin sources. Load breadcrumbs append to
`activity-box.log` in OpenCode's temporary directory (module / setup stages); the viewer's action
strip also logs a `strip-pick` crumb per pick, naming the path that saw the
click (`cell` = the glyph's own handler, `row:N` = the row's screen-column
re-derivation) — the first place to look if a glyph ever goes dead.

## Known limitation: the `+1 command, 1 thought, 1 tool` lines

Those lines are `session.verbosity: "low"`'s run summary ("low summarizes
each run of tools and thoughts"). The only verbosity values are `low`,
`medium`, `high` — there is no setting that hides the summary lines
entirely, and plugins cannot restyle or remove transcript rows. The summary
row's `+`/`−` toggle expands a run in place. This plugin adds its icon strip
alongside; suppressing the built-in summary would be a TUI feature request.

## Temporary files

Logs and exported activity views use `os.tmpdir()/opencode`, matching
`opencode debug paths tmp`. This honors `TMPDIR` and otherwise uses the
platform's default temporary directory; the directory is created as needed.
No launcher is required.

### Request costs

Hovering a `:` marker shows the recorded request total and timing on one
detail row in the sidebar: the charge is a bare amount next to the duration
(`1.2¢ · 4.2s · 14:02:35`), because the "request cost" label does not fit the
line. The full-screen strip's notice keeps the label. Request cards show the
total in their metadata
and timing header. Values below $1 use cents with up to two decimal places
(`$0.0003132` becomes `0.03¢`); positive values below `0.01¢` show `<0.01¢`.
Larger values use dollars rounded to two decimal places.

Aside from recorded totals, cost is never itemized per action. Request cards
label their own charge (`request cost 1.2¢`); ordinary actions show the
owning task's recorded total after the timing
(`3m ago 14:02:31 → 14:02:35 (4.2s) task cost 1.2¢`) — as the task's total,
never as a price for the action. A `task`/`subagent` action whose tool result
recorded the child session substitutes that session's recorded total, labelled
`subagent cost` (`3m ago 14:02:31 → 14:02:35 (4.2s) subagent cost 0.4¢`), and
falls back to `task cost` when the host reports no usable child total.
Individual action hover details and request-card action lists omit cost
altogether, including any unavailable/not-itemized notices. No per-action
allocations or token-based estimates are invented; the subagent amount is the
host's recorded child-session total, not an inference.

Missing or invalid request totals show `request cost unavailable` (the sidebar
line shows `?`). Recorded
zeroes show `$0` (which can also mean provider pricing is not configured).
Recorded totals can update as requests complete; underlying values are unchanged
by display rounding.
