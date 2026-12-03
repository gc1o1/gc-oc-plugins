import test from "node:test"
import assert from "node:assert/strict"
import { togglePinnedText } from "../shared.js"
import {
  GLYPHS,
  VISITS_CAP,
  buildSessionRows,
  compareSessionRows,
  eventNameFromEvent,
  findRepoRoot,
  footerInfo,
  hasUnseenResults,
  homeRelative,
  isSessionGoneError,
  markerFor,
  matchesQuery,
  midTruncate,
  parsePinned,
  pinsFile,
  pinnedSlotID,
  pinnedTargetIndex,
  pruneGoneSessionKeys,
  readPinned,
  recordVisit,
  relTime,
  repoLabel,
  rowTitle,
  rowUnseen,
  sessionIDFromEvent,
  sessionInfoFromEvent,
  stateDir,
  unseenPokeTime,
  unwrapSession,
} from "../shared.js"

test("stateDir prefers XDG_STATE_HOME", () => {
  assert.equal(stateDir({ XDG_STATE_HOME: "/x/state" }), "/x/state/opencode")
})

test("stateDir mirrors the wrapper mapping from OPENCODE_DATA_DIR", () => {
  assert.equal(stateDir({ OPENCODE_DATA_DIR: "/data" }), "/data/.local/state/opencode")
})

test("pinsFile sits in the state dir", () => {
  assert.equal(pinsFile({ XDG_STATE_HOME: "/x/state" }), "/x/state/opencode/session.json")
})

test("parsePinned keeps string ids in pin order", () => {
  const text = JSON.stringify({ pinned: ["ses_a", "ses_b"] })
  assert.deepEqual(parsePinned(text), ["ses_a", "ses_b"])
})

test("parsePinned drops non-strings and survives garbage", () => {
  assert.deepEqual(parsePinned(JSON.stringify({ pinned: ["ses_a", 7, null, "ses_b"] })), ["ses_a", "ses_b"])
  assert.deepEqual(parsePinned(JSON.stringify({ pinned_slots: { 1: "ses_a" } })), [])
  assert.deepEqual(parsePinned(JSON.stringify({ pinned: "ses_a" })), [])
  assert.deepEqual(parsePinned("not json"), [])
  assert.deepEqual(parsePinned(""), [])
})

test("readPinned returns [] for a missing file", () => {
  assert.deepEqual(readPinned("/nonexistent/opencode/session.json"), [])
})

test("pinnedTargetIndex moves and wraps through pin order", () => {
  const ids = ["ses_a", "ses_b", "ses_c"]
  assert.equal(pinnedTargetIndex(ids, "ses_b", -1), 0)
  assert.equal(pinnedTargetIndex(ids, "ses_b", 1), 2)
  assert.equal(pinnedTargetIndex(ids, "ses_a", -1), 2) // wraps to last
  assert.equal(pinnedTargetIndex(ids, "ses_c", 1), 0) // wraps to first
})

test("pinnedTargetIndex starts at the ends when off-list, -1 when empty", () => {
  const ids = ["ses_a", "ses_b", "ses_c"]
  assert.equal(pinnedTargetIndex(ids, "ses_z", -1), 0) // prev -> first pinned
  assert.equal(pinnedTargetIndex(ids, "ses_z", 1), 2) // next -> last pinned
  assert.equal(pinnedTargetIndex([], "ses_a", 1), -1)
})

test("pinnedSlotID maps 1-based slots onto the alive pin order", () => {
  const ids = ["ses_a", "ses_b", "ses_c"]
  assert.equal(pinnedSlotID(ids, 1), "ses_a")
  assert.equal(pinnedSlotID(ids, 2), "ses_b")
  assert.equal(pinnedSlotID(ids, 3), "ses_c")
  assert.equal(pinnedSlotID(ids, "2"), "ses_b", "numeric strings tolerated")
})

test("pinnedSlotID returns undefined for out-of-range or invalid slots", () => {
  const ids = ["ses_a", "ses_b"]
  assert.equal(pinnedSlotID(ids, 0), undefined)
  assert.equal(pinnedSlotID(ids, 3), undefined)
  assert.equal(pinnedSlotID(ids, -1), undefined)
  assert.equal(pinnedSlotID([], 1), undefined)
  assert.equal(pinnedSlotID(ids, "x"), undefined)
})

