// scheduler/shared.js — the pure scheduling core of the standalone
// `scheduler` plugin.  Everything above
// the bottom banner is copied VERBATIM from
// the companion TUI's scheduler module —
// the companion TUI's rule engine (that source file is never modified).  The glue
// at the bottom ports the companion TUI's scheduler glue's dispatch/reconcile
// state machine plus the picker labels and the plain-English "When" prompt
// of the companion TUI's UI module.  Pure JS, node builtins only: the server
// half (index.js), the TUI half (tui.js) and the unit tests all import it.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export const SCHEDULE_VERSION = 1;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const INTERVAL_MS = { minute: MINUTE_MS, hour: HOUR_MS };
const MAX_INTERVAL_COUNT = 100_000;
const WEEKDAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WEEKDAY_ALIASES = new Map(WEEKDAY_NAMES.map((name, index) => [name, index]));
for (const [name, index] of [
  ["sunday", 0], ["monday", 1], ["tuesday", 2], ["wednesday", 3],
  ["thursday", 4], ["friday", 5], ["saturday", 6],
]) WEEKDAY_ALIASES.set(name, index);
const MONTH_ALIASES = new Map([
  ["jan", 1], ["feb", 2], ["mar", 3], ["apr", 4], ["may", 5], ["jun", 6],
  ["jul", 7], ["aug", 8], ["sep", 9], ["oct", 10], ["nov", 11], ["dec", 12],
]);
const cronCache = new Map();

function scheduleID() {
  return `sch_${randomUUID()}`;
}

export function occurrenceMessageID(scheduleId, dueAt, timestamp = dueAt) {
  const ms = Math.max(0, Math.floor(Number(timestamp) || Number(dueAt) || Date.now()));
  const num = (BigInt(ms) * 0x1000n) & 0xffffffffffffn;
  const timeHex = Array.from({ length: 6 }, (_, i) =>
    Number((num >> BigInt(40 - 8 * i)) & 0xffn).toString(16).padStart(2, "0")
  ).join("");
  const source = `${String(scheduleId || "schedule")}\0${String(dueAt)}`;
  const hashHex = createHash("sha256").update(source).digest("hex").slice(0, 14);
  return `msg_${timeHex}${hashHex}`;
}

function positiveInteger(value, label) {
  if (!/^\d+$/.test(String(value))) throw new Error(`${label} must be a positive integer`);
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${label} must be a positive integer`);
  return n;
}

function intervalCount(value) {
  const count = positiveInteger(value, "interval");
  if (count > MAX_INTERVAL_COUNT)
    throw new Error(`interval must not exceed ${MAX_INTERVAL_COUNT}`);
  return count;
}

export function parseLocalDateTime(value) {
  const match = String(value || "").trim().match(
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/,
  );
  if (!match) throw new Error("date/time must use YYYY-MM-DD HH:mm");
  const [, yearText, monthText, dayText, hourText, minuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const date = new Date(year, month - 1, day, hour, minute, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day
      || date.getHours() !== hour || date.getMinutes() !== minute)
    throw new Error("date/time is not a valid local calendar minute");
  for (let offset = MINUTE_MS; offset <= 3 * HOUR_MS; offset += MINUTE_MS) {
    const alternate = new Date(date.getTime() + offset);
    if (alternate.getFullYear() === year && alternate.getMonth() === month - 1
        && alternate.getDate() === day && alternate.getHours() === hour
        && alternate.getMinutes() === minute)
      throw new Error("date/time is ambiguous during a daylight-saving transition");
  }
  return date.getTime();
}

export function formatLocalDateTime(timestamp) {
  const date = new Date(Number(timestamp));
  if (!Number.isFinite(date.getTime())) return "";
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function parseClock(value) {
  const match = String(value || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) throw new Error("time must use HH:mm");
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) throw new Error("time is outside 00:00-23:59");
  return hour * 60 + minute;
}

function formatClock(minuteOfDay) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(Math.floor(minuteOfDay / 60))}:${pad(minuteOfDay % 60)}`;
}

function parseWeekdays(value) {
  const days = String(value || "").split(",").map((part) => part.trim().toLowerCase()).filter(Boolean);
  if (!days.length) throw new Error("weekly schedules need at least one weekday");
  const parsed = days.map((day) => {
    if (!WEEKDAY_ALIASES.has(day)) throw new Error(`unknown weekday: ${day}`);
    return WEEKDAY_ALIASES.get(day);
  });
  return [...new Set(parsed)].sort((a, b) => a - b);
}

function addCalendarInterval(anchorAt, count, unit, steps) {
  const anchor = new Date(anchorAt);
  const date = new Date(anchorAt);
  date.setDate(date.getDate() + count * steps * (unit === "week" ? 7 : 1));
  return date.getHours() === anchor.getHours() && date.getMinutes() === anchor.getMinutes()
    ? date.getTime() : null;
}

function nextIntervalOccurrence(rule, after) {
  const anchor = Number(rule.anchorAt);
  if (!Number.isFinite(anchor)) throw new Error("interval schedule has no valid starting time");
  const count = intervalCount(rule.count);
  if (rule.unit === "minute" || rule.unit === "hour") {
    const step = count * INTERVAL_MS[rule.unit];
    if (anchor > after) return anchor;
    const result = anchor + (Math.floor((after - anchor) / step) + 1) * step;
    if (!validTimestamp(result)) throw new Error("interval occurrence is outside the supported date range");
    return result;
  }
  if (rule.unit !== "day" && rule.unit !== "week") throw new Error(`unknown interval unit: ${rule.unit}`);
  if (anchor > after) return anchor;
  const approximateStep = count * (rule.unit === "week" ? WEEK_MS : DAY_MS);
  let steps = Math.max(1, Math.floor((after - anchor) / approximateStep) - 2);
  let candidate = addCalendarInterval(anchor, count, rule.unit, steps);
  let searched = 0;
  while (candidate == null || candidate <= after) {
    if (++searched > 10_000) throw new Error("interval occurrence is outside the supported date range");
    candidate = addCalendarInterval(anchor, count, rule.unit, ++steps);
  }
  return candidate;
}

function nextWeeklyOccurrence(rule, after) {
  const weekdays = new Set((rule.weekdays || []).map(Number));
  if (!weekdays.size) throw new Error("weekly schedule has no weekdays");
  const minuteOfDay = Number(rule.minuteOfDay);
  if (!Number.isInteger(minuteOfDay) || minuteOfDay < 0 || minuteOfDay >= 1440)
    throw new Error("weekly schedule has an invalid time");
  const start = new Date(after + 1);
  for (let offset = 0; offset < 15; offset++) {
    const candidate = new Date(
      start.getFullYear(), start.getMonth(), start.getDate() + offset,
      Math.floor(minuteOfDay / 60), minuteOfDay % 60, 0, 0,
    );
    // Spring-forward can normalize a nonexistent wall minute to another time.
    if (candidate.getHours() * 60 + candidate.getMinutes() !== minuteOfDay) continue;
    if (weekdays.has(candidate.getDay()) && candidate.getTime() > after) return candidate.getTime();
  }
  throw new Error("could not find the next weekly occurrence");
}

function cronValue(value, aliases, label) {
  const key = String(value).toLowerCase();
  if (aliases?.has(key)) return aliases.get(key);
  if (!/^\d+$/.test(key)) throw new Error(`invalid ${label} value: ${value}`);
  return Number(key);
}

function parseCronField(source, minimum, maximum, aliases, label, normalize = (value) => value) {
  const text = String(source || "").trim().toLowerCase();
  if (!text) throw new Error(`empty cron ${label} field`);
  const values = new Set();
  for (const segment of text.split(",")) {
    const [rangeText, stepText, extra] = segment.split("/");
    if (extra !== undefined) throw new Error(`invalid cron ${label} step: ${segment}`);
    const step = stepText === undefined ? 1 : positiveInteger(stepText, `cron ${label} step`);
    let start;
    let end;
    if (rangeText === "*") {
      start = minimum;
      end = maximum;
    } else if (rangeText.includes("-")) {
      const parts = rangeText.split("-");
      if (parts.length !== 2) throw new Error(`invalid cron ${label} range: ${rangeText}`);
      start = cronValue(parts[0], aliases, label);
      end = cronValue(parts[1], aliases, label);
    } else {
      if (stepText !== undefined) throw new Error(`cron ${label} steps require * or a range`);
      start = cronValue(rangeText, aliases, label);
      end = start;
    }
    if (start < minimum || start > maximum || end < minimum || end > maximum || start > end)
      throw new Error(`cron ${label} must be within ${minimum}-${maximum}`);
    for (let value = start; value <= end; value += step) values.add(normalize(value));
  }
  return { values, wildcard: text.startsWith("*") };
}

