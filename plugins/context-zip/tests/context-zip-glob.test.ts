import { test } from "node:test"
import assert from "node:assert/strict"
import { globToRegExp, isNameProtected, matchesAnyGlob, patternMatches, normalizePath } from "../src/core/glob.ts"

test("star never crosses a path separator", () => {
  assert.ok(patternMatches("src/a.ts", "src/*.ts"))
  assert.ok(!patternMatches("src/deep/a.ts", "src/*.ts"))
  assert.ok(!patternMatches("a.ts", "src/*"))
})

test("globstar crosses separators and may be absent", () => {
  assert.ok(patternMatches("src/deep/a.ts", "**/*.ts"))
  assert.ok(patternMatches("a.ts", "**/*.ts"))
  assert.ok(patternMatches("a.ts", "**a.ts"))
  assert.ok(patternMatches("x/y/a.ts", "x/**/a.ts"))
  assert.ok(patternMatches("x/a.ts", "x/**/a.ts"))
})

test("backslashes normalize to forward slashes", () => {
  assert.ok(patternMatches("src\\a.ts", "src/a.ts"))
  assert.ok(patternMatches("src/a.ts", "src\\a.ts"))
  assert.equal(normalizePath(" a\\b "), "a/b")
})

test("question mark matches exactly one non-separator character", () => {
  assert.ok(patternMatches("a1.ts", "a?.ts"))
  assert.ok(!patternMatches("a12.ts", "a?.ts"))
  assert.ok(!patternMatches("a/b.ts", "a?b.ts"))
})

test("regex metacharacters in patterns are literal", () => {
  assert.ok(patternMatches("a+b.ts", "a+b.ts"))
  assert.ok(!patternMatches("axb.ts", "a+b.ts"))
  assert.ok(patternMatches("a(b).ts", "a(b).ts"))
  assert.ok(!patternMatches("ab.ts", "a(b).ts"))
  assert.ok(!patternMatches("anything", ""))
  assert.ok(globToRegExp("plain").test("plain"))
})

test("tool name patterns support exact and glob entries", () => {
  assert.ok(isNameProtected("task", ["task", "skill"]))
  assert.ok(!isNameProtected("tasks", ["task"]))
  assert.ok(isNameProtected("task_sub", ["task*"]))
  assert.ok(!isNameProtected("task", []))
  assert.ok(matchesAnyGlob("x/y.json", ["*.md", "**/*.json"]))
})
