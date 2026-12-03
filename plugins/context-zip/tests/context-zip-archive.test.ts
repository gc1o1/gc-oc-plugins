import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  applyEvictions,
  getArchiveContent,
  makeInputStub,
  makeOutputStub,
  putArchive,
  searchArchive,
  type ArchiveEntry,
} from "../src/store/archive.ts"

const TEST_TMP = path.join(os.tmpdir(), "opencode")
fs.mkdirSync(TEST_TMP, { recursive: true })

function withStore(t: unknown, fn: (sessionId: string) => void): void {
  const root = fs.mkdtempSync(path.join(TEST_TMP, "cz-store-"))
  const prev = process.env.CONTEXT_ZIP_STORAGE_DIR
  process.env.CONTEXT_ZIP_STORAGE_DIR = root
  try {
    fn("session-1")
  } finally {
    if (prev === undefined) delete process.env.CONTEXT_ZIP_STORAGE_DIR
    else process.env.CONTEXT_ZIP_STORAGE_DIR = prev
    fs.rmSync(root, { recursive: true, force: true })
  }
  void t
}

function put(
  sessionId: string,
  entries: ArchiveEntry[],
  counter: { value: number },
  content: string,
  kind: "omitted-read" | "dedup-output" | "purged-input" | "swept-output" | "compressed-source" = "omitted-read",
): ArchiveEntry {
  const entry = putArchive(sessionId, entries, counter, {
    kind,
    reason: kind === "omitted-read" ? "edited" : kind === "purged-input" ? "failure" : kind === "compressed-source" ? "folded" : "sweep",
    tool: "read",
    path: "src/a.ts",
    callID: `call-${counter.value}`,
    content,
  })
  assert.ok(entry)
  return entry!
}

test("archive round-trips exact bytes", () => {
  withStore(null, (sessionId) => {
    const entries: ArchiveEntry[] = []
    const counter = { value: 1 }
    const content = "line1\r\n\u00e9\u4e2d\ud83d\ude00\ntrailing  \n"
    const entry = put(sessionId, entries, counter, content)
    assert.equal(getArchiveContent(sessionId, entry.id), content)
    assert.equal(entry.chars, content.length)
  })
})

test("failed writes leave no entry behind (write-before-record)", () => {
  const root = path.join(TEST_TMP, `cz-store-block-${process.pid}`)
  fs.writeFileSync(root, "not a directory", "utf8")
  const prev = process.env.CONTEXT_ZIP_STORAGE_DIR
  process.env.CONTEXT_ZIP_STORAGE_DIR = root
  try {
    const entries: ArchiveEntry[] = []
    const result = putArchive("session-1", entries, { value: 1 }, {
      kind: "omitted-read",
      reason: "edited",
      tool: "read",
      content: "x",
    })
    assert.equal(result, undefined)
    assert.equal(entries.length, 0)
  } finally {
    if (prev === undefined) delete process.env.CONTEXT_ZIP_STORAGE_DIR
    else process.env.CONTEXT_ZIP_STORAGE_DIR = prev
    fs.rmSync(root, { force: true })
  }
})

test("stubs name their retrieval id and stay byte-stable", () => {
  const out = makeOutputStub("zip-0007", "covered")
  assert.ok(out.includes("#zip-0007"))
  assert.ok(out.includes('context_retrieve({"id":"zip-0007"})'))
  assert.ok(out.includes("superseded"))
  assert.equal(makeOutputStub("zip-0007", "covered"), out)
  const input = makeInputStub("zip-0008")
  assert.ok(input.includes("#zip-0008"))
})

test("FIFO eviction evicts oldest first and keeps tombstones", () => {
  withStore(null, (sessionId) => {
    const entries: ArchiveEntry[] = []
    const counter = { value: 1 }
    const first = put(sessionId, entries, counter, "aaaa") // 4 chars
    const second = put(sessionId, entries, counter, "bbbb")
    const third = put(sessionId, entries, counter, "cc")
    const stubBefore = first.placeholder
    const dropped = applyEvictions(sessionId, entries, 5)
    assert.deepEqual(dropped.map((e) => e.id), [first.id, second.id])
    assert.equal(first.dropped, true)
    assert.equal(third.dropped, undefined)
    assert.equal(first.placeholder, stubBefore) // request view stays byte-stable
    assert.equal(getArchiveContent(sessionId, first.id), undefined)
    assert.equal(getArchiveContent(sessionId, third.id), "cc")
  })
})

test("search matches substrings and regexes, skipping dropped entries", () => {
  withStore(null, (sessionId) => {
    const entries: ArchiveEntry[] = []
    const counter = { value: 1 }
    const gone = put(sessionId, entries, counter, "gamma needle") // oldest: first to evict
    const alpha = put(sessionId, entries, counter, "alpha needle content")
    put(sessionId, entries, counter, "beta content")
    applyEvictions(sessionId, entries, 35) // keeps alpha and beta only
    assert.equal(gone.dropped, true)

    const byString = searchArchive(sessionId, entries, "needle")
    assert.deepEqual(byString.map((m) => m.entry.id), [alpha.id])
    assert.ok(byString[0].snippet.length > 0)

    const byRegex = searchArchive(sessionId, entries, "/^beta/i")
    assert.equal(byRegex.length, 1)

    assert.deepEqual(searchArchive(sessionId, entries, "/[unclosed/"), [])
    assert.deepEqual(searchArchive(sessionId, entries, "missing"), [])
  })
})
