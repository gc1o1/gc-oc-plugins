// Server side of the fav-models plugin.
//
// Registers tools so the agent can read and edit the ladder that the TUI
// cycles through with F3/F4. Everything is persisted to a plain JSON file
// (see ladder-store.js), so it survives server restarts and hand edits.
//
// `@opencode/plugin` is not resolvable from the server plugin runtime, so
// `define` is a local identity helper (the same pattern other plugins use).

import { FavModelsRpc, createSessionControl } from "./control.js";

import {
  addEntry,
  describeEntry,
  readLadder,
  removeEntry,
  resolveLadderPath,
  setEntry,
  writeLadder,
} from "./ladder-store.js";

const Plugin = { define: (definition) => definition };

const AUTO_SWITCH_KEY = "auto-switch/sessions";
// Keep opt-ins across a TUI or server restart, but do not let a forgotten
// session keep switching models for weeks.
const AUTO_SWITCH_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function validIdentity(entry) {
  return (
    !!entry &&
    typeof entry.label === "string" &&
    typeof entry.providerID === "string" &&
    typeof entry.modelID === "string" &&
    (entry.variant === undefined || typeof entry.variant === "string") &&
    (entry.note === undefined || typeof entry.note === "string")
  );
}

export function restoreAutoSwitch(saved, nowMs = Date.now(), ttlMs = AUTO_SWITCH_TTL_MS) {
  const initial = new Map();
  if (!saved || saved.version !== 1 || !Array.isArray(saved.sessions)) return initial;
  for (const item of saved.sessions) {
    if (!item || typeof item.sessionID !== "string" || !item.sessionID) continue;
    if (!Number.isFinite(item.enabledAt)) continue;
    if (item.enabled !== undefined && typeof item.enabled !== "boolean") continue;
    if (!Array.isArray(item.allowed) || !item.allowed.length || !item.allowed.every(validIdentity)) continue;
    const allowed = item.allowed.map((entry) => ({ ...entry }));
    initial.set(item.sessionID, {
      enabled: item.enabled !== false && item.enabledAt >= nowMs - ttlMs,
      allowed,
      used: Number.isSafeInteger(item.used) && item.used >= 0 ? item.used : 0,
      lastSwitchAt: Number.isFinite(item.lastSwitchAt) && item.lastSwitchAt >= 0 ? item.lastSwitchAt : 0,
      lastTarget: validIdentity(item.lastTarget) ? { ...item.lastTarget } : undefined,
      pendingTarget: undefined,
      enabledAt: item.enabledAt,
    });
  }
  return initial;
}

function persistAutoSwitch(storage) {
  if (!storage) return undefined;
  let chain = Promise.resolve();
  return (state) => {
    chain = chain
      .catch(() => {})
      .then(() => storage.set(AUTO_SWITCH_KEY, state))
      .catch((error) => console.error("fav-models: could not persist automatic switching", error));
    return chain;
  };
}

const ENTRY_PROPERTIES = {
  label: {
    type: "string",
    description: "Short display name, e.g. small-fast.",
  },
  providerID: {
    type: "string",
    description: "Provider id, e.g. acme.",
  },
  modelID: {
    type: "string",
    description: "Real model id sent on the wire, e.g. model-large-2026-01-01.",
  },
  variant: {
    type: "string",
    description:
      "Effort/variant for the model, e.g. low, medium, high, xhigh, max. Omit for the model default.",
  },
  note: {
    type: "string",
    description:
      "Optional short reminder shown right-aligned in the picker, e.g. `cost $0.42 · IQ 41`. An empty string clears it.",
  },
};

function asResult(value) {
  const text =
    typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return { output: text, content: text };
}

function snapshot(ladder, extra = {}) {
  const total = ladder.entries.length;
  return {
    path: resolveLadderPath(),
    cursor: ladder.cursor,
    ...extra,
    entries: ladder.entries.map((entry, index) => ({
      index,
      label: entry.label,
      providerID: entry.providerID,
      modelID: entry.modelID,
      variant: entry.variant,
      note: entry.note,
      description: describeEntry(entry, index, total),
      current: index === ladder.cursor,
    })),
  };
}

function defaultProviderID(ladder) {
  return ladder.entries.length ? ladder.entries[0].providerID : undefined;
}

