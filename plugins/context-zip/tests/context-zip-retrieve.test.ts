
import test, { after } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { newSessionData, type SessionData } from "../src/store/state.js"
import {
  applyEvictions,
  putArchive,
  type ArchiveEntry,
} from "../src/store/archive.js"
import { archiveFile } from "../src/store/archive.js"
import { runRetrieve } from "../src/tools/retrieve.js"

const TEST_TMP = path.join(os.tmpdir(), "opencode")
fs.mkdirSync(TEST_TMP, { recursive: true })
const STORE_ROOT = fs.mkdtempSync(path.join(TEST_TMP, "cz-retrieve-test-"))
const PREV_STORAGE_DIR = process.env.CONTEXT_ZIP_STORAGE_DIR
process.env.CONTEXT_ZIP_STORAGE_DIR = STORE_ROOT
after(() => {
  if (PREV_STORAGE_DIR === undefined) delete process.env.CONTEXT_ZIP_STORAGE_DIR
  else process.env.CONTEXT_ZIP_STORAGE_DIR = PREV_STORAGE_DIR
  fs.rmSync(STORE_ROOT, { recursive: true, force: true })
})

function seeded(content = "export const a = 1"): { state: SessionData; entry: ArchiveEntry } {
  const state = newSessionData(`t-retrieve-${Math.random().toString(36).slice(2)}`)
  const nextIdRef = { value: state.nextArchiveId }
  const entry = putArchive(state.sessionId, state.archive, nextIdRef, {
    kind: "omitted-read",
    reason: "edited",
    tool: "read",
    path: "src/a.ts",
    callID: "c1",
    content,
  })
  state.nextArchiveId = nextIdRef.value
  assert.ok(entry)
  return { state, entry }
}

test("list shows entries with size and eviction marker", () => {
  const { state, entry } = seeded()
  const out = runRetrieve({}, { state })
  assert.ok(out.includes(entry.id))
  assert.ok(out.includes("read"))
  assert.ok(out.includes("src/a.ts"))
  assert.ok(out.includes(`${entry.chars} chars`))
})

test("get returns the original bytes with a header", () => {
  const { state, entry } = seeded("line one\nline two")
  const out = runRetrieve({ id: entry.id }, { state })
  assert.ok(out.startsWith(`# ${entry.id}`))
  assert.ok(out.includes("src/a.ts"))
  assert.ok(out.endsWith("line one\nline two"))
})

test("unknown ids explain the list option", () => {
  const { state } = seeded()
  const out = runRetrieve({ id: "zip-9999" }, { state })
  assert.match(out, /No archive entry has id/)
  assert.match(out, /list/)
})

test("search finds content by substring and regex", () => {
  const { state } = seeded("needle in the haystack")
  const bySubstring = runRetrieve({ search: "haystack" }, { state })
  assert.ok(bySubstring.includes("needle in the haystack"))
  const byRegex = runRetrieve({ search: "/need.e/" }, { state })
  assert.ok(byRegex.startsWith("# zip-"))
  const none = runRetrieve({ search: "absent-value" }, { state })
  assert.match(none, /Nothing in the archive matches/)
})

test("dropped entries keep a byte-stable explanation", () => {
  const { state, entry } = seeded()
  applyEvictions(state.sessionId, state.archive, 0)
  const out = runRetrieve({ id: entry.id }, { state })
  assert.match(out, /dropped/)
  assert.ok(entry.placeholder.length > 0)
  assert.ok(!fs.existsSync(archiveFile(state.sessionId, entry.id)))
})

test("missing files report a store miss", () => {
  const { state, entry } = seeded()
  fs.rmSync(archiveFile(state.sessionId, entry.id))
  const out = runRetrieve({ id: entry.id }, { state })
  assert.match(out, /the stored bytes are gone/)
})

test("empty sessions list politely", () => {
  const state = newSessionData("t-retrieve-empty")
  const out = runRetrieve({}, { state })
  assert.match(out, /The archive is empty/)
})
