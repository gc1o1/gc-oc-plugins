// Unit tests for msg-summary/shared.js (pure helpers).
import test from "node:test"
import assert from "node:assert/strict"
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  readlinkSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  buildSummaryPrompt,
  buildSummaryRequest,
  buildSessionSummaryPrompt,
  buildTaskDigestPrompt,
  buildViewSummaryPrompt,
  clipHeadTail,
  coversScreen,
  isAckPrompt,
  clampOffset,
  classifyClick,
  clickTarget,
  clipText,
  extractMessageID,
  flattenTree,
  hostSyntaxScopes,
  isRightClick,
  isThoughtPartType,
  marqueeMatch,
  messageID,
  messageLabel,
  messageParts,
  messageRole,
  messageText,
  normalizeVerbosity,
  parsePartRef,
  parseSgrMouse,
  partText,
  pickMessageForClick,
  pickSessionForClick,
  pinSummaryTarget,
  pickSummaryModel,
  precedingContext,
  probeLine,
  sessionTranscriptText,
  spaceListItems,
  summaryLabel,
  summaryModelRowFor,
  targetTag,
  taskTurnText,
  TASK_TOOL_CLIP,
  TASK_TURN_CAP,
  thoughtBodyEvidence,
  thoughtText,
  toModelRef,
  VERBOSITY_LEVELS,
  viewDigestAllowed,
  viewRootOf,
  viewText,
  wrapText,
  applySummaryModelChoice,
  readOptionsFile,
  summaryEffortChoices,
  summaryModelRows,
  userOptionsPath,
  writeSummaryOptions,
} from "../shared.js"

test("messageText: flat user shape", () => {
  assert.equal(messageText({ type: "user", text: "hello world" }), "hello world")
})

test("messageText: assistant content shape joins text parts, skips tools", () => {
  const msg = {
    type: "assistant",
    content: [
      { type: "text", text: "part one" },
      { type: "tool", name: "bash" },
      { type: "text", text: "part two" },
    ],
  }
  assert.equal(messageText(msg), "part one\npart two")
})

test("messageText: older {info, parts} shape", () => {
  const msg = { info: { role: "assistant" }, parts: [{ type: "text", text: "old shape" }] }
  assert.equal(messageText(msg), "old shape")
})

test("messageText: no text anywhere", () => {
  assert.equal(messageText({ type: "assistant", content: [{ type: "tool" }] }), "")
  assert.equal(messageText(undefined), "")
})

test("messageRole and messageID across shapes", () => {
  assert.equal(messageRole({ type: "user", text: "x" }), "user")
  assert.equal(messageRole({ info: { role: "assistant" } }), "assistant")
  assert.equal(messageID({ id: "msg_1" }), "msg_1")
  assert.equal(messageID({ info: { id: "msg_2" } }), "msg_2")
  assert.equal(messageID({}), undefined)
})

test("messageLabel clips long first lines", () => {
  const label = messageLabel({ type: "user", text: "a".repeat(100) }, 3)
  assert.ok(label.startsWith("3: user — "))
  assert.ok(label.length < 80, `label too long: ${label.length}`)
})

test("clipText: keeps short text, ellipsizes long text to max", () => {
  assert.equal(clipText("short", 10), "short")
  assert.equal(clipText("0123456789", 10), "0123456789")
  assert.equal(clipText("0123456789ABC", 10), "012345678…")
  assert.equal(clipText("abc", 1), "…")
  assert.equal(clipText("abc", 0), "abc") // degenerate max: no clip
  assert.equal(clipText(undefined, 5), "")
  // The header budget math: a max label must leave room for "esc".
  const label = clipText(messageLabel({ type: "user", text: "a".repeat(100) }, 12), 68)
  assert.equal(label.length, 68)
  assert.ok(label.endsWith("…"))
})

test("buildSummaryPrompt: role + text included, long text truncated", () => {
  const p = buildSummaryPrompt({ text: "x".repeat(30_000), role: "assistant" })
  assert.ok(p.includes("Message role: assistant"))
  assert.ok(p.includes('"'.repeat(3) + "\nx"))
  assert.ok(p.length < 27_000, `prompt too long: ${p.length}`)
})

test("normalizeVerbosity: known ids pass, junk falls back to brief", () => {
  assert.deepEqual(VERBOSITY_LEVELS.map((l) => l.id), ["brief", "normal", "detailed"])
  assert.equal(normalizeVerbosity("brief"), "brief")
  assert.equal(normalizeVerbosity("DETAILED"), "detailed")
  assert.equal(normalizeVerbosity("longer"), "detailed")
  assert.equal(normalizeVerbosity("LONGER"), "detailed")
  assert.equal(normalizeVerbosity("medium"), "normal")
  assert.equal(normalizeVerbosity("MEDIUM"), "normal")
  assert.equal(normalizeVerbosity("verbose"), "brief")
  assert.equal(normalizeVerbosity(undefined), "brief")
  assert.deepEqual(VERBOSITY_LEVELS.map((l) => l.title), ["Brief", "Medium", "Longer"])
})

test("buildSummaryPrompt: verbosity changes the length instruction", () => {
  const brief = buildSummaryPrompt({ text: "x", verbosity: "brief" })
  const medium = buildSummaryPrompt({ text: "x", verbosity: "normal" })
  const detailed = buildSummaryPrompt({ text: "x", verbosity: "detailed" })
  const def = buildSummaryPrompt({ text: "x" })
  assert.ok(brief.includes("under 15 words"))
  assert.ok(brief.includes("SHORTEST level"))
  assert.ok(medium.includes("3-6 short sentences"))
  assert.ok(medium.includes("longer than brief, shorter than the detailed"))
  assert.ok(detailed.includes("up to 12 short sentences"))
  assert.ok(def.includes("under 15 words"), "default verbosity is brief")
  assert.ok(def.includes("Format the digest as Markdown"))
  assert.ok(def.includes("QUOTED DATA"))
  assert.notEqual(brief, detailed)
})

test("buildSummaryPrompt: first-person voice, context block optional", () => {
  const p = buildSummaryPrompt({
    text: "hello",
    role: "assistant",
    context: [{ role: "user", text: "the earlier ask" }],
  })
  assert.ok(p.includes("first person"))
  assert.ok(!p.includes("Summarize just this"))
  assert.ok(p.includes("Preceding exchange"))
  assert.ok(p.includes("- user:"))
  assert.ok(p.includes("the earlier ask"))
  assert.ok(p.indexOf("Preceding exchange") < p.indexOf("Message role:"))
  const no = buildSummaryPrompt({ text: "hello" })
  assert.ok(!no.includes("Preceding exchange"))
  assert.ok(no.includes("first person"))
})

test("buildSummaryPrompt: thought voice is first person too", () => {
  const p = buildSummaryPrompt({ text: "x", kind: "thought" })
  assert.ok(p.includes("I worked out"))
  assert.ok(p.includes("Reasoning passage:"))
})

test("precedingContext: walks back, skips empties, clips, honors count", () => {
  const msgs = [
    { type: "user", text: "alpha" },
    { type: "assistant", content: [{ type: "text", text: "b".repeat(500) }] },
    { type: "idle" },
    { type: "user", text: "gamma" },
    { type: "assistant", text: "delta" },
  ]
  const rows = precedingContext(msgs, 4)
  assert.deepEqual(rows.map((r) => r.role), ["assistant", "user"])
  assert.equal(rows[1].text, "gamma")
  assert.equal(rows[0].text.length, 240)
  assert.deepEqual(precedingContext(msgs, 4, { count: 1 }).map((r) => r.text), ["gamma"])
  assert.deepEqual(precedingContext(msgs, 4, { count: 0 }), [])
  assert.deepEqual(precedingContext(msgs, 0), [])
  assert.deepEqual(precedingContext("nope", 1), [])
  assert.deepEqual(precedingContext(msgs, 99).map((r) => r.text), ["gamma", "delta"])
})

test("parseSgrMouse: right button down/up", () => {
  const down = parseSgrMouse("\x1b[<2;45;12M")
  assert.deepEqual(
    { type: down.type, buttonName: down.buttonName, x: down.x, y: down.y },
    { type: "down", buttonName: "right", x: 45, y: 12 },
  )
  assert.ok(isRightClick(down))
  const up = parseSgrMouse("\x1b[<2;45;12m")
  assert.equal(up.type, "up")
  assert.ok(!isRightClick(up))
})

test("parseSgrMouse: left click, drag, wheel, non-mouse", () => {
  assert.equal(parseSgrMouse("\x1b[<0;1;1M").buttonName, "left")
  assert.ok(!isRightClick(parseSgrMouse("\x1b[<0;1;1M")))
  assert.equal(parseSgrMouse("\x1b[<32;5;5M").type, "drag")
  assert.equal(parseSgrMouse("\x1b[<65;5;5M").buttonName, "wheel_down")
  assert.equal(parseSgrMouse("\x1b[<64;5;5M").buttonName, "wheel_up")
  assert.equal(parseSgrMouse("hello"), undefined)
})

test("pickMessageForClick: message id embedded in the row id", () => {
  const msgs = [{ id: "msg_abc", text: "one" }, { id: "msg_def", text: "two" }]
  const chain = [{ id: "row-msg_def-x", siblingIndex: 0, siblingCount: 2 }]
  const hit = pickMessageForClick(chain, msgs)
  assert.equal(hit.index, 1)
  assert.match(hit.reason, /msg_def/)
})

test("pickMessageForClick: 1:1 sibling order fallback", () => {
  const msgs = [{ id: "a", text: "1" }, { id: "b", text: "2" }, { id: "c", text: "3" }]
  const chain = [
    { id: "textnode", siblingIndex: 2, siblingCount: 3 },
    { id: "transcript", siblingIndex: 0, siblingCount: 1 },
  ]
  const hit = pickMessageForClick(chain, msgs)
  assert.equal(hit.index, 2)
  assert.equal(hit.message.id, "c")
})