test("togglePinnedText appends new pins at the end and removes them again", () => {
  const start = JSON.stringify({ pinned: ["ses_a"] })
  const pinnedOnce = togglePinnedText(start, "ses_b")
  assert.deepEqual(JSON.parse(pinnedOnce).pinned, ["ses_a", "ses_b"])
  const pinnedTwice = togglePinnedText(pinnedOnce, "ses_b")
  assert.deepEqual(JSON.parse(pinnedTwice).pinned, ["ses_a"])
})

test("togglePinnedText preserves other keys and survives garbage input", () => {
  const text = togglePinnedText("not json", "ses_x")
  assert.deepEqual(JSON.parse(text).pinned, ["ses_x"])
  const doc = togglePinnedText(
    JSON.stringify({ pinned: ["ses_a"], pinned_slots: { 1: "ses_a" } }),
    "ses_b",
  )
  const parsed = JSON.parse(doc)
  assert.deepEqual(parsed.pinned_slots, { 1: "ses_a" })
  assert.deepEqual(parsed.pinned, ["ses_a", "ses_b"])
})

test("unwrapSession tolerates wrapped and bare session shapes", () => {
  assert.equal(unwrapSession({ data: { id: "ses_a", title: "t" } }).title, "t")
  assert.equal(unwrapSession({ id: "ses_a", title: "t" }).title, "t")
  assert.equal(unwrapSession(undefined), undefined)
})

test("recordVisit stamps an id and keeps existing stamps", () => {
  const next = recordVisit({ ses_a: 1 }, "ses_b", 10)
  assert.deepEqual(next, { ses_a: 1, ses_b: 10 })
})

test("recordVisit prunes the oldest stamps beyond the cap", () => {
  let visits = {}
  for (let i = 0; i < VISITS_CAP; i++) visits = recordVisit(visits, `ses_${i}`, i + 1)
  assert.equal(Object.keys(visits).length, VISITS_CAP)
  visits = recordVisit(visits, "ses_new", 9999)
  assert.equal(Object.keys(visits).length, VISITS_CAP)
  assert.ok(visits.ses_new)
  assert.ok(visits.ses_0 === undefined, "oldest stamp dropped")
})

test("isSessionGoneError is true only for provably-gone probes", () => {
  assert.equal(isSessionGoneError({ status: 404 }), true)
  assert.equal(isSessionGoneError(new Error("Session not found")), true)
  assert.equal(isSessionGoneError({ message: "no such session ses_a" }), true)
  assert.equal(isSessionGoneError({ status: 500, message: "Internal error" }), false)
  assert.equal(isSessionGoneError(new Error("socket hang up")), false)
  assert.equal(isSessionGoneError(undefined), false)
})

test("pruneGoneSessionKeys drops gone ids from both stores", () => {
  const out = pruneGoneSessionKeys(
    { visits: { ses_a: 1, ses_gone: 2 }, flagged: { ses_gone: 3, ses_b: 4 } },
    ["ses_gone"],
  )
  assert.deepEqual(out.visits, { ses_a: 1 })
  assert.deepEqual(out.flagged, { ses_b: 4 })
})

test("pruneGoneSessionKeys keeps live and uncertain ids and never mutates its inputs", () => {
  const visits = { ses_a: 1, ses_b: 2 }
  const flagged = { ses_a: 3 }
  const out = pruneGoneSessionKeys({ visits, flagged }, new Set())
  assert.deepEqual(out.visits, { ses_a: 1, ses_b: 2 })
  assert.deepEqual(out.flagged, { ses_a: 3 })
  assert.deepEqual(visits, { ses_a: 1, ses_b: 2 })
  assert.deepEqual(flagged, { ses_a: 3 })
})

test("markerFor follows native gutter precedence", () => {
  assert.equal(markerFor({ attention: true, question: true, running: true }), "!")
  assert.equal(markerFor({ question: true, running: true }), "?")
  assert.equal(markerFor({ running: true }), ">")
  assert.equal(markerFor({ inTab: true }), "#")
  assert.equal(markerFor({}), "")
  assert.equal(markerFor(), "")
})

