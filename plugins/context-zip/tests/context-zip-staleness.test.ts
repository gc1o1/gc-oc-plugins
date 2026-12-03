import { test } from "node:test"
import assert from "node:assert/strict"
import { findSupersessions, liveSupersessions, readEvents, type Supersession, type CallRecord } from "../src/core/staleness.ts"

let seq = 0
function call(over: Partial<CallRecord>): CallRecord {
  seq += 1
  return {
    callID: `c${seq}`,
    tool: "read",
    input: {},
    status: "completed",
    output: "file content",
    error: undefined,
    callIndex: seq,
    resultIndex: seq,
    ...over,
  }
}

function read(input: Record<string, unknown>, index: number, over: Partial<CallRecord> = {}): CallRecord {
  return call({ tool: "read", input: { path: "src/a.ts", ...input }, callIndex: index, resultIndex: index, ...over })
}

function mutate(tool: string, path: string, index: number): CallRecord {
  return call({ tool, input: { path, filePath: path }, callIndex: index, resultIndex: index, output: "ok" })
}

function one(stale: Supersession[]): Supersession {
  assert.equal(stale.length, 1, `expected exactly one stale read, got ${stale.length}`)
  return stale[0]
}

function byIndex(stale: Supersession[], rawIndex: number): Supersession {
  const hit = stale.find((read) => read.rawIndex === rawIndex)
  assert.ok(hit, `expected a stale read at index ${rawIndex}`)
  return hit
}

test("a later mutation supersedes an earlier read of the same path", () => {
  const stale = findSupersessions([read({ path: "src/a.ts" }, 0), mutate("edit", "src/a.ts", 1)])
  assert.equal(one(stale).reason, "edited")
  assert.equal(one(stale).supersededAt, 1)
})

test("mutations before the read never count", () => {
  const stale = findSupersessions([mutate("write", "src/a.ts", 0), read({ path: "src/a.ts" }, 1)])
  assert.equal(stale.length, 0)
})

test("different paths never interact", () => {
  const stale = findSupersessions([read({ path: "src/a.ts" }, 0), mutate("edit", "src/b.ts", 1)])
  assert.equal(stale.length, 0)
})

test("one unlimited later read covers an earlier ranged read", () => {
  const stale = findSupersessions([read({ path: "src/a.ts", offset: 1, limit: 10 }, 0), read({ path: "src/a.ts" }, 1)])
  assert.equal(one(stale).reason, "covered")
  assert.equal(one(stale).supersededAt, 1)
})

test("a partial non-covering re-read does not supersede", () => {
  const stale = findSupersessions([
    read({ path: "src/a.ts", offset: 1, limit: 10 }, 0),
    read({ path: "src/a.ts", offset: 5, limit: 3 }, 1),
  ])
  assert.equal(stale.length, 0)
})

test("several later reads whose union covers the range supersede it", () => {
  const stale = findSupersessions([
    read({ path: "src/a.ts", offset: 1, limit: 10 }, 0),
    read({ path: "src/a.ts", offset: 1, limit: 5 }, 1),
    read({ path: "src/a.ts", offset: 6, limit: 5 }, 2),
  ])
  assert.equal(one(stale).reason, "covered")
  assert.equal(one(stale).supersededAt, 2)
})

test("an identical later read is a snapshot supersession", () => {
  const stale = findSupersessions([
    read({ path: "src/a.ts", offset: 20, limit: 30 }, 0),
    read({ path: "src/a.ts", offset: 20, limit: 30 }, 1),
  ])
  assert.equal(one(stale).reason, "repeated")
  assert.equal(one(stale).supersededAt, 1)
})

test("the earliest superseding event wins", () => {
  // Coverage completes at index 6, the mutation lands at 10: reread wins.
  const stale = findSupersessions([
    read({ path: "src/a.ts", offset: 1, limit: 10 }, 0),
    read({ path: "src/a.ts", offset: 1, limit: 5 }, 3),
    read({ path: "src/a.ts", offset: 6, limit: 5 }, 6),
    mutate("multiedit", "src/a.ts", 10),
  ])
  assert.equal(byIndex(stale, 0).reason, "covered")
  assert.equal(byIndex(stale, 0).supersededAt, 6)

  // Mutation at 5 beats coverage completing at 6: modified wins.
  const stale2 = findSupersessions([
    read({ path: "src/a.ts", offset: 1, limit: 10 }, 0),
    mutate("patch", "src/a.ts", 5),
    read({ path: "src/a.ts", offset: 1, limit: 10 }, 6),
  ])
  assert.equal(byIndex(stale2, 0).reason, "edited")
  assert.equal(byIndex(stale2, 0).supersededAt, 5)
})

test("an unlimited earlier read is only covered by another unlimited read", () => {
  const covered = findSupersessions([read({ path: "src/a.ts" }, 0), read({ path: "src/a.ts" }, 1)])
  assert.equal(one(covered).reason, "repeated")

  const notCovered = findSupersessions([
    read({ path: "src/a.ts" }, 0),
    read({ path: "src/a.ts", offset: 1, limit: 500 }, 1),
  ])
  assert.equal(notCovered.length, 0)
})

test("patch-style inputs extract paths from patch text", () => {
  const records: CallRecord[] = [
    read({ path: "src/a.ts" }, 0),
    call({
      tool: "apply_patch",
      input: { patchText: "*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch" },
      callIndex: 1,
      resultIndex: 1,
    }),
  ]
  assert.equal(one(findSupersessions(records)).reason, "edited")
})

test("offset without limit starts at the offset and reaches the end", () => {
  const events = readEvents([read({ path: "src/a.ts", offset: 50 }, 0)])
  assert.deepEqual(events.map((e) => [e.start, e.end]), [[50, Infinity]])
})

test("liveSupersessions drops absorbed and archived calls", () => {
  const stale = findSupersessions([read({ path: "src/a.ts" }, 0), mutate("edit", "src/a.ts", 1)])
  const callID = stale[0].callID
  assert.equal(liveSupersessions(stale, { absorbedCallIds: new Set([callID]) }).length, 0)
  assert.equal(liveSupersessions(stale, { archivedCallIds: new Set([callID]) }).length, 0)
  assert.equal(liveSupersessions(stale, {}).length, 1)
})
