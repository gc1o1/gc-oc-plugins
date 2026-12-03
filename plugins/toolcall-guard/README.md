# toolcall-guard

Guards against degenerate tool-call loops. An autoregressive model can
degenerate into streams of empty-argument or identical tool calls (hundreds per
turn). This plugin intercepts every tool call **before** it executes and turns
the meltdown into one cheap, model-visible rejection the model can correct.

The guard's rule evaluation is fail-open: errors there are swallowed and
logged, so a guard-logic bug cannot block a legitimate tool call. (A failure
while looking up per-session state is not caught.)

## Rules

1. **Empty/missing arguments** — if the tool's schema declares required input
   properties and the call supplies none/empty values, the call is rejected
   before it runs:
   `toolcall-guard: <tool> called with missing or empty argument "x". Nothing ran. Re-issue the call with concrete arguments; do not repeat it unchanged.`
   Tools with an unknown schema are not guessed at: their first empty call is
   left to the core validator, and if its `Missing key`/`Required` error reveals
   the required properties, later empty calls are flagged. Schemas that cannot
   be parsed at all are never flagged.
2. **Duplicate suppression** — the same tool with identical arguments (key-order
   independent) is suppressed while the first call is in flight, or within
   `dedupeWindowMs` of its completion. Parallel fan-outs that accidentally
   repeat a call collapse to one execution (identical script-`execute` blocks
   are deduplicated the same way).
3. **Failure streak** — after `streakFails` consecutive failures of the same
   tool + identical arguments (within `streakTtlMs`), further unchanged retries
   are rejected: `STOP repeating it - change the arguments...`.
4. **Tripwire (circuit breaker)** — `tripwire` guard rejections within
   `tripwireWindowMs` mean the session is looping: every further tool call is
   rejected with `LOOP DETECTED` until the burst passes (self-healing; no
   permanent lockout). At the tripwire one steering note is injected into the
   session (`delivery: "steer"`), and at `tripwire × interruptFactor` rejections
   the runaway turn is interrupted (`interruptFactor: 0` disables).

Rejections surface to the model as ordinary failed tool calls carrying the
guard's message, so the model sees why and can re-issue a corrected call —
exactly the "missing argument, re-issue" behavior requested.

## Options

Configuration is read from `$XDG_CONFIG_HOME/opencode/plugin-options/toolcall-guard.json`
(default `~/.config/opencode/plugin-options/toolcall-guard.json`). An
`options.json` next to the plugin is used as a fallback, and options passed at
registration win over both. See `options.example.json` for a template.

| key | default | meaning |
|---|---|---|
| `tools` | `[]` | tools that skip rules 1–3 (rule 4 still applies) |
| `dedupeWindowMs` | `1500` | identical-call suppression window |
| `streakFails` | `3` | unchanged failures before rejection |
| `streakTtlMs` | `600000` | streak memory |
| `tripwire` | `8` | rejections/min that trip the circuit breaker |
| `tripwireWindowMs` | `60000` | tripwire window |
| `interruptFactor` | `2` | interrupt at `tripwire × factor` rejections (0 = never) |
| `steerAtTripwire` | `true` | inject one steering note when the trip fires |

## Design notes

- Pure logic lives in `shared.js` (`State`, `emptyReason`, `schemaRequired`,
  `stableStringify`) and is fully unit-tested; `index.js` only wires OpenCode
  hooks (`execute.before` to reject, `execute.after` to record outcomes).
- Schema resolution is layered. `schemaRequired` understands raw JSON schemas,
  schema factory functions, zod (`toJSONSchema`/`safeParse`), Standard
  Schema (`~standard`) and the Effect-Schema struct stubs the registry
  actually stores (`ast.propertySignatures`, optional types marked by
  `context.isOptional`). As a last resort the validator is asked to validate
  `{}` and its top-level issue paths are taken as required keys. At hook time
  unknown tools are resolved lazily from the tool registry (re-checked at most
  every 30s while unknown), and the core validator's own `Missing key`
  complaints teach the guard a tool's required keys after the first invalid
  call. Tools added by other plugins are invisible to registry listings, so
  for those the first empty call gets the core validator's message and every
  later one gets the guard's. Unparseable schemas are never flagged — the
  guard refuses to guess.
- The rejection is thrown from `execute.before`; OpenCode's tool pipeline maps a
  hook failure to `Tool.Error`, i.e. a failed tool call whose message the model
  sees. Interception happens before schema validation, so empty-argument
  meltdowns get the guard's actionable message instead of the generic
  "Invalid arguments".
- State is per session; hung in-flight calls stop blocking retries after ~15s.

## Tests

```sh
node --test tests/*.test.mjs
```

Debug log: `${TMPDIR:-/tmp}/opencode/toolcall-guard.log`.
