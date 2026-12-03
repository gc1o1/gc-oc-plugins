import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildNearbyPacket,
  buildPickedPacket,
  comparePackets,
} from "../core/packet.js";
import { compareSummary, diffRows, selectionsFromPacket } from "../core/compare.js";

const BASE = 1_700_000_000_000;
const SCOPE = { connection: "test-connection", projectID: "project", sessionID: "session" };
const at = (index) => BASE + index * 1_000;

function picked(selections) {
  return buildPickedPacket({ selections, scope: SCOPE, now: BASE });
}

function normal(sourceKey, text, { role = "user", messageID = sourceKey.split(":")[0], partID = null, created = BASE } = {}) {
  return { sourceKey, text, role, messageID, partID, created };
}

function user(id, text, index) {
  return { id, type: "user", text, time: { created: at(index) } };
}

function assistant(id, text, index) {
  return {
    id,
    type: "assistant",
    content: [{ type: "text", text }],
    time: { created: at(index), completed: at(index) + 500 },
  };
}

test("selectionsFromPacket keeps packet order and copies every field", () => {
  const packet = picked([
    normal("m1:user", "alpha", { created: at(0) }),
    normal("m2:p0", "beta", { role: "assistant", partID: "0", created: at(1) }),
  ]);
  const selections = selectionsFromPacket(packet);

  assert.deepEqual(selections, [
    {
      text: "alpha",
      sourceKey: "m1:user",
      messageID: "m1",
      partID: null,
      role: "user",
      created: at(0),
    },
    {
      text: "beta",
      sourceKey: "m2:p0",
      messageID: "m2",
      partID: "0",
      role: "assistant",
      created: at(1),
    },
  ]);
  assert.notStrictEqual(selections[0], packet.excerpts[0]);
  assert.notStrictEqual(selections[1], packet.excerpts[1]);
});

test("selectionsFromPacket is copy-isolated from the frozen packet", () => {
  const packet = picked([normal("m1:user", "alpha")]);
  const first = selectionsFromPacket(packet);
  first[0].text = "mutated";
  first[0].sourceKey = "changed";
  first[0].messageID = "changed";

  assert.equal(packet.excerpts[0].text, "alpha");
  assert.equal(packet.excerpts[0].sourceKey, "m1:user");
  assert.equal(packet.excerpts[0].messageID, "m1");
  assert.deepEqual(selectionsFromPacket(packet), [
    {
      text: "alpha",
      sourceKey: "m1:user",
      messageID: "m1",
      partID: null,
      role: "user",
      created: BASE,
    },
  ]);
});

test("selectionsFromPacket exposes local keys without inventing them", () => {
  const packet = picked([
    { localKey: "paste-1", text: "pasted text", role: "user" },
    normal("m1:user", "parent text"),
  ]);
  const [local, parent] = selectionsFromPacket(packet);

  assert.equal(local.sourceKey, "local:paste-1");
  assert.equal(local.localKey, "paste-1");
  assert.equal(local.messageID, null);
  assert.equal(local.partID, null);
  assert.equal(local.role, "user");
  assert.equal(local.text, "pasted text");

  assert.equal(parent.sourceKey, "m1:user");
  assert.equal(Object.hasOwn(parent, "localKey"), false);
});

test("selectionsFromPacket round-trips a nearby packet in chronological order", () => {
  const packet = buildNearbyPacket({
    messages: [assistant("a1", "second", 1), user("u1", "first", 0)],
    scope: SCOPE,
    now: BASE,
  });
  const selections = selectionsFromPacket(packet);
  assert.deepEqual(
    selections.map((selection) => [selection.sourceKey, selection.role, selection.text]),
    [
      ["u1:user", "user", "first"],
      ["a1:p0", "assistant", "second"],
    ],
  );
});

test("selectionsFromPacket tolerates missing or malformed packets", () => {
  assert.deepEqual(selectionsFromPacket(null), []);
  assert.deepEqual(selectionsFromPacket({}), []);
  assert.deepEqual(
    selectionsFromPacket({ excerpts: [null, 42, { sourceKey: "m1:user", text: 7 }] }),
    [
      {
        text: "",
        sourceKey: "m1:user",
        messageID: null,
        partID: null,
        role: "user",
        created: null,
      },
    ],
  );
});

