import { test } from "node:test"
import assert from "node:assert/strict"

import {
  BEAUTIFY_MAX_CHARS,
  BEAUTIFY_SYSTEM_PROMPT,
  beautifyRequest,
  beautifyWanted,
  looksLikeCode,
  commandText,
  gistBody,
  gistKey,
  gistRequest,
  stripCodeFences,
} from "../src/beautify.mjs"

test("beautifyWanted gates on multi-line or long commands", () => {
  assert.equal(beautifyWanted("echo hi\nls"), true)
  assert.equal(beautifyWanted("x".repeat(101)), true)
  assert.equal(beautifyWanted("x".repeat(100)), false)
  assert.equal(beautifyWanted("ls -la"), false)
  assert.equal(beautifyWanted(""), false)
  assert.equal(beautifyWanted(undefined), false)
})

test("beautifyWanted keeps enormous commands raw (never shipped to the model)", () => {
  assert.equal(beautifyWanted("x".repeat(BEAUTIFY_MAX_CHARS)), true) // long one-liner, under the cap
  assert.equal(beautifyWanted("x".repeat(BEAUTIFY_MAX_CHARS + 1)), false)
  assert.equal(beautifyWanted(`cat <<EOF\n${"y".repeat(BEAUTIFY_MAX_CHARS)}\nEOF`), false)
})

test("commandText finds the raw command section", () => {
  const item = {
    sections: [
      { label: "input", text: "x" },
      { label: "command", text: "ls -la" },
    ],
  }
  assert.equal(commandText(item), "ls -la")
  assert.equal(commandText({ sections: [{ label: "command", text: 42 }] }), "")
  assert.equal(commandText({ sections: [{ label: "output", text: "y" }] }), "")
  assert.equal(commandText({}), "")
  assert.equal(commandText(undefined), "")
})

test("beautifyRequest wraps the command in the system prompt envelope", () => {
  const messages = beautifyRequest("make -j8")
  assert.equal(messages.length, 2)
  assert.equal(messages[0].role, "system")
  assert.equal(messages[0].content, BEAUTIFY_SYSTEM_PROMPT)
  assert.equal(messages[1].role, "user")
  assert.ok(messages[1].content.endsWith("<code>\nmake -j8\n</code>"))
})

test("the request demands one code listing: no questions, no prose, no fences", () => {
  const messages = beautifyRequest("make -j8")
  for (const content of [messages[0].content, messages[1].content]) {
    assert.match(content, /no prose/)
    assert.match(content, /no questions/)
    assert.match(content, /markdown fences/)
  }
  // The system contract forbids clarifying questions outright...
  assert.match(messages[0].content, /never ask for clarification/)
  // ...and the user turn repeats the job ABOVE the code, so a model that
  // skims the system turn still returns bare code instead of asking what to
  // do with the command.
  const user = messages[1].content
  assert.ok(user.indexOf("no questions") >= 0 && user.indexOf("no questions") < user.indexOf("<code>"))
  assert.match(user.slice(0, user.indexOf("<code>")), /Reformat/)
})

test("looksLikeCode rejects prose replies (a clarifying question is not a command)", () => {
  assert.equal(
    looksLikeCode("What do you want me to do with this command: explain it, debug it, or rewrite it?"),
    false,
  )
  assert.equal(looksLikeCode("I cannot reformat this without more context."), false)
  assert.equal(looksLikeCode(""), false)
  assert.equal(looksLikeCode("   "), false)
  assert.equal(looksLikeCode(undefined), false)
  // Real reformatted output always carries code punctuation (the prompt
  // requires comments too).
  assert.equal(looksLikeCode("# build with all cores\nmake -j8 all clean install"), true)
  assert.equal(looksLikeCode('grep -rn "message.list\\|data.session\\|time" src/app/'), true)
  assert.equal(looksLikeCode("// walk the tree\nfor (const f of files) { visit(f) }"), true)
})

test("stripCodeFences trims one surrounding fence and whitespace", () => {
  assert.equal(stripCodeFences("```sh\ncode here\n```"), "code here")
  assert.equal(stripCodeFences("```\ncode\n```\n"), "code")
  assert.equal(stripCodeFences("  plain text  "), "plain text")
  assert.equal(stripCodeFences(""), "")
  assert.equal(stripCodeFences(undefined), "")
})

import { beautifyModelPin } from "../src/beautify.mjs"

test("beautifyModelPin: registration options win, then options.json, then env", () => {
  assert.equal(
    beautifyModelPin({ registered: "acme/a", file: "acme/b", env: "acme/c" }),
    "acme/a",
  )
  assert.equal(beautifyModelPin({ registered: "  ", file: "acme/b", env: "acme/c" }), "acme/b")
  assert.equal(beautifyModelPin({ registered: 42, file: null, env: "acme/c" }), "acme/c")
  assert.equal(beautifyModelPin({}), "")
  assert.equal(beautifyModelPin(undefined), "")
})

test("gistKey is a stable cache key per gist input", () => {
  // Same prompt+actions body -> same key (re-opens and reloads serve the
  // cache); any change in the prompt or the action digest -> its own key.
  assert.equal(gistKey("fix the bug"), gistKey("fix the bug"))
  assert.equal(gistKey(""), gistKey(undefined))
  assert.notEqual(gistKey("fix the bug"), gistKey("fix the bug please"))
  assert.notEqual(gistKey("fix the bug"), gistKey("fix the bug\nplease"))
  assert.notEqual(gistKey(gistBody("fix the bug", "> ls")), gistKey(gistBody("fix the bug", "> ls\n> grep")))
  assert.match(gistKey("x"), /^gist:[0-9a-f]+:\d+$/)
})

test("gistBody tags the prompt and the action digest", () => {
  assert.equal(
    gistBody("fix the bug", "> ls \u00b7 completed"),
    "<prompt>\nfix the bug\n</prompt>\n\n<actions>\n> ls \u00b7 completed\n</actions>",
  )
  assert.equal(gistBody("fix the bug", ""), "<prompt>\nfix the bug\n</prompt>")
  assert.equal(gistBody("", "  > ls  "), "<actions>\n> ls\n</actions>")
  assert.equal(gistBody("", undefined), "")
})

test("gistRequest wraps the body in the one-shot gist contract", () => {
  const [system, user] = gistRequest("<prompt>\nfix the bug\n</prompt>")
  assert.equal(system.role, "system")
  assert.match(system.content, /exactly one gist/)
  assert.equal(user.role, "user")
  assert.match(user.content, /2 to 5 short lines/)
  assert.match(user.content, /<prompt>\nfix the bug\n<\/prompt>$/)
})
