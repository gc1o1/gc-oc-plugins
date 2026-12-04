// Model-callable block restoration: one block per call, in context or to a
// private managed file, with nested and message-mode groups, safety bound and
// explicit missing-fragment reporting.

import test, { after } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { baseConfig, type Config } from "../src/config.ts"
import type { Message } from "../src/core/messages.ts"
import { cloneMessage } from "../src/core/messages.ts"
import { measureMessageTokens, measureMessagesTokens, measureTokens } from "../src/core/tokens.ts"
import { formatBlockRef, wrapSummary } from "../src/core/ids.ts"
import { applyEvictions, archiveFile, getArchiveContent, putArchive } from "../src/store/archive.ts"
import { newSessionData, getBlock, resetAfterCompaction, type SessionData } from "../src/store/state.ts"
import { parseState, serializeState } from "../src/store/persistence.ts"
import { assignRefs } from "../src/view/refs.ts"
import { projectSummaries } from "../src/view/prune.ts"
import { runCompress, type CompressArgs } from "../src/tools/compress.ts"
import { runRetrieve } from "../src/tools/retrieve.ts"
import { exportBlock, exportRoot } from "../src/tools/export.ts"
import {
  NUDGE_METADATA_HEADROOM,
  projectedViewTokensAfterRestore,
  restoreBlockInContext,
  restoreSafetyLimit,
} from "../src/tools/restore.ts"

