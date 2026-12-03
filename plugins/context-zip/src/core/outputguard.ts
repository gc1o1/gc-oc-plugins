// Output is a trust boundary, not a Markdown document: quoting a reserved
// artifact must not exempt it from filtering. The history scrubber deliberately
// preserves quotes; it is therefore NOT suitable for this boundary.
//
// The guard removes reserved ENVELOPES with their payload and never amputates
// prose at an unmatched delimiter. An opener at line start is a truncated
// envelope: its payload is withheld up to the paragraph. An opener written
// mid-prose is a quote: its tag is defanged (the angle brackets become
// lookalike brackets) and the reply continues. Trailing tag fragments and
// interrupted compression JSON are bounded to their paragraph the same way.

import { CALL_JSON, WRAP_JSON, extractObject, salvageFrom, type SalvagedCall } from "./salvage.js"

const BT = String.fromCharCode(96)
const DEFANG_OPEN = "\u3008"
const DEFANG_CLOSE = "\u3009"

const NAMES = "(?:[a-z]+:)?(?:invoke|function_calls|function|parameter|tool_calls|tool_call|tool_use|tool_result)|(?:context-zip|dcp)[a-z0-9-]*"
const TAG = new RegExp("\\x3c(/?)(" + NAMES + ")(?=[=\\s\\x3e])[^\\x3e]*\\x3e", "gi")
const REF =
  /(?:\x3c!--\s*@(?:b[1-9]\d*|blocked|[1-9]\d*)@\s*(?:\[(?:low|medium|high)\])?\s*--\x3e)|(?<=^|[\s([{"'])@(?:b[1-9]\d*|blocked|[1-9]\d*)@(?:\s*\[(?:low|medium|high)\])?/gim
const PARTIAL = /\x3c\/?(?:[a-z]+:)?[a-z_-]*(?:[=\s][^\x3e]*)?$/i
const PARAGRAPH = /\n[\t ]*\n/
const EMPTY_FENCE = new RegExp("(^|\\n)[ \\t]*(" + BT + "{3,}|~{3,})[ \\t]*\\n\\s*\\2[ \\t]*\\n?", "g")
const ALMOST_EMPTY = new RegExp("^[" + BT + "~\\s]*$")
const FENCE_OPEN = new RegExp("^ {0,3}(" + BT + "{3,}|~{3,})(.*)$")
const FENCE_CLOSE = new RegExp("^ {0,3}(" + BT + "{3,}|~{3,})\\s*$")
const INLINE_CODE = new RegExp("(" + BT + "+)(?=\\S)([\\s\\S]*?[^" + BT + "\\s])\\1", "g")

const RESERVED_TOOLS = ["invoke", "function_calls", "function", "parameter", "tool_calls", "tool_call", "tool_use", "tool_result"]
const RESERVED_FAMILIES = ["context-zip", "dcp"]

/** What the guard removed: every excision (envelope spans and compression
 *  JSON) as best-effort { at, size } offsets in the text the cut applied to,
 *  and whether an interrupted JSON fragment ran to the end of the text. */
export interface StripDetail {
  cuts: Array<{ at: number; size: number }>
  tail: boolean
  /** True when (part of) the strip was fold-status narration sentences. */
  narration?: boolean
}

export interface ScrubInfo extends StripDetail {
  text: string
  /** True when the scrub changed or emptied the text. */
  scrubbed: boolean
  /** A context-zip call written as text, replayable as a real tool call. */
  salvage?: SalvagedCall
  /** Fold-status narration sentences were stripped (scrubNarration opt-in). */
  narration: boolean
}

/** Output-guard events surfaced to the agent loop (index.ts): strips are made
 *  visible (toast/log) and emptied turns can be recovered automatically. */
export interface GuardEvents {
  /** The guard removed reserved content from a text section. */
  strip?: (data: { salvaged: boolean }, detail: StripDetail) => void
  /** The response produced no visible text and no tool call (dead turn). */
  emptyTurn?: (kind: string) => void
  /** Opt-in (config scrubNarration): strip fold-status narration sentences
   *  from visible text. Read at scrub time; never applied to reasoning. */
  scrubNarration?: boolean
}

/** A trailing tag fragment counts as reserved when its name is a reserved
 *  envelope name or an interrupted spelling of one (a strict prefix, however
 *  short). Family words (context-zip / dcp) match in either direction; prose
 *  words that merely share a prefix ("functional") are not reserved. */
function isReservedName(name: string): boolean {
  if (name.length < 2) return false
  if (RESERVED_TOOLS.some((word) => word === name || word.startsWith(name))) return true
  return RESERVED_FAMILIES.some((word) => word.startsWith(name) || name.startsWith(word))
}

/** The whitespace-only line lead before `at` (empty at a line start). */
function lineLead(text: string, at: number): string {
  return text.slice(text.lastIndexOf("\n", at - 1) + 1, at)
}

interface Span {
  start: number
  end: number
}

/** Reserved envelopes WITH their payload (matched opener to matching closer,
 *  nested envelopes included), stray closers and stray self-closing tokens.
 *  An unmatched opener splits by position: at line start it is a truncated
 *  envelope whose payload is withheld up to the paragraph; mid-prose it is a
 *  quote — only its tag token is defanged and the reply continues. */
function envelopePass(text: string): { out: string; cuts: Array<{ at: number; size: number }>; changed: boolean } {
  const drops: Span[] = []
  const defangs: Span[] = []
  const stack: Array<Span & { name: string }> = []
  for (const tag of text.matchAll(TAG)) {
    const name = tag[2]!.toLowerCase()
    const start = tag.index!
    const end = start + tag[0].length
    if (tag[1] === "/") {
      const at = stack.map((entry) => entry.name).lastIndexOf(name)
      if (at >= 0) {
        drops.push({ start: stack[at]!.start, end })
        stack.length = at
      } else if (["invoke", "function"].includes(name) && ["invoke", "function"].includes(stack.at(-1)?.name ?? "")) {
        // Some model templates mix these two spellings for the same envelope.
        drops.push({ start: stack.pop()!.start, end })
      } else {
        drops.push({ start, end }) // a stray closer is removed alone
      }
    } else if (tag[0].endsWith("/>")) {
      drops.push({ start, end }) // a self-closing token is removed alone
    } else {
      stack.push({ name, start, end })
    }
  }
  for (const open of stack) {
    const lead = lineLead(text, open.start)
    if (!/^[\t ]*$/.test(lead)) {
      defangs.push({ start: open.start, end: open.end }) // prose mention: keep the reply
      continue
    }
    // Truncated envelope: withhold its payload up to the paragraph separator
    // (which survives; the fragment's own line break folds into it).
    const sep = PARAGRAPH.exec(text.slice(open.end))
    const end = sep === null ? text.length : open.end + sep.index + 1
    drops.push({ start: open.start - lead.length, end })
  }
  drops.sort((a, b) => a.start - b.start)
  const merged: Span[] = []
  for (const span of drops) {
    const last = merged.at(-1)
    if (last !== undefined && span.start <= last.end) last.end = Math.max(last.end, span.end)
    else merged.push({ ...span })
  }
  const defang = new Map<number, string>()
  for (const span of defangs) {
    if (merged.some((drop) => drop.start <= span.start && span.end <= drop.end)) continue
    defang.set(span.start, DEFANG_OPEN)
    defang.set(span.end - 1, DEFANG_CLOSE)
  }
  const dropped = new Uint8Array(text.length)
  for (const span of merged) dropped.fill(1, span.start, span.end)
  const parts: string[] = []
  for (let i = 0; i < text.length; i++) {
    if (dropped[i]) continue
    parts.push(defang.get(i) ?? text[i])
  }
  const out = parts.join("")
  const cuts = merged.filter((span) => span.end > span.start).map((span) => ({ at: span.start, size: span.end - span.start }))
  return { out, cuts, changed: out !== text }
}

/** Fenced code blocks and single-line inline code spans are protected quotes
 *  (the request-side scrubber treats them the same way). */
function quoteRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  let prose = true
  let fenceChar = ""
  let fenceLen = 0
  let fenceStart = 0
  let offset = 0
  for (const line of text.split("\n")) {
    const lineEnd = Math.min(offset + line.length + 1, text.length)
    if (!prose) {
      const close = FENCE_CLOSE.exec(line)
      if (close !== null && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) {
        ranges.push([fenceStart, lineEnd])
        prose = true
      }
      offset = lineEnd
      continue
    }
    const open = FENCE_OPEN.exec(line)
    const info = open?.[2] ?? ""
    const invalidBacktick = open?.[1]!.startsWith(BT) && info.includes(BT)
    if (open !== null && !invalidBacktick) {
      fenceChar = open[1]![0]!
      fenceLen = open[1]!.length
      fenceStart = offset
      prose = false
    }
    offset = lineEnd
  }
  if (!prose) ranges.push([fenceStart, text.length])
  for (const match of text.matchAll(INLINE_CODE)) {
    if (match[0].includes("\n")) continue
    const start = match.index!
    const end = start + match[0].length
    if (ranges.some(([a, b]) => start < b && end > a)) continue
    ranges.push([start, end])
  }
  return ranges
}

export function scrubOutput(text: string): string {
  return scrubOutputInfo(text).text
}

// Fold-status narration ("Compressed the resolved research (14 messages) into a
// summary block — context is back near target.", "The fold landed.") and
// decision narration about the checkpoint ("Window is already near the fold
// target … folding them would be a shallow rewrite, so I'll continue.", "Nothing
// older remains foldable.") are stripped from visible text ONLY when the
// scrubNarration option is on. The patterns are deliberately tight: a
// sentence-initial past-tense fold verb with a determiner/count object and a
// housekeeping cue, a context-status claim, a fold-status claim, a window/size
// status claim, a gerund fold decision, or a nothing-to-fold claim. Explanatory
// prose ("It compresses resolved history into a summary block.") never matches.
// Quotes are skipped via quoteRanges, so a quoted example keeps its bytes.
const NARRATION_PATTERNS: readonly RegExp[] = [
  /^(?:compressed|folded|re-?distilled|summarized)\s+(?:the|my|our|this|that|these|those|all|both|it|everything|\d+)\b[^.!?…\n]*(?:summary blocks?|compressed (?:blocks?|sections?|history)|into (?:a|the) (?:summary|compressed)|fold targets?|context|windows?|tokens?)[^.!?…\n]*[.!?…]$/i,
  /^(?:the\s+)?context(?:\s+\w+){0,2}\s+(?:is|stays|remains|now)\b[^.!?…\n]*(?:target|ceiling|budget|fold)\b[^.!?…\n]*[.!?…]$/i,
  /^(?:the\s+)?(?:compression|fold|re-?distillation)\b[^.!?…\n]*(?:landed|succeeded|done|complete|created|saved|freed)\b[^.!?…\n]*[.!?…]$/i,
  /^(?:the\s+)?(?:window|budget|context)\b[^.!?…\n]*(?:fold targets?|threshold|ceiling|budget|tokens?)\b[^.!?…\n]*[.!?…]$/i,
  /^(?:folding|compressing|re-?distilling|summarizing)\b[^.!?…\n]*(?:would|will|might|could|should|nothing|remains?|left)\b[^.!?…\n]*[.!?…]$/i,
  /^(?:nothing|no)\b[^.!?…\n]*\b(?:fold\w*|compress\w*)\b[^.!?…\n]*[.!?…]$/i,
]
const SENTENCE = /[^.!?…\n]+[.!?…]+["')\]]*/g

function isNarrationSentence(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length === 0 || trimmed.length > 240) return false
  return NARRATION_PATTERNS.some((pattern) => pattern.test(trimmed))
}

/** Remove fold-status narration sentences from the prose between quotes.
 *  Surviving bytes keep their exact positions: a dropped sentence takes its own
 *  trailing horizontal whitespace, and a sentence alone on its line takes the
 *  whole line. */
function narrationPass(text: string): { out: string; changed: boolean } {
  const quotes = quoteRanges(text)
  const drops: Span[] = []
  for (const sentence of text.matchAll(SENTENCE)) {
    const raw = sentence[0]
    if (!isNarrationSentence(raw)) continue
    const start = sentence.index!
    const end = start + raw.length
    if (quotes.some(([a, b]) => start < b && end > a)) continue
    const lineFrom = text.lastIndexOf("\n", start - 1) + 1
    const lineIsWhitespaceOnly = /^[\t ]*$/.test(text.slice(lineFrom, start))
    let stop = end
    while (stop < text.length && (text[stop] === " " || text[stop] === "\t")) stop++
    let from = start
    if (lineIsWhitespaceOnly && (text[stop] === "\n" || stop === text.length)) {
      // A sentence alone on its line takes the whole line.
      from = lineFrom
      if (text[stop] === "\n") stop++
    } else if (raw !== raw.trimStart()) {
      // The sentence followed whitespace in-line: that whitespace goes with it
      // and its own trailing space stays as the single separator.
      stop = end
    }
    drops.push({ start: from, end: stop })
  }
  drops.sort((a, b) => a.start - b.start)
  const merged: Span[] = []
  for (const span of drops) {
    const last = merged.at(-1)
    if (last !== undefined && span.start <= last.end) last.end = Math.max(last.end, span.end)
    else merged.push({ ...span })
  }
  let out = ""
  let from = 0
  for (const span of merged) {
    out += text.slice(from, span.start)
    from = span.end
  }
  out += text.slice(from)
  return { out, changed: merged.length > 0 }
}

export function scrubOutputInfo(text: string, opts?: { narration?: boolean }): ScrubInfo {
  const envelope = envelopePass(text)
  let out = envelope.out
  let changed = envelope.changed
  const cuts: Array<{ at: number; size: number }> = [...envelope.cuts]

  // A tag may be interrupted before even its opening '>' is generated. Only a
  // reserved fragment goes (a strict prefix of an envelope name); a prose word
  // that merely shares a prefix survives.
  out = out.replace(PARTIAL, (fragment) => {
    const name = fragment.replace(/^\x3c\/?(?:[a-z]+:)?/i, "").split(/[=\s]/, 1)[0]!.toLowerCase()
    if (!isReservedName(name)) return fragment
    changed = true
    return ""
  })

  // Reference markers are internal plumbing: removed from prose, while fenced
  // code and inline code spans survive verbatim as quotes.
  const quotes = quoteRanges(out)
  {
    let rebuilt = ""
    let from = 0
    for (const match of out.matchAll(REF)) {
      const start = match.index!
      const end = start + match[0].length
      if (quotes.some(([a, b]) => start < b && end > a)) continue
      rebuilt += out.slice(from, start)
      from = end
      changed = true
    }
    out = rebuilt + out.slice(from)
  }

  // Plain JSON is another common way models echo the compress invocation.
  // Only the distinctive compression schema is reserved, not ordinary JSON.
  // Each matched object is excised intact and the text after it survives; an
  // interrupted object is bounded to its paragraph (the separator survives).
  let tail = false
  for (;;) {
    CALL_JSON.lastIndex = 0
    WRAP_JSON.lastIndex = 0
    const bare = CALL_JSON.exec(out)
    const wrap = WRAP_JSON.exec(out)
    const hit = bare !== null && (wrap === null || bare.index <= wrap.index) ? bare : wrap
    if (hit === null) break
    const at = hit.index
    const raw = extractObject(out, at)
    if (raw === undefined) {
      const sep = PARAGRAPH.exec(out.slice(at))
      const lineStart = at === 0 || /[\n\r][\t ]*$/.test(out.slice(0, at))
      // The fragment's own line break folds into the separator when the
      // fragment began at a line start — no doubled blank line is left.
      const end = sep === null ? out.length : at + sep.index + (lineStart ? 1 : 0)
      tail = end >= out.length
      cuts.push({ at, size: end - at })
      out = out.slice(0, at).replace(/[ \t]+$/, "") + out.slice(end)
      changed = true
      break
    }
    cuts.push({ at, size: raw.length })
    out = out.slice(0, at) + out.slice(at + raw.length)
    changed = true
  }

  // Optional (scrubNarration): fold-status narration sentences go, everything
  // else keeps its bytes. Quotes were skipped inside the pass.
  let narrated = false
  if (opts?.narration) {
    const pass = narrationPass(out)
    if (pass.changed) {
      narrated = true
      changed = true
      out = pass.out
    }
  }

  if (changed) {
    // Remove now-empty code quotes left around a stripped envelope.
    out = out.replace(EMPTY_FENCE, "$1")
    out = ALMOST_EMPTY.test(out) ? "" : out.trimEnd()
  }
  // Replayable? A call written as text is recovered as a REAL tool call so
  // the turn can continue instead of dying on an emptied message.
  const salvage = salvageFrom(text)
  return { text: out, scrubbed: out !== text, salvage, cuts, tail, narration: narrated }
}

/** No unvalidated prefix is released: complete text/reasoning sections are
 * inspected before the first visible byte. Bounded buffering fails closed. */
export class OutputBuffer {
  private text = ""
  /** Apply the fold-status narration scrub (visible text only, never reasoning). */
  private readonly narration: boolean
  /** True once any flush released less text than it received. */
  scrubbed = false
  constructor(narration = false) {
    this.narration = narration
  }
  push(delta: string): string {
    if (this.text.length + delta.length > 8 * 1024 * 1024) {
      throw new Error("context-zip output guard: text section exceeds safety limit")
    }
    this.text += delta
    return ""
  }
  flush(): string {
    return this.flushInfo().text
  }
  flushInfo(): ScrubInfo {
    const text = this.text
    this.text = ""
    const info = scrubOutputInfo(text, { narration: this.narration })
    if (info.scrubbed) this.scrubbed = true
    return info
  }
}
