
// Tiny breadcrumb log used while bringing the plugin up in a live server.
// Appends one line per event to OpenCode's temporary context-zip.log. Failures are
// swallowed: diagnostics must never break a request.

import { appendFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const NL = String.fromCharCode(10)

export function breadcrumb(event: string, data?: Record<string, unknown>): void {
  try {
    const stamp = new Date().toISOString()
    const extra = data
      ? " " +
        Object.entries(data)
          .map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`)
          .join(" ")
      : ""
    const dir = join(tmpdir(), "opencode")
    void mkdir(dir, { recursive: true })
      .then(() => appendFile(join(dir, "context-zip.log"), `${stamp} ${event}${extra}${NL}`))
      .catch(() => {})
  } catch {
    // Diagnostics only; ignore.
  }
}
