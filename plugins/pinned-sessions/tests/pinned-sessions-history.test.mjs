import test from "node:test"
import assert from "node:assert/strict"
import {
  HISTORY_CAP,
  dropHistoryIDs,
  historyCommands,
  normalizeHistory,
  pushHistory,
  stepHistory,
} from "../shared.js"

const walk = (...ids) => ids.reduce((history, id) => pushHistory(history, id), { ids: [], cursor: -1 })

test("pushHistory appends visits and moves the cursor to the end", () => {
  const history = walk("a", "b", "c")
  assert.deepEqual(history, { ids: ["a", "b", "c"], cursor: 2 })
})

test("pushHistory drops the forward tail after stepping back", () => {
  const back = stepHistory(walk("a", "b", "c"), -1)
  const history = pushHistory({ ids: back.ids, cursor: back.cursor }, "d")
  assert.deepEqual(history, { ids: ["a", "b", "d"], cursor: 2 })
  assert.equal(stepHistory(history, 1).id, undefined)
})

test("pushHistory never keeps duplicate ids", () => {
  assert.deepEqual(pushHistory(walk("a", "b"), "a"), { ids: ["b", "a"], cursor: 1 })
  assert.deepEqual(pushHistory(walk("a", "b"), "b"), { ids: ["a", "b"], cursor: 1 })
})

test("stepHistory walks back and forward and clamps at both ends", () => {
  const history = walk("a", "b", "c")
  const back = stepHistory(history, -1)
  assert.equal(back.id, "b")
  assert.equal(back.cursor, 1)
  const older = stepHistory(back, -1)
  assert.equal(older.id, "a")
  assert.equal(older.cursor, 0)
  const edge = stepHistory(older, -1)
  assert.equal(edge.id, undefined)
  assert.equal(edge.cursor, 0)
  const forward = stepHistory(older, 1)
  assert.equal(forward.id, "b")
  assert.equal(forward.cursor, 1)
  const newest = stepHistory(forward, 1)
  assert.equal(newest.id, "c")
  assert.equal(newest.cursor, 2)
  assert.equal(stepHistory(newest, 1).id, undefined)
})

test("stepHistory skips vanished sessions without moving the cursor past live ones", () => {
  const history = walk("a", "b", "c")
  const step = stepHistory(history, -1, new Set(["b"]))
  assert.equal(step.id, "a")
  assert.equal(step.cursor, 0)
})

test("dropHistoryIDs keeps the cursor on the same session when it survives", () => {
  const history = walk("a", "b", "c", "d")
  const back = stepHistory(history, -1)
  const pruned = dropHistoryIDs({ ids: back.ids, cursor: back.cursor }, new Set(["a"]))
  assert.deepEqual(pruned, { ids: ["b", "c", "d"], cursor: 1 })
  assert.equal(pruned.ids[pruned.cursor], "c")
})

test("dropHistoryIDs falls back to the neighbouring entry when the target is removed", () => {
  const history = walk("a", "b", "c")
  const pruned = dropHistoryIDs(history, new Set(["c"]))
  assert.deepEqual(pruned, { ids: ["a", "b"], cursor: 1 })
  assert.deepEqual(dropHistoryIDs(history, new Set(["a", "b", "c"])), { ids: [], cursor: -1 })
})

test("normalizeHistory repairs corrupt storage and caps the list", () => {
  assert.deepEqual(normalizeHistory(undefined), { ids: [], cursor: -1 })
  assert.deepEqual(normalizeHistory({ ids: ["a", "", 3, "b"], cursor: 9 }), { ids: ["a", "b"], cursor: 1 })
  assert.deepEqual(normalizeHistory({ ids: ["a", "b"], cursor: -5 }), { ids: ["a", "b"], cursor: 0 })
  const many = Array.from({ length: HISTORY_CAP + 5 }, (_, i) => `s${i}`)
  const capped = normalizeHistory({ ids: many, cursor: many.length - 1 })
  assert.equal(capped.ids.length, HISTORY_CAP)
  assert.equal(capped.ids[0], "s5")
  assert.equal(capped.cursor, HISTORY_CAP - 1)
  assert.deepEqual(pushHistory({ ids: many, cursor: many.length - 1 }, "x").ids.length, HISTORY_CAP)
})

test("historyCommands binds alt+left/right and steps in both directions", () => {
  const calls = []
  const commands = historyCommands((delta) => calls.push(delta))
  assert.deepEqual(commands.map((command) => [command.id, command.bind]), [
    ["session.visited.previous", "alt+left"],
    ["session.visited.next", "alt+right"],
  ])
  commands[0].run()
  commands[1].run()
  assert.deepEqual(calls, [-1, 1])
})