export function parseCron(expression) {
  const normalized = String(expression || "").trim().replace(/\s+/g, " ").toLowerCase();
  if (cronCache.has(normalized)) return cronCache.get(normalized);
  const parts = normalized.split(" ");
  if (parts.length !== 5)
    throw new Error("cron needs five fields: minute hour day-of-month month weekday");
  const cron = {
    expression: normalized,
    minute: parseCronField(parts[0], 0, 59, null, "minute"),
    hour: parseCronField(parts[1], 0, 23, null, "hour"),
    dayOfMonth: parseCronField(parts[2], 1, 31, null, "day-of-month"),
    month: parseCronField(parts[3], 1, 12, MONTH_ALIASES, "month"),
    weekday: parseCronField(parts[4], 0, 7, WEEKDAY_ALIASES, "weekday", (value) => value === 7 ? 0 : value),
  };
  cronCache.set(normalized, cron);
  return cron;
}

function cronMatches(cron, date) {
  if (!cron.minute.values.has(date.getMinutes()) || !cron.hour.values.has(date.getHours())
      || !cron.month.values.has(date.getMonth() + 1)) return false;
  const dayMatches = cron.dayOfMonth.values.has(date.getDate());
  const weekdayMatches = cron.weekday.values.has(date.getDay());
  if (!cron.dayOfMonth.wildcard && !cron.weekday.wildcard) return dayMatches || weekdayMatches;
  return dayMatches && weekdayMatches;
}

function repeatedWallMinute(timestamp) {
  const date = new Date(timestamp);
  const before = new Date(timestamp - 6 * HOUR_MS);
  const repeatedMinutes = date.getTimezoneOffset() - before.getTimezoneOffset();
  if (repeatedMinutes <= 0 || repeatedMinutes > 3 * 60) return false;
  const earlier = new Date(timestamp - repeatedMinutes * MINUTE_MS);
  return earlier.getFullYear() === date.getFullYear() && earlier.getMonth() === date.getMonth()
    && earlier.getDate() === date.getDate() && earlier.getHours() === date.getHours()
    && earlier.getMinutes() === date.getMinutes();
}

function nextCronOccurrence(rule, after) {
  const cron = parseCron(rule.expression);
  let candidateTime = Math.floor(after / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const deadline = candidateTime + 8 * 366 * DAY_MS;
  const afterDate = new Date(after);
  const afterWallMinute = `${afterDate.getFullYear()}-${afterDate.getMonth()}-${afterDate.getDate()}-`
    + `${afterDate.getHours()}-${afterDate.getMinutes()}`;
  while (candidateTime <= deadline) {
    const candidate = new Date(candidateTime);
    const wallMinute = `${candidate.getFullYear()}-${candidate.getMonth()}-${candidate.getDate()}-`
      + `${candidate.getHours()}-${candidate.getMinutes()}`;
    const repeatedFoldMinute = repeatedWallMinute(candidateTime);
    if (cronMatches(cron, candidate) && wallMinute !== afterWallMinute && !repeatedFoldMinute)
      return candidateTime;
    candidateTime += MINUTE_MS;
  }
  throw new Error("cron expression has no occurrence within eight years");
}

export function nextOccurrence(rule, after) {
  const timestamp = Number(after);
  if (!rule || typeof rule !== "object" || !Number.isFinite(timestamp))
    throw new Error("invalid schedule rule or reference time");
  if (rule.type === "asap") return timestamp + 1;
  if (rule.type === "manual") return null; // user-fired only; never due on its own
  if (rule.type === "once") return Number(rule.at) > timestamp ? Number(rule.at) : null;
  if (rule.type === "interval") return nextIntervalOccurrence(rule, timestamp);
  if (rule.type === "weekly") return nextWeeklyOccurrence(rule, timestamp);
  if (rule.type === "cron") return nextCronOccurrence(rule, timestamp);
  throw new Error(`unknown schedule rule: ${rule.type}`);
}

export function isRecurringRule(rule) {
  return ["interval", "weekly", "cron"].includes(rule?.type);
}

export function parseWhen(value, now = Date.now()) {
  const text = String(value || "").trim();
  if (!text) throw new Error("When cannot be empty");
  if (/^asap$/i.test(text)) return { rule: { type: "asap" }, nextRunAt: now };
  // Manual: stored in the schedule but never due on its own — it fires only
  // when the user invokes it (fire in the schedule browser). No nextRunAt.
  if (/^manual$/i.test(text)) return { rule: { type: "manual" }, nextRunAt: null };

  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}$/.test(text)) {
    const at = parseLocalDateTime(text);
    if (at <= now) throw new Error("one-time date/time must be in the future");
    return { rule: { type: "once", at }, nextRunAt: at };
  }

  const interval = text.match(
    /^every\s+(\d+)\s+(minute|hour|day|week)s?(?:\s+starting\s+(.+))?$/i,
  );
  if (interval) {
    const count = intervalCount(interval[1]);
    const unit = interval[2].toLowerCase();
    let anchorAt;
    if (interval[3]) anchorAt = parseLocalDateTime(interval[3]);
    else if (unit === "minute" || unit === "hour") anchorAt = now + count * INTERVAL_MS[unit];
    else {
      let steps = 1;
      do { anchorAt = addCalendarInterval(now, count, unit, steps++); } while (anchorAt == null);
    }
    const rule = { type: "interval", count, unit, anchorAt };
    return { rule, nextRunAt: nextOccurrence(rule, now - 1) };
  }

  const daily = text.match(/^daily\s+at\s+(\d{1,2}:\d{2})$/i);
  if (daily) {
    const rule = { type: "weekly", weekdays: [0, 1, 2, 3, 4, 5, 6], minuteOfDay: parseClock(daily[1]) };
    return { rule, nextRunAt: nextOccurrence(rule, now - 1) };
  }

  const weekly = text.match(/^weekly\s+(.+?)\s+at\s+(\d{1,2}:\d{2})$/i);
  if (weekly) {
    const rule = { type: "weekly", weekdays: parseWeekdays(weekly[1]), minuteOfDay: parseClock(weekly[2]) };
    return { rule, nextRunAt: nextOccurrence(rule, now - 1) };
  }

  const cron = text.match(/^cron\s+(.+)$/i);
  if (cron) {
    const parsed = parseCron(cron[1]);
    const rule = { type: "cron", expression: parsed.expression };
    return { rule, nextRunAt: nextOccurrence(rule, now - 1) };
  }

  throw new Error("When must be ASAP, MANUAL, a local date/time, an interval, daily/weekly, or cron");
}

