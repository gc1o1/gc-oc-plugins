import test from "node:test"
import assert from "node:assert/strict"

import { baseConfig, type Config } from "../src/config.js"
import { newSessionData, type SessionData, type SummaryBlock } from "../src/store/state.js"
import { buildRpcSnapshot } from "../src/ui/snapshot.js"
import { formatMessageRef } from "../src/core/ids.js"
import type { Message } from "../src/core/messages.js"

function cfg(): Config {
  return baseConfig()
}

function session(): SessionData {
  const state = newSessionData(`t-snap-${Math.random().toString(36).slice(2)}`)
  state.lastRaw = {
    messages: [
      { id: "m1", role: "user", content: [{ type: "text", text: "hello" }] } as unknown as Message,
    ],
    rawIndexById: new Map([["m1", 0]]),
  }
  return state
}

function makeBlock(state: SessionData, blockNo: number, opts?: Partial<SummaryBlock>): void {
  state.blocks[String(blockNo)] = {
    blockNo,
    batchNo: 1,
    active: true,
    userReleased: false,
    mode: "range",
    topic: "topic",
    startRef: formatMessageRef(1),
    endRef: formatMessageRef(2),
    anchorId: "m1",
    containedBlocks: [],
    absorbedBlocks: [],
    absorbedInto: [],
    newMessages: ["m1"],
    newCalls: [],
    allMessages: ["m1"],
    allCalls: [],
    sourceTokens: 100,
    resultTokens: 10,
    madeAt: 1,
    summary: "summary",
    ...opts,
  }
  state.liveBlocks.push(blockNo)
}

function assertNoUndefinedKeys(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoUndefinedKeys(item, `${path}[${index}]`))
    return
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      assert.notEqual(item, undefined, `${path}.${key} is undefined-valued`)
      assertNoUndefinedKeys(item, `${path}.${key}`)
    }
  }
}

test("snapshot never carries undefined-valued keys (strict output validation)", () => {
  const state = session()
  makeBlock(state, 1) // no elapsedMs on purpose
  const snap = buildRpcSnapshot(state, cfg())
  assertNoUndefinedKeys(snap, "snapshot")
  assert.ok(!("blockedReason" in snap))
  assert.equal(snap.targets.length, 1)
  assert.ok(!("elapsedMs" in snap.targets[0]!))
})

test("snapshot reports the blocked reason only when compression is disabled", () => {
  const state = session()
  const config = cfg()
  config.compress.permission = "deny"
  const snap = buildRpcSnapshot(state, config)
  assert.equal(snap.canCompress, false)
  assert.equal(typeof snap.blockedReason, "string")
  assertNoUndefinedKeys(snap, "snapshot")
})

test("snapshot surfaces notification settings and plugin power", () => {
  const state = session()
  const config = cfg()
  config.notification = "detailed"
  config.notificationType = "toast"
  config.enabled = false
  const snap = buildRpcSnapshot(state, config)
  assert.equal(snap.notification, "detailed")
  assert.equal(snap.notificationType, "toast")
  assert.equal(snap.pluginEnabled, false)
  assert.equal(snap.context.total, snap.context.system + snap.context.user + snap.context.assistant + snap.context.tools)
})
