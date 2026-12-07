import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const read = (name) => readFileSync(join(root, name), "utf8")

test("TUI registers the sidebar inset, full-screen panel and slash command", () => {
  const source = read("tui.js")
  assert.match(source, /append:\s*["']sidebar\.content["']/)
  assert.match(source, /append:\s*["']session\.panel["']/)
  assert.match(source, /presentation:\s*["']fullscreen["']/)
  assert.match(source, /slash:\s*\{\s*name:\s*["']go-usage["']/)
  assert.match(source, /palette:\s*true/)
  assert.match(source, /bind:\s*["']escape["']/)
  assert.match(source, /go-usage\.viewer\.close/)
  assert.ok(source.includes("session?.list"), "reads local session summaries")
  assert.ok(source.includes("buildActualModelRows"), "builds rows from actual spend")
  assert.match(source, /local:\s*localState/)
})

test("sidebar header collapses the inset and remembers the choice", () => {
  const source = read("tui.js")
  assert.match(source, /context\.storage\.store\(["']prefs["']/)
  assert.match(source, /initial:\s*\{\s*collapsed:\s*false\s*\}/)
  assert.match(source, /draft\.collapsed\s*=\s*!draft\.collapsed/)
  assert.ok(source.includes("\\u25b8 Go usage"), "collapsed chevron")
  assert.ok(source.includes("\\u25be Go usage"), "expanded chevron")
  assert.match(source, /height:\s*1/)
  assert.ok(source.includes("compactUsageLine"), "one-row summary")
  assert.match(source, /\.\.\.headerClick/)
  assert.match(source, /\.\.\.openClick/)
})

test("package is self-contained with the repo's V2 shape", () => {
  const pkg = JSON.parse(read("package.json"))
  assert.equal(pkg.type, "module")
  assert.equal(pkg.main, "./index.js")
  assert.equal(pkg.exports["./tui"], "./tui.js")
  assert.equal(pkg.peerDependencies["@opentui/solid"], ">=0.5.8")
  assert.match(read("index.js"), /Plugin\.define/)
  assert.match(read("LICENSE"), /MIT License/)
})

test("plugin source contains no account-specific or system-specific values", () => {
  const files = ["tui.js", "index.js", "README.md", "options.example.json"]
  for (const name of files) {
    const text = read(name)
    assert.equal(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/.test(text), false, `${name} has an email address`)
    assert.equal(/\/home\//.test(text), false, `${name} has an absolute home path`)
    assert.equal(text.includes("/Users/"), false, `${name} has an absolute home path`)
  }
})
