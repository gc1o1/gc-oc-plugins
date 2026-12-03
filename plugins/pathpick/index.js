// pathpick/index.js — server half of the pathpick plugin.
//
// Redesigned 2026-10-20 at the user's request: the picker now INSERTS the
// picked path into the prompt at the caret (tui.js types it via the composer's
// EditBufferRenderable — exactly as if hand-typed) instead of queueing prompt
// attachments.  The per-session queue, the "pathpick" RPC and the prompt hook
// that attached queued paths at admission are all gone.
//
// This stub stays because the loader resolves the package main (./index.js)
// for every plugin; the TUI half (./tui) does all the work.

// The server runtime resolves no @opencode/plugin* import (buttons/index.js
// idiom) — Plugin.define is the identity function.
const Plugin = { define: (def) => def }

export default Plugin.define({
  id: "pathpick",
  async setup(ctx) {
    if (ctx.options?.enabled === false) return
  },
})