test("pickMessageForClick: unidentified returns undefined", () => {
  const msgs = [{ id: "a", text: "1" }]
  assert.equal(pickMessageForClick([{ id: "box", siblingIndex: 0, siblingCount: 7 }], msgs), undefined)
  assert.equal(pickMessageForClick([], msgs), undefined)
  assert.equal(pickMessageForClick([{ id: "a" }], []), undefined)
})

test("messageParts + partText + thoughtText: reasoning extraction", () => {
  const msg = {
    type: "assistant",
    content: [
      { type: "reasoning", text: "thinking part one" },
      { type: "text", text: "the answer" },
      { type: "reasoning", thinking: "thinking part two" },
      { type: "tool" },
    ],
  }
  assert.equal(messageParts(msg).length, 4)
  assert.equal(partText(msg.content[0]), "thinking part one")
  assert.equal(partText(msg.content[2]), "thinking part two")
  assert.equal(partText({ type: "text" }), "")
  assert.equal(messageText(msg), "the answer")
  assert.equal(isThoughtPartType("reasoning"), true)
  assert.equal(isThoughtPartType("Thinking"), true)
  assert.equal(isThoughtPartType("text"), false)
  assert.equal(thoughtText(msg), "thinking part one\nthinking part two")
  // index pinning: thought-only position and whole-message position
  assert.equal(thoughtText(msg, 0), "thinking part one")
  assert.equal(thoughtText(msg, 2), "thinking part two")
  assert.equal(thoughtText(msg, 1), "thinking part two")
  // unpinnable index falls back to the joined thoughts
  assert.equal(thoughtText(msg, 9), "thinking part one\nthinking part two")
  assert.equal(thoughtText({ type: "user", text: "hi" }), "")
  assert.equal(thoughtText(undefined), "")
})

test("thoughtText: host part ordinals are per-type, legacy global index still works", () => {
  // The host's session-part id "reasoning:1" means the SECOND reasoning part,
  // even though it sits at whole-message position 3.
  const msg = {
    type: "assistant",
    content: [
      { type: "text", text: "visible answer" },
      { type: "reasoning", text: "first thought" },
      { type: "tool", tool: "bash" },
      { type: "reasoning", text: "second thought" },
    ],
  }
  assert.equal(thoughtText(msg, 1), "second thought")
  assert.equal(thoughtText(msg, 0), "first thought")
  // A legacy whole-message index that lands on reasoning is still honoured.
  assert.equal(thoughtText(msg, 3), "second thought")
  // Out-of-range pins fall back to the joined reasoning, not the text.
  assert.equal(thoughtText(msg, 9), "first thought\nsecond thought")
  // Older {info, parts} shape and `thinking` key still resolve.
  assert.equal(
    thoughtText({ info: { role: "assistant" }, parts: [{ type: "thinking", thinking: "old shape" }] }),
    "old shape",
  )
})

test("parsePartRef: host session-part ids parse, others do not", () => {
  assert.deepEqual(parsePartRef("session-part:msg_abc123:reasoning:1"), {
    messageID: "msg_abc123",
    type: "reasoning",
    index: 1,
    partID: "reasoning:1",
  })
  assert.deepEqual(parsePartRef("session-part:msg_abc123:text:0"), {
    messageID: "msg_abc123",
    type: "text",
    index: 0,
    partID: "text:0",
  })
  // A tool part id is kept generic — never a reasoning target.
  assert.deepEqual(parsePartRef("session-part:msg_abc123:prt_9f8e7d"), {
    messageID: "msg_abc123",
    type: "part",
    partID: "prt_9f8e7d",
  })
  assert.equal(parsePartRef("msg_abc123"), undefined)
  assert.equal(parsePartRef("session-part:msg_abc123"), undefined)
  assert.equal(parsePartRef("session-part:msg_abc123:"), undefined)
  assert.equal(parsePartRef(undefined), undefined)
})

test("pickMessageForClick: thought part ref rides along", () => {
  const msgs = [{ id: "msg_abc", content: [{ type: "reasoning", text: "hmm" }] }]
  const hit = pickMessageForClick(
    [{ id: "text-1" }, { id: "session-part:msg_abc:reasoning:0" }, { id: "msg_abc" }],
    msgs,
  )
  assert.equal(hit.index, 0)
  assert.deepEqual(hit.part, { messageID: "msg_abc", type: "reasoning", index: 0, partID: "reasoning:0" })
  // heuristic guess for thought-ish ids without a session-part ref
  const guessed = pickMessageForClick([{ id: "thinking-block-3" }, { id: "msg_abc" }], msgs)
  assert.equal(guessed.part.guessed, true)
  assert.equal(guessed.part.type, "reasoning")
  // plain text row: the part ref is NOT a thought
  const plain = pickMessageForClick([{ id: "session-part:msg_abc:text:0" }], msgs)
  assert.equal(plain.part.type, "text")
})

test("clickTarget: explicit parts win; a bare row with reasoning is still a message", () => {
  const thinking = {
    id: "msg_abc",
    content: [
      { type: "reasoning", text: "hmm" },
      { type: "text", text: "42" },
    ],
  }
  const plain = { id: "msg_def", text: "hello" }
  // THE regression: right-clicking the visible answer on a message that also
  // has reasoning used to target the reasoning passage.  A bare message-id
  // row with no thought evidence is the message.
  const bare = pickMessageForClick([{ id: "text-7" }, { id: "msg_abc" }], [thinking, plain])
  assert.equal(bare.part, undefined)
  assert.equal(clickTarget(bare), "message")
  assert.equal(clickTarget(bare, [{ id: "text-7", text: "42" }]), "message")
  // A reasoning session-part row → thought, with its ordinal.
  const part = pickMessageForClick([{ id: "session-part:msg_abc:reasoning:0" }], [thinking, plain])
  assert.equal(clickTarget(part), "thought")
  assert.equal(part.part.index, 0)
  // The text session-part row → message, even when the chain also mentions a
  // thought-ish container.
  const text = pickMessageForClick([{ id: "session-part:msg_abc:text:0" }], [thinking, plain])
  assert.equal(clickTarget(text), "message")
  assert.equal(
    clickTarget(text, [{ id: "session-part:msg_abc:text:0", text: "42" }, { id: "thought-group" }]),
    "message",
  )
  // The thought toggle header carries no part ref; its own label is the
  // positive evidence that preserves explicit reasoning targeting.
  assert.equal(clickTarget(bare, [{ id: "box-1", text: "+ 12 thoughts, 10 reads, 10 tools" }]), "thought")
  assert.equal(clickTarget(bare, [{ id: "box-2", text: "Thinking…" }]), "thought")
  assert.equal(clickTarget(bare, [{ id: "box-3", text: "Thought: checking the cache · 2 steps" }]), "thought")
  // Prose that merely starts with a thought word is not a toggle header.
  assert.equal(clickTarget(bare, [{ id: "text-9", text: "Thinking about the cache layout" }]), "message")
  assert.equal(clickTarget(bare, [{ id: "text-9", text: "Thought experiments are cheap here" }]), "message")
  // A tool part row summarizes the visible message, never the reasoning just
  // because the message has some.
  const toolPart = pickMessageForClick([{ id: "session-part:msg_abc:prt_9f8e7d" }], [thinking, plain])
  assert.equal(toolPart.part.type, "part")
  assert.equal(clickTarget(toolPart), "message")
  // bare row on a user prompt → task (digest of the whole ensuing turn)
  const userMsg = { id: "msg_usr", type: "user", text: "please fix x" }
  const userRow = pickMessageForClick([{ id: "msg_usr" }], [thinking, plain, userMsg])
  assert.equal(clickTarget(userRow), "task")
  // bare row on a reasoning-free non-user message → message
  const plainRow = pickMessageForClick([{ id: "msg_def" }], [thinking, plain, userMsg])
  assert.equal(clickTarget(plainRow), "message")
  // bare row of a message NOT in the loaded list → auto (server settles it),
  // unless the chain positively shows a thought toggle.
  const unloaded = pickMessageForClick([{ id: "msg_zzz9" }], [thinking, plain])
  assert.equal(clickTarget(unloaded), "auto")
  assert.equal(clickTarget(unloaded, [{ id: "box-4", text: "Thought: x · 2 steps" }]), "thought")
  assert.equal(clickTarget(unloaded, [{ id: "box-5", text: "Thought: an ambiguous opening" }]), "auto")
  assert.equal(clickTarget(undefined), "message")
})

