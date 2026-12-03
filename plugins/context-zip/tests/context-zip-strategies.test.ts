import { after, test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { baseConfig, type Config } from "../src/config.js"
import type { Message } from "../src/core/messages.js"
import { collectCalls } from "../src/core/toolmeta.js"
import { runHousekeeping, stableStringify } from "../src/core/strategies.js"
import { newSessionData, type SessionData } from "../src/store/state.js"
import type { CallCacheEntry } from "../src/store/toolcache.js"
import { putArchive } from "../src/store/archive.js"

// Disk safety: runHousekeeping and the direct putArchive calls below write
// archives under storageRoot().  Point the store at a private temp root (same
// idiom as context-zip-archive.test.ts's withStore) and remove it afterwards
// so these tests can never leak t-* session dirs into the real plugin storage.
const TEST_TMP = path.join(os.tmpdir(), "opencode")
fs.mkdirSync(TEST_TMP, { recursive: true })
const STORE_ROOT = fs.mkdtempSync(path.join(TEST_TMP, "cz-store-"))
const PREV_STORAGE_DIR = process.env.CONTEXT_ZIP_STORAGE_DIR
process.env.CONTEXT_ZIP_STORAGE_DIR = STORE_ROOT
after(() => {
  if (PREV_STORAGE_DIR === undefined) delete process.env.CONTEXT_ZIP_STORAGE_DIR
  else process.env.CONTEXT_ZIP_STORAGE_DIR = PREV_STORAGE_DIR
  fs.rmSync(STORE_ROOT, { recursive: true, force: true })
})

const AT = String.fromCharCode(64)

function cfg(): Config {
  return baseConfig()
}

function textPart(text: string) {
  return { type: "text" as const, text }
}

function callMsg(opts: {
  id: string
  tool: string
  callID: string
  input: unknown
  result?: { type: "text" | "error"; value: string }
}): Message {
  const content: unknown[] = [
    { type: "tool-call", id: opts.callID, name: opts.tool, input: opts.input },
  ]
  if (opts.result) {
    content.push({ type: "tool-result", id: opts.callID, name: opts.tool, result: opts.result })
  }
  return {
    id: opts.id,
    role: "assistant",
    content,
  } as unknown as Message
}

function cacheEntry(callID: string, turn: number, status: "completed" | "error" = "completed"): CallCacheEntry {
  return { callID, tool: "read", input: { path: "a.ts" }, status, error: status === "error" ? "boom" : undefined, turn, tokens: 100 }
}

function sessionWithCache(entries: CallCacheEntry[]): SessionData {
  const state = newSessionData(`t-strategies-${Math.random().toString(36).slice(2)}`)
  state.callCache = entries
  return state
}

test("stableStringify sorts keys and drops empty values", () => {
  assert.equal(stableStringify({ b: 1, a: 2 }), stableStringify({ a: 2, b: 1 }))
  assert.equal(stableStringify({ a: null, b: 1 }), stableStringify({ b: 1 }))
  assert.notEqual(stableStringify({ a: [1, 2] }), stableStringify({ a: [2, 1] }))
})

test("age-out archives and stubs old completed outputs, sparing protected and fresh ones", () => {
  const big = "x".repeat(3000)
  const messages: Message[] = [
    callMsg({ id: "m1", tool: "shell", callID: "c-old", input: { command: "ls" }, result: { type: "text", value: big } }),
    callMsg({ id: "m2", tool: "skill", callID: "c-skill", input: { id: "x" }, result: { type: "text", value: big } }),
    callMsg({ id: "m3", tool: "task", callID: "c-task", input: { prompt: "go" }, result: { type: "text", value: big } }),
    callMsg({ id: "m4", tool: "shell", callID: "c-new", input: { command: "pwd" }, result: { type: "text", value: big } }),
    callMsg({ id: "m5", tool: "shell", callID: "c-small", input: { command: "cat" }, result: { type: "text", value: "tiny" } }),
  ]
  const state = sessionWithCache([
    cacheEntry("c-old", 0),
    cacheEntry("c-skill", 0),
    cacheEntry("c-task", 0),
    cacheEntry("c-new", 11),
    cacheEntry("c-small", 0),
  ])
  const out = runHousekeeping(state, cfg(), collectCalls(messages))
  // skill is no longer carried verbatim by default, so its old output ages out too.
  assert.equal(out.agedOut, 2)
  assert.ok("c-old" in state.callArchive, "old output archived")
  assert.ok("c-skill" in state.callArchive, "skill output ages out like any other")
  assert.ok(!("c-task" in state.callArchive), "protected tool kept")
  assert.ok(!("c-new" in state.callArchive), "fresh call kept")
  assert.ok(!("c-small" in state.callArchive), "small output kept")

  const off = cfg()
  off.strategies.ageOut.enabled = false
  const state2 = sessionWithCache([cacheEntry("c2", 0), cacheEntry("c-fresh", 12)])
  const messages2: Message[] = [
    callMsg({ id: "m6", tool: "shell", callID: "c2", input: { command: "ls" }, result: { type: "text", value: big } }),
  ]
  assert.equal(runHousekeeping(state2, off, collectCalls(messages2)).agedOut, 0)
  assert.ok(!("c2" in state2.callArchive), "disabled strategy touches nothing")
})

test("dedupe folds older identical calls and keeps the newest", () => {
  const messages: Message[] = [
    callMsg({ id: "m1", tool: "read", callID: "c1", input: { path: "a.ts" }, result: { type: "text", value: "first" } }),
    callMsg({ id: "m2", tool: "read", callID: "c2", input: { path: "a.ts" }, result: { type: "text", value: "second" } }),
  ]
  const state = sessionWithCache([cacheEntry("c1", 0), cacheEntry("c2", 1)])
  const result = runHousekeeping(state, cfg(), collectCalls(messages))
  assert.equal(result.deduped, 1)
  assert.ok(state.callArchive["c1"])
  assert.equal(state.callArchive["c2"], undefined)
  assert.ok(state.prunedCalls["c1"])
  const entry = state.archive.find((e) => e.id === state.callArchive["c1"])
  assert.equal(entry?.kind, "dedup-output")
  assert.equal(entry?.reason, "duplicate")
})

test("dedupe treats different arguments as different calls", () => {
  const messages: Message[] = [
    callMsg({ id: "m1", tool: "read", callID: "c1", input: { path: "a.ts" }, result: { type: "text", value: "first" } }),
    callMsg({ id: "m2", tool: "read", callID: "c2", input: { path: "b.ts" }, result: { type: "text", value: "second" } }),
  ]
  const state = sessionWithCache([cacheEntry("c1", 0), cacheEntry("c2", 1)])
  const result = runHousekeeping(state, cfg(), collectCalls(messages))
  assert.equal(result.deduped, 0)
  assert.equal(Object.keys(state.callArchive).length, 0)
})

test("dedupe skips protected tools and respects the enabled flag", () => {
  const messages: Message[] = [
    callMsg({ id: "m1", tool: "skill", callID: "c1", input: { id: "x" }, result: { type: "text", value: "one" } }),
    callMsg({ id: "m2", tool: "skill", callID: "c2", input: { id: "x" }, result: { type: "text", value: "two" } }),
    callMsg({ id: "m3", tool: "read", callID: "c3", input: { path: "a.ts" }, result: { type: "text", value: "one" } }),
    callMsg({ id: "m4", tool: "read", callID: "c4", input: { path: "a.ts" }, result: { type: "text", value: "two" } }),
  ]
  const state = sessionWithCache([cacheEntry("c1", 0), cacheEntry("c2", 1), cacheEntry("c3", 2), cacheEntry("c4", 3)])
  const config = cfg()
  config.strategies.dedupe.protectedTools = ["skill"]
  runHousekeeping(state, config, collectCalls(messages))
  assert.equal(state.callArchive["c1"], undefined)

  const state2 = sessionWithCache([cacheEntry("c3", 2), cacheEntry("c4", 3)])
  const config2 = cfg()
  config2.strategies.dedupe.enabled = false
  const result = runHousekeeping(state2, config2, collectCalls(messages.slice(2)))
  assert.equal(result.deduped, 0)
})

test("manual mode freezes strategies when autoStrategies is off", () => {
  const messages: Message[] = [
    callMsg({ id: "m1", tool: "read", callID: "c1", input: { path: "a.ts" }, result: { type: "text", value: "one" } }),
    callMsg({ id: "m2", tool: "read", callID: "c2", input: { path: "a.ts" }, result: { type: "text", value: "two" } }),
  ]
  const state = sessionWithCache([cacheEntry("c1", 0), cacheEntry("c2", 1)])
  state.manual = "active"
  const config = cfg()
  config.manual.autoStrategies = false
  const result = runHousekeeping(state, config, collectCalls(messages))
  assert.equal(result.deduped, 0)
  assert.equal(result.scrubbed, 0)
})

test("scrubErrors archives old failed inputs but not recent ones", () => {
  const failed = (id: string, callID: string): Message =>
    ({
      id,
      role: "assistant",
      content: [
        { type: "tool-call", id: callID, name: "edit", input: { path: "a.ts", content: "new text" } },
        { type: "tool-result", id: callID, name: "edit", result: { type: "error", value: "denied" } },
      ],
    }) as unknown as Message
  const messages = [failed("m1", "c1"), failed("m2", "c2")]
  const state = sessionWithCache([cacheEntry("c1", 0, "error"), cacheEntry("c2", 5, "error")])
  // currentTurn is the max cached turn (5); c1 is 5 turns old, c2 is fresh.
  const result = runHousekeeping(state, cfg(), collectCalls(messages))
  assert.equal(result.scrubbed, 1)
  assert.deepEqual(state.purgedInputs, ["c1"])
  const entry = state.archive.find((e) => e.callID === "c1")
  assert.equal(entry?.kind, "purged-input")
  assert.equal(entry?.reason, "failure")
})

test("superseded reads are archived with their reason", () => {
  const messages: Message[] = [
    callMsg({ id: "m1", tool: "read", callID: "c1", input: { path: "a.ts" }, result: { type: "text", value: "x".repeat(3000) } }),
    callMsg({ id: "m2", tool: "edit", callID: "c2", input: { path: "a.ts", content: "y" }, result: { type: "text", value: "ok" } }),
  ]
  const state = sessionWithCache([cacheEntry("c1", 0), cacheEntry("c2", 1)])
  const result = runHousekeeping(state, cfg(), collectCalls(messages))
  assert.equal(result.omitted, 1)
  const entry = state.archive.find((e) => e.callID === "c1")
  assert.equal(entry?.kind, "omitted-read")
  assert.equal(entry?.reason, "edited")
  assert.equal(entry?.path, "a.ts")
  assert.ok(state.callArchive["c1"])
})

test("superseded reads respect minChars and shadow mode", () => {
  const small = [
    callMsg({ id: "m1", tool: "read", callID: "c1", input: { path: "a.ts" }, result: { type: "text", value: "tiny" } }),
    callMsg({ id: "m2", tool: "edit", callID: "c2", input: { path: "a.ts", content: "y" }, result: { type: "text", value: "ok" } }),
  ]
  const state = sessionWithCache([cacheEntry("c1", 0), cacheEntry("c2", 1)])
  const result = runHousekeeping(state, cfg(), collectCalls(small))
  assert.equal(result.omitted, 0)

  const big = [
    callMsg({ id: "m1", tool: "read", callID: "c3", input: { path: "a.ts" }, result: { type: "text", value: "x".repeat(3000) } }),
    callMsg({ id: "m2", tool: "edit", callID: "c4", input: { path: "a.ts", content: "y" }, result: { type: "text", value: "ok" } }),
  ]
  const state2 = sessionWithCache([cacheEntry("c3", 0), cacheEntry("c4", 1)])
  const config = cfg()
  config.compress.archiveSupersededReads = false
  config.compress.archiveDryRun = true
  const shadow = runHousekeeping(state2, config, collectCalls(big))
  assert.equal(shadow.omitted, 0)
  assert.equal(shadow.shadowCandidates, 1)
  assert.equal(Object.keys(state2.callArchive).length, 0)

  const state3 = sessionWithCache([cacheEntry("c3", 0), cacheEntry("c4", 1)])
  const config3 = cfg()
  config3.compress.archiveSupersededReads = true
  config3.compress.archiveDryRun = true
  state3.archiveOverride = false
  const off = runHousekeeping(state3, config3, collectCalls(big))
  assert.equal(off.omitted, 0)
})

test("marking is sticky: already archived calls are skipped", () => {
  const messages: Message[] = [
    callMsg({ id: "m1", tool: "read", callID: "c1", input: { path: "a.ts" }, result: { type: "text", value: "x".repeat(3000) } }),
    callMsg({ id: "m2", tool: "edit", callID: "c2", input: { path: "a.ts", content: "y" }, result: { type: "text", value: "ok" } }),
  ]
  const state = sessionWithCache([cacheEntry("c1", 0), cacheEntry("c2", 1)])
  const nextIdRef = { value: state.nextArchiveId }
  const existing = putArchive(state.sessionId, state.archive, nextIdRef, {
    kind: "omitted-read",
    reason: "edited",
    tool: "read",
    callID: "c1",
    path: "a.ts",
    content: "old",
  })
  state.nextArchiveId = nextIdRef.value
  state.callArchive["c1"] = existing!.id
  const result = runHousekeeping(state, cfg(), collectCalls(messages))
  assert.equal(result.omitted, 0)
  assert.equal(state.archive.filter((e) => e.callID === "c1").length, 1)
  void AT
})
