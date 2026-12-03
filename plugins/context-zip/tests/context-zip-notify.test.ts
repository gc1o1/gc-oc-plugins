// Compression notifications must name the session they happened in — by its
// human-readable title — since toasts are global and without the name the
// reader cannot tell where the compression occurred. The first row is just
// the session title, the next row the previous context size -> the new
// context size. The toast title already carries the plugin name, so the body
// never repeats it; chunk-level detail stays behind the detailed level.

import { test } from "node:test"
import assert from "node:assert/strict"

import { notifyCompression } from "../src/ui/notify.js"
import type { CompressResult } from "../src/tools/compress.js"

const SESSION_TITLE = "Fix compression notifications"

function result(): CompressResult {
  return {
    messageCount: 3,
    blocks: [
      { blockNo: 1, batchNo: 4, mode: "range", topic: "backtest", sourceTokens: 12000, resultTokens: 900 },
      { blockNo: 2, batchNo: 4, mode: "message", topic: "logs", sourceTokens: 400, resultTokens: 100 },
    ],
    issues: [],
    text: "backtest: ran the grid search\nmore detail",
    sizes: {
      chunkBefore: 13900,
      chunkAfter: 1000,
      chunkOriginal: 20000,
      contextBefore: 145000,
      contextAfter: 132100,
    },
  }
}

test("minimal compression notification names the session by title", () => {
  const notification = notifyCompression(result(), { level: "minimal", sessionLabel: SESSION_TITLE })
  assert.ok(notification)
  assert.match(notification.chat, new RegExp(SESSION_TITLE))
  assert.match(notification.toast.message, new RegExp(SESSION_TITLE))
})

test("detailed compression notification names the session by title", () => {
  const notification = notifyCompression(result(), {
    level: "detailed",
    sessionLabel: SESSION_TITLE,
    batchTopic: "backtest runs",
    echoSummaries: true,
  })
  assert.ok(notification)
  assert.match(notification.chat, new RegExp(SESSION_TITLE))
  // The toast truncates to its first lines; the session name must survive that.
  const shown = notification.toast.message.split("\n")
  assert.match(shown[0], new RegExp(SESSION_TITLE))
})

test("the session label is rendered as given (ID fallback passes through)", () => {
  const notification = notifyCompression(result(), { level: "minimal", sessionLabel: "ses_2f9a4c1b" })
  assert.ok(notification)
  assert.match(notification.chat, /ses_2f9a4c1b/)
})

test("minimal notifications are the session title and the context sizes", () => {
  const notification = notifyCompression(result(), { level: "minimal", sessionLabel: SESSION_TITLE })
  assert.ok(notification)
  // First row: just the session title. Next row: previous context size -> new
  // context size. No plugin name and no chunk row.
  assert.equal(notification.chat, `${SESSION_TITLE}\n145K \u2192 132.1K`)
  assert.equal(notification.chat, notification.toast.message)
})

test("notification bodies never repeat the plugin name from the toast title", () => {
  for (const level of ["minimal", "detailed"] as const) {
    const notification = notifyCompression(result(), { level, sessionLabel: SESSION_TITLE })
    assert.ok(notification)
    assert.equal(notification.toast.title, "context-zip")
    assert.ok(!notification.chat.includes("context-zip"), notification.chat)
    assert.ok(!notification.toast.message.includes("context-zip"), notification.toast.message)
  }
})

test("the chunk percentage is taken against the original size", () => {
  const folded = result()
  folded.sizes = {
    chunkBefore: 15000,
    chunkAfter: 3600,
    chunkOriginal: 100000,
    contextBefore: 200000,
    contextAfter: 188600,
  }
  // The chunk equation is detailed-level; minimal keeps just the sizes.
  const notification = notifyCompression(folded, { level: "detailed", sessionLabel: SESSION_TITLE })
  assert.ok(notification)
  // 3600 / 100000 * 100 = 3.6% — not 3600 / 15000. The detailed row carries
  // both the token sizes and the percentage of the original.
  assert.ok(
    notification.chat.includes("chunk 15K \u2192 3.6K (3.6% of 100K original)"),
    notification.chat,
  )
})

test("without an original size the new chunk size is shown as tokens", () => {
  const folded = result()
  folded.sizes.chunkOriginal = 0
  const notification = notifyCompression(folded, { level: "detailed", sessionLabel: SESSION_TITLE })
  assert.ok(notification)
  assert.ok(notification.chat.includes("chunk 13.9K \u2192 1K"), notification.chat)
})

test("detailed notifications spell out the whole fold equation", () => {
  const notification = notifyCompression(result(), { level: "detailed", sessionLabel: SESSION_TITLE })
  assert.ok(notification)
  const rows = notification.chat.split("\n")
  assert.equal(rows[0], SESSION_TITLE)
  assert.equal(rows[1], "145K \u2192 132.1K")
  assert.ok(
    notification.chat.includes("chunk 13.9K \u2192 1K (5% of 20K original)"),
    notification.chat,
  )
  assert.ok(notification.chat.includes("\u2192 Batch #4"), notification.chat)
})

test("off level and empty results stay silent", () => {
  assert.equal(notifyCompression(result(), { level: "off", sessionLabel: SESSION_TITLE }), undefined)
  const empty = result()
  empty.blocks = []
  assert.equal(notifyCompression(empty, { level: "minimal", sessionLabel: SESSION_TITLE }), undefined)
})
