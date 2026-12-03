// Server-side entry for the pinned-sessions plugin.  The plugin is TUI-only —
// everything lives in tui.js — but a plugin DIRECTORY loads through its main
// entry with the CLI half auto-loaded beside it (the "./tui" convention, same
// as mcp-toggle's index.js/tui.js pair), so this no-op main gives the loader
// an entry point and keeps the plugin id visible in the server plugin list.
// (Edited 2026-10-08: passthrough fix below; bumped to trigger plugin reload.)

// `@opencode/plugin` does not resolve from a discovered plugin directory in
// the server runtime (the TUI runtime resolves `@opencode/plugin/tui`, the
// server one resolves nothing). Plugin.define is the identity function, so a
// local passthrough keeps the documented shape without the import.
const Plugin = { define: (def) => def }

export default Plugin.define({
  id: "pinned-sessions",
  setup() {},
})