test("clickTarget: id-less content is resolved by reasoning/message containment", () => {
  const msg = {
    id: "msg_abc",
    type: "assistant",
    content: [
      {
        type: "reasoning",
        text: "The scheduler drains queue items in batches of eight before it acknowledges them.",
      },
      {
        type: "text",
        text: "The retry window is 30 seconds and the queue drains in batches of eight.",
      },
    ],
  }
  const hit = pickMessageForClick([{ id: "msg_abc" }], [msg])
  assert.equal(hit.part, undefined)
  // An expanded thought body whose only id is the bare owning row still
  // resolves to reasoning because its visible excerpt is reasoning-only.
  const thoughtExcerpt = "scheduler drains queue items in batches of eight"
  assert.equal(
    clickTarget(hit, [{ id: "text-node", kind: "CodeRenderable", text: thoughtExcerpt }]),
    "thought",
  )
  // Fallback rows carry the clicked excerpt separately because the owner
  // chain's aggregated text may contain both passages.
  assert.equal(
    clickTarget(
      { ...hit, excerpt: thoughtExcerpt },
      [{ id: "msg_abc", kind: "BoxRenderable", text: "The retry window is 30 seconds and the scheduler drains queue items." }],
    ),
    "thought",
  )
  // Visible answer text is not in the reasoning passage → message.
  assert.equal(
    clickTarget(hit, [{ id: "text-node", kind: "CodeRenderable", text: "The retry window is 30 seconds" }]),
    "message",
  )
  // An answer sentence beginning with "Thought:" is still answer content;
  // containment wins over the toggle-word prefix.
  assert.equal(
    clickTarget(hit, [
      { id: "text-node", kind: "CodeRenderable", text: "Thought: the retry window is 30 seconds" },
    ]),
    "message",
  )
  // A sample present in both passages is genuinely ambiguous: the TUI must
  // ask the user to click a specific passage instead of guessing.
  const overlapping = {
    id: "msg_mix",
    type: "assistant",
    content: [
      { type: "reasoning", text: "A shared sentence appears in both places exactly." },
      { type: "text", text: "A shared sentence appears in both places exactly." },
    ],
  }
  const mixHit = pickMessageForClick([{ id: "msg_mix" }], [overlapping])
  assert.equal(
    clickTarget(mixHit, [{ id: "text-node", kind: "CodeRenderable", text: "A shared sentence appears in both places" }]),
    "ambiguous",
  )
})

test("classifyClick: unique reasoning excerpt carries its ordinal", () => {
  const msg = {
    id: "msg_multi",
    type: "assistant",
    content: [
      { type: "reasoning", text: "First note: compare the two indexes." },
      { type: "tool", tool: "read" },
      { type: "reasoning", text: "Second note: the writer owns invalidation." },
      { type: "text", text: "The retry window is 30 seconds." },
    ],
  }
  const hit = pickMessageForClick([{ id: "msg_multi" }], [msg])
  const second = classifyClick(hit, [
    { id: "text-node", kind: "CodeRenderable", text: "the writer owns invalidation" },
  ])
  assert.deepEqual(second, { kind: "thought", thoughtIndex: 1 })
  const req = buildSummaryRequest({
    sid: "ses_test",
    entry: { m: msg, i: 0, id: "msg_multi", kind: second.kind, thoughtIndex: second.thoughtIndex },
    verbosity: "brief",
  })
  assert.ok(req.text.includes("Second note"))
  assert.ok(!req.text.includes("First note"))

  // The same excerpt in both reasoning parts is genuinely ambiguous.
  const duplicate = {
    id: "msg_dup",
    type: "assistant",
    content: [
      { type: "reasoning", text: "Shared note about the queue." },
      { type: "reasoning", text: "Shared note about the queue." },
      { type: "text", text: "The retry window is 30 seconds." },
    ],
  }
  const dupHit = pickMessageForClick([{ id: "msg_dup" }], [duplicate])
  assert.equal(
    classifyClick(dupHit, [{ id: "text-node", kind: "CodeRenderable", text: "Shared note about the queue" }]).kind,
    "ambiguous",
  )
  // A short id-less reasoning body is still resolvable when unique.
  const short = {
    id: "msg_short",
    type: "assistant",
    content: [
      { type: "reasoning", text: "Check cache." },
      { type: "text", text: "The retry window is 30 seconds." },
    ],
  }
  const shortHit = pickMessageForClick([{ id: "msg_short" }], [short])
  assert.deepEqual(
    classifyClick(shortHit, [{ id: "text-node", kind: "CodeRenderable", text: "Check cache" }]),
    { kind: "thought", thoughtIndex: 0 },
  )
  // Below the containment threshold only EXACT matches count: a two-word
  // answer must not be mistaken for a longer reasoning passage.
  const terse = {
    id: "msg_terse",
    type: "assistant",
    content: [
      { type: "reasoning", text: "Check the cache first." },
      { type: "text", text: "Yes." },
    ],
  }
  const terseHit = pickMessageForClick([{ id: "msg_terse" }], [terse])
  assert.deepEqual(
    classifyClick(terseHit, [{ id: "text-node", kind: "CodeRenderable", text: "Yes." }]),
    { kind: "message" },
  )
  assert.deepEqual(
    classifyClick(terseHit, [{ id: "text-node", kind: "CodeRenderable", text: "Check the cache first." }]),
    { kind: "thought", thoughtIndex: 0 },
  )
  // A terse answer that is ONE of several text parts must still count as
  // visible text.  Comparing only the joined message would miss it and let a
  // reasoning part that happens to be exactly the same word win.
  const multiPartTerse = {
    id: "msg_terse_parts",
    type: "assistant",
    content: [
      { type: "reasoning", text: "Yes." },
      { type: "text", text: "Yes." },
      { type: "text", text: "More detail follows." },
    ],
  }
  const multiPartHit = pickMessageForClick([{ id: "msg_terse_parts" }], [multiPartTerse])
  assert.equal(
    classifyClick(multiPartHit, [{ id: "text-node", kind: "CodeRenderable", text: "Yes." }]).kind,
    "ambiguous",
  )
})

test("classifyClick: structural body ambiguity is explicit, unloaded rows stay auto", () => {
  const oneThought = {
    id: "msg_one",
    type: "assistant",
    content: [
      { type: "reasoning", text: "Only note: compare the indexes." },
      { type: "text", text: "The retry window is 30 seconds." },
    ],
  }
  const oneHit = pickMessageForClick([{ id: "msg_one" }], [oneThought])
  // Structural evidence alone cannot distinguish an id-less reasoning body
  // from an indented answer below a toggle: fail safe, never guess reasoning.
  assert.equal(classifyClick({ ...oneHit, thoughtBody: true }).kind, "ambiguous")

  const multiThought = {
    id: "msg_multi",
    type: "assistant",
    content: [
      { type: "reasoning", text: "First note." },
      { type: "reasoning", text: "Second note." },
      { type: "text", text: "The retry window is 30 seconds." },
    ],
  }
  const multiHit = pickMessageForClick([{ id: "msg_multi" }], [multiThought])
  assert.equal(classifyClick({ ...multiHit, thoughtBody: true }).kind, "ambiguous")
  // An unloaded id-less body or reasoning part has no ordinal information;
  // fail explicitly rather than summarizing every thought.
  assert.equal(classifyClick({ message: undefined, thoughtBody: true }).kind, "ambiguous")
  assert.equal(classifyClick({ message: undefined, part: { type: "reasoning" } }).kind, "ambiguous")
  // An unloaded text row preserves auto for user→task server resolution.
  assert.deepEqual(
    classifyClick(
      { message: undefined, part: { type: "text", index: 0 } },
      [{ id: "msg_userrow", kind: "CodeRenderable", text: "please fix the queue" }],
    ),
    { kind: "auto" },
  )
  // An unmistakable toggle on an unloaded message is still a thought group.
  assert.deepEqual(
    classifyClick(
      { message: undefined },
      [{ id: "toggle", text: "+ 2 thoughts, 1 read" }],
    ),
    { kind: "thought" },
  )
  // Rendered prompt text that merely looks like a toggle stays auto, so the
  // server can resolve a user prompt to a task digest.
  assert.deepEqual(
    classifyClick(
      { message: undefined },
      [{ id: "prompt", kind: "CodeRenderable", text: "+ 2 thoughts, 1 read" }],
    ),
    { kind: "auto" },
  )
})

test("clickTarget: toggle headers need unmistakable evidence, not indentation alone", () => {
  const msg = {
    id: "msg_abc",
    type: "assistant",
    content: [
      { type: "reasoning", text: "The cache line is invalidated by the writer." },
      { type: "text", text: "The retry window is 30 seconds." },
    ],
  }
  const hit = pickMessageForClick([{ id: "msg_abc" }], [msg])
  // A title-only toggle is not unmistakable even when indented: an answer
  // can begin the same way.  It fails safe to the visible message.
  assert.equal(
    clickTarget(hit, [
      { id: "toggle", kind: "TextRenderable", x: 5, text: "Thought: checking the layout" },
      { id: "msg_abcd", kind: "BoxRenderable", x: 0, text: "The retry window is 30 seconds." },
    ]),
    "message",
  )
  // A short indented answer is the reported regression case.
  assert.equal(
    clickTarget(hit, [
      { id: "text-node", kind: "TextRenderable", x: 5, text: "Thought: yes." },
      { id: "msg_abcd", kind: "BoxRenderable", x: 0, text: "The retry window is 30 seconds." },
    ]),
    "message",
  )
  // Step-count headers remain unmistakable evidence.
  assert.equal(
    clickTarget(hit, [
      { id: "toggle", kind: "TextRenderable", x: 5, text: "Thought: checking the layout · 2 steps" },
      { id: "msg_abcd", kind: "BoxRenderable", x: 0, text: "The retry window is 30 seconds." },
    ]),
    "thought",
  )
  // Same words at the message margin are answer text, not a toggle.
  assert.equal(
    clickTarget(hit, [
      { id: "text-node", kind: "TextRenderable", x: 0, text: "Thought: the retry window is 30 seconds" },
      { id: "msg_abcd", kind: "BoxRenderable", x: 0, text: "The retry window is 30 seconds." },
    ]),
    "message",
  )
  // Unmistakable toggle shapes work without geometry.
  assert.equal(clickTarget(hit, [{ id: "t", text: "+ 12 thoughts, 10 reads, 10 tools" }]), "thought")
  assert.equal(clickTarget(hit, [{ id: "t", text: "Thought: checking the layout · 2 steps" }]), "thought")
  assert.equal(clickTarget(hit, [{ id: "t", text: "Thought: checking the layout" }]), "message")
})

