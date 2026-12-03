// Loader for the opt-in subagent tree.  The real loader body is sliced out of
// tui.js so these tests exercise the shipped code: off costs zero RPCs, on
// fetches direct children per parent in chunks of six under a generation
// guard, per-parent errors are isolated, and the debounced reload coalesces.
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"

const source = readFileSync(new URL("../tui.js", import.meta.url), "utf8")
const loaderSource = source.slice(
  source.indexOf("    // Subagent (child-session) tree:"),
  source.indexOf("    function verifyPinned()"),
)
assert.ok(loaderSource.includes("async function loadSubagents"), "loader slice is empty")
assert.ok(loaderSource.includes("function toggleSubagents"), "loader slice is truncated")

const exported = [
  "loadSubagents",
  "clearSubagentReload",
  "scheduleSubagentsReload",
  "closeSubagents",
  "toggleSubagents",
  "subagentsOpen",
  "childSessions",
].join(", ")

// Same read/write signal pair the sidebar harness uses.
function signal(initial) {
  let value = initial
  return [
    () => value,
    (next) => {
      value = typeof next === "function" ? next(value) : next
    },
  ]
}

function harness({ parents = [], respond } = {}) {
  const state = { parents: [...parents] }
  const calls = []
  const timers = []
  const inFlight = { now: 0, max: 0 }
  const waiting = new Map()
  const context = {
    client: {
      session: {
        list: (args) => {
          calls.push(args)
          inFlight.now += 1
          inFlight.max = Math.max(inFlight.max, inFlight.now)
          if (respond) {
            return Promise.resolve()
              .then(() => respond(args))
              .finally(() => {
                inFlight.now -= 1
              })
          }
          return new Promise((resolve, reject) => {
            waiting.set(args.parentID, {
              resolve: (value) => {
                inFlight.now -= 1
                resolve(value)
              },
              reject: (error) => {
                inFlight.now -= 1
                reject(error)
              },
            })
          })
        },
      },
    },
  }
  const sandbox = {
    context,
    createSignal: signal,
    availablePinnedIDs: () => state.parents,
    dbg: () => {},
    // Recording timers: tests fire callbacks manually, never sleep.
    setTimeout: (fn, ms) => {
      const timer = { fn, ms, cleared: false }
      timers.push(timer)
      return timer
    },
    clearTimeout: (timer) => {
      if (timer) timer.cleared = true
    },
  }
  const api = runInNewContext(`(() => {\n${loaderSource}\nreturn { ${exported} }\n})()`, sandbox)
  return { api, state, calls, timers, inFlight, waiting }
}

// One tick also drains every microtask queued behind the loader's awaits.
const settle = () => new Promise((resolve) => setImmediate(resolve))
const child = (parentID, n = 1) => ({ id: `${parentID}-child-${n}`, parentID, title: `Child ${n}` })

test("subagent loader is inert until the tree is toggled on", async () => {
  const h = harness({
    parents: ["parent-1", "parent-2"],
    respond: (args) => ({ data: [child(args.parentID)] }),
  })
  assert.equal(h.api.subagentsOpen(), false)

  await h.api.loadSubagents(["parent-1", "parent-2"])
  h.api.scheduleSubagentsReload()
  assert.equal(h.calls.length, 0, "off: load must not call session.list")
  assert.equal(h.timers.length, 0, "off: schedule must not arm a timer")
  assert.equal(h.api.childSessions().size, 0)
})

test("toggling on lists each pinned parent once with the child query", async () => {
  const parents = ["parent-1", "parent-2"]
  const h = harness({
    parents,
    respond: (args) => ({ data: [child(args.parentID, 1), child(args.parentID, 2)] }),
  })
  h.api.toggleSubagents()
  await settle()

  assert.equal(h.api.subagentsOpen(), true)
  assert.equal(h.calls.length, parents.length)
  for (const call of h.calls) {
    assert.deepEqual(Object.keys(call).sort(), ["limit", "order", "parentID"])
    assert.equal(call.limit, 50)
    assert.equal(call.order, "desc")
  }
  assert.deepEqual(h.calls.map((call) => call.parentID).sort(), [...parents].sort())
  const cache = h.api.childSessions()
  assert.deepEqual([...cache.keys()].sort(), [...parents].sort())
  assert.deepEqual(Array.from(cache.get("parent-1"), (row) => row.id), [
    "parent-1-child-1",
    "parent-1-child-2",
  ])
})