export function parseScheduleForm(value, now = Date.now()) {
  const text = String(value || "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const whenMatch = lines[0]?.match(/^\s*When:\s*(.*?)\s*$/i);
  if (!whenMatch) throw new Error("first line must be `When: ...`");
  const promptIndex = lines.findIndex((line, index) => index > 0 && /^\s*Prompt:\s*$/i.test(line));
  if (promptIndex < 0) throw new Error("add a `Prompt:` line after `When:`");
  if (lines.slice(1, promptIndex).some((line) => line.trim()))
    throw new Error("only blank lines are allowed between `When:` and `Prompt:`");
  const prompt = lines.slice(promptIndex + 1).join("\n").trim();
  if (!prompt) throw new Error("Prompt cannot be empty");
  return { ...parseWhen(whenMatch[1], now), prompt };
}

/** The form's `When:` value plus the character span of that value inside the
 *  normalized form text (the value sits on the first line), or null when the
 *  first line is not a When line.  Used by the natural-language
 *  interpretation flow in the schedule editor. */
export function scheduleFormWhen(value) {
  const text = String(value || "").replace(/\r\n?/g, "\n");
  const newline = text.indexOf("\n");
  const first = newline < 0 ? text : text.slice(0, newline);
  const match = first.match(/^(\s*When:[ \t]*)(.*?)([ \t]*)$/i);
  if (!match) return null;
  return {
    value: match[2],
    start: match[1].length,
    end: match[1].length + match[2].length,
  };
}

/** Rewrite the form's `When:` value, preserving the rest of the form. */
export function rewriteScheduleFormWhen(value, nextWhen) {
  const when = scheduleFormWhen(value);
  if (!when) return null;
  const text = String(value || "").replace(/\r\n?/g, "\n");
  return text.slice(0, when.start) + String(nextWhen || "") + text.slice(when.end);
}

/** Local wall-clock time tomorrow at 09:00.  Advances the calendar date with
 *  setDate, never a DAY_MS addition: adding milliseconds crosses
 *  daylight-saving transitions as absolute time and can land on the wrong
 *  local date or a nonexistent wall minute. */
function tomorrowAt0900(now) {
  const date = new Date(Number(now));
  date.setDate(date.getDate() + 1);
  date.setHours(9, 0, 0, 0);
  return date.getTime();
}

/** The schedule editor's When-menu presets, resolved against `now`.  Every
 *  `when` expression must parse with parseWhen at the same `now`. */
export function scheduleWhenMenuPresets(now = Date.now()) {
  const timestamp = Number(now);
  return [
    { id: "asap", label: "ASAP", when: "ASAP", sub: "runs as soon as the session is idle" },
    { id: "manual", label: "MANUAL", when: "MANUAL", sub: "stored until you fire it (C-f in the schedule browser)" },
    { id: "in-1-hour", label: "In 1 hour", when: formatLocalDateTime(timestamp + HOUR_MS), sub: "one-time run" },
    { id: "tomorrow-0900", label: "Tomorrow 09:00", when: formatLocalDateTime(tomorrowAt0900(timestamp)), sub: "one-time run" },
    { id: "every-15-minutes", label: "Every 15 minutes", when: "every 15 minutes", sub: "repeats" },
    { id: "every-hour", label: "Every hour", when: "every 1 hour", sub: "repeats" },
    { id: "daily-0900", label: "Daily at 09:00", when: "daily at 09:00", sub: "repeats every day" },
    { id: "weekly-mon-0900", label: "Weekly Mon 09:00", when: "weekly mon at 09:00", sub: "repeats Mondays" },
  ];
}

/** The When-menu preset id matching a schedule rule, or null.  Interval
 *  presets match on count and unit (the anchor is whenever the entry was
 *  saved); daily/weekly presets also require the preset's time of day;
 *  one-time rules match only on the exact resolved preset minute. */
export function matchWhenPreset(rule, now = Date.now()) {
  if (!rule || typeof rule !== "object") return null;
  if (rule.type === "asap") return "asap";
  if (rule.type === "manual") return "manual";
  if (rule.type === "interval") {
    if (rule.unit === "minute" && Number(rule.count) === 15) return "every-15-minutes";
    if (rule.unit === "hour" && Number(rule.count) === 1) return "every-hour";
    return null;
  }
  if (rule.type === "weekly") {
    const weekdays = [...new Set((rule.weekdays || []).map(Number))].sort((a, b) => a - b);
    if (weekdays.length === 7 && rule.minuteOfDay === 540) return "daily-0900";
    if (weekdays.length === 1 && weekdays[0] === 1 && rule.minuteOfDay === 540) return "weekly-mon-0900";
    return null;
  }
  if (rule.type === "once" && validTimestamp(rule.at)) {
    const text = formatLocalDateTime(rule.at);
    return scheduleWhenMenuPresets(now).find((preset) => preset.when === text)?.id || null;
  }
  return null;
}

export function describeScheduleRule(rule) {
  if (rule?.type === "asap") return "ASAP";
  if (rule?.type === "manual") return "MANUAL";
  if (rule?.type === "once") return formatLocalDateTime(rule.at);
  if (rule?.type === "interval") {
    const plural = rule.count === 1 ? rule.unit : `${rule.unit}s`;
    return `every ${rule.count} ${plural} starting ${formatLocalDateTime(rule.anchorAt)}`;
  }
  if (rule?.type === "weekly") {
    const days = (rule.weekdays || []).map((day) => WEEKDAY_NAMES[day]).filter(Boolean);
    if (days.length === 7) return `daily at ${formatClock(rule.minuteOfDay)}`;
    return `weekly ${days.join(",")} at ${formatClock(rule.minuteOfDay)}`;
  }
  if (rule?.type === "cron") return `cron ${rule.expression}`;
  return "";
}

export function formatScheduleForm(entry) {
  return `When: ${describeScheduleRule(entry?.rule)}\nPrompt:\n${String(entry?.prompt || "")}`;
}

export function createScheduleEntry({ prompt, rule, nextRunAt, now = Date.now(), id = scheduleID() }) {
  return {
    id,
    prompt: String(prompt || "").trim(),
    rule: structuredClone(rule),
    enabled: true,
    createdAt: now,
    updatedAt: now,
    // Manual entries carry no due time: null (Number(null) === 0 would make
    // them "due since the epoch" and auto-materialize on the next wake).
    nextRunAt: nextRunAt == null ? null : Number(nextRunAt),
    pending: null,
    lastRunAt: null,
    lastOutcome: null,
    lastError: "",
    // Occurrence history (newest last, capped): which occurrences fired,
    // failed, went missing or were cleared — the picker's "History…".
    events: [],
    // Manual order among waiting (pending) entries; 0 = queue order.  Only
    // ASAP rows are reorderable (Shift+Up/Down in the schedule browser).
    priority: 0,
  };
}

export function makePendingOccurrence(entry, dueAt = entry?.nextRunAt, now = Date.now()) {
  if (!entry?.id || !Number.isFinite(Number(dueAt))) throw new Error("cannot queue an occurrence without an id and due time");
  return {
    dueAt: Number(dueAt),
    queuedAt: now,
    messageID: occurrenceMessageID(entry.id, dueAt, now),
    state: "pending",
    attempts: 0,
  };
}

function validTimestamp(value) {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value)
    && Number.isFinite(new Date(value).getTime());
}

// ---- occurrence history ----------------------------------------------------
// A capped per-entry log of occurrence outcomes — {at, dueAt, outcome, error,
// source}, newest last — answering "which event was it, when, and what
// happened" (the picker's History… dialog).  dueAt is the occurrence's own
// due time: for a miss, THAT is the event the user is asking about.
export const MAX_SCHEDULE_EVENTS = 20;

function normalizeEvent(value) {
  if (!value || typeof value !== "object" || !validTimestamp(value.at)) return null;
  const outcome = typeof value.outcome === "string" && value.outcome ? String(value.outcome) : null;
  if (!outcome) return null;
  // Absent optionals are OMITTED, never undefined (see normalizeEntry).
  const event = {
    at: value.at,
    dueAt: validTimestamp(value.dueAt) ? value.dueAt : null,
    outcome,
  };
  if (typeof value.error === "string" && value.error) event.error = value.error;
  if (typeof value.source === "string" && value.source) event.source = value.source;
  return event;
}

function normalizeEvents(value) {
  if (!Array.isArray(value)) return [];
  const events = [];
  for (const item of value) {
    const event = normalizeEvent(item);
    if (event) events.push(event);
  }
  return events.slice(-MAX_SCHEDULE_EVENTS);
}

// Append one occurrence outcome (newest last, capped).  An identical newest
// event is never appended twice: the reconcile tick re-marks "missing" every
// cycle for the very same occurrence and must not flood the history.
export function recordScheduleEvent(entry, now = Date.now(), { outcome, dueAt = null, error = "", source = "" } = {}) {
  const event = normalizeEvent({ at: now, dueAt, outcome, error, source });
  if (!entry || typeof entry !== "object" || !event) return entry;
  const events = Array.isArray(entry.events) ? entry.events : [];
  const last = events[events.length - 1];
  if (last && last.outcome === event.outcome && last.dueAt === event.dueAt
      && (last.error || "") === (event.error || "")) return entry;
  events.push(event);
  entry.events = events.slice(-MAX_SCHEDULE_EVENTS);
  return entry;
}

// Occurrence states survive state round-trips losslessly: an unresolved
// outcome (unknown/missing) must never come back as an ordinary pending
// occurrence — that silently re-arms an auto-resend of a prompt that may
// already be enqueued, and regenerating its identity would duplicate it.
const OCCURRENCE_STATES = new Set(["pending", "dispatching", "unknown", "missing"]);

function normalizePending(value, entryID) {
  if (!value || typeof value !== "object" || !validTimestamp(value.dueAt)) return null;
  const attempts = Number.isInteger(value.attempts) && value.attempts >= 0 ? value.attempts : 0;
  // Recognized states round-trip losslessly. An UNRECOGNIZED state value is
  // unresolved work and quarantines as "unknown" — mapping it to "pending"
  // silently re-arms an auto-resend of a prompt that may already be enqueued.
  // A missing state is the legacy fresh form only when nothing was attempted.
  let state;
  if (OCCURRENCE_STATES.has(value.state)) state = value.state;
  else if (value.state == null && attempts === 0) state = "pending";
  else state = "unknown";
  const pending = {
    dueAt: value.dueAt,
    queuedAt: validTimestamp(value.queuedAt) ? value.queuedAt : value.dueAt,
    state,
    attempts,
  };
  const messageID = typeof value.messageID === "string" && value.messageID ? value.messageID : null;
  if (messageID) pending.messageID = messageID;
  else if (state === "pending" && attempts === 0)
    // A FRESH occurrence may mint its deterministic identity — nothing was
    // ever sent under any id.  Attempted work (R07) keeps the identity it
    // has or stays uncorrelated (null): a re-minted id could never recover
    // the original POST and would re-arm a duplicate send.
    pending.messageID = occurrenceMessageID(entryID, pending.dueAt, pending.queuedAt);
  else pending.messageID = null;
  if (typeof value.error === "string" && value.error) pending.error = value.error;
  return pending;
}

