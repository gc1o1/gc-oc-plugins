// Deleted-session tombstones.  The real forgetSession() body is sliced out of
// tui.js so these tests exercise the shipped code: one call must tombstone the
// id and purge every session-keyed store synchronously, so the switcher's
// immediate rebuild cannot resurrect the row from a lagging host cache.  The
// source-wiring assertions pin down where the helper is consulted (switcher
// merge, child rows, loader) and that deleteRow delegates to it.
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import { dropHistoryIDs, togglePinnedText } from "../shared.js"

const source = readFileSync(new URL("../tui.js", import.meta.url), "utf8")

function slice(from, to) {
  const start = source.indexOf(from)
  const end = source.indexOf(to, start + from.length)
  assert.ok(start >= 0, `missing slice start: ${from}`)
  assert.ok(end > start, `missing slice end: ${to}`)
  return source.slice(start, end)
}

const helperSource = slice("    // --- deleted-session tombstones", "\n    function searchEpoch(")
assert.ok(helperSource.includes("function forgetSession"), "helper slice is empty")
assert.ok(helperSource.includes("searchIndex.delete(id)"), "helper slice is truncated")

// Same read/write signal pair the sibling harnesses use; onSet reports the
// updater's identity result so no-op cases can be checked.
function signal(initial, onSet) {
  let value = initial
  return [
    () => value,
    (next) => {
      const prev = value
      value = typeof next === "function" ? next(prev) : next
      onSet?.(prev, value)
    },
  ]
}

function harness({
  pinned = ["gone", "keep"],
  alive = new Set(["gone", "keep"]),
  info = new Map([
    ["gone", { id: "gone", title: "Gone" }],
    ["keep", { id: "keep", title: "Keep" }],
  ]),
  children = new Map([
    ["gone", [{ id: "gone-child" }]],
    ["keep", [{ id: "gone" }, { id: "keep-child" }]],
  ]),
  history = { ids: ["gone", "keep"], cursor: 1 },
  fileText = JSON.stringify({ pinned: ["gone", "keep"] }),
} = {}) {
  const writes = { pins: [], visits: [], flagged: [], persisted: [], infoSame: [] }
  const pinnedSignal = signal([...pinned])
  // null means "liveness not verified yet" (the signal's undefined state).
  const aliveSignal = signal(alive === null ? undefined : alive)
  const infoSignal = signal(info, (prev, next) => writes.infoSame.push(next === prev))
  const childSignal = signal(children, (prev, next) => writes.childSame = next === prev)
  function store(initialValue, bucket) {
    let value = initialValue
    const read = () => value
    const update = (fn) => {
      const draft = { ...value }
      fn(draft)
      value = draft
      writes[bucket].push(draft)
      return Promise.resolve()
    }
    return [read, update]
  }
  const [visits, updateVisits] = store({ gone: 1, keep: 2 }, "visits")
  const [flagged, updateFlagged] = store({ gone: 1, keep: 2 }, "flagged")
  const sandbox = {
    pinnedIDs: pinnedSignal[0],
    setPinnedIDs: pinnedSignal[1],
    aliveIDs: aliveSignal[0],
    setAliveIDs: aliveSignal[1],
    sessionInfo: infoSignal[0],
    setSessionInfo: infoSignal[1],
    childSessions: childSignal[0],
    setChildSessions: childSignal[1],
    verifyKey: "keep",
    forgottenSessionIDs: new Set(),
    infoRefreshGeneration: new Map([["gone", 7], ["keep", 3]]),
    visits: visits(),
    updateVisits,
    updateFlagged,
    historyState: history,
    dropHistoryIDs,
    persistHistory: (next) => writes.persisted.push(next),
    searchIndex: new Map([["gone", { id: "gone" }], ["keep", { id: "keep" }]]),
    pinsFile: () => "/state/session.json",
    readFileSync: () => fileText,
    writeFileSync: (_file, text) => writes.pins.push(text),
    togglePinnedText,
  }
  const api = runInNewContext(
    `(() => {\n${helperSource}\nreturn { forgetSession, forgottenSessionIDs, verifyKey: () => verifyKey }\n})()`,
    sandbox,
  )
  return { api, sandbox, writes, pinnedSignal, aliveSignal, infoSignal, childSignal }
}

test("forgetSession tombstones an id and purges every session-keyed store", () => {
  const h = harness()
  h.api.forgetSession("gone")

  assert.equal(h.api.forgottenSessionIDs.has("gone"), true)
  assert.equal(h.api.verifyKey(), "", "the pin liveness key must be invalidated")
  assert.equal(h.sandbox.infoRefreshGeneration.has("gone"), false)
  assert.equal(h.sandbox.infoRefreshGeneration.get("keep"), 3)
  assert.deepEqual([...h.infoSignal[0]().keys()], ["keep"])
  assert.equal(h.writes.infoSame.at(-1), false, "present ids rebuild the map")
  assert.deepEqual([...h.aliveSignal[0]()], ["keep"])
  assert.deepEqual([...h.childSignal[0]().keys()], ["keep"])
  assert.deepEqual(
    h.childSignal[0]().get("keep").map((child) => child.id),
    ["keep-child"],
    "the deleted child is filtered from every parent",
  )
  assert.equal(h.writes.childSame, false)
  assert.deepEqual(h.pinnedSignal[0](), ["keep"])
  assert.equal(h.writes.pins.length, 1)
  assert.deepEqual(JSON.parse(h.writes.pins[0]).pinned, ["keep"])
  assert.deepEqual(h.writes.visits, [{ keep: 2 }])
  assert.deepEqual(h.writes.flagged, [{ keep: 2 }])
  assert.deepEqual(h.writes.persisted, [{ ids: ["keep"], cursor: 0 }])
  assert.equal(h.sandbox.searchIndex.has("gone"), false)
})

