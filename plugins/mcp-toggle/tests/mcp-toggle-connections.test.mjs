import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createConnectionTracker } from "../shared.js"

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

test("connection attempts publish immediately, reject duplicates, and clear on success", async () => {
  const snapshots = []
  const tracker = createConnectionTracker((snapshot) => snapshots.push(snapshot))
  const location = { directory: "/projects/a" }
  const pending = deferred()
  const first = tracker.run(location, "example", () => pending.promise)
  const id = tracker.key(location, "example")
  assert.equal(snapshots.at(-1).has(id), true)
  let called = false
  assert.equal(await tracker.run(location, "example", () => { called = true }), false)
  assert.equal(called, false)
  pending.resolve()
  assert.equal(await first, true)
  assert.equal(snapshots.at(-1).has(id), false)
})

test("attempts are scoped by location and server and clear independently on error", async () => {
  let snapshot
  const tracker = createConnectionTracker((value) => { snapshot = value })
  const a = { directory: "/projects/a" }, b = { directory: "/projects/b" }
  const one = deferred(), two = deferred(), three = deferred()
  const p1 = tracker.run(a, "example", () => one.promise)
  const p2 = tracker.run(b, "example", () => two.promise)
  const p3 = tracker.run(a, "other", () => three.promise)
  assert.equal(snapshot.size, 3)
  one.reject(new Error("failed"))
  await assert.rejects(p1, /failed/)
  assert.equal(snapshot.has(tracker.key(a, "example")), false)
  assert.equal(snapshot.size, 2)
  two.resolve(); three.resolve()
  await Promise.all([p2, p3])
  assert.equal(snapshot.size, 0)
})

test("both views and the bulk switch use shared pending feedback; config is last", async () => {
  const source = await readFile(new URL("../tui.js", import.meta.url), "utf8")
  assert.match(source, /connectionPending\(sessionLocation\(props\.session_id\), item\.name\)/)
  assert.match(source, /connectionPending\(sessionLocation\(sessionID\), row\.value\)/)
  assert.match(source, /state\.mcps\.some\(\(m\) => connectionPending\(sessionLocation\(sessionID\), m\.name\)\)/)
  assert.match(source, /h\("box", \{ flexGrow: 1, minWidth: 0 \}\),\s*h\(\s*"text",[\s\S]*?chipHandlers\("config", openOptions\)[\s\S]*?"config",/)
  assert.doesNotMatch(source, /chipHandlers\("opts"/)
})

test("sidebar MCP title is bold in the theme's default foreground", async () => {
  const source = await readFile(new URL("../tui.js", import.meta.url), "utf8")
  assert.match(source, /\{ fg: \(\) => theme\(\)\.text\.base \},\s*h\("b", \{\}, "MCP"\)/)
})
