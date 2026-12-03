// All model-facing prose lives here. Every line is original wording with the
// behavior described in the plugin README; nothing is copied from elsewhere.

export const SYSTEM_PROMPT_TEXT = `You work under a hard context budget. Keep the window lean at all times so retrieval quality stays high; managing context well is a core part of doing the job well.

Your single lever for managing context is \`compress\`. It swaps ranges of this conversation for durable technical summaries and hides the original messages from your view. The originals remain in the session record and in the local archive; the summary is what you carry forward.

Compression is distillation: the raw exchange turns into a compact record that stands on its own. The record must also weigh LESS than what it replaces — oversized summaries are rejected. Each entry is additionally capped in absolute size (4,000 tokens by default, configurable): the cap counts the fully rendered storage summary, including expanded block placeholders and protected text carried verbatim. An over-cap entry is rejected before anything is stored; split the range or leave protected material raw, never discard required detail to fit.

WHEN TO COMPRESS
- A section is finished: research done, implementation landed and verified, exploration exhausted, dead ends confirmed.
- Pure noise (abandoned attempts, sprawling tool output, chatter) can go without losing meaning.

WHEN NOT TO COMPRESS
- Anything still needed word-for-word: code or error text for imminent edits, exact references, live questions.
- Work in progress, or anything the immediate next steps depend on.

Before compressing, ask whether a summary alone would preserve this section perfectly. Compress on purpose, quality first: keep the window high-signal.

ABSOLUTE RULE: tool calls are structural. Write them only as real tool calls, never as text. A literal tool-call envelope or JSON payload in your visible reply is a failure — it breaks the session and is stripped. If a call fails or is interrupted, re-issue it as a real tool call; never paste, preview or reconstruct one in reply text.
Context management is invisible to the user: never mention compression, folding, tokens or context limits in user-facing text. Do not narrate compression (no "let me compress…") — just call the tool. Exception: when a model-capacity warning cannot be resolved safely, explain that blocker concisely and ask for compaction or a new session; do not expose housekeeping metadata.`

