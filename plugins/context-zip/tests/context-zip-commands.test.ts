import { after, test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { baseConfig, type Config } from "../src/config.js"
import type { Message } from "../src/core/messages.js"
import { formatBlockRef, formatMessageRef } from "../src/core/ids.js"
import { TRIGGER_MARKER } from "../src/prompts.js"
import { newSessionData, type SessionData, type SummaryBlock } from "../src/store/state.js"
import { handleCommand, parseCommandText } from "../src/ui/commands.js"
import { fmtTokens, fmtDuration, barCells } from "../src/ui/format.js"

// Disk safety: the sweep/compress paths behind handleCommand archive via
// putArchive, which writes under storageRoot().  Point the store at a private
// temp root (same idiom as context-zip-archive.test.ts's withStore) and remove
// it afterwards so these tests can never leak t-* session dirs into the real
// plugin storage.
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

function cfg(): Config {
  return baseConfig()
}

function state(): SessionData {
  return newSessionData(`t-commands-${Math.random().toString(36).slice(2)}`)
}

function makeBlock(session: SessionData, blockNo: number, opts?: Partial<SummaryBlock>): SummaryBlock {
  const block: SummaryBlock = {
    blockNo,
    batchNo: 1,
    active: true,
    userReleased: false,
    mode: "range",
    topic: "test topic",
    startRef: formatMessageRef(1),
    endRef: formatMessageRef(2),
    anchorId: "m-a",
    containedBlocks: [],
    absorbedBlocks: [],
    absorbedInto: [],
    newMessages: ["m-a", "m-b"],
    newCalls: [],
    allMessages: ["m-a", "m-b"],
    allCalls: [],
    sourceTokens: 1000,
    resultTokens: 100,
    madeAt: 1,
    summary: `[Compressed conversation section]\nbody\n\n${formatBlockRef(blockNo)}`,
    ...opts,
  }
  session.blocks[String(blockNo)] = block
  session.liveBlocks.push(blockNo)
  session.anchorToBlock[block.anchorId] = blockNo
  session.nextBlockNo = Math.max(session.nextBlockNo, blockNo + 1)
  return block
}

function user(text: string, id = "u1"): Message {
  return { id, role: "user", content: [{ type: "text", text }] } as unknown as Message
}

function toolExchange(id: string, callID: string): Message {
  return {
    id,
    role: "assistant",
    content: [
      { type: "tool-call", id: callID, name: "read", input: { path: "a.ts" } },
      { type: "tool-result", id: callID, name: "read", result: { type: "text", value: "content" } },
    ],
  } as unknown as Message
}

test("parseCommandText splits subcommand and passes focus through", () => {
  assert.deepEqual(parseCommandText("cz", "stats"), { sub: "stats", rest: "" })
  assert.deepEqual(parseCommandText("cz", "Sweep 3"), { sub: "sweep", rest: "3" })
  assert.deepEqual(parseCommandText("cz-compress", "keep the math"), { sub: "compress", rest: "keep the math" })
  assert.deepEqual(parseCommandText("cz", ""), { sub: "help", rest: "" })
})

test("formatters render compact tokens, durations and bars", () => {
  assert.equal(fmtTokens(842), "842")
  assert.equal(fmtTokens(12_300), "12.3K")
  assert.equal(fmtTokens(1_200_000), "1.2M")
  assert.equal(fmtDuration(320), "320 ms")
  assert.equal(fmtDuration(1400), "1.4 s")
  assert.equal(fmtDuration(125_000), "2m 5s")
  assert.equal(barCells(0.5, 10).length, 10)
})

test("help lists subcommands and flips the compress row", () => {
  const withCompress = handleCommand({ name: "cz", text: "help" }, { state: state(), config: cfg() })
  assert.match(withCompress.report, /cz-compress/)
  const denied = cfg()
  denied.compress.permission = "deny"
  const without = handleCommand({ name: "cz", text: "help" }, { state: state(), config: denied })
  assert.doesNotMatch(without.report, /cz-compress/)
  const unknown = handleCommand({ name: "cz", text: "wat" }, { state: state(), config: cfg() })
  assert.match(unknown.report, /Unknown subcommand "wat"/)
})

test("manual toggles and clears any queued trigger", () => {
  const s = state()
  const config = cfg()
  const on = handleCommand({ name: "cz", text: "manual on" }, { state: s, config })
  assert.equal(s.manual, "active")
  assert.match(on.report, /ON/)
  const off = handleCommand({ name: "cz", text: "manual off" }, { state: s, config })
  assert.equal(s.manual, false)
  assert.match(off.report, /OFF/)
  s.pendingTrigger = "something"
  handleCommand({ name: "cz", text: "manual on" }, { state: s, config })
  assert.equal(s.pendingTrigger, undefined)
  const bad = handleCommand({ name: "cz", text: "manual maybe" }, { state: s, config })
  assert.match(bad.report, /Unrecognized/)
})

test("compress queues a trigger with the marker and focus", () => {
  const s = state()
  const config = cfg()
  makeBlock(s, 1)
  const result = handleCommand({ name: "cz-compress", text: "keep the sizing math" }, { state: s, config })
  assert.equal(s.manual, "compress-pending")
  assert.ok(s.pendingTrigger?.includes(TRIGGER_MARKER))
  assert.ok(s.pendingTrigger?.includes("keep the sizing math"))
  assert.ok(s.pendingTrigger?.includes(formatBlockRef(1)))
  assert.match(result.report, /focus/)

  const denied = cfg()
  denied.compress.permission = "deny"
  const s2 = state()
  const blocked = handleCommand({ name: "cz", text: "compress" }, { state: s2, config: denied })
  assert.match(blocked.report, /disabled/)
  assert.equal(s2.pendingTrigger, undefined)
})

test("decompress lists, releases and re-applies targets", () => {
  const s = state()
  const config = cfg()
  const live = new Set(["m-a", "m-b", "origin"])
  makeBlock(s, 2, { originMessageId: "origin" })

  const listed = handleCommand({ name: "cz", text: "decompress" }, { state: s, config, liveMessageIds: live })
  assert.match(listed.report, /Active summary blocks:/)
  assert.match(listed.report, /test topic/)

  const missing = handleCommand({ name: "cz", text: "decompress 9" }, { state: s, config, liveMessageIds: live })
  assert.match(missing.report, /does not exist/)

  const bad = handleCommand({ name: "cz", text: "decompress abc" }, { state: s, config, liveMessageIds: live })
  assert.match(bad.report, /Enter a summary number/)

  const released = handleCommand({ name: "cz", text: "decompress 2" }, { state: s, config, liveMessageIds: live })
  assert.match(released.report, /released/)
  assert.equal(s.blocks["2"]!.active, false)
  assert.equal(s.blocks["2"]!.userReleased, true)

  const again = handleCommand({ name: "cz", text: "decompress 2" }, { state: s, config, liveMessageIds: live })
  assert.match(again.report, /already released/)

  const reapplied = handleCommand({ name: "cz", text: "recompress 2" }, { state: s, config, liveMessageIds: live })
  assert.match(reapplied.report, /re-applied/)
  assert.equal(s.blocks["2"]!.active, true)
  assert.equal(s.blocks["2"]!.userReleased, false)
})

test("sweep archives calls since the last user message", () => {
  const s = state()
  const config = cfg()
  const messages: Message[] = [
    user("go"),
    toolExchange("a1", "c1"),
    user("and then"),
    toolExchange("a2", "c2"),
    toolExchange("a3", "c3"),
  ]
  const result = handleCommand({ name: "cz", text: "sweep" }, { state: s, config, messages })
  assert.match(result.report, /Swept 2 call\(s\)/)
  assert.ok(s.callArchive["c2"])
  assert.equal(s.callArchive["c1"], undefined)

  const s2 = state()
  const one = handleCommand({ name: "cz", text: "sweep 1" }, { state: s2, config, messages })
  assert.match(one.report, /Swept 1 call\(s\)/)
  assert.ok(s2.callArchive["c3"])
})

test("store lists and searches the archive", () => {
  const s = state()
  const config = cfg()
  const empty = handleCommand({ name: "cz", text: "store" }, { state: s, config })
  assert.match(empty.report, /empty/)
  s.archive.push({
    id: "zip-0001",
    kind: "omitted-read",
    reason: "edited",
    tool: "read",
    path: "src/a.ts",
    chars: 42,
    placeholder: "stub",
    madeAt: 1,
  })
  const listed = handleCommand({ name: "cz", text: "store" }, { state: s, config })
  assert.match(listed.report, /zip-0001/)
  const hit = handleCommand({ name: "cz", text: "store src/a" }, { state: s, config })
  assert.match(hit.report, /zip-0001/)
  const miss = handleCommand({ name: "cz", text: "store zzz" }, { state: s, config })
  assert.match(miss.report, /Nothing in the archive matches zzz/)
})

test("gc and stats use the injected helpers", () => {
  const s = state()
  const config = cfg()
  makeBlock(s, 1)
  let gcCalls = 0
  const gc = () => {
    gcCalls += 1
    return { removedSessions: 2, removedDirs: 1, skipped: false }
  }
  const allTime = () => ({ freedTotal: 5000, blocks: 3, archiveEntries: 9, sessions: 4 })
  const gcResult = handleCommand({ name: "cz", text: "gc" }, { state: s, config, gc })
  assert.equal(gcCalls, 1)
  assert.match(gcResult.report, /removed 2 stale session/)

  const stats = handleCommand({ name: "cz", text: "stats" }, { state: s, config, allTime })
  assert.match(stats.report, /This session:/)
  assert.match(stats.report, /All sessions:/)
  assert.match(stats.report, /5K/)

  const noHelpers = handleCommand({ name: "cz", text: "gc" }, { state: s, config })
  assert.match(noHelpers.report, /skipped/)
})

test("off and on toggle the plugin through the config writer", () => {
  const s = state()
  const config = cfg()
  const written: Array<{ key: string[]; value: unknown }> = []
  const deps = {
    state: s,
    config,
    writeConfig: (key: string[], value: unknown) => {
      written.push({ key, value })
    },
  }
  const off = handleCommand({ name: "cz", text: "off" }, deps)
  assert.deepEqual(written[0], { key: ["enabled"], value: false })
  assert.equal(config.enabled, false)
  assert.match(off.report, /OFF/)
  const blocked = handleCommand({ name: "cz-compress", text: "" }, deps)
  assert.match(blocked.report, /OFF/)
  const on = handleCommand({ name: "cz", text: "on" }, deps)
  assert.deepEqual(written[1], { key: ["enabled"], value: true })
  assert.equal(config.enabled, true)
  assert.match(on.report, /ON again/)
  const noWriter = handleCommand({ name: "cz", text: "off" }, { state: s, config })
  assert.match(noWriter.report, /No config writer/)
})

test("context report renders bars and totals", () => {
  const s = state()
  const config = cfg()
  const messages = [user("hello world"), toolExchange("a1", "c1")]
  const missing = handleCommand({ name: "cz", text: "context" }, { state: s, config })
  assert.match(missing.report, /No conversation snapshot/)
  const report = handleCommand({ name: "cz", text: "context" }, { state: s, config, messages })
  assert.match(report.report, /System/)
  assert.match(report.report, /Total in view/)
})

test("notify changes level and channel through the config writer", () => {
  const s = state()
  const config = cfg()
  const writes: Array<[string[], unknown]> = []
  const deps = {
    state: s,
    config,
    writeConfig: (keyPath: string[], value: unknown) => {
      writes.push([keyPath, value])
    },
  }
  const shown = handleCommand({ name: "cz", text: "notify" }, deps)
  assert.match(shown.report, /Notifications: (off|minimal|detailed) \(via (chat|toast)\)/)
  config.notification = "detailed"
  config.notificationType = "chat"
  const changed = handleCommand({ name: "cz", text: "notify off toast" }, deps)
  assert.match(changed.report, /off \(via toast\)/)
  assert.deepEqual(writes, [
    [["notification"], "off"],
    [["notificationType"], "toast"],
  ])
  const bad = handleCommand({ name: "cz", text: "notify loud" }, deps)
  assert.match(bad.report, /Unknown notification setting/)
  const noWriter = handleCommand({ name: "cz", text: "notify off" }, { state: s, config: cfg() })
  assert.match(noWriter.report, /No config writer/)
})