test("compareSummary counts a real packet diff", () => {
  const before = picked([
    normal("s1:user", "alpha"),
    normal("s2:user", "beta"),
    normal("s3:user", "gamma"),
  ]);
  const after = picked([
    normal("s1:user", "alpha"),
    normal("s3:user", "gamma edited"),
    normal("s4:user", "delta"),
  ]);
  const summary = compareSummary(comparePackets(before, after));

  assert.deepEqual(summary, {
    added: 1,
    removed: 1,
    edited: 1,
    unchanged: 1,
    empty: false,
    text: "+1 added · -1 removed · ~1 edited · 1 unchanged",
  });
});

test("compareSummary omits zero categories except unchanged", () => {
  const before = picked([normal("s1:user", "alpha"), normal("s2:user", "beta")]);
  const after = picked([normal("s1:user", "alpha"), normal("s3:user", "delta")]);
  const summary = compareSummary(comparePackets(before, after));
  assert.equal(summary.added, 1);
  assert.equal(summary.removed, 1);
  assert.equal(summary.edited, 0);
  assert.equal(summary.unchanged, 1);
  assert.equal(summary.text, "+1 added · -1 removed · 1 unchanged");

  const onlyAdded = compareSummary({ added: [1, 2], unchanged: [3] });
  assert.equal(onlyAdded.text, "+2 added · 1 unchanged");
});

test("compareSummary reports an empty diff and clamps bad counts", () => {
  const same = picked([normal("s1:user", "alpha")]);
  const empty = compareSummary(comparePackets(same, same));
  assert.deepEqual(empty, {
    added: 0,
    removed: 0,
    edited: 0,
    unchanged: 1,
    empty: false,
    text: "1 unchanged",
  });

  const nothing = compareSummary(comparePackets(picked([]), picked([])));
  assert.deepEqual(nothing, {
    added: 0,
    removed: 0,
    edited: 0,
    unchanged: 0,
    empty: true,
    text: "No change in excerpts.",
  });

  const clamped = compareSummary({ added: -2, removed: 3, edited: null, unchanged: 1 });
  assert.deepEqual(clamped, {
    added: 0,
    removed: 3,
    edited: 0,
    unchanged: 1,
    empty: false,
    text: "-3 removed · 1 unchanged",
  });

  const missing = compareSummary({ added: 1 });
  assert.equal(missing.text, "+1 added · 0 unchanged");
  assert.equal(missing.empty, false);
});

test("diffRows orders added, removed, edited with labels and one-line text", () => {
  const before = picked([
    normal("s1:user", "alpha"),
    normal("s2:user", "beta"),
    normal("s3:user", "gamma"),
  ]);
  const after = picked([
    normal("s1:user", "alpha"),
    normal("s3:user", "gamma edited"),
    normal("s4:user", "delta"),
  ]);
  const { rows, remaining } = diffRows(comparePackets(before, after));

  assert.deepEqual(rows, [
    { kind: "added", label: "[3]", text: "delta" },
    { kind: "removed", label: "[2]", text: "beta" },
    { kind: "edited", label: "[2]", text: "gamma edited" },
  ]);
  assert.equal(remaining, 0);
});

test("diffRows caps the list at 12 and reports the remainder", () => {
  const added = Array.from({ length: 10 }, (_, index) => ({
    afterLabel: `[${index + 1}]`,
    text: `added ${index}`,
  }));
  const removed = Array.from({ length: 5 }, (_, index) => ({
    beforeLabel: `[${index + 1}]`,
    text: `removed ${index}`,
  }));
  const { rows, remaining } = diffRows({ added, removed, edited: [], unchanged: [] });

  assert.equal(rows.length, 12);
  assert.equal(remaining, 3);
  assert.deepEqual(rows.slice(0, 10).map((row) => row.kind), Array(10).fill("added"));
  assert.deepEqual(rows.slice(10).map((row) => row.kind), ["removed", "removed"]);
  assert.equal(rows[0].label, "[1]");
  assert.equal(rows[10].label, "[1]");
  assert.equal(diffRows(null).remaining, 0);
  assert.deepEqual(diffRows(null).rows, []);
});
