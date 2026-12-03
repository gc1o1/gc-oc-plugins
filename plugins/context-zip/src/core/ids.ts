// Model-facing reference grammar and the stored-text shapes of context-zip.
//
// Wire format (kept deliberately stable — the model copies these tokens):
//   message ref      @N@                    (N >= 1)
//   block ref        @bN@                   (N >= 1)
//   protected ref    @blocked@
//   priority label   @3@ [high]             (low | medium | high)
//   injection        \n<!--@3@ [high]-->    (one-line HTML comment, hidden in renderers)
//   summary footer   \n@bN@
//   placeholder      @bN@                   inside summary bodies
//   archive id       zip-NNNN               (N >= 1, four digits)

export type RefKind = "message" | "block"
export type Priority = "low" | "medium" | "high"

export interface ParsedRef {
  kind: RefKind
  n: number
  ref: string
}

export const PROTECTED_REF = "@blocked@"
export const SUMMARY_HEADER = "[Compressed conversation section]"
export const HIDDEN_OPEN = "<context-zip-reminder>"
export const HIDDEN_CLOSE = "</context-zip-reminder>"

export const PRIORITY_LABELS: readonly Priority[] = ["low", "medium", "high"]

const BACKTICK_RE = /`/g
const COMMENT_MARK_RE = /<!--|-->/g
const TRAILING_LABEL_RE = /(?:\s+\[(?:low|medium|high)\])+$/i
const MESSAGE_REF_RE = /^@([1-9]\d*)@$/
const BLOCK_REF_RE = /^@b([1-9]\d*)@$/
export const BLOCK_PLACEHOLDER_RE = /@b([1-9]\d*)@/g
const ARCHIVE_ID_RE = /^zip-(\d{4,})$/

export function formatMessageRef(n: number): string {
  return `@${n}@`
}

export function formatBlockRef(n: number): string {
  return `@b${n}@`
}

export function formatArchiveId(n: number): string {
  return `zip-${String(n).padStart(4, "0")}`
}

export function decodeArchiveId(raw: string): number | null {
  const m = ARCHIVE_ID_RE.exec(raw.trim().toLowerCase())
  return m ? Number(m[1]) : null
}

/** Trim and strip the decorations a model may echo back around a reference. */
export function normalizeRefText(raw: string): string {
  let text = raw.trim().toLowerCase()
  text = text.replace(BACKTICK_RE, "")
  text = text.replace(COMMENT_MARK_RE, "")
  text = text.replace(TRAILING_LABEL_RE, "")
  return text.trim()
}

export function decodeMessageRef(raw: string): ParsedRef | null {
  const m = MESSAGE_REF_RE.exec(normalizeRefText(raw))
  if (!m) return null
  const n = Number(m[1])
  return { kind: "message", n, ref: formatMessageRef(n) }
}

export function decodeBlockRef(raw: string): ParsedRef | null {
  const m = BLOCK_REF_RE.exec(normalizeRefText(raw))
  if (!m) return null
  const n = Number(m[1])
  return { kind: "block", n, ref: formatBlockRef(n) }
}

export function decodeRef(raw: string): ParsedRef | null {
  return decodeMessageRef(raw) ?? decodeBlockRef(raw)
}

export function isProtectedRef(raw: string): boolean {
  return normalizeRefText(raw) === PROTECTED_REF
}

/** The visible-once line that gets appended to tool output / built into the index. */
export function formatRefLine(ref: string, priority?: Priority): string {
  if (!ref || ref === PROTECTED_REF) return `\n${PROTECTED_REF}`
  return priority ? `\n${ref} [${priority}]` : `\n${ref}`
}

/** Wrap a reference line in a one-line HTML comment so renderers hide it. */
export function wrapRefLine(line: string): string {
  const trimmed = line.trim()
  if (!trimmed || trimmed === PROTECTED_REF) return line
  return `\n<!--${trimmed}-->`
}

export function formatInjection(ref: string, priority?: Priority): string {
  return wrapRefLine(formatRefLine(ref, priority))
}

/** Stored summary footer: the bare block ref (placeholders must parse out of it). */
export function formatSummaryFooter(blockN: number): string {
  return `\n${formatBlockRef(blockN)}`
}

export function wrapReminder(body: string): string {
  return `${HIDDEN_OPEN}\n${body}\n${HIDDEN_CLOSE}`
}

/** Inner body of a hidden block, or null when the text is not one. */
export function unwrapReminder(text: string): string | null {
  const open = text.indexOf(HIDDEN_OPEN)
  if (open < 0) return null
  const bodyStart = open + HIDDEN_OPEN.length
  const close = text.lastIndexOf(HIDDEN_CLOSE)
  if (close < bodyStart) return null
  return text.slice(bodyStart, close).replace(/^\n/, "").replace(/\n$/, "")
}

/** Body of a stored summary without its header/footer decoration. */
export function unwrapSummary(stored: string): string {
  let body = stored
  if (body.startsWith(SUMMARY_HEADER)) body = body.slice(SUMMARY_HEADER.length)
  body = body.replace(/^\n+/, "").replace(/\n+$/, "")
  // Footer = one trailing block-ref line.
  const lines = body.split("\n")
  while (lines.length > 0) {
    const last = lines[lines.length - 1]
    if (last.trim() === "") {
      lines.pop()
      continue
    }
    if (BLOCK_REF_RE.exec(normalizeRefText(last))) lines.pop()
    break
  }
  return lines.join("\n").replace(/\n+$/, "")
}

/** Wrap a summary body the way it is stored in a compression block. */
export function wrapSummary(body: string, blockN: number): string {
  const trimmed = body.trim()
  const footer = formatSummaryFooter(blockN)
  if (!trimmed) return `${SUMMARY_HEADER}${footer}`
  return `${SUMMARY_HEADER}\n${trimmed}\n${footer}`
}
