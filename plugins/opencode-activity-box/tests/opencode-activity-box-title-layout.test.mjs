import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

test("sidebar title precedes right-aligned navigation and has no leading marker", () => {
  const source = readFileSync(new URL("../src/tui.tsx", import.meta.url), "utf8")
  const row = source.slice(source.indexOf("function Row(props)"), source.indexOf("// Non-clickable sidebar line"))
  assert.match(row, /truncateCells\(props\.label, props\.width\)/)
  const title = source.slice(source.indexOf('<box flexDirection="row" width={width()}>'), source.indexOf('{(props.currentTask()'))
  assert.match(title, /width={Math\.max\(0, width\(\) - 6\)} flexShrink={0}/)
  assert.match(title, /label={`Activity \(\$\{pos\(\)\.task\}\/\$\{pos\(\)\.total\}\)`}/)
  assert.match(title, /onClick={\(\) => props\.onLatest\(\)}/)
  assert.match(source, /onLatest={openLatest}/)
  assert.match(source, /bind: "<leader>v",\s*run: \(\) => void openLatest\(\)/)
  assert.ok(title.indexOf("<Row") < title.indexOf('<Chip text={"< "}'))
  assert.match(title, /<Chip text={"> "}[\s\S]*<Chip text={">>"}/)
})
