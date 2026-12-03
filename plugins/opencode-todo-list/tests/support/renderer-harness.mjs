import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// Shared runner for the Bun/OpenTUI Solid renderer fixtures. The renderer is
// an optional peer dependency set: a genuinely absent set skips these tests, a
// partially installed or broken set fails them.

export const supportDir = dirname(fileURLToPath(import.meta.url))
export const pluginRoot = join(supportDir, "..", "..")
export const hostStubDir = join(supportDir, "host-stub")
export const hostStub = join(hostStubDir, "@opencode", "plugin", "tui.js")
export const bun = process.env.BUN || "bun"
export const rendererDeps = ["@opentui/solid", "@opentui/core", "solid-js"]

function resolutionError(specifier) {
  try {
    import.meta.resolve(specifier)
    return null
  } catch (error) {
    return error
  }
}

export function missingOptionalDependencies() {
  const missing = []
  for (const specifier of rendererDeps) {
    const error = resolutionError(specifier)
    if (!error) continue
    if (error.code !== "ERR_MODULE_NOT_FOUND") {
      assert.fail(`cannot resolve installed dependency ${specifier}: ${error.message}`)
    }
    missing.push(specifier)
  }
  const preloadError = resolutionError("@opentui/solid/preload")
  if (preloadError && missing.length === 0) {
    assert.fail(`@opentui/solid is installed but its Solid preload is not resolvable: ${preloadError.message}`)
  }
  return missing
}

export function rendererAvailable(t) {
  assert.ok(existsSync(hostStub), `the test host stub is missing: ${hostStub}`)

  const missing = missingOptionalDependencies()
  if (missing.length === rendererDeps.length) {
    t.skip(
      `Bun/OpenTUI renderer dependencies are not installed (${missing.join(", ")}); the real-component renderer test was skipped`,
    )
    return false
  }
  assert.deepEqual(missing, [], "the optional renderer dependency set is partially installed")

  const bunProbe = spawnSync(bun, ["--version"], { encoding: "utf8", timeout: 30000 })
  if (bunProbe.error?.code === "ENOENT") {
    t.skip("Bun is not available; the real-component renderer test was skipped")
    return false
  }
  assert.equal(
    bunProbe.status,
    0,
    `Bun is installed but --version failed\nstdout:\n${bunProbe.stdout}\nstderr:\n${bunProbe.stderr}`,
  )
  return true
}

export function runRendererFixture(fixture) {
  // Keep the child away from the developer's real HOME/XDG trees.
  const root = mkdtempSync(join(tmpdir(), "todo-sidebar-render-"))
  try {
    mkdirSync(join(root, "tmp"), { recursive: true })
    return spawnSync(bun, ["--preload", "@opentui/solid/preload", fixture], {
      cwd: pluginRoot,
      encoding: "utf8",
      timeout: 120000,
      env: {
        ...process.env,
        HOME: join(root, "home"),
        XDG_CONFIG_HOME: join(root, "config"),
        XDG_STATE_HOME: join(root, "state"),
        TMPDIR: join(root, "tmp"),
        // The real host module only exists inside OpenCode. The test-only stub
        // supplies Plugin.define/usePlugin; the components are production code.
        NODE_PATH: [hostStubDir, process.env.NODE_PATH].filter(Boolean).join(delimiter),
      },
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

export function lastJsonLine(stdout) {
  const lines = String(stdout ?? "")
    .trim()
    .split("\n")
    .filter(Boolean)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index].startsWith("{")) return lines[index]
  }
  return null
}
