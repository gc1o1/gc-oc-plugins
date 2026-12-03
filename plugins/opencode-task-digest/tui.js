// TUI entry for opencode-task-digest. The host resolves this plain .js file
// through the plugin's "./tui" export and compiles the TSX implementation
// with its own JSX chain.
//
// The load breadcrumb goes to the XDG state tree, never the plugin directory
// and never the OS temporary directory. Logging is best effort: a read-only
// state tree must not stop the plugin from loading.
import { appendPluginLog } from "./src/options.mjs"

appendPluginLog("tui loaded")

export { default } from "./src/tui.tsx"
