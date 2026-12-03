// Every text that can induce a compress call must also carry the invisibility
// rule: routine compression is never narrated in user-facing text (regression: an
// assistant reply opened with "Let me compress the heavy ... dumps into
// durable summaries to keep the context lean:" — narration the ceiling
// reminder did not forbid at the time).
import { test } from "node:test"
import assert from "node:assert/strict"

import {
  COMPRESS_TOOL_DESCRIPTION,
  REMINDER_TEXTS,
  SYSTEM_PROMPT_TEXT,
  manualTriggerPrompt,
  DEAD_TURN_RETRY,
  POST_COMPRESS_SEAL,
  POST_RETRIEVE_SEAL,
  redistilTriggerPrompt,
} from "../src/prompts.ts"

test("every reminder forbids mentioning compression in user-facing text", () => {
  for (const [kind, text] of Object.entries(REMINDER_TEXTS)) {
    assert.match(text, /invisible to the user/i, `${kind} reminder lacks the invisibility rule`)
  }
})

test("the compress tool description and manual trigger carry the same rule", () => {
  assert.match(COMPRESS_TOOL_DESCRIPTION, /invisible to the user/i)
  assert.match(SYSTEM_PROMPT_TEXT, /invisible to the user/i)
  assert.match(manualTriggerPrompt({}), /invisible to the user/i)
})

test("reminders explicitly forbid narrating the compression", () => {
  for (const [kind, text] of Object.entries(REMINDER_TEXTS)) {
    assert.match(text, /narrat/i, `${kind} reminder does not forbid narration`)
  }
  assert.match(manualTriggerPrompt({}), /narrat/i)
})

test("capacity handoff is explicit without licensing routine housekeeping narration", () => {
  assert.match(SYSTEM_PROMPT_TEXT, /Exception: when a model-capacity warning cannot be resolved safely/)
  assert.match(REMINDER_TEXTS.emergency, /stop expanding the history/)
  assert.match(REMINDER_TEXTS.emergency, /ask the user to compact or start a new session/)
  assert.match(REMINDER_TEXTS.emergency, /do not narrate compression/)
})

test("tool results and the retry bless the intentional silent ending", () => {
  for (const seal of [POST_COMPRESS_SEAL, POST_RETRIEVE_SEAL]) {
    assert.match(seal, /invisible to the user/i)
    assert.match(seal, /NO message text at all/i)
    assert.match(seal, /NOT be re-prompted/i)
    assert.match(seal, /Never confirm, report or recap/i)
  }
  assert.match(DEAD_TURN_RETRY, /silence was correct/i)
  assert.match(DEAD_TURN_RETRY, /no status report and no recap/i)
  assert.match(DEAD_TURN_RETRY, /answer the user normally/i)
  assert.match(manualTriggerPrompt({}), /NO message text at all/i)
  assert.match(redistilTriggerPrompt({}), /NO message text at all/i)
})