test("the loader keeps at most six child queries in flight", async () => {
  const parents = Array.from({ length: 8 }, (_, i) => `parent-${i + 1}`)
  const h = harness({ parents })
  h.api.toggleSubagents()
  await settle()

  assert.equal(h.calls.length, 6, "only the first chunk starts")
  assert.equal(h.inFlight.now, 6)
  assert.ok(h.inFlight.max <= 6, `max in flight was ${h.inFlight.max}`)

  for (const call of h.calls) h.waiting.get(call.parentID).resolve({ data: [child(call.parentID)] })
  await settle()
  assert.equal(h.calls.length, 8, "the second chunk starts after the first settles")
  assert.ok(h.inFlight.max <= 6, `max in flight was ${h.inFlight.max}`)

  for (const call of h.calls) h.waiting.get(call.parentID).resolve({ data: [child(call.parentID)] })
  await settle()
  assert.equal(h.api.childSessions().size, 8)
  assert.ok(h.inFlight.max <= 6, `max in flight was ${h.inFlight.max}`)
})

test("one parent's rejection does not block the others", async () => {
  const parents = ["parent-ok-1", "parent-bad", "parent-ok-2"]
  const h = harness({
    respond: (args) => {
      if (args.parentID === "parent-bad") throw new Error("boom")
      return { data: [child(args.parentID)] }
    },
  })
  // Turn the tree on without a load, so the awaited call below is the one
  // under test and its promise can be observed directly.
  h.api.toggleSubagents()
  await settle()
  h.state.parents = parents
  await h.api.loadSubagents(parents)
  await settle()

  const cache = h.api.childSessions()
  assert.deepEqual([...cache.keys()].sort(), ["parent-ok-1", "parent-ok-2"])
  assert.equal(cache.has("parent-bad"), false)
  assert.equal(h.calls.length, 3)
})

test("closing mid-flight discards late replies and clears the cache", async () => {
  const h = harness({ parents: ["parent-1", "parent-2"] })
  h.api.toggleSubagents()
  await settle()
  assert.equal(h.calls.length, 2)

  h.api.closeSubagents()
  assert.equal(h.api.subagentsOpen(), false)
  for (const call of h.calls) h.waiting.get(call.parentID).resolve({ data: [child(call.parentID)] })
  await settle()

  assert.equal(h.api.childSessions().size, 0, "late replies must not repopulate the cache")
  assert.equal(h.api.subagentsOpen(), false)
  await h.api.loadSubagents(["parent-1"])
  assert.equal(h.calls.length, 2, "loads stay inert after close")
})

test("debounced reload coalesces and dies with the tree", async () => {
  const parents = ["parent-1", "parent-2"]
  const h = harness({
    parents,
    respond: (args) => ({ data: [child(args.parentID)] }),
  })
  h.api.toggleSubagents()
  await settle()
  const initial = h.calls.length
  assert.equal(initial, 2)

  h.api.scheduleSubagentsReload()
  h.api.scheduleSubagentsReload()
  assert.equal(h.timers.length, 1, "the second schedule reuses the pending timer")
  assert.equal(h.timers[0].ms, 300)
  h.timers[0].fn()
  await settle()
  assert.equal(h.calls.length, initial + parents.length, "exactly one reload round")

  h.api.scheduleSubagentsReload()
  assert.equal(h.timers.length, 2)
  const stale = h.timers[1]
  h.api.closeSubagents()
  assert.equal(stale.cleared, true)
  // Simulate a callback that fired just before the clear: the off gate must
  // still keep it from issuing any RPC.
  stale.fn()
  await settle()
  assert.equal(h.calls.length, initial + parents.length)
  assert.equal(h.api.childSessions().size, 0)
})
