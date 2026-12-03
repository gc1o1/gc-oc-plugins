// tests/scheduler-tool.test.mjs — integration tests for the model-facing
// `scheduler` tool. They drive the ACTUAL registered tool definition (captured
// from ctx.tool.transform) and the `sched` RPC handlers (captured from
// ctx.rpc.register) against a fake plugin context, proving the tool and the TUI
// share one schedule store. Plus precise unit coverage of parseToolWhen's
// server-clock relative delays. node:test, siblings' convention.

import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../index.js";
import { parseToolWhen } from "../shared.js";
import { SCHEDULER_TOOL_NAME, createSchedulerTool } from "../tools.js";

// Local 2026-10-07 12:00 (a Wednesday) — for deterministic parseToolWhen checks.
const NOW = new Date(2026, 9, 7, 12, 0, 0).getTime();

// A fake plugin context capturing the registered tool + RPC handlers. `parents`
// maps a child session id to its parent (for root-resolution tests); `failSave`
// makes persistence throw; `initialStore` seeds the durable store.
function makeCtx({ parents = {}, failSave = false, initialStore = null } = {}) {
  const captured = { tools: [], rpc: null, prompts: [] };
  let saved = initialStore;
  const ctx = {
    options: {},
    storage: {
      get: async () => saved,
      set: async (_key, value) => {
        if (failSave) throw new Error("disk full");
        saved = structuredClone(value);
      },
    },
    session: {
      prompt: async (input) => {
        captured.prompts.push(input);
        return { data: { id: input.id } };
      },
      context: async () => ({ data: [] }),
      get: async ({ sessionID }) => ({ parentID: parents[sessionID] ?? null }),
    },
    generate: { text: async () => ({ text: "" }) },
    rpc: {
      register: (def, handlers) => {
        captured.rpc = { def, handlers };
        return { events: { emit: async () => {} }, unregister: async () => {} };
      },
    },
    tool: {
      transform: async (cb) => {
        const editor = {
          add: (def) => { captured.tools.push(def); },
          namespace: () => {},
          get: () => undefined,
          list: () => captured.tools.slice(),
          update: () => {},
          remove: () => {},
        };
        cb(editor);
        return { dispose: async () => {} };
      },
    },
  };
  return { ctx, captured };
}

// Register the plugin and return the captured tool + RPC handlers.
async function boot(options) {
  const { ctx, captured } = makeCtx(options);
  await plugin.setup(ctx);
  const tool = captured.tools.find((t) => t.name === SCHEDULER_TOOL_NAME);
  return { ctx, captured, tool, rpc: captured.rpc.handlers };
}

function toolCtx(sessionID = "ses_root") {
  return { sessionID, agent: "build", messageID: "msg_1", id: "call_1", progress: async () => {} };
}

// An RPC error factory matching the plugin's usage: returns a throwable Error.
function rpcError(kind, message) {
  return Object.assign(new Error(message), { kind });
}

// ---- parseToolWhen: server-clock relative delays, ms precision --------------

test("parseToolWhen resolves relative delays at millisecond precision", () => {
  const cases = [
    ["in 30 seconds", 30_000],
    ["in 45 minutes", 45 * 60_000],
    ["in 1 hour", 3_600_000],
    ["in 2 days", 2 * 86_400_000],
    ["in 1 week", 604_800_000],
  ];
  for (const [text, delta] of cases) {
    const parsed = parseToolWhen(text, NOW);
    assert.ok(parsed, `${text} should parse`);
    assert.equal(parsed.rule.type, "once");
    assert.equal(parsed.rule.at, NOW + delta, `${text} should be exact-ms`);
    assert.equal(parsed.nextRunAt, NOW + delta, `${text} nextRunAt exact-ms`);
  }
});

test("parseToolWhen falls back to the absolute grammar and rejects junk", () => {
  const absolute = parseToolWhen("2026-10-21 15:00", NOW);
  assert.ok(absolute, "absolute date/time should parse");
  assert.equal(absolute.rule.type, "once");

  const recurring = parseToolWhen("every 15 minutes", NOW);
  assert.ok(recurring, "interval should parse");
  assert.equal(recurring.rule.type, "interval");

  for (const bad of ["in 0 seconds", "in 5", "in abc minutes", "garbage", ""]) {
    assert.equal(parseToolWhen(bad, NOW), null, `${JSON.stringify(bad)} should be rejected`);
  }
});

// ---- registration + shared backend ------------------------------------------

test("setup registers the scheduler tool and the sched RPC", async () => {
  const { tool, rpc } = await boot();
  assert.ok(tool, "scheduler tool registered");
  assert.equal(tool.options.permission, "scheduler");
  assert.equal(tool.options.codemode, true);
  assert.ok(rpc, "sched RPC registered");
  // Same shared ops back both surfaces: an RPC-added entry is visible to the
  // model tool and vice-versa.
  await rpc.add({ sessionID: "ses_root", prompt: "from the TUI", when: "in 1 hour" }, { error: rpcError });
  const seen = await tool.execute({ action: "list" }, toolCtx("ses_root"));
  assert.match(seen.content, /from the TUI/);
});

