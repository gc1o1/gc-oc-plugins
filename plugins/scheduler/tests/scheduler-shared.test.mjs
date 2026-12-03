// tests/scheduler-shared.test.mjs — unit tests for the scheduler plugin's
// pure core (../shared.js): the ported companion-TUI rule engine plus the
// dispatch/reconcile state machine glue.  node:test, siblings' convention.

import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_SCHEDULE_EVENTS,
  SCHEDULE_VERSION,
  SchedRpc,
  applyFire,
  applyStartupMissPolicy,
  buildWhenPrompt,
  clearScheduleEntryAlert,
  collectDueSchedules,
  compareScheduleEntries,
  createScheduleEntry,
  describeScheduleRule,
  dispatchScheduleEntry,
  formatScheduleForm,
  isSpentScheduleEntry,
  makePendingOccurrence,
  markUnresolved,
  nextOccurrence,
  normalizeScheduleStore,
  occurrenceMessageID,
  parseInterpretedWhen,
  parseLocalDateTime,
  parseScheduleForm,
  parseWhen,
  purgeSpentScheduleEntries,
  receiptIdentity,
  reconcileScheduleEntry,
  rewriteScheduleFormWhen,
  scheduleAlertLabel,
  scheduleBadgeText,
  scheduleEntryAlert,
  scheduleEntryState,
  scheduleFormWhen,
  scheduleRowParts,
  scheduleRowTitle,
  scheduleWhenLabel,
  scanMessagesForID,
  tryParseWhen,
} from "../shared.js";

// Local 2026-10-07 12:00 (a Wednesday) — the engine is wall-clock local.
const NOW = new Date(2026, 9, 7, 12, 0, 0).getTime();

