import { test } from "node:test"
import assert from "node:assert/strict"

import { modelKeyOf, clearForeignMetadata, scrubResidue } from "../src/view/strip.ts"

const A = (s: string | number): string => `@${s}@` // at-sign token builder
const BLOCK = (n: number): string => `@b${n}@`

// Call-syntax close tags are assembled from fragments here: literal close
// tags in source have proven unreliable (see the note in src/view/strip.ts).
const PARAM_CLOSE = "<" + "/parameter>"
const FN_CLOSE = "<" + "/function>"

test("hallucinated function-call blocks are removed from prose", () => {
  const call = '<function=compress><parameter=content>[{"startId": "@1@", "endId": "@2@"}]' + PARAM_CLOSE + FN_CLOSE
  const text = ["before", call, "after"].join("\n")
  assert.equal(scrubResidue(text), "before\n\nafter")
})

test("a fence holding nothing but a hallucinated call is a leak and is dropped", () => {
  const call = '<function=compress><parameter=content>[]' + PARAM_CLOSE + FN_CLOSE
  const text = ["```", call, "```", "after"].join("\n")
  assert.equal(scrubResidue(text), "after")
})

test("hidden reminder blocks are removed from prose", () => {
  const text = ["before", "<context-zip-reminder>", "nudge body", "</context-zip-reminder>", "after"].join("\n")
  assert.equal(scrubResidue(text), "before\n\nafter")
})

test("legacy hidden blocks and tags are removed too", () => {
  const text = ["x", "<dcp-system-reminder>", "old", "</dcp-system-reminder>", "<dcp-message-id>y</dcp-message-id>", "z"].join("\n")
  assert.equal(scrubResidue(text), "x\n\n\nz")
})

test("fenced code blocks are quotes and survive byte-identical", () => {
  const fence = ["```ts", `const id = "${A(3)}";`, "<context-zip-reminder>", "inside fence", "</context-zip-reminder>", "```"].join("\n")
  const text = `${fence}\nprose ${A(4)} end`
  const out = scrubResidue(text)
  assert.ok(out.startsWith(fence))
  assert.ok(out.endsWith("prose  end"))
})

test("tilde fences and closers of at least the opener length work", () => {
  const text = ["~~~~", "keep", "~~~", "still fenced", "~~~~", `after ${BLOCK(2)}`].join("\n")
  const out = scrubResidue(text)
  assert.ok(out.includes("still fenced"))
  assert.ok(out.endsWith("after"))
})

test("inline code spans are protected quotes", () => {
  const text = `mention \`${A(12)}\` and \`<context-zip-reminder>\` but strip ${BLOCK(7)} outside`
  const out = scrubResidue(text)
  assert.ok(out.includes(`\`${A(12)}\``))
  assert.ok(out.includes("`<context-zip-reminder>`"))
  assert.ok(out.includes("but strip  outside"))
})

test("comment-wrapped refs and priority labels are removed in prose", () => {
  const text = [`lead <!--${A(5)} [high]-->`, `tail ${A(6)} [low]`, `blocked ${A("blocked")} here`, `block ${BLOCK(1)} gone`].join("\n")
  const out = scrubResidue(text)
  assert.ok(!out.includes(A(5)))
  assert.ok(!out.includes(A(6)))
  assert.ok(!out.includes(A("blocked")))
  assert.ok(!out.includes(BLOCK(1)))
})

test("trailing injected lines and hallucinated parameter suffixes are stripped", () => {
  const text = `answer\n${A(9)}\n`
  assert.equal(scrubResidue(text), "answer")
  const closer = "<" + "/parameter>"
  assert.equal(scrubResidue(`answer\nm0001${closer}`), "answer")
  assert.equal(scrubResidue(`answer\n${A(3)} [high]\n`), "answer")
})

test("stripping never fabricates empty code spans and trims trailing whitespace", () => {
  const out = scrubResidue(`plain ${A(1)} text   \n\n`)
  assert.ok(!out.includes("``"))
  assert.equal(out, "plain  text")
})

test("foreign model metadata is stripped from parts without touching content", () => {
  const parts = [
    { type: "text" as const, text: "keep", metadata: { reasoning: { signature: "x" } }, providerMetadata: { p: {} } },
    { type: "text" as const, text: "same" },
  ]
  const out = clearForeignMetadata(parts)
  assert.equal(out[0].text, "keep")
  assert.equal("metadata" in out[0], false)
  assert.equal("providerMetadata" in out[0], false)
  assert.deepEqual(out[1], parts[1])
  assert.equal("metadata" in parts[0], true) // input untouched
})

test("model identity extraction tolerates absent metadata", () => {
  assert.equal(modelKeyOf({}), undefined)
  assert.equal(modelKeyOf({ metadata: { model: { providerID: "p", id: "m" } } }), "p/m")
  assert.equal(modelKeyOf({ metadata: { providerID: "p", modelID: "m" } }), "p/m")
  assert.equal(modelKeyOf({ metadata: { modelID: "m" } }), "m")
})