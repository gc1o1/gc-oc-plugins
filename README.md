# opencode-plugins

A collection of plugins for the [OpenCode](https://opencode.ai) V2 TUI:
sidebar widgets, prompt-editor extensions, session panels and background
services.  Each plugin is a self-contained directory following the common
`index.js` (server half) + `tui.js` (TUI half) `./tui` loading convention, so
any single one can be dropped into an OpenCode plugin path on its own — or
take the whole collection.

## The plugins

| Plugin | Package | What it does |
| --- | --- | --- |
| [`auto-permission-unstuck`](plugins/auto-permission-unstuck/README.md) | `auto-permission-unstuck` | Replays the TUI client's own `--auto` approval when a `permission.asked` event gets lost in transit, so a background session never stalls on an unanswered permission ask; the decision defaults to "once", never a persistent rule unless explicitly opted in. |
| [`better-btw`](plugins/better-btw/README.md) | `better-btw` | A transient side conversation: `/bbtw` asks a question with the current session's context and model, keeps the answer out of the parent history, and lets you keep replying in a continuous side thread. |
| [`buttons`](plugins/buttons/README.md) | `opencode-buttons` | Sidebar panel of customizable clickable buttons; pressing one runs a command or injects a prompt. |
| [`canvas`](plugins/canvas/README.md) | `opencode-canvas` | Drawing tools for agents: a persistent 2-D canvas of lines, arrows, rectangles, circles, ellipses, pixels, polylines and text, read back as ASCII or JSON without a vision model, with a TUI viewer and a standalone CLI. |
| [`clean-old-sessions`](plugins/clean-old-sessions/README.md) | `opencode-clean-old-sessions` | TUI command to delete old, unprotected top-level sessions after preview and confirmation, with a settings menu, persistent defaults, fail-closed protections, and a read-only matches list. |
| [`context-zip`](plugins/context-zip/README.md) | `opencode-context-zip` | Context compression, pruning and a retrievable archive: everything that leaves the prompt is summarized or stored, and stored material stays searchable and retrievable. |
| [`ctxbar`](plugins/ctxbar/README.md) | `opencode-ctxbar` | Context/usage readout built from the actual post-transform HTTP request (including injected messages): category totals, context window size, and a per-request history histogram.  Captures totals only — never prompts or credentials. |
| [`fav-models`](plugins/fav-models/README.md) | `opencode-fav-models` | F3 picker over a hand-editable ladder of model ids and explicit efforts; applies the chosen model and effort in a session or starts a new session with them. |
| [`killring`](plugins/killring/README.md) | `opencode-killring` | Emacs-style kill ring for the prompt editor: `ctrl+k` kills to end of line and records the text, `ctrl+y` yanks it back, `alt+y` (yank-pop) cycles older kills; consecutive kills merge like readline. |
| [`latex`](plugins/latex/README.md) | `opencode-latex` | Typesets Markdown or TeX from a tool or the latest assistant reply, shows the PDF in a full-screen reader, and can mirror it to a fixed path for an external viewer. |
| [`mcp-toggle`](plugins/mcp-toggle/README.md) | `opencode-mcp-toggle` | Toggle MCP servers per session or by default, with task-scoped auto-unhide: every fresh prompt starts a new task with the auto-managed servers hidden again. |
| [`msg-summary`](plugins/msg-summary/README.md) | `opencode-msg-summary` | Summarize one transcript message into a `/btw`-style dialog through a single cheap model call that creates no session and adds no history. |
| [`opencode-activity-box`](plugins/opencode-activity-box/README.md) | `opencode-activity-box` | Compact, clickable activity list pinned in the sidebar plus full-screen viewers for any command, thought or tool call. |
| [`opencode-go-usage`](plugins/opencode-go-usage/README.md) | `opencode-go-usage` | One-row sidebar inset with 5h/weekly/monthly Go allowance percentages; `/go-usage` opens a full-screen view with actual per-model usage in each window from local session data. |
| [`opencode-task-digest`](plugins/opencode-task-digest/README.md) | `opencode-task-digest` | LLM-generated outline of the current task in a full-screen view, rebuilt incrementally as the task progresses, with adjustable nesting depth and lazy model calls — no requests while the view is closed. |
| [`opencode-todo-list`](plugins/opencode-todo-list/README.md) | `opencode-todo-list` | A richer todo sidebar that replaces the built-in list while its task's todos are current; renders the list only, with no full-screen view or slash command. |
| [`pathpick`](plugins/pathpick/README.md) | `opencode-pathpick` | `@`-style inline path completion rooted at `~`: type to filter, pick, and the path is inserted into the prompt at the caret as if hand-typed. |
| [`pinned-sessions`](plugins/pinned-sessions/README.md) | `opencode-pinned-sessions` | Pinned-session panel with quick-slot jumps and a visited-order switcher; prev/next walks visited sessions. |
| [`prompt-complete`](plugins/prompt-complete/README.md) | `opencode-prompt-complete` | Prompt continuations rather than answers: Alt+C proposes up to five short continuations of the draft, picked by keyboard and inserted into the composer, with a settings dialog and status chip. |
| [`scheduler`](plugins/scheduler/README.md) | `opencode-scheduler` | Scheduled prompts: a firing loop in the background service (so schedules fire with no TUI open) managed through the `sched` RPC. |
| [`sess-notes`](plugins/sess-notes/README.md) | `sess-notes` | Quick per-session scratch notes: `/notes` opens a modal plain-text editor saved in session metadata and discarded with the session. |
| [`sess-stats`](plugins/sess-stats/README.md) | `opencode-sess-stats` | Session statistics panel: cost, context window size, tokens/sec and cache hit rate per LLM request as colored histogram rows. |
| [`timelimit`](plugins/timelimit/README.md) | `opencode-timelimit` | One per-session task time limit — "from my prompt until the agent is done" — with a watchdog that parks timekeeper notes as the deadline nears but never aborts the turn. |
| [`timeline`](plugins/timeline/README.md) | `opencode-timeline` | Full-screen task timeline of the session: transcript geometry rendered as rows, no model call and no history. |
| [`toolcall-guard`](plugins/toolcall-guard/README.md) | `opencode-toolcall-guard` | Intercepts tool calls before execution to reject empty-argument calls, suppress duplicate and fan-out repeats, and break failure streaks or degenerate tool-call loops. |

Every plugin directory also has its own `README.md` covering its purpose, the
keys and UI elements it introduces, and how to use it.

## Installing

Copy or symlink the plugin directory(ies) you want into the plugin path your
OpenCode setup loads from, and enable them in `opencode.json`.  Plugins are
loaded as directories: `package.json`'s `main` is the server half and its
`./tui` export the TUI half.

### Using install.sh

From a clone of this repository:

```sh
./install.sh              # install every plugin
./install.sh context-zip  # install one plugin
./install.sh --update     # replace plugins even if unchanged
./install.sh --install-deps latex  # also install the plugin's external tools
```

The installer stages each plugin outside the live plugin directory, installs
its runtime npm dependencies there, verifies them, and only then moves the
complete directory into `~/.config/opencode/plugins/`.  This prevents a running
OpenCode server from discovering a plugin before its dependencies exist.
Installed plugins are compared with `./plugins/`: changed ones are replaced and
up-to-date ones are left untouched.  `--update` replaces them unconditionally.

A plugin may ship a `check-deps.sh` hook for external, non-npm programs.  The
installer runs it after installing the plugin and also when the plugin is
already up to date; the hook reports what is missing and prints the install
commands for the current platform.  With `--install-deps`, the hook is run with
`--install` so it can install those programs through a supported system
package manager.  A missing program only produces a warning, never a failed
installation.  On Windows, install the tools manually as printed by the hook.

If a server logged a failed plugin load before you ran the installer, restart
the background service once so it clears the cached resolution failure:

```sh
opencode service restart
```

Restarting only the TUI is not enough — it reconnects to the same background
service and keeps the cached failure.

To uninstall, use `./uninstall.sh` with the same plugin names:

```sh
./uninstall.sh context-zip  # remove one plugin
./uninstall.sh              # remove every plugin from this repo
./uninstall.sh --yes        # skip the confirmation prompt
```

The uninstaller only removes plugin directories for names present in
`./plugins/`; plugin state stored outside the plugin directory is not touched.

`context-zip` is TypeScript and needs its dependencies installed in the
plugin directory; `install.sh` does this automatically.  If installing it by
hand, use `npm install --omit=dev` inside the directory (see
`plugins/context-zip/README.md` for full steps).  The rest are plain ESM with
no runtime dependencies beyond `@opentui/*` and `solid-js` supplied by the
host.

## Tests

Each plugin keeps its tests in a `tests/` subdirectory.  Run them with Node's
built-in runner from inside the plugin directory:

```sh
node --test tests/*.test.mjs
```

`context-zip` is TypeScript and runs its suite through `tsx` instead:

```sh
cd plugins/context-zip && npm install && npm test
```

## synch.sh — keeping this repo in sync

`synch.sh` is a *local* maintenance script: it is intentionally git-ignored
and not shipped with this repository, so write your own (or copy it from the
author out of band) if you maintain a mirror like this.

This repository is a *mirror* of a live, working plugins directory that is
loaded by running OpenCode sessions.  Development happens there; when you want
the repo to catch up, run:

```sh
./synch.sh        # fetch all plugin sources into ./plugins
./synch.sh -n     # dry run — show what would change
SRC=/path/to/plugins ./synch.sh   # mirror from somewhere else
```

`synch.sh` mirrors every plugin *directory* from the source tree (exact
copy: deletions upstream are reflected here), skipping build and runtime
litter such as `node_modules/`, `__pycache__/`, logs and editor droppings.
Files that are not plugins (notes, scratch files, dev instructions) stay
behind.  Review with `git diff`, then commit.

After mirroring, `synch.sh` scans the result for restricted strings
(employer, affiliate, and internal tool or host names, plus the name of a
companion TUI project) and aborts with a non-zero exit if any appear, so
they never reach a commit.  Scrub the source and re-run; `SKIP_SCAN=1`
bypasses the scan.

## License

[MIT](LICENSE)

The code is MIT-licensed. The exception is the Canvas Mono bitmap font in `plugins/canvas/font.js`, derived from JuliaMono and licensed under the SIL Open Font License 1.1 — see `plugins/canvas/FONT-LICENSE.txt`.