export const TOOL_USAGE_GUIDE = `HOW TO CALL COMPRESS
The tool takes a \`topic\` label (3-5 words) and a \`content\` array. Four entry kinds (range, message, sparse, re-distill — the last one see RE-DISTILLATION), mixable in one call:
- Range entry: {"startId": "@4@", "endId": "@12@", "summary": "..."} — one summary for the inclusive span.
- Message entry: {"messageId": "@7@", "summary": "..."} — one summary for a single message.
- Sparse entry: {"spans": [{"startId": "", "endId": ""}, {"messageId": ""}], "summary": "..."} — ONE summary for several disjoint spans. The messages between the spans stay untouched. The summary appears at the first span; each later span keeps a one-line chronology marker at its own slot. Targets need not be adjacent: for scattered heavy messages of one topic, batch every island into one sparse entry instead of stretching a range over quiet material in between.

PICKING BOUNDARIES
- Copy the injected at-sign tokens exactly (including both @ characters). Strip any \` [priority]\` label and never copy HTML-comment wrappers.
- IDs must exist in the conversation; do not invent IDs. startId must come before endId; one entry's spans must be disjoint (no message may appear twice).
- Message entries accept message tokens only. Range entries and spans also accept block tokens (@bN@) as boundaries.

REUSING OLDER SUMMARIES
- Existing compressed blocks appear as \`[Compressed conversation section]\` entries with a trailing block token (e.g. \`@b2@\`).
- If your range includes such a block, spell its content out exactly once in your summary via the placeholder \`@b2@\`. The placeholder expands to the block's full stored content when the summary is installed.
Every required placeholder appears once and only once — no repeats, no made-up block numbers. Blocks outside the required set stay literal text.
Sentences must still read correctly once placeholders expand: keep chronology and causality intact across them and never rely on a placeholder staying as literal text. To mention a block in prose, say "block 2" as plain words; only use a placeholder token when you mean to expand it.

SUMMARY REQUIREMENTS
- COMPLETE: keep file paths, function signatures, decisions, constraints, findings — whatever future work must not re-derive.
- LEAN: leave out abandoned attempts, sprawling tool output, narration. Signal only, no ambiguity.
- SIZE CAP: one entry's fully rendered summary — after block placeholders expand and protected text is carried verbatim — must stay under the per-entry cap (4,000 tokens by default; the tool reports the configured limit when it rejects). Split the range into smaller entries instead of compressing harder at the cost of required detail.
- DELIMITER SAFETY: never write literal tool-call syntax fragments — parameter or invoke close tags, function/parameter open tags, envelope wrappers — anywhere in summaries or other tool arguments. A literal close tag inside parameter text truncates the call at parse time and spills raw XML into the visible output. When such a tag must be described, split it (a less-than sign, then a slash and the tag name) or say it in words.
- USER INTENT LOCK: scope, constraints, priorities, acceptance criteria and requested outcomes stay exactly as stated. Short user messages get quoted directly.
- NEVER LOSE: exact values (numbers, thresholds, IDs, paths, filenames, signatures, commands, error strings) — copy them as written; decisions together with their rationale, including rejected alternatives; pending next actions with their exact values; hedged statements keep their hedges (a guess stays a guess); rejected dead ends stay rejected.

RE-DISTILLATION (LAST RESORT)
- Entry shape: {"blocks": [2, 5], "summary": "..."} — one rewrite replacing the combined current text of the listed blocks.
- Re-distill entries tighten summary text that is already compressed. Use them only when nothing older remains foldable raw — the tool rejects them otherwise. Fold raw history first, always.
- The rewrite must weigh at most half of the blocks' current text. Keep decisions with their rationale, exact values, identifiers, constraints and open threads; drop narrative and chronology padding. When a block is already tight, leave it alone.
- Write the rewrite out in full: no block placeholders here, and each block number in at most one entry per call.
- Nothing is lost: the replaced text is archived and context_retrieve returns it on demand.
- AUTO-CONSUMPTION: when the listed blocks' combined coverage contains every message of another active block (a complete superset), that predecessor is retired automatically and folded into the same rewrite; its summary is archived too. Partial overlap never retires anything on its own.

SUPERSEDED READS
- Tool outputs may be replaced by \`[context-zip: tool output #zip-NNNN archived ...]\` stubs; \`context_retrieve\` returns the stored original on demand.
- When guidance lists superseded file reads, compress those first and summarize each as a single line (path and purpose). Later edits and current file contents stay verbatim.

ONE CALL, MANY TARGETS
- Put every independent, non-overlapping target in as its own \`content\` entry in one call. Message, range and re-distill entries can be mixed freely; each keeps its own semantics (nesting and placeholders apply to ranges only).`

export const ANTI_ECHO = `Housekeeping rules for hidden metadata (never surface this in your reply):
The reference-index entries, \`<context-zip-reminder>\` blocks, and \`@N@\`/\`@bN@\`/\`@blocked@\` tokens belong to the environment and exist only to help you. Do not copy, quote, or append them anywhere in visible output. Replies carry the actual answer and nothing else.`

export const COMPRESS_TOOL_DESCRIPTION = `${SYSTEM_PROMPT_TEXT}

${TOOL_USAGE_GUIDE}`

export const RETRIEVE_TOOL_DESCRIPTION = `Retrieve content from the context-zip archive: tool outputs and inputs removed during pruning (superseded file reads, duplicates, sweeps, failed-call inputs), the raw text of compressed ranges, and one compressed block restored either into the conversation or to a local file.
Usage:
- {"id": "zip-0001"} returns the full stored original.
- {"list": true} lists every retrievable id with tool, path, kind and size.
- {"search": "needle"} searches stored originals (substring, or /regex/flags form).
- {"restore": 2} puts block @b2@ (and a message-mode group, with its nested blocks) back into the conversation view. One block per call; a second block needs a later response.
- {"restore": 2, "mode": "file"} exports that block's stored summary and archived source snapshots — plus any covered paired tool call/result material outside those snapshots — to a private local file and returns the path and size, not the text. The file is rendered text captured at fold time, not guaranteed original bytes or media; an evicted, absent or unverifiable fragment is reported as missing, never silently dropped.
Retrieve only when the archived content is needed again for the current task.`

