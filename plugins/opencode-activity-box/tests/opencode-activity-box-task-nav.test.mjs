import { test } from "node:test"
import assert from "node:assert/strict"

import {
  NAV_ANCHOR_COMMAND,
  NAV_NEXT_COMMAND,
  NAV_PREVIOUS_COMMAND,
  planNav,
  taskPosition,
} from "../src/task-nav.mjs"

// Literal turn entries: planNav only reads turn + hasText. `hasText` is what
// taskTurns derives (mirroring the host's ya() candidate filter: user
// messages with non-empty text are the only prompts the host can stop at).
const t = (turn, hasText = true) => ({ turn, prompt: `p${turn}`, time: null, hasText })
const list = (...entries) => entries
const S = "ses_a"

test("command ids are the host's session-view navigation commands", () => {
  assert.equal(NAV_ANCHOR_COMMAND, "session.messages_last_user")
  assert.equal(NAV_PREVIOUS_COMMAND, "session.message.user.previous")
  assert.equal(NAV_NEXT_COMMAND, "session.message.user.next")
})

test("planNav falls back to the plain native jump with no turn data", () => {
  assert.deepEqual(planNav([], S, { sessionID: S, turn: 0 }, -1), {
    fallback: true,
    state: { sessionID: S, turn: 0 },
  })
  assert.equal(planNav(undefined, S, null, 1).fallback, true)
})

test("follow mode: previous pins the second-newest task and walks to it", () => {
  const turns = list(t(1), t(2), t(3))
  const plan = planNav(turns, S, { sessionID: S, turn: 0 }, -1)
  assert.equal(plan.fallback, false)
  assert.equal(plan.target.turn, 2)
  assert.equal(plan.follow, false)
  assert.deepEqual(plan.state, { sessionID: S, turn: 2 })
  assert.equal(plan.resync, false)
  // Anchor at the last prompt (task 3), one previous step lands on task 2.
  assert.equal(plan.back, 1)
})

test("follow mode next is out of bounds: resync onto the latest task", () => {
  const turns = list(t(1), t(2), t(3))
  const plan = planNav(turns, S, { sessionID: S, turn: 0 }, 1)
  assert.equal(plan.resync, true)
  assert.equal(plan.target.turn, 3)
  assert.equal(plan.follow, true)
  assert.deepEqual(plan.state, { sessionID: S, turn: 0 })
  assert.equal(plan.back, 0)
})

test("pinned stepping stays in bounds in both directions", () => {
  const turns = list(t(1), t(2), t(3), t(4))
  const prev = planNav(turns, S, { sessionID: S, turn: 2 }, -1)
  assert.equal(prev.target.turn, 1)
  assert.equal(prev.back, 3)
  assert.deepEqual(prev.state, { sessionID: S, turn: 1 })
  const next = planNav(turns, S, { sessionID: S, turn: 2 }, 1)
  assert.equal(next.target.turn, 3)
  assert.equal(next.back, 1)
  assert.deepEqual(next.state, { sessionID: S, turn: 3 })
})

test("landing on the latest task engages follow mode", () => {
  const turns = list(t(1), t(2), t(3))
  const plan = planNav(turns, S, { sessionID: S, turn: 2 }, 1)
  assert.equal(plan.target.turn, 3)
  assert.equal(plan.follow, true)
  assert.deepEqual(plan.state, { sessionID: S, turn: 0 })
})

test("a press off either bound resyncs instead of being swallowed", () => {
  const turns = list(t(1), t(2), t(3))
  const atOldest = planNav(turns, S, { sessionID: S, turn: 1 }, -1)
  assert.equal(atOldest.resync, true)
  assert.equal(atOldest.target.turn, 1)
  // Still walks: the conversation snaps back onto task 1's prompt.
  assert.equal(atOldest.back, 2)
  const atLatest = planNav(turns, S, { sessionID: S, turn: 0 }, 1)
  assert.equal(atLatest.resync, true)
  assert.equal(atLatest.target.turn, 3)
})