test("hasUnseenResults mirrors the native tabs-bar unread predicate", () => {
  assert.equal(hasUnseenResults({ time: { idle: 200, viewed: 100 } }), true)
  assert.equal(hasUnseenResults({ time: { idle: 200 } }), true) // never viewed
  assert.equal(hasUnseenResults({ time: { idle: 200, viewed: 200 } }), false)
  assert.equal(hasUnseenResults({ time: { idle: 100, viewed: 200 } }), false)
  assert.equal(hasUnseenResults({ time: { viewed: 200 } }), false) // never idle
  assert.equal(hasUnseenResults({ time: {} }), false)
  assert.equal(hasUnseenResults({}), false)
  assert.equal(hasUnseenResults(undefined), false)
})

test("buildSessionRows carries the unseen bullet without changing order", () => {
  const rows = buildSessionRows(
    [
      { id: "a", title: "A", time: { updated: 1, idle: 2, viewed: 1 } },
      { id: "b", title: "B", time: { updated: 3, idle: 3, viewed: 3 } },
      { id: "c", title: "C", time: { updated: 2 } },
    ],
    { flags: new Map([["c", { unseen: true }]]) },
  )
  const byID = Object.fromEntries(rows.map((r) => [r.id, r]))
  assert.equal(byID.a.unseen, true) // from session times
  assert.equal(byID.b.unseen, false)
  assert.equal(byID.c.unseen, true) // caller-provided flag
  // Unseen never reorders rows: marked first, then visit recency (= updated
  // here, no visits recorded).
  assert.deepEqual(rows.map((r) => r.id), ["b", "c", "a"])
})

test("compareSessionRows puts marked rows first, then newest visits", () => {
  const rows = [
    { marked: false, visited: 100, updated: 0 },
    { marked: true, visited: 1, updated: 0 },
    { marked: false, visited: 50, updated: 0 },
    { marked: true, visited: 2, updated: 0 },
  ]
  assert.deepEqual(rows.toSorted(compareSessionRows), [
    { marked: true, visited: 2, updated: 0 },
    { marked: true, visited: 1, updated: 0 },
    { marked: false, visited: 100, updated: 0 },
    { marked: false, visited: 50, updated: 0 },
  ])
})

test("compareSessionRows tie-breaks on time.updated", () => {
  const a = { marked: false, visited: 5, updated: 1 }
  const b = { marked: false, visited: 5, updated: 2 }
  assert.equal(compareSessionRows(a, b) > 0, true)
})

test("buildSessionRows marks, orders, and falls back to time.updated", () => {
  const sessions = [
    { id: "ses_plain", title: "Plain", time: { updated: 100 }, location: { directory: "/w" } },
    { id: "ses_old", title: "Old", time: { updated: 50 }, location: { directory: "/w" } },
    { id: "ses_new", title: "New", time: { updated: 200 }, location: { directory: "/w" } },
    { id: "ses_q", title: "Question", time: { updated: 300 }, location: { directory: "/w" } },
  ]
  const flags = new Map([["ses_q", { question: true }]])
  const rows = buildSessionRows(sessions, { visits: { ses_old: 999 }, flags })
  assert.deepEqual(
    rows.map((r) => r.id),
    ["ses_q", "ses_old", "ses_new", "ses_plain"],
  )
  assert.equal(rows[0].marker, "?")
  assert.equal(rows[1].visited, 999, "tracked visit wins over time.updated")
  assert.equal(rows[2].visited, 200, "untracked falls back to time.updated")
  assert.equal(rows[1].marked, false)
})

test("buildSessionRows search text covers title, directory, and id", () => {
  const rows = buildSessionRows([
    { id: "ses_zzz", title: "Fix Parser", time: { updated: 1 }, location: { directory: "/home/u/projects" } },
  ])
  assert.ok(matchesQuery(rows[0].searchText, "parser"))
  assert.ok(matchesQuery(rows[0].searchText, "/home/u"))
  assert.ok(matchesQuery(rows[0].searchText, "ses_zzz"))
})

test("matchesQuery matches case-insensitively and empty matches all", () => {
  assert.ok(matchesQuery("hello world", "WORLD"))
  assert.ok(matchesQuery("hello world", ""))
  assert.ok(matchesQuery("hello world", "   "))
  assert.ok(!matchesQuery("hello world", "xyz"))
  assert.ok(matchesQuery(null, ""), "null search text is fine")
})

