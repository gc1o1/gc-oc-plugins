// index.js — server half: intentionally empty.  Everything /timelimit needs
// is available to the TUI half through the standard client (session.prompt
// with delivery:"steer" for parked timekeeper notes, session.interrupt for
// the action watchdog, the data cache for status/messages).  The main entry
// exists only because the loader requires one beside "./tui" (the
// buttons/pinned-sessions idiom).

// The server runtime resolves no @opencode/plugin* import — a local
// passthrough stands in for Plugin.define (scheduler/msg-summary idiom).
const Plugin = { define: (def) => def }

export default Plugin.define({
  id: "timelimit",
  setup() {},
})