function normalizeRule(rule) {
  if (!rule || typeof rule !== "object") return null;
    try {
      if (rule.type === "asap") return { type: "asap" };
      if (rule.type === "manual") return { type: "manual" };
      if (rule.type === "once" && validTimestamp(rule.at)) return { type: "once", at: rule.at };
    if (rule.type === "interval") {
      const count = intervalCount(rule.count);
      if (!["minute", "hour", "day", "week"].includes(rule.unit) || !validTimestamp(rule.anchorAt)) return null;
      return { type: "interval", count, unit: rule.unit, anchorAt: rule.anchorAt };
    }
    if (rule.type === "weekly") {
      const weekdays = [...new Set((rule.weekdays || [])
        .filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))].sort();
      const minuteOfDay = rule.minuteOfDay;
      if (!weekdays.length || !Number.isInteger(minuteOfDay) || minuteOfDay < 0 || minuteOfDay >= 1440) return null;
      return { type: "weekly", weekdays, minuteOfDay };
    }
    if (rule.type === "cron") return { type: "cron", expression: parseCron(rule.expression).expression };
  } catch {}
  return null;
}

function normalizeEntry(value, now) {
  if (!value || typeof value !== "object" || !value.id || !String(value.prompt || "").trim()) return null;
  const rule = normalizeRule(value.rule);
  if (!rule) return null;
  const createdAt = validTimestamp(value.createdAt) ? value.createdAt : now;
  const enabled = value.enabled !== false;
  const pending = normalizePending(value.pending, String(value.id));
  let nextRunAt = validTimestamp(value.nextRunAt) ? value.nextRunAt : null;
  if (rule.type === "manual") nextRunAt = null; // no due time; a stale numeric value would mis-sort it into the upcoming bucket
  else if (enabled && rule.type === "once") nextRunAt = rule.at;
  else if (enabled && rule.type === "asap" && nextRunAt == null) nextRunAt = createdAt;
  else if (enabled && isRecurringRule(rule) && nextRunAt == null) {
    try { nextRunAt = nextOccurrence(rule, now - 1); } catch { return null; }
  }
  return {
    id: String(value.id),
    prompt: String(value.prompt).trim(),
    rule,
    enabled,
    createdAt,
    updatedAt: validTimestamp(value.updatedAt) ? value.updatedAt : createdAt,
    nextRunAt,
    pending,
    // Manual order among waiting entries (see createScheduleEntry).
    priority: Number.isSafeInteger(value.priority) ? value.priority : 0,
    lastRunAt: validTimestamp(value.lastRunAt) ? value.lastRunAt : null,
    lastOutcome: value.lastOutcome ? String(value.lastOutcome) : null,
    lastError: String(value.lastError || ""),
    // Occurrence history: always a (possibly empty) JSON array — a defined
    // value, never undefined (see the note below).
    events: normalizeEvents(value.events),
    orphaned: value.orphaned === true,
    // Entries cross a JSON RPC boundary, where an explicit `undefined` key is
    // NOT a JSON value: the output validator rejects the whole row ("Expected
    // JSON value at entries[0]") and `list` — badge and picker — breaks for
    // every entry that round-trips through here on a reload.  So absent
    // optionals are OMITTED, never undefined.
    ...(value.target && typeof value.target === "object" ? {
      target: {
        directory: value.target.directory ? String(value.target.directory) : null,
        workspace: value.target.workspace ? String(value.target.workspace) : null,
      },
    } : {}),
    // Model/effort/agent snapshotted when the prompt was queued/scheduled;
    // `effort: null` is meaningful (explicit default) vs missing (legacy).
    // Auto-agent routing is part of the snapshot too (R07): dropping it on a
    // state round-trip silently re-routes the queued prompt on restart.
    ...(value.execution && typeof value.execution === "object" ? {
      execution: {
        model: value.execution.model && typeof value.execution.model === "object" ? {
          providerID: String(value.execution.model.providerID || ""),
          modelID: String(value.execution.model.modelID || ""),
        } : null,
        effort: "effort" in value.execution && value.execution.effort != null
          ? String(value.execution.effort) : null,
        agent: value.execution.agent ? String(value.execution.agent) : null,
        ...(typeof value.execution.autoAgentMode === "string"
          ? { autoAgentMode: value.execution.autoAgentMode } : {}),
        ...(typeof value.execution.autoAgent === "boolean"
          ? { autoAgent: value.execution.autoAgent } : {}),
      },
    } : {}),
  };
}

export function normalizeScheduleStore(savedSchedules, legacyQueued, now = Date.now()) {
  const sessions = {};
  const seenIDs = new Set();
  const raw = savedSchedules && typeof savedSchedules === "object"
    ? (savedSchedules.sessions && typeof savedSchedules.sessions === "object" ? savedSchedules.sessions : savedSchedules)
    : {};
  for (const [sessionID, entries] of Object.entries(raw)) {
    if (!sessionID || !Array.isArray(entries)) continue;
    const valid = [];
    for (const value of entries) {
      const entry = normalizeEntry(value, now);
      if (!entry) continue;
      if (seenIDs.has(entry.id)) {
        entry.id = scheduleID();
        // Identity is re-derived from the new entry id only for a FRESH
        // occurrence; attempted work keeps whatever identity it has (R07).
        if (entry.pending && entry.pending.messageID == null
            && entry.pending.state === "pending" && !entry.pending.attempts)
          entry.pending.messageID = occurrenceMessageID(entry.id, entry.pending.dueAt, entry.pending.queuedAt || entry.pending.dueAt);
      }
      seenIDs.add(entry.id);
      valid.push(entry);
    }
    if (valid.length) sessions[sessionID] = valid;
  }
  for (const [sessionID, prompts] of Object.entries(legacyQueued || {})) {
    if (!sessionID || !Array.isArray(prompts)) continue;
    const target = (sessions[sessionID] ||= []);
    for (let index = 0; index < prompts.length; index++) {
      const prompt = prompts[index];
      if (!String(prompt || "").trim()) continue;
      const createdAt = now + index;
      const entry = createScheduleEntry({
        prompt, rule: { type: "asap" }, nextRunAt: now, now: createdAt,
      });
      entry.pending = makePendingOccurrence(entry, now, now);
      seenIDs.add(entry.id);
      target.push(entry);
    }
  }
  return { version: SCHEDULE_VERSION, sessions };
}

export function applyStartupMissPolicy(entry, now = Date.now()) {
  // Manual entries never have a due time (null), so Number(null) === 0 would
  // read as "overdue since the epoch" — skip them explicitly.
  if (!entry?.enabled || entry.pending || entry.rule?.type === "asap"
      || entry.rule?.type === "manual"
      || !Number.isFinite(Number(entry.nextRunAt)) || entry.nextRunAt >= now) return entry;
  // The missed occurrence's own due time is the event in the history: for a
  // miss, "which event" IS the due time that just passed.
  recordScheduleEvent(entry, now, { outcome: "missed", dueAt: Number(entry.nextRunAt), source: "startup" });
  entry.lastOutcome = "missed";
  entry.lastError = "";
  if (entry.rule.type === "once") {
    entry.enabled = false;
    entry.nextRunAt = null;
  } else if (isRecurringRule(entry.rule)) {
    entry.nextRunAt = nextOccurrence(entry.rule, now);
  }
  entry.updatedAt = now;
  return entry;
}

export function scheduleSortKey(entry) {
  if (entry?.pending) return [0, Number(entry.priority) || 0, Number(entry.pending.dueAt) || 0, Number(entry.createdAt) || 0];
  if (entry?.enabled && entry?.rule?.type === "asap") return [0, Number(entry.priority) || 0, Number(entry.nextRunAt) || 0, Number(entry.createdAt) || 0];
  if (entry?.enabled && Number.isFinite(Number(entry?.nextRunAt)) && entry.nextRunAt != null)
    return [1, Number(entry.nextRunAt), Number(entry.createdAt) || 0];
  // The manual stack: enabled entries with no due time, newest first (the
  // top of the stack is the first row).  Checked before the missed bucket so
  // a manual entry's null nextRunAt is never read as a time.
  if (entry?.enabled && entry?.rule?.type === "manual")
    return [2, -(Number(entry.updatedAt) || 0), -(Number(entry.createdAt) || 0)];
  if (entry?.lastOutcome === "missed") return [3, Number(entry.updatedAt) || 0, Number(entry.createdAt) || 0];
  return [4, Number(entry.updatedAt) || 0, Number(entry.createdAt) || 0];
}

export function compareScheduleEntries(a, b) {
  const left = scheduleSortKey(a);
  const right = scheduleSortKey(b);
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return String(a?.id || "").localeCompare(String(b?.id || ""));
}

// ---------------------------------------------------------------------------
// Plugin glue for the standalone `scheduler` plugin — ports the thin layer of
// the companion TUI's scheduler glue (dispatch/reconcile), the picker row labels
// and the plain-English "When" prompt of the companion TUI's UI module, and the
// options/model helpers of msg-summary/shared.js.  Pure JS, node builtins
// only.  NOTE (deliberate simplification): the companion TUI routes dispatch outcomes
// through decideAdmissionOutcome's evidence table; here accepted -> fired,
// 4xx -> failed, everything else -> unresolved "unknown" (see
// dispatchScheduleEntry).
// ---------------------------------------------------------------------------