test("relTime renders compact ages", () => {
  const now = 100 * 60000
  assert.equal(relTime(now, now), "now")
  assert.equal(relTime(now, now - 42 * 60000), "42m")
  assert.equal(relTime(now, now - 5 * 3600000), "5h")
  assert.equal(relTime(now, now - 3 * 86400000), "3d")
  assert.equal(relTime(now, now - 60 * 86400000), "2mo")
  assert.equal(relTime(now, now - 400 * 86400000), "1y")
})

test("homeRelative abbreviates paths under home", () => {
  assert.equal(homeRelative("/home/u", "/home/u"), "~")
  assert.equal(homeRelative("/home/u/projects/x", "/home/u"), "~/projects/x")
  assert.equal(homeRelative("/etc", "/home/u"), "/etc")
  assert.equal(homeRelative("", "/home/u"), "")
  assert.equal(homeRelative("/home/user2", "/home/u"), "/home/user2", "no false prefix match")
})

test("midTruncate keeps the head and tail of long labels", () => {
  assert.equal(midTruncate("proj/py", 20), "proj/py")
  assert.equal(midTruncate("proj/py", 7), "proj/py")
  assert.equal(midTruncate("projects/app/src/plugins/pinned-sessions", 18), "projects...essions")
  assert.equal(midTruncate("abcdef", 1), ".")
  assert.equal(midTruncate("abcdef", 2), "..")
  assert.equal(midTruncate("abcdef", 3), "...")
  assert.equal(midTruncate("abcdef", 4), "a...", "no tail: slice(-0) would echo the string")
  assert.equal(midTruncate("abcdef", 5), "a...f")
  assert.equal(midTruncate("abcdef", 0), "")
})

test("findRepoRoot walks up to the nearest git root", () => {
  const roots = new Set(["/work/projects", "/work/projects/app/worktree"])
  const isRepoRoot = (dir) => roots.has(dir)
  assert.equal(findRepoRoot("/work/projects/app/src", isRepoRoot), "/work/projects")
  assert.equal(findRepoRoot("/work/projects", isRepoRoot), "/work/projects")
  assert.equal(findRepoRoot("/work/projects/app/worktree/sub", isRepoRoot), "/work/projects/app/worktree")
  assert.equal(findRepoRoot("/elsewhere/deep", isRepoRoot), null)
  assert.equal(findRepoRoot("", isRepoRoot), null)
})

test("repoLabel names the repository and the path inside it", () => {
  assert.equal(repoLabel("/work/projects", "/work/projects", 20), "projects")
  assert.equal(repoLabel("/work/projects", "/work/projects/py", 20), "projects/py")
  assert.equal(repoLabel(null, "/work/projects/py", 20), "")
  const long = repoLabel("/work/projects", "/work/projects/app/src/plugins/pinned-sessions")
  assert.equal(long.length, 20)
  assert.ok(long.startsWith("projects/"))
  assert.ok(long.includes("..."))
  assert.ok(long.endsWith("sessions"))
})

test("footerInfo renders a fixed-width visit/update/repo grid", () => {
  const now = 1_700_000_000_000
  // Ages right-align in 4 columns ("v 5m"), the repository left-aligns in
  // REPO_W (18); two spaces between fields.  Every row is exactly 30 wide so
  // the column starts line up in the dialog.
  assert.equal(
    footerInfo(now, now - 5 * 60000, now - 2 * 3600000, true, "proj/py"),
    "v 5m  u 2h  proj/py" + " ".repeat(11),
  )
  assert.equal(
    footerInfo(now, now, now - 3 * 86400000, false, "proj"),
    "v  -  u 3d  proj" + " ".repeat(14),
  )
  assert.equal(footerInfo(now, now - 60000, 0, true, ""), "v 1m  u  -  " + " ".repeat(18))
  assert.equal(footerInfo(now, 0, 0, false, "proj"), "v  -  u  -  proj" + " ".repeat(14))
  assert.equal(footerInfo(now, 0, 0, false, ""), "v  -  u  -  " + " ".repeat(18))
  // Long repositories middle-truncate inside their column, width unchanged.
  const wide = footerInfo(now, 0, 0, false, "projects/app/src/plugins/pinned-sessions")
  assert.equal(wide.length, 30)
  assert.ok(wide.includes("..."))
})

