// TUI entry for the opencode-activity-box plugin — a thin wrapper so the
// "./tui" auto-load finds a plain .js entry (the proven house convention:
// buttons/pinned-sessions) while the implementation stays TSX and compiles
// through the host's @opentui/solid JSX chain.

// Breadcrumb trail (buttons/pinned-sessions idiom) — one TUI reload shows
// which stages ran and where they failed.
import { appendFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

const LOG = join(tmpdir(), "opencode", "activity-box.log")
try {
  mkdirSync(dirname(LOG), { recursive: true })
  appendFileSync(LOG, `${new Date().toISOString()} tui-module\n`)
} catch {}

export { default } from "./src/tui.tsx"