test("tool add creates a self-contained schedule and reports it", async () => {
  const { tool, rpc } = await boot();
  const before = Date.now();
  const result = await tool.execute(
    { action: "add", when: "in 90 seconds", prompt: "Review the scheduler integration plan." },
    toolCtx("ses_root"),
  );
  assert.match(result.content, /Scheduled \(id sch_/);
  assert.match(result.content, /Review the scheduler integration plan/);

  // Precision: stored nextRunAt is now + 90s (server clock), not minute-rounded.
  const { entries } = await rpc.list({ sessionID: "ses_root" });
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.equal(entry.rule.type, "once");
  assert.ok(entry.nextRunAt >= before + 90_000, "not rounded down");
  assert.ok(entry.nextRunAt <= Date.now() + 90_000, "not pushed out");
  assert.equal(entry.sessionID, "ses_root");
});

test("tool enforces strict per-action arguments", async () => {
  const { tool } = await boot();
  await assert.rejects(() => tool.execute({ action: "bogus" }, toolCtx()), /bad_action/);
  await assert.rejects(() => tool.execute({ action: "add" }, toolCtx()), /bad_argument.*prompt/);
  await assert.rejects(() => tool.execute({ action: "add", prompt: "x", when: "in 1 hour", id: "nope" }, toolCtx()), /bad_argument.*add does not take/);
  await assert.rejects(() => tool.execute({ action: "list", prompt: "x" }, toolCtx()), /bad_argument.*list does not take/);
  await assert.rejects(() => tool.execute({ action: "toggle", id: "x", enabled: "yes" }, toolCtx()), /bad_argument.*enabled/);
});

test("tool scopes management to the invoking conversation's root session", async () => {
  const { tool, rpc } = await boot({ parents: { ses_child: "ses_root" } });

  // A reminder created from a child session lands in the root conversation.
  await tool.execute({ action: "add", when: "in 1 hour", prompt: "child reminder" }, toolCtx("ses_child"));
  const { entries } = await rpc.list({ sessionID: "ses_root" });
  assert.equal(entries.length, 1, "scheduled under the root session");
  assert.equal(entries[0].sessionID, "ses_root");
  const id = entries[0].id;

  // A different conversation cannot see or manage it (a scoped miss == none).
  const other = await tool.execute({ action: "list" }, toolCtx("ses_other"));
  assert.match(other.content, /No scheduled prompts/);
  await assert.rejects(() => tool.execute({ action: "remove", id }, toolCtx("ses_other")), /no_entry/);
  // The owning conversation can manage it.
  const removed = await tool.execute({ action: "remove", id }, toolCtx("ses_root"));
  assert.match(removed.content, /Removed schedule/);
});

test("tool update, toggle, and fire operate on a schedule", async () => {
  const { tool, captured, rpc } = await boot();
  await tool.execute({ action: "add", when: "in 1 hour", prompt: "first" }, toolCtx("ses_root"));
  const { entries } = await rpc.list({ sessionID: "ses_root" });
  const id = entries[0].id;

  const updated = await tool.execute({ action: "update", id, when: "in 2 hours", prompt: "second" }, toolCtx("ses_root"));
  assert.match(updated.content, /Updated schedule/);
  assert.match(updated.content, /second/);

  const toggled = await tool.execute({ action: "toggle", id, enabled: false }, toolCtx("ses_root"));
  assert.match(toggled.content, /Disabled schedule/);

  const promptsBefore = captured.prompts.length;
  const fired = await tool.execute({ action: "fire", id }, toolCtx("ses_root"));
  assert.match(fired.content, /outcome=/);
  assert.equal(captured.prompts.length, promptsBefore + 1, "fire dispatched a prompt");
  assert.equal(captured.prompts[captured.prompts.length - 1].delivery, "steer");
});

test("a failed save surfaces an error and rolls the add back", async () => {
  const { tool, rpc } = await boot({ failSave: true });
  await assert.rejects(
    () => tool.execute({ action: "add", when: "in 1 hour", prompt: "doomed" }, toolCtx("ses_root")),
    /save_failed/,
  );
  const { entries } = await rpc.list({ sessionID: "ses_root" });
  assert.equal(entries.length, 0, "no phantom in-memory schedule after a failed save");
});

test("concurrent adds do not lose changes", async () => {
  const { tool, rpc } = await boot();
  await Promise.all([
    tool.execute({ action: "add", when: "in 1 hour", prompt: "one" }, toolCtx("ses_root")),
    tool.execute({ action: "add", when: "in 2 hours", prompt: "two" }, toolCtx("ses_root")),
  ]);
  const { entries } = await rpc.list({ sessionID: "ses_root" });
  assert.equal(entries.length, 2, "both schedules persisted");
});

// ---- createSchedulerTool shape ----------------------------------------------

test("createSchedulerTool builds a well-formed tool definition", () => {
  const tool = createSchedulerTool({ ops: {}, resolveRootSession: async (s) => s });
  assert.equal(tool.name, SCHEDULER_TOOL_NAME);
  assert.equal(tool.input.type, "object");
  assert.equal(tool.input.additionalProperties, false);
  assert.deepEqual(tool.input.properties.action.enum, ["add", "list", "update", "toggle", "remove", "fire"]);
  assert.match(tool.description, /remind/i);
});
