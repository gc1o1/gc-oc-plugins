
import test from "node:test"
import assert from "node:assert/strict"

import { baseConfig } from "../src/config.js"
import type { Message } from "../src/core/messages.js"
import { dropDuplicateNotices } from "../src/view/prune.js"

function textPart(text: string) {
  return { type: "text" as const, text }
}

function user(id: string, text: string): Message {
  return { id, role: "user", content: [textPart(text)] }
}

function asst(id: string, text: string): Message {
  return { id, role: "assistant", content: [textPart(text)] }
}

function system(id: string, text: string): Message {
  return { id, role: "system", content: [textPart(text)] }
}

const big = "catalog notice line\n".repeat(70) // ~1470 chars
const small = "short notice line\n".repeat(17) // ~306 chars

test("byte-identical large notices are deduplicated keep-first", () => {
  const messages = [
    user("m1", "start"),
    user("m2", big),
    system("m3", big),
    asst("m4", "ok"),
    user("m5", "end"),
  ]
  const out = dropDuplicateNotices(messages, { minChars: 1024 })
  assert.deepEqual(out.map((m) => m.id), ["m1", "m2", "m4", "m5"])
})

test("near-duplicate notices are both kept", () => {
  const changed = `x${big.slice(1)}`
  const out = dropDuplicateNotices([user("m1", big), user("m2", changed)], { minChars: 1024 })
  assert.deepEqual(out.map((m) => m.id), ["m1", "m2"])
})

test("short duplicates are kept below minChars", () => {
  const out = dropDuplicateNotices([user("m1", small), system("m2", small)], { minChars: 1024 })
  assert.deepEqual(out.map((m) => m.id), ["m1", "m2"])
})

test("the final message is never dropped", () => {
  const out = dropDuplicateNotices([user("m1", big), user("m2", big)], { minChars: 1024 })
  assert.deepEqual(out.map((m) => m.id), ["m1", "m2"])
})

test("assistant and tool-bearing messages are untouched", () => {
  const out = dropDuplicateNotices([asst("m1", big), asst("m2", big)], { minChars: 1024 })
  assert.deepEqual(out.map((m) => m.id), ["m1", "m2"])

  const toolBearing: Message[] = [
    { id: "m1", role: "user", content: [textPart(big), { type: "tool-call", id: "c1", name: "read", input: {} }] },
    { id: "m2", role: "user", content: [textPart(big), { type: "tool-call", id: "c1", name: "read", input: {} }] },
  ]
  assert.deepEqual(dropDuplicateNotices(toolBearing, { minChars: 1024 }).map((m) => m.id), ["m1", "m2"])

  const synthetic = [system("msg_cz_a", big), system("msg_cz_b", big)]
  assert.deepEqual(dropDuplicateNotices(synthetic, { minChars: 1024 }).map((m) => m.id), ["msg_cz_a", "msg_cz_b"])
})

test("custom minChars applies and the defaults are sane", () => {
  const out = dropDuplicateNotices(
    [user("m1", small), user("m2", small), user("m3", "tail")],
    { minChars: 50 },
  )
  assert.deepEqual(out.map((m) => m.id), ["m1", "m3"])
  assert.equal(baseConfig().compress.dedupeNotices, true)
  assert.equal(baseConfig().compress.dedupeNoticesMinChars, 1024)
})
