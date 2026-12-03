// Server-side entry for the opencode-activity-box plugin.  The plugin is
// TUI-only — everything lives in tui.js -> src/tui.tsx — but a plugin
// DIRECTORY loads through its main entry with the CLI half auto-loaded beside
// it (the "./tui" convention, same as buttons' index.js/tui.js pair), so this
// no-op main gives the loader an entry point and keeps the plugin id visible
// in the server plugin list (/plugins).
//
// `@opencode/plugin` does not resolve from a discovered plugin directory in
// the server runtime (the TUI runtime resolves `@opencode/plugin/tui`, the
// server one resolves nothing — the pinned-sessions/buttons finding).
// Plugin.define is the identity function, so a local passthrough keeps the
// documented shape without the import.

// Breadcrumb trail (buttons/pinned-sessions idiom) — one TUI reload shows
// which stages ran and where they failed.
import { appendFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

const LOG = join(tmpdir(), "opencode", "activity-box.log")
try {
  mkdirSync(dirname(LOG), { recursive: true })
  appendFileSync(LOG, `${new Date().toISOString()} index-module\n`)
} catch {}

const Plugin = { define: (def) => def }

export default Plugin.define({
  id: "activity-box",
  setup() {},
})
