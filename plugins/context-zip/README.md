# context-zip

Context compression, pruning, and a retrievable archive for OpenCode v2
sessions. Keep long-running agent conversations inside their context window
without losing information: everything that leaves the prompt is summarized or
stored, and stored material stays searchable and retrievable.

`context-zip` is an independent, original implementation. It is not a
derivative of any other plugin; only publicly observable behavior was used as a
functional reference.

## What it does

- **Reference tags** — every message and compressed block gets a stable
  reference (`@3@`, `@b2@`) injected beside it. The model cites those
  references; nothing else is ever edited in stored history.
- **`compress` tool** — the model folds closed spans of conversation (or single
  messages) into high-fidelity summaries. Compressions nest: a later summary
  can absorb earlier ones through `@bN@` placeholders. A shrink guard rejects
  summaries that do not actually reduce context, except when both the summary
  and the replaced span are under 200 tokens. A per-entry absolute cap (4,000
  tokens by default, `compress.summaryMaxTokens`, 0 disables) counts the fully
  rendered stored summary — expanded placeholders and protected text included —
  and rejects an over-cap entry before any block or archive change. Split the
  range or leave protected material raw; required detail is never discarded to
  fit. A net-saving floor (1,000 tokens by default,
  `compress.minFreeTokens`, 0 disables) rejects a compression that frees almost
  nothing, even when its summaries fit the cap; sessions smaller than twice the
  floor are exempt. Rejected batches also leave housekeeping untouched:
  duplicate folding,
  input scrubbing and superseded-read archiving run only after every entry has
  passed validation, and block/batch counters roll back on rejection.
- **Retrievable pruning** — superseded file reads are replaced by short stubs;
  the originals live in the archive and come back through `context_retrieve`.
  Duplicate tool calls, stale error inputs, and swept outputs are archived the
  same way: nothing pruned is ever lost.
- **Archive search and block restoration** — `context_retrieve` lists and
  searches everything the session still holds; the panel browses it too. It can
  also restore one block per call: back into the conversation view through the
  normal release/reconciliation path, or to a private file under managed state
  storage (path and size returned, never the raw text in the tool result).
- **Steering** — reminder nudges and stale-read rankings guide the model to
  compress the cheapest, least relevant material first. Automatic reminders
  list up to five oldest-first candidate spans with stable, currently injected
  boundaries and estimated token sizes plus message and tool/text breakdowns.
  The list is guidance, not permission: it excludes blank, unreferenced,
  already folded, protected, newest/in-flight and split call/result material,
  and sizes are estimates. Eligibility and estimates come from the actual
  projected request view — a duplicate notice dropped by pruning becomes a
  barrier, and archived stubs set the size actually carried — while every
  boundary remains a stable raw message reference the executor accepts. An
  empty list is a valid answer, and the reminder never prescribes a numeric
  window target. One cadence counts completed
  provider responses, including tool continuations. Above the ceiling, two
  urgent opportunities precede periodic firm reminders; approaching usable
  model capacity bypasses that backoff. Summaries count inside the ceiling,
  never on top of it. See the controller rules below for timing, safety, and
  limitations.
- **Automatic compaction (the nuclear option)** — optionally skip folding
  entirely and let the host compact the session when the window crosses a
  configured size, or keep the flow and use compaction as a backstop. See
  below.
- **Commands** — `/cz` panel plus `context`, `stats`, `store`, `sweep`, `gc`,
  `manual`, `notify`, `compress`, `redistil`, `decompress`, `recompress`, `on`, `off`,
  `help` subcommands.

## Wire format

| Token | Meaning |
| --- | --- |
| `@N@` | message reference (N ≥ 1) |
| `@bN@` | compressed block reference / summary placeholder |
| `@blocked@` | protected message, never compressible |
| `<!--@3@ [high]-->` | how references are injected (hidden comment, optional priority label) |
| `[Compressed conversation section]` | header of a stored compressed block |
| `zip-NNNN` | archive item id, retrievable with `context_retrieve` |

## Keys

