// toolcall-guard: intercepts every tool call before execution and rejects
// degenerate calls (empty/missing arguments, duplicates, unchanged failing
// retries) with a model-visible message, plus a tripwire circuit breaker for
// runaway rejection bursts. Pure logic lives in shared.js and is unit-tested
// in tests/toolcall-guard.test.mjs. See README.md.

import { readFileSync, appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULTS, State, schemaRequired } from "./shared.js";

// The server runtime does not resolve @opencode/plugin* imports in plugin
// directories (same as scheduler/msg-summary/timeline/timelimit) - a local
// passthrough stands in for Plugin.define.
const Plugin = { define: (def) => def };

function optionsPath(env = process.env, home = homedir()) {
  const base = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  return join(base, "opencode", "plugin-options", "toolcall-guard.json");
}

function readObject(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function readOptionsFile(env = process.env, home = homedir()) {
  return readObject(optionsPath(env, home)) ?? readObject(new URL("./options.json", import.meta.url)) ?? {};
}

function dbg(...args) {
  try {
    appendFileSync(
      join(tmpdir(), "opencode", "toolcall-guard.log"),
      `${new Date().toISOString()} ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}\n`,
    );
  } catch {}
}

// `msg_` is the WIRE CONTRACT for admission ids (scheduler/shared.js).
function admissionID(now = Date.now()) {
  return `msg_${now.toString(36)}${randomUUID().replace(/-/g, "").slice(0, 10)}`;
}

async function steer(ctx, sessionID) {
  try {
    await ctx.session.prompt({
      sessionID,
      id: admissionID(),
      text:
        "toolcall-guard: this session tripped a runaway-tool-call breaker. " +
        "Stop emitting tool calls. Restate what you were trying to do and ask the user how to proceed.",
      delivery: "steer",
    });
  } catch (err) {
    dbg("steer-error", String(err));
  }
}

async function interrupt(ctx, sessionID) {
  try {
    await ctx.session.interrupt({ sessionID });
  } catch (err) {
    dbg("interrupt-error", String(err));
  }
}

export default Plugin.define({
  id: "toolcall-guard",
  async setup(ctx) {
    dbg("setup", ctx.app && ctx.app.version);
    const opts = { ...DEFAULTS, ...readOptionsFile(), ...(ctx.options ?? {}) };
    const states = new Map(); // sessionID -> State
    // tool id -> {req: string[] | null, at: number}; req null = schema
    // unknown -> the empty-args rule is skipped (never a false positive).
    const schemas = new Map();
    const NEG_TTL_MS = 30000; // re-check unknown schemas at most this often

    function stateFor(sessionID) {
      let state = states.get(sessionID);
      if (!state) {
        state = new State(opts);
        states.set(sessionID, state);
      }
      return state;
    }

    // ---- tool schema resolution ------------------------------------------
    // The empty-args rule needs each tool's required input properties. The
    // registry API is quirky: editor.list() inside a transform only shows
    // "base" registry tools (core + MCP); tools other plugins add via
    // editor.add() are invisible there. So schemas are collected from every
    // source that might see them and cached; unknown -> null -> the empty-args
    // rule is skipped for that tool (all other rules still apply).

    function cacheSet(toolID, req) {
      if (toolID == null) return;
      schemas.set(toolID, { req, at: Date.now() });
    }
    function cacheGet(toolID) {
      const hit = schemas.get(toolID);
      if (!hit) return undefined;
      if (hit.req === null && Date.now() - hit.at > NEG_TTL_MS) return undefined;
      return hit.req;
    }
    // event.tool is the sanitized registration id; cache under every form.
    // Registry item shapes vary across runtimes (input may be nested or named
    // differently), so probe several locations before giving up.
    function toolInput(tool) {
      if (!tool || typeof tool !== "object") return null;
      return (
        tool.input ??
        tool.schema ??
        tool.parameters ??
        tool.inputSchema ??
        (tool.info && tool.info.input) ??
        (tool.tool && tool.tool.input) ??
        null
      );
    }
    function cacheAdd(tool) {
      try {
        const inp = toolInput(tool);
        const req = schemaRequired(inp);
        dbg("cacheAdd", (tool && (tool.name || tool.id)) ?? "?", JSON.stringify(req));
        if (req == null) {
          let preview;
          try {
            preview =
              typeof inp === "function"
                ? `fn ${inp.name}:${inp.length}`
                : String(JSON.stringify(inp)).slice(0, 200);
          } catch {
            preview = "unpreviewable";
          }
          dbg("cacheAdd-null", (tool && (tool.name || tool.id)) ?? "?", typeof inp, preview);
        }
        if (tool && tool.id != null) cacheSet(tool.id, req);
        if (tool && tool.name != null) {
          cacheSet(tool.name, req);
          cacheSet(String(tool.name).replace(/[^a-zA-Z0-9_-]/g, "_"), req);
        }
      } catch {}
    }
    // ctx.tool.list() may return an array, {tools: [...]}, or a name->tool map.
    function scanList(list, toolID) {
      const entries = Array.isArray(list)
        ? list.map((t) => [t && (t.id || t.name), t])
        : list && Array.isArray(list.tools)
          ? list.tools.map((t) => [t && (t.id || t.name), t])
          : list && typeof list === "object"
            ? Object.entries(list)
            : [];
      for (const [key, t] of entries) {
        if (!t || typeof t !== "object") continue;
        if (key === toolID || t.id === toolID || t.name === toolID) return schemaRequired(toolInput(t));
      }
      return null;
    }

    async function resolveRequired(toolID) {
      const hit = cacheGet(toolID);
      if (hit !== undefined) return hit;
      let req = null;
      try {
        if (typeof ctx.tool.list === "function") {
          const list = ctx.tool.list();
          req = scanList(list, toolID);
          dbg("list-scan", toolID, Array.isArray(list) ? list.length : typeof list, JSON.stringify(req));
        }
      } catch (err) {
        dbg("list-error", String(err));
      }
      if (req == null) {
        try {
          if (typeof ctx.tool.get === "function") {
            const t = ctx.tool.get(toolID);
            if (t) req = schemaRequired(toolInput(t));
          }
        } catch (err) {
          dbg("get-error", String(err));
        }
      }
      if (req == null) {
        try {
          const snap = typeof ctx.tool.snapshot === "function" ? ctx.tool.snapshot() : null;
          const arr = Array.isArray(snap) ? snap : Array.isArray(snap && snap.tools) ? snap.tools : null;
          if (arr) req = scanList(arr, toolID);
        } catch (err) {
          dbg("snapshot-error", String(err));
        }
      }
      cacheSet(toolID, req); // cache misses too; re-checked after NEG_TTL_MS
      dbg("resolve", toolID, JSON.stringify(req));
      return req;
    }

    // Spy on later plugin registrations: wrap ctx.tool.transform so any tool
    // added through a transform registered after this setup has its schema
    // captured at add time. This is how plugin-defined tools (invisible to
    // editor.list()) are seen. Fail-open: if the runtime refuses the wrap,
    // resolution just loses one source.
    try {
      const origTransform = ctx.tool.transform.bind(ctx.tool);
      ctx.tool.transform = (cb) =>
        origTransform((editor) => {
          try {
            const origAdd = editor.add.bind(editor);
            editor.add = (tool) => {
              dbg("spy-add", tool && tool.name);
              cacheAdd(tool);
              return origAdd(tool);
            };
          } catch {}
          return cb(editor);
        });
    } catch (err) {
      dbg("spy-error", String(err));
    }

    // Read-only pass over the base registry (core + MCP tools); the runtime
    // re-applies it when the registry changes, so late registrations are
    // picked up. Never mutates a tool.
    await ctx.tool.transform((editor) => {
      const tools = editor.list();
      dbg("registry-pass", tools.length);
      for (const tool of tools) cacheAdd(tool);
    });
    dbg(
      "schemas",
      [...schemas.keys()].map((k) => `${k}=${JSON.stringify(schemas.get(k).req)}`).join(" "),
    );
    try {
      dbg("tool-api", Object.keys(ctx.tool).join(","));
    } catch {}

    const before = await ctx.tool.hook("execute.before", async (event) => {
      const state = stateFor(event.sessionID);
      let required = null;
      try {
        required = await resolveRequired(event.tool);
      } catch (err) {
        dbg("resolve-error", String(err));
      }
      let decision;
      try {
        decision = state.check(event.tool, event.input, required);
      } catch (err) {
        dbg("guard-error", String(err));
        return; // fail open: a guard bug must never block a tool call
      }
      if (decision.ok) {
        try {
          state.dispatch(event.id, decision.sig);
        } catch (err) {
          dbg("dispatch-error", String(err));
        }
        return;
      }

      let escalation = null;
      try {
        escalation = state.recordRejection();
      } catch (err) {
        dbg("rejection-error", String(err));
      }
      dbg("reject", event.tool, decision.reason, escalation ?? "");
      if (escalation === "steer") steer(ctx, event.sessionID);
      if (escalation === "interrupt") interrupt(ctx, event.sessionID);

      // Throwing from execute.before maps to OpenCode's Tool.Error failure
      // channel: the call becomes a failed tool call carrying this message, so
      // the model sees why and can re-issue a corrected call. Nothing executes.
      throw new Error(decision.message);
    });

    // Learn required keys from the core validator's own complaints: its error
    // lists "- <key>: Missing key" for every absent required property. The
    // first invalid call teaches the schema; every later empty call to that
    // tool gets the guard's message. A real schema (from registry/spy) wins.
    function learnMissing(toolID, error) {
      try {
        const msg = error && error.message ? error.message : typeof error === "string" ? error : "";
        const keys = [...msg.matchAll(/^- (.+?): (?:Missing key|Required)$/gm)].map((m) => m[1].trim());
        if (keys.length === 0) return;
        const cur = schemas.get(toolID);
        if (cur && cur.req != null) return;
        cacheSet(toolID, keys);
        cacheSet(String(toolID).replace(/[^a-zA-Z0-9_-]/g, "_"), keys);
        dbg("learned", toolID, JSON.stringify(keys));
      } catch (err) {
        dbg("learn-error", String(err));
      }
    }

    const after = await ctx.tool.hook("execute.after", (event) => {
      try {
        stateFor(event.sessionID).finish(event.id, event.status);
        if (event.status === "error") learnMissing(event.tool, event.error);
      } catch (err) {
        dbg("finish-error", String(err));
      }
    });

    return () => {
      before.dispose();
      after.dispose();
    };
  },
});
