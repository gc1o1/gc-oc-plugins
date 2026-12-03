import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { archiveDir, makeOutputStub, type ArchiveEntry } from "../src/store/archive.ts"
import { saveState, storageRoot } from "../src/store/persistence.ts"
import { newSessionData } from "../src/store/state.ts"
import { isSessionNotFound, sweepOrphans } from "../src/store/retention.ts"

const TEST_TMP = path.join(os.tmpdir(), "opencode")
fs.mkdirSync(TEST_TMP, { recursive: true })
const HOUR = 60 * 60 * 1000

function withStore(t: unknown, fn: () => void): void {
  const root = fs.mkdtempSync(path.join(TEST_TMP, "cz-retention-"))
  const prev = process.env.CONTEXT_ZIP_STORAGE_DIR
  process.env.CONTEXT_ZIP_STORAGE_DIR = root
  try {
    fn()
  } finally {
    if (prev === undefined) delete process.env.CONTEXT_ZIP_STORAGE_DIR
    else process.env.CONTEXT_ZIP_STORAGE_DIR = prev
    fs.rmSync(root, { recursive: true, force: true })
  }
  void t
}

function seed(sessionId: string, ageMs: number, now: number): void {
  const state = newSessionData(sessionId)
  const entry: ArchiveEntry = {
    id: "zip-0001",
    kind: "swept-output",
    tool: "read",
    reason: "sweep",
    chars: 1,
    placeholder: makeOutputStub("zip-0001", "sweep"),
    madeAt: 1,
  }
  state.archive.push(entry)
  state.callArchive["call-1"] = "zip-0001"
  saveState(state)
  fs.mkdirSync(archiveDir(sessionId), { recursive: true })
  fs.writeFileSync(path.join(archiveDir(sessionId), "zip-0001.txt"), "x", "utf8")
  const past = new Date(now - ageMs)
  for (const target of [
    path.join(storageRoot(), `${sessionId}.json`),
    archiveDir(sessionId),
    path.join(archiveDir(sessionId), "zip-0001.txt"),
  ]) {
    fs.utimesSync(target, past, past)
  }
}

test("a failed live probe only counts as gone on a definite not-found", () => {
  assert.equal(isSessionNotFound({ status: 404, message: "not found" }), true)
  assert.equal(isSessionNotFound(new Error("Session not found: ses_x")), true)
  assert.equal(isSessionNotFound({ _tag: "NoSuchSessionError" }), true)
  assert.equal(isSessionNotFound(new Error("connect ECONNREFUSED")), false)
  assert.equal(isSessionNotFound(new Error("HTTP 503 service unavailable")), false)
  assert.equal(isSessionNotFound(undefined), false)
})

test("the keep set survives even when the live list misses it", () => {
  withStore(null, () => {
    const now = Date.now()
    seed("orphan", 2 * HOUR, now)
    seed("kept", 2 * HOUR, now)
    const result = sweepOrphans(new Set(["live"]), { now, keep: ["kept"] })
    assert.equal(result.removedSessions, 1)
    assert.ok(fs.existsSync(path.join(storageRoot(), "kept.json")))
    assert.equal(fs.existsSync(path.join(storageRoot(), "orphan.json")), false)
  })
})

test("old orphan sessions are removed; live and fresh ones survive", () => {
  withStore(null, () => {
    const now = Date.now()
    seed("orphan", 2 * HOUR, now)
    seed("live", 2 * HOUR, now)
    seed("fresh", 5 * 60 * 1000, now)
    const result = sweepOrphans(new Set(["live", "fresh"]), { now })
    assert.equal(result.skipped, false)
    assert.equal(result.removedSessions, 1)
    assert.equal(result.removedDirs, 1)
    assert.equal(fs.existsSync(path.join(storageRoot(), "orphan.json")), false)
    assert.equal(fs.existsSync(archiveDir("orphan")), false)
    assert.ok(fs.existsSync(path.join(storageRoot(), "live.json")))
    assert.ok(fs.existsSync(path.join(storageRoot(), "fresh.json")))
  })
})

test("an empty or missing live list deletes nothing and does not arm the marker", () => {
  withStore(null, () => {
    const now = Date.now()
    seed("orphan", 2 * HOUR, now)
    const empty = sweepOrphans(new Set(), { now })
    assert.equal(empty.skipped, true)
    const missing = sweepOrphans(undefined, { now })
    assert.equal(missing.skipped, true)
    assert.ok(fs.existsSync(path.join(storageRoot(), "orphan.json")))
    assert.equal(fs.existsSync(path.join(storageRoot(), ".last-orphan-sweep")), false)
  })
})

test("automatic runs are throttled; forced runs bypass the throttle", () => {
  withStore(null, () => {
    const now = Date.now()
    seed("orphan-a", 2 * HOUR, now)
    seed("orphan-b", 2 * HOUR, now)
    const first = sweepOrphans(new Set(["live"]), { now })
    assert.equal(first.removedSessions, 2)
    seed("orphan-b2", 2 * HOUR, now)
    const second = sweepOrphans(new Set(["live"]), { now: now + 60 * 1000 })
    assert.equal(second.removedSessions, 0)
    const forced = sweepOrphans(new Set(["live"]), { now: now + 90 * 1000, force: true })
    assert.equal(forced.removedSessions, 1)
  })
})

test("sweeping a missing storage root is a quiet no-op", () => {
  withStore(null, () => {
    const result = sweepOrphans(new Set(["live"]), { now: Date.now() })
    assert.equal(result.removedSessions, 0)
    assert.equal(result.skipped, false)
  })
})
