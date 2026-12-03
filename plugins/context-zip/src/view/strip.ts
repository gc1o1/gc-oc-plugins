// Residue stripping: remove injected artifacts echoed back by the model.
// Fenced code blocks and inline code spans are quotes — their bytes survive.
// NOTE: every regex atom that needs a backtick is built with BT below, never
// written literally — literal backticks in source have proven unreliable.
// The same holds for call-syntax CLOSE tags: build them from fragments (the
// "<" plus "/" convention below) or regex escapes. A literal close tag inside
// tool-parameter text truncates the call at parse time and spills raw call XML
// into visible output — that spill is the main leak this file exists to clean.

const BT = String.fromCharCode(96)
const NUL = String.fromCharCode(0)

// Call-syntax tag names. Any close tag is assembled as "<" + "/" + name + ">".
const TOOL_TAG_ALT = "invoke|function_calls|function|parameter|tool_calls|tool_call|tool_use|tool_result"

const REF_LINE_RE = /^(?:<!--\s*@(?:b?\d+|blocked)@\s*(?:\[[a-z]+\])?\s*-->|@(?:b\d+|blocked|\d+)@\s*(?:\[[a-z]+\])?)\s*$/
const XML_ID_SUFFIX_RE = /^\s*<[a-z][a-z-]*message-id[^>]*>[\s\S]*<\/[a-z][a-z-]*message-id>\s*$/i
const PARAM_SUFFIX_RE = /^[a-z0-9_.:|-]+<\/parameter>\s*$/
const HIDDEN_BLOCK_RE = /<(?:context-zip|dcp)[a-z0-9-]*[^>\n]*>\n[\s\S]*?\n<\/(?:context-zip|dcp)[a-z0-9-]*[^>\n]*>/g
const INLINE_PAIR_RE = /<(?:context-zip|dcp)[a-z0-9-]*[^>\n]*>[^\n]*?<\/(?:context-zip|dcp)[a-z0-9-]*[^>\n]*>/g
const TAG_RE = /<\/?(?:context-zip|dcp)[a-z0-9-]*[^>\n]*>/gi
const COMMENT_REF_RE = /<!--\s*@(?:b?\d+|blocked)@\s*(?:\[[a-z]+\])?\s*-->/g
const BARE_REF_RE = /(?<=^|[\s([{"'])@(?:b\d+|blocked|\d+)@(?:\s*\[[a-z]+\])?/gm
const PROTECT_TAG_RE = /<protect>([\s\S]*?)<\/protect>/gi

// Hallucinated tool-call syntax (the anti-echo rule in prompts.ts): a full
// call block, the argument envelopes and wrapper tags around its payload.
const FUNCTION_CALL_BLOCK_RE = /<function=[^>\n]*>[\s\S]*?<\/function>/g
const TOOL_ENVELOPE_RE = /<parameter(?:[=\s][^>\n]*)?>[\s\S]*?<\/parameter>|<invoke(?:\s[^>\n]*)?>[\s\S]*?<\/invoke>|<\/?(?:function_calls|tool_call|tool_use|tool_result)(?:\s[^>\n]*)?>/g
// Orphaned fragments of that syntax left on trailing lines of a reply.
const PARAMETER_TAIL_LINE_RE = /^[a-z0-9_.:|-]*(?:<parameter(?:[=\s][^>\n]*)?>|<\/parameter>)\s*$/
const FUNCTION_TAIL_LINE_RE = /^[a-z0-9_.:|-]*(?:<function(?:[=\s][^>\n]*)?>|<\/function>)\s*$/

// Orphan halves of that syntax: openers whose closer never arrived (interrupted
// or convention-mixed calls — a function= opener closed with an invoke closer)
// and stray closers. DCP hit the same class (issues #555/#556) and the lesson
// stuck: orphan halves are exactly the shape that leaks survive scrubbing in.
const ORPHAN_OPEN_RE = new RegExp("<(?:" + TOOL_TAG_ALT + ")(?:[=\\s][^>\\n]*)?>", "g")
const ORPHAN_CLOSE_RE = new RegExp("<" + "/(?:" + TOOL_TAG_ALT + ")>", "g")
const TOOL_SYNTAX_RE = new RegExp("<" + "/?(?:" + TOOL_TAG_ALT + ")(?:[=\\s>])")
// A call-shaped opener (carrying its target or argument) that never closes:
// from it onward the text is a call fragment and its payload. Bare parameter
// and function words are too common in prose to trigger this; those go only as
// orphan tags.
const CUT_OPENER_RE = new RegExp(
  "<(?:invoke|function_calls|tool_calls|tool_call|tool_use|tool_result)(?:[=\\s][^>\\n]*)?>" +
    "|<(?:function|parameter)[=\\s][^>\\n]*?>",
)
// The #555 artifact family: an id-ish token glued to a single call tag. Lines
// with an id survive cleanProse intact so trimArtifactTail can pop them whole
// when they end a message; bare tag-only lines are orphans and go immediately.
const ID_TAG_TAIL_LINE_RE = new RegExp(
  "^[a-z0-9_.:|-]+<(?:/?(?:" + TOOL_TAG_ALT + ")(?:[=\\s][^>]*)?>)$",
  "i",
)
const ARTIFACT_TAIL_LINE_RE = new RegExp(
  "^[a-z0-9_.:|-]*<(?:/?(?:" + TOOL_TAG_ALT + ")(?:[=\\s][^>]*)?>)$",
  "i",
)

const FENCE_OPEN_RE = new RegExp("^ {0,3}(" + BT + "{3,}|~{3,})(.*)$")
const FENCE_CLOSE_RE = new RegExp("^ {0,3}(" + BT + "{3,}|~{3,})\\s*$")
const INLINE_CODE_RE = new RegExp("(" + BT + "+)(?=\\S)([\\s\\S]*?[^" + BT + "\\s])\\1", "g")
const INLINE_MASK_RE = new RegExp(NUL + "(\\d+)" + NUL, "g")
const FENCE_LINE_PREFIX_RE = new RegExp("^\\s*(?:" + BT + "{3,}|~{3,})[^\\n]*\\n?")
const FENCE_LINE_SUFFIX_RE = new RegExp("\\n?\\s*(?:" + BT + "{3,}|~{3,})\\s*$")

export { PROTECT_TAG_RE }

interface Segment {
  text: string
  fenced: boolean
}

/** Split into fenced-code and prose segments; fences are recognized strictly.
 *  Each segment keeps the separator newline at its end, so concatenating the
 *  segments reproduces the input byte for byte. */
function partitionFences(text: string): Segment[] {
  const segments: Segment[] = []
  const lines = text.split("\n")
  let start = 0
  let prose = true
  let fenceChar = ""
  let fenceLen = 0
  const flush = (end: number, fenced: boolean): void => {
    if (end > start) {
      const body = lines.slice(start, end).join("\n") + (end < lines.length ? "\n" : "")
      segments.push({ text: body, fenced })
    }
    start = end
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (prose) {
      const open = FENCE_OPEN_RE.exec(line)
      const info = open?.[2] ?? ""
      const invalidBacktick = open?.[1].startsWith(BT) && info.includes(BT)
      if (open && !invalidBacktick) {
        flush(i, false)
        prose = false
        fenceChar = open[1][0]
        fenceLen = open[1].length
      }
      continue
    }
    const close = FENCE_CLOSE_RE.exec(line)
    if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
      flush(i + 1, true)
      prose = true
    }
  }
  flush(lines.length, !prose)
  return segments
}

/** Inline code spans (paired equal-length backtick runs) are protected quotes. */
function maskInlineCode(text: string): { text: string; spans: string[] } {
  const spans: string[] = []
  const masked = text.replace(INLINE_CODE_RE, (_m, ticks: string, body: string) => {
    if (body.includes("\n")) return _m
    const index = spans.length
    spans.push(`${ticks}${body}${ticks}`)
    return NUL + index + NUL
  })
  return { text: masked, spans }
}

function unmaskInlineCode(text: string, spans: string[]): string {
  return text.replace(INLINE_MASK_RE, (_m, i: string) => spans[Number(i)] ?? "")
}

/** Blank complete call pairs with NUL fill so offsets never shift: index
 *  arithmetic on the result stays valid for the input. */
function blankToolPairs(text: string): string {
  return text
    .replace(TOOL_ENVELOPE_RE, (m) => NUL.repeat(m.length))
    .replace(FUNCTION_CALL_BLOCK_RE, (m) => NUL.repeat(m.length))
}

function stripToolPairs(text: string): string {
  return text.replace(TOOL_ENVELOPE_RE, "").replace(FUNCTION_CALL_BLOCK_RE, "")
}

/** Offset where an unclosed call opener begins in masked text, or -1. */
function unclosedOpenerIndex(masked: string): number {
  return CUT_OPENER_RE.exec(blankToolPairs(masked))?.index ?? -1
}

/** Line-start offset of the prose line holding the first unclosed call opener
 *  (holds are line-granular so inline-code spans stay intact), or -1. */
function proseHoldLine(text: string): number {
  const masked = maskInlineCode(text).text
  const cut = unclosedOpenerIndex(masked)
  if (cut < 0) return -1
  return masked.lastIndexOf("\n", cut) + 1
}

/** Lines trimArtifactTail pops as trailing artifacts. */
function isTailArtifactLine(line: string): boolean {
  return (
    REF_LINE_RE.test(line) ||
    XML_ID_SUFFIX_RE.test(line) ||
    PARAM_SUFFIX_RE.test(line) ||
    PARAMETER_TAIL_LINE_RE.test(line) ||
    FUNCTION_TAIL_LINE_RE.test(line) ||
    ARTIFACT_TAIL_LINE_RE.test(line)
  )
}

/** Id-glued tag tails are left intact here so trimArtifactTail still sees them
 *  with their tags; bare orphan tags are removed like any other residue. */
function isArtifactTailLine(line: string): boolean {
  return ID_TAG_TAIL_LINE_RE.test(line) || XML_ID_SUFFIX_RE.test(line)
}

function cleanProse(text: string): string {
  const { text: masked, spans } = maskInlineCode(text)
  // An unclosed call opener is an interrupted or mis-carved call: everything
  // from it onward is call fragment and payload, and must not survive.
  const cut = unclosedOpenerIndex(masked)
  let out = stripToolPairs(cut >= 0 ? masked.slice(0, cut) : masked)
  out = out
    .split("\n")
    .map((line) => (isArtifactTailLine(line) ? line : line.replace(ORPHAN_OPEN_RE, "").replace(ORPHAN_CLOSE_RE, "")))
    .join("\n")
  out = out.replace(HIDDEN_BLOCK_RE, "")
  out = out.replace(INLINE_PAIR_RE, "")
  out = out.replace(TAG_RE, "")
  out = out.replace(COMMENT_REF_RE, "")
  out = out.replace(BARE_REF_RE, "")
  return unmaskInlineCode(out, spans)
}

function trimArtifactTail(text: string): string {
  let out = text
  for (;;) {
    const lines = out.split("\n")
    while (lines.length > 0) {
      const last = lines[lines.length - 1]
      if (last.trim().length === 0) {
        lines.pop()
        continue
      }
      if (isTailArtifactLine(last)) {
        lines.pop()
        continue
      }
      break
    }
    out = lines.join("\n")
    // a final line that is only an XML id tag may hold trailing prose after a newline
    const nl = out.lastIndexOf("\n")
    if (nl >= 0 && XML_ID_SUFFIX_RE.test(out.slice(nl + 1))) {
      out = out.slice(0, nl)
      continue
    }
    break
  }
  return out
}

function fenceBody(segment: string): string {
  return segment.replace(FENCE_LINE_PREFIX_RE, "").replace(FENCE_LINE_SUFFIX_RE, "")
}

/** A fence body that is nothing but tool-call syntax (malformed halves count)
 *  is a leaked call, not a quote. */
function isLeakFenceBody(body: string): boolean {
  return body.trim().length > 0 && TOOL_SYNTAX_RE.test(body) && cleanProse(body).trim().length === 0
}

/** Remove injected DCP/context-zip artifacts from model-generated text. */
export function scrubResidue(text: string): string {
  if (text.length === 0) return text
  let out = ""
  for (const segment of partitionFences(text)) {
    // A fence holding nothing but hallucinated tool syntax is a leak, not a
    // quote — it goes (malformed halves included); any other fenced content is
    // quoted and kept verbatim.
    if (segment.fenced && isLeakFenceBody(fenceBody(segment.text))) continue
    out += segment.fenced ? segment.text : cleanProse(segment.text)
  }
  out = trimArtifactTail(out)
  return out.replace(/\s+$/, "")
}

/**
 * Streaming companion to scrubResidue (the DCP text-complete lesson applied at
 * the model-output boundary). Feed deltas in, get display-safe text out. Each
 * region leaves as soon as its cleaning is final: complete prose lines at line
 * latency, a fence once it closes (verbatim if it is a quote, dropped if it is
 * a leak), an unclosed call fragment only when its closer arrives or flush()
 * kills it. The result is a pure function of the text, never of the chunking.
 */
export class StreamScrub {
  private buf = ""

  push(delta: string): string {
    this.buf += delta
    return this.take()
  }

  /** End of the text section: whatever is left gets the exact full-text scrub. */
  flush(): string {
    const out = scrubResidue(this.buf)
    this.buf = ""
    return out
  }

  private take(): string {
    const completeEnd = this.buf.lastIndexOf("\n") + 1
    if (completeEnd <= 0) return ""
    let out = ""
    let hold = -1
    let proseStart = 0
    let pos = 0
    let fence: { start: number; char: string; len: number } | null = null
    while (pos < completeEnd) {
      const nl = this.buf.indexOf("\n", pos)
      const line = this.buf.slice(pos, nl)
      const lineEnd = nl + 1
      if (fence !== null) {
        const close = FENCE_CLOSE_RE.exec(line)
        if (close && close[1][0] === fence.char && close[1].length >= fence.len) {
          const seg = this.buf.slice(fence.start, lineEnd)
          if (!isLeakFenceBody(fenceBody(seg))) out += seg
          fence = null
          proseStart = lineEnd
        }
        pos = lineEnd
        continue
      }
      const open = FENCE_OPEN_RE.exec(line)
      const info = open?.[2] ?? ""
      const invalidBacktick = open?.[1].startsWith(BT) && info.includes(BT)
      if (open && !invalidBacktick) {
        const region = this.buf.slice(proseStart, pos)
        const held = proseHoldLine(region)
        if (held >= 0) {
          out += cleanProse(region.slice(0, held))
          hold = proseStart + held
          break
        }
        out += cleanProse(region)
        fence = { start: pos, char: open[1][0], len: open[1].length }
        proseStart = lineEnd
        pos = lineEnd
        continue
      }
      pos = lineEnd
    }
    if (hold < 0) {
      if (fence !== null) {
        hold = fence.start // fence not closed yet: quote or leak, undecidable
      } else {
        const region = this.buf.slice(proseStart, completeEnd)
        const held = proseHoldLine(region)
        if (held >= 0) {
          out += cleanProse(region.slice(0, held))
          hold = proseStart + held
        } else {
          // A trailing artifact line may still be popped at flush — defer it.
          const trimmed = region.endsWith("\n") ? region.slice(0, -1) : region
          const nl = trimmed.lastIndexOf("\n")
          const lastLine = trimmed.slice(nl + 1)
          if (lastLine.length > 0 && isTailArtifactLine(lastLine)) {
            out += cleanProse(region.slice(0, nl + 1))
            hold = proseStart + nl + 1
          } else {
            out += cleanProse(region)
            hold = completeEnd
          }
        }
      }
    }
    this.buf = this.buf.slice(hold)
    return out
  }
}

/** Drop provider metadata from parts produced by a different model than the current one. */
export function clearForeignMetadata<T extends object>(parts: T[]): T[] {
  return parts.map((part) => {
    if (!("metadata" in part) && !("providerMetadata" in part)) return part
    const copy: Record<string, unknown> = { ...part }
    delete copy.metadata
    delete copy.providerMetadata
    return copy as T
  })
}

/** Identity key of the model that produced a message ('provider/id' or bare id), or undefined. */
export function modelKeyOf(message: {
  metadata?: Record<string, unknown>
}): string | undefined {
  const meta = message.metadata
  if (!meta || typeof meta !== "object") return undefined
  const model = meta.model as { providerID?: unknown; id?: unknown } | undefined
  const provider = model?.providerID ?? meta.providerID
  const id = model?.id ?? meta.modelID
  if (typeof id !== "string" || id.length === 0) return undefined
  return typeof provider === "string" && provider.length > 0 ? `${provider}/${id}` : id
}
