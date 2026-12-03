// killring/tui.js — TUI half of the killring plugin: an Emacs-style kill ring
// for the prompt editor.  Ctrl+k kills to end of line AND records the killed
// text; ctrl+y yanks it back; alt+y (yank-pop) cycles older kills.  A small
// ring (shared.js, RING_MAX) keeps the last few kills; consecutive ctrl+k's
// merge into one yankable entry, like readline/Emacs.
//
// Why a plugin: the host's `input.delete.to.line.end` (ctrl+k) kills but
// keeps no ring, and there is no yank binding at all.
//
// Mechanics (proven against the 2.0.x plugin API):
//   Editor access: `context.renderer.currentFocusedEditor` is the focused
//   OpenTUI EditBufferRenderable (plainText / cursorOffset / insertText /
//   deleteToLineEnd / setSelection / deleteSelection — @opentui/core
//   renderables/EditBufferRenderable.d.ts), with duck-typed fallbacks in
//   resolveEditor().  No editor focused -> the commands return false and
//   keyboard dispatch continues, so ctrl+k elsewhere keeps its host meaning.
//   Kill capture: snapshot plainText + cursorOffset, run the editor's own
//   deleteToLineEnd() (plus the readline newline-eat at end of line),
//   snapshot again, and derive the killed region from the diff (shared.js
//   applyKill/extractKill).  Whatever the editor's line semantics are, the
//   ring gets exactly what disappeared; an empty or un-reconstructable kill
//   breaks the kill run (no stale merges).
//   Consecutive kills merge: a kill only accumulates onto the previous one
//   when the editor is still exactly where that kill left it (same text,
//   caret at the kill point) — any typing, yank, or cursor move in between
//   starts a fresh entry (shared.js isConsecutive).
//   Keymap: commands live in a keymap layer registered from the `app` slot
//   render — layers resolve the Keymap through Solid context, so registration
//   happens from a mounted component (mcp-toggle finding), and the layer
//   disposes with it.  priority 100 + consuming (not returning false) puts
//   us ahead of the host's `input.delete.to.line.end` binding for ctrl+k.
//   Ring state lives in storage.memory: it survives plugin hot reloads (old
//   and new generations share one store) and dies with the TUI — a kill
//   buffer need not outlive the session.

import { appendFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Plugin } from "@opencode/plugin/tui"
import { applyKill, isConsecutive, peekYank, peekYankPop } from "./shared.js"

// Breadcrumb trail (buttons idiom) — one TUI reload shows which stages ran
// and where they failed.
const LOG = join(tmpdir(), "opencode", "killring.log")
function dbg(stage, detail) {
  try {
    mkdirSync(dirname(LOG), { recursive: true })
    appendFileSync(LOG, `${new Date().toISOString()} ${stage}${detail ? " " + JSON.stringify(detail) : ""}\n`)
  } catch {}
}
dbg("module")

function safe(fn) {
  try {
    return fn()
  } catch {
    return undefined
  }
}

// isEditor — duck-type the EditBufferRenderable surface we drive.  The plugin
// never imports @opentui/core: it calls methods on whatever the renderer
// hands us, so a core version skew degrades to "not an editor" instead of a
// crash.
function isEditor(candidate) {
  return (
    !!candidate &&
    typeof safe(() => candidate.plainText) === "string" &&
    typeof candidate.insertText === "function" &&
    typeof candidate.deleteToLineEnd === "function" &&
    typeof candidate.deleteCharBackward === "function"
  )
}

// resolveEditor(context) — the focused editor, or null.  Primary path is
// `renderer.currentFocusedEditor`; the fallbacks exist because the binary
// bundles its own @opentui/core and the exact surface shifts between
// versions.
function resolveEditor(context) {
  const renderer = safe(() => context.renderer)
  if (!renderer) return null
  const direct = safe(() => renderer.currentFocusedEditor)
  if (isEditor(direct)) return direct
  const focused = safe(() => renderer.currentFocusedRenderable)
  if (isEditor(focused)) return focused
  // Last resort: walk the renderable tree for a focused editor.
  const seen = new Set()
  const walk = (node) => {
    if (!node || seen.has(node)) return null
    seen.add(node)
    if (safe(() => node.focused) && isEditor(node)) return node
    const kids = node.children ?? node._childrenInZIndexOrder ?? node._childrenInLayoutOrder ?? []
    for (const kid of kids) {
      const hit = walk(kid)
      if (hit) return hit
    }
    return null
  }
  return walk(safe(() => renderer.root))
}

