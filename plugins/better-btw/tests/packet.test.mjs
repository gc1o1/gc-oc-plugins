import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PACKET_LIMITS,
  buildBlankPacket,
  buildNearbyPacket,
  buildPickedPacket,
  collectCandidates,
  collectPickable,
  comparePackets,
  packetBytes,
} from "../core/packet.js";
import { buildAsidePrompt } from "../core/prompt.js";
import { shortDigest } from "../core/text.js";

const BASE = 1_700_000_000_000;
const at = (index) => BASE + index * 1_000;

function user(id, text, index, extra = {}) {
  return { id, type: "user", text, time: { created: at(index) }, ...extra };
}

function textPart(text, extra = {}) {
  return { type: "text", text, ...extra };
}

function assistant(id, parts, index, { completed = true, ...extra } = {}) {
  const time = { created: at(index) };
  if (completed) time.completed = at(index) + 500;
  return { id, type: "assistant", content: parts, time, ...extra };
}

function excerpt(sourceKey, label, text, digest) {
  return {
    label,
    sourceKey,
    messageID: sourceKey.split(":")[0],
    partID: null,
    role: "user",
    created: BASE,
    text,
    bytes: Buffer.byteLength(text),
    clipped: false,
    digest: digest ?? shortDigest(text),
  };
}

test("PACKET_LIMITS are the approved hard ceilings", () => {
  assert.deepEqual(
    { ...PACKET_LIMITS },
    {
      perExcerptBytes: 3072,
      totalBytes: 12288,
      excerpts: 6,
      scanMessages: 48,
      olderPages: 3,
    },
  );
});

test("collectCandidates keep only user text and completed assistant text parts", () => {
  const messages = [
    assistant(
      "a1",
      [textPart("part zero"), { type: "reasoning", text: "no" }, { type: "text", text: "part two" }],
      2,
    ),
    user("u1", "\u001b[31muser text\u001b[0m", 1),
  ];
  const candidates = collectCandidates(messages);
  assert.deepEqual(
    candidates.map((candidate) => [candidate.sourceKey, candidate.partID, candidate.role, candidate.text]),
    [
      ["a1:p2", "2", "assistant", "part two"],
      ["a1:p0", "0", "assistant", "part zero"],
      ["u1:user", null, "user", "user text"],
    ],
  );
  for (const candidate of candidates) {
    assert.deepEqual(Object.keys(candidate), [
      "sourceKey",
      "messageID",
      "partID",
      "role",
      "created",
      "text",
    ]);
  }
});

test("excluded fields never leak into candidates, packets, picker or prompt", () => {
  const markers = [
    "REASONING_MARKER",
    "TOOL_INPUT_MARKER",
    "TOOL_OUTPUT_MARKER",
    "ATTACHMENT_MARKER",
    "ATTACHMENT_TEXT_MARKER",
    "METADATA_MARKER",
    "SYNTHETIC_PART_MARKER",
    "PART_ERROR_MARKER",
    "INCOMPLETE_MARKER",
    "ERROR_MARKER",
    "STREAMING_MARKER",
    "MESSAGE_SYNTHETIC_MARKER",
    "SYNTHETIC_USER_MARKER",
    "METADATA_MESSAGE_MARKER",
  ];
  const messages = [
    user("u1", "Visible user question", 1),
    assistant(
      "a1",
      [
        textPart("Visible assistant answer"),
        { type: "reasoning", text: "REASONING_MARKER" },
        {
          type: "tool",
          tool: "shell",
          input: { command: "TOOL_INPUT_MARKER" },
          output: "TOOL_OUTPUT_MARKER",
        },
        { type: "attachment", path: "ATTACHMENT_MARKER", text: "ATTACHMENT_TEXT_MARKER" },
        { type: "metadata", text: "METADATA_MARKER" },
        textPart("SYNTHETIC_PART_MARKER", { synthetic: true }),
        { type: "text", text: "PART_ERROR_MARKER", error: { message: "failed" } },
      ],
      2,
    ),
    assistant("a2", [textPart("INCOMPLETE_MARKER")], 3, { completed: false }),
    assistant("a3", [textPart("ERROR_MARKER")], 4, { error: { message: "boom" } }),
    {
      id: "a4",
      type: "assistant",
      content: [textPart("STREAMING_MARKER")],
      time: { created: at(5) },
      status: "streaming",
    },
    assistant("a5", [textPart("MESSAGE_SYNTHETIC_MARKER")], 6, { synthetic: true }),
    user("u2", "SYNTHETIC_USER_MARKER", 7, { synthetic: true }),
    { id: "m1", type: "metadata", text: "METADATA_MESSAGE_MARKER", time: { created: at(8) } },
  ];

  const packet = buildNearbyPacket({ messages, scope: { sessionID: "s" }, now: 123 });
  const pickable = collectPickable(messages);
  const candidates = collectCandidates(messages);
  const promptResult = buildAsidePrompt({ question: "What happened?", packet });
  assert.equal(promptResult.ok, true);

  const haystacks = [
    JSON.stringify(packet),
    JSON.stringify(pickable),
    JSON.stringify(candidates),
    promptResult.prompt,
  ];
  for (const marker of markers) {
    for (const haystack of haystacks) {
      assert.ok(!haystack.includes(marker), `${marker} leaked`);
    }
  }
  assert.ok(promptResult.prompt.includes("Visible user question"));
  assert.ok(promptResult.prompt.includes("Visible assistant answer"));
  assert.equal(packet.omitted.incomplete, 1);
});

