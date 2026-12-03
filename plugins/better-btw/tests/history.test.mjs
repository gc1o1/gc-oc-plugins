import test from "node:test";
import assert from "node:assert/strict";
import {
  sessionCards,
  viewedSessionCard,
  stepSessionCard,
} from "../core/history.js";

const scopeA = Object.freeze({
  connection: "conn-a",
  projectID: "project-a",
  sessionID: "session-a",
});
const scopeB = Object.freeze({
  connection: "conn-b",
  projectID: "project-b",
  sessionID: "session-b",
});
const scopeOtherProject = Object.freeze({
  connection: "conn-a",
  projectID: "project-other",
  sessionID: "session-a",
});
const scopeOtherConnection = Object.freeze({
  connection: "conn-other",
  projectID: "project-a",
  sessionID: "session-a",
});

function card(id, scope = scopeA, mode = "session") {
  return Object.freeze({ id, scope, mode, title: id, turns: [] });
}

const first = card("first");
const second = card("second");
const third = card("third");
const list = [first, second, third];

test("sessionCards keeps only session cards for the exact scope", () => {
  const cards = [
    card("live", scopeA, "live"),
    card("frozen", scopeA, "frozen"),
    card("other-mode", scopeB, "session"),
    card("other-project", scopeOtherProject),
    card("other-connection", scopeOtherConnection),
    first,
    second,
  ];
  assert.deepEqual(
    sessionCards(cards, scopeA).map((item) => item.id),
    ["first", "second"],
  );
});

test("sessionCards compares every scope key, not metadata", () => {
  const sameKeys = card("same", {
    connection: "conn-a",
    projectID: "project-a",
    sessionID: "session-a",
    createdAt: 999,
    label: "different metadata",
  });
  assert.deepEqual(
    sessionCards([sameKeys], scopeA).map((item) => item.id),
    ["same"],
  );
  assert.deepEqual(sessionCards([sameKeys], scopeOtherProject), []);
  assert.deepEqual(sessionCards([sameKeys], scopeOtherConnection), []);
  assert.deepEqual(sessionCards([sameKeys], null), []);
});

test("sessionCards preserves creation order", () => {
  assert.deepEqual(
    sessionCards([first, second, third], scopeA).map((item) => item.id),
    ["first", "second", "third"],
  );
});

test("sessionCards tolerates non-array input and sparse cards", () => {
  assert.deepEqual(sessionCards(undefined, scopeA), []);
  assert.deepEqual(sessionCards(null, scopeA), []);
  assert.deepEqual(sessionCards("cards", scopeA), []);
  assert.deepEqual(
    sessionCards([null, first, undefined], scopeA).map((item) => item.id),
    ["first"],
  );
});

test("viewedSessionCard returns the viewed thread", () => {
  assert.equal(viewedSessionCard(list, scopeA, "second"), second);
  assert.equal(viewedSessionCard(list, scopeA, "first"), first);
});

test("viewedSessionCard falls back to the newest thread", () => {
  assert.equal(viewedSessionCard(list, scopeA, null), third);
  assert.equal(viewedSessionCard(list, scopeA, "stale"), third);
  assert.equal(viewedSessionCard(list, scopeA, ""), third);
  assert.equal(viewedSessionCard([], scopeA, "stale"), null);
  assert.equal(viewedSessionCard(list, scopeB, "second"), null);
});

test("viewedSessionCard ignores ids that match another scope", () => {
  const foreign = card("foreign", scopeB);
  assert.equal(viewedSessionCard([first, foreign], scopeA, "foreign"), first);
});

test("stepSessionCard moves older with +1 and newer with -1", () => {
  assert.equal(stepSessionCard(list, scopeA, "third", 1), second);
  assert.equal(stepSessionCard(list, scopeA, "second", 1), first);
  assert.equal(stepSessionCard(list, scopeA, "first", -1), second);
  assert.equal(stepSessionCard(list, scopeA, "second", -1), third);
});

test("stepSessionCard starts from the newest when the viewed id is stale", () => {
  assert.equal(stepSessionCard(list, scopeA, null, 1), second);
  assert.equal(stepSessionCard(list, scopeA, "stale", 1), second);
  assert.equal(stepSessionCard(list, scopeA, "stale", -1), null);
});

test("stepSessionCard is bounded at both ends", () => {
  assert.equal(stepSessionCard(list, scopeA, "first", 1), null);
  assert.equal(stepSessionCard(list, scopeA, "third", -1), null);
  assert.equal(stepSessionCard([first], scopeA, "first", 1), null);
  assert.equal(stepSessionCard([first], scopeA, "first", -1), null);
});

test("stepSessionCard returns null for an empty list", () => {
  assert.equal(stepSessionCard([], scopeA, "third", 1), null);
  assert.equal(stepSessionCard([], scopeA, "third", -1), null);
  assert.equal(stepSessionCard([card("other", scopeB)], scopeA, null, 1), null);
});

test("stepSessionCard rejects deltas other than exactly +1 or -1", () => {
  for (const delta of [0, 2, -2, 1.5, -1.5, "1", "-1", null, undefined, NaN, Infinity]) {
    assert.equal(stepSessionCard(list, scopeA, "second", delta), null);
  }
});