export default Plugin.define({
  id: "fav-models",
  async setup(ctx) {
    let saved;
    if (ctx.storage) {
      try {
        saved = await ctx.storage.get(AUTO_SWITCH_KEY);
      } catch (error) {
        console.error("fav-models: could not read automatic switching state", error);
      }
    }
    const control = createSessionControl(ctx.session, {
      switchLimit: ctx.options?.switchLimit,
      switchCooldownMs: ctx.options?.switchCooldownMs,
      initial: restoreAutoSwitch(saved),
      onChange: persistAutoSwitch(ctx.storage),
    });
    const tools = [
      {
        name: "fav_models_list",
        description:
          "List the fav-models ladder: the real model id + effort pairs cycled by the F3/F4 commands. `current` marks the last applied row.",
        input: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        output: { type: "string" },
        options: { permission: "fav-models", codemode: true },
        async execute() {
          return asResult(snapshot(readLadder()));
        },
      },
      {
        name: "fav_models_add",
        description:
          "Append a model+effort pair to the fav-models ladder, or insert it at a zero-based position with `index`.",
        input: {
          type: "object",
          properties: {
            ...ENTRY_PROPERTIES,
            index: {
              type: "integer",
              minimum: 0,
              description:
                "Optional insert position (0-based). Appended when omitted.",
            },
          },
          required: ["modelID"],
          additionalProperties: false,
        },
        output: { type: "string" },
        options: { permission: "fav-models", codemode: true },
        async execute(args = {}) {
          const current = readLadder();
          const providerID = args.providerID || defaultProviderID(current);
          if (!providerID) {
            throw new Error(
              "providerID is required when the ladder has no entries yet",
            );
          }

          let ladder = addEntry(current, {
            label: args.label,
            providerID,
            modelID: args.modelID,
            variant: args.variant,
            note: args.note,
          });

          if (Number.isInteger(args.index)) {
            const added = ladder.entries.pop();
            const at = Math.min(Math.max(args.index, 0), ladder.entries.length);
            ladder.entries.splice(at, 0, added);
            if (at <= ladder.cursor) {
              ladder.cursor = Math.min(
                ladder.cursor + 1,
                ladder.entries.length - 1,
              );
            }
          }

          writeLadder(ladder);
          return asResult(snapshot(ladder, { added: args.modelID }));
        },
      },
      {
        name: "fav_models_remove",
        description:
          "Remove a fav-models ladder row by zero-based index or by label/model id.",
        input: {
          type: "object",
          properties: {
            index: { type: "integer", minimum: 0, description: "Zero-based row index." },
            label: {
              type: "string",
              description: "Row label or model id to remove.",
            },
          },
          additionalProperties: false,
        },
        output: { type: "string" },
        options: { permission: "fav-models", codemode: true },
        async execute(args = {}) {
          const target = Number.isInteger(args.index) ? args.index : args.label;
          if (target === undefined) {
            throw new Error("pass `index` or `label`");
          }
          const ladder = removeEntry(readLadder(), target);
          writeLadder(ladder);
          return asResult(snapshot(ladder, { removed: target }));
        },
      },
      {
        name: "fav_models_set",
        description:
          "Update the row at a zero-based index (label, providerID, modelID, variant and/or note).",
        input: {
          type: "object",
          properties: {
            index: {
              type: "integer",
              minimum: 0,
              description: "Zero-based row index.",
            },
            ...ENTRY_PROPERTIES,
          },
          required: ["index"],
          additionalProperties: false,
        },
        output: { type: "string" },
        options: { permission: "fav-models", codemode: true },
        async execute(args = {}) {
          const patch = {};
          for (const key of ["label", "providerID", "modelID", "variant", "note"]) {
            if (args[key] !== undefined) patch[key] = args[key];
          }
          if (!Object.keys(patch).length) {
            throw new Error("pass at least one field to update");
          }

          const ladder = setEntry(readLadder(), args.index, patch);
          writeLadder(ladder);
          return asResult(snapshot(ladder, { updated: args.index }));
        },
      },
      {
        name: "fav_models_check",
        description:
          "Validate the ladder file: duplicate labels, empty required fields and rows that are exact duplicates. Does not contact the provider.",
        input: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        output: { type: "string" },
        options: { permission: "fav-models", codemode: true },
        async execute() {
          const ladder = readLadder();
          const problems = [];
          const seenLabels = new Map();
          const seenRows = new Map();

          for (const [index, entry] of ladder.entries.entries()) {
            if (entry.label) {
              const prior = seenLabels.get(entry.label);
              if (prior !== undefined) {
                problems.push(
                  `row ${index}: duplicate label "${entry.label}" (also row ${prior})`,
                );
              } else {
                seenLabels.set(entry.label, index);
              }
            }

            const key = [
              entry.providerID,
              entry.modelID,
              entry.variant || "",
            ].join("\u0000");
            const prior = seenRows.get(key);
            if (prior !== undefined) {
              problems.push(
                `row ${index}: duplicate of row ${prior} (${entry.providerID}/${entry.modelID}${entry.variant ? "@" + entry.variant : ""})`,
              );
            } else {
              seenRows.set(key, index);
            }
          }

          return asResult({
            path: resolveLadderPath(),
            entries: ladder.entries.length,
            ok: problems.length === 0,
            problems,
          });
        },
      },
      {
        name: "fav_models_switch",
        description: "Switch to an explicitly permitted favourite model when it benefits routing.",
        input: {
          type: "object", properties: { label: { type: "string" }, reason: { type: "string" } },
          required: ["label", "reason"], additionalProperties: false,
        },
        output: { type: "string" },
        options: { permission: "fav-models-switch", codemode: true },
        async execute(input, toolContext) {
          if (!toolContext?.sessionID || typeof toolContext.sessionID !== "string") throw new Error("tool session ID required");
          if (!input || Object.keys(input).some((key) => key !== "label" && key !== "reason")) throw new Error("invalid switch arguments");
          const result = await control.switch({ sessionID: toolContext.sessionID, label: input.label, reason: input.reason });
          return asResult({ ...result, note: "session API accepted this switch; the next request and composer behavior are not verified" });
        },
      },
    ];

    const registration = await ctx.tool.transform((editor) => {
      for (const tool of tools) editor.add(tool);
    });

    let rpc, hook;
    const controller = new AbortController();
    try {
      rpc = await ctx.rpc.register(FavModelsRpc, {
        enable: (input) => control.enable(input),
        disable: ({ sessionID }) => control.disable(sessionID),
        status: (input) => control.status(input),
        switch: (input) => control.switch(input),
      });
      hook = await ctx.session.hook("context", (event) => {
        if (!control.isEnabled(event.sessionID)) return;
        const rungs = control.allowedDetails(event.sessionID)
          .map((entry) => `- ${entry.label} = ${entry.modelID}${entry.variant ? "@" + entry.variant : ""}${entry.note ? ` (${entry.note})` : ""}`)
          .join("\n");
        event.system.push({ type: "text", text: [
          `Automatic model switching is enabled for this session. You may call fav_models_switch only with the label of one of these rungs; each line shows the real model and effort the label selects${rungs ? `:\n${rungs}` : ""}.`,
          "Before substantive work on a new or resumed task, assess whether the current model is suitable. Use the available conversation history, summaries, tool results, and user corrections to recover the active task and its unresolved difficulties, not just the latest message. A brief continuation such as 'Go ahead' inherits the difficulty of the work being approved; it is not automatically an easy task. Do not invent history missing from context.",
          "Choose the cheapest permitted model likely to complete the remaining work reliably, using the candidate capability and cost notes when available. Escalate for difficult reasoning, unresolved contradictions, or user corrections exposing a flawed approach. After two substantive failed attempts at the same problem, reassess before another attempt and switch to a stronger suitable candidate if available. Judge previous answer quality by verification results, actual progress, and user feedback, not your confidence; a missing dependency, transient tool error, or expected failing test alone does not establish a reasoning failure.",
          "Tasks may alternate in difficulty. Reassess at meaningful task boundaries, material changes in complexity, or repeated substantive failures, not after every tool call. Consider a cheaper suitable model once the hard decisions are resolved and only routine edits, checks, or reporting remain. Avoid churn: do not switch to the current model, merely to demonstrate switching, or back and forth without new evidence. If a switch is warranted, call fav_models_switch before continuing substantive work and give a concise, evidence-based reason. Otherwise continue without announcing the assessment. This is an internal routing assessment, not a request to reveal private reasoning. A switch cannot alter a model request already in flight; do not claim provider execution is verified merely because the switch API accepted it.",
        ].join("\n\n") });
      });
      const events = ctx.event.subscribe({ types: ["session.model.selected"], signal: controller.signal });
      void (async () => {
        try {
          for await (const event of events) {
            const data = event.data;
            if (control.isEnabled(data?.sessionID) && !control.isOwnTarget(data.sessionID, data.model)) {
              void control.disableOnExternalSelection(data.sessionID).catch((error) => console.error("fav-models: failed to disable after model selection", error));
            }
          }
        } catch (error) {
          if (!controller.signal.aborted) console.error("fav-models: model selection event stream failed", error);
        }
      })();
    } catch (error) {
      controller.abort();
      control.dispose();
      try { await hook?.dispose?.(); } finally {
        try { await rpc?.unregister?.(); await rpc?.dispose?.(); } finally { await registration?.dispose?.(); }
      }
      throw error;
    }
    return async () => {
      controller.abort();
      control.dispose();
      try { await hook?.dispose?.(); } finally {
        try { if (rpc?.dispose) await rpc.dispose(); else await rpc?.unregister?.(); } finally { await registration?.dispose?.(); }
      }
    };
  },
});
