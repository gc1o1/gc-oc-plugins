"use strict";

import test from "node:test";
import assert from "node:assert/strict";
import {
  NOTICE_PREVIEW_BYTES,
  formatElapsed,
  formatDuration,
  turnStatus,
  turnDuration,
  usageLabel,
  replyMeta,
  replyLabel,
  completionNotice,
} from "../core/progress.js";

function utf8(s) {
  return Buffer.byteLength(s, "utf8");
}

test("formatElapsed: sub-minute boundaries and invalid input", () => {
  assert.equal(formatElapsed(0), "0s");
  assert.equal(formatElapsed(1000), "1s");
  assert.equal(formatElapsed(59999), "59s");
  assert.equal(formatElapsed(60000), "1m 00s");
  assert.equal(formatElapsed(65000), "1m 05s");
  assert.equal(formatElapsed(125000), "2m 05s");
  assert.equal(formatElapsed(-1), null);
  assert.equal(formatElapsed(NaN), null);
  assert.equal(formatElapsed(Infinity), null);
  assert.equal(formatElapsed("1000"), null);
  assert.equal(formatElapsed(undefined), null);
});

test("formatDuration: short, long, invalid", () => {
  assert.equal(formatDuration(0), "0.0s");
  assert.equal(formatDuration(3240), "3.2s");
  assert.equal(formatDuration(59999), "60.0s");
  assert.equal(formatDuration(60000), "1m 00s");
  assert.equal(formatDuration(61000), "1m 01s");
  assert.equal(formatDuration(125000), "2m 05s");
  assert.equal(formatDuration(-1), null);
  assert.equal(formatDuration(NaN), null);
  assert.equal(formatDuration(Infinity), null);
  assert.equal(formatDuration("1000"), null);
});

test("turnStatus: queued / asking / stopping / missing timestamp / non-active", () => {
  assert.equal(turnStatus({ status: "queued" }, 1000), "Queued…");
  assert.equal(turnStatus({ status: "asking" }, 1000), "Thinking…");
  assert.equal(turnStatus({ status: "asking", startedAt: 1000 }, 5000, true), "Stopping…");
  assert.equal(turnStatus({ status: "asking", startedAt: 1000 }, 5000), "Thinking… 4s");
  assert.equal(turnStatus({ status: "asking", startedAt: 5000 }, 1000), "Thinking… 0s");
  assert.equal(turnStatus({ status: "asking", startedAt: 1000 }, NaN), "Thinking…");
  assert.equal(turnStatus({ status: "asking", startedAt: "1000" }, 5000), "Thinking…");
  assert.equal(turnStatus({ status: "ready" }, 1000), null);
  assert.equal(turnStatus({ status: "failed" }, 1000), null);
  assert.equal(turnStatus(null, 1000), null);
  assert.equal(turnStatus("queued", 1000), null);
  assert.equal(turnStatus({ status: "queued", startedAt: 1 }, -5), "Queued…");
});

test("turnDuration", () => {
  assert.equal(turnDuration({ startedAt: 1000, completedAt: 4240 }), "3.2s");
  assert.equal(turnDuration({ startedAt: 1000, completedAt: 61000 }), "1m 00s");
  assert.equal(turnDuration({ startedAt: 5000, completedAt: 1000 }), null);
  assert.equal(turnDuration({ startedAt: 1000 }), null);
  assert.equal(turnDuration({ startedAt: "1000", completedAt: 4240 }), null);
  assert.equal(turnDuration(null), null);
  assert.equal(turnDuration({}), null);
});

test("usageLabel: tokens-only / cost-only / both / zero / invalid types", () => {
  assert.equal(usageLabel({ usage: { tokens: 120 } }), "120 tokens");
  assert.equal(usageLabel({ usage: { cost: 0.02 } }), "$0.0200");
  assert.equal(usageLabel({ usage: { tokens: 10, cost: 0.02 } }), "10 tokens · $0.0200");
  assert.equal(usageLabel({ usage: { tokens: 0 } }), "0 tokens");
  assert.equal(usageLabel({ usage: { tokens: 0, cost: 0 } }), "0 tokens · $0.0000");
  assert.equal(usageLabel({ usage: { tokens: "120", cost: null } }), null);
  assert.equal(usageLabel({ usage: "nope" }), null);
  assert.equal(usageLabel({ usage: [1, 2] }), null);
  assert.equal(usageLabel({}), null);
  assert.equal(usageLabel(null), null);
});

