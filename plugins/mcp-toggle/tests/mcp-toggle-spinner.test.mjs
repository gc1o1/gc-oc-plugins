// Regression for the decision spinner's reactive wake-up. The sidebar memo
// reads the 700ms dwell via createDecisionClock.isDeciding(), and in the TUI it
// only re-runs when spinFrame() or its epoch signal changes. When a deadline
// expired while the frame was already 0 (the pipe glyph), no frame value
// changed, so the memo was never invalidated and the pipe stayed on screen.
// These tests drive the real clock from ../shared.js with a fake time source and
// model the memo by re-evaluating only when the clock reports an invalidation.
import test from "node:test"
import assert from "node:assert/strict"
import { DECISION_DWELL_MS, GLYPHS, createDecisionClock } from "../shared.js"

// A tiny stand-in for the sidebar: the memo starts/ends with the returned
// `changed`/`wake` notifications, exactly as spinFrame()/spinEpoch() would
// invalidate a solid-js memo.
function sidebarHarness(dwellMs = DECISION_DWELL_MS) {
  let time = 0
  const clock = createDecisionClock({ dwellMs, now: () => time })
  let visible = false
  let evaluations = 0
  function invalidate() {
    evaluations += 1
    visible = clock.isDeciding("session-a")
  }
  return {
    mark(sessionID, value) {
      if (clock.markDeciding(sessionID, value)) invalidate()
    },
    tick() {
      const result = clock.tick()
      if (result.changed || result.wake) invalidate()
      return result
    },
    setTime(value) {
      time = value
    },
    visible: () => visible,
    evaluations: () => evaluations,
    frame: () => clock.currentFrame(),
    isDeciding: (sessionID) => clock.isDeciding(sessionID),
    feedbackActive: () => clock.feedbackActive(),
  }
}

test("a decision is visible immediately, before any frame tick", () => {
  const h = sidebarHarness()
  h.mark("session-a", true)
  assert.equal(h.visible(), true)
  assert.equal(h.frame(), 0, "frame 0 is the pipe glyph")
  assert.equal(GLYPHS.spin[0], "|")
})

test("dwell expiry on frame 0 wakes the memo instead of leaving the pipe", () => {
  const h = sidebarHarness()
  h.mark("session-a", true)
  // Four active ticks cycle the frame back to 0 while the dwell is running.
  for (const at of [0, 100, 200, 300]) {
    h.setTime(at)
    assert.equal(h.tick().changed, true)
    assert.equal(h.visible(), true)
  }
  assert.equal(h.frame(), 0)
  // The decision finishes, but its 700ms dwell keeps the pipe visible.
  h.mark("session-a", false)
  assert.equal(h.visible(), true)
  h.setTime(700)
  const expired = h.tick()
  assert.equal(expired.active, false, "the 700ms deadline has passed")
  assert.equal(expired.changed, false, "the frame was already parked at 0")
  assert.equal(expired.wake, true, "frame-0 expiry must still invalidate the memo")
  assert.equal(h.visible(), false, "the pipe must disappear with the decision")
  assert.equal(h.isDeciding("session-a"), false)
  assert.equal(h.evaluations(), 7, "start + four frames + finish + expiry invalidation")
})

test("idle ticks after expiry are quiescent (no per-tick invalidation)", () => {
  const h = sidebarHarness()
  h.mark("session-a", true)
  for (const at of [0, 100, 200, 300]) {
    h.setTime(at)
    h.tick()
  }
  h.mark("session-a", false)
  h.setTime(700)
  h.tick()
  const settled = h.evaluations()
  for (const at of [800, 900, 1000, 1100]) {
    h.setTime(at)
    const idle = h.tick()
    assert.equal(idle.active, false)
    assert.equal(idle.changed, false)
    assert.equal(idle.wake, false)
  }
  assert.equal(h.evaluations(), settled, "idle ticks must not re-render")
})

test("the dwell boundary is exactly 700ms", () => {
  let time = 0
  const clock = createDecisionClock({ now: () => time })
  assert.equal(clock.markDeciding("session-a", true), true)
  assert.equal(clock.markDeciding("session-a", false), true)
  time = 699
  assert.equal(clock.isDeciding("session-a"), true)
  assert.equal(clock.feedbackActive(), true)
  time = 700
  assert.equal(clock.isDeciding("session-a"), false, "deadline is exclusive")
  assert.equal(clock.feedbackActive(), false)
})

test("an ongoing decision extends the dwell; repeated observations do not churn", () => {
  let time = 0
  const clock = createDecisionClock({ now: () => time })
  assert.equal(clock.markDeciding("session-a", true), true)
  // The 330ms live sync re-observes the same true state: no memo invalidation,
  // but the deadline moves to the latest observation.
  time = 300
  assert.equal(clock.markDeciding("session-a", true), false)
  assert.equal(clock.markDeciding("session-a", false), true)
  time = 999
  assert.equal(clock.isDeciding("session-a"), true)
  time = 1000
  assert.equal(clock.isDeciding("session-a"), false)
})

test("repeated decisions expire and re-arm independently", () => {
  let time = 0
  const clock = createDecisionClock({ now: () => time })
  assert.equal(clock.markDeciding("session-a", true), true)
  time = 100
  assert.equal(clock.markDeciding("session-a", true), false, "same state, no churn")
  assert.equal(clock.markDeciding("session-a", false), true)
  time = 799
  assert.equal(clock.isDeciding("session-a"), true, "dwell survives the end")
  time = 800
  assert.equal(clock.isDeciding("session-a"), false)
  const firstExpiry = clock.tick()
  assert.equal(firstExpiry.wake, true, "first frame-0 expiry must notify")
  // A later decision starts immediately and expires on its own deadline.
  time = 900
  assert.equal(clock.markDeciding("session-a", true), true)
  assert.equal(clock.isDeciding("session-a"), true)
  time = 1000
  assert.equal(clock.markDeciding("session-a", false), true)
  time = 1599
  assert.equal(clock.isDeciding("session-a"), true)
  time = 1600
  assert.equal(clock.isDeciding("session-a"), false)
  const secondExpiry = clock.tick()
  assert.equal(secondExpiry.wake, true, "second frame-0 expiry must notify again")
})

test("distinct sessions keep independent dwell windows", () => {
  let time = 0
  const clock = createDecisionClock({ now: () => time })
  clock.markDeciding("session-a", true)
  assert.equal(clock.markDeciding("session-a", false), true)
  time = 100
  clock.markDeciding("session-b", true)
  time = 700
  assert.equal(clock.isDeciding("session-a"), false)
  assert.equal(clock.isDeciding("session-b"), true)
  assert.equal(clock.markDeciding("session-b", false), true)
  assert.equal(clock.feedbackActive(), true)
  const first = clock.tick()
  assert.equal(first.active, true)
  assert.equal(first.changed, true, "the shared frame advances, refreshing both memos")
  time = 800
  assert.equal(clock.isDeciding("session-b"), false)
  const second = clock.tick()
  assert.ok(second.changed || second.wake, "the last session's expiry must notify")
  assert.equal(clock.feedbackActive(), false)
})
