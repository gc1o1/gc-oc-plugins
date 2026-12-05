import assert from "node:assert/strict"
import { test } from "node:test"
import { activityOf, compactPath, deleteCandidates, fetchAllSessions, matchRows, relativeAge, selectCandidates } from "../shared.js"

test("listing handles wrapped and unwrapped pages, dedupes and stops on repeated cursor", async () => {
  const a = { id: "a" }
  const b = { id: "b" }
  const requests = []
  const pages = [
    { data: { data: [a], cursor: { next: "page-2" } } },
    { data: [a, b], cursor: { next: "page-2" } },
  ]
  const client = { session: { list: async (args) => { requests.push(args); return pages.shift() } } }
  assert.deepEqual(await fetchAllSessions(client), [a, b])
  assert.deepEqual(requests, [{ limit: 100, order: "desc" }, { limit: 100, cursor: "page-2" }])
  assert.deepEqual(await fetchAllSessions({ session: { list: () => [a] } }), [a])
})

test("listing follows the next cursor on an empty page and stops on a terminal empty page", async () => {
  const parent = { id: "a" }
  const child = { id: "b", parentID: "a" }
  const cursors = []
  const pages = [
    { data: [parent], cursor: { next: "2" } },
    { data: [], cursor: { next: "3" } },
    { data: [child], cursor: { next: "4" } },
    { data: [] },
  ]
  const client = { session: { list: ({ cursor }) => { cursors.push(cursor); return pages.shift() } } }
  assert.deepEqual(await fetchAllSessions(client, { requireComplete: true }), [parent, child])
  assert.deepEqual(cursors, [undefined, "2", "3", "4"])
})

test("listing rejects errors instead of returning a partial family", async () => {
  for (const response of [{ error: "unavailable" }, undefined, { data: {} }]) {
    await assert.rejects(fetchAllSessions({ session: { list: () => response } }), /session list/i)
  }
})

test("listing has a hard page limit and destructive runs reject loops and truncation", async () => {
  let count = 0
  const client = { session: { list: () => ({ data: [{ id: "a" }], cursor: { next: String(++count) } }) } }
  assert.deepEqual(await fetchAllSessions(client), [{ id: "a" }])
  assert.equal(count, 1000)
  await assert.rejects(fetchAllSessions(client, { requireComplete: true }), /paginating/)
  const loop = { session: { list: ({ cursor }) => ({ data: cursor ? [] : [{ id: "a" }], cursor: { next: "same" } }) } }
  await assert.rejects(fetchAllSessions(loop, { requireComplete: true }), /paginating/)
})

test("activity uses the latest valid updated/viewed time and ignores invalid values", () => {
  assert.equal(activityOf({ time: { updated: 3, viewed: 4 } }), 4)
  assert.equal(activityOf({ time: { updated: 5, viewed: 4 } }), 5)
  assert.equal(activityOf({ time: { updated: Infinity, viewed: 4 } }), 4)
  assert.equal(activityOf({ time: { updated: 5, viewed: "8" } }), 5)
  assert.equal(activityOf({ time: { updated: -5, viewed: 0 } }), null)
  assert.equal(activityOf({}), null)
})

const day = 86400_000
const now = 100 * day
const cutoff = now - 30 * day
const row = (id, updated, parentID) => ({ id, parentID, title: `Title ${id}`, location: { directory: "/example" }, time: { updated } })

test("only old top-level families are selected, sorted by latest family activity", () => {
  const sessions = [
    row("family", cutoff - 10), row("child", cutoff - 1, "family"),
    row("oldest", cutoff - 20), row("early-child", cutoff - 100, "oldest"),
    row("recent-child", cutoff - 100), row("active", cutoff + 9, "recent-child"),
    row("boundary", cutoff), row("boundary-family", cutoff - 20), row("boundary-child", cutoff, "boundary-family"),
    row("unknown-parent"), row("unknown-family", cutoff - 5), row("unknown-child", null, "unknown-family"),
    row("orphan", cutoff - 1000, "missing"),
  ]
  sessions.find(({ id }) => id === "family").time.viewed = cutoff - 4
  assert.deepEqual(selectCandidates({ sessions, protectedIDs: new Set(), now, days: 30 }), {
    cutoff, skipped: 5, oldest: cutoff - 20, newest: cutoff - 1,
    candidates: [
      { id: "oldest", title: "Title oldest", directory: "/example", activity: cutoff - 20, updated: cutoff - 20, viewed: null },
      { id: "family", title: "Title family", directory: "/example", activity: cutoff - 1, updated: cutoff - 10, viewed: cutoff - 4 },
    ],
  })
})