test("nearby packets are newest-first selected and chronologically labelled", () => {
  const messages = [
    user("u2", "four", 4),
    assistant("a2", [textPart("three-a"), textPart("three-b")], 3),
    assistant("a1", [textPart("two")], 2),
    user("u1", "one", 1),
  ];
  const packet = buildNearbyPacket({ messages, scope: { sessionID: "s" }, now: 99 });
  assert.deepEqual(
    packet.excerpts.map((item) => [item.label, item.sourceKey, item.text]),
    [
      ["[1]", "u1:user", "one"],
      ["[2]", "a1:p0", "two"],
      ["[3]", "a2:p0", "three-a"],
      ["[4]", "a2:p1", "three-b"],
      ["[5]", "u2:user", "four"],
    ],
  );
  assert.deepEqual(packet.boundary, { messageID: "u2", created: at(4) });
  assert.deepEqual(packet.omitted, { messages: 0, clipped: 0, incomplete: 0, atBoundary: false });
  assert.equal(packet.truncated, false);
  assert.equal(packet.capturedAt, 99);
  assert.equal(packet.mode, "nearby");
  assert.equal(packet.version, 1);
});

test("any compaction is a hard boundary and is never included", () => {
  const messages = [
    user("u3", "after", 5),
    { id: "c1", type: "compaction", status: "completed", summary: "COMPACTION_SUMMARY", time: { created: at(4) } },
    user("u2", "before", 3),
    user("u1", "older", 2),
  ];
  const packet = buildNearbyPacket({ messages, scope: {}, now: 1 });
  assert.deepEqual(packet.excerpts.map((item) => item.text), ["after"]);
  assert.equal(packet.omitted.atBoundary, true);
  assert.equal(packet.omitted.messages, 0);
  assert.equal(packet.boundary.messageID, "u3");
  assert.ok(!JSON.stringify(packet).includes("COMPACTION_SUMMARY"));

  // A running fold also hides everything older than it. Letting the walk
  // continue would show pre-compaction text under a post-compaction label.
  const running = buildNearbyPacket({
    messages: [
      { id: "c2", type: "compaction", status: "running", summary: "RUNNING_SUMMARY", time: { created: at(4) } },
      user("u1", "older", 2),
    ],
    scope: {},
    now: 1,
  });
  assert.deepEqual(running.excerpts, []);
  assert.equal(running.omitted.atBoundary, true);
  assert.equal(running.boundary.messageID, "c2");
  assert.ok(!JSON.stringify(running).includes("RUNNING_SUMMARY"));

  const failed = buildNearbyPacket({
    messages: [
      { id: "c3", type: "compaction", status: "failed", time: { created: at(4) } },
      user("u1", "older", 2),
    ],
    scope: {},
    now: 1,
  });
  assert.deepEqual(failed.excerpts, []);
  assert.equal(failed.omitted.atBoundary, true);
});