export default Plugin.define({
  id: "killring",
  async setup(context) {
    dbg("setup.enter")
    if (context.options?.enabled === false) return

    const [state, update] = context.storage.memory("killring", {
      initial: { entries: [], lastKill: null, lastYank: null },
    })

    // killToLineEnd — ctrl+k: the host's kill-to-end-of-line, plus capture.
    // Readline flavor: at end of line C-k eats the newline (deleteToLineEnd
    // is a pure no-op there), so consecutive ctrl+k's walk whole lines and
    // merge into one yankable entry.
    function killToLineEnd() {
      const editor = resolveEditor(context)
      if (!editor) return false // no editor: let the host handle the key
      const before = safe(() => editor.plainText)
      const cursor = safe(() => editor.cursorOffset)
      if (typeof before !== "string" || typeof cursor !== "number") return false
      safe(() => editor.deleteToLineEnd())
      let after = safe(() => editor.plainText)
      if (after === before && after?.[cursor] === "\n") {
        safe(() => editor.deleteChar())
        after = safe(() => editor.plainText)
      }
      const cursorAfter = safe(() => editor.cursorOffset) ?? cursor
      const consecutive = isConsecutive(state.lastKill, before, cursor)
      let recorded = ""
      update((draft) => {
        recorded = applyKill(draft, before, after, cursor, cursorAfter, "forward")
      })
      dbg("kill.line", { len: recorded.length, consecutive, ring: state.entries.length })
      return undefined // consumed
    }

    // yank — ctrl+y: insert the most recent kill at the caret.
    function yank() {
      const editor = resolveEditor(context)
      if (!editor) return false
      const item = peekYank(state)
      if (!item) return undefined // empty ring: consume, stay quiet
      const cursor = safe(() => editor.cursorOffset)
      if (typeof cursor !== "number") return undefined
      safe(() => editor.insertText(item.text))
      update((draft) => {
        draft.lastKill = null
        draft.lastYank = { text: item.text, index: item.index, start: cursor, end: cursor + item.text.length }
      })
      dbg("yank", { len: item.text.length, index: item.index })
      return undefined
    }

    // yankPop — alt+y right after a yank: swap the yanked text for the next
    // older kill.  Validates that the buffer still holds the text we inserted
    // and the caret is still at its end (Emacs' "last command was a yank").
    function yankPop() {
      const editor = resolveEditor(context)
      if (!editor) return false
      const last = state.lastYank
      if (!last) return undefined
      const text = safe(() => editor.plainText)
      const cursor = safe(() => editor.cursorOffset)
      if (typeof text !== "string" || cursor !== last.end) return undefined
      if (text.slice(last.start, last.end) !== last.text) return undefined
      const item = peekYankPop(state, last.index)
      if (!item) return undefined
      let replaced = false
      try {
        editor.setSelection(last.start, last.end)
        if (!editor.deleteSelection()) throw new Error("deleteSelection refused")
        editor.cursorOffset = last.start
        editor.insertText(item.text)
        replaced = true
      } catch (e) {
        dbg("yank.pop.failed", { error: String(e?.message ?? e) })
      }
      if (!replaced) return undefined
      update((draft) => {
        draft.lastKill = null
        draft.lastYank = { text: item.text, index: item.index, start: last.start, end: last.start + item.text.length }
      })
      dbg("yank.pop", { len: item.text.length, index: item.index })
      return undefined
    }

    // Keymap layer from a mounted component (see header): the `app` slot
    // renders always, so the layer registers once and disposes with it.
    const unslot = context.ui.slot({
      append: "app",
      render: () => {
        context.keymap.layer(() => ({
          mode: "global",
          priority: 100,
          commands: [
            {
              id: "killring.kill.line",
              title: "Kill to end of line (killring)",
              description: "Kill to end of line, remembering the killed text in the kill ring",
              group: "Killring",
              bind: "ctrl+k",
              palette: true,
              run: () => killToLineEnd(),
            },
            {
              id: "killring.yank",
              title: "Yank (killring)",
              description: "Insert the most recent kill",
              group: "Killring",
              bind: "ctrl+y",
              palette: true,
              run: () => yank(),
            },
            {
              id: "killring.yank.pop",
              title: "Yank pop (killring)",
              description: "Replace the text just yanked with the next older kill",
              group: "Killring",
              bind: "alt+y",
              palette: true,
              run: () => yankPop(),
            },
          ],
        }))
        dbg("layer.registered")
        return null
      },
    })

    dbg("setup.ok")
    return () => safe(unslot)
  },
})
