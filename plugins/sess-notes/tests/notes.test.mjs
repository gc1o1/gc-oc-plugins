import { test } from "node:test";
import assert from "node:assert/strict";
import {
  NOTES_KEY,
  NOTE_LIMITS,
  displaySessionLabel,
  metadataWithNotes,
  noteBytes,
  noteEntryFromSession,
  notesFromSession,
  truncateTitle,
} from "../core/notes.js";

test("constants", () => {
  assert.equal(NOTES_KEY, "sessNotes");
  assert.equal(NOTE_LIMITS.bytes, 32768);
  assert.equal(NOTE_LIMITS.version, 1);
  assert.ok(Object.isFrozen(NOTE_LIMITS));
});

test("notesFromSession extracts text from session metadata", () => {
  const session = {
    id: "ses_1",
    title: "Fix the parser",
    metadata: {
      other: 1,
      [NOTES_KEY]: { version: 1, sessionID: "ses_1", text: "first\n  second ", updated: 123 },
    },
  };
  assert.equal(notesFromSession(session, "ses_1"), "first\n  second ");
  assert.deepEqual(noteEntryFromSession(session, "ses_1"), {
    version: 1,
    sessionID: "ses_1",
    text: "first\n  second ",
    updated: 123,
  });
});

test("notesFromSession accepts the V2 client wrapper", () => {
  const wrapped = {
    data: {
      id: "ses_1",
      metadata: { [NOTES_KEY]: { version: 1, sessionID: "ses_1", text: "wrapped", updated: 7 } },
    },
  };
  assert.equal(notesFromSession(wrapped, "ses_1"), "wrapped");
});

test("notes are bound to their session", () => {
  const session = {
    id: "ses_1",
    metadata: {
      [NOTES_KEY]: { version: 1, sessionID: "ses_1", text: "mine", updated: 1 },
    },
  };
  assert.equal(notesFromSession(session, "ses_2"), "");
  assert.equal(noteEntryFromSession(session, "ses_2"), null);
  assert.equal(notesFromSession(session), "");
  assert.equal(notesFromSession(session, ""), "");

  const unowned = {
    id: "ses_1",
    metadata: { [NOTES_KEY]: { version: 1, text: "inherited from a parent", updated: 1 } },
  };
  assert.equal(notesFromSession(unowned, "ses_1"), "");
  assert.equal(noteEntryFromSession(unowned, "ses_1"), null);

  const foreign = {
    id: "ses_child",
    metadata: {
      [NOTES_KEY]: { version: 1, sessionID: "ses_parent", text: "parent private note", updated: 1 },
    },
  };
  assert.equal(notesFromSession(foreign, "ses_child"), "");
  assert.equal(noteEntryFromSession(foreign, "ses_child"), null);
});

test("notesFromSession is safe for missing and invalid shapes", () => {
  assert.equal(notesFromSession(null, "ses_1"), "");
  assert.equal(notesFromSession(undefined, "ses_1"), "");
  assert.equal(notesFromSession({}, "ses_1"), "");
  assert.equal(notesFromSession({ metadata: null }, "ses_1"), "");
  assert.equal(notesFromSession({ metadata: [] }, "ses_1"), "");
  assert.equal(notesFromSession({ metadata: "nope" }, "ses_1"), "");
  assert.equal(notesFromSession({ metadata: { [NOTES_KEY]: null } }, "ses_1"), "");
  assert.equal(notesFromSession({ metadata: { [NOTES_KEY]: "text" } }, "ses_1"), "");
  assert.equal(notesFromSession({ metadata: { [NOTES_KEY]: { text: 42 } } }, "ses_1"), "");
  assert.equal(
    noteEntryFromSession({ metadata: { [NOTES_KEY]: { sessionID: "ses_1", text: "" } } }, "ses_1")?.text,
    "",
  );
});

test("metadataWithNotes adds version, sessionID, exact text and timestamp", () => {
  const before = {
    pinned: true,
    count: 0,
    nested: { a: 1 },
    [NOTES_KEY]: { sessionID: "ses_1", text: "old", updated: 1 },
  };
  const after = metadataWithNotes(before, "  hello\nworld\t", 1760000000000, "ses_1");
  assert.deepEqual(after, {
    pinned: true,
    count: 0,
    nested: { a: 1 },
    [NOTES_KEY]: {
      version: 1,
      sessionID: "ses_1",
      text: "  hello\nworld\t",
      updated: 1760000000000,
    },
  });
});

test("metadataWithNotes binds the entry to the session", () => {
  const after = metadataWithNotes({}, "note", 1, "ses_9");
  assert.equal(after[NOTES_KEY].sessionID, "ses_9");
  assert.equal(noteEntryFromSession({ metadata: after }, "ses_9")?.text, "note");
  assert.equal(noteEntryFromSession({ metadata: after }, "ses_8"), null);
});