test("a compaction without time.created still blocks older text", () => {
  const messages = [
    user("u-after", "after", 5),
    { id: "c1", type: "compaction", status: "completed", summary: "NO_TIME_SUMMARY" },
    user("u-before", "before", 3),
  ];
  const packet = buildNearbyPacket({ messages, scope: {}, now: 1 });
  assert.deepEqual(packet.excerpts.map((item) => item.text), ["after"]);
  assert.equal(packet.omitted.atBoundary, true);
  assert.equal(packet.boundary.messageID, "u-after");
  assert.ok(!JSON.stringify(packet).includes("before"));
  assert.ok(!JSON.stringify(packet).includes("NO_TIME_SUMMARY"));
  assert.deepEqual(collectCandidates(messages).map((candidate) => candidate.text), ["after"]);

  const leading = buildNearbyPacket({
    messages: [
      { id: "c0", type: "compaction", status: "running" },
      user("u1", "older", 2),
    ],
    scope: {},
    now: 1,
  });
  assert.deepEqual(leading.excerpts, []);
  assert.equal(leading.boundary.messageID, "c0");
  assert.equal(leading.omitted.atBoundary, true);
});

test("a tool message with role user cannot contribute text", () => {
  const messages = [
    { id: "t1", type: "tool", role: "user", text: "SECRET_TOOL_TEXT", time: { created: at(2) } },
    user("u1", "visible", 1),
  ];
  const packet = buildNearbyPacket({ messages, scope: {}, now: 1 });
  assert.deepEqual(packet.excerpts.map((item) => item.text), ["visible"]);
  assert.ok(!JSON.stringify(packet).includes("SECRET_TOOL_TEXT"));
  assert.equal(collectCandidates(messages).length, 1);
  assert.equal(collectPickable(messages).length, 1);
});

test("duplicate source keys are deduplicated", () => {
  const duplicate = user("u1", "once", 1);
  const messages = [duplicate, duplicate, user("u0", "zero", 0)];
  const packet = buildNearbyPacket({ messages, scope: {}, now: 1 });
  assert.deepEqual(packet.excerpts.map((item) => item.text), ["zero", "once"]);
  assert.equal(packet.omitted.messages, 0);
  assert.equal(packet.truncated, false);
  assert.equal(collectCandidates(messages).length, 2);
});

test("the six-excerpt ceiling drops the oldest candidates and says so", () => {
  const messages = Array.from({ length: 8 }, (_, index) => user(`u${index}`, `text ${index}`, index)).reverse();
  const packet = buildNearbyPacket({ messages, scope: {}, now: 1 });
  assert.deepEqual(packet.excerpts.map((item) => item.text), [
    "text 2",
    "text 3",
    "text 4",
    "text 5",
    "text 6",
    "text 7",
  ]);
  assert.deepEqual(packet.excerpts.map((item) => item.label), ["[1]", "[2]", "[3]", "[4]", "[5]", "[6]"]);
  assert.equal(packet.omitted.messages, 2);
  assert.equal(packet.truncated, true);
});

test("the total byte ceiling drops candidates that do not fit", () => {
  const messages = Array.from({ length: 6 }, (_, index) =>
    assistant(`a${index}`, [textPart("x".repeat(3000))], index),
  ).reverse();
  const packet = buildNearbyPacket({ messages, scope: {}, now: 1 });
  assert.equal(packet.excerpts.length, 4);
  assert.equal(packet.omitted.messages, 2);
  assert.equal(packet.truncated, true);
  assert.ok(packetBytes(packet) <= PACKET_LIMITS.totalBytes);
  assert.deepEqual(packet.excerpts.map((item) => item.label), ["[1]", "[2]", "[3]", "[4]"]);
});

test("each excerpt is clipped and clipping is disclosed", () => {
  const packet = buildNearbyPacket({
    messages: [user("u1", "x".repeat(4000), 1)],
    scope: {},
    now: 1,
  });
  const [only] = packet.excerpts;
  assert.equal(only.clipped, true);
  assert.equal(only.bytes, Buffer.byteLength(only.text));
  assert.ok(only.bytes <= PACKET_LIMITS.perExcerptBytes);
  assert.ok(only.text.includes("\n…\n"));
  assert.equal(packet.omitted.clipped, 1);
  assert.equal(packet.truncated, false);
});