test("clickTarget: structural thought-body evidence alone is ambiguous", () => {
  const msg = {
    id: "msg_abc",
    type: "assistant",
    content: [
      { type: "reasoning", text: "The queue drains in batches of eight." },
      { type: "text", text: "The retry window is 30 seconds." },
    ],
  }
  const hit = pickMessageForClick([{ id: "msg_abc" }], [msg])
  // owningRowContext (tui.js) found the expanded body under a thought group,
  // but the excerpt did not identify the passage.  An indented answer below a
  // toggle has the same shape, so do not silently choose reasoning.
  assert.equal(
    clickTarget(
      { ...hit, thoughtBody: true },
      [{ id: "body-code", kind: "CodeRenderable", text: "unmatched rendered formatting" }],
    ),
    "ambiguous",
  )
  // Without structural evidence the same unmatched body is fail-safe message.
  assert.equal(
    clickTarget(hit, [{ id: "body-code", kind: "CodeRenderable", text: "unmatched rendered formatting" }]),
    "message",
  )
  // A short exact answer still wins over the structural guess.
  assert.equal(
    clickTarget(
      { ...hit, thoughtBody: true },
      [{ id: "body-code", kind: "CodeRenderable", text: "The retry window is 30 seconds." }],
    ),
    "message",
  )
})

test("thoughtBodyEvidence: indented id-less body under a toggle is reasoning", () => {
  // Layout-order descriptors mirroring the host: group/owner at the message
  // margin, indented toggle row, indented body branch, clicked text last.
  const thoughtRows = [
    { x: 0, parentIndex: -1 },
    { x: 3, parentIndex: 0, text: "Thought: checking the layout" },
    { x: 4, parentIndex: 0 },
    { x: 4, parentIndex: 2 },
    { x: 4, parentIndex: 3 },
  ]
  assert.equal(thoughtBodyEvidence(thoughtRows, 0, 4), true)
  // The clicked text itself being an explicit text part disqualifies the
  // structural guess.
  const textPartRows = thoughtRows.map((row, i) => (i === 4 ? { ...row, textPart: true } : row))
  assert.equal(thoughtBodyEvidence(textPartRows, 0, 4), false)
  // Answer text at the message margin is not indented → message.
  const marginRows = [
    { x: 0, parentIndex: -1 },
    { x: 3, parentIndex: 0, text: "Thought: checking the layout" },
    { x: 0, parentIndex: 0 },
  ]
  assert.equal(thoughtBodyEvidence(marginRows, 0, 2), false)
  // A marker that is the clicked row itself is answer text, not context.
  const clickedMarkerRows = [
    { x: 0, parentIndex: -1 },
    { x: 3, parentIndex: 0, text: "Thought: checking the layout" },
  ]
  assert.equal(thoughtBodyEvidence(clickedMarkerRows, 0, 1), false)
  // A body-parent owner (x=4) has no toggle between it and the click; the
  // message-level owner above it (x=0) does.  tui.js escalates ancestors for
  // exactly this case.
  const parentRows = [
    { x: 0, parentIndex: -1 },
    { x: 3, parentIndex: 0, text: "Thought: checking the layout" },
    { x: 4, parentIndex: 0 },
    { x: 4, parentIndex: 2 },
  ]
  assert.equal(thoughtBodyEvidence(parentRows, 2, 3), false)
  assert.equal(thoughtBodyEvidence(parentRows, 0, 3), true)
  // Degenerate inputs.
  assert.equal(thoughtBodyEvidence([], 0, 1), false)
  assert.equal(thoughtBodyEvidence(thoughtRows, 4, 4), false)
  assert.equal(thoughtBodyEvidence(thoughtRows, 0, 99), false)
})

test("pinSummaryTarget: resolved auto target stays pinned across regenerations", () => {
  const auto = { id: "msg_abc", kind: "auto", thoughtIndex: undefined }
  const asThought = pinSummaryTarget(auto, { kind: "thought", thoughtIndex: 1 })
  assert.deepEqual(asThought, { id: "msg_abc", kind: "thought", thoughtIndex: 1 })
  assert.ok(
    summaryLabel("2: assistant — excerpt", asThought.kind, asThought.thoughtIndex).startsWith("thought 2 · "),
  )
  assert.equal(buildSummaryRequest({ sid: "ses_1", entry: asThought }).kind, "thought")
  assert.equal(buildSummaryRequest({ sid: "ses_1", entry: asThought }).thoughtIndex, 1)

  const asMessage = pinSummaryTarget(auto, { kind: "message" })
  assert.deepEqual(asMessage, { id: "msg_abc", kind: "message", thoughtIndex: undefined })
  assert.equal(buildSummaryRequest({ sid: "ses_1", entry: asMessage }).kind, "message")

  // An explicit target keeps its index when the server agrees; a resolved
  // differing kind is authoritative for consistency.
  assert.deepEqual(
    pinSummaryTarget({ id: "m", kind: "thought", thoughtIndex: 2 }, { kind: "thought", thoughtIndex: 2 }),
    { id: "m", kind: "thought", thoughtIndex: 2 },
  )
  assert.equal(pinSummaryTarget({ id: "m", kind: "thought", thoughtIndex: 2 }, { kind: "message" }).kind, "message")
  assert.equal(pinSummaryTarget(auto, { kind: "auto" }).kind, "auto")
  assert.equal(pinSummaryTarget(undefined, { kind: "message" }), undefined)
})

test("buildSummaryPrompt: kind thought frames a reasoning passage", () => {
  const p = buildSummaryPrompt({
    text: "wondering about x",
    role: "assistant reasoning",
    kind: "thought",
  })
  assert.ok(p.includes("reasoning passage"))
  assert.ok(p.includes("QUOTED DATA"))
  assert.ok(p.includes("wondering about x"))
  assert.ok(!p.includes("Message text:"))
  assert.ok(p.includes("Format the digest as Markdown"))
})

test("summaryLabel: target marker leads the label and survives clipping", () => {
  const msg = { type: "assistant", text: "A deliberately long opening line used only to verify clipping" }
  const base = messageLabel(msg, 25)
  const thought = summaryLabel(base, "thought", 0)
  assert.ok(thought.startsWith("thought 1 · 25: assistant — "), thought)
  const clipped = clipText(thought, 12)
  assert.ok(clipped.startsWith("thought 1"), clipped)
  assert.ok(!clipped.includes("deliberately"), clipped)
  // Message/task/session/view targets are equally explicit.
  assert.ok(summaryLabel(base, "message").startsWith("message · 25: assistant — "))
  assert.ok(summaryLabel("25: user — do work", "task").startsWith("task digest · 25: user — "))
  assert.equal(summaryLabel("A session title", "session"), "session summary · A session title")
  assert.equal(summaryLabel("full-screen view · diff", "view"), "view · full-screen view · diff")
  // Unknown target leaves the base alone; targetTag is the shared mapping.
  assert.equal(summaryLabel(base, "bogus"), base)
  assert.equal(targetTag("thought"), "thought")
  assert.equal(targetTag("thought", 2), "thought 3")
  assert.equal(targetTag("message"), "message")
  assert.equal(targetTag("auto"), "auto target")
  assert.equal(targetTag(undefined), "")
})

test("regression: a visible-answer click never summarizes meta-intention reasoning", () => {
  // Shape behind the reported failure: one assistant message with a short
  // procedural reasoning part ahead of a long substantive answer.  The click
  // chain exposed only the bare message id (no session-part ref).  Target
  // selection must stay on the answer; the prompt/input must not contain the
  // reasoning.  The wording is invented and unrelated to any real session.
  const msg = {
    id: "msg_abc",
    type: "assistant",
    content: [
      {
        type: "reasoning",
        text: "I need to produce a reply next. This note is only about the next step and adds no facts.",
      },
      {
        type: "text",
        text: "The write path commits version 7 first; readers invalidate on that version, not on time.",
      },
    ],
  }
  const hit = pickMessageForClick([{ id: "text-node-1", text: "The write path commits…" }, { id: "msg_abc" }], [msg])
  assert.equal(clickTarget(hit, [{ id: "text-node-1", text: "The write path commits…" }]), "message")
  const req = buildSummaryRequest({
    sid: "ses_test",
    entry: { m: hit.message, i: hit.index, id: hit.messageID, kind: "message" },
    verbosity: "brief",
  })
  assert.ok(req.text.includes("commits version 7"))
  assert.ok(!req.text.includes("produce a reply next"))
  const prompt = buildSummaryPrompt({ text: req.text, role: req.role, verbosity: "brief", kind: "message" })
  assert.ok(prompt.includes("commits version 7"))
  assert.ok(!prompt.includes("produce a reply next"))
})