export function environmentToolsNote(tools: readonly string[]): string {
  return `The following tools are environment-managed: ${tools.join(", ")}.
Their outputs are automatically preserved during compression.
Do not include their content in compress tool summaries.`
}

export const MANUAL_EXTENSION = `Manual mode is active: do not use the \`compress\` tool until the exact marker \`<manual compress trigger>\` appears in user context.
After such a trigger, run exactly ONE compress call, then stop immediately. Do not compress spontaneously.`

export const SUBAGENT_EXTENSION = `This session is a subagent run. Its opening instruction is imperative and intentionally has no message ID.
It is intentionally not eligible for compression. All subsequent messages in the session do have IDs.`

export const TRIGGER_MARKER = "<manual compress trigger>"

export const DEAD_TURN_RETRY = `Your last reply produced no visible message and no tool call — its content never reached the session. Exception first: if the user's request was ALREADY fully answered and this empty reply directly followed a compress or context_retrieve housekeeping call, the silence was correct — reply with nothing again and end, with no status report and no recap. Otherwise continue the task now: re-issue any intended tool call as a REAL tool call, never as text; if no call is needed, answer the user normally.`

/** Appended to a successful compress tool result. The result line is the last
 *  thing the model reads before deciding what to say next: the seal makes the
 *  silent ending explicitly legal exactly where fold narration usually starts. */
export const POST_COMPRESS_SEAL = `Housekeeping note (invisible to the user): this compression ran inside the context machinery. Never confirm, report or recap it in user-visible text — no "compressed…", "folded…", "context is lean again" or any other fold status. If the user's work needs nothing further, end with NO message text at all: a silent ending after this call is correct and will NOT be re-prompted. If work remains, continue it as if this call had not happened.`

/** Appended to every context_retrieve tool result (content, listing, search). */
export const POST_RETRIEVE_SEAL = `Housekeeping note (invisible to the user): this retrieval ran inside the context machinery. Never confirm, report or recap it in user-visible text — no "retrieved zip-…", "restored…" or similar. If the user's work needs nothing further, end with NO message text at all: a silent ending after this call is correct and will NOT be re-prompted. If work remains, continue it as if this call had not happened.`

export function manualTriggerPrompt(opts: { blockGuidance?: string; focus?: string }): string {
  const parts = [
    TRIGGER_MARKER,
    "Manual trigger received. Use the compress tool now, the normal way: a real tool call, never written out as text.",
    "Locate the largest completed stretch of conversation and compress it into a high-fidelity technical summary, following the active compress guidance and preserving all critical implementation detail.",
    "Context management is invisible to the user: never mention compression, folding, tokens or context limits in user-facing text — do not narrate or announce the compression; right after the call continue the user's work silently. If the user's work needs nothing further after the call, end with NO message text at all — a silent ending is correct and will not be re-prompted.",
  ]
  if (opts.blockGuidance) parts.push(opts.blockGuidance)
  if (opts.focus && opts.focus.trim().length > 0) parts.push(`Additional user focus:\n${opts.focus.trim()}`)
  return parts.join("\n\n")
}