test("zero eligible text yields an empty packet and never throws", () => {
  const messages = [
    assistant("a2", [textPart("partial")], 3, { completed: false }),
    assistant("a1", [{ type: "reasoning", text: "private reasoning" }], 2),
  ];
  const packet = buildNearbyPacket({ messages, scope: { sessionID: "s" }, now: 5 });
  assert.deepEqual(packet.excerpts, []);
  assert.deepEqual(packet.omitted, { messages: 0, clipped: 0, incomplete: 1, atBoundary: false });
  assert.equal(packet.truncated, false);
  assert.equal(packet.boundary.messageID, "a2");
  assert.doesNotThrow(() => buildNearbyPacket({ messages: undefined, scope: {}, now: 1 }));
  assert.doesNotThrow(() => buildNearbyPacket({ messages: "nope", scope: {}, now: 1 }));
});

test("packets are JSON-serializable and do not share mutable state with inputs", () => {
  const scope = { sessionID: "s", location: { directory: "/work" } };
  const part = textPart("copied text");
  const messages = [assistant("a1", [part], 2), user("u1", "one", 1)];
  const packet = buildNearbyPacket({ messages, scope, now: 1 });
  messages.push(user("u2", "late", 3));
  part.text = "mutated";
  scope.sessionID = "changed";

  assert.deepEqual(packet.excerpts.map((item) => item.text), ["one", "copied text"]);
  assert.equal(packet.scope.sessionID, "s");
  assert.equal(JSON.parse(JSON.stringify(packet)).excerpts.length, 2);
  assert.ok(Object.isFrozen(packet));
  assert.ok(Object.isFrozen(packet.excerpts));
});

test("collectPickable returns every allowlisted candidate clipped to one excerpt", () => {
  const messages = [
    assistant("a1", [textPart("y".repeat(4000))], 2),
    user("u1", "short", 1),
  ];
  const pickable = collectPickable(messages);
  assert.equal(pickable.length, 2);
  assert.deepEqual(pickable.map((item) => item.sourceKey), ["a1:p0", "u1:user"]);
  assert.equal(pickable[0].clipped, true);
  assert.ok(pickable[0].bytes <= PACKET_LIMITS.perExcerptBytes);
  assert.equal(typeof pickable[0].digest, "string");
  assert.equal(pickable[1].clipped, false);
});

test("buildPickedPacket preserves selection order and pasted local sources", () => {
  const packet = buildPickedPacket({
    selections: [
      { sourceKey: "a1:p0", messageID: "a1", partID: "0", role: "assistant", created: at(2), text: " first " },
      { text: "pasted words", role: "user", localKey: "paste-one" },
      { sourceKey: "u1:user", messageID: "u1", partID: null, role: "user", text: "last" },
    ],
    scope: { sessionID: "s" },
    now: 777,
  });
  assert.equal(packet.mode, "picked");
  assert.equal(packet.boundary, null);
  assert.deepEqual(
    packet.excerpts.map((item) => [item.label, item.sourceKey, item.messageID, item.partID, item.role]),
    [
      ["[1]", "a1:p0", "a1", "0", "assistant"],
      ["[2]", "local:paste-one", null, null, "user"],
      ["[3]", "u1:user", "u1", null, "user"],
    ],
  );
  assert.equal(packet.excerpts[1].text, "pasted words");
  assert.equal(packet.excerpts[1].created, 777);
  assert.equal(packet.excerpts[0].text, " first ");
  assert.equal(packet.omitted.clipped, 0);
  assert.equal(JSON.parse(JSON.stringify(packet)).mode, "picked");
});

test("picked selections enforce count and total-byte limits with errors", () => {
  const tooMany = buildPickedPacket({
    selections: Array.from({ length: 7 }, (_, index) => ({
      text: `selection ${index}`,
      role: "user",
      localKey: `p${index}`,
    })),
    scope: {},
    now: 1,
  });
  assert.equal(tooMany.error.code, "too_many");

  const tooLarge = buildPickedPacket({
    selections: Array.from({ length: 5 }, (_, index) => ({
      text: "x".repeat(3000),
      role: "user",
      localKey: `p${index}`,
    })),
    scope: {},
    now: 1,
  });
  assert.equal(tooLarge.error.code, "too_large");
});