test("buildSummaryRequest: message sends text, thought sends ONLY reasoning", () => {
  const msg = {
    id: "msg_abc",
    type: "assistant",
    content: [
      { type: "reasoning", text: "The internal note precedes the answer." },
      { type: "text", text: "The cache is invalidated by the write." },
    ],
  }
  const entry = { m: msg, i: 7, id: "msg_abc", thoughtIndex: 0 }
  const message = buildSummaryRequest({ sid: "ses_1", entry: { ...entry, kind: "message" }, verbosity: "normal" })
  assert.deepEqual(message, {
    sessionID: "ses_1",
    verbosity: "normal",
    kind: "message",
    messageID: "msg_abc",
    text: "The cache is invalidated by the write.",
    role: "assistant",
  })
  const thought = buildSummaryRequest({ sid: "ses_1", entry: { ...entry, kind: "thought" }, verbosity: "brief" })
  assert.equal(thought.kind, "thought")
  assert.equal(thought.text, "The internal note precedes the answer.")
  assert.equal(thought.role, "assistant reasoning")
  assert.equal(thought.thoughtIndex, 0)
  assert.ok(!thought.text.includes("cache"))
  // A host reasoning ordinal selects that reasoning passage even when text
  // and tool parts are interleaved before it.
  const interleaved = {
    id: "msg_mix",
    type: "assistant",
    content: [
      { type: "text", text: "visible" },
      { type: "reasoning", text: "thought zero" },
      { type: "tool", tool: "bash" },
      { type: "reasoning", text: "thought one" },
    ],
  }
  const second = buildSummaryRequest({
    sid: "ses_1",
    entry: { m: interleaved, i: 8, id: "msg_mix", kind: "thought", thoughtIndex: 1 },
    verbosity: "brief",
  })
  assert.equal(second.text, "thought one")
  // Task/session digests are assembled server-side; view carries screen text.
  assert.equal(
    buildSummaryRequest({ sid: "ses_1", entry: { ...entry, kind: "task" }, verbosity: "brief" }).text,
    undefined,
  )
  assert.equal(
    buildSummaryRequest({ sid: "ses_1", entry: { kind: "session", sessionID: "ses_2", id: "ses_2" }, verbosity: "brief" })
      .sessionID,
    "ses_2",
  )
  assert.deepEqual(
    buildSummaryRequest({ sid: "ses_1", entry: { kind: "view", id: "view", text: "line" }, verbosity: "longer" }),
    { sessionID: "ses_1", verbosity: "detailed", kind: "view", text: "line" },
  )
  // Unknown kind degrades to a message request, never to reasoning.
  assert.equal(buildSummaryRequest({ sid: "ses_1", entry: { ...entry, kind: "bogus" } }).kind, "message")
})

test("buildSummaryPrompt: grounded priorities and honest no-content case", () => {
  for (const verbosity of ["brief", "normal", "detailed"]) {
    const p = buildSummaryPrompt({ text: "plain", role: "assistant", verbosity })
    assert.ok(p.includes("substantive claims, conclusions, decisions and outcomes"), verbosity)
    assert.ok(p.includes("concrete technical details"), verbosity)
    assert.ok(p.includes("Do not invent facts"), verbosity)
    assert.ok(p.includes("has no substantive content"), verbosity)
    assert.ok(p.includes("No substantive content — only procedural intentions."), verbosity)
    assert.ok(p.includes("procedural narration about what the speaker is about to do"), verbosity)
    assert.ok(p.includes("meta-commentary about the digest itself"), verbosity)
  }
  const thought = buildSummaryPrompt({ text: "This note is procedural only.", kind: "thought" })
  assert.ok(thought.includes("Target: assistant reasoning passage"))
  assert.ok(thought.includes("Do not present the reasoning as the final"))
  const message = buildSummaryPrompt({ text: "The answer.", role: "assistant", kind: "message" })
  assert.ok(message.includes("Target: assistant message"))
  assert.ok(message.includes("Do not summarize the reasoning"))
  // The quality rules sit between the quoted body and the final task, which
  // stays last.
  assert.ok(thought.indexOf("Reasoning passage:") < thought.indexOf("Summarize what the selected passage"))
  assert.ok(thought.indexOf("Summarize what the selected passage") < thought.indexOf("Target: assistant reasoning"))
  // Long inputs keep both ends (a conclusion at the end must survive).
  const long = buildSummaryPrompt({ text: "START " + "x".repeat(30_000) + " FINAL OUTCOME", role: "assistant" })
  assert.ok(long.includes("START"))
  assert.ok(long.includes("FINAL OUTCOME"))
})

test("taskTurnText: prompt + ensuing turn until the next user prompt", () => {
  const msgs = [
    { type: "user", text: "fix the bug" },
    {
      type: "assistant",
      content: [
        { type: "reasoning", text: "looking at it" },
        { type: "tool", tool: "bash", state: {} },
        { type: "text", text: "fixed it" },
      ],
    },
    { type: "idle" },
    { type: "user", text: "next task" },
    { type: "assistant", content: [{ type: "text", text: "done" }] },
  ]
  // The turn stops BEFORE the next SUBSTANTIVE user prompt (one task, start
  // to finish) and mirrors the companion TUI's turnText() line format.
  assert.equal(
    taskTurnText(msgs, 0),
    "User: fix the bug\n\n(thinking) looking at it\n\n(tool bash)\n\nAssistant: fixed it",
  )
  // The LAST user prompt runs to the end of the session.
  assert.equal(taskTurnText(msgs, 3), "User: next task\n\nAssistant: done")
  // Edges: non-array / bad index → empty.
  assert.equal(taskTurnText(msgs, -1), "")
  assert.equal(taskTurnText("nope", 0), "")
  assert.equal(taskTurnText(undefined, 0), "")
})

test("isAckPrompt: acks continue the turn, real prompts don't", () => {
  for (const ack of [
    "Y", "y.", " Yes! ", "ok", "OK.", "k", "go", "go ahead", "Go ahead.",
    "continue", "proceed", "lgtm", "+1", "thanks", "ty", "perfect",
  ]) {
    assert.equal(isAckPrompt(ack), true, JSON.stringify(ack))
  }
  for (const real of [
    "no", "n", "stop", "wait", "y, and also fix the tests",
    "please continue the migration", "add tests", "fix it again",
    "", "  ", "maybe", "undo",
  ]) {
    assert.equal(isAckPrompt(real), false, JSON.stringify(real))
  }
})

test("taskTurnText: ack prompts ride along; substantive prompts break", () => {
  const msgs = [
    { type: "user", text: "fix the bug" },
    { type: "assistant", content: [{ type: "text", text: "fixed it" }] },
    { type: "user", text: "Y" },
    { type: "assistant", content: [{ type: "text", text: "verified, tests pass" }] },
    { type: "user", text: "next task" },
    { type: "assistant", content: [{ type: "text", text: "done" }] },
  ]
  const turn = taskTurnText(msgs, 0)
  // The work that finished AFTER the ack belongs to the same task, and the
  // ack row is tagged so the digester never reads it as the goal.
  assert.ok(turn.includes("Assistant: verified, tests pass"))
  assert.ok(turn.includes("User (ack): Y"))
  assert.ok(!turn.includes("next task"))
  // Starting at the ack row digests just that stretch.
  assert.equal(taskTurnText(msgs, 2), "User (ack): Y\n\nAssistant: verified, tests pass")
  assert.equal(taskTurnText(msgs, 4), "User: next task\n\nAssistant: done")
})

test("taskTurnText: tool results ride along, clipped", () => {
  const long = "PASS  all tests passed ".repeat(40)
  const msgs = [
    { type: "user", text: "run tests" },
    { type: "assistant", content: [{ type: "tool", tool: "bash", state: { output: long } }] },
  ]
  const turn = taskTurnText(msgs, 0)
  assert.ok(turn.includes("(tool bash) → "))
  const toolLine = turn.split("\n\n").find((l) => l.startsWith("(tool bash)"))
  assert.ok(toolLine.length <= "(tool bash) → ".length + TASK_TOOL_CLIP)
  assert.ok(toolLine.endsWith("…"))
  // No output → the bare reference shape "(tool name)".
  assert.equal(taskTurnText([{ type: "assistant", content: [{ type: "tool", tool: "bash", state: {} }] }], 0), "(tool bash)")
})

test("clipHeadTail + taskTurnText overflow: the END of the turn survives", () => {
  const filler = "assistant mid section ".repeat(4000)
  const s = "User: start the big task\n\n" + filler + "\n\nAssistant: ALL DONE, tests pass, nothing unfinished"
  const clipped = clipHeadTail(s, 500)
  assert.equal(clipped.length, 500)
  assert.ok(clipped.includes("characters elided"))
  assert.ok(clipped.startsWith("User: start the big task"))
  assert.ok(clipped.endsWith("ALL DONE, tests pass, nothing unfinished"))
  // Short text passes through untouched.
  assert.equal(clipHeadTail("short", 500), "short")
  assert.equal(clipHeadTail(s, 10_000_000), s)
  const msgs = [
    { type: "user", text: "start the big task" },
    {
      type: "assistant",
      content: [
        { type: "text", text: filler },
        { type: "text", text: "ALL DONE, tests pass, nothing unfinished" },
      ],
    },
  ]
  const turn = taskTurnText(msgs, 0, { cap: 600 })
  assert.ok(turn.startsWith("User: start the big task"))
  assert.ok(turn.endsWith("ALL DONE, tests pass, nothing unfinished"))
  assert.ok(turn.includes("characters elided"))
  assert.ok(turn.length <= 600)
})

test("buildTaskDigestPrompt: goal + bullets shape, quoted turn, task last", () => {
  const p = buildTaskDigestPrompt({ text: "User: fix x\n\nAssistant: fixed", verbosity: "detailed" })
  assert.ok(p.includes("QUOTED DATA"))
  assert.ok(p.indexOf("QUOTED DATA") < p.indexOf('"""'))
  assert.ok(p.includes("one line for the goal"))
  assert.ok(p.includes("what was done and any unresolved issues"))
  assert.ok(p.includes("up to 12 bullets"))
  assert.ok(p.includes("User: fix x"))
  // The instruction is the LAST thing the model reads (anti-injection).
  assert.ok(p.indexOf("Digest this turn") > p.indexOf("Assistant: fixed"))
  // The goal is anchored to the TOP of the turn (later ack rows are not goals).
  assert.ok(p.includes("task prompt at the TOP of the turn"))
  const brief = buildTaskDigestPrompt({ text: "x", verbosity: "brief" })
  assert.ok(brief.includes("at most 2 bullets"))
  const medium = buildTaskDigestPrompt({ text: "x", verbosity: "normal" })
  assert.ok(medium.includes("up to 6 bullets"))
  const def = buildTaskDigestPrompt({ text: "x" })
  assert.ok(def.includes("at most 2 bullets"), "default verbosity is brief")
  // A turn beyond the old 24k PROMPT_CAP keeps its END (no head-only slice).
  const long = "mid ".repeat(8000) + "\nALL DONE, tests pass"
  const p2 = buildTaskDigestPrompt({ text: long, verbosity: "brief" })
  assert.ok(p2.includes("ALL DONE, tests pass"))
})

