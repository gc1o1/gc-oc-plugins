// Server-side entry for the clean-old-sessions plugin.  The plugin is TUI-only --
// everything runs from tui.js -- but a plugin DIRECTORY loads through its main
// entry with the CLI half auto-loaded beside it (the "./tui" convention, same
// as pinned-sessions' index.js/tui.js pair), so this no-op main gives the
// loader an entry point and keeps the plugin id visible in the server plugin
// list.

// `@opencode/plugin` does not resolve from a discovered plugin directory in
// the server runtime (the TUI runtime resolves `@opencode/plugin/tui`, the
// server one resolves nothing). Plugin.define is the identity function, so a
// local passthrough keeps the documented shape without the import.
const Plugin = { define: (def) => def }

export default Plugin.define({
  id: "clean-old-sessions",
  setup() {},
})