test("replyMeta: ordering and null-part omission", () => {
  assert.equal(replyMeta({ startedAt: 1000, completedAt: 5000, usage: { tokens: 42 } }), "4.0s · 42 tokens");
  assert.equal(replyMeta({ usage: { cost: 0.01 } }), "$0.0100");
  assert.equal(replyMeta({ startedAt: 1000, completedAt: 5000 }), "4.0s");
  assert.equal(replyMeta({}), null);
});

test("replyLabel: both forms", () => {
  assert.equal(replyLabel({ startedAt: 1000, completedAt: 5000, usage: { tokens: 42 } }), "Aside · 4.0s · 42 tokens");
  assert.equal(replyLabel({}), "Aside");
  assert.equal(replyLabel({ usage: { cost: 0.01 } }), "Aside · $0.0100");
});

const SESSION_CARD = { mode: "session", scope: { sessionID: "sess-1" } };

test("completionNotice: same-session success, closed panel", () => {
  const result = completionNotice({
    type: "turn_completed",
    card: SESSION_CARD,
    turn: { status: "ready", answer: "All done." },
    activeSessionID: "sess-1",
  });
  assert.deepEqual(result, { variant: "success", message: "All done." });
});

test("completionNotice: long multiline answer -> single line, <=160 bytes, contains …", () => {
  const raw = "alpha beta gamma\n".repeat(40);
  const result = completionNotice({
    type: "turn_completed",
    card: SESSION_CARD,
    turn: { status: "ready", answer: raw },
    activeSessionID: "sess-1",
  });
  assert.equal(result.variant, "success");
  assert.ok(!/[\n\r]/.test(result.message));
  assert.ok(utf8(result.message) <= NOTICE_PREVIEW_BYTES);
  assert.ok(result.message.includes("…"));
});

test("completionNotice: whitespace-only answer falls back", () => {
  const result = completionNotice({
    type: "turn_completed",
    card: SESSION_CARD,
    turn: { status: "ready", answer: "   \n\t  " },
    activeSessionID: "sess-1",
  });
  assert.deepEqual(result, { variant: "success", message: "The aside finished." });
});

test("completionNotice: failed turn clips error and falls back", () => {
  const longError = "boom ".repeat(100);
  const clipped = completionNotice({
    type: "turn_failed",
    card: SESSION_CARD,
    turn: { status: "failed", error: { message: longError } },
    activeSessionID: "sess-1",
  });
  assert.equal(clipped.variant, "error");
  assert.ok(utf8(clipped.message) <= NOTICE_PREVIEW_BYTES);
  assert.ok(clipped.message.includes("…"));
  assert.ok(!/[\n\r]/.test(clipped.message));

  const fallback = completionNotice({
    type: "turn_failed",
    card: SESSION_CARD,
    turn: { status: "failed", error: { message: "   \n  " } },
    activeSessionID: "sess-1",
  });
  assert.deepEqual(fallback, { variant: "error", message: "The request failed." });

  const noError = completionNotice({
    type: "turn_failed",
    card: SESSION_CARD,
    turn: { status: "failed" },
    activeSessionID: "sess-1",
  });
  assert.deepEqual(noError, { variant: "error", message: "The request failed." });
});

test("completionNotice: panel open -> null", () => {
  const result = completionNotice({
    type: "turn_completed",
    card: SESSION_CARD,
    turn: { status: "ready", answer: "ok" },
    activeSessionID: "sess-1",
    openSessionIDs: new Set(["sess-1"]),
  });
  assert.equal(result, null);
});

test("completionNotice: wrong session / non-session / wrong type / null inputs", () => {
  const base = { type: "turn_completed", card: SESSION_CARD, turn: { status: "ready", answer: "ok" }, activeSessionID: "sess-1" };
  assert.equal(completionNotice({ ...base, activeSessionID: "sess-2" }), null);
  assert.equal(completionNotice({ ...base, card: { mode: "other", scope: { sessionID: "sess-1" } } }), null);
  assert.equal(completionNotice({ ...base, type: "turn_started" }), null);
  assert.equal(completionNotice({ ...base, card: null }), null);
  assert.equal(completionNotice({ ...base, turn: null }), null);
  assert.equal(completionNotice({ ...base, turn: { status: "failed", answer: "ok" } }), null);
  assert.equal(completionNotice({ ...base, card: { mode: "session", scope: { sessionID: "" } } }), null);
  assert.equal(completionNotice(undefined), null);
});