test("flattenTree + probeLine render a nested tree", () => {
  const tree = { name: "root", kids: [{ name: "child", kids: [] }] }
  const rows = flattenTree(tree, (n) => ({ kind: n.name, num: 1, id: "x", x: 0, y: 0, w: 1, h: 1, text: "" }), (n) => n.kids)
  assert.equal(rows.length, 2)
  assert.equal(rows[1].depth, 1)
  assert.match(probeLine(rows[0]), /^root num=1/)
  assert.match(probeLine(rows[1]), /^ {2}child/)
})

test("wrapText: wraps at spaces and keeps short lines", () => {
  const lines = wrapText("aaa bbb ccc", 7)
  assert.deepEqual(lines, ["aaa bbb", "ccc"])
  assert.deepEqual(wrapText("short", 10), ["short"])
  assert.deepEqual(wrapText("supercalifragilistic", 6), ["superc", "alifra", "gilist", "ic"])
})

test("clampOffset: clamps to [0, total-height]", () => {
  assert.equal(clampOffset(-5, 10, 4), 0)
  assert.equal(clampOffset(99, 10, 4), 6)
  assert.equal(clampOffset(3, 10, 4), 3)
  assert.equal(clampOffset(5, 2, 4), 0)
})

test("toModelRef / pickSummaryModel: single model, no fallback chain", () => {
  assert.deepEqual(toModelRef("acme/model-a"), { providerID: "acme", id: "model-a" })
  assert.deepEqual(toModelRef({ data: { providerID: "p", id: "m" } }), { providerID: "p", id: "m" })
  assert.deepEqual(toModelRef({ providerID: "p", id: "m", variant: "low" }), {
    providerID: "p",
    id: "m",
    variant: "low",
  })
  assert.equal(toModelRef("nonsense"), undefined)
  assert.deepEqual(pickSummaryModel({ model: "acme/model-a", models: ["acme/other"] }), {
    providerID: "acme",
    id: "model-a",
  })
  assert.deepEqual(pickSummaryModel({ models: ["acme/first"] }), { providerID: "acme", id: "first" })
  assert.deepEqual(pickSummaryModel({ model: "acme/model-a", variant: "low" }), {
    providerID: "acme",
    id: "model-a",
    variant: "low",
  })
  // A variant named by the model reference wins over the option.
  assert.deepEqual(
    pickSummaryModel({ model: { providerID: "p", id: "m", variant: "low" }, variant: "high" }),
    { providerID: "p", id: "m", variant: "low" },
  )
  // Blank or missing variants leave the model's own setting alone.
  assert.equal(pickSummaryModel({ model: "acme/m", variant: "  " }).variant, undefined)
  assert.equal(pickSummaryModel({ model: "acme/m" }).variant, undefined)
  assert.equal(pickSummaryModel({}), undefined)
})

test("spaceListItems: tight lists gain a blank line between items", () => {
  assert.equal(spaceListItems("- a\n- b\n- c"), "- a\n\n- b\n\n- c")
  assert.equal(spaceListItems("1. one\n2. two"), "1. one\n\n2. two")
  // Already loose lists are left alone.
  assert.equal(spaceListItems("- a\n\n- b"), "- a\n\n- b")
  // Plain prose is untouched.
  assert.equal(spaceListItems("hello\nworld"), "hello\nworld")
})

test("spaceListItems: continuations and fenced code stay put", () => {
  // Indented continuation lines stay attached to their item.
  assert.equal(spaceListItems("- a\n  cont\n- b"), "- a\n  cont\n\n- b")
  // Lines inside fenced code blocks are never split; a blank line between
  // the closing fence and a following list is fine (block separation).
  assert.equal(spaceListItems("```\n- x\n- y\n```\n- a\n- b"), "```\n- x\n- y\n```\n\n- a\n\n- b")
})

test("hostSyntaxScopes: mirrors the host theme mapping", () => {
  const theme = {
    text: { base: "#eee", muted: "#999", feedback: { warning: { base: "#ff0" }, error: { base: "#f00" } } },
    markdown: { heading: "#acf", strong: "#eee", emphasis: "#eee", listItem: "#8bd", blockQuote: "#999", code: "#fc6", link: "#6cf", linkText: "#6cf" },
    syntax: { comment: "#7a7", string: "#fc6", number: "#c9f", keyword: "#f8a", type: "#6cf", function: "#ff9", variable: "#eee", operator: "#999", punctuation: "#999" },
    background: { base: "#111" },
  }
  const scopes = hostSyntaxScopes(theme)
  assert.ok(Array.isArray(scopes) && scopes.length > 20)
  for (const entry of scopes) {
    assert.ok(Array.isArray(entry.scope) && entry.scope.length > 0)
    assert.equal(typeof entry.style.foreground, "string")
  }
  const list = scopes.find((s) => s.scope.includes("markup.list"))
  assert.deepEqual(list, { scope: ["markup.list"], style: { foreground: "#8bd" } })
  const heading = scopes.find((s) => s.scope.includes("markup.heading.1"))
  assert.deepEqual(heading.style, { foreground: "#acf", bold: true, underline: true })
  // Scopes whose color is missing from the theme are skipped, not blank.
  const partial = hostSyntaxScopes({ text: { base: "#eee" } })
  assert.ok(partial.every((s) => s.style.foreground != null))
  assert.ok(!partial.some((s) => s.scope.includes("markup.list")))
  assert.deepEqual(hostSyntaxScopes(undefined), [])
})

test("extractMessageID: pulls ids from row ids without the message list", () => {
  assert.equal(extractMessageID("msg_abc123"), "msg_abc123")
  assert.equal(extractMessageID("session-part:msg_abc123:reasoning:1"), "msg_abc123")
  assert.equal(extractMessageID("row-msg_abc123-x"), "msg_abc123")
  assert.equal(extractMessageID("box-3357"), undefined)
  assert.equal(extractMessageID("transcript"), undefined) // no false positive
  assert.equal(extractMessageID(""), undefined)
  assert.equal(extractMessageID(undefined), undefined)
})

test("pickMessageForClick: id carried by the row but missing from the list", () => {
  const chain = [
    { id: "text-1" },
    { id: "session-part:msg_zzz9990:reasoning:0" },
    { id: "msg_zzz9990" },
  ]
  const hit = pickMessageForClick(chain, [{ id: "msg_other", text: "x" }])
  assert.equal(hit.message, undefined)
  assert.equal(hit.index, -1)
  assert.equal(hit.messageID, "msg_zzz9990")
  assert.match(hit.reason, /not in loaded list/)
  assert.deepEqual(hit.part, { messageID: "msg_zzz9990", type: "reasoning", index: 0, partID: "reasoning:0" })
  // works even when NO messages are loaded at all
  const solo = pickMessageForClick([{ id: "msg_zzz9990" }], [])
  assert.equal(solo && solo.messageID, "msg_zzz9990")
  // rows carrying no id anywhere still miss
  assert.equal(pickMessageForClick([{ id: "box-1" }, { id: "text-2" }], []), undefined)
})

test("clickTarget: auto for rows whose message was not loaded", () => {
  assert.equal(clickTarget({ message: undefined, part: undefined }), "auto")
  assert.equal(clickTarget({ message: undefined, part: { type: "reasoning", index: 0 } }), "thought")
  // An unloaded text row must go to auto: the server resolves user→task or
  // assistant→message from the real message role.
  assert.equal(clickTarget({ message: undefined, part: { type: "text", index: 0 } }), "auto")
})

test("sessionTranscriptText: prompts + outputs only; thoughts and tools omitted", () => {
  const msgs = [
    { type: "user", text: "Fix the bug" },
    {
      type: "assistant",
      content: [
        { type: "thinking", text: "secret plan" },
        { type: "tool", tool: "bash", state: { output: "tests passed" } },
        { type: "text", text: "Fixed it in foo.js." },
      ],
    },
    { type: "idle" },
    { type: "system", text: "Today's date is now: Fri Oct 09 2026" },
    { type: "user", text: "Y" },
    { type: "assistant", content: [{ type: "text", text: "Done." }] },
  ]
  const s = sessionTranscriptText(msgs)
  assert.match(s, /User: Fix the bug/)
  assert.match(s, /Assistant: Fixed it in foo\.js\./)
  assert.match(s, /User \(ack\): Y/)
  assert.match(s, /Assistant: Done\./)
  assert.ok(!s.includes("secret plan")) // thinking omitted
  assert.ok(!s.includes("bash")) // tool calls omitted
  assert.ok(!s.includes("tests passed"))
  assert.ok(!s.includes("Today's date")) // system notes skipped
  assert.equal(sessionTranscriptText(undefined), "")
  assert.equal(sessionTranscriptText([]), "")
})

test("sessionTranscriptText: keeps the END when over cap", () => {
  const msgs = []
  for (let i = 0; i < 60; i++) {
    msgs.push({ type: "user", text: `task ${i} ` + "x".repeat(500) })
    msgs.push({ type: "assistant", content: [{ type: "text", text: `did ${i}` }] })
  }
  msgs.push({ type: "user", text: "FINAL ASK" })
  msgs.push({ type: "assistant", content: [{ type: "text", text: "ALL WRAPPED UP" }] })
  const s = sessionTranscriptText(msgs, { cap: 6000 })
  assert.ok(s.length <= 6000)
  assert.match(s, /ALL WRAPPED UP$/)
  assert.match(s, /characters elided/)
})