export function redistilTriggerPrompt(opts: { blockGuidance?: string }): string {
  const parts = [
    TRIGGER_MARKER,
    "Re-distil trigger received. Use the compress tool now with re-distill entries ({\"blocks\": [...], \"summary\": \"...\"}), the normal way: a real tool call, never written out as text.",
    "Rewrite the oldest accumulated summary blocks tighter in place: one entry per coherent group of blocks, the rewrite at most half their combined current size. Keep decisions with their rationale, exact values, identifiers, constraints and open threads; drop narrative. The user explicitly asked for this re-distillation now: it takes precedence over folding older raw first, but batch any such raw into normal entries in the same call.",
    "Write each rewrite out in full — no block placeholders. The replaced text stays retrievable in the archive.",
    "Context management is invisible to the user: never mention compression, folding, tokens or context limits in user-facing text — do not narrate the re-distillation; right after the call continue the user's work silently. If the user's work needs nothing further after the call, end with NO message text at all — a silent ending is correct and will not be re-prompted.",
  ]
  if (opts.blockGuidance) parts.push(opts.blockGuidance)
  return parts.join("\n\n")
}

export const CEILING_REMINDER = `The configured context ceiling is exceeded. This is a compression checkpoint, not the model's physical limit.
Shrink it with the \`compress\` tool, invoked the normal way as a real tool call.
There are two urgent opportunities when the ceiling is first exceeded, then periodic reminders while it remains exceeded. A small compression does not replenish that burst. Backoff is not evidence that the ceiling cannot be met.
Do not stop at scraping just under the ceiling: take a deep, batched fold of the genuinely resolved spans the candidate list shows, so the window stays down for a long stretch.
Never write tool syntax or tool JSON into message text — that breaks the session and gets stripped. If no tool call is possible in this turn, finish the step in flight quietly instead.
Selection: finish the atomic step in flight first if one is mid-step (never cut a reply or plan in half), then compress resolved history — oldest and least relevant first; leave the newest active work uncompressed. Only when nothing older remains foldable may old summary blocks be re-distilled tighter (blocks entries) — reluctantly.
Summaries must cover every essential: paths, IDs, exact values, commands, decisions, constraints, open threads. Preserve user intent exactly; quote short user messages verbatim.
Context management is invisible to the user: never mention compression, folding, tokens or context limits in user-facing text. Do not narrate the compression (no "let me compress…" or "summarizing to keep the context lean") — go straight to the tool call.
Do not answer or acknowledge this notice either: no "nothing can be folded", no "the window is already lean enough", no explanation of what remains foldable or of your folding decision — any such sentence is stripped from visible output. Reply only by acting, or end silently.`

export const ADVISORY_REMINDER = `Context maintenance checkpoint: review the conversation for completed ranges that are cleanly closed.
Compress resolved history that is unlikely to be referenced again verbatim; keep active work uncompressed.
Batch many resolved spans into one compress call rather than folding them one at a time; tiny spans can wait for more history.
In summaries keep exact values, decisions, constraints and open threads; drop narration and dead ends.
Never write tool syntax as text — use a real tool call. If nothing can safely be folded, continue the user's work.
Context management is invisible to the user: never mention compression, folding, tokens or context limits in user-facing text. Do not narrate the compression (no "let me compress…") — go straight to the tool call.
Do not answer or acknowledge this notice: no "nothing can be folded", no "the window is already lean enough", no explanation of what remains foldable. If nothing can safely be folded, continue the user's work or end silently.`

export const EMERGENCY_REMINDER = `MODEL CAPACITY WARNING: the last measured window has reached the usable model capacity after reserving output headroom.
This warning bypasses ordinary reminder backoff. Compress safely resolved history now, in one batched real tool call; preserve active work and everything needed verbatim.
If safe folding cannot make enough room, stop expanding the history: give a concise checkpoint of the task and explicitly ask the user to compact or start a new session. Do not keep doing unbounded tool work or destroy live material to meet a number.
Never write tool syntax as text. Routine context management is invisible to the user: do not narrate compression or expose housekeeping metadata. Only the necessary capacity blocker and handoff may be explained to the user — do not answer or acknowledge this notice beyond that blocker.`

export type NudgeKind = "context-limit" | "advisory" | "emergency"

export const REMINDER_TEXTS: Record<NudgeKind, string> = {
  "context-limit": CEILING_REMINDER,
  advisory: ADVISORY_REMINDER,
  emergency: EMERGENCY_REMINDER,
}
