// scheduler/tools.js — the model-facing `scheduler` tool: schema, strict
// per-action validation, and an execute adapter over the shared schedule ops
// (the SAME ops the `sched` RPC exposes to the TUI, so chat-created and
// UI-created schedules are one set of schedules).
//
// Deliberately free of any @opencode/plugin* import: the server runtime cannot
// resolve those (see index.js's local Plugin passthrough), so the tool is built
// as a plain definition object and handed to ctx.tool.transform by index.js.

import { describeScheduleRule, formatLocalDateTime, promptExcerpt } from "./shared.js";

export const SCHEDULER_TOOL_NAME = "scheduler";

export const SCHEDULER_TOOL_DESCRIPTION = [
  "Create and manage scheduled prompts — reminders and recurring follow-ups — for the current conversation.",
  "Use this whenever the user asks to be reminded of something later, to follow up after a delay, to run a prompt at a future time, or to repeat a check on a schedule (e.g. \"remind me in 1 hour to check this again\", \"every morning run the report\").",
  "When adding, write the future `prompt` as a self-contained instruction that makes sense on its own when it fires. Do NOT phrase it as 'remind me later to ...' (that would recursively re-schedule); the prompt should BE the reminder or the next action to take.",
  "`when` accepts a relative delay (`in 30 seconds`, `in 45 minutes`, `in 1 hour`, `in 2 days`), an absolute local `YYYY-MM-DD HH:mm`, or a recurrence (`every 15 minutes`, `daily at 09:00`, `weekly mon,fri at 09:00`, `cron 0 9 * * *`).",
  "Only schedule when the user asks. Do not create recurring work unless the user explicitly wants it repeated.",
  "After adding or updating, tell the user exactly what was scheduled and its resolved next-run time.",
].join(" ");

const ACTIONS = ["add", "list", "update", "toggle", "remove", "fire"];
const STRING_FIELDS = ["prompt", "when", "id"];

// Strict field contract per action: required fields must be present, and any
// field outside the allowed set is rejected rather than silently ignored.
const ACTION_SPEC = {
  add: { required: ["prompt", "when"], allowed: ["prompt", "when", "enabled"] },
  list: { required: [], allowed: [] },
  update: { required: ["id"], allowed: ["id", "prompt", "when"] },
  toggle: { required: ["id", "enabled"], allowed: ["id", "enabled"] },
  remove: { required: ["id"], allowed: ["id"] },
  fire: { required: ["id"], allowed: ["id"] },
};

export const SCHEDULER_TOOL_INPUT = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ACTIONS,
      description: "What to do: add, list, update, toggle, remove, or fire.",
    },
    prompt: {
      type: "string",
      description: "The prompt delivered to the session when the schedule fires. Required for add; optional for update.",
    },
    when: {
      type: "string",
      description: "When to fire. Required for add; optional for update. A relative delay (`in N seconds|minutes|hours|days|weeks`), an absolute `YYYY-MM-DD HH:mm`, or a recurrence (`every N ...`, `daily at HH:mm`, `weekly <days> at HH:mm`, `cron ...`).",
    },
    id: {
      type: "string",
      description: "Schedule id (returned by add/list). Required for update, toggle, remove, and fire.",
    },
    enabled: {
      type: "boolean",
      description: "true to enable, false to disable. Required for toggle; omit on add to create an enabled schedule.",
    },
  },
  required: ["action"],
  additionalProperties: false,
};

// Tool validation errors surface to the model as failed tool calls; throwing a
// plain Error keeps them visible so the model can correct itself.
function fail(kind, message) {
  throw new Error(`${kind}: ${message}`);
}

