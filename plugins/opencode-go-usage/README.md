# opencode-go-usage

A one-row OpenCode Go allowance inset in the sidebar, with a full-screen
per-model view. The row shows the three published meters as compact text, for
example `5h:1% wk:2% mo:2%`; fractional percentages keep up to two decimals,
while whole values stay whole. The Go API reports whole percentages, so `2%` is
the exact value the server sent.
Click the row, or run `/go-usage` (also in the command palette as
**View Go usage**), to open the detail panel.

## Install

Copy this directory into `~/.config/opencode/plugins/` (the repo's top-level
`install.sh` does that), then load the TUI plugin from `~/.config/opencode/cli.json`.
The plugin is plain ESM: `@opentui/core`, `@opentui/solid` and `solid-js` are
optional peer dependencies supplied by OpenCode. There is no build step and no
server-side component; `index.js` is an inert loader stub.

The credential is never an option. The plugin uses the active Go credential
OpenCode already has: the `opencode` oauth credential written by `/connect` or
a key-based `opencode-go` credential. Both work as a Bearer token on the Go
usage endpoint. It asks the host's `credential.list()` API first and falls back
to OpenCode's own auth file for the current user. Nothing is written to disk by
the plugin, and no credential is logged or displayed.

## Options

Options are optional. `options.example.json` shows the defaults:

| Option | Default | Meaning |
| --- | --- | --- |
| `refreshMs` | `60000` | Poll interval for the meters. Also refreshes on `session.idle` and when the panel opens. |
| `timeoutMs` | `10000` | Per-request timeout. |
| `modelsTtlMs` | `21600000` | Cache lifetime for the public model catalogue (6 hours). |
| `usageURL` | `https://opencode.ai/zen/go/v1/usage` | Authenticated usage endpoint. |
| `modelsURL` | `https://opencode.ai/inference/go/v1/models` | Public model catalogue endpoint. |

## What the detail panel shows

- The same three shared meters at the top, with reset countdowns and status.
- **Actual usage**: a scrollable table of models with recorded local activity.
  For 5h, weekly and monthly it shows dollars: recorded local cost when present,
  otherwise an estimate from the model's token counts and the catalogue's
  published prices. Amounts under one cent are shown in cents with decimals
  (for example `0.42¢`); `—` means no activity in that window. Models with no
  published price fall back to `1.2k tok` style counts.
- **All Go models**: every model from the public Go catalogue, with its monthly
  allowance (the plan's shared allowance if that model were used alone) and an
  estimated number of requests per month for that allowance. The request estimate
  uses a reference request of 10k input + 2k output tokens at the model's
  published prices; it is a rough capacity hint, not a bill. Rows are sorted by
  that estimate, most requests first, with free or unpriced models last.
- Flags the catalogue publishes, such as `training`, `zdr`, `featured` and
  `limited regions`.

**Important:** all Go models draw on ONE shared allowance, so the percentages at
the top apply to the pool, not to individual models. Table dollars come from
local session cost, or from token counts × published per-million prices when
cost is zero; they are never derived by dividing the shared percentage across
catalogue models. Models with no local activity are omitted from the actual-usage
table. A model used in an earlier session might still be attributed by that
session's start time, so treat the windows as approximate.

Inside the panel:

| Key | Action |
| --- | --- |
| `esc` | Close the panel. |
| `r` | Refresh usage immediately. |
| `↑` / `↓` | Scroll the actual-usage list. |
| `pgup` / `pgdn` | Scroll the all-models list a page at a time. |
| mouse wheel | Scroll the list under the pointer. |

The sidebar inset fires on a completed, unmodified mouse-up, so a click ending
over the newly opened panel is not swallowed by the overlay.

## Tests

```sh
cd plugins/opencode-go-usage && npm test
```

Tests are pure: usage parsing, derived model rows, option validation and the
key-handling guard all run without network access or real credentials.

## License

MIT — see `LICENSE`.
