import assert from "node:assert/strict";
import test from "node:test";
import { captureDraftHandoff } from "../draft.js";
import { draftHost } from "./draft-harness.mjs";

const destination = { type: "session", sessionID: "ses_new" };
const prompt = {
  text: "Draft 😀\n@code.ts [paste]",
  files: [{ url: "file:///work/code.ts", mention: { start: 9, end: 17 } }],
  agents: [{ name: "review", mention: { start: 0, end: 5 } }],
  skills: [{ name: "example", mention: { start: 0, end: 5 } }],
  pasted: [{ text: "full pasted text", source: { start: 18, end: 25 } }],
};

test("handoff moves the full native draft and cursor, without consuming earlier stashes", async () => {
  const h = draftHost(prompt, [{ text: "previous stash" }]);
  h.home.cursorOffset = 7;
  await captureDraftHandoff(h.context)(destination);
  assert.deepEqual(h.target.prompt, prompt);
  assert.equal(h.target.cursorOffset, 7);
  assert.deepEqual(h.stash, [{ text: "previous stash" }]);
  assert.equal(h.home.plainText, "");
  assert.deepEqual(h.calls, ["prompt.stash", "prompt.stash.pop"]);
});

test("handoff captures the latest draft, not a stale snapshot from before F3", async () => {
  const h = draftHost({ text: "initial" });
  const transfer = captureDraftHandoff(h.context);
  h.context.renderer.currentFocusedEditor = undefined; // F3 owns focus
  h.home.prompt = structuredClone(prompt);
  await transfer(destination);
  assert.deepEqual(h.target.prompt, prompt);
});

test("empty draft does not pop an unrelated stash", async () => {
  const h = draftHost({ text: "" }, [{ text: "leave me alone" }]);
  await captureDraftHandoff(h.context)(destination);
  assert.deepEqual(h.stash, [{ text: "leave me alone" }]);
  assert.equal(h.target.plainText, "");
  assert.deepEqual(h.calls, []);
});

test("failed navigation restores the home draft and cursor", async () => {
  const h = draftHost(prompt);
  h.home.cursorOffset = 7;
  h.context.ui.router.navigate = () => { throw new Error("navigation failed"); };
  await assert.rejects(captureDraftHandoff(h.context)(destination), /navigation failed/);
  assert.deepEqual(h.home.prompt, prompt);
  assert.equal(h.home.cursorOffset, 7);
  assert.deepEqual(h.stash, []);
});

test("unsupported native stash leaves a nonempty draft untouched", async () => {
  const h = draftHost(prompt);
  h.context.keymap.commands = () => [];
  await assert.rejects(captureDraftHandoff(h.context)(destination), /stash is unavailable/);
  assert.deepEqual(h.home.prompt, prompt);
  assert.equal(h.context.ui.router.current().type, "home");
});

test("handoff waits for the new composer rather than popping back into home", async () => {
  const h = draftHost(prompt);
  h.context.ui.router.navigate = (route) => { h.setRoute(route); };
  let waits = 0;
  await captureDraftHandoff(h.context, { wait: async () => {
    assert.equal(h.home.plainText, "");
    assert.equal(h.stash.length, 1);
    waits++;
    h.home.isDestroyed = true;
    h.context.renderer.currentFocusedEditor = h.target;
  } })(destination);
  assert.equal(waits, 1);
  assert.deepEqual(h.target.prompt, prompt);
});

test("an unavailable composer retains the complete draft in the native stash", async () => {
  const h = draftHost(prompt);
  h.context.ui.router.navigate = (route) => { h.setRoute(route); };
  await assert.rejects(captureDraftHandoff(h.context, { attempts: 2, wait: async () => {} })(destination), /draft saved in prompt stash/);
  assert.deepEqual(h.stash, [prompt]);
  assert.deepEqual(h.calls, ["prompt.stash"]);
});

test("handoff never overwrites a new draft or restores into an unrelated session", async () => {
  for (const changed of [false, true]) {
    const h = draftHost(prompt);
    const navigate = h.context.ui.router.navigate;
    h.context.ui.router.navigate = (route) => {
      navigate(route);
      if (changed) h.setRoute({ type: "session", sessionID: "ses_other" });
      else h.target.prompt = { text: "typed in new composer" };
    };
    await assert.rejects(captureDraftHandoff(h.context)(destination), /draft saved in prompt stash/);
    assert.deepEqual(h.stash, [prompt]);
    assert.deepEqual(h.calls, ["prompt.stash"]);
    if (!changed) assert.equal(h.target.plainText, "typed in new composer");
  }
});