// ---- the RPC contract ------------------------------------------------------
// Defined inline (timeline/shared.js idiom): neither runtime resolves a
// @opencode/plugin/rpc import here, so this literal IS the definition and
// ctx.rpc.register / context.client.rpc do the runtime work around it.
export const SchedRpc = {
  id: "sched",
  methods: {
    list: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { entries: { type: "array" } },
        required: ["entries"],
      },
      errors: {},
    },
    add: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          prompt: { type: "string" },
          when: { type: "string" },
          enabled: { type: "boolean" },
        },
        required: ["sessionID", "prompt", "when"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { entry: { type: "object" } },
        required: ["entry"],
      },
      errors: {
        no_session: { description: "no sessionID given" },
        bad_prompt: { description: "the prompt text is empty" },
        bad_when: { description: "the When expression does not parse" },
      },
    },
    update: {
      input: {
        type: "object",
        properties: {
          id: { type: "string" },
          prompt: { type: "string" },
          when: { type: "string" },
        },
        required: ["id"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { entry: { type: "object" } },
        required: ["entry"],
      },
      errors: {
        no_entry: { description: "no schedule with that id" },
        bad_prompt: { description: "the prompt text is empty" },
        bad_when: { description: "the When expression does not parse" },
      },
    },
    remove: {
      input: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
      },
      errors: {
        no_entry: { description: "no schedule with that id" },
      },
    },
    // Purge the spent rows the picker's "x" button deletes: every entry that
    // is done and will never fire again (isSpentScheduleEntry), optionally
    // restricted to one session.
    purge: {
      input: {
        type: "object",
        properties: { scope: { type: "string" } },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { removed: { type: "number" } },
        required: ["removed"],
      },
      errors: {},
    },
    toggle: {
      input: {
        type: "object",
        properties: {
          id: { type: "string" },
          enabled: { type: "boolean" },
        },
        required: ["id", "enabled"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { entry: { type: "object" } },
        required: ["entry"],
      },
      errors: {
        no_entry: { description: "no schedule with that id" },
      },
    },
    fire: {
      input: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          outcome: { type: "string" },
          entry: { type: "object" },
        },
        required: ["outcome", "entry"],
      },
      errors: {
        no_entry: { description: "no schedule with that id" },
        busy: { description: "that entry is already being dispatched" },
      },
    },
    // Clear the "needs attention" alert — the picker's `c` (one row) / `C`
    // (every alerting row).  Clearing a stuck unresolved occurrence drops it
    // and re-arms the rule (clearScheduleEntryAlert).
    clear: {
      input: {
        type: "object",
        properties: {
          id: { type: "string" },
          scope: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          cleared: { type: "number" },
          entry: { type: "object" },
        },
        required: ["cleared"],
      },
      errors: {
        no_entry: { description: "no schedule with that id" },
        busy: { description: "that entry is already being dispatched" },
      },
    },
    interpret: {
      input: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          when: { type: "string" },
          description: { type: "string" },
          nextRunAt: {},
        },
        required: ["when", "description"],
      },
      errors: {
        no_model: { description: "no model configured in plugin config" },
        bad_when: { description: "the model output is not a valid When expression" },
        model_failed: { description: "the model call failed or timed out" },
      },
    },
  },
  events: {
    changed: { schema: { type: "object" } },
  },
};

// ---- user config (msg-summary/shared.js idiom) ------------------------------
// The user's config lives in $XDG_CONFIG_HOME/opencode/plugin-options/
// scheduler.json, with an adjacent options.json as a self-contained fallback.
// Callers merge as {...readOptionsFile(), ...(ctx.options ?? {})} so explicit
// registration options still win.
export function userOptionsPath(env = process.env, home = homedir()) {
  const base = typeof env.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME.trim()
    ? env.XDG_CONFIG_HOME.trim()
    : join(home, ".config");
  return join(base, "opencode", "plugin-options", "scheduler.json");
}