test("metadataWithNotes preserves every unknown key including falsy values", () => {
  const before = { zero: 0, no: false, empty: "", nil: null, list: [1, 2] };
  const after = metadataWithNotes(before, "note", 5, "ses_1");
  assert.deepEqual(after, {
    zero: 0,
    no: false,
    empty: "",
    nil: null,
    list: [1, 2],
    [NOTES_KEY]: { version: 1, sessionID: "ses_1", text: "note", updated: 5 },
  });
});

test("empty and whitespace-only text removes the stored entry", () => {
  for (const value of ["", "   ", "\n\t \r\n"]) {
    const after = metadataWithNotes(
      { keep: "yes", [NOTES_KEY]: { version: 1, sessionID: "ses_1", text: "old", updated: 3 } },
      value,
      9,
      "ses_1",
    );
    assert.deepEqual(after, { keep: "yes" });
    assert.equal(NOTES_KEY in after, false);
  }
});

test("the stored entry is never an empty object", () => {
  const after = metadataWithNotes({}, " ", 1, "ses_1");
  assert.deepEqual(after, {});
  assert.equal(Object.keys(after).length, 0);
});

test("invalid or null metadata yields a fresh object", () => {
  for (const value of [null, undefined, "text", 7, [], false]) {
    assert.deepEqual(metadataWithNotes(value, "x", 2, "ses_1"), {
      [NOTES_KEY]: { version: 1, sessionID: "ses_1", text: "x", updated: 2 },
    });
  }
  assert.deepEqual(metadataWithNotes({ a: 1 }, "", 2, "ses_1"), { a: 1 });
});

test("metadataWithNotes never mutates the input or its nested entry", () => {
  const entry = { version: 1, sessionID: "ses_1", text: "old", updated: 3 };
  const before = { a: 1, [NOTES_KEY]: entry };
  const after = metadataWithNotes(before, "new", 4, "ses_1");
  assert.notEqual(after, before);
  assert.equal(before[NOTES_KEY], entry);
  assert.deepEqual(entry, { version: 1, sessionID: "ses_1", text: "old", updated: 3 });
  assert.equal(before[NOTES_KEY].text, "old");
  assert.equal(after[NOTES_KEY].text, "new");

  const removed = metadataWithNotes(before, "", 5, "ses_1");
  assert.notEqual(removed, before);
  assert.equal(NOTES_KEY in removed, false);
  assert.equal(notesFromSession({ metadata: before }, "ses_1"), "old");
});

test("the fallback timestamp is finite when now is not", () => {
  const after = metadataWithNotes({}, "x", Number.NaN, "ses_1");
  assert.ok(Number.isFinite(after[NOTES_KEY].updated));
  const negative = metadataWithNotes({}, "x", -1, "ses_1");
  assert.equal(negative[NOTES_KEY].updated, -1);
});

test("noteBytes counts UTF-8 bytes", () => {
  assert.equal(noteBytes(""), 0);
  assert.equal(noteBytes("abc"), 3);
  assert.equal(noteBytes("é"), 2);
  assert.equal(noteBytes("😀"), 4);
  assert.equal(noteBytes("a\nb"), 3);
  assert.equal(noteBytes(null), 0);
  assert.equal(noteBytes(42), 0);
  assert.equal(noteBytes("x".repeat(32768)), NOTE_LIMITS.bytes);
  assert.equal(noteBytes("x".repeat(32769)), NOTE_LIMITS.bytes + 1);
});

test("truncateTitle collapses display whitespace and clips", () => {
  assert.equal(truncateTitle("  a \n b  "), "a b");
  assert.equal(truncateTitle("", 10), "");
  assert.equal(truncateTitle(null, 10), "");
  assert.equal(truncateTitle("short", 10), "short");
  assert.equal(truncateTitle("abcdefghij", 5), "abcd…");
  assert.equal(truncateTitle("abcdefghij", 1), "…");
  assert.equal(truncateTitle("abcdefghij", 0), "abcdefghij");
});

test("displaySessionLabel prefers title, then id, then a generic label", () => {
  assert.equal(displaySessionLabel({ id: "ses_1", title: " Fix \n parser " }), "Fix parser");
  assert.equal(displaySessionLabel({ id: "ses_1" }), "ses_1");
  assert.equal(displaySessionLabel({}), "Session");
  assert.equal(displaySessionLabel(null), "Session");
  const wrapped = { data: { id: "ses_1", title: "Wrapped" } };
  assert.equal(displaySessionLabel(wrapped), "Wrapped");
  assert.equal(displaySessionLabel({ title: "abcdefghij" }, 5), "abcd…");
});