test("an over-budget picked excerpt is rejected, never silently clipped", () => {
  const bare = buildPickedPacket({
    selections: [{ text: "x".repeat(4000) }],
    scope: {},
    now: 1,
  });
  assert.equal(bare.error.code, "excerpt_too_large");
  assert.match(bare.error.message, /Excerpt 1/);

  const oversized = buildPickedPacket({
    selections: [{ text: "x".repeat(4000), role: "user", localKey: "one" }],
    scope: {},
    now: 1,
  });
  assert.equal(oversized.error.code, "excerpt_too_large");
  assert.match(oversized.error.message, /Excerpt 1/);
  assert.match(oversized.error.message, /3072/);
  assert.equal(oversized.excerpts, undefined);

  const second = buildPickedPacket({
    selections: [
      { text: "fits", role: "user", localKey: "one" },
      { text: "x".repeat(4000), role: "user", localKey: "two" },
    ],
    scope: {},
    now: 1,
  });
  assert.equal(second.error.code, "excerpt_too_large");
  assert.match(second.error.message, /Excerpt 2/);

  const atLimit = buildPickedPacket({
    selections: [
      { text: "x".repeat(PACKET_LIMITS.perExcerptBytes), role: "user", localKey: "limit" },
    ],
    scope: {},
    now: 1,
  });
  assert.equal(atLimit.error, undefined);
  assert.equal(atLimit.excerpts[0].text.length, PACKET_LIMITS.perExcerptBytes);
  assert.equal(atLimit.excerpts[0].bytes, PACKET_LIMITS.perExcerptBytes);
  assert.equal(atLimit.excerpts[0].clipped, false);
  assert.equal(atLimit.omitted.clipped, 0);
});

test("buildBlankPacket reads nothing and carries no boundary", () => {
  const packet = buildBlankPacket({ scope: { sessionID: "s" }, now: 42 });
  assert.deepEqual(packet, {
    version: 1,
    mode: "blank",
    scope: { sessionID: "s" },
    capturedAt: 42,
    boundary: null,
    excerpts: [],
    omitted: { messages: 0, clipped: 0, incomplete: 0, atBoundary: false },
    truncated: false,
  });
});

test("comparePackets matches by sourceKey and ignores numbering-only changes", () => {
  const before = {
    excerpts: [
      excerpt("s1", "[1]", "one"),
      excerpt("s2", "[2]", "two"),
      excerpt("s3", "[3]", "three"),
    ],
  };
  const after = {
    excerpts: [
      excerpt("s1", "[3]", "one"),
      excerpt("s2", "[2]", "two edited"),
      excerpt("s4", "[1]", "four"),
    ],
  };
  const diff = comparePackets(before, after);
  assert.deepEqual(diff.added.map((item) => item.sourceKey), ["s4"]);
  assert.deepEqual(diff.removed.map((item) => item.sourceKey), ["s3"]);
  assert.deepEqual(diff.edited.map((item) => [item.sourceKey, item.beforeLabel, item.afterLabel, item.text]), [
    ["s2", "[2]", "[2]", "two edited"],
  ]);
  assert.deepEqual(diff.unchanged.map((item) => [item.sourceKey, item.beforeLabel, item.afterLabel]), [
    ["s1", "[1]", "[3]"],
  ]);
  assert.equal(diff.added[0].afterLabel, "[1]");
  assert.equal(diff.removed[0].beforeLabel, "[3]");

  const renumbered = comparePackets(
    { excerpts: [excerpt("s1", "[1]", "one"), excerpt("s2", "[2]", "two")] },
    { excerpts: [excerpt("s2", "[1]", "two"), excerpt("s1", "[2]", "one")] },
  );
  assert.equal(renumbered.unchanged.length, 2);
  assert.equal(renumbered.added.length + renumbered.removed.length + renumbered.edited.length, 0);
});