function freshEntry(overrides = {}) {
  return createScheduleEntry({
    prompt: "Run the report",
    rule: { type: "asap" },
    nextRunAt: NOW,
    now: NOW,
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// When grammar
// ---------------------------------------------------------------------------

test("parseWhen understands every When grammar form", () => {
  assert.equal(parseWhen("ASAP", NOW).rule.type, "asap");
  assert.equal(parseWhen("ASAP", NOW).nextRunAt, NOW);

  const manual = parseWhen("MANUAL", NOW);
  assert.equal(manual.rule.type, "manual");
  assert.equal(manual.nextRunAt, null);

  const once = parseWhen("2026-10-08 09:30", NOW);
  assert.equal(once.rule.type, "once");
  assert.equal(once.nextRunAt, parseLocalDateTime("2026-10-08 09:30"));

  const every = parseWhen("every 30 minutes", NOW);
  assert.equal(every.rule.type, "interval");
  assert.equal(every.rule.count, 30);
  assert.equal(every.rule.unit, "minute");
  assert.ok(every.nextRunAt > NOW);
  assert.match(describeScheduleRule(every.rule), /^every 30 minutes starting /);

  const daily = parseWhen("daily at 09:00", NOW);
  assert.equal(describeScheduleRule(daily.rule), "daily at 09:00");
  assert.equal(new Date(daily.nextRunAt).getHours(), 9);
  assert.ok(daily.nextRunAt > NOW);

  const weekly = parseWhen("weekly mon,fri at 17:00", NOW);
  assert.equal(describeScheduleRule(weekly.rule), "weekly mon,fri at 17:00");
  const weeklyDay = new Date(weekly.nextRunAt).getDay();
  assert.ok([1, 5].includes(weeklyDay), `got day ${weeklyDay}`);
  assert.equal(new Date(weekly.nextRunAt).getHours(), 17);

  const cron = parseWhen("cron 0 9 * * 1-5", NOW);
  assert.equal(cron.rule.type, "cron");
  assert.match(describeScheduleRule(cron.rule), /^cron /);
  assert.ok(cron.nextRunAt > NOW);
  assert.equal(new Date(cron.nextRunAt).getHours(), 9);
  assert.ok([1, 2, 3, 4, 5].includes(new Date(cron.nextRunAt).getDay()));
});

test("parseWhen rejects garbage and past one-shots", () => {
  assert.throws(() => parseWhen("gibberish", NOW));
  assert.throws(() => parseWhen("", NOW));
  assert.throws(() => parseWhen("2020-01-01 10:00", NOW), /future/);
  assert.equal(tryParseWhen("gibberish", NOW), null);
  assert.ok(tryParseWhen("ASAP", NOW)?.rule);
});

test("nextOccurrence steps daily rules through wall times", () => {
  const { rule } = parseWhen("daily at 09:00", NOW);
  const first = nextOccurrence(rule, NOW);
  const second = nextOccurrence(rule, first);
  assert.ok(first > NOW);
  assert.ok(second > first);
  for (const at of [first, second]) {
    assert.equal(new Date(at).getHours(), 9);
    assert.equal(new Date(at).getMinutes(), 0);
  }
});

test("occurrenceMessageID is deterministic", () => {
  assert.equal(occurrenceMessageID("sch_a", NOW), occurrenceMessageID("sch_a", NOW));
  assert.notEqual(occurrenceMessageID("sch_a", NOW), occurrenceMessageID("sch_b", NOW));
});

test("parseScheduleForm round-trips through the schedule form helpers", () => {
  const form = "When: daily at 09:00\n\nPrompt:\nRun the report\nwith details";
  const parsed = parseScheduleForm(form, NOW);
  assert.equal(parsed.prompt, "Run the report\nwith details");
  assert.equal(describeScheduleRule(parsed.rule), "daily at 09:00");

  const span = scheduleFormWhen(form);
  assert.equal(span.value, "daily at 09:00");

  const rewritten = rewriteScheduleFormWhen(form, "ASAP");
  assert.equal(parseScheduleForm(rewritten, NOW).rule.type, "asap");

  const entry = createScheduleEntry({ prompt: "Do it", rule: parsed.rule, nextRunAt: parsed.nextRunAt, now: NOW });
  assert.equal(formatScheduleForm(entry), "When: daily at 09:00\nPrompt:\nDo it");
});

// ---------------------------------------------------------------------------
// Store normalization + startup policy
// ---------------------------------------------------------------------------

test("normalizeScheduleStore round-trips entries and quarantines unknown occurrence states", () => {
  const raw = {
    version: SCHEDULE_VERSION,
    sessions: {
      s1: [freshEntry({ id: "sch_a" })],
    },
  };
  const store = normalizeScheduleStore(raw, undefined, NOW);
  assert.equal(store.version, SCHEDULE_VERSION);
  assert.equal(store.sessions.s1.length, 1);
  assert.equal(store.sessions.s1[0].id, "sch_a");
  assert.equal(store.sessions.s1[0].prompt, "Run the report");

  // An unrecognized occurrence state must never come back as "pending"
  // (that would silently re-arm an auto-resend of possibly-admitted work).
  const weird = freshEntry({ id: "sch_b" });
  weird.pending = { dueAt: NOW - 1000, queuedAt: NOW - 2000, messageID: "msg_x1", state: "weird", attempts: 2 };
  const quarantined = normalizeScheduleStore({ sessions: { s1: [weird] } }, undefined, NOW);
  const entry = quarantined.sessions.s1[0];
  assert.equal(entry.pending.state, "unknown");
  assert.equal(entry.pending.messageID, "msg_x1");

  // ...and quarantined work is never collected for dispatch.
  assert.equal(collectDueSchedules(quarantined, NOW).length, 0);

  // Legacy queued prompts migrate as ASAP entries with pending occurrences.
  const legacy = normalizeScheduleStore({}, { s2: ["hello"] }, NOW);
  assert.equal(legacy.sessions.s2.length, 1);
  assert.equal(legacy.sessions.s2[0].rule.type, "asap");
  assert.equal(legacy.sessions.s2[0].pending.state, "pending");
  assert.equal(legacy.sessions.s2[0].prompt, "hello");
});

test("applyStartupMissPolicy marks overdue work missed", () => {
  const overdueOnce = freshEntry({
    rule: { type: "once", at: NOW - 5000 },
    nextRunAt: NOW - 5000,
  });
  applyStartupMissPolicy(overdueOnce, NOW);
  assert.equal(overdueOnce.lastOutcome, "missed");
  assert.equal(overdueOnce.enabled, false);
  assert.equal(overdueOnce.nextRunAt, null);

  const overdueRecurring = freshEntry({
    rule: { type: "weekly", weekdays: [4], minuteOfDay: 540 },
    nextRunAt: NOW - 60_000,
  });
  applyStartupMissPolicy(overdueRecurring, NOW);
  assert.equal(overdueRecurring.lastOutcome, "missed");
  assert.equal(overdueRecurring.enabled, true);
  assert.ok(overdueRecurring.nextRunAt > NOW);

  // Manual entries have no due time and are never "missed".
  const manual = freshEntry({ rule: { type: "manual" }, nextRunAt: null });
  applyStartupMissPolicy(manual, NOW);
  assert.equal(manual.lastOutcome, null);

  // Pending occurrences are mid-flight, not missed.
  const pending = freshEntry({ rule: { type: "once", at: NOW - 5000 }, nextRunAt: NOW - 5000 });
  pending.pending = makePendingOccurrence(pending, NOW - 5000, NOW - 6000);
  applyStartupMissPolicy(pending, NOW);
  assert.equal(pending.lastOutcome, null);
});

// ---------------------------------------------------------------------------
// Collection + firing
// ---------------------------------------------------------------------------

test("collectDueSchedules picks only due, resolvable work", () => {
  const due = freshEntry({ id: "sch_due" });
  const future = freshEntry({ id: "sch_future", rule: { type: "once", at: NOW + 60_000 }, nextRunAt: NOW + 60_000 });
  const disabled = freshEntry({ id: "sch_disabled" });
  disabled.enabled = false;
  const manual = freshEntry({ id: "sch_manual", rule: { type: "manual" }, nextRunAt: null });
  const unresolved = freshEntry({ id: "sch_unresolved" });
  unresolved.pending = { dueAt: NOW - 1, queuedAt: NOW - 2, messageID: "msg_u", state: "unknown", attempts: 1 };
  const queued = freshEntry({ id: "sch_queued" });
  queued.pending = makePendingOccurrence(queued, NOW - 1, NOW - 2);

  const store = { version: SCHEDULE_VERSION, sessions: { s1: [due, future, disabled, manual, unresolved, queued] } };
  const collected = collectDueSchedules(store, NOW).map(({ entry }) => entry.id);
  assert.deepEqual(collected, ["sch_due", "sch_queued"]);
});

test("applyFire re-arms recurring, retires one-shot, keeps manual", () => {
  const asap = freshEntry();
  applyFire(asap, NOW, { outcome: "fired" });
  assert.equal(asap.lastOutcome, "fired");
  assert.equal(asap.pending, null);
  assert.equal(asap.enabled, false);
  assert.equal(asap.nextRunAt, null);

  const recurring = freshEntry({ rule: { type: "interval", count: 15, unit: "minute", anchorAt: NOW }, nextRunAt: NOW });
  applyFire(recurring, NOW, { outcome: "fired" });
  assert.equal(recurring.enabled, true);
  assert.ok(recurring.nextRunAt > NOW);

  const manual = freshEntry({ rule: { type: "manual" }, nextRunAt: null });
  applyFire(manual, NOW, { outcome: "fired" });
  assert.equal(manual.enabled, true);
  assert.equal(manual.nextRunAt, null);
});

test("dispatchScheduleEntry maps admission outcomes three ways", async () => {
  // accepted + correlated -> fired
  {
    const entry = freshEntry();
    let sent = null;
    const api = { prompt: async (input) => { sent = input; return { id: input.id }; } };
    const result = await dispatchScheduleEntry(entry, "s1", api, { now: NOW });
    assert.equal(result.outcome, "fired");
    assert.equal(result.correlated, true);
    assert.equal(entry.lastOutcome, "fired");
    assert.equal(entry.pending, null);
    assert.equal(sent.sessionID, "s1");
    assert.equal(sent.text, "Run the report");
    assert.equal(sent.delivery, "steer");
    assert.match(sent.id, /^msg_/);
  }

  // accepted + uncorrelated receipt -> still fired, evidence kept
  {
    const entry = freshEntry();
    let sent = null;
    const api = { prompt: async (input) => { sent = input; return { id: "msg_other" }; } };
    const result = await dispatchScheduleEntry(entry, "s1", api, { now: NOW });
    assert.equal(result.outcome, "fired");
    assert.equal(result.correlated, false);
    assert.equal(entry.lastOutcome, "fired");
    assert.equal(entry.lastUncorrelated?.admissionID, sent.id);
    assert.equal(entry.lastUncorrelated?.receiptID, "msg_other");
  }

  // 4xx rejection -> failed (provably never admitted; no unresolved state)
  {
    const entry = freshEntry();
    const api = {
      prompt: async () => {
        throw Object.assign(new Error("bad request"), { status: 400 });
      },
    };
    const result = await dispatchScheduleEntry(entry, "s1", api, { now: NOW });
    assert.equal(result.outcome, "failed");
    assert.equal(entry.lastOutcome, "failed");
    assert.equal(entry.pending, null);
  }

  // network/unknown -> unresolved "unknown", id preserved for recovery
  {
    const entry = freshEntry();
    let sent = null;
    const api = {
      prompt: async (input) => {
        sent = input;
        throw new Error("ECONNRESET");
      },
    };
    const result = await dispatchScheduleEntry(entry, "s1", api, { now: NOW });
    assert.equal(result.outcome, "unknown");
    assert.equal(entry.lastOutcome, "unknown");
    assert.equal(entry.pending.state, "unknown");
    assert.equal(entry.pending.messageID, sent.id);
    assert.equal(entry.pending.attempts, 1);
  }

  // An already-allocated occurrence id is reused: retries are idempotent by
  // ID, across failures and the eventual success.
  {
    const entry = freshEntry({ rule: { type: "interval", count: 15, unit: "minute", anchorAt: NOW }, nextRunAt: NOW });
    entry.pending = { dueAt: NOW, queuedAt: NOW, messageID: "msg_keep", state: "unknown", attempts: 1 };
    const sent = [];
    let fail = true;
    const api = {
      prompt: async (input) => {
        sent.push(input.id);
        if (fail) throw new Error("ECONNRESET");
        return { id: input.id };
      },
    };
    // First retry fails again -> still unresolved, same id, attempts = 2.
    assert.equal((await dispatchScheduleEntry(entry, "s1", api, { now: NOW })).outcome, "unknown");
    assert.equal(entry.pending.messageID, "msg_keep");
    assert.equal(entry.pending.attempts, 2);
    // Second retry succeeds -> fired with the SAME admission id.
    fail = false;
    assert.equal((await dispatchScheduleEntry(entry, "s1", api, { now: NOW })).outcome, "fired");
    assert.deepEqual(sent, ["msg_keep", "msg_keep"]);
    assert.equal(entry.pending, null);
    assert.equal(entry.lastOutcome, "fired");
  }
});

// ---------------------------------------------------------------------------
// Reconciliation
// ---------------------------------------------------------------------------

test("reconcileScheduleEntry settles visible admissions and quarantines absent ones", async () => {
  // visible in the transcript -> settled fired
  {
    const entry = freshEntry({ rule: { type: "interval", count: 15, unit: "minute", anchorAt: NOW }, nextRunAt: NOW });
    entry.pending = { dueAt: NOW - 1, queuedAt: NOW - 2, messageID: "msg_1", state: "unknown", attempts: 1 };
    const api = { context: async () => [{ id: "msg_1", type: "user" }] };
    const result = await reconcileScheduleEntry(entry, "s1", api, { now: NOW });
    assert.equal(result.state, "settled");
    assert.equal(entry.lastOutcome, "fired");
    assert.equal(entry.pending, null);
  }

  // complete scan without the id -> "missing" (stays unresolved)
  {
    const entry = freshEntry({ rule: { type: "interval", count: 15, unit: "minute", anchorAt: NOW }, nextRunAt: NOW });
    entry.pending = { dueAt: NOW - 1, queuedAt: NOW - 2, messageID: "msg_1", state: "unknown", attempts: 1 };
    const api = { context: async () => [{ id: "msg_2", type: "user" }] };
    const result = await reconcileScheduleEntry(entry, "s1", api, { now: NOW });
    assert.equal(result.state, "missing");
    assert.equal(entry.pending.state, "missing");
  }

  // unreadable -> unchanged
  {
    const entry = freshEntry({ rule: { type: "interval", count: 15, unit: "minute", anchorAt: NOW }, nextRunAt: NOW });
    entry.pending = { dueAt: NOW - 1, queuedAt: NOW - 2, messageID: "msg_1", state: "unknown", attempts: 1 };
    const api = { context: async () => { throw new Error("boom"); } };
    const result = await reconcileScheduleEntry(entry, "s1", api, { now: NOW });
    assert.equal(result.state, "unknown");
    assert.equal(entry.pending.state, "unknown");
  }

  // fresh pending occurrences are not reconciled (they have not been sent)
  {
    const entry = freshEntry();
    entry.pending = makePendingOccurrence(entry, NOW - 1, NOW - 2);
    const api = { context: async () => [] };
    const result = await reconcileScheduleEntry(entry, "s1", api, { now: NOW });
    assert.equal(result.state, "idle");
    assert.equal(entry.pending.state, "pending");
  }
});

test("scanMessagesForID only proves absence on a complete, well-formed scan", () => {
  assert.equal(scanMessagesForID([{ id: "msg_9", type: "user" }], "msg_9"), "visible");
  assert.equal(scanMessagesForID([{ info: { id: "msg_9" }, parts: [] }], "msg_9"), "visible");
  assert.equal(scanMessagesForID([], "msg_9"), "absent");
  assert.equal(scanMessagesForID([{ id: "msg_x" }], "msg_9"), "absent");
  assert.equal(scanMessagesForID({}, "msg_9"), "unknown");
  assert.equal(scanMessagesForID("bogus", "msg_9"), "unknown");
  assert.equal(scanMessagesForID([null], "msg_9"), "unknown");
});

test("receiptIdentity flags receipts that contradict the submitted identity", () => {
  assert.equal(receiptIdentity({ id: "msg_a" }, "msg_a", "s1"), "correlated");
  assert.equal(receiptIdentity({}, "msg_a", "s1"), "correlated");
  assert.equal(receiptIdentity({ id: "msg_b" }, "msg_a", "s1"), "uncorrelated");
  assert.equal(receiptIdentity({ sessionID: "s2" }, "msg_a", "s1"), "uncorrelated");
});

test("markUnresolved preserves the admission id and due time", () => {
  const entry = freshEntry({ rule: { type: "interval", count: 15, unit: "minute", anchorAt: NOW }, nextRunAt: NOW });
  entry.pending = makePendingOccurrence(entry, NOW - 5, NOW - 10);
  const messageID = entry.pending.messageID;
  markUnresolved(entry, NOW, { outcome: "unknown", error: "net down" });
  assert.equal(entry.pending.state, "unknown");
  assert.equal(entry.pending.messageID, messageID);
  assert.equal(entry.pending.dueAt, NOW - 5);
  assert.equal(entry.lastError, "net down");
  assert.equal(entry.lastOutcome, "unknown");
});

// ---------------------------------------------------------------------------
// Plain-English "When" interpretation
// ---------------------------------------------------------------------------

test("buildWhenPrompt carries the grammar and the current local time", () => {
  const prompt = buildWhenPrompt("every weekday morning", NOW);
  assert.match(prompt, /exactly one schedule When expression/);
  assert.match(prompt, /Current local time:/);
  assert.match(prompt, /Plain-English description: every weekday morning$/);
});

test("parseInterpretedWhen strips fences and quotes and validates the result", () => {
  const fenced = parseInterpretedWhen("```\ndaily at 09:00\n```", NOW);
  assert.equal(fenced.when, "daily at 09:00");
  assert.equal(describeScheduleRule(fenced.rule), "daily at 09:00");

  const quoted = parseInterpretedWhen('"ASAP"', NOW);
  assert.equal(quoted.rule.type, "asap");

  assert.equal(parseInterpretedWhen("gibberish", NOW), null);
  assert.equal(parseInterpretedWhen("", NOW), null);
});

// ---------------------------------------------------------------------------
// Picker rows
// ---------------------------------------------------------------------------

test("scheduleEntryState and scheduleRowTitle label every state", () => {
  const disabled = freshEntry();
  disabled.enabled = false;
  assert.equal(scheduleEntryState(disabled, NOW), "disabled");

  const manual = freshEntry({ rule: { type: "manual" }, nextRunAt: null });
  assert.equal(scheduleEntryState(manual, NOW), "manual");

  const sending = freshEntry();
  sending.pending = makePendingOccurrence(sending, NOW - 1, NOW - 2);
  sending.pending.state = "dispatching";
  assert.equal(scheduleEntryState(sending, NOW), "sending");

  const unresolved = freshEntry();
  unresolved.pending = makePendingOccurrence(unresolved, NOW - 1, NOW - 2);
  unresolved.pending.state = "unknown";
  assert.equal(scheduleEntryState(unresolved, NOW), "unresolved");

  const queued = freshEntry();
  assert.equal(scheduleEntryState(queued, NOW), "queued");

  const waiting = freshEntry({ rule: { type: "once", at: NOW + 60_000 }, nextRunAt: NOW + 60_000 });
  assert.equal(scheduleEntryState(waiting, NOW), "waiting");

  assert.match(scheduleRowTitle(manual, NOW), /MANUAL/);
  assert.match(scheduleRowTitle(waiting, NOW), /Run the report/);
  assert.match(scheduleRowTitle(waiting, NOW), /2026-10-07 12:01/);
});

test("scheduleRowTitle names the target session when given one", () => {
  const waiting = freshEntry({ rule: { type: "once", at: NOW + 60_000 }, nextRunAt: NOW + 60_000 });
  assert.match(scheduleRowTitle(waiting, NOW, "this session"), /  ·  in: this session  ·  /);
  assert.match(scheduleRowTitle(waiting, NOW, "task triage"), /in: task triage/);
  assert.ok(!scheduleRowTitle(waiting, NOW).includes("in:"));
});

test("scheduleWhenLabel and scheduleRowParts split a row into columns", () => {
  // The When column drops an interval's `starting …` anchor; the full rule
  // stays in describeScheduleRule.
  const interval = createScheduleEntry({
    prompt: "Ping", rule: { type: "interval", count: 30, unit: "minute", anchorAt: NOW },
    nextRunAt: NOW + 60_000, now: NOW,
  });
  assert.equal(scheduleWhenLabel(interval.rule), "every 30 minutes");
  assert.match(describeScheduleRule(interval.rule), /^every 30 minutes starting /);

  const manual = freshEntry({ rule: { type: "manual" }, nextRunAt: null });
  const parts = scheduleRowParts(manual, NOW);
  assert.equal(parts.state, "manual");
  assert.equal(parts.marker, "[m]");
  assert.equal(parts.when, "MANUAL");
  assert.equal(parts.prompt, "Run the report");

  const once = freshEntry({ rule: { type: "once", at: NOW + 60_000 }, nextRunAt: NOW + 60_000 });
  assert.equal(scheduleRowParts(once, NOW).when, "2026-10-07 12:01");
  assert.equal(scheduleRowParts(once, NOW).marker, "[ ]");

  const pending = freshEntry();
  pending.pending = makePendingOccurrence(pending, NOW + 60_000, NOW);
  assert.equal(scheduleRowParts(pending, NOW).marker, "[.]");

  const daily = freshEntry({
    rule: { type: "weekly", weekdays: [0, 1, 2, 3, 4, 5, 6], minuteOfDay: 540 },
    nextRunAt: NOW + 60_000,
  });
  assert.equal(scheduleRowParts(daily, NOW).when, "daily at 09:00");

  // The prompt column is whitespace-collapsed for single-line rendering.
  const multiline = freshEntry({ prompt: "Run  the\nreport\nnow" });
  assert.equal(scheduleRowParts(multiline, NOW).prompt, "Run the report now");
});

test("entry producers emit pure JSON values across a store round-trip", () => {
  // Entries cross a JSON RPC boundary: an explicit `undefined` key is not a
  // JSON value and makes `list` reject the row ("Expected JSON value at
  // entries[0]") — which broke the badge and picker for every entry that had
  // round-tripped through normalizeScheduleStore on a reload.  So a normalized
  // entry must equal its own JSON round-trip exactly.
  const fresh = freshEntry();
  assert.deepStrictEqual(fresh, JSON.parse(JSON.stringify(fresh)));

  const store = normalizeScheduleStore({
    sessions: {
      ses_test: [
        { id: "sch_legacy", prompt: "Run the report", rule: { type: "manual" }, enabled: true },
        {
          id: "sch_rich", prompt: "Run the report", rule: { type: "once", at: NOW + 60_000 }, enabled: true,
          target: { directory: "/home/x", workspace: null },
          execution: { model: { providerID: "acme", modelID: "model-a" }, effort: null, agent: "build" },
        },
      ],
    },
  }, null, NOW);
  const entries = Object.values(store.sessions).flat();
  assert.equal(entries.length, 2);
  for (const entry of entries) {
    assert.deepStrictEqual(entry, JSON.parse(JSON.stringify(entry)));
  }
});

test("compareScheduleEntries orders by the documented buckets", () => {
  const queued = freshEntry({ id: "sch_q" });
  queued.pending = makePendingOccurrence(queued, NOW - 1, NOW - 2);
  const upcoming = freshEntry({ id: "sch_up", rule: { type: "once", at: NOW + 60_000 }, nextRunAt: NOW + 60_000 });
  const manual = freshEntry({ id: "sch_m", rule: { type: "manual" }, nextRunAt: null });
  const sorted = [manual, upcoming, queued].sort(compareScheduleEntries).map((entry) => entry.id);
  assert.deepEqual(sorted, ["sch_q", "sch_up", "sch_m"]);
});

test("scheduleBadgeText counts every row and flags alerts", () => {
  assert.equal(scheduleBadgeText([], NOW), "");
  assert.equal(scheduleBadgeText(undefined, NOW), "");

  // Disabled rows COUNT: the badge must agree with the picker's total.  The
  // server auto-disables a one-shot as it fires or misses, so skipping
  // disabled rows hid spent history from the count — and every one-shot
  // failure or miss from the alert.
  const disabled = freshEntry();
  disabled.enabled = false;
  assert.equal(scheduleBadgeText([disabled], NOW), "⏱ 1");

  const waiting = freshEntry({ rule: { type: "once", at: NOW + 60_000 }, nextRunAt: NOW + 60_000 });
  assert.equal(scheduleBadgeText([waiting], NOW), "⏱ 1");

  const manual = freshEntry({ rule: { type: "manual" }, nextRunAt: null });
  assert.equal(scheduleBadgeText([manual], NOW), "⏱ 1");

  const unresolved = freshEntry();
  unresolved.pending = makePendingOccurrence(unresolved, NOW - 1, NOW - 2);
  unresolved.pending.state = "unknown";
  assert.equal(scheduleBadgeText([unresolved], NOW), "⏱ 1 ⚠1");

  const failed = freshEntry();
  failed.lastOutcome = "failed";
  assert.equal(scheduleBadgeText([failed], NOW), "⏱ 1 ⚠1");

  const missed = freshEntry({ rule: { type: "once", at: NOW + 60_000 }, nextRunAt: NOW + 60_000 });
  missed.lastOutcome = "missed";
  assert.equal(scheduleBadgeText([waiting, missed, disabled], NOW), "⏱ 3 ⚠1");

  // A spent one-shot: applyFire / applyStartupMissPolicy flip enabled=false
  // together with recording the outcome — the alert must survive the
  // auto-disable instead of vanishing with it.
  const spent = freshEntry({ rule: { type: "once", at: NOW - 60_000 }, nextRunAt: null });
  spent.enabled = false;
  spent.lastOutcome = "failed";
  assert.equal(scheduleBadgeText([spent], NOW), "⏱ 1 ⚠1");
});

// ---------------------------------------------------------------------------
// Purge (picker "x")
// ---------------------------------------------------------------------------

test("isSpentScheduleEntry is true only for retired rows with nothing in flight", () => {
  // A fired one-shot is spent (applyFire retires it: disabled, no due time).
  const fired = freshEntry({ rule: { type: "once", at: NOW - 60_000 }, nextRunAt: NOW - 60_000 });
  applyFire(fired, NOW, { outcome: "fired" });
  assert.equal(isSpentScheduleEntry(fired), true);

  // So is a missed one-shot (applyStartupMissPolicy retires it the same way).
  const missed = freshEntry({ rule: { type: "once", at: NOW - 5000 }, nextRunAt: NOW - 5000 });
  applyStartupMissPolicy(missed, NOW);
  assert.equal(isSpentScheduleEntry(missed), true);

  // A retired recurring rule (nothing left to fire) is spent too.
  const retired = freshEntry({ rule: { type: "interval", count: 15, unit: "minute", anchorAt: NOW }, nextRunAt: null });
  retired.enabled = false;
  assert.equal(isSpentScheduleEntry(retired), true);

  // A user-disabled entry keeps its due time and can come back: not spent.
  const paused = freshEntry({ rule: { type: "once", at: NOW + 60_000 }, nextRunAt: NOW + 60_000 });
  paused.enabled = false;
  assert.equal(isSpentScheduleEntry(paused), false);

  // MANUAL can always be fired by hand: never spent, even disabled.
  const manual = freshEntry({ rule: { type: "manual" }, nextRunAt: null });
  manual.enabled = false;
  assert.equal(isSpentScheduleEntry(manual), false);

  // Unresolved work must survive until reconciled: never spent.
  const unresolved = freshEntry({ rule: { type: "once", at: NOW - 60_000 }, nextRunAt: null });
  unresolved.enabled = false;
  unresolved.pending = { dueAt: NOW - 60_000, queuedAt: NOW - 60_000, messageID: "msg_u", state: "unknown", attempts: 1 };
  assert.equal(isSpentScheduleEntry(unresolved), false);

  // Live rows and junk: not spent.
  assert.equal(isSpentScheduleEntry(freshEntry()), false);
  assert.equal(isSpentScheduleEntry(null), false);
});

test("purgeSpentScheduleEntries drops spent rows and empty sessions only", () => {
  const spent = freshEntry({ id: "sch_spent" });
  applyFire(spent, NOW, { outcome: "fired" });
  const live = freshEntry({ id: "sch_live", rule: { type: "once", at: NOW + 60_000 }, nextRunAt: NOW + 60_000 });
  const spent2 = freshEntry({ id: "sch_spent2", rule: { type: "once", at: NOW - 60_000 }, nextRunAt: NOW - 60_000 });
  applyFire(spent2, NOW, { outcome: "fired" });
  const store = { version: SCHEDULE_VERSION, sessions: { s1: [spent, live], s2: [spent2] } };

  assert.equal(purgeSpentScheduleEntries(store), 2);
  assert.deepEqual(store.sessions.s1.map((entry) => entry.id), ["sch_live"]);
  assert.equal("s2" in store.sessions, false); // emptied session keys go too

  // `scope` restricts the purge to one session; a clean store is a no-op.
  const scoped = freshEntry({ id: "sch_spent3" });
  applyFire(scoped, NOW, { outcome: "fired" });
  store.sessions.s3 = [scoped];
  assert.equal(purgeSpentScheduleEntries(store, "s3"), 1);
  assert.equal(purgeSpentScheduleEntries(store), 0);
});

test("SchedRpc exposes the purge method", () => {
  assert.ok(SchedRpc.methods.purge);
  assert.deepEqual(SchedRpc.methods.purge.output.required, ["removed"]);
});

// ---------------------------------------------------------------------------
// Occurrence history, alerts and clearing
// ---------------------------------------------------------------------------

test("applyFire and markUnresolved record occurrence events, newest last", () => {
  const entry = freshEntry({ rule: { type: "interval", count: 15, unit: "minute", anchorAt: NOW }, nextRunAt: NOW });
  entry.pending = makePendingOccurrence(entry, NOW - 5, NOW - 10);
  const dueAt = entry.pending.dueAt;
  applyFire(entry, NOW, { outcome: "fired", source: "timer" });
  assert.equal(entry.events.length, 1);
  assert.deepEqual(entry.events[0], { at: NOW, dueAt, outcome: "fired", source: "timer" });

  entry.pending = makePendingOccurrence(entry, NOW + 900_000, NOW);
  markUnresolved(entry, NOW + 900_001, { outcome: "unknown", error: "net down", source: "timer" });
  assert.equal(entry.events.length, 2);
  assert.equal(entry.events[1].outcome, "unknown");
  assert.equal(entry.events[1].dueAt, NOW + 900_000);
  assert.equal(entry.events[1].error, "net down");

  // Re-marks of the same occurrence (the reconcile tick) dedupe away.
  markUnresolved(entry, NOW + 915_001, { outcome: "unknown", error: "net down", source: "reconcile" });
  assert.equal(entry.events.length, 2);
  // A different outcome is a different fact and is kept.
  markUnresolved(entry, NOW + 930_001, { outcome: "missing", error: "net down", source: "reconcile" });
  assert.equal(entry.events.length, 3);
  assert.equal(entry.events[2].outcome, "missing");
});

test("event history is capped and round-trips without undefined keys", () => {
  const entry = freshEntry();
  for (let i = 0; i < MAX_SCHEDULE_EVENTS + 5; i++) {
    entry.pending = makePendingOccurrence(entry, NOW + i * 1000, NOW + i * 1000);
    applyFire(entry, NOW + i * 1000 + 1, { outcome: "fired", source: "timer" });
  }
  assert.equal(entry.events.length, MAX_SCHEDULE_EVENTS);
  const newest = entry.events[entry.events.length - 1];
  assert.equal(newest.dueAt, NOW + 24_000);
  assert.equal(newest.at, NOW + 24_001);

  const round = normalizeScheduleStore({ sessions: { s1: [entry] } }, undefined, NOW).sessions.s1[0];
  assert.equal(round.events.length, MAX_SCHEDULE_EVENTS);
  assert.deepEqual(round.events, entry.events);
  assert.deepStrictEqual(round, JSON.parse(JSON.stringify(round)));

  // Malformed events are dropped; malformed fields degrade to defined JSON
  // values (dueAt null), never `undefined`.
  const messy = freshEntry({ id: "sch_messy" });
  messy.events = [
    { at: NOW, dueAt: NOW - 5, outcome: "fired" },
    { at: "nope", outcome: "fired" },
    { at: NOW, dueAt: "nope", outcome: "failed", error: "bad", source: 5 },
    "junk",
    null,
    { at: NOW, outcome: "" },
  ];
  const clean = normalizeScheduleStore({ sessions: { s1: [messy] } }, undefined, NOW).sessions.s1[0];
  assert.equal(clean.events.length, 2);
  assert.deepEqual(clean.events[0], { at: NOW, dueAt: NOW - 5, outcome: "fired" });
  assert.deepEqual(clean.events[1], { at: NOW, dueAt: null, outcome: "failed", error: "bad" });
  assert.deepStrictEqual(clean, JSON.parse(JSON.stringify(clean)));
});

test("applyStartupMissPolicy records which occurrence was missed", () => {
  const overdue = freshEntry({ rule: { type: "once", at: NOW - 5000 }, nextRunAt: NOW - 5000 });
  applyStartupMissPolicy(overdue, NOW);
  assert.equal(overdue.events.length, 1);
  assert.deepEqual(overdue.events[0], { at: NOW, dueAt: NOW - 5000, outcome: "missed", source: "startup" });
});

test("scheduleEntryAlert covers every alert kind, even disabled rows", () => {
  assert.equal(scheduleEntryAlert(freshEntry(), NOW), null);

  const failed = freshEntry();
  failed.lastOutcome = "failed";
  failed.lastRunAt = NOW - 1000;
  assert.equal(scheduleEntryAlert(failed, NOW).kind, "failed");

  const missed = freshEntry({ rule: { type: "once", at: NOW - 5000 }, nextRunAt: NOW - 5000 });
  applyStartupMissPolicy(missed, NOW);
  const missedAlert = scheduleEntryAlert(missed, NOW);
  assert.equal(missedAlert.kind, "missed");
  assert.equal(missedAlert.dueAt, NOW - 5000);
  assert.match(scheduleAlertLabel(missed, NOW), /^⚠ missed for 2026-10-07/);

  // An unresolved occurrence alerts even on a DISABLED row: the one-shot
  // auto-disable must not hide it from the badge.
  const stuck = freshEntry();
  stuck.pending = makePendingOccurrence(stuck, NOW - 5, NOW - 10);
  markUnresolved(stuck, NOW, { outcome: "unknown", error: "net down", admissionID: stuck.pending.messageID });
  stuck.enabled = false;
  const alert = scheduleEntryAlert(stuck, NOW);
  assert.equal(alert.kind, "unresolved");
  assert.equal(alert.dueAt, NOW - 5);
  assert.equal(alert.error, "net down");
  assert.match(scheduleAlertLabel(stuck, NOW), /^⚠ unresolved since /);

  stuck.pending.state = "missing";
  assert.equal(scheduleEntryAlert(stuck, NOW).kind, "missing");
  assert.match(scheduleAlertLabel(stuck, NOW), /^⚠ missing since /);
});

test("clearScheduleEntryAlert clears flags and drops stuck occurrences", () => {
  // A plain flag clears outright: the occurrence is not dropped.
  const failed = freshEntry({ rule: { type: "interval", count: 15, unit: "minute", anchorAt: NOW }, nextRunAt: NOW + 900_000 });
  failed.lastOutcome = "failed";
  failed.lastError = "bad request";
  assert.deepEqual(clearScheduleEntryAlert(failed, NOW), { cleared: true, droppedOccurrence: false });
  assert.equal(failed.lastOutcome, null);
  assert.equal(failed.lastError, "");
  assert.equal(failed.nextRunAt, NOW + 900_000);
  assert.equal(failed.events[failed.events.length - 1].outcome, "cleared");
  assert.equal(scheduleEntryAlert(failed, NOW), null);

  // Nothing to clear -> nothing recorded.
  assert.deepEqual(clearScheduleEntryAlert(failed, NOW), { cleared: false, droppedOccurrence: false });

  const stuck = (overrides) => {
    const entry = freshEntry(overrides);
    entry.pending = makePendingOccurrence(entry, NOW - 5, NOW - 10);
    markUnresolved(entry, NOW, { outcome: "unknown", error: "net down", admissionID: entry.pending.messageID });
    return entry;
  };

  // Recurring: drop the occurrence and re-arm at the next one.
  const recurring = stuck({ rule: { type: "interval", count: 15, unit: "minute", anchorAt: NOW }, nextRunAt: NOW });
  assert.deepEqual(clearScheduleEntryAlert(recurring, NOW), { cleared: true, droppedOccurrence: true });
  assert.equal(recurring.pending, null);
  assert.equal(recurring.enabled, true);
  assert.ok(recurring.nextRunAt > NOW);
  const last = recurring.events[recurring.events.length - 1];
  assert.equal(last.outcome, "cleared");
  assert.equal(last.dueAt, NOW - 5);

  // One-shot whose time passed: retires to the purgeable finished pile.
  const once = stuck({ rule: { type: "once", at: NOW - 5000 }, nextRunAt: NOW - 5000 });
  clearScheduleEntryAlert(once, NOW);
  assert.equal(once.enabled, false);
  assert.equal(once.nextRunAt, null);
  assert.equal(isSpentScheduleEntry(once), true);

  // One-shot still in the future: stays armed for its own time.
  const future = stuck({ rule: { type: "once", at: NOW + 60_000 }, nextRunAt: NOW + 60_000 });
  clearScheduleEntryAlert(future, NOW);
  assert.equal(future.enabled, true);
  assert.equal(future.nextRunAt, NOW + 60_000);

  // ASAP retires; MANUAL stays on request.
  const asap = stuck();
  clearScheduleEntryAlert(asap, NOW);
  assert.equal(asap.enabled, false);
  assert.equal(asap.nextRunAt, null);

  const manual = stuck({ rule: { type: "manual" }, nextRunAt: null });
  clearScheduleEntryAlert(manual, NOW);
  assert.equal(manual.pending, null);
  assert.equal(manual.enabled, true);
  assert.equal(manual.nextRunAt, null);

  // A dispatching occurrence is never cleared out from under the sender.
  const sending = freshEntry();
  sending.pending = makePendingOccurrence(sending, NOW, NOW);
  sending.pending.state = "dispatching";
  assert.deepEqual(clearScheduleEntryAlert(sending, NOW), { cleared: false, droppedOccurrence: false });
  assert.equal(sending.pending.state, "dispatching");
});

test("badge and rows reflect alerts and their clearing", () => {
  const entry = freshEntry();
  entry.pending = makePendingOccurrence(entry, NOW - 5, NOW - 10);
  markUnresolved(entry, NOW, { outcome: "unknown", error: "net down", admissionID: entry.pending.messageID });
  entry.enabled = false; // auto-disabled one-shot — must still alert
  assert.equal(scheduleBadgeText([entry], NOW), "⏱ 1 ⚠1");
  let parts = scheduleRowParts(entry, NOW);
  assert.equal(parts.marker, "[!]");
  assert.match(parts.alert, /^⚠ unresolved since /);
  assert.match(scheduleRowTitle(entry, NOW), /⚠ unresolved since /);
  assert.match(scheduleRowTitle(entry, NOW), /error: net down/);

  clearScheduleEntryAlert(entry, NOW);
  assert.equal(scheduleBadgeText([entry], NOW), "⏱ 1");
  parts = scheduleRowParts(entry, NOW);
  assert.notEqual(parts.marker, "[!]");
  assert.equal(parts.alert, "");
});

test("SchedRpc exposes the clear method", () => {
  assert.ok(SchedRpc.methods.clear);
  assert.deepEqual(SchedRpc.methods.clear.output.required, ["cleared"]);
  assert.deepEqual(Object.keys(SchedRpc.methods.clear.errors), ["no_entry", "busy"]);
});
