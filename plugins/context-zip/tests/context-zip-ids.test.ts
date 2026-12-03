import { test } from "node:test"
import assert from "node:assert/strict"
import {
  formatArchiveId,
  formatBlockRef,
  formatInjection,
  formatMessageRef,
  formatSummaryFooter,
  isProtectedRef,
  decodeArchiveId,
  decodeBlockRef,
  decodeMessageRef,
  decodeRef,
  SUMMARY_HEADER,
  unwrapReminder,
  unwrapSummary,
  wrapReminder,
  wrapSummary,
} from "../src/core/ids.ts"

test("message refs format and parse", () => {
  assert.equal(formatMessageRef(3), "@3@")
  assert.deepEqual(decodeMessageRef("@3@"), { kind: "message", n: 3, ref: "@3@" })
  assert.equal(decodeMessageRef("@0@"), null)
  assert.equal(decodeMessageRef("4"), null)
  assert.equal(decodeMessageRef("m0001"), null)
  assert.equal(decodeMessageRef("@1.5@"), null)
})

test("block refs format and parse", () => {
  assert.equal(formatBlockRef(2), "@b2@")
  assert.deepEqual(decodeBlockRef("@b2@"), { kind: "block", n: 2, ref: "@b2@" })
  assert.equal(decodeBlockRef("@b0@"), null)
  assert.equal(decodeBlockRef("b2"), null)
})

test("parsing tolerates echo decorations", () => {
  assert.deepEqual(decodeMessageRef("  `@3@`  "), { kind: "message", n: 3, ref: "@3@" })
  assert.deepEqual(decodeMessageRef("<!--@12@ [high]-->"), { kind: "message", n: 12, ref: "@12@" })
  assert.deepEqual(decodeMessageRef("@12@ [low] [high]"), { kind: "message", n: 12, ref: "@12@" })
  assert.deepEqual(decodeRef("@b7@ [medium]"), { kind: "block", n: 7, ref: "@b7@" })
  assert.ok(isProtectedRef(" @BLOCKED@ "))
  assert.ok(!isProtectedRef("@1@"))
})

test("injection lines wrap in a hidden comment", () => {
  assert.equal(formatInjection("@3@", "high"), "\n<!--@3@ [high]-->")
  assert.equal(formatInjection("@3@"), "\n<!--@3@-->")
})

test("summary wrap and unwrap round-trips", () => {
  const stored = wrapSummary("Body line.", 4)
  assert.ok(stored.startsWith(`${SUMMARY_HEADER}\nBody line.`))
  assert.ok(stored.endsWith("\n@b4@"))
  assert.equal(unwrapSummary(stored), "Body line.")

  const empty = wrapSummary("", 1)
  assert.equal(empty, `${SUMMARY_HEADER}\n@1@`.replace("@1@", "@b1@"))
  assert.equal(unwrapSummary(empty), "")

  // Nested block footers are stripped when unwrapping for re-compression.
  const nested = wrapSummary("Inner.", 2)
  assert.equal(unwrapSummary(nested), "Inner.")
  assert.equal(unwrapSummary(`${SUMMARY_HEADER}\nOuter\n\n@b9@`), "Outer")
})

test("summary footers and hidden blocks", () => {
  assert.equal(formatSummaryFooter(8), "\n@b8@")
  const hidden = wrapReminder("first line\nsecond line")
  assert.ok(hidden.startsWith("<context-zip-reminder>\n"))
  assert.ok(hidden.endsWith("</context-zip-reminder>"))
  assert.equal(unwrapReminder(hidden), "first line\nsecond line")
  assert.equal(unwrapReminder("no block here"), null)
})

test("archive ids pad to four digits", () => {
  assert.equal(formatArchiveId(7), "zip-0007")
  assert.equal(formatArchiveId(12345), "zip-12345")
  assert.equal(decodeArchiveId("zip-0007"), 7)
  assert.equal(decodeArchiveId("zip-12"), null)
  assert.equal(decodeArchiveId("other"), null)
})