test("rowUnseen ORs the manual flag with the native predicate", () => {
  const seen = { time: { idle: 20, viewed: 30 } }
  const unseenNative = { time: { idle: 30, viewed: 20 } }
  assert.equal(rowUnseen(false, seen), false)
  assert.equal(rowUnseen(false, unseenNative), true)
  assert.equal(rowUnseen(true, seen), true)
  assert.equal(rowUnseen(true, undefined), true)
  assert.equal(rowUnseen(undefined, undefined), false)
})

test("unseenPokeTime marks on by dropping viewed and forging idle when missing", () => {
  const poked = unseenPokeTime({ idle: 200, viewed: 100 }, true)
  assert.equal("viewed" in poked, false, "never-viewed shape: unread without a comparison")
  assert.equal(poked.idle, 200, "idle kept verbatim (it may be a DateTime object)")
  const forged = unseenPokeTime({ viewed: 100 }, true)
  assert.equal("viewed" in forged, false)
  assert.equal(typeof forged.idle, "number", "the predicate needs a defined idle")
  assert.ok(forged.idle > 0)
  assert.equal(unseenPokeTime(undefined, true).viewed, undefined)
})

test("unseenPokeTime marks off by stamping viewed = idle verbatim", () => {
  const idle = { iso: "DateTime-like" }
  const cleared = unseenPokeTime({ idle, viewed: 1 }, false)
  assert.equal(cleared.viewed, idle, "identical values make idle > viewed false for any type")
  assert.equal(cleared.idle, idle)
  assert.equal(typeof unseenPokeTime({}, false).viewed, "number")
})

test("rowTitle keeps every title on the same column", () => {
  assert.equal(rowTitle(false, "", "A"), "      A")
  assert.equal(rowTitle(true, "", "A"), `${GLYPHS.unread}     A`)
  assert.equal(rowTitle(false, "!", "A"), "  !   A")
  assert.equal(rowTitle(true, ">", "A"), `${GLYPHS.unread} >   A`)
  assert.equal(rowTitle(false, "", "A", true), "    F A")
  assert.equal(rowTitle(true, "!", "A", true), `${GLYPHS.unread} ! F A`)
  // Bullet cell + separator + 2-column marker field + 2-column pin field:
  // titles always start at index 6, and a pinned row shows F at index 4.
  for (const pinned of [false, true]) {
    for (const [unseen, marker] of [[false, ""], [true, ""], [false, "?"], [true, "!"]]) {
      assert.equal(rowTitle(unseen, marker, "Title", pinned).slice(6), "Title")
      assert.equal(rowTitle(unseen, marker, "Title", pinned)[4], pinned ? "F" : " ")
    }
  }
})

test("session update event helpers find wrapped session info and id", () => {
  const info = { id: "ses_a", title: "Renamed", time: {} }
  const event = { id: "evt_wrong", type: "session.updated", data: { sessionID: "ses_a", info } }
  assert.equal(sessionInfoFromEvent(event), info)
  assert.equal(sessionIDFromEvent(event, info), "ses_a")
})

test("session update event helpers handle sync envelopes and avoid event ids", () => {
  const info = { id: "ses_b", title: "New title", time: {} }
  const event = {
    id: "evt_wrong",
    type: "sync",
    syncEvent: { type: "session.updated.1", data: { sessionID: "ses_b", info } },
  }
  assert.equal(sessionInfoFromEvent(event), info)
  assert.equal(sessionIDFromEvent(event, info), "ses_b")
  assert.equal(sessionIDFromEvent({ id: "evt_only" }), undefined)
  assert.equal(eventNameFromEvent({ syncEvent: { type: "session.updated.1" } }), "session.updated.1")
})

test("session.renamed event carries sessionID and title under data", () => {
  const event = {
    id: "evt_r",
    created: 1,
    type: "session.renamed",
    data: { sessionID: "ses_c", title: "RENAMED" },
    durable: { aggregateID: "ses_c", seq: 1, version: 1 },
  }
  const info = sessionInfoFromEvent(event)
  assert.deepEqual(info, { id: "ses_c", title: "RENAMED" })
  assert.equal(sessionIDFromEvent(event, info), "ses_c")
  assert.equal(eventNameFromEvent(event), "session.renamed")
})
