# auto-permission-unstuck

Replays the TUI client's own `--auto` approval when a `permission.asked`
event gets lost in transit to it.  Without this, a background session can
park a tool call on an unanswered permission ask for as long as nobody looks
at the session (observed: 30–70 minute "stalls" that /tline renders as long
tool runs); the client's auto-approver answers in milliseconds once the
event finally arrives, so the approval decision itself is never in doubt —
only its delivery is.

## Mechanism (all API facts proven on opencode 2.0.28)

* **declare** — the TUI half (`tui.js`) reads the launch argv (`--auto` and
  the hidden aliases `--yolo` / `--dangerously-skip-permissions`) and
  announces `{clientID, mode}` to the server half over RPC
  (`apu-unstuck.declare`), heartbeated every 30 s.
* **detect** — the server half (`index.js`) polls
  `ctx.permission.list({sessionID})` for known sessions and registers
  `ctx.permission.hook` spellings as a fast path.
* **learn** — session ids from `ctx.session.hook("prompt"/"model.request")`
  and from a loopback `GET /api/session` enumeration backstop (so a plugin
  reload mid-stall still finds the parked ask).
* **release** — `ctx.permission.reply({sessionID, requestID, decision:"once"})`
  after `graceMs`.

## Safety contract

The plugin never makes a permission decision of its own — it only replays
the decision the client would have made instantly:

* zero live declarations ⇒ inert (silence is always the safe answer);
* ANY live declaration says `normal` ⇒ inert — the ask waits for the user
  indefinitely, exactly like stock opencode;
* all declarations say `auto` but the ask is younger than `graceMs`
  (default 10 s) ⇒ inert — when delivery works the real auto-approver
  answers in single-digit ms, so anything still pending past the grace
  period is provably lost in transit;
* the decision defaults to `"once"`: no persistent rules, no `"always"`,
  nothing written to `permission_saved`.  Keep the `decision` option at
  `"once"` to preserve that guarantee; any other value is an explicit opt-in
  to persistent replies.  Every action is logged.

## Options

Configuration is read from
`$XDG_CONFIG_HOME/opencode/plugin-options/auto-permission-unstuck.json`
(default `~/.config/opencode/plugin-options/auto-permission-unstuck.json`),
with an `options.json` next to `index.js` as a fallback. Registration options
are not consulted. See `options.example.json` for a template.

```json
{
  "graceMs": 10000,      // an ask must be at least this old
  "pollMs": 3000,        // pending-ask poll interval
  "clientTtlMs": 180000, // declaration expiry (TUI death => inert)
  "decision": "once",
  "seedClients": []      // [{clientID, mode}] for tests / headless use
}
```

## Log

`auto-permission-unstuck.log` in OpenCode's temporary directory — one JSON line per declare,
watch, ask.seen and released event.

## Known limitation

A palette toggle from auto⇄normal *after* launch is not observable from
plugin space (the mode store is TUI-private; `autoAccept` state lives in an
internal sync store).  The declaration therefore reflects the launch argv.
The grace period bounds the exposure: within it the stock dialog is still
the user's to answer.

## Tests

`node --test tests/auto-permission-unstuck-shared.test.mjs` — mode parsing, request-id clock
decoding against forensics calibration pairs, the release-policy matrix
(normal/mixed/unknown ⇒ never; young ⇒ never; all-auto + old ⇒ release).

## Temporary files

Logs use `os.tmpdir()/opencode`, matching `opencode debug paths tmp`.
This honors `TMPDIR` and otherwise uses the platform's default temporary
directory; the directory is created as needed. No launcher is required.