test("the scan window bounds candidates while the boundary comes from the whole page", () => {
  const messages = Array.from({ length: 60 }, (_, index) => user(`u${index}`, `text ${index}`, index)).reverse();
  const packet = buildNearbyPacket({ messages, scope: {}, now: 1 });
  assert.equal(packet.boundary.messageID, "u59");
  assert.equal(packet.excerpts.length, 6);
  assert.deepEqual(packet.excerpts.map((item) => item.text), [
    "text 54",
    "text 55",
    "text 56",
    "text 57",
    "text 58",
    "text 59",
  ]);
  // 48 messages were scanned; 6 fit. Older messages were never observed as
  // candidates and are not invented into the omitted count.
  assert.equal(packet.omitted.messages, 42);
  assert.equal(packet.truncated, true);
  assert.equal(collectCandidates(messages).length, 48);

  const partial = buildNearbyPacket({
    messages: [
      {
        id: "a-partial",
        type: "assistant",
        content: [{ type: "tool", tool: "shell" }],
        time: { created: at(1) },
      },
    ],
    scope: {},
    now: 1,
  });
  assert.equal(partial.omitted.incomplete, 1);
  assert.deepEqual(partial.excerpts, []);

  // A compaction outside the scan window still marks the page boundary, but
  // the window is taken in page order so its older text is never read.
  const beyondWindow = buildNearbyPacket({
    messages: [
      ...Array.from({ length: 5 }, (_, index) => user(`n${index}`, `new ${index}`, 10 + index)).reverse(),
      { id: "c9", type: "compaction", status: "completed" },
      user("old", "old", 1),
    ],
    scope: {},
    now: 1,
    limits: { scanMessages: 5 },
  });
  assert.equal(beyondWindow.omitted.atBoundary, true);
  assert.equal(beyondWindow.excerpts.length, 5);
  assert.ok(!beyondWindow.excerpts.some((item) => item.text === "old"));
});

test("page order includes untimestamped text and prevents post-compaction leakage", () => {
  const untimed = (id, text) => ({ id, type: "user", text });
  const page = [
    untimed("u1", "new0"),
    untimed("u2", "new1"),
    untimed("u3", "new2"),
    untimed("u4", "new3"),
    untimed("u5", "new4"),
    { id: "c1", type: "compaction", status: "running" },
    user("older", "LEAK", 1),
  ];
  const packet = buildNearbyPacket({
    messages: page,
    scope: {},
    now: 1,
    limits: { scanMessages: 5 },
  });
  assert.deepEqual(packet.excerpts.map((item) => item.text), [
    "new4",
    "new3",
    "new2",
    "new1",
    "new0",
  ]);
  assert.deepEqual(packet.excerpts.map((item) => item.label), ["[1]", "[2]", "[3]", "[4]", "[5]"]);
  assert.deepEqual(packet.excerpts.map((item) => item.created), [null, null, null, null, null]);
  assert.equal(packet.omitted.atBoundary, true);
  assert.equal(packet.omitted.messages, 0);
  assert.equal(packet.truncated, false);
  assert.ok(!JSON.stringify(packet).includes("LEAK"));
  assert.equal(collectCandidates(page).length, 5);

  // A completed assistant reply without time.created is still eligible; only
  // completion (time.completed) is required.
  const unlabeledAssistant = {
    id: "a-unlabeled",
    type: "assistant",
    content: [{ type: "text", text: "assistant text" }],
    time: { completed: at(1) },
  };
  const assistantPacket = buildNearbyPacket({
    messages: [unlabeledAssistant],
    scope: {},
    now: 1,
  });
  assert.equal(assistantPacket.excerpts.length, 1);
  assert.equal(assistantPacket.excerpts[0].text, "assistant text");
  assert.equal(assistantPacket.excerpts[0].created, null);
  assert.equal(assistantPacket.omitted.incomplete, 0);

  // A timestamped message after a mid-window compaction must not be sorted
  // ahead of the boundary, even though its timestamp is older than the prefix.
  const middle = [
    user("n1", "new one", 5),
    user("n2", "new two", 4),
    user("n3", "new three", 3),
    { id: "c2", type: "compaction", status: "running" },
    user("leak", "LEAK", 2),
  ];
  const bounded = buildNearbyPacket({ messages: middle, scope: {}, now: 1 });
  assert.deepEqual(bounded.excerpts.map((item) => item.text), [
    "new three",
    "new two",
    "new one",
  ]);
  assert.equal(bounded.omitted.atBoundary, true);
  assert.ok(!JSON.stringify(bounded).includes("LEAK"));
});

test("packetBytes sums excerpt byte counts", () => {
  assert.equal(packetBytes({ excerpts: [{ bytes: 5 }, { bytes: 7 }] }), 12);
  assert.equal(packetBytes({ excerpts: [{ text: "é" }] }), 2);
  assert.equal(packetBytes(null), 0);
});