const TEST_TMP = path.join(os.tmpdir(), "opencode")
fs.mkdirSync(TEST_TMP, { recursive: true })
const ROOT = fs.mkdtempSync(path.join(TEST_TMP, "cz-restore-"))
const PREV = {
  storage: process.env.CONTEXT_ZIP_STORAGE_DIR,
  state: process.env.XDG_STATE_HOME,
  config: process.env.XDG_CONFIG_HOME,
  data: process.env.XDG_DATA_HOME,
  home: process.env.HOME,
}
process.env.CONTEXT_ZIP_STORAGE_DIR = path.join(ROOT, "store")
process.env.XDG_STATE_HOME = path.join(ROOT, "state")
process.env.XDG_CONFIG_HOME = path.join(ROOT, "config")
process.env.XDG_DATA_HOME = path.join(ROOT, "data")
process.env.HOME = path.join(ROOT, "home")
after(() => {
  if (PREV.storage === undefined) delete process.env.CONTEXT_ZIP_STORAGE_DIR
  else process.env.CONTEXT_ZIP_STORAGE_DIR = PREV.storage
  if (PREV.state === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = PREV.state
  if (PREV.config === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = PREV.config
  if (PREV.data === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = PREV.data
  if (PREV.home === undefined) delete process.env.HOME
  else process.env.HOME = PREV.home
  fs.rmSync(ROOT, { recursive: true, force: true })
})

const AT = String.fromCharCode(64)
const A = (n: number): string => `${AT}${n}${AT}`
const B = (n: number): string => `${AT}b${n}${AT}`

function text(body: string) {
  return { type: "text" as const, text: body }
}

function user(id: string, body: string): Message {
  return { id, role: "user", content: [text(body)] }
}

function asst(id: string, body: string): Message {
  return { id, role: "assistant", content: [text(body)] }
}

function asstTool(id: string, callID: string, tool: string, body: string): Message {
  return {
    id,
    role: "assistant",
    content: [
      { type: "tool-call" as const, id: callID, name: tool, input: { path: "src/a.ts" } },
      { type: "tool-result" as const, id: callID, name: tool, result: { type: "text" as const, value: body } },
    ],
  }
}

function callOnly(id: string, callID: string, tool: string, body: string): Message {
  return {
    id,
    role: "assistant",
    content: [
      { type: "text" as const, text: body },
      { type: "tool-call" as const, id: callID, name: tool, input: { path: "src/a.ts" } },
    ],
  }
}

function toolResultMessage(id: string, callID: string, tool: string, body: string): Message {
  return {
    id,
    role: "tool",
    content: [
      {
        type: "tool-result" as const,
        id: callID,
        name: tool,
        result: { type: "text" as const, value: body },
      },
    ],
  }
}

function filler(words: number): string {
  return Array.from({ length: words }, (_, i) => `filler${i}`).join(" ")
}

const RAW_MARKER = "RAW-ONLY-MARKER"

interface Fixture {
  state: SessionData
  config: Config
  messages: Message[]
}

function setup(mutate?: (config: Config) => void): Fixture {
  const state = newSessionData(`t-restore-${Math.random().toString(36).slice(2)}`)
  const config = baseConfig()
  config.compress.minSpanTokens = 0
  config.compress.minFreeTokens = 0
  mutate?.(config)
  const messages = [
    user("m1", "Please refactor the parser."),
    asst("m2", `${RAW_MARKER} analysis of the parser ${filler(400)}`),
    asstTool("m3", "c3", "read", `${RAW_MARKER} file body ${filler(400)}`),
    user("m4", "Also keep the API stable."),
    asst("m5", `more analysis ${filler(400)}`),
    asstTool("m6", "c6", "read", `second file ${filler(400)}`),
    user("m7", "Continue."),
  ]
  assignRefs(state, messages, { isSubAgent: false })
  return { state, config, messages }
}

function compress(fixture: Fixture, args: CompressArgs) {
  return runCompress(args, { state: fixture.state, config: fixture.config, messages: fixture.messages })
}

function twoBlocks(fixture: Fixture) {
  compress(fixture, {
    topic: "two ranges",
    content: [
      { startId: A(2), endId: A(3), summary: "First range folded." },
      { startId: A(5), endId: A(6), summary: "Second range folded." },
    ],
  })
  fixture.state.viewStats = { system: 0, schemas: 0, user: 0, assistant: 0, reasoning: 0, tools: 0, total: 10_000, at: 1 }
}

/** A fold that covers only the assistant tool-call message; its result lives in
 *  a separate tool-role message the fold does not cover. */
function callFoldFixture(): Fixture {
  const state = newSessionData(`t-restore-call-${Math.random().toString(36).slice(2)}`)
  const config = baseConfig()
  config.compress.minSpanTokens = 0
  const messages = [
    user("m1", "Please use the tool."),
    callOnly("m2", "c2", "read", filler(300)),
    toolResultMessage("m3", "c2", "read", `PAIRED-RESULT-MARKER ${filler(300)}`),
    user("m4", "Continue."),
  ]
  assignRefs(state, messages, { isSubAgent: false })
  runCompress(
    { topic: "call only", content: [{ startId: A(2), endId: A(2), summary: "Folded the tool call." }] },
    { state, config, messages },
  )
  state.viewStats = { system: 0, schemas: 0, user: 0, assistant: 0, reasoning: 0, tools: 0, total: 1, at: 1 }
  return { state, config, messages }
}

function viewText(fixture: Fixture): string {
  return projectSummaries(fixture.messages, fixture.state)
    .flatMap((message) => message.content)
    .map((part) => ("text" in part && typeof part.text === "string" ? part.text : ""))
    .join("\n")
}

test("in-context restore releases one block, restores raw text and keeps unrelated blocks", () => {
  const f = setup()
  twoBlocks(f)
  assert.doesNotMatch(viewText(f), new RegExp(RAW_MARKER))
  const out = runRetrieve({ restore: 1 }, { state: f.state, config: f.config, messages: f.messages, responseId: "r1" })
  assert.match(out, /Restored block @b1@/)
  assert.match(out, /estimated tokens/)
  assert.equal(getBlock(f.state, 1)?.active, false)
  assert.equal(getBlock(f.state, 1)?.userReleased, true)
  assert.equal(getBlock(f.state, 2)?.active, true)
  assert.match(viewText(f), new RegExp(RAW_MARKER))
  assert.equal(f.state.restore?.blockNo, 1)
})

test("one successful in-context restore per response, and retries are idempotent", () => {
  const f = setup()
  twoBlocks(f)
  const deps = { state: f.state, config: f.config, messages: f.messages, responseId: "r1" }
  assert.match(runRetrieve({ restore: 1 }, deps), /Restored block @b1@/)
  assert.match(runRetrieve({ restore: 1 }, deps), /already restored/)
  assert.match(runRetrieve({ restore: 2 }, deps), /Only one block may be restored per assistant response/)
  assert.equal(getBlock(f.state, 2)?.active, true)
  assert.match(runRetrieve({ restore: 1 }, { ...deps, responseId: "r2" }), /already restored/)
  assert.match(runRetrieve({ restore: 2 }, { ...deps, responseId: "r2" }), /Restored block @b2@/)
  assert.equal(getBlock(f.state, 2)?.active, false)
})

test("without a response identity repeated restores stay safe", () => {
  const f = setup()
  twoBlocks(f)
  assert.match(runRetrieve({ restore: 1 }, { state: f.state, config: f.config, messages: f.messages }), /Restored/)
  assert.match(runRetrieve({ restore: 2 }, { state: f.state, config: f.config, messages: f.messages }), /Restored/)
  assert.equal(f.state.restore, undefined)
})

test("invalid, missing and compacted blocks report clearly without changing state", () => {
  const f = setup()
  twoBlocks(f)
  const deps = { state: f.state, config: f.config, messages: f.messages }
  assert.match(runRetrieve({ restore: 99 }, deps), /does not exist/)
  assert.match(runRetrieve({ restore: "nope" }, deps), /restore must be one positive summary block number/)
  assert.match(runRetrieve({ restore: 1, mode: "elsewhere" as never }, deps), /mode must be "context" or "file"/)
  assert.match(runRetrieve({ restore: 1, id: "zip-0001" }, deps), /Pick one action per call/)
  assert.equal(getBlock(f.state, 1)?.active, true)
  f.state.blocks = {}
  assert.match(runRetrieve({ restore: 1 }, deps), /does not exist/)
})

test("nested blocks are released together and an active parent blocks the child", () => {
  const f = setup()
  compress(f, { topic: "first", content: [{ startId: A(2), endId: A(3), summary: filler(120) }] })
  compress(f, { topic: "second", content: [{ startId: A(2), endId: A(5), summary: `Parent. ${B(1)}` }] })
  f.state.viewStats = { system: 0, schemas: 0, user: 0, assistant: 0, reasoning: 0, tools: 0, total: 10_000, at: 1 }
  const deps = { state: f.state, config: f.config, messages: f.messages, responseId: "r1" }
  assert.match(runRetrieve({ restore: 1 }, { ...deps, responseId: "r0" }), /contained in the active block @b2@/)
  const exported = runRetrieve({ restore: 2, mode: "file" }, { ...deps, responseId: "r0" })
  const file = /to (\S+) \(/.exec(exported)?.[1] as string
  assert.ok(file)
  const content = fs.readFileSync(file, "utf8")
  assert.match(content, /## Block @b1@/)
  assert.match(content, /## Block @b2@/)
  const out = runRetrieve({ restore: 2 }, deps)
  assert.match(out, /Restored block @b2@/)
  assert.match(out, /nested summary block/)
  assert.equal(getBlock(f.state, 1)?.userReleased, true)
  assert.equal(getBlock(f.state, 2)?.userReleased, true)
  assert.match(viewText(f), new RegExp(RAW_MARKER))
})

test("a message-mode group restores as one unit", () => {
  const f = setup()
  compress(f, {
    topic: "message group",
    content: [
      { messageId: A(2), summary: "First message folded." },
      { messageId: A(5), summary: "Second message folded." },
    ],
  })
  f.state.viewStats = { system: 0, schemas: 0, user: 0, assistant: 0, reasoning: 0, tools: 0, total: 10_000, at: 1 }
  const out = runRetrieve({ restore: 1 }, { state: f.state, config: f.config, messages: f.messages, responseId: "r1" })
  assert.match(out, /message-mode group/)
  assert.equal(getBlock(f.state, 1)?.userReleased, true)
  assert.equal(getBlock(f.state, 2)?.userReleased, true)
  assert.equal(f.state.liveBlocks.length, 0)
})

test("the restore safety bound refuses before mutating state and points to file export", () => {
  const f = setup((config) => {
    config.compress.nudgeCeiling = 50
  })
  twoBlocks(f)
  f.state.viewStats = { system: 0, schemas: 0, user: 0, assistant: 0, reasoning: 0, tools: 0, total: 10, at: 1 }
  const out = runRetrieve({ restore: 1 }, { state: f.state, config: f.config, messages: f.messages, responseId: "r1" })
  assert.match(out, /Restore refused/)
  assert.match(out, /above the configured context ceiling of 50 tokens/)
  assert.match(out, /mode": "file"/)
  assert.equal(getBlock(f.state, 1)?.active, true)
  assert.equal(f.state.restore, undefined)
  assert.deepEqual(restoreSafetyLimit(f.config), { limit: 50, source: "the configured context ceiling" })
  const percent = baseConfig()
  percent.compress.nudgeCeiling = "50%"
  assert.equal(restoreSafetyLimit(percent).limit, 200_000)
})

test("a missing conversation snapshot refuses cleanly", () => {
  const f = setup()
  twoBlocks(f)
  const noSnapshot = runRetrieve({ restore: 1 }, { state: f.state, config: f.config })
  assert.match(noSnapshot, /No conversation snapshot is available yet/)
  delete f.state.viewStats
  const noView = runRetrieve({ restore: 1 }, { state: f.state, config: f.config, messages: f.messages })
  assert.match(noView, /No measured conversation view is available yet/)
  assert.equal(getBlock(f.state, 1)?.active, true)
})

test("file export writes a private managed file, returns path/size and leaves blocks active", () => {
  const f = setup()
  twoBlocks(f)
  const out = runRetrieve({ restore: 1, mode: "file" }, { state: f.state, config: f.config, messages: f.messages })
  assert.doesNotMatch(out, new RegExp(RAW_MARKER), "the tool result carries no raw text")
  assert.match(out, /rendered text snapshots, not guaranteed original bytes/)
  const match = /to (\S+) \(/.exec(out)
  assert.ok(match)
  const file = match[1] as string
  assert.ok(path.resolve(file).startsWith(path.resolve(exportRoot()) + path.sep))
  assert.equal(path.dirname(path.resolve(file)), path.resolve(exportRoot()))
  const stat = fs.statSync(file)
  if (process.platform !== "win32") {
    assert.equal(stat.mode & 0o777, 0o600)
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700)
  }
  const content = fs.readFileSync(file, "utf8")
  assert.match(content, /## Block @b1@/)
  assert.match(content, /### Rendered summary/)
  assert.match(content, /### Archived source snapshot #zip-/)
  assert.match(content, /## Completeness\nCOMPLETE/)
  assert.match(content, new RegExp(RAW_MARKER))
  assert.equal(getBlock(f.state, 1)?.active, true)
  assert.equal(getBlock(f.state, 2)?.active, true)
  assert.equal(f.state.lastExport?.blockNo, 1)
  assert.equal(measureTokens(content) > 0, true)
})

test("a same-response retried file export reuses the file; a later response gets a fresh one", () => {
  const f = setup()
  twoBlocks(f)
  const first = runRetrieve({ restore: 1, mode: "file" }, { state: f.state, config: f.config, responseId: "r1" })
  const second = runRetrieve({ restore: 1, mode: "file" }, { state: f.state, config: f.config, responseId: "r1" })
  const firstPath = /to (\S+) \(/.exec(first)?.[1]
  const secondPath = /to (\S+) \(/.exec(second)?.[1]
  assert.ok(firstPath)
  assert.equal(secondPath, firstPath)
  assert.match(second, /Reused the existing export/)
  const third = runRetrieve({ restore: 1, mode: "file" }, { state: f.state, config: f.config, responseId: "r2" })
  const thirdPath = /to (\S+) \(/.exec(third)?.[1]
  assert.ok(thirdPath)
  assert.notEqual(thirdPath, firstPath)
  assert.doesNotMatch(third, /Reused the existing export/)
})

test("file exports share the one-block-per-response slot", () => {
  const f = setup()
  twoBlocks(f)
  const deps = { state: f.state, config: f.config, messages: f.messages, responseId: "r1" }
  assert.match(runRetrieve({ restore: 1, mode: "file" }, deps), /Exported block #1/)
  assert.match(runRetrieve({ restore: 2, mode: "file" }, deps), /Only one block may be restored per assistant response/)
  assert.match(runRetrieve({ restore: 2 }, deps), /Only one block may be restored per assistant response/)
  assert.match(runRetrieve({ restore: 1 }, deps), /Restored block @b1@/, "the same block may still be put back in context")
})

test("evicted, deleted and absent archive fragments are reported, never silently dropped", () => {
  const f = setup()
  twoBlocks(f)
  const entry = f.state.archive.find((item) => item.blockNo === 1 && item.kind === "compressed-source")
  assert.ok(entry)
  applyEvictions(f.state.sessionId, f.state.archive, 0)
  const out = runRetrieve({ restore: 1, mode: "file" }, { state: f.state, config: f.config })
  assert.match(out, /INCOMPLETE/)
  const file = /to (\S+) \(/.exec(out)?.[1] as string
  const content = fs.readFileSync(file, "utf8")
  assert.match(content, /MISSING FRAGMENTS/)
  assert.match(content, /evicted from the local store/)
  assert.match(content, /nothing was silently truncated/)
})

test("a missing archive file or entry is called out in the export", () => {
  const f = setup()
  twoBlocks(f)
  const entry = f.state.archive.find((item) => item.blockNo === 1 && item.kind === "compressed-source")
  assert.ok(entry)
  fs.rmSync(archiveFile(f.state.sessionId, entry.id))
  const first = exportBlock(f.state, 1)
  assert.equal(first.ok, true)
  if (first.ok) assert.match(fs.readFileSync(first.path, "utf8"), /stored bytes are gone/)

  const g = setup()
  twoBlocks(g)
  g.state.archive = g.state.archive.filter((item) => item.blockNo !== 1)
  const second = exportBlock(g.state, 1)
  assert.equal(second.ok, true)
  if (second.ok) assert.match(fs.readFileSync(second.path, "utf8"), /no archived source snapshot/)
})

test("pruned stubs are expanded recursively with provenance", () => {
  const f = setup()
  twoBlocks(f)
  const blockEntry = f.state.archive.find((item) => item.blockNo === 1 && item.kind === "compressed-source")
  assert.ok(blockEntry)
  const nextId = { value: f.state.nextArchiveId }
  const pruned = putArchive(f.state.sessionId, f.state.archive, nextId, {
    kind: "omitted-read",
    reason: "edited",
    tool: "read",
    path: "src/pruned.ts",
    content: "EXPANDED-ARCHIVED-OUTPUT",
  })
  f.state.nextArchiveId = nextId.value
  assert.ok(pruned)
  const snapshot = getArchiveContent(f.state.sessionId, blockEntry.id)
  assert.ok(snapshot !== undefined)
  fs.writeFileSync(
    archiveFile(f.state.sessionId, blockEntry.id),
    `${snapshot}\n[context-zip: tool output #${pruned.id} archived (superseded file read). Retrieve with context_retrieve({"id":"${pruned.id}"})]`,
    "utf8",
  )
  const out = exportBlock(f.state, 1)
  assert.equal(out.ok, true)
  if (out.ok) {
    const content = fs.readFileSync(out.path, "utf8")
    assert.match(content, /EXPANDED-ARCHIVED-OUTPUT/)
    assert.match(content, /expanded archived snapshot #zip-/)
    assert.match(content, /not guaranteed original bytes/)
  }
})

test("a tampered lastExport path is not reused and never escapes managed storage", () => {
  const f = setup()
  twoBlocks(f)
  const outside = path.join(ROOT, "outside-export.txt")
  fs.writeFileSync(outside, "outside", "utf8")
  f.state.lastExport = {
    blockNo: 1,
    path: outside,
    bytes: fs.statSync(outside).size,
    blocks: 1,
    missing: 0,
    responseId: "r1",
  }
  const out = exportBlock(f.state, 1, { responseId: "r1" })
  assert.equal(out.ok, true)
  if (out.ok) {
    assert.notEqual(out.path, outside)
    assert.equal(path.dirname(path.resolve(out.path)), path.resolve(exportRoot()))
    assert.equal(out.reused, false)
  }
})

test("the export size guard fails without writing or truncating", () => {
  const f = setup()
  twoBlocks(f)
  const before = fs.existsSync(exportRoot()) ? fs.readdirSync(exportRoot()).length : 0
  const out = exportBlock(f.state, 1, { maxBytes: 80 })
  assert.equal(out.ok, false)
  if (!out.ok) {
    assert.match(out.error, /export limit/)
    assert.match(out.error, /Nothing was written and nothing was truncated/)
  }
  const after = fs.existsSync(exportRoot()) ? fs.readdirSync(exportRoot()).length : 0
  assert.equal(after, before)
})

test("a missing block fails export explicitly", () => {
  const f = setup()
  const out = exportBlock(f.state, 42)
  assert.equal(out.ok, false)
  if (!out.ok) assert.match(out.error, /does not exist/)
})

test("restore and export bookkeeping survives a reload", () => {
  const f = setup()
  twoBlocks(f)
  runRetrieve({ restore: 1 }, { state: f.state, config: f.config, messages: f.messages, responseId: "r1" })
  exportBlock(f.state, 2, { responseId: "r1" })
  const loaded = parseState(f.state.sessionId, serializeState(f.state))
  assert.ok(loaded)
  assert.deepEqual(loaded.restore, { responseId: "r1", blockNo: 1 })
  assert.equal(loaded.lastExport?.blockNo, 2)
  assert.equal(loaded.lastExport?.responseId, "r1")
  assert.ok(loaded.lastExport?.path)
})

test("a compaction reset clears restore and export bookkeeping so block numbers cannot alias", () => {
  const f = setup()
  twoBlocks(f)
  runRetrieve({ restore: 1 }, { state: f.state, config: f.config, messages: f.messages, responseId: "r1" })
  exportBlock(f.state, 2)
  resetAfterCompaction(f.state, 5)
  assert.equal(f.state.restore, undefined)
  assert.equal(f.state.lastExport, undefined)
  assert.equal(f.state.blocks["1"], undefined)
})

test("the export is assembled from the stored summary when no snapshot exists", () => {
  const state = newSessionData("t-restore-manual")
  const summary = wrapSummary("A stored summary with decisions.", 1)
  state.blocks["1"] = {
    blockNo: 1,
    batchNo: 1,
    active: true,
    userReleased: false,
    mode: "range",
    topic: "manual",
    startRef: A(1),
    endRef: A(2),
    anchorId: "m1",
    containedBlocks: [1],
    absorbedBlocks: [],
    absorbedInto: [],
    newMessages: ["m1"],
    newCalls: [],
    allMessages: ["m1"],
    allCalls: [],
    sourceTokens: 100,
    resultTokens: measureTokens(summary),
    madeAt: 1,
    summary,
  }
  const out = exportBlock(state, 1)
  assert.equal(out.ok, true)
  if (out.ok) {
    const content = fs.readFileSync(out.path, "utf8")
    assert.match(content, /A stored summary with decisions\./)
    assert.match(content, /no archived source snapshot/)
  }
})

test("restoring an already released message-mode group is idempotent", () => {
  const f = setup()
  compress(f, {
    topic: "message group",
    content: [
      { messageId: A(2), summary: "First." },
      { messageId: A(5), summary: "Second." },
    ],
  })
  f.state.viewStats = { system: 0, schemas: 0, user: 0, assistant: 0, reasoning: 0, tools: 0, total: 10_000, at: 1 }
  restoreBlockInContext(1, { state: f.state, config: f.config, messages: f.messages, responseId: "r1", now: 2 })
  const again = restoreBlockInContext(1, { state: f.state, config: f.config, messages: f.messages, responseId: "r1", now: 3 })
  assert.equal(again.ok, true)
  assert.match(again.text, /already restored/)
  assert.equal(getBlock(f.state, 1)?.endedAt, 2)
  assert.equal(formatBlockRef(1), "@b1@")
})

test("restoring one block preserves an unrelated inactive block whose origin disappeared", () => {
  const f = setup()
  twoBlocks(f)
  const b2 = getBlock(f.state, 2)
  assert.ok(b2)
  b2.active = false
  b2.userReleased = false
  b2.originMessageId = "ghost-origin-not-in-snapshot"
  const out = runRetrieve({ restore: 1 }, { state: f.state, config: f.config, messages: f.messages, responseId: "r1" })
  assert.match(out, /Restored block @b1@/)
  assert.equal(b2.active, false, "an origin-less inactive block is not reactivated")
  assert.equal(b2.userReleased, false, "its release state is untouched")
  assert.deepEqual(f.state.liveBlocks, [])
})

test("the restore bound counts a separately stored tool result released with its call", () => {
  const f = callFoldFixture()
  const block = getBlock(f.state, 1)
  assert.ok(block)
  assert.deepEqual(block.allMessages, ["m2"])
  assert.deepEqual(block.allCalls, ["c2"])
  const current = projectedViewTokensAfterRestore(f.state, f.config, f.messages, [])
  const projected = projectedViewTokensAfterRestore(f.state, f.config, f.messages, [block])
  assert.ok(current !== undefined && projected !== undefined)
  const resultTokens = measureMessageTokens(f.messages[2] as Message)
  assert.ok(projected - current >= resultTokens, "the separately stored result is counted")

  f.config.compress.nudgeCeiling = projected - 1
  const refused = restoreBlockInContext(1, {
    state: f.state,
    config: f.config,
    messages: f.messages,
    responseId: "r1",
  })
  assert.equal(refused.ok, false)
  assert.match(refused.text, /Restore refused/)
  assert.equal(getBlock(f.state, 1)?.active, true)

  f.config.compress.nudgeCeiling = projected
  const accepted = restoreBlockInContext(1, {
    state: f.state,
    config: f.config,
    messages: f.messages,
    responseId: "r1",
  })
  assert.equal(accepted.ok, true)
})

test("the restore projection counts archive stubs instead of pruned raw output", () => {
  const f = callFoldFixture()
  const block = getBlock(f.state, 1)
  assert.ok(block)
  const before = projectedViewTokensAfterRestore(f.state, f.config, f.messages, [block])
  assert.ok(before !== undefined)
  const nextId = { value: f.state.nextArchiveId }
  const entry = putArchive(f.state.sessionId, f.state.archive, nextId, {
    kind: "omitted-read",
    reason: "edited",
    tool: "read",
    callID: "c2",
    path: "src/a.ts",
    content: "HUGE-PRUNED-OUTPUT ".repeat(2000),
  })
  f.state.nextArchiveId = nextId.value
  assert.ok(entry)
  f.state.callArchive.c2 = entry.id
  const after = projectedViewTokensAfterRestore(f.state, f.config, f.messages, [block])
  assert.ok(after !== undefined)
  assert.ok(after < before, "the archived result is replaced by its short stub in the projection")
})

test("export includes a covered tool result the fold left outside its snapshot", () => {
  const f = callFoldFixture()
  const out = exportBlock(f.state, 1, { messages: f.messages })
  assert.equal(out.ok, true)
  if (!out.ok) return
  const content = fs.readFileSync(out.path, "utf8")
  assert.match(content, /## Paired tool material outside the archived fold snapshots/)
  assert.match(content, /### Tool result c2/)
  assert.match(content, /PAIRED-RESULT-MARKER/)
  assert.doesNotMatch(content, /## MISSING FRAGMENTS/)
  assert.match(content, /## Completeness\nCOMPLETE/)
})

test("export flags unverifiable pairing when no snapshot was supplied", () => {
  const f = callFoldFixture()
  const out = exportBlock(f.state, 1)
  assert.equal(out.ok, true)
  if (!out.ok) return
  const content = fs.readFileSync(out.path, "utf8")
  assert.match(content, /MISSING FRAGMENTS/)
  assert.match(content, /Paired tool call\/result coverage for 1 covered call id\(s\) could not be verified/)
  assert.match(content, /INCOMPLETE/)
})

test("export names call/result parts that are truly unrecoverable", () => {
  const f = callFoldFixture()
  const block = getBlock(f.state, 1)
  assert.ok(block)
  block.allCalls = ["c-missing"]
  const out = exportBlock(f.state, 1, { messages: f.messages })
  assert.equal(out.ok, true)
  if (!out.ok) return
  const content = fs.readFileSync(out.path, "utf8")
  assert.match(content, /Tool call c-missing is covered by a block but its call input is neither/)
  assert.match(content, /Tool result c-missing is covered by a block but is neither/)
  assert.match(content, /INCOMPLETE/)
})

test("the restore projection includes child-report expansion and fails closed without a resolver", () => {
  const state = newSessionData(`t-restore-child-${Math.random().toString(36).slice(2)}`)
  const plain = baseConfig()
  plain.compress.minSpanTokens = 0
  const messages = [
    user("m1", "Run the child."),
    asstTool("m2", "c2", "task", "<task_result>short child report</task_result>"),
    user("m3", "Continue."),
  ]
  assignRefs(state, messages, { isSubAgent: false })
  state.viewStats = { system: 0, schemas: 0, user: 0, assistant: 0, reasoning: 0, tools: 0, total: 1, at: 1 }
  const baseline = projectedViewTokensAfterRestore(state, plain, messages, [])
  assert.ok(baseline !== undefined)

  const subagents = baseConfig()
  subagents.compress.minSpanTokens = 0
  subagents.experimental.subagents = true
  assert.equal(
    projectedViewTokensAfterRestore(state, subagents, messages, []),
    undefined,
    "child-report expansion without the pipeline resolver fails closed",
  )
  const expanded = projectedViewTokensAfterRestore(state, subagents, messages, [], {
    childReports: () => "DETAILED CHILD REPORT ".repeat(500),
  })
  assert.ok(expanded !== undefined)
  assert.ok(expanded > baseline + 1000, "the child report is part of the projected view")
})

test("a restore fails closed when enabled child-report expansion cannot be bounded", () => {
  const state = newSessionData(`t-restore-child-block-${Math.random().toString(36).slice(2)}`)
  const config = baseConfig()
  config.compress.minSpanTokens = 0
  config.experimental.subagents = true
  const messages = [
    user("m1", "Run the child."),
    {
      id: "m2",
      role: "assistant" as const,
      content: [
        { type: "text" as const, text: filler(600) },
        { type: "tool-call" as const, id: "c2", name: "task", input: {} },
        {
          type: "tool-result" as const,
          id: "c2",
          name: "task",
          result: { type: "text" as const, value: "<task_result>child</task_result>" },
        },
      ],
    },
    user("m3", "Continue."),
  ]
  assignRefs(state, messages, { isSubAgent: false })
  runCompress(
    { topic: "child", content: [{ messageId: A(2), summary: "The child ran." }] },
    { state, config, messages },
  )
  state.viewStats = { system: 0, schemas: 0, user: 0, assistant: 0, reasoning: 0, tools: 0, total: 1, at: 1 }
  const refused = restoreBlockInContext(1, { state, config, messages, responseId: "r1" })
  assert.equal(refused.ok, false)
  assert.match(refused.text, /child-report expansion \(when enabled\) could not be bounded/)
  const accepted = restoreBlockInContext(1, {
    state,
    config,
    messages,
    responseId: "r1",
    childReports: () => "CHILD FINAL REPORT ".repeat(100),
  })
  assert.equal(accepted.ok, true)
})

test("the restore projection counts ref tags, index entries and reminder headroom", () => {
  const f = setup()
  twoBlocks(f)
  const base = measureMessagesTokens(projectSummaries(f.messages.map((message) => cloneMessage(message)), f.state))
  const projected = projectedViewTokensAfterRestore(f.state, f.config, f.messages, [])
  assert.ok(projected !== undefined)
  assert.ok(projected >= base + NUDGE_METADATA_HEADROOM)
})

test("export marks a pending covered call incomplete, not complete", () => {
  const state = newSessionData(`t-restore-pending-${Math.random().toString(36).slice(2)}`)
  const config = baseConfig()
  config.compress.minSpanTokens = 0
  const messages = [user("m1", "go"), callOnly("m2", "c2", "read", filler(300)), user("m3", "end")]
  assignRefs(state, messages, { isSubAgent: false })
  runCompress(
    { topic: "pending", content: [{ messageId: A(2), summary: "The call was pending." }] },
    { state, config, messages },
  )
  const out = exportBlock(state, 1, { messages })
  assert.equal(out.ok, true)
  if (!out.ok) return
  const content = fs.readFileSync(out.path, "utf8")
  assert.match(content, /MISSING FRAGMENTS/)
  assert.match(content, /could not be verified: the call was still pending/)
  assert.match(content, /INCOMPLETE/)
})

test("export marks a covered result without its call counterpart incomplete", () => {
  const state = newSessionData(`t-restore-resultonly-${Math.random().toString(36).slice(2)}`)
  const config = baseConfig()
  config.compress.minSpanTokens = 0
  const messages = [
    user("m1", "go"),
    toolResultMessage("m2", "c2", "read", `RESULT-ONLY ${filler(300)}`),
    user("m3", "end"),
  ]
  assignRefs(state, messages, { isSubAgent: false })
  runCompress(
    { topic: "result only", content: [{ startId: A(2), endId: A(2), summary: "Folded the result." }] },
    { state, config, messages },
  )
  const out = exportBlock(state, 1, { messages })
  assert.equal(out.ok, true)
  if (!out.ok) return
  const content = fs.readFileSync(out.path, "utf8")
  assert.match(content, /Tool call c2 is covered by a block but its call input is neither/)
  assert.match(content, /INCOMPLETE/)
})

test("a restore reports the tokens it actually adds", () => {
  const f = setup()
  compress(f, { topic: "first", content: [{ startId: A(2), endId: A(3), summary: "Folded range." }] })
  f.state.viewStats = { system: 0, schemas: 0, user: 0, assistant: 0, reasoning: 0, tools: 0, total: 10_000, at: 1 }
  const out = runRetrieve({ restore: 1 }, { state: f.state, config: f.config, messages: f.messages, responseId: "r1" })
  const added = /~(\d+) estimated tokens added/.exec(out)?.[1]
  assert.ok(added !== undefined)
  assert.ok(Number(added) > 0, "restoring real material reports a positive token delta")
})

test("a legacy message-mode block with no recorded call ids still exports its paired result", () => {
  const state = newSessionData("t-restore-legacy-calls")
  const messages: Message[] = [
    user("u1", "please read the file"),
    callOnly("m2", "c1", "read", "reading"),
    toolResultMessage("m3", "c1", "read", "THE-RESULT-BODY"),
    user("u4", "thanks"),
  ]
  assignRefs(state, messages, { isSubAgent: false })
  const summary = wrapSummary("Folded call message.", 1)
  state.blocks["1"] = {
    blockNo: 1,
    batchNo: 1,
    active: true,
    userReleased: false,
    mode: "message",
    topic: "legacy",
    startRef: A(2),
    endRef: A(2),
    anchorId: "m2",
    containedBlocks: [1],
    absorbedBlocks: [],
    absorbedInto: [],
    newMessages: ["m2"],
    newCalls: [],
    allMessages: ["m2"],
    allCalls: [],
    sourceTokens: 100,
    resultTokens: measureTokens(summary),
    madeAt: 1,
    summary,
  }
  const out = exportBlock(state, 1, { messages })
  assert.equal(out.ok, true)
  if (out.ok) {
    const content = fs.readFileSync(out.path, "utf8")
    assert.match(content, /Tool result c1/)
    assert.match(content, /THE-RESULT-BODY/)
  }
})