test("buildSessionSummaryPrompt: thread + task-last framing", () => {
  const def = buildSessionSummaryPrompt({ text: "User: a\n\nAssistant: b", verbosity: "normal" })
  assert.match(def, /QUOTED\s+DATA/)
  assert.match(def, /Session thread:/)
  assert.match(def, /User: a/)
  assert.match(def, /thinking and tool calls are omitted/)
  assert.match(def, /up to 6 bullets/)
  assert.match(def, /goes through what we\nworked on and what has been done/)
  // instruction AFTER the quoted body
  assert.ok(def.indexOf("Session thread:") < def.indexOf("Digest this session"))
  const brief = buildSessionSummaryPrompt({ text: "x", verbosity: "brief" })
  assert.match(brief, /2-3 short sentences/)
  const longer = buildSessionSummaryPrompt({ text: "x", verbosity: "longer" })
  assert.match(longer, /up to 16 bullets/)
})

test("pickSessionForClick: title matching, truncation, safety", () => {
  const sessions = [
    { id: "ses_a", title: "Quick check-in", directory: "/home/user" },
    { id: "ses_b", title: "Quick check-in 2", directory: "/home/user2" },
    { id: "ses_c", title: "Fix the bug", directory: "msgsum-probe-dir" },
    { id: "ses_d", title: "msgsum-probe-dir", directory: "/home/user3" },
  ]
  // exact hit (innermost-first entries, blanks skipped)
  assert.equal(pickSessionForClick([{ text: "Fix the bug" }], sessions).session.id, "ses_c")
  assert.equal(pickSessionForClick([{ text: "" }, { text: "Fix the bug" }], sessions).session.id, "ses_c")
  // case-insensitive fallback
  assert.equal(pickSessionForClick([{ text: "fix the bug" }], sessions).session.id, "ses_c")
  // truncated render → unique prefix match
  assert.equal(pickSessionForClick([{ text: "msgsum-probe-di…" }], sessions).session.id, "ses_d")
  // workdir rows never match — even the workdir row of an entry whose
  // string some other session uses as its title
  assert.equal(pickSessionForClick([{ text: "/home/user" }], sessions), undefined)
  assert.equal(pickSessionForClick([{ text: "msgsum-probe-dir" }], sessions), undefined)
  // …but a TITLE row (id "title…") may match that same string
  assert.equal(
    pickSessionForClick([{ text: "msgsum-probe-dir", id: "title_shimmer-2" }], sessions).session.id,
    "ses_d",
  )
  // ambiguous prefix resolves to nothing
  assert.equal(pickSessionForClick([{ text: "Quick check-in…" }], sessions), undefined)
  // tiny bases never prefix-match ("Qui…" could be anything)
  assert.equal(pickSessionForClick([{ text: "Qui…" }], sessions), undefined)
  // exact ties are ambiguous too
  const tie = [
    { id: "ses_x", title: "Same", directory: "/x" },
    { id: "ses_y", title: "Same", directory: "/y" },
  ]
  assert.equal(pickSessionForClick([{ text: "Same" }], tie), undefined)
  // empty inputs
  assert.equal(pickSessionForClick([], sessions), undefined)
  assert.equal(pickSessionForClick([{ text: "Fix the bug" }], []), undefined)
  // marquee window of a scrolling title row (title_shimmer): a rotated
  // slice of "title · title · …" matches the title on title rows
  assert.equal(
    pickSessionForClick([{ text: "ply confirmation · O", id: "title_shimmer-1" }], [
      { id: "ses_m", title: "OK reply confirmation", directory: "/m" },
    ]).session.id,
    "ses_m",
  )
  // …but not on ordinary rows (a workdir row may look like anything)
  assert.equal(
    pickSessionForClick([{ text: "ply confirmation · O", id: "text-7" }], [
      { id: "ses_m", title: "OK reply confirmation", directory: "/m" },
    ]),
    undefined,
  )
})

test("marqueeMatch: window fits inside two title cycles", () => {
  assert.ok(marqueeMatch("ply confirmation · O", "OK reply confirmation"))
  assert.ok(marqueeMatch("OK reply confirmatio", "OK reply confirmation")) // plain window
  assert.ok(marqueeMatch("n · OK reply confirmat", "OK reply confirmation"))
  assert.ok(marqueeMatch("ply confirmation · o", "OK reply confirmation")) // case
  assert.ok(!marqueeMatch("ply confirmation · O", "Some other session"))
  assert.ok(!marqueeMatch("ab", "abc · abc")) // too short to trust
  assert.ok(!marqueeMatch("", "OK reply confirmation"))
  assert.ok(!marqueeMatch("anything", ""))
})

test("viewText: drops blanks, collapses repeats, keeps both ends when capped", () => {
  assert.equal(viewText(["", "line one", "line one", "  ", "line two  "]), "line one\nline two")
  const big = ["head", ...Array.from({ length: 100 }, (_, i) => `body ${i}`), "tail"]
  const capped = viewText(big, { cap: 200 })
  assert.equal(capped.length, 200)
  assert.ok(capped.startsWith("head"), capped)
  assert.ok(capped.endsWith("tail"), capped)
  assert.equal(viewText([]), "")
  assert.equal(viewText(null), "")
})

test("viewDigestAllowed: self-summarizing views opt out of the right-click digest", () => {
  assert.equal(viewDigestAllowed("activity-box.viewer"), false)
  assert.equal(viewDigestAllowed("other.view"), true)
  assert.equal(viewDigestAllowed(""), true)
  assert.equal(viewDigestAllowed(undefined), true)
})

test("coversScreen: a factor of both dimensions", () => {
  assert.ok(coversScreen({ w: 80, h: 50 }, 80, 50))
  assert.ok(coversScreen({ w: 72, h: 45 }, 80, 50)) // 0.9 blanket (dim bg)
  assert.ok(!coversScreen({ w: 71, h: 50 }, 80, 50))
  assert.ok(!coversScreen({ w: 80, h: 44 }, 80, 50))
  assert.ok(!coversScreen({ w: NaN, h: 50 }, 80, 50))
  assert.ok(!coversScreen({ w: 80, h: 50 }, 0, 50))
})

test("viewRootOf: the outermost clean surface wins; chrome maps to nothing", () => {
  const term = [80, 50]
  // innermost first: small text row, the view surface, the overlay container,
  // then the chrome root (dirty — it holds the hidden transcript)
  const chain = [
    { w: 40, h: 1, clean: true },
    { w: 80, h: 40, clean: true },
    { w: 80, h: 50, clean: true },
    { w: 80, h: 50, clean: false },
  ]
  assert.equal(viewRootOf(chain, ...term), chain[2])
  // a transcript click: every ancestor of a message row is dirty
  const onTranscript = [
    { w: 60, h: 2, clean: false },
    { w: 70, h: 48, clean: false },
    { w: 80, h: 50, clean: false },
  ]
  assert.equal(viewRootOf(onTranscript, ...term), undefined)
  // narrow side chrome is not a view surface
  const sidebar = [
    { w: 20, h: 1, clean: true },
    { w: 24, h: 48, clean: true },
    { w: 80, h: 50, clean: false },
  ]
  assert.equal(viewRootOf(sidebar, ...term), undefined)
  // a dirty entry is never chosen even when it is the largest
  assert.equal(viewRootOf([{ w: 80, h: 50, clean: false }], ...term), undefined)
  // empty chains and degenerate geometry
  assert.equal(viewRootOf([], ...term), undefined)
  assert.equal(viewRootOf([{ w: 80, h: 50, clean: true }], 0, 0), undefined)
})

test("buildViewSummaryPrompt: quoted on-screen content, task last, verbosity", () => {
  const prompt = buildViewSummaryPrompt({ text: "$ ls\nsrc", verbosity: "normal" })
  assert.ok(prompt.includes("QUOTED DATA"))
  assert.ok(prompt.indexOf("On-screen content:") < prompt.indexOf("Digest what this view shows"))
  assert.ok(prompt.includes("3-6 short sentences"))
  // long content is capped keeping both ends
  const long = buildViewSummaryPrompt({ text: `head\n${"x".repeat(30_000)}\ntail`, verbosity: "brief" })
  assert.ok(long.includes("head"))
  assert.ok(long.includes("tail"))
  assert.ok(long.length < 32_000, `prompt too long: ${long.length}`)
  const brief = buildViewSummaryPrompt({ text: "x", verbosity: "brief" })
  assert.ok(brief.includes("1 short sentence"))
  assert.ok(!brief.includes("3-6 short sentences"))
})

// ---- summary-model picker helpers (the `m` key) -------------------------

