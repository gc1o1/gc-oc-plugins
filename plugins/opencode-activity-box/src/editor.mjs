// External-editor helpers ($VISUAL || $EDITOR): open the full-screen view's
// content in the user's editor, mirroring the native TUI's prompt.editor
// (viewer `e` key) flow — temp file, suspend the renderer, inherit stdio, resume.

import { formatSections, glyphChar } from "./activity-items.mjs"

// The editor command line: $VISUAL wins over $EDITOR (host pK() order).
export function editorCommand(env) {
  const raw = env?.VISUAL || env?.EDITOR
  return typeof raw === "string" ? raw.trim() : ""
}

// Split a command line into [program, ...args] (whitespace-separated).
export function splitCommand(command) {
  return String(command ?? "").trim().split(/\s+/).filter(Boolean)
}

// The full-screen view's content as plain text: the two header lines, the
// item's sections, and the unified diff for edit items.
export function viewText(item) {
  const header = [
    item?.turn ? `#${item.turn} \u00b7 ${item?.prompt ?? ""}` : "",
    item?.icon || item?.label ? `${glyphChar(item?.icon)} ${item?.label ?? ""}  [${item?.status ?? ""}]` : "",
  ].filter(Boolean)
  const body = formatSections(item?.sections ?? [])
  const diffLines = Array.isArray(item?.diff?.lines) ? item.diff.lines : []
  const diff = diffLines.length > 0 ? `diff ${item?.diff?.path ?? ""}:\n${diffLines.join("\n")}` : ""
  // Header lines sit adjacent (one \n); blocks are separated by a blank line.
  return [header.join("\n"), body, diff].filter(Boolean).join("\n\n")
}

// Absolute (`/…`), home (`~/…`), and project-relative paths (a slash plus an
// extension on the last segment, e.g. `src/foo.mjs`) are clickable in viewer
// rows. Deliberately not matched: bare words, slashy prose like `and/or` or
// `docs/README` (no extension), and URL tails like `http://x/y` (guarded by
// the lookbehind).
const PATH_TOKEN = /(?<![\w:/])((?:~\/|\/)?[\w.@+-]+(?:\/[\w.@+-]*)+)/g

// Candidate tokens count as paths when absolute/home or when the last
// segment looks like a filename (`name.ext`) — that filter is what rejects
// prose such as `and/or`.
const isPath = (token) =>
  token.startsWith("/") ||
  token.startsWith("~/") ||
  /\.[\w.@+-]+$/.test(token.split("/").filter(Boolean).pop() ?? "")

// Split a row into `{text, path}` spans — `path` is set (and the span is
// clickable) for path tokens, null for ordinary text. Trailing sentence
// punctuation stays outside the clickable span.
export function pathSpans(text) {
  const s = String(text ?? "")
  const spans = []
  let pos = 0
  PATH_TOKEN.lastIndex = 0
  for (const match of s.matchAll(PATH_TOKEN)) {
    const raw = match[0]
    const path = raw.replace(/[.,;:]+$/, "")
    if (!isPath(path)) continue
    const end = match.index + path.length
    if (match.index > pos) spans.push({ text: s.slice(pos, match.index), path: null })
    spans.push({ text: s.slice(match.index, end), path })
    pos = end
  }
  if (pos < s.length) spans.push({ text: s.slice(pos), path: null })
  return spans
}

// Run `spawnEditor()` — an async function that starts the external editor and
// settles when it exits — with the host renderer suspended, mirroring the
// native TUI's editor flow: await the renderer's suspension, hand the terminal
// to the editor, await the resume.
//
// Deliberately touches no render buffers. `renderer.currentRenderBuffer` is
// the *next* frame's scene, and suspension halts the frame loop, so peeking at
// it throws "Session scene drawing requires an active next frame" — and when
// that throw came from a `finally` block it skipped the resume, leaving the
// terminal suspended (dead TUI, Ctrl+C to get out). The host implementation
// never clears a buffer, and neither do we.
//
// Suspension and resumption are promises here, and the renderer's own guards
// are strict (they throw when the terminal is not set up or another transition
// is still pending), so both are awaited and both failures are reported
// through `onError` instead of escaping: a resume failure must never mask the
// editor's own error, and a failed suspend must never be followed by a spawn
// onto a terminal the TUI still owns.
export async function withSuspendedRenderer(renderer, spawnEditor, onError) {
  const report = (stage, error) => {
    try {
      onError?.(stage, error)
    } catch {}
  }
  const suspend = renderer?.suspend
  const resume = renderer?.resume
  if (typeof suspend !== "function") {
    // No renderer (or a renderer without terminal control): just run the
    // editor on inherited stdio.
    return spawnEditor()
  }
  try {
    await suspend.call(renderer)
    return await spawnEditor()
  } finally {
    // Attempt the resume even when the suspend threw: the renderer may have
    // flipped to "explicitly suspended" before failing, and its resume guard
    // is a no-op throw for every other state, so this is safe either way.
    if (typeof resume === "function") {
      try {
        await resume.call(renderer)
      } catch (error) {
        report("editor-resume", error)
      }
    }
    try {
      renderer?.requestRender?.()
    } catch (error) {
      report("editor-render", error)
    }
  }
}