test("forgetSession ignores non-string and empty ids", () => {
  const h = harness()
  for (const id of [undefined, null, 42, "", {}]) h.api.forgetSession(id)

  assert.equal(h.api.forgottenSessionIDs.size, 0)
  assert.equal(h.api.verifyKey(), "keep")
  assert.equal(h.writes.pins.length, 0)
  assert.equal(h.writes.visits.length, 0)
  assert.equal(h.writes.flagged.length, 0)
  assert.equal(h.writes.persisted.length, 0)
  assert.equal(h.sandbox.searchIndex.size, 2)
})

test("forgetSession is a no-op for absent ids and keeps undefined alive as undefined", () => {
  const h = harness({
    pinned: [],
    alive: null,
    info: new Map(),
    children: new Map(),
    history: { ids: [], cursor: -1 },
  })
  const before = h.aliveSignal[0]()
  h.api.forgetSession("absent")

  assert.equal(h.api.forgottenSessionIDs.has("absent"), true)
  assert.equal(h.aliveSignal[0](), before)
  assert.equal(before, undefined)
  assert.equal(h.writes.infoSame.at(-1), true, "absent ids return the same map")
  assert.equal(h.writes.childSame, true, "nothing to change returns the same map")
  assert.equal(h.writes.pins.length, 0, "an unpinned id never touches the pins file")
  assert.equal(h.writes.persisted.length, 0, "absent history ids need no persist")
})

test("the switcher skips tombstoned sessions and child rows", () => {
  const merge = slice("const byID = new Map()", "// Warm children")
  assert.match(merge, /!forgottenSessionIDs\.has\(s\.id\)/)

  const children = slice("const childrenCache = childSessions()", "const childRows = buildChildSessionRows")
  assert.match(children, /\(childrenCache\.get\(r\.id\) \?\? \[\]\)\.filter\(/)
  assert.match(children, /!forgottenSessionIDs\.has\(child\?\.id\)/)
})

test("the child loader filters tombstones and keeps forgotten parents out", () => {
  const loader = slice("async function loadSubagents(parentIDs)", "function clearSubagentReload")
  assert.match(loader, /!forgottenSessionIDs\.has\(id\)/)
  assert.match(loader, /!forgottenSessionIDs\.has\(s\.id\)/)
  assert.match(loader, /if \(forgottenSessionIDs\.has\(parentID\)\) continue/)
})

test("deleteRow delegates cleanup to forgetSession before clearing the dialog", () => {
  const deleteRow = slice("const deleteRow = async (value) =>", "// alt+i copies")
  const forget = deleteRow.indexOf("forgetSession(id)")
  const clear = deleteRow.indexOf("context.ui.dialog.clear()")
  assert.ok(forget >= 0, "deleteRow must call forgetSession")
  assert.ok(clear > forget, "the purge must precede the dialog clear")
  assert.match(deleteRow, /await context\.client\.session\.remove/)
  assert.equal(deleteRow.includes("updateVisits"), false, "old inline visit cleanup is gone")
  assert.equal(deleteRow.includes("updateFlagged"), false, "old inline flag cleanup is gone")
  assert.equal(deleteRow.includes("togglePinnedText"), false, "old inline pin cleanup is gone")
  assert.equal(deleteRow.includes("dropHistoryIDs"), false, "old inline history cleanup is gone")
})

test("session.deleted purges synchronously instead of only scheduling a reload", () => {
  const deleted = slice('context.data.on("session.deleted"', "if (typeof context.data.listen")
  assert.match(deleted, /if \(id\) forgetSession\(id\)/)
  assert.match(deleted, /scheduleReload\(\)/)
  assert.match(deleted, /scheduleSubagentsReload\(\)/)
  assert.equal(deleted.includes("dropHistoryIDs"), false)
  assert.equal(deleted.includes('verifyKey = ""'), false)
})

test("the helper lives after the search index and the tombstone feeds the loader", () => {
  assert.ok(
    source.indexOf("function forgetSession(id)") > source.indexOf("const searchIndex = new Map()"),
    "forgetSession must be placed after searchIndex is initialized",
  )
  assert.ok(
    source.indexOf("const forgottenSessionIDs = new Set()") <
      source.indexOf("async function loadSubagents(parentIDs)"),
    "the tombstone must be declared inside the loader's slice",
  )
})