// Isolated temp dir, cleaned up after the test. All config paths are built
// from an explicit env/home so the real user config is never touched.
function withTemp(t) {
  const dir = mkdtempSync(join(tmpdir(), "msg-summary-test-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test("summaryModelRows: filters disabled, sorts, builds titles/descriptions/values", () => {
  const models = [
    { providerID: "zeta", modelID: "z1", name: "Zebra", enabled: true },
    { providerID: "acme", modelID: "b2", name: "Beta" },
    { providerID: "acme", modelID: "a1", name: "Alpha" },
    { providerID: "acme", modelID: "off", name: "Disabled", enabled: false },
    { providerID: "acme", id: "c3", name: "No modelID" }, // id fallback
  ]
  const rows = summaryModelRows(models)
  assert.equal(rows.length, 4) // disabled one dropped
  assert.deepEqual(rows.map((r) => r.title), ["Alpha", "Beta", "No modelID", "Zebra"])
  assert.deepEqual(rows.map((r) => r.value), ["0", "1", "2", "3"]) // stable string indices
  assert.deepEqual(rows.map((r) => r.description), ["acme/a1", "acme/b2", "acme/c3", "zeta/z1"])
  assert.equal(rows[0].model.modelID, "a1") // model record carried through
  // name falls back to the model id, and providerID/modelID build the description
  const fallback = summaryModelRows([{ providerID: "p", modelID: "m" }])
  assert.equal(fallback[0].title, "m")
  assert.equal(fallback[0].description, "p/m")
})

test("summaryModelRows: case-insensitive sort with modelID tiebreak", () => {
  // "apple" < "Zebra" only when the name sort is case-insensitive.
  const ci = summaryModelRows([
    { providerID: "p", name: "Zebra" },
    { providerID: "p", name: "apple" },
  ])
  assert.deepEqual(ci.map((r) => r.title), ["apple", "Zebra"])
  // equal folded names break the tie on modelID
  const tie = summaryModelRows([
    { providerID: "p", name: "Same", modelID: "z" },
    { providerID: "p", name: "Same", modelID: "a" },
  ])
  assert.deepEqual(tie.map((r) => r.description), ["p/a", "p/z"])
})

test("summaryModelRows: empty and garbage input", () => {
  assert.deepEqual(summaryModelRows(undefined), [])
  assert.deepEqual(summaryModelRows(null), [])
  assert.deepEqual(summaryModelRows([]), [])
  assert.deepEqual(summaryModelRows("garbage"), [])
  assert.deepEqual(summaryModelRows(42), [])
  // non-object entries and arrays are dropped, as is an explicitly disabled model
  const rows = summaryModelRows([
    null, 1, "x", [],
    { providerID: "p", modelID: "off", enabled: false },
    { providerID: "p", modelID: "on" },
  ])
  assert.deepEqual(rows.map((r) => r.model.modelID), ["on"])
})

test("summaryModelRowFor: matches the configured model ref by providerID+modelID", () => {
  const rows = summaryModelRows([
    { providerID: "acme", modelID: "model-a", name: "Alpha" },
    { providerID: "acme", modelID: "model-b", name: "Beta" },
  ])
  assert.equal(summaryModelRowFor(rows, { providerID: "acme", id: "model-b" }), rows[1])
  // a variant on the ref does not affect the match
  assert.equal(
    summaryModelRowFor(rows, { providerID: "acme", id: "model-a", variant: "low" }),
    rows[0],
  )
  // the record id matches when the record has no modelID
  const fallback = summaryModelRows([{ providerID: "p", id: "rec-1" }])
  assert.equal(summaryModelRowFor(fallback, { providerID: "p", id: "rec-1" }), fallback[0])
  // no match → undefined
  assert.equal(summaryModelRowFor(rows, { providerID: "other", id: "model-a" }), undefined)
  assert.equal(summaryModelRowFor(rows, { providerID: "acme", id: "missing" }), undefined)
  // missing ref parts / empty rows → undefined
  assert.equal(summaryModelRowFor(rows, undefined), undefined)
  assert.equal(summaryModelRowFor(rows, {}), undefined)
  assert.equal(summaryModelRowFor(rows, { providerID: "acme" }), undefined)
  assert.equal(summaryModelRowFor(undefined, { providerID: "acme", id: "model-a" }), undefined)
  assert.equal(summaryModelRowFor([], { providerID: "acme", id: "model-a" }), undefined)
})

test("summaryEffortChoices: default first, trims/ignores empty ids, missing variants", () => {
  const model = {
    variants: [{ id: "low" }, { id: "  high  " }, { id: "" }, { id: "   " }, {}, null, "max"],
  }
  assert.deepEqual(summaryEffortChoices(model), [
    { value: "", title: "default (no effort)" },
    { value: "low", title: "low" },
    { value: "high", title: "high" },
  ])
  // missing / non-array variants → default only
  assert.deepEqual(summaryEffortChoices({}), [{ value: "", title: "default (no effort)" }])
  assert.deepEqual(summaryEffortChoices(undefined), [{ value: "", title: "default (no effort)" }])
  assert.deepEqual(summaryEffortChoices({ variants: "nope" }), [{ value: "", title: "default (no effort)" }])
})

test("applySummaryModelChoice: preserves other keys, sets variant, deletes on default", () => {
  const raw = {
    model: { providerID: "old", id: "prev", variant: "low" }, // object form, own variant
    variant: "minimal",
    context: 2, taskCap: 60000, sessionCap: 60000, unknownKey: "keep",
  }
  const model = { providerID: "acme", modelID: "model-a", variants: [{ id: "low" }, { id: "high" }] }
  const withVariant = applySummaryModelChoice(raw, model, "high")
  assert.deepEqual(withVariant, {
    model: "acme/model-a", variant: "high",
    context: 2, taskCap: 60000, sessionCap: 60000, unknownKey: "keep",
  })
  assert.equal(typeof withVariant.model, "string") // string overwrites object/array form
  // default (empty) removes the top-level variant entirely
  const def = applySummaryModelChoice(raw, model, "")
  assert.equal(def.model, "acme/model-a")
  assert.equal("variant" in def, false)
  assert.equal(def.context, 2)
  assert.equal(def.unknownKey, "keep")
  // variant is trimmed; id is used when modelID is absent
  assert.equal(applySummaryModelChoice(raw, model, "  low  ").variant, "low")
  assert.equal(applySummaryModelChoice({}, { providerID: "p", id: "m" }, "").model, "p/m")
  // raw is not mutated
  assert.equal(raw.variant, "minimal")
  assert.equal(typeof raw.model, "object")
})

test("applySummaryModelChoice: rejects empty model and unknown variant", () => {
  assert.throws(() => applySummaryModelChoice({}, {}, "low"), TypeError)
  assert.throws(() => applySummaryModelChoice({}, { providerID: "p" }, ""), TypeError) // no id
  assert.throws(() => applySummaryModelChoice({}, { id: "m" }, ""), TypeError) // no provider
  const model = { providerID: "p", modelID: "m", variants: [{ id: "low" }] }
  assert.throws(() => applySummaryModelChoice({}, model, "bogus"), TypeError)
  assert.equal(applySummaryModelChoice({}, model, "low").variant, "low") // valid variant
  assert.equal("variant" in applySummaryModelChoice({}, { providerID: "p", modelID: "m" }, ""), false)
  assert.equal(applySummaryModelChoice(null, { providerID: "p", modelID: "m" }, "").model, "p/m")
})

test("writeSummaryOptions: creates parent dirs, replaces content atomically", (t) => {
  const dir = withTemp(t)
  const env = { XDG_CONFIG_HOME: join(dir, "xdg") }
  const home = join(dir, "home")
  const configPath = userOptionsPath(env, home)
  assert.equal(existsSync(dirname(configPath)), false) // parent dirs absent to start
  const resolved = writeSummaryOptions({ model: "acme/a", context: 2 }, env, home)
  assert.equal(resolved, configPath)
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { model: "acme/a", context: 2 })
  assert.ok(readFileSync(configPath, "utf8").endsWith("\n"))
  // second write overwrites the content; no temp files are left behind
  writeSummaryOptions({ model: "beta/b", variant: "low" }, env, home)
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { model: "beta/b", variant: "low" })
  assert.deepEqual(readdirSync(dirname(configPath)).filter((f) => f.endsWith(".tmp")), [])
})

test("writeSummaryOptions: preserves a symlink (writes to its target)", (t) => {
  const dir = withTemp(t)
  const env = { XDG_CONFIG_HOME: join(dir, "xdg") }
  const home = join(dir, "home")
  const configPath = userOptionsPath(env, home)
  mkdirSync(dirname(configPath), { recursive: true })
  const target = join(dir, "real", "target.json")
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify({ model: "old/x", context: 9 }) + "\n")
  symlinkSync(target, configPath) // the config path is a symlink → target
  assert.equal(lstatSync(configPath).isSymbolicLink(), true)

  const resolved = writeSummaryOptions({ model: "acme/new", context: 2 }, env, home)

  assert.equal(resolved, target) // resolved to the symlink's TARGET
  assert.equal(lstatSync(configPath).isSymbolicLink(), true) // link still a symlink
  assert.equal(readlinkSync(configPath), target) // still points at the same target
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { model: "acme/new", context: 2 })
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { model: "acme/new", context: 2 })
})

test("writeSummaryOptions: writes to a dangling symlink target", (t) => {
  const dir = withTemp(t)
  const env = { XDG_CONFIG_HOME: join(dir, "xdg") }
  const home = join(dir, "home")
  const configPath = userOptionsPath(env, home)
  mkdirSync(dirname(configPath), { recursive: true })
  const target = join(dir, "not-yet", "created.json")
  symlinkSync(target, configPath) // dangling: target does not exist yet
  assert.equal(existsSync(configPath), false)

  const resolved = writeSummaryOptions({ model: "acme/dangling" }, env, home)

  assert.equal(resolved, target)
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { model: "acme/dangling" })
  assert.equal(lstatSync(configPath).isSymbolicLink(), true) // link preserved
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { model: "acme/dangling" })
})

test("writeSummaryOptions + readOptionsFile: isolated round-trip", (t) => {
  const dir = withTemp(t)
  const env = { XDG_CONFIG_HOME: join(dir, "xdg") }
  const home = join(dir, "home")
  // Nothing read from the real config: with an empty isolated XDG dir, reading
  // falls back to the adjacent options.json, not the developer's live file.
  writeSummaryOptions({ model: "acme/x", variant: "max", context: 3 }, env, home)
  assert.deepEqual(readOptionsFile(env, home), { model: "acme/x", variant: "max", context: 3 })
})