Bare `/cz` (also in the command palette as `context-zip`) opens the control
menu; `/cz <subcommand>` runs its report right away — one-liners toast,
longer reports open a read-only window whose archive items can go full
screen. While a menu, report, or full-screen item viewer is up it owns these
keys (the wheel scrolls, hover highlights a row, click picks or opens, and
the header's `esc` closes):

| Key | Menus and lists | Report window | Full-screen viewer |
| --- | --- | --- | --- |
| `up` / `down` (`j` / `k` in lists) | previous / next row | scroll a line | scroll a line |
| `pageup` / `pagedown` | half a window | a page | a page |
| `home` / `end` | first / last row | — | — |
| `enter` | open the selection | — | — |
| `f` | — | full screen (archive items) | — |
| `escape` | back one level / close | back / close | close |

## Configuration

The user config is `$XDG_CONFIG_HOME/opencode/plugin-options/context-zip.json`
(or `~/.config/opencode/plugin-options/context-zip.json` when XDG_CONFIG_HOME
is unset). JSONC comments are supported. Priority is registration options,
then the nearest `<project>/.opencode/context-zip.jsonc` (or `.json`), then
the user file, then defaults. Protected-tool and path lists merge as unions.
The old user-level `opencode/context-zip.jsonc` (or `.json`) remains a fallback
if the new file is missing or corrupt. To migrate manually, copy the old file
to the new path; the settings panel also copies its contents on the first save.
Saves atomically replace the new user file and leave the old file untouched.
An existing user-config symlink is retained. `options.example.json` is a
generic starting point; copy it to the user path to configure a fresh install.
See
`context-zip.schema.json` for field types and descriptions. Runtime defaults
are `notification: "minimal"` and `notificationType: "toast"`; `"chat"`
notifications are not currently emitted. `debug` is reserved and has no effect,
and `compress.permission: "ask"` is rejected at runtime — use `"allow"` or
`"deny"`.

### Compression controller

For example, a 50k floor and 100k ceiling:

```jsonc
{
  "compress": {
    "nudgeFloor": 50000,
    "nudgeCeiling": 100000,
    "nudgeInterval": 5,
    "summaryMaxTokens": 4000,
    "minFreeTokens": 1000
  }
}
```

| Measured window | Action |
| --- | --- |
| Below the floor | No ordinary reminder |
| Floor through ceiling | Gentle reminders at the regular cadence (the first eligible reading fires immediately) |
| Above the ceiling | Firm reminder immediately and on the next eligible response, then every `nudgeInterval` completed responses |
| At usable model capacity | Emergency warning on every primary request, regardless of ordinary backoff |

The shipped defaults are a **50k floor, 150k ceiling, 5-response interval, a
4,000-token per-summary cap, and a 1,000-token minimum saving per compress
call**. Absolute and per-model percentage thresholds
still work; an unresolved percentage does not enable its reminder. The ceiling
covers the whole provider-reported window, **including summaries**. Only a fresh
reading at or below the ceiling rearms the two-opportunity burst. No
compression, however small, replenishes that burst. Backoff also applies when
no fold was attempted; it does **not** claim the ceiling is impossible to meet.

`compress.summaryMaxTokens` bounds what a summary may cost; the separate
`compress.minFreeTokens` bounds what a compression call must gain overall. A
span just above the cap can otherwise replace itself with a nearly-as-large
summary, pass the relative shrink guard (especially with `shrinkFloor: 0`), and
reclaim almost nothing while still invalidating the prompt cache. The saving
floor is checked on the whole batch — after the summary cap and shrink guard,
before any state change — so several small entries whose total saving is real
still pass. When it fires, fold a larger span, combine the material with more
resolved history, or leave it raw. A session smaller than twice the floor is
exempt, because it cannot free that much without folding itself away.

Automatic reminders intentionally carry **no numeric window total, capacity
figure, fold target, or dollar verdict**. They list up to five oldest-first
candidate spans (barrier-separated runs of safely foldable material) with the
message references the model can copy, estimated token sizes, message counts,
and a tool-vs-text split; an empty list is stated
plainly rather than replaced by a made-up fallback. Blank assistant messages
are skipped and never form a candidate of their own, and a run below
`compress.minSpanTokens` is not offered while the session is large enough for
that floor to apply — the compressor would reject it anyway. The economic decision still
runs and the model still gets qualitative cost guidance, but the numeric
estimate stays in the user-facing reports (`/cz context`, panel) where it
belongs. This keeps the model focused on which material is resolved instead of
anchoring on a window number.

Metering uses the latest identified, completed assistant response from the host's
provider usage records (input + output + reasoning + cache read/write), not a
local token estimate. The response ID is the clock: retries reuse a decision,
auxiliary/compaction requests neither emit nor advance it, and a tool-result
message is not another tick. One highest-priority reminder is placed after the
newest fully settled message/call-result group; it is not repeatedly injected
at old anchors. Missing/invalid metering leaves the controller quiet.

Only the successful `compress` executor records a fold, including calls through
Code Mode. Rejected calls and tool names appearing in source text do not count.
The fold-producing response still describes the **pre-fold** window: ordinary
reminders wait for a later response before using its result. A below-ceiling
fold restarts the advisory cadence, not a size-based quiet window. There is no
15% regrowth rule, failed-fold counter, or inferred "unreachable" mode. Pre-fold
responses do not consume the ordinary cadence or urgent burst. The
small controller state survives reloads; old anchor state is safely discarded
without changing summaries or archives.

Usable model capacity is the configured context limit **minus output headroom**,
also capped by a separate input limit when available. The output allowance is
the model's configured output limit, reduced by a positive request `maxTokens`
override if present. Without an output limit, reserve 10% of context capped at
8192 tokens. These are host-configured limits, not a verification of the
backend's actual capacity. Unknown limits cannot create a capacity warning.

Depth is the model's judgement from the listed material, not a quota: batch
safely resolved material in one fold and stop when the genuinely resolved
ranges are covered. The candidate sizes are local estimates, so a fold's actual
effect can differ. A prompt-based ceiling is **not a guaranteed hard cap**; a
large incoming result can overshoot it and active work may exceed it. If safe
folding cannot resolve a model-capacity warning, the model is instructed to
stop expanding the history, give a concise task checkpoint, and ask for
compaction or a new session. Normal housekeeping stays invisible; this
necessary capacity blocker may be explained. Manual mode continues to suppress
automatic reminders and the automatic-compaction trigger.

#### Retired settings

`compress.nudgeSpacing` is accepted as a deprecated alias for `nudgeInterval`
with a warning; its unit is now **completed provider responses**, not transcript
positions. An explicit `nudgeInterval` in the same layer wins. `iterationGap`,
`nudgeAnchor`, the older `nudgeBias`, and `bufferSummaryTokens` are ignored with
warnings. Remove them from existing configs; reminders choose their placement
automatically and summaries always count inside the ceiling.
`compress.compressTarget` is also retired: automatic reminders no longer
prescribe a numeric window target, and the settings row is gone. The key is
ignored with a warning instead of silently changing behavior.

## Block restoration

`context_retrieve` can put one compressed block back on demand. One block per
call; the selector is `{"restore": N}` (a block number such as `2`, or the
`@b2@` token).

- **`mode: "context"` (default)** releases the block through the same
  release/reconciliation path the `/cz decompress` UI uses. A message-mode run
  restores as its whole batch group, and an outer summary releases the nested
  blocks it absorbed so the raw material underneath comes back rather than an
  intermediate summary. Unrelated blocks keep their current active or inactive
  state — a restore never reactivates an unrelated block because its origin is
  missing from one snapshot; the request pipeline owns origin liveness. The
  stored transcript is never rewritten. The safety check projects the actual
  post-restore request view, including paired tool results that were hidden
  outside the covered messages, archive stubs and nested/grouped summaries. It
  also applies child-report refills when experimental subagents are enabled
  (failing closed when a task output is present but the pipeline's child-report
  resolver is unavailable) and counts the ref tags, hidden reference-index
  entries and a conservative allowance for the next reminder. If
  the projected view would exceed the restore safety bound, the call is refused
  before any state change: the bound is the absolute configured
  `compress.nudgeCeiling` when resolvable, otherwise 200,000 tokens. Without a
  raw snapshot or a measured view the restore fails closed. At most one block
  may be restored per assistant response when the host supplies a response
  identity, counting file exports too; retrying the same block is idempotent.
- **`mode: "file"`** exports the block without touching its active state. The
  file is created under the managed state tree:
  `$XDG_STATE_HOME/opencode/context-zip/exports/` (default
  `~/.local/state/opencode/context-zip/exports/`), with a random unguessable
  name, an atomic temp-file rename, and `0600` file / `0700` directory
  permissions. The tool result returns the path and byte size, never the raw
  text. Exports are capped at 10 MiB; over the cap the call fails and nothing
  is written or truncated. A retry of the same block in the same assistant
  response returns the same file; a later response always gets a fresh export so
  newly available snapshot or archive material is not missed.

The export contains the stored rendered summary for every block in the group,
plus the `compressed-source`/`redistiled-source` archive snapshots captured at
fold time, deepest nested blocks included. Those snapshots are **rendered text,
not guaranteed original provider bytes, media, or untouched tool payloads**;
reasoning parts and media attachments are not represented and are not claimed.
Archived stubs inside a snapshot are expanded recursively from the local archive
when still available. A folded tool call can hide its separately stored result
outside the archived snapshot: any paired call input or result covered by the
block's call ids is included explicitly in a `Paired tool material outside the
archived fold snapshots` section, from the session snapshot or the archive. If
the export is given no snapshot to verify pairing, or a covered pair exists
only in an evicted/gone archive, the file says so under `MISSING FRAGMENTS` and
marks itself `INCOMPLETE`; a covered call with no result counterpart is treated
as pending-or-hidden-unverifiable rather than complete. It never pretends a
missing fragment, an unexpanded stub, or an unverified pair is complete covered
data. `context_retrieve` by archive id (`{"id": "zip-NNNN"}`) remains available
for individual pieces.

## Automatic compaction (the nuclear option)

For runs where folding is not wanted — or not enough — the plugin can ask the
host to compact the session when the window crosses a configured size:

```jsonc
{
  "compaction": {
    "mode": "only",       // off | nuclear | only
    "threshold": 200000,  // tokens
    "sustained": 2,       // readings above the threshold in a row
    "delivery": "steer",  // steer | queue
    "prune": true
  }
}
```

- **`mode`** — `off` (default): never. `nuclear`: the normal compression flow
  stays and the compaction fires as a backstop at the threshold. `only`: no
  compressions at all — the `compress` tool is withheld from the model, fold
  reminders and manual fold triggers are disabled; the compaction is the only
  thing that shrinks the window.
- **`threshold`** — provider-reported window size (tokens) that arms one
  compaction. A landed compaction resets both the metering and the trigger; a
  fresh reading below the threshold re-arms it. While the window stays over
  the threshold without a compaction landing, the fire is retried every 3
  completed responses.
- **`sustained`** — consecutive completed responses above the threshold before
  the compaction fires (default 2; 1 fires on the first reading over). A dip
  below the threshold resets the streak, so a single transient spike never
  compacts.
- **`delivery`** — `steer` (default) delivers the compaction request into the
  running turn, interrupting an in-flight chain of tool calls; `queue` waits
  for the current turn to end — never interrupts, but a runaway chain can reach
  the hard limit first. If an interruption leaves the chain stalled, the
  dead-turn backstop re-prompts the session to continue the task.
- **`prune`** — only relevant in `only` mode: keep the cheap lossless pruning
  passes (dedupe, error scrub, superseded-read archiving, age-out) running with
  each request; everything they remove is archived and stays retrievable, and
  it lowers how often the lossy compaction fires. Off: the pipeline touches
  nothing and only the compaction shrinks the window.

A compaction is lossy the way any host summary is; its content is the host's,
not the plugin's. What the plugin controls is its own bookkeeping: blocks,
marks, and controller state reset when a compaction lands (archive entries
survive and stay retrievable). The trigger is held back in manual mode like
every fold, all five keys hot-reload per request, and the metering is the same
provider-reported window the controller uses.

## Economic trigger

`compress.trigger: "economic"` replaces the `nudgeFloor` test with a cost
comparison, using the model's prices (`Model.Info.cost`, picking the tier for
the current context size) and the provider-reported cache usage of the last
request:

- **One-time cost.** Rewriting history invalidates the prompt cache from the
  first changed message on. That point is unknown in advance, so the estimate
  assumes old history up to the latest user message is compressed. The
  summary and the active work after it are re-billed at the cache-write
  price (or the input price when no write price is set). The `compress` step
  costs one extra request, plus the summary's output tokens.
- **Saving.** Each later request carries `span − summary` fewer tokens, at
  the effective reuse price (the measured cache-hit share at the read price,
  misses at the write price).
- **Decision.** Nudge when `saving × horizon ≥ economicMargin × one-time
  cost`. The horizon is `economicHorizon`, or, when that is 0, as many
  requests as the session has made so far (5..200).

Models with no cache discount never pay a rewrite premium. Once the last
request is older than `cacheTtlMinutes`, the cache has expired anyway and
only the compress step itself is charged. Ceiling pressure and capacity warnings
remain independent of the economic verdict and use the same cadence described
above. Without pricing, `nudgeFloor` applies; without usage, no reminder fires. The estimate
appears in `/cz context` and in the panel; automatic model reminders keep only
the qualitative decision and the candidate list, never the numeric verdict. It
is an estimate: prices come from the provider configuration, and the future
request count is a guess.

## Re-distillation

Compressed blocks can be rewritten tighter — deliberately the last resort, and
only once nothing older remains foldable raw (the tool enforces this). A
re-distill entry (`{"blocks": [2, 5], "summary": "..."}`) replaces the blocks'
combined text with a rewrite that must weigh at most half of it: decisions with
their rationale, exact values, identifiers, constraints and open threads
survive; narrative does not. Nothing is lost — the replaced text is archived as
`redistiled-source` and `context_retrieve` returns it on demand, the covered
messages keep their original-token chains, and `cz decompress` / `cz recompress`
work as before. `/cz redistil` (or the "Re-distil summaries" menu action) asks
the model to re-distil on its next turn; as an explicit user request it takes
precedence over folding older raw first.

A rewrite also retires any other active block whose entire coverage it
contains (a complete superset): the predecessor is absorbed automatically at
creation time and its text is archived with the rest. Partial overlap alone
never retires a summary.

## Duplicate notices

Large pure-text system/user notices (tool catalogs, policy boilerplate) are
often repeated byte-for-byte across a window. With `compress.dedupeNotices`
enabled (the default), the first copy of a notice of at least
`compress.dedupeNoticesMinChars` characters (default 1024) stays and later
byte-identical copies are dropped — keeping the provider prefix cache valid
and the chronology intact. Matching is exact: near-duplicates, short messages,
tool-bearing messages and the window's final message are never touched.

## Output leak protection

Prompt instructions alone cannot guarantee that a model keeps housekeeping
private. The plugin therefore filters output **before it reaches the transcript
or UI**, on both AI SDK and native HTTP routes (Chat Completions, Responses,
Anthropic Messages, and Gemini).

Reserved tool-call envelopes and hidden reminder blocks are removed along with
their payloads, even inside Markdown quotes/code fences — but only a balanced
envelope takes its payload. An opener that never closed splits by position: at
line start it is a truncated envelope and its payload goes with it up to the
next blank line; quoted mid-prose it is a mention, so just its tag brackets are
defanged into lookalikes and the reply continues. Trailing tag fragments and
interrupted compression-shaped JSON are bounded to their paragraph the same
way — a balanced JSON object is excised intact and the text after it survives.
Reference markers are removed from prose while fenced and inline code quotes
keep them verbatim. A call to this plugin's own tools that the model wrote as
text is replayed as a real tool call so the turn can continue, including a
`context_retrieve` block restore with a validated positive block number and
`context`/`file` mode; invalid or ambiguous restore arguments and payloads owned
by foreign calls are never replayed. Structured tool calls and their arguments
on the wire are never modified.

Housekeeping must not leak into replies either. Both tool results end with a
housekeeping seal that forbids reporting the fold or the retrieval in
user-visible text and explicitly blesses a silent ending when the user's work
needs nothing further. The dead-turn backstop honors that ending: an empty
reply that directly follows a successful `compress`/`context_retrieve` call,
with the request already answered by visible text, is left silent instead of
being re-prompted — re-prompting there would manufacture exactly the narration
the plugin exists to prevent. Any doubt (missing or mismatched evidence, a
stale mark, nothing answered yet) resolves toward re-prompting.

This deliberately trades streaming latency for safety: native responses are
buffered until complete; AI SDK text/reasoning sections are held until their end.
Parsing/filtering failures and size-limit violations stop output rather than
falling back to unfiltered bytes. Unknown successful native endpoints/formats
are refused. Every provider is pinned to `transport: "http"` (some built-in
providers default to WebSocket), and any WebSocket handshake that still happens
is refused.

This is a deterministic guard for the reserved syntax, **not** a claim that an
LLM can never paraphrase an internal instruction as ordinary prose. Nor does it
hide genuine tool activity in tool inspectors, rewrite old stored replies, or
sanitize text produced independently by other plugins. A strip is announced in
a notification only when `debugNotifications` is enabled.

### Scrub fold narration

`scrubNarration` (default `true`) additionally strips fold-STATUS and
checkpoint-DECISION narration sentences from visible replies: "Compressed the
resolved research (14 messages) into a summary block — context is back near
target.", "The fold landed.", "Window is already near the fold target … folding
them would be a shallow rewrite, so I'll continue.", "Nothing older remains
foldable." The patterns are deliberately tight — a sentence-initial past-tense
fold verb with a determiner/count object and a housekeeping cue, a
context-status claim, a fold-status claim, a window/size status claim, a gerund
fold decision, or a nothing-to-fold claim — so explanatory prose ("It
compresses resolved history into a summary block.") and fenced/inline code
quotes keep their bytes, and reasoning is never touched. Set it to `false` to
let reply text pass through unchanged.

## Installation

`context-zip` is a TypeScript plugin; OpenCode loads `index.ts` directly at
runtime. You must populate its own `node_modules/` — this repo's mirror step
skips `node_modules/`, and the server cannot load the plugin without it.

```sh
cd ~/.config/opencode/plugins/context-zip   # or wherever the plugin lives
npm install --omit=dev   # runtime deps only; OpenTUI and solid-js come from the host
npm run typecheck        # all imports must resolve (exit 0); needs a full npm install
npm test                 # 455 tests
```

After the first load attempt, the server's file watcher may re-trigger before
`node_modules/` exists; if the server log shows
`failed to load plugin ... Cannot find package 'jsonc-parser'`, reload the
OpenCode server (or wait for the next successful reconciliation).

Required peer dependencies (`@opentui/core`, `@opentui/solid`, `solid-js`)
are declared optional in `package.json` because the host normally supplies
them at runtime. npm does not install optional peers, so they are also listed
as `devDependencies` for `tsc`/`tsx` resolution. Keep `solid-js` on the 1.x
line, which `@opentui/solid` requires.

## Development

TypeScript is loaded directly by OpenCode — no build step.

```sh
npm install
npm run typecheck
npm test
```

State lives under `…/opencode/storage/plugin/context-zip/` (per-session JSON +
an `archive/` content store). Block file exports live under
`$XDG_STATE_HOME/opencode/context-zip/exports/` (default
`~/.local/state/opencode/context-zip/exports/`).

## Temporary files

Debug logs (`context-zip.log` and `context-zip-tui.log`) and isolated test
scratch directories use `os.tmpdir()/opencode`, matching
`opencode debug paths tmp`. This honors `TMPDIR` and otherwise uses the
platform's default temporary directory; the directory is created as needed.
No launcher is required. Persistent session state and archives are unchanged.