function validate(input) {
  const args = input && typeof input === "object" ? input : {};
  const action = typeof args.action === "string" ? args.action : "";
  const spec = ACTION_SPEC[action];
  if (!spec) fail("bad_action", `unknown action: ${String(args.action)}`);
  for (const key of Object.keys(args)) {
    if (key === "action") continue;
    if (!spec.allowed.includes(key)) fail("bad_argument", `${action} does not take \`${key}\``);
  }
  for (const key of spec.required) {
    if (args[key] == null) fail("bad_argument", `${action} requires \`${key}\``);
  }
  for (const key of STRING_FIELDS) {
    if (args[key] != null && typeof args[key] !== "string") fail("bad_argument", `\`${key}\` must be a string`);
  }
  if (args.enabled != null && typeof args.enabled !== "boolean") fail("bad_argument", "`enabled` must be a boolean");
  return args;
}

function dueText(entry) {
  const at = entry?.nextRunAt;
  if (at == null) return "on request / ASAP";
  const when = formatLocalDateTime(at);
  const rule = describeScheduleRule(entry.rule);
  // A one-shot's rule description IS the formatted time — don't print it twice.
  return rule === when ? when : `${when} (${rule})`;
}

export function createSchedulerTool({ ops, resolveRootSession }) {
  return {
    name: SCHEDULER_TOOL_NAME,
    description: SCHEDULER_TOOL_DESCRIPTION,
    input: SCHEDULER_TOOL_INPUT,
    output: { type: "string" },
    // The `scheduler` permission action is enforced by the core before this runs
    // (base policy allows it; add { action: "scheduler", resource: "*", effect:
    // "deny" | "ask" } to restrict autonomous use).
    options: { permission: "scheduler", codemode: true },

    execute: async (input, context) => {
      const args = validate(input);
      const action = args.action;

      if (action === "add") {
        const sessionID = await resolveRootSession(context.sessionID);
        const { entry } = await ops.add(
          { sessionID, prompt: args.prompt, when: args.when, enabled: args.enabled },
          fail,
        );
        return {
          output: `Scheduled (id ${entry.id}) for ${dueText(entry)} in this conversation.\nPrompt: ${promptExcerpt(entry.prompt, 120)}`,
          content: `Scheduled (id ${entry.id}) for ${dueText(entry)} in this conversation.\nPrompt: ${promptExcerpt(entry.prompt, 120)}`,
        };
      }

      if (action === "list") {
        const sessionID = await resolveRootSession(context.sessionID);
        const { entries } = await ops.list(sessionID);
        if (!entries.length) {
          const msg = "No scheduled prompts for this conversation.";
          return { output: msg, content: msg };
        }
        const rows = entries.map((entry) => ({
          id: entry.id,
          state: entry.state,
          when: describeScheduleRule(entry.rule),
          nextRunAt: entry.nextRunAt,
          prompt: promptExcerpt(entry.prompt, 120),
        }));
        const text = JSON.stringify(rows, null, 2);
        return { output: text, content: text };
      }

      // update / toggle / remove / fire are scoped to the invoking conversation's
      // root session: an id from another session reports "no schedule" (no leak).
      const sessionID = await resolveRootSession(context.sessionID);
      const scope = { scope: sessionID };

      if (action === "update") {
        const { entry } = await ops.update(
          { id: args.id, prompt: args.prompt, when: args.when, ...scope },
          fail,
        );
        const msg = `Updated schedule ${entry.id}: now fires ${dueText(entry)}\nPrompt: ${promptExcerpt(entry.prompt, 120)}`;
        return { output: msg, content: msg };
      }

      if (action === "toggle") {
        const { entry } = await ops.toggle({ id: args.id, enabled: args.enabled, ...scope }, fail);
        const msg = `${entry.enabled ? "Enabled" : "Disabled"} schedule ${entry.id}: ${dueText(entry)}`;
        return { output: msg, content: msg };
      }

      if (action === "remove") {
        await ops.remove({ id: args.id, ...scope }, fail);
        const msg = `Removed schedule ${args.id}.`;
        return { output: msg, content: msg };
      }

      // action === "fire"
      const { outcome, entry } = await ops.fire({ id: args.id, ...scope }, fail);
      const msg = `Fired schedule ${entry.id}: outcome=${outcome}.`;
      return { output: msg, content: msg };
    },
  };
}