function readObject(path) {
  try {
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function readOptionsFile(env = process.env, home = homedir()) {
  return readObject(userOptionsPath(env, home)) ?? readObject(new URL("./options.json", import.meta.url)) ?? {};
}

// Resolve the final target of the user options file, following symlinks so the
// atomic rename replaces the TARGET (e.g. a symlink back into the working
// tree) and never clobbers the link itself.  A dangling link is fine: its
// (not-yet-existing) target is exactly where the file should be created.
// Parent-directory symlinks are left to the filesystem.  Cycles are rejected
// instead of spinning forever (a seen-Set plus a 64-hop guard).
function resolveOptionsTarget(path) {
  let target = resolve(path);
  const seen = new Set();
  for (let guard = 0; guard < 64; guard++) {
    if (seen.has(target)) throw new Error("scheduler options symlink cycle");
    seen.add(target);
    let info;
    try {
      info = lstatSync(target);
    } catch (error) {
      if (error.code === "ENOENT") return target;
      throw error;
    }
    if (!info.isSymbolicLink()) return target;
    const link = readlinkSync(target);
    target = isAbsolute(link) ? link : resolve(dirname(target), link);
  }
  throw new Error("scheduler options symlink cycle");
}

// Atomically persist the user options file.  The temp file is `wx`-created in
// the SAME directory as the resolved target, so renameSync is atomic and a
// concurrent writer cannot be clobbered; the temp is removed in `finally`.
// An existing file's mode is preserved; a brand-new file is private (0o600).
// Only the user path is written (there is no mirror). Returns the user options
// path (the resolved target is used internally for the atomic replace).
export function writeSchedulerOptions(options, env = process.env, home = homedir()) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("options must be an object");
  }
  const path = userOptionsPath(env, home);
  const target = resolveOptionsTarget(path);
  mkdirSync(dirname(target), { recursive: true });
  let mode = 0o600;
  try {
    mode = statSync(target).mode & 0o777;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const temp = join(dirname(target), `.scheduler-${randomBytes(12).toString("hex")}.tmp`);
  try {
    writeFileSync(temp, `${JSON.stringify(options, null, 2)}\n`, { flag: "wx", mode });
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
  return path;
}

// Normalize a model reference ("provider/id", {providerID, id}, or a
// {data: ...} envelope of either) to {providerID, id[, variant]}; undefined
// when unresolvable.  A variant carried by an object ref is preserved; a
// "provider/id" string has none.  (msg-summary / mcp-toggle idiom.)
export function toModelRef(value) {
  value = value?.data ?? value;
  if (!value) return undefined;
  if (typeof value === "object") {
    if (!value.providerID || !value.id) return undefined;
    const variant = typeof value.variant === "string" ? value.variant.trim() : "";
    return variant
      ? { providerID: value.providerID, id: value.id, variant }
      : { providerID: value.providerID, id: value.id };
  }
  const at = value.indexOf("/");
  if (at <= 0) return undefined;
  return { providerID: value.slice(0, at), id: value.slice(at + 1) };
}

// The single interpretation model: `model`, or the first entry of `models`,
// and NOTHING else.  An optional top-level `variant` selects a configured
// model variant (e.g. "low"); a variant already pinned on the model ref wins.
// The returned {providerID, id[, variant]} is passed straight to
// ctx.generate.text, which honours the variant.
export function pickWhenModel({ model, models, variant } = {}) {
  const ref = toModelRef(model) ?? (Array.isArray(models) ? toModelRef(models[0]) : undefined);
  if (!ref) return undefined;
  const name = typeof variant === "string" ? variant.trim() : "";
  return name && !ref.variant ? { ...ref, variant: name } : ref;
}

// ---- "When" model picker (the list dialog's `m` key) ----------------------
// Pure helpers (no TUI/runtime imports), in the msg-summary / mcp-toggle
// idiom.  A TWO-STEP picker: choose a model, then one of its effort variants
// (default = no variant).  The chosen {providerID, id, variant} ref is passed
// to ctx.generate.text, which honours the variant.  Catalog records look like
//   { id, modelID, providerID, name, variants: [{ id, ... }], enabled }; the
// model id is modelID when present, otherwise the record id.

function whenRowModelID(model) {
  return String(model?.modelID || model?.id || "");
}

function whenRowModelName(model) {
  const name = typeof model?.name === "string" ? model.name.trim() : "";
  return name || whenRowModelID(model);
}

function foldCompare(a, b) {
  const x = String(a ?? "").toLowerCase();
  const y = String(b ?? "").toLowerCase();
  return x < y ? -1 : x > y ? 1 : 0;
}

// Enabled, usable models only (a provider and a model id are required),
// sorted by provider, then name, then model id (all case-insensitive).  The
// `value` is the stable string index into the returned array, so a filtered
// select can hand the same value back for lookup.
export function whenModelRows(models) {
  const list = (Array.isArray(models) ? models : []).filter(
    (model) =>
      model &&
      typeof model === "object" &&
      !Array.isArray(model) &&
      model.enabled !== false &&
      String(model.providerID ?? "").trim() &&
      whenRowModelID(model).trim(),
  );
  list.sort(
    (a, b) =>
      foldCompare(a.providerID, b.providerID) ||
      foldCompare(whenRowModelName(a), whenRowModelName(b)) ||
      foldCompare(whenRowModelID(a), whenRowModelID(b)),
  );
  return list.map((model, i) => ({
    value: String(i),
    title: whenRowModelName(model),
    description: `${model.providerID ?? ""}/${whenRowModelID(model)}`,
    model,
  }));
}

// The catalog row matching a configured model ref ({providerID, id}), if any.
export function whenModelRowFor(rows, ref) {
  const providerID = String(ref?.providerID ?? "").trim();
  const modelID = String(ref?.id ?? "").trim();
  if (!providerID || !modelID) return undefined;
  return (Array.isArray(rows) ? rows : []).find(
    (row) => row?.model?.providerID === providerID && whenRowModelID(row.model) === modelID,
  );
}

// Effort choices for the second picker step: `default (no effort)` first,
// then every named variant of the chosen model (blank/whitespace ids ignored).
// (msg-summary / mcp-toggle effortChoices idiom.)
export function whenEffortChoices(model) {
  const choices = [{ value: "", title: "default (no effort)" }];
  for (const variant of Array.isArray(model?.variants) ? model.variants : []) {
    const id = typeof variant?.id === "string" ? variant.id.trim() : "";
    if (id) choices.push({ value: id, title: id });
  }
  return choices;
}

// Fold a chosen model + effort into the raw options object as a string
// `model: "provider/id"` plus a top-level `variant` (deleted for the default
// effort).  Every other key (descriptions, a `models` array, tick_ms, …) is
// preserved untouched.  (mcp-toggle applyDecisionModelChoice idiom.)
export function applyWhenModelChoice(raw, providerID, modelID, variant) {
  const provider = String(providerID ?? "").trim();
  const model = String(modelID ?? "").trim();
  if (!provider || !model) throw new TypeError("model is missing a providerID or model id");
  const name = String(variant ?? "").trim();
  const base = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const next = { ...base, model: `${provider}/${model}` };
  if (name) next.variant = name;
  else delete next.variant;
  return next;
}

// ---- parseWhen wrappers ----------------------------------------------------
// parseWhen THROWS on invalid input; the plugin layers prefer a null.
export function tryParseWhen(value, now = Date.now()) {
  try {
    return parseWhen(value, now);
  } catch {
    return null;
  }
}

// Relative "in N unit" support for the model-facing `scheduler` tool. The
// absolute one-time grammar is minute-precision (`YYYY-MM-DD HH:mm`); a relative
// delay is resolved against the SERVER clock and stored as a millisecond-
// precision one-shot (`rule.at = now + delta`) so "in 90 seconds" fires on the
// second with no rounding through the wall-clock minute. Everything else falls
// back to the full When grammar via tryParseWhen (null on failure).
const RELATIVE_MS = {
  second: 1_000, minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 604_800_000,
};

export function parseToolWhen(value, now = Date.now()) {
  const text = String(value || "").trim();
  const relative = text.match(/^in\s+(\d+)\s+(second|minute|hour|day|week)s?$/i);
  if (relative) {
    const count = Number(relative[1]);
    if (!Number.isInteger(count) || count <= 0) return null;
    const at = Number(now) + count * RELATIVE_MS[relative[2].toLowerCase()];
    return { rule: { type: "once", at }, nextRunAt: at };
  }
  return tryParseWhen(text, now);
}

// ---- plain-English "When" interpretation ------------------------------------
export const WEEKDAY_FULL_NAMES = [
  "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
];

// VERBATIM grammar prompt from the companion TUI's UI module
// (SCHEDULE_WHEN_GRAMMAR_PROMPT, joined there with the current-time suffix).
export const SCHEDULE_WHEN_GRAMMAR_PROMPT =
  "Convert a plain-English schedule description into exactly one schedule When expression. " +
  "The expression must use only this grammar: - ASAP - MANUAL (stored until the user fires it by hand; " +
  "use it when the description says to run it only on request) - `YYYY-MM-DD HH:mm` (a one-time local date and time) - " +
  "`every N minutes|hours|days|weeks` (optionally `starting YYYY-MM-DD HH:mm`) - `daily at HH:mm` - " +
  "`weekly <days> at HH:mm` where <days> is a comma-separated list of 3-letter names: sun, mon, tue, wed, thu, fri, sat - " +
  "`cron <minute> <hour> <day-of-month> <month> <weekday>` (0=Sunday; numbers, `*`, lists like 8,10, ranges like 1-5, " +
  "and steps like */2 are supported; prefer cron when the description needs several times or lists weekdays) " +
  "Interpret relative phrases like today or tomorrow against the current local time given below. " +
  "Output only the expression itself: no explanations, no quotes, no code fences.";

export function buildWhenPrompt(description, now = Date.now()) {
  let zone = "local time";
  try {
    zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "local time";
  } catch {}
  const weekday = WEEKDAY_FULL_NAMES[new Date(now).getDay()];
  return (
    SCHEDULE_WHEN_GRAMMAR_PROMPT +
    ` Current local time: ${formatLocalDateTime(now)} (${weekday}, ${zone}).` +
    ` Plain-English description: ${String(description ?? "").trim()}`
  );
}

// Strip code fences/quotes, take the first plausible line, and VALIDATE with
// parseBefore anything is shown to the user (companion-TUI semantics: the
// interpretation is never implicitly saved).
export function parseInterpretedWhen(text, now = Date.now()) {
  const lines = String(text ?? "")
    .replace(/```[a-z]*/gi, "\n")
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^["'`]|["'`]$/g, ""))
    .filter(Boolean);
  for (const line of lines) {
    const parsed = tryParseWhen(line, now);
    if (parsed) return { when: line, rule: parsed.rule, nextRunAt: parsed.nextRunAt };
  }
  return null;
}

// ---- dispatch / reconcile state machine (the companion TUI's scheduler glue) ---
// Occurrence states that must NEVER be auto-collected: re-sending would
// duplicate work that may already be admitted.
export const UNRESOLVED_OCCURRENCE_STATES = ["dispatching", "unknown", "missing"];

// `msg_` is the WIRE CONTRACT for admission ids (the companion TUI's turn module).
export function mintAdmissionID(now = Date.now()) {
  return `msg_${now.toString(36)}${randomUUID().replace(/-/g, "").slice(0, 10)}`;
}

export function collectDueSchedules(store, now = Date.now()) {
  const out = [];
  for (const [sessionID, entries] of Object.entries(store?.sessions || {})) {
    for (const entry of entries || []) {
      if (!entry || !entry.enabled || entry.rule?.type === "manual") continue;
      const pending = entry.pending;
      if (pending && UNRESOLVED_OCCURRENCE_STATES.includes(pending.state)) continue;
      const dueAt = pending ? pending.dueAt : entry.nextRunAt;
      // Number(null) === 0 ("due since the epoch") — null means "no due time".
      if (dueAt == null || !Number.isFinite(Number(dueAt)) || Number(dueAt) > now) continue;
      out.push({ sessionID, entry });
    }
  }
  return out;
}

export function applyFire(entry, now = Date.now(), { outcome = "fired", error = "", source = "" } = {}) {
  // Record the occurrence BEFORE the pending occurrence disappears — its
  // dueAt is "which event".
  const dueAt = entry.pending?.dueAt != null && Number.isFinite(Number(entry.pending.dueAt))
    ? Number(entry.pending.dueAt) : null;
  recordScheduleEvent(entry, now, { outcome, dueAt, error, source });
  entry.lastRunAt = now;
  entry.lastOutcome = outcome;
  entry.lastError = error;
  entry.pending = null;
  entry.updatedAt = now;
  if (entry.rule?.type === "once" || entry.rule?.type === "asap") {
    entry.enabled = false;
    entry.nextRunAt = null;
    return entry;
  }
  const next = nextOccurrence(entry.rule, now);
  if (next != null) entry.nextRunAt = next;
  else if (entry.rule?.type !== "manual") {
    // Recurring rule that can never fire again — retire it.  MANUAL entries
    // survive every fire (the companion TUI's manual-fire semantics).
    entry.enabled = false;
    entry.nextRunAt = null;
  }
  return entry;
}

export function markUnresolved(entry, now = Date.now(), { outcome = "unknown", error = "", admissionID = null, source = "" } = {}) {
  const prior = entry.pending || {};
  entry.lastRunAt = now;
  entry.lastOutcome = outcome;
  entry.lastError = error;
  entry.updatedAt = now;
  const priorDue = prior.dueAt != null && Number.isFinite(Number(prior.dueAt)) ? Number(prior.dueAt) : null;
  const nextDue = entry.nextRunAt != null && Number.isFinite(Number(entry.nextRunAt)) ? Number(entry.nextRunAt) : null;
  // Re-marks of the same occurrence (the reconcile tick) dedupe away.
  recordScheduleEvent(entry, now, { outcome, dueAt: priorDue ?? nextDue ?? now, error, source });
  entry.pending = {
    ...prior,
    state: outcome === "missing" ? "missing" : "unknown",
    dueAt: priorDue ?? nextDue ?? now,
    // The id is allocated BEFORE the network call and preserved here, so a
    // recovery/retry can never duplicate the admission.
    messageID: admissionID ?? prior.messageID ?? null,
    error,
  };
  return entry;
}

function unwrapReceipt(receipt) {
  const value = receipt?.data ?? receipt;
  return value && typeof value === "object" ? value : {};
}

export function receiptIdentity(receipt, admissionID, sessionID) {
  // "correlated" unless the receipt demonstrably contradicts the submitted
  // identity (the companion TUI's evidence rule, trimmed to the fields visible here).
  const value = unwrapReceipt(receipt);
  const id = value.id ?? value.info?.id;
  if (id != null && String(id) !== String(admissionID)) return "uncorrelated";
  const session = value.sessionID ?? value.info?.sessionID;
  if (session != null && String(session) !== String(sessionID)) return "uncorrelated";
  return "correlated";
}

// A failure is "session gone" only when it is provably so: a 404 status or
// definite not-found wording.  Sessions can disappear out of band (external
// sh/cleanup_opencode_sessions.sh), so schedules keyed by a gone session can
// never fire usefully and may be dropped — but transient or unrecognised
// errors must never drop anything (fail-safe).
export function isSessionGoneError(err) {
  const status = Number(err?.status ?? err?.statusCode ?? err?.response?.status ?? err?.data?.status);
  if (status === 404) return true;
  const message = String(err?.message ?? err);
  return /\b404\b|not.?found|no such session|unknown session|does not exist/i.test(message);
}

export async function dispatchScheduleEntry(entry, sessionID, api, { now = Date.now(), onNote, source = "timer" } = {}) {
  if (!entry.pending) {
    const dueAt = entry.nextRunAt != null && Number.isFinite(Number(entry.nextRunAt)) ? Number(entry.nextRunAt) : now;
    entry.pending = makePendingOccurrence(entry, dueAt, now);
  }
  if (!entry.pending.messageID) entry.pending.messageID = mintAdmissionID(now);
  const admissionID = entry.pending.messageID;
  entry.pending.state = "dispatching";
  entry.pending.attempts = Number(entry.pending.attempts || 0) + 1;
  entry.updatedAt = now;
  try {
    const receipt = await api.prompt({ sessionID, id: admissionID, text: entry.prompt, delivery: "steer" });
    const identity = receiptIdentity(receipt, admissionID, sessionID);
    if (identity === "uncorrelated") {
      entry.lastUncorrelated = {
        admissionID,
        receiptID: unwrapReceipt(receipt).id ?? unwrapReceipt(receipt).info?.id ?? null,
        at: now,
      };
      onNote?.("uncorrelated-receipt", entry);
    }
    applyFire(entry, now, { outcome: "fired", source });
    return { outcome: "fired", correlated: identity === "correlated", admissionID };
  } catch (err) {
    const message = String(err?.message ?? err);
    const status = Number(err?.status ?? err?.statusCode ?? err?.response?.status ?? err?.data?.status);
    if (isSessionGoneError(err)) {
      // Session deleted out of band: provably never admitted and nothing ever
      // will be.  No occurrence bookkeeping — the caller drops the session's
      // schedules from the store outright.
      return { outcome: "session-gone", error: message, admissionID };
    }
    if (status >= 400 && status < 500) {
      // Definite rejection: provably never admitted.  NOT unresolved — a
      // recurring rule's next occurrence is its own retry.
      applyFire(entry, now, { outcome: "failed", error: message, source });
      return { outcome: "failed", error: message, admissionID };
    }
    // Network/timeout/unknown shape: the admission MAY have been admitted.
    // Never record "fired"; keep the id so recovery is idempotent by ID.
    markUnresolved(entry, now, { outcome: "unknown", error: message, admissionID, source });
    return { outcome: "unknown", error: message, admissionID };
  }
}

// Three-way visibility probe over the session transcript: "visible" only when
// the id demonstrably appears; "absent" only when EVERY source was read to
// completion without it; anything partial/malformed is "unknown".
export function scanMessagesForID(data, messageID) {
  const messages = Array.isArray(data)
    ? data
    : Array.isArray(data?.messages)
      ? data.messages
      : Array.isArray(data?.data?.messages)
        ? data.data.messages
        : null;
  if (!messages) return "unknown";
  for (const record of messages) {
    const wrapped = record?.info ?? record;
    const id = wrapped?.id;
    if (id != null && String(id) === String(messageID)) return "visible";
    if (record == null || typeof record !== "object" || id == null) return "unknown";
  }
  return "absent";
}

export async function reconcileScheduleEntry(entry, sessionID, api, { now = Date.now() } = {}) {
  const pending = entry.pending;
  if (!pending || !pending.messageID) return { state: "idle" };
  if (pending.state !== "unknown" && pending.state !== "missing") return { state: "idle" };
  let data;
  try {
    data = await api.context({ sessionID });
  } catch (err) {
    if (isSessionGoneError(err)) return { state: "session-gone", error: String(err?.message ?? err) };
    return { state: "unknown", error: String(err?.message ?? err) };
  }
  const found = scanMessagesForID(data, pending.messageID);
  if (found === "visible") {
    applyFire(entry, now, { outcome: "fired", source: "reconcile" });
    return { state: "settled" };
  }
  if (found === "absent") {
    // Stays unresolved: auto-resend is unsafe until server duplicate-id
    // semantics are pinned (companion-TUI semantics).
    markUnresolved(entry, now, {
      outcome: "missing",
      error: "admitted item not found in messages or inbox",
      admissionID: pending.messageID,
      source: "reconcile",
    });
    return { state: "missing" };
  }
  return { state: "unknown" };
}

// ---- attention alerts + clearing -------------------------------------------
// One source of truth for "this entry needs attention": the badge's ⚠ count,
// the picker's [!] marker and its alert label all derive from it.  A pending
// unresolved occurrence wins EVEN WHEN the entry is disabled — the one-shot
// auto-disable at fire/miss time must not hide unresolved work
// (scheduleEntryState early-returns "disabled" for such rows).
export function scheduleEntryAlert(entry, now = Date.now()) {
  const pending = entry?.pending;
  if (pending && (pending.state === "unknown" || pending.state === "missing")) {
    return {
      kind: pending.state === "missing" ? "missing" : "unresolved",
      at: validTimestamp(entry?.lastRunAt) ? entry.lastRunAt
        : (validTimestamp(pending.queuedAt) ? pending.queuedAt : null),
      dueAt: validTimestamp(pending.dueAt) ? pending.dueAt : null,
      error: String(pending.error || entry?.lastError || ""),
    };
  }
  const outcome = entry?.lastOutcome;
  if (outcome !== "failed" && outcome !== "missed") return null;
  // The recorded occurrence says WHICH event it was (its due time).
  const events = Array.isArray(entry?.events) ? entry.events : [];
  let event = null;
  for (let index = events.length - 1; index >= 0; index--) {
    if (events[index].outcome === outcome) { event = events[index]; break; }
  }
  return {
    kind: outcome,
    at: validTimestamp(entry?.lastRunAt) ? entry.lastRunAt : (event ? event.at : null),
    dueAt: event ? event.dueAt : null,
    error: String(entry?.lastError || ""),
  };
}

// Short human label for an entry's alert ("⚠ missed for 2026-10-07 12:00").
// For a missed run the due time IS the event the user is asking about.
export function scheduleAlertLabel(entry, now = Date.now()) {
  const alert = scheduleEntryAlert(entry, now);
  if (!alert) return "";
  if (alert.kind === "missed") {
    return validTimestamp(alert.dueAt) ? `⚠ missed for ${formatLocalDateTime(alert.dueAt)}` : "⚠ missed";
  }
  if (alert.kind === "failed") {
    return validTimestamp(alert.at) ? `⚠ failed ${formatLocalDateTime(alert.at)}` : "⚠ failed";
  }
  const since = validTimestamp(alert.at) ? ` since ${formatLocalDateTime(alert.at)}` : "";
  return `⚠ ${alert.kind}${since}`;
}

// Clear one entry's alert (the picker's `c`/`C`).  A failed / missed flag
// clears outright; a stuck unresolved occurrence is DROPPED and the rule
// re-armed at its next occurrence (a one-shot whose time passed retires to
// the purgeable "finished" pile) — the TUI confirms first: that prompt may
// already have been delivered and is never re-sent.  A dispatching
// occurrence is never cleared out from under the sender.
// Returns {cleared, droppedOccurrence}.
export function clearScheduleEntryAlert(entry, now = Date.now()) {
  if (!entry || typeof entry !== "object") return { cleared: false, droppedOccurrence: false };
  const pending = entry.pending;
  if (pending && pending.state === "dispatching") return { cleared: false, droppedOccurrence: false };
  if (!scheduleEntryAlert(entry, now)) return { cleared: false, droppedOccurrence: false };
  const unresolved = pending && (pending.state === "unknown" || pending.state === "missing");
  const droppedDue = unresolved && pending.dueAt != null && Number.isFinite(Number(pending.dueAt))
    ? Number(pending.dueAt) : null;
  if (unresolved) {
    entry.pending = null;
    if (entry.rule?.type === "once") {
      entry.nextRunAt = Number(entry.rule.at) > now ? Number(entry.rule.at) : null;
      if (entry.nextRunAt == null) entry.enabled = false;
    } else if (entry.rule?.type === "asap") {
      entry.enabled = false;
      entry.nextRunAt = null;
    } else if (entry.rule?.type === "manual") {
      entry.nextRunAt = null; // stays on request
    } else {
      try { entry.nextRunAt = nextOccurrence(entry.rule, now); } catch {
        entry.enabled = false;
        entry.nextRunAt = null;
      }
    }
  }
  recordScheduleEvent(entry, now, { outcome: "cleared", dueAt: droppedDue, source: "cleared" });
  entry.lastOutcome = null;
  entry.lastError = "";
  entry.updatedAt = now;
  return { cleared: true, droppedOccurrence: Boolean(unresolved) };
}

// ---- picker rows ------------------------------------------------------------
export function scheduleEntryState(entry, now = Date.now()) {
  if (!entry?.enabled) return "disabled";
  const pending = entry.pending;
  if (pending) {
    if (pending.state === "dispatching") return "sending";
    if (UNRESOLVED_OCCURRENCE_STATES.includes(pending.state)) return "unresolved";
    return Number(pending.dueAt) <= now ? "queued" : "pending";
  }
  if (entry.rule?.type === "manual") return "manual";
  if (entry.rule?.type === "asap") return "queued";
  return "waiting";
}

// A schedule is "spent" when it is done and will never fire again with
// nothing in flight — exactly the rows the picker's purge ("x") deletes.
// The server retires a one-shot as it fires or misses (applyFire /
// applyStartupMissPolicy set enabled=false together with nextRunAt=null) and
// retires a recurring rule with no next occurrence the same way.  A
// user-disabled entry keeps its due time and can be re-enabled, and a MANUAL
// entry can always be fired by hand — neither is spent.  An entry with a
// pending occurrence is never spent: unresolved work must survive until it
// is reconciled.
export function isSpentScheduleEntry(entry) {
  if (!entry || entry.enabled !== false || entry.pending) return false;
  if (entry.rule?.type === "manual") return false;
  return entry.nextRunAt == null;
}

// Drop every spent entry from the store IN PLACE (empty session keys too) and
// return how many were removed.  `scope` optionally restricts the purge to
// one session (the shared-ops convention); the picker purges every session.
export function purgeSpentScheduleEntries(store, scope) {
  let removed = 0;
  for (const [sessionID, list] of Object.entries(store?.sessions || {})) {
    if (scope != null && sessionID !== scope) continue;
    const keep = list.filter((entry) => !isSpentScheduleEntry(entry));
    removed += list.length - keep.length;
    if (keep.length) store.sessions[sessionID] = keep;
    else delete store.sessions[sessionID];
  }
  return removed;
}

export function promptExcerpt(prompt, max = 48) {
  const text = String(prompt ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// ---- list-dialog footer hints ----------------------------------------------
// Wrap the footer's key hints into the interior column budget.  Hints keep
// their order (most important first) and every non-empty hint appears exactly
// once: a hint that does not fit the current row starts the next one instead
// of being dropped, and a hint wider than the whole budget goes alone on its
// own row, whole (never split, never replaced by an ellipsis).  `gap` is the
// number of columns between adjacent hints (the footer row's gap).  Returns
// one array of hint strings per rendered row; an empty input still yields one
// (empty) line so the caller can render a stable footer.  Pure: `hints` is
// never mutated.
export function wrapFooterHints(hints, maxCols, gap = 3) {
  const list = (Array.isArray(hints) ? hints : [])
    .map((h) => (h == null ? "" : String(h)))
    .filter((h) => h.length > 0);
  const budget = Math.max(0, Math.floor(Number(maxCols) || 0));
  const sep = Math.max(0, Math.floor(Number(gap) || 0));
  const lines = [];
  let line = [];
  let width = 0;
  for (const hint of list) {
    if (!line.length) {
      line = [hint];
      width = hint.length;
    } else if (width + sep + hint.length <= budget) {
      line.push(hint);
      width += sep + hint.length;
    } else {
      lines.push(line);
      line = [hint];
      width = hint.length;
    }
  }
  if (line.length) lines.push(line);
  return lines.length ? lines : [[]];
}

// Compact right-column "When" label for the picker rows: describeScheduleRule
// minus an interval's `starting …` anchor (the anchor is authoring metadata,
// not the schedule's cadence).
export function scheduleWhenLabel(rule) {
  if (rule?.type === "interval") {
    const plural = rule.count === 1 ? rule.unit : `${rule.unit}s`;
    return `every ${rule.count} ${plural}`;
  }
  return describeScheduleRule(rule);
}

// The picker's row columns: `marker` + `prompt` render on the left, `when`
// right-aligned (tui.js's list dialog).  `prompt` is the whitespace-collapsed
// prompt text; callers excerpt it to their own width.
export function scheduleRowParts(entry, now = Date.now()) {
  const state = scheduleEntryState(entry, now);
  // `[!]` marks ANY row needing attention (unresolved, failed or missed),
  // even a disabled one — exactly the rows the badge counts.
  const alert = scheduleEntryAlert(entry, now);
  const marker = alert ? "[!]" : ({
    sending: "[>]", queued: "[>]", pending: "[.]", manual: "[m]", disabled: "[-]", waiting: "[ ]",
  }[state] || "[ ]");
  return {
    state,
    marker,
    alert: scheduleAlertLabel(entry, now),
    when: scheduleWhenLabel(entry?.rule),
    prompt: String(entry?.prompt ?? "").replace(/\s+/g, " ").trim(),
  };
}

// `where` optionally names the session the entry fires into ("this session",
// a session title, a short id) so a single-line rendering of the entry (the
// entry-actions dialog title, the delete confirm) names its target.
export function scheduleRowTitle(entry, now = Date.now(), where = "") {
  const state = scheduleEntryState(entry, now);
  const { marker } = scheduleRowParts(entry, now);
  const parts = [`${marker} ${describeScheduleRule(entry?.rule)}`];
  if (where) parts.push(`in: ${where}`);
  const due = entry?.pending?.dueAt ?? entry?.nextRunAt;
  if (state === "manual") parts.push("on request");
  else if (due != null && Number.isFinite(Number(due))) {
    parts.push(`${state === "queued" || state === "sending" ? "due" : "next"} ${formatLocalDateTime(Number(due))}`);
  }
  const alert = scheduleEntryAlert(entry, now);
  if (alert) {
    // Which event, when, and why: the alert label carries the timestamp and
    // the error text names the failure.
    parts.push(scheduleAlertLabel(entry, now));
    if (alert.error) parts.push(`error: ${promptExcerpt(alert.error, 60)}`);
  } else if (entry?.lastOutcome) {
    parts.push(`last: ${entry.lastOutcome}${validTimestamp(entry.lastRunAt) ? ` ${formatLocalDateTime(entry.lastRunAt)}` : ""}`);
  }
  parts.push(`"${promptExcerpt(entry?.prompt)}"`);
  return parts.join("  ·  ");
}

// ---- prompt-footer badge ----------------------------------------------------
// Compact indicator for the prompt.footer.status slot ("⏱ 3 ⚠1"): counts
// every scheduled entry of any session — the same rows and the same number as
// the picker's title (the server fires them regardless of the focused
// session) — and flags the ones needing attention: an unresolved occurrence,
// or a failed / missed last run.  Disabled rows COUNT and are never skipped:
// the server auto-disables a one-shot as it fires or misses (applyFire /
// applyStartupMissPolicy flip enabled=false together with the outcome), so
// skipping disabled rows hid spent history from the count AND every one-shot
// failure or miss from the alert.  Returns "" when nothing is scheduled so
// the slot renders empty.
export function scheduleBadgeText(rows, now = Date.now()) {
  const entries = Array.isArray(rows) ? rows : [];
  if (entries.length === 0) return "";
  let alert = 0;
  for (const entry of entries) {
    if (scheduleEntryAlert(entry, now)) alert += 1;
  }
  return `⏱ ${entries.length}${alert > 0 ? ` ⚠${alert}` : ""}`;
}