test("the walk counts only prompts the host can stop at", () => {
  // Task 2 has no text: the host's ya() never stops there, so the walk from
  // the last prompt (task 3) to task 1 is ONE step (3 -> 1 straight).
  const turns = list(t(1), t(2, false), t(3))
  const plan = planNav(turns, S, { sessionID: S, turn: 0 }, -1)
  assert.equal(plan.target.turn, 2)
  assert.equal(plan.back, 1)
  // Targeting the textless task itself anchors at the closest stoppable
  // prompt at or before it (task 1) — same walk.
  const direct = planNav(turns, S, { sessionID: S, turn: 1 }, 1)
  assert.equal(direct.target.turn, 2)
  assert.equal(direct.back, 1)
  // A textless LAST task: the anchor (session.messages_last_user) is already
  // the previous stoppable prompt, so stepping onto task 2 costs 0 steps.
  const tail = list(t(1), t(2), t(3, false))
  const backTo2 = planNav(tail, S, { sessionID: S, turn: 0 }, -1)
  assert.equal(backTo2.target.turn, 2)
  assert.equal(backTo2.back, 0)
})

test("a session with no stoppable prompt reports a null walk", () => {
  const turns = list(t(1, false), t(2, false))
  const plan = planNav(turns, S, { sessionID: S, turn: 0 }, -1)
  assert.equal(plan.target.turn, 1)
  assert.equal(plan.back, null)
})

test("a pin from another session falls back to follow-latest", () => {
  const turns = list(t(1), t(2), t(3))
  const plan = planNav(turns, S, { sessionID: "ses_b", turn: 2 }, -1)
  // Treated as follow mode: previous starts from the newest task.
  assert.equal(plan.target.turn, 2)
  assert.deepEqual(plan.state, { sessionID: S, turn: 2 })
})

test("a pin naming a turn this session lacks falls back to follow-latest", () => {
  const turns = list(t(4), t(5), t(6))
  const plan = planNav(turns, S, { sessionID: S, turn: 2 }, -1)
  assert.equal(plan.target.turn, 5)
  assert.deepEqual(plan.state, { sessionID: S, turn: 5 })
})

test("the walk always anchors at the host's last prompt", () => {
  // Whatever the target, back counts gaps from the LAST stoppable prompt —
  // session.messages_last_user is the anchor every walk starts from.
  const turns = list(t(1), t(2), t(3), t(4), t(5))
  assert.equal(planNav(turns, S, { sessionID: S, turn: 4 }, -1).back, 2)
  assert.equal(planNav(turns, S, { sessionID: S, turn: 2 }, -1).back, 4)
  assert.equal(planNav(turns, S, { sessionID: S, turn: 4 }, 1).back, 0)
})

test("taskPosition numbers the shown task out of the session's tasks", () => {
  const turns = list(t(1), t(2), t(3), t(4), t(5))
  assert.deepEqual(taskPosition(turns, 1), { task: 1, total: 5 })
  assert.deepEqual(taskPosition(turns, 3), { task: 3, total: 5 })
  assert.deepEqual(taskPosition(turns, 5), { task: 5, total: 5 })
})

test("taskPosition counts tasks without recorded activity too", () => {
  // taskTurns includes every prompt so paging crosses them all — they are
  // tasks for the n/m count as well.
  const turns = list(t(1), t(2, false), t(3))
  assert.deepEqual(taskPosition(turns, 2), { task: 2, total: 3 })
})

test("taskPosition reports 0 for a turn the session does not have", () => {
  const turns = list(t(1), t(2), t(3))
  assert.deepEqual(taskPosition(turns, 4), { task: 0, total: 3 })
  assert.deepEqual(taskPosition(turns, 0), { task: 0, total: 3 })
  assert.deepEqual(taskPosition(undefined, 1), { task: 0, total: 0 })
  assert.deepEqual(taskPosition([], 0), { task: 0, total: 0 })
})