test("relative age handles unknown, same-day, elapsed and future timestamps", () => {
  for (const unknown of [null, undefined, 0, -1, Infinity]) assert.equal(relativeAge(unknown, now), "never")
  assert.equal(relativeAge(now - day + 1, now), "today")
  assert.equal(relativeAge(now - day, now), "1d ago")
  assert.equal(relativeAge(now - 30 * day, now), "30d ago")
  assert.equal(relativeAge(now + day, now), "today")
})

test("compact paths preserve both ends and use a dash for missing workspaces", () => {
  assert.equal(compactPath("/example"), "/example")
  assert.equal(compactPath(undefined), "-")
  assert.equal(compactPath("/alpha/long/folder", 12), "/alph...lder")
  assert.equal(compactPath("/example", 4), "/...")
})

test("match rows keep scan ordering and format the root title, workspace and times", () => {
  const candidates = [
    { id: "old", title: "First\r\n\n session", directory: "/example", viewed: null, updated: now - 60 * day },
    { id: "new", title: "X".repeat(80), viewed: now - 31 * day, updated: now - 32 * day },
  ]
  assert.deepEqual(matchRows(candidates, now), [
    { title: "First session", workspace: "/example", visited: "never", modified: "60d ago" },
    { title: `${"X".repeat(57)}...`, workspace: "-", visited: "31d ago", modified: "32d ago" },
  ])
})

test("every protected ID excludes its full family, including nested descendants", () => {
  for (const member of ["pinned-parent", "pinned-child", "tabbed", "current", "busy"]) {
    const root = member === "pinned-parent" ? member : "root"
    const sessions = [row(root, 1), row("child", 2, root)]
    if (member !== root) sessions.push(row(member, 3, member === "busy" ? "child" : root))
    assert.deepEqual(selectCandidates({ sessions, protectedIDs: new Set([member]), now, days: 30 }), {
      cutoff, candidates: [], skipped: 1, oldest: null, newest: null,
    }, member)
  }
})

test("sequential removal continues after rejection and SDK error responses", async () => {
  const calls = []
  const progress = []
  let active = 0
  const result = await deleteCandidates({
    candidates: ["a", "b", "c", "d", "e"].map((id) => ({ id })),
    async remove(args) {
      calls.push(args)
      assert.equal(active++, 0)
      await Promise.resolve()
      active--
      if (args.sessionID === "b") throw new Error("Rejected")
      if (args.sessionID === "c") return { error: { message: "SDK error" } }
      if (args.sessionID === "d") return { data: false }
      return { data: true }
    },
    onProgress: (...args) => progress.push(args),
  })
  assert.deepEqual(calls, ["a", "b", "c", "d", "e"].map((sessionID) => ({ sessionID })))
  assert.deepEqual(result, {
    deleted: ["a", "e"],
    failed: [
      { id: "b", error: "Rejected" }, { id: "c", error: "SDK error" },
      { id: "d", error: "Session removal was not acknowledged." },
    ],
  })
  assert.deepEqual(progress, [[1, 5], [2, 5], [3, 5], [4, 5], [5, 5]])
})

test("SDK removal accepts an empty resolve and rejects explicit failure responses", async () => {
  const results = new Map([
    ["empty", {}],
    ["error", { error: { message: "Rejected by SDK" } }],
    ["false", false],
    ["not-ok", { response: { ok: false } }],
  ])
  assert.deepEqual(await deleteCandidates({
    candidates: [...results.keys()].map((id) => ({ id })),
    remove: async ({ sessionID }) => results.get(sessionID),
  }), {
    deleted: ["empty"],
    failed: [
      { id: "error", error: "Rejected by SDK" },
      { id: "false", error: "Session removal was not acknowledged." },
      { id: "not-ok", error: "Session removal was not acknowledged." },
    ],
  })
})
