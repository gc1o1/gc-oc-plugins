// sess-stats/shared.js — pure helpers shared by the server half (index.js),
// the TUI half (tui.js), and the unit tests.  No TUI/server runtime imports
// (node:fs only for the /sstats-mini user config); everything else here is
// plain JS.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
//
// Input: the v2 session message stream (see the companion TUI's docs/
// V2-CONTRACTS.md): flat wire records ({id, type: "user"|"assistant"|"idle",
// time: {created, ...}, cost, tokens: {input, output, reasoning,
// cache: {read, write}}}) and the older {info, parts} wrapper.  Output:
// per-request histograms as a function of request number — cost per request
// or cumulative (the menu's "cost values"),
// context-window size after each request, tokens/sec, and cache hit rate —
// rendered as [{text, tone, parts}] rows for a full-screen session panel,
// plus a text-free mini of the same series (renderMini: cost per request or
// cumulative, context, tokens/sec, cache rate, duration over the recent
// requests) for the
// sidebar — its every knob lives in MINI_OPTIONS and options.json (the
// /sstats-mini menu), the defaults being two rows per bar plot with the bars
// colored by model; a plot may instead be a one-row heat strip keyed on
// value color, or hidden.
//
// One assistant message is one LLM request (the timeline plugin's
// convention).  Context-after semantics follow the companion TUI's
// the companion TUI's context module: opencode splits cached input out of
// `tokens.input`, so the prompt tokens of a request are
// `input + cache.read + cache.write`, and the context left behind after it
// is that prompt plus what it produced (output + reasoning) — everything the
// next request's prompt will carry.  fmtCost / parseMessageCost mirror
// the companion TUI's stats module (inspiration source,
// never modified).
//
// Four histograms are drawn against request number — cost per request or
// cumulative (the menu's "cost values"),
// context-window size after each request, per-request tokens/sec, and
// per-request cache hit rate — a quarter of the screen each (all four on
// one screen), every bar carrying the color of the model
// that served that request
// (rows are [{text, tone, parts}]; a part is a same-tone run of columns),
// with a model legend row on top.  All four share one label width and so
// one x axis (same request numbers, byte-identical rows); a zoom window
// (opts.zoom) slides that axis's starting point towards the recent
// requests.  The tones named "m:N" are model palette slots; only the TUI
// half maps them to theme colors.

// ---- the RPC contract ------------------------------------------------------
// Defined inline: neither runtime resolves a @opencode/plugin/rpc import here,
// so this literal IS the definition and ctx.rpc.register / context.client.rpc
// do the runtime work around it.

// Rows are [{text, tone, parts}]; a part is a same-tone run of columns
// (model-colored bar cells); text is the parts' concatenation and tone the
// first part's, so single-tone rows stay backward compatible.
const ROWS_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    properties: {
      text: { type: "string" },
      tone: { type: "string" },
      // Sidebar-only hover text, one entry per mini cell that holds one or
      // more requests (no padding tips).
      tips: { type: "array", items: { type: "string" } },
      // Layout flags: `rule` underlines the row (a mini plot's baseline
      // separator), `plot` numbers the row's plot (the "hue per plot" ramp
      // needs it; the panel's title rows double as its maximize buttons),
      // `kind` is "bar", "gap" (blank or stats row) or "strip" (the model
      // strip row) in the mini, and "title", "chart" or "strip" (ONE strip
      // row under all four plots) in the panel, and `labelW`
      // counts the left columns before the cells (the mini's range-label
      // gutter — hover tips index the cells after it).
      rule: { type: "boolean" },
      plot: { type: "number" },
      kind: { type: "string" },
      labelW: { type: "number" },
      parts: {
        type: "array",
        items: {
          type: "object",
          properties: {
            text: { type: "string" },
            tone: { type: "string" },
            shade: { type: "string" },
          },
          required: ["text", "tone"],
        },
      },
    },
    required: ["text", "tone"],
  },
}

// The envelope both methods share (panel rows and sidebar mini rows come
// back wrapped the same way).
const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    rows: ROWS_SCHEMA,
    generatedAt: { type: "number" },
    live: { type: "boolean" },
    requests: { type: "number" },
    tasks: { type: "number" },
    cost: { type: "number" },
    // The main session's cost vs its subagent (child) sessions' spend and
    // the two added up; `context` stays the main conversation's own window
    // (children have their own).
    totalCost: { type: "number" },
    parentIDs: { type: "array", items: { type: "string" } },
    // The visible window's first request id: the TUI anchors its full-history
    // base on it and sends it back as `requestAnchor` on the next call.
    firstRequestID: { type: "string" },
    // True when this server applies `requestNumbers` (gap-safe per-request
    // numbering); the TUI sends that input only after seeing it.
    requestNumbering: { type: "boolean" },
    subagents: {
      type: "object",
      properties: {
        count: { type: "number" },
        cost: { type: "number" },
        tin: { type: "number" },
        tout: { type: "number" },
        complete: { type: "boolean" },
        usageComplete: { type: "boolean" },
        countKnown: { type: "boolean" },
        countComplete: { type: "boolean" },
        costKnown: { type: "boolean" },
        awaitingParentIDs: { type: "boolean" },
        circuitOpen: { type: "boolean" },
        estimateCost: { type: "number" },
        estimatePartial: { type: "boolean" },
        estimateTin: { type: "number" },
        estimateTout: { type: "number" },
        unattributed: { type: "number" },
      },
      required: ["count", "cost", "tin", "tout"],
    },
    context: { type: "number" },
    // The tip row's fallback: "" at zoom 0, else the wheel-zoom note
    // ("zoom +1 · 24 of 470 req").  The cost readout lives in the
    // per-plot stats rows ("1 row with stats" separation).
    idle: { type: "string" },
  },
  required: ["rows"],
}

const ERRORS = {
  no_session: { description: "no sessionID given" },
  fetch_failed: { description: "could not load the session messages" },
}

// The sanitized child snapshot both methods accept. The panel scans it in
// the TUI and sends it here; the mini receives the same snapshot on its
// later fetches, so the two views apply the same attribution rules.
const ATTRIBUTION_SCHEMA = {
  type: "object",
  properties: {
    complete: { type: "boolean" }, countComplete: { type: "boolean" }, usageComplete: { type: "boolean" }, count: { type: "number" }, cost: { type: "number" },
    tin: { type: "number" }, tout: { type: "number" }, unattributed: { type: "number" },
    byRequest: { type: "array", items: { type: "object", properties: {
      id: { type: "string" }, cost: { type: "number" },
    }, required: ["id", "cost"] } },
    records: { type: "array", items: { type: "object", properties: {
      id: { type: "string" }, cost: { type: "number" }, tin: { type: "number" }, tout: { type: "number" },
      usageKnown: { type: "boolean" }, owner: { type: "string" },
      ancestors: { type: "array", items: { type: "string" } },
      // Optional: older snapshots do not carry the child's agent.
      agent: { type: "string" },
    }, required: ["id", "cost", "tin", "tout", "usageKnown", "owner", "ancestors"] } },
  },
  required: ["complete", "count", "cost", "tin", "tout", "unattributed", "byRequest"],
}

export const StatsRpc = {
  id: "sstats",
  methods: {
    render: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          width: { type: "number" },
          height: { type: "number" },
          // Zoom level for the x axes: 0 shows the whole session, N the
          // last max(2, ceil(requests / 2^N)) requests (see zoomFrom).
          zoom: { type: "number" },
          // The "[+]" maximize button on a plot's title (keys 1-4 / 0 in
          // the TUI): 0..3 takes that plot over the whole screen, absent
          // (or -1) shows all four.
          focus: { type: "number" },
          childScanPending: { type: "boolean" },
          attribution: ATTRIBUTION_SCHEMA,
          // Session-anchored request numbering: the TUI's full-history scan
          // says how many requests precede the first one this server can see
          // (requestBase/requestBaseIndex).  `requestAnchor` is that first
          // request's id, so a stale base is ignored rather than shifting the
          // wrong window.
          requestAnchor: { type: "string" },
          requestBase: { type: "number" },
          // Gap-safe numbering: one entry per message the client saw, 0 for
          // non-requests, the absolute request number otherwise; anchored on
          // the first message id so a moved window is ignored.
          requestNumbers: { type: "array", items: { type: "number" } },
          requestNumbersAnchor: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: OUTPUT_SCHEMA,
      errors: ERRORS,
    },
    // The sidebar mini (renderMini): the mini plots over the recent
    // requests (ONE per cell at the default packing — the window is
    // width-many requests).  No height or glyph input: the block's shape is
    // options.json's job (the /sstats-mini menu, MINI_OPTIONS) and the
    // defaults draw braille everywhere (PuTTY and friends lack block
    // glyphs, braille is unambiguous width in every terminal).
    mini: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          width: { type: "number" },
          // Wheel zoom level (renderMini's 4th argument): 0 = the x-axis
          // window option's window, +N halves it (fewer requests, finer
          // bins), -N doubles it (floor: the whole session) — always the
          // most recent requests, newest at the right edge.
          zoom: { type: "number" },
          // The TUI scans the session tree once and supplies the same
          // sanitized snapshot to later mini fetches. Without this property
          // the RPC schema rejected it, so the lean mini always fell back to
          // the main session's cost.
          attribution: ATTRIBUTION_SCHEMA,
          // Session-anchored numbering, as in render: the mini's own
          // full-history scan supplies the base for the first request the
          // server's compaction-trimmed context still holds.
          requestAnchor: { type: "string" },
          requestBase: { type: "number" },
          requestNumbers: { type: "array", items: { type: "number" } },
          requestNumbersAnchor: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: OUTPUT_SCHEMA,
      errors: ERRORS,
    },
  },
  events: {},
}

export const DEFAULT_WIDTH = 100
export const DEFAULT_HEIGHT = 40

// The panel size is a TUI fact; the server clamps it so one bogus value
// cannot build absurd charts.  Bounds are generous on purpose: the charts
// should span the whole terminal, not a fixed-size slice of it.
export function clampWidth(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(36, Math.min(512, Math.round(n))) : DEFAULT_WIDTH
}

export function clampHeight(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(16, Math.min(200, Math.round(n))) : DEFAULT_HEIGHT
}

// The sidebar mini width IS its request window at the default packing (one
// request per column — MINI_OPTIONS "packing" folds two per cell, the
// whole session, or a fixed 20/40/80/100-request window into the same
// columns), so the floor is much lower than the
// panel's: a narrow sidebar just shows fewer requests.
export function clampMiniWidth(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(4, Math.min(512, Math.round(n))) : DEFAULT_WIDTH
}

// Sidebar header disclosure glyphs, ASCII ONLY (the plugin convention: `v`
// expanded, `>` collapsed — plain characters render even in an old terminal
// whose font or code page has no Unicode triangles).  The header text node
// carries the glyph and the bold "Stats" title together, so the icon and the
// title are one click target.  The tests assert each glyph stays printable
// ASCII, one column wide.
export const MINI_GLYPHS = { open: "v", closed: ">" }

// ---- display options (the /sstats-mini menu) --------------------------------

// Every ordinary display knob lives here as data — the Shared and Sidebar
// menu pages render straight from MINI_OPTIONS and miniOptions() clamps
// whatever comes back, so a corrupt options.json can never break a render.
// The file lives beside this module (options.json — msg-summary's
// options.json precedent) and is written whole on every menu change; a
// missing file means the defaults, which are exactly the old fixed behavior.
// kind "enum" cycles through `values` (the menu shows `labels[i]`), "bool"
// is an on/off toggle, "range" steps by `step` between min and max.  An enum
// may carry a `legacy` map so an older boolean value still loads (the five
// per-plot style knobs: true -> "bar", false -> "off").  The
// `scope` field files each knob into the Shared ("both": one set of display
// settings, applied uniformly to both views) or Sidebar ("sidebar": the mini
// only) page.  The five plot style enums keep scope "sidebar" for
// compatibility but are edited on each plot's Plots detail page, not the
// Sidebar page.  `group` headers appear only where a group holds several
// rows of a page.  The array is written in display order within a page.
export const MINI_OPTIONS = [
  // ---- shared by the sidebar mini and the full screen panel ----
  { id: "xAxis", scope: "both", group: "layout", label: "x-axis entries", kind: "enum", values: ["requests", "tasks"], labels: ["requests", "tasks (sum / last / mean)"], def: "requests" },
  { id: "costMode", scope: "both", group: "layout", label: "cost values", kind: "enum", values: ["per-request", "cumulative"], labels: ["per request", "cumulative"], def: "per-request" },
  { id: "costDisplay", scope: "both", group: "layout", label: "subagent cost", kind: "enum", values: ["combined", "separate", "hidden"], labels: ["added to cost plot", "separate plot", "not in charts"], def: "combined" },
  { id: "fold", scope: "both", group: "history", label: "fold rule", kind: "enum", values: ["smart", "mean", "last"], labels: ["peak (rates mean)", "mean", "last"], def: "smart" },
  { id: "sharpen", scope: "both", group: "scale", label: "mid-range lift", kind: "range", min: 0.5, max: 1, step: 0.05, def: 0.8 },
  { id: "background", scope: "both", group: "color", label: "cell background", kind: "enum", values: ["hue", "gray", "none"], labels: ["hue ramp", "grayscale", "none"], def: "none" },
  { id: "ramp", scope: "both", group: "color", label: "hue ramp", kind: "enum", values: ["coldhot", "magenta", "perplot", "single"], labels: ["blue\u2192green\u2192red", "blue\u2192magenta\u2192red", "hue per plot", "single hue"], def: "coldhot" },
  { id: "brightness", scope: "both", group: "color", label: "shade brightness", kind: "enum", values: ["constant", "rising"], labels: ["constant (hue only)", "rising with value"], def: "constant" },
  { id: "luma", scope: "both", group: "color", label: "brightness level", kind: "range", min: 0.15, max: 0.8, step: 0.05, def: 0.5 },
  // ONE history channel, ONE style: the two used to be independent rows
  // (modelColor / agentColor), and turning both on made the legend show only
  // agents while model coloring vanished.  miniOptions() migrates those
  // legacy keys into these two.
  { id: "historyBy", scope: "both", group: "color", label: "history by", kind: "enum", values: ["model", "agent"], labels: ["model", "agent"], def: "model" },
  { id: "historyStyle", scope: "both", group: "color", label: "history style", kind: "enum", values: ["bar", "strip", "off"], labels: ["bar foreground", "strip row", "off"], def: "bar" },
  { id: "modelPalette", scope: "both", group: "color", label: "history palette", kind: "enum", values: ["theme", "fixed"], labels: ["theme colors", "fixed palette"], def: "theme" },
  { id: "barTint", scope: "both", group: "color", label: "bar color (no history)", kind: "enum", values: ["black", "theme"], labels: ["near-black", "theme"], def: "black" },
  { id: "glyphs", scope: "both", group: "interaction", label: "glyph set", kind: "enum", values: ["braille", "blocks"], labels: ["braille (PuTTY-safe)", "eighth blocks"], def: "braille" },
  // ---- sidebar: layout ----
  // A plot is a style enum, not a boolean: "bar" is the height-coded
  // histogram, "heat" one row of solid blocks colored by VALUE, "off" hides
  // it.  `legacy` keeps the pre-style options.json files loading.
  { id: "rowsPerPlot", scope: "sidebar", group: "layout", label: "rows per bar plot", kind: "enum", values: [1, 2, 3, 4, 5], labels: ["1 (4 levels)", "2 (8 levels)", "3 (12 levels)", "4 (16 levels)", "5 (20 levels)"], def: 2 },
  { id: "plotCost", scope: "sidebar", group: "layout", label: "cost plot", kind: "enum", values: ["bar", "heat", "off"], labels: ["bar", "heat row", "hidden"], def: "bar", legacy: { true: "bar", false: "off" } },
  { id: "plotContext", scope: "sidebar", group: "layout", label: "context plot", kind: "enum", values: ["bar", "heat", "off"], labels: ["bar", "heat row", "hidden"], def: "bar", legacy: { true: "bar", false: "off" } },
  { id: "plotTps", scope: "sidebar", group: "layout", label: "tokens/sec plot", kind: "enum", values: ["bar", "heat", "off"], labels: ["bar", "heat row", "hidden"], def: "bar", legacy: { true: "bar", false: "off" } },
  { id: "plotHit", scope: "sidebar", group: "layout", label: "cache-rate plot", kind: "enum", values: ["bar", "heat", "off"], labels: ["bar", "heat row", "hidden"], def: "bar", legacy: { true: "bar", false: "off" } },
  { id: "plotDuration", scope: "sidebar", group: "layout", label: "duration plot (sec)", kind: "enum", values: ["bar", "heat", "off"], labels: ["bar", "heat row", "hidden"], def: "bar", legacy: { true: "bar", false: "off" } },
  { id: "separator", scope: "sidebar", group: "layout", label: "plot separation", kind: "enum", values: ["none", "row", "stats"], labels: ["none (baseline rule)", "1 row", "1 row with stats"], def: "none" },
  // ---- sidebar: history ----
  { id: "packing", scope: "sidebar", group: "history", label: "x-axis window", kind: "enum", values: [1, 2, "fit", 20, 40, 80, 100], labels: ["1 entry per cell", "2 entries per cell", "whole session", "last 20 entries", "last 40 entries", "last 80 entries", "last 100 entries"], def: 1 },
  // ---- sidebar: interaction ----
  { id: "tips", scope: "sidebar", group: "interaction", label: "hover tips", kind: "bool", def: true },
]

// Fine-grained per-plot overrides, edited on each plot's Plots detail page
// (and stored in options.json like every other setting).  Keyed by plot id;
// every field is optional:
//   rows   1..5, BAR plots only (a heat plot is always exactly one row)
//   glyphs "braille" | "blocks", this plot's glyph set
//   shade  false drops the value background shade, leaving height only
// Unknown ids, keys and values are silently dropped, so a corrupt file can
// never break a render.  The "subagent" plot has no style or override knob
// of its own: it uses the cost plot's style and, when it has NO own entry,
// falls back to the cost plot's WHOLE override entry.  Once a subagent entry
// exists, fields it omits use the shared defaults, not the cost entry.
export const PLOT_IDS = ["cost", "subagent", "context", "tps", "hit", "duration"]

const overrideRows = (value) => {
  // Booleans, null and blank strings must not coerce to a row count.
  if (value == null || typeof value === "boolean") return undefined
  if (typeof value === "string" && value.trim() === "") return undefined
  if (typeof value !== "number" && typeof value !== "string") return undefined
  const n = Number(value)
  if (!Number.isFinite(n)) return undefined
  return Math.min(5, Math.max(1, Math.round(n)))
}

/**
 * Sanitize the `plotOverrides` map into a NEW object.  Non-object and array
 * input yields {}; each known plot id keeps only a non-array object entry
 * with the accepted fields; an entry that ends up empty is omitted.
 */
export function plotOverrides(raw) {
  const out = {}
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out
  for (const key of PLOT_IDS) {
    const entry = raw[key]
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    const clean = {}
    const rows = overrideRows(entry.rows)
    if (rows !== undefined) clean.rows = rows
    if (entry.glyphs === "braille" || entry.glyphs === "blocks") clean.glyphs = entry.glyphs
    if (typeof entry.shade === "boolean") clean.shade = entry.shade
    if (Object.keys(clean).length) out[key] = clean
  }
  return out
}

export const miniOptionDefaults = () => {
  const out = {}
  for (const opt of MINI_OPTIONS) out[opt.id] = opt.def
  // Not a MINI_OPTIONS row: the Plots detail pages edit it.
  out.plotOverrides = {}
  // Not a MINI_OPTIONS row either: the sidebar header's collapse toggle.
  out.sidebarOpen = true
  return out
}

// The schema-canonical value for an enum id, or undefined for junk/absence.
// Shared by the generic clamp and the legacy history migration.
const enumHit = (id, value) => {
  if (value == null) return undefined
  const values = MINI_OPTIONS.find((opt) => opt.id === id)?.values
  return values?.find((x) => x === value) ?? values?.find((x) => String(x) === String(value))
}

// Clamp any partial/junk option bag to something renderable: unknown ids
// drop, bad values fall back to the default, ranges clamp and snap to their
// step grid, and an enum's `legacy` boolean map still accepts the old
// on/off files.  At least one plot always stays visible.
export function miniOptions(raw) {
  const out = miniOptionDefaults()
  if (raw && typeof raw === "object") {
    for (const opt of MINI_OPTIONS) {
      const v = raw[opt.id]
      if (v == null) continue
      if (opt.kind === "bool") {
        if (typeof v === "boolean") out[opt.id] = v
      } else if (opt.kind === "enum") {
        const hit = opt.values.find((x) => x === v) ?? opt.values.find((x) => String(x) === String(v))
        if (hit !== undefined) out[opt.id] = hit
        // Older options.json files stored booleans; an object index coerces
        // them to "true"/"false" for the opt-in legacy map.
        else if (typeof v === "boolean" && opt.legacy && opt.legacy[v] !== undefined) out[opt.id] = opt.legacy[v]
      } else {
        const n = Number(v)
        if (Number.isFinite(n)) {
          const clamped = Math.min(opt.max, Math.max(opt.min, n))
          const snapped = opt.min + Math.round((clamped - opt.min) / opt.step) * opt.step
          out[opt.id] = Math.min(opt.max, Math.round(snapped * 100) / 100)
        }
      }
    }
  }
  // The history selector replaced the two independent legacy rows
  // (modelColor / agentColor) that could both be on at once: that state made
  // the agent channel win while the menu still claimed model coloring was
  // active.  Migrate a legacy bag ONCE — the new keys always win — and emit
  // only the new keys, so saveOptions() never writes the old ones again.
  //   - any legacy agentColor of bar/strip selects the agent channel;
  //   - its value becomes the style, since it used to replace model history;
  //   - otherwise a valid modelColor becomes the style;
  //   - junk and absence fall back to model/bar.
  const legacyAgent = raw?.agentColor
  const legacyAgentOn = legacyAgent === "bar" || legacyAgent === "strip"
  const legacyModel = raw?.modelColor
  out.historyBy = enumHit("historyBy", raw?.historyBy) ?? (legacyAgentOn ? "agent" : "model")
  out.historyStyle = enumHit("historyStyle", raw?.historyStyle)
    ?? (legacyAgentOn ? legacyAgent
      : legacyModel === "strip" || legacyModel === "off" ? legacyModel : "bar")
  // The options.json-only map survives the menu's spread calls too.
  out.plotOverrides = plotOverrides(raw && raw.plotOverrides)
  // View state, not a menu row: only an explicit false collapses the sidebar;
  // junk and absence mean expanded.
  out.sidebarOpen = raw?.sidebarOpen !== false
  if ([out.plotCost, out.plotContext, out.plotTps, out.plotHit, out.plotDuration].every((s) => s === "off"))
    out.plotCost = "bar"
  return out
}

// Effective per-plot settings for one plot: its options.json override (the
// "subagent" plot uses "cost"'s WHOLE entry only when it has no entry of its
// own, matching its inherited style), then the global knobs.  Heat is always
// exactly one row; the bar shade defaults on.
export function plotSettings(o, key, style) {
  const ov = o.plotOverrides?.[key] ?? (key === "subagent" ? o.plotOverrides?.cost : undefined) ?? {}
  return {
    rows: style === "heat" ? 1 : (ov.rows ?? o.rowsPerPlot),
    glyphs: ov.glyphs ?? o.glyphs,
    shade: ov.shade ?? true,
  }
}

/**
 * The history channel in force: "agent" only for exactly that value, else
 * "model".  miniOptions() always emits this clamped key, so a junk bag from a
 * direct caller still renders the default model channel.
 */
export function historyBy(o) {
  return o?.historyBy === "agent" ? "agent" : "model"
}

/** Active history rendering mode: "bar", "strip" or "off".  Orthogonal to
 *  historyBy(): the selected channel decides WHAT is colored, the style
 *  decides HOW, so only one channel is ever visible. */
export function historyColor(o) {
  return o?.historyStyle === "strip" || o?.historyStyle === "off" ? o.historyStyle : "bar"
}

/** The entries behind the history legend and its palette slots: the model
 *  list, or the agent list while the agent channel is selected.  Either is
 *  in first-use order; callers keep their own "unknown" fallback for an
 *  empty list. */
export function historyEntries(model, o) {
  return historyBy(o) === "agent" ? (model?.agents ?? []) : (model?.models ?? [])
}

/** One request's palette slot on the active history channel: its agent slot
 *  on the agent channel, else its model slot. */
export function historySlotOf(request, o) {
  return historyBy(o) === "agent" ? request?.agentSlot : request?.modelSlot
}

/** One request's name on the active history channel: its agent on the agent
 *  channel, else its model; "unknown" when none was reported.
 *  Strips and hover tips name EVERY request in a folded cell with this, so
 *  a cell never attributes its older requests to its newest one. */
export function historyNameOf(request, o) {
  return (historyBy(o) === "agent" ? request?.agent : request?.model) ?? "unknown"
}

// A double-click on a full-screen chart body (or Tab in the panel) flips the
// x axis between requests and tasks: the same persisted knob the display menu
// edits, so the mini and the panel never disagree.  Takes/returns a full
// clamped option bag.
export function toggleXAxis(raw) {
  const out = miniOptions(raw)
  out.xAxis = out.xAxis === "tasks" ? "requests" : "tasks"
  return out
}

// The sidebar header's disclosure toggles the whole plot section.  View state
// like the zoom (not a MINI_OPTIONS row), but persisted: takes/returns a full
// clamped option bag so every other key survives the round-trip.
export function toggleSidebarOpen(raw) {
  const out = miniOptions(raw)
  out.sidebarOpen = !out.sidebarOpen
  return out
}

// Freshness window for a completed sidebar click: a press older than this is
// inert, so a lost release cannot linger and pair much later.
export const PAIRED_CLICK_MS = 2000

// A completed click on a sidebar header control: a fresh PRIMARY press and
// its release on the SAME cell, with no drag/dragEnd in between.  OpenTUI
// hit-tests every raw event independently, and text selection can suppress
// mouseout, so any drag cancels the press and the release must land on the
// cell that was pressed.  A selection that was already dragging at down must
// be the same live selection at up.  Synthetic events with no button count as
// primary; non-left buttons and shift/alt/ctrl never do.  Pure and
// dependency-free, so the real event sequences are directly testable.
export function clickHandlers(action, now = () => Date.now()) {
  let pressed = null
  const cancel = () => { pressed = null }
  const primary = (event) =>
    (event?.button == null || event.button === 0) &&
    !event?.modifiers?.shift && !event?.modifiers?.alt && !event?.modifiers?.ctrl
  return {
    onMouseDown(event) {
      if (!primary(event)) {
        pressed = null
        return
      }
      const selection = event?.currentTarget?.ctx?.getSelection?.() ?? null
      pressed = {
        x: event?.x,
        y: event?.y,
        at: now(),
        selection: selection?.isDragging ? selection : null,
      }
    },
    onMouseUp(event) {
      const press = pressed
      pressed = null
      if (!press || !primary(event)) return
      const at = now()
      if (!Number.isFinite(press.at) || !Number.isFinite(at)) return
      const age = at - press.at
      if (age < 0 || age > PAIRED_CLICK_MS) return
      if (event?.x !== press.x || event?.y !== press.y) return
      if (press.selection) {
        const live = event?.currentTarget?.ctx?.getSelection?.() ?? null
        if (live !== press.selection || !press.selection.isDragging) return
      }
      action()
    },
    onMouseOut(event) {
      if (event?.target === event?.currentTarget) cancel()
    },
    onMouseDrag: cancel,
    onMouseDragEnd: cancel,
  }
}

// The display menu has two origins: the sidebar `config` chip or
// /sstats-mini (EXTERNAL: closing the menu at its root exits the panel) and
// `o` while the panel shows charts (INTERNAL: closing returns to the charts).
// One boolean latch records the pending external origin so the panel mount
// can consume it exactly once.  Pure and dependency-free, so failed-open and
// repeated-mount sequences are directly testable.
export function menuLaunch() {
  let pending = false
  return {
    external() { pending = true },
    take() {
      const value = pending
      pending = false
      return value
    },
    clear() { pending = false },
    pending() { return pending },
  }
}

// Resolve a panel mount's menu origin and retire the latch: a mount that
// wants the menu consumes the pending external flag exactly once, and every
// other mount clears a stale flag so it cannot leak into a later open.
export function resolveMenuOrigin(wantMenu, launch) {
  if (wantMenu) return launch.take()
  launch.clear()
  return false
}

// Request-generation gate for the sidebar's refresh loop.  `begin()` claims a
// new epoch, `cancel()` invalidates whatever is in flight, and `current(e)`
// tells a late response whether it may still write rows and re-arm the poll.
// Pure and timer-free, so out-of-order fetches are directly testable.
export function fetchEpoch() {
  let epoch = 0
  return {
    begin() {
      epoch += 1
      return epoch
    },
    cancel() {
      epoch += 1
    },
    current(e) {
      return e > 0 && e === epoch
    },
  }
}

// User config follows the other plugins: $XDG_CONFIG_HOME/opencode/
// plugin-options/sess-stats.json, with options.json beside this module as a
// fallback when the user file is absent.
const ADJACENT_OPTIONS_URL = new URL("./options.json", import.meta.url)

export function optionsPath(env = process.env, home = homedir()) {
  const base = env.XDG_CONFIG_HOME?.trim() || join(home, ".config")
  return join(base, "opencode", "plugin-options", "sess-stats.json")
}

export function logPath(env = process.env, home = homedir()) {
  const base = env.XDG_STATE_HOME?.trim() || join(home, ".local", "state")
  return join(base, "opencode", "sess-stats.log")
}

export function loadOptions(path) {
  const candidates = path != null
    ? [path]
    : [optionsPath(), fileURLToPath(ADJACENT_OPTIONS_URL)]
  for (const candidate of candidates) {
    try {
      return miniOptions(JSON.parse(readFileSync(candidate, "utf8")))
    } catch {}
  }
  return miniOptionDefaults()
}

export function saveOptions(raw, path) {
  const opts = miniOptions(raw)
  const target = path ?? optionsPath()
  try {
    mkdirSync(dirname(target), { recursive: true })
    const tmp = `${target}.tmp-${process.pid}`
    writeFileSync(tmp, `${JSON.stringify(opts, null, 2)}\n`)
    renameSync(tmp, target)
  } catch {}
  return opts
}

// ---- message accessors (shape coverage follows timeline/shared.js) ----------

// Message id across OpenCode message shapes: flat {id, ...} or the
// {info: {...}, parts: [...]} wrapper.
export function messageID(msg) {
  return msg?.id ?? msg?.info?.id ?? msg?.messageID ?? msg?.info?.messageID
}

// Role across message shapes: `type` for the flattened v2 wire shape
// ({type: "user"|"assistant"|"idle"|"compaction", ...}) and info.role for the
// older wrapper.
export function messageRole(msg) {
  return msg?.type ?? msg?.role ?? msg?.info?.role ?? ""
}

// Extract the human text of one message (same shapes as timeline/shared.js):
// user {type: "user", text}, assistant content text parts, or the older
// {info: {role}, parts} wrapper.  Used to tell real prompts (task starts)
// from empty-text sidecar records.
export function messageText(msg) {
  if (!msg) return ""
  if (typeof msg.text === "string" && msg.text.trim()) return msg.text
  const parts = msg.parts ?? msg.info?.parts ?? msg.content ?? []
  const chunks = []
  for (const part of Array.isArray(parts) ? parts : []) {
    if (typeof part === "string") chunks.push(part)
    else if (part?.type === "text" && typeof part.text === "string") chunks.push(part.text)
  }
  return chunks.join("\n").trim()
}

// The message list out of any ctx.session.context-style payload: a bare
// array, {messages: [...]}, or a {data: ...} envelope of either.
export function extractMessages(payload) {
  const d = payload?.data ?? payload
  if (Array.isArray(d)) return d
  if (Array.isArray(d?.messages)) return d.messages
  if (Array.isArray(payload?.messages)) return payload.messages
  return []
}

// ---- per-session history store ---------------------------------------------
// The host's context payload can drop requests older than a compaction, so
// every fetched message is kept in a per-session JSON file under the system
// temp directory (the same `opencode` temp subdirectory the sibling plugins
// log to) and merged with each fresh fetch.

export function historyFile(sessionID, dir = join(tmpdir(), "opencode", "sess-stats")) {
  return join(dir, `${String(sessionID).replace(/[^A-Za-z0-9_-]/g, "_")}.json`)
}

export function readHistory(file) {
  try {
    const data = JSON.parse(readFileSync(file, "utf8"))
    return Array.isArray(data) ? data : []
  } catch {
    return []
  }
}

export function writeHistory(file, messages) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(messages))
  renameSync(tmp, file)
}

// Stored messages in their first-seen order, each replaced by its fresher
// fetched copy (a live request settles in place); id-less records are only
// kept from the fresh fetch.
export function mergeMessages(stored, fresh) {
  const byId = new Map()
  const anonymous = []
  for (const msg of [...(stored ?? []), ...(fresh ?? [])]) {
    if (!msg || typeof msg !== "object") continue
    const id = messageID(msg)
    if (id == null) anonymous.push(msg)
    else byId.set(id, msg)
  }
  return [...byId.values(), ...anonymous]
}

// ---- request numbering across a partial message window --------------------
// The active-context payload is compaction-trimmed (it starts at the oldest
// message the host still returns), and a persisted history can contain gaps
// when some messages were never fetched.  Numbering a window's assistant
// messages from 1 would restart mid-session, and a uniform shift from the
// window's first request is still wrong across a gap.  A caller that pages
// the full history indexes it once (requestBaseIndex), then numbers each
// visible message from its own id (requestNumbers): every request keeps the
// number it has in the full session, gaps included.

/**
 * Index a message list for request numbering across a window.  `ids[i]` is
 * the i-th identified message's id, `before[i]` the number of assistant
 * messages strictly earlier in the list, and `assistant[i]` whether that
 * message is itself a request.  Messages without an id (neither `id`,
 * `info.id`, nor `messageID`) are skipped: a request needs a stable anchor to
 * be numbered from.  Non-array or empty input yields empty arrays.
 */
export function requestBaseIndex(messages) {
  const ids = [], before = [], assistant = []
  if (!Array.isArray(messages)) return { ids, before, assistant }
  const seen = new Set()
  let count = 0
  for (const message of messages) {
    const id = messageID(message)
    if (id == null || id === "") continue
    const key = String(id)
    // A page overlap can repeat an id; it is one message, not two requests.
    if (seen.has(key)) continue
    seen.add(key)
    const request = messageRole(message) === "assistant"
    ids.push(key)
    before.push(count)
    assistant.push(request)
    if (request) count += 1
  }
  return { ids, before, assistant }
}

/**
 * The request base for one message id in a requestBaseIndex(): the number of
 * assistant messages before it, or 0 when the index is null or the id is
 * absent/unknown.  The fallback keeps numbering window-relative instead of
 * throwing when the full history is unavailable.
 */
export function requestBase(index, id) {
  if (index == null || id == null) return 0
  const ids = Array.isArray(index.ids) ? index.ids : []
  const before = Array.isArray(index.before) ? index.before : []
  const at = ids.indexOf(String(id))
  const value = at >= 0 ? before[at] : 0
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
}

/**
 * How a request number is shown.  A positive number passes through; an
 * unnumbered request (index 0, from a message the paged history no longer
 * contains) reads as "?", never "#0"/"0" — zero would look like a real first
 * request.  Task numbers are always positive and pass through unchanged.
 */
export function requestLabel(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? String(Math.floor(n)) : "?"
}

/**
 * The absolute 1-based request numbers for the messages in `ids`, aligned
 * one-for-one with that list: a request present in the index gets its
 * full-session number, every other (or unknown) message gets 0.  The caller
 * can hand this array to a server whose message list starts with the same id;
 * the server numbers its own assistant rows from the aligned entries and
 * continues any tail it saw after the snapshot.
 */
export function requestNumbers(ids, index) {
  const out = []
  if (!Array.isArray(ids) || index == null) return out
  const positions = new Map((Array.isArray(index.ids) ? index.ids : []).map((id, at) => [id, at]))
  const before = Array.isArray(index.before) ? index.before : []
  const assistants = Array.isArray(index.assistant) ? index.assistant : []
  for (const id of ids) {
    const at = positions.get(String(id))
    out.push(at != null && assistants[at] && Number.isFinite(before[at])
      ? Math.max(0, Math.floor(before[at])) + 1 : 0)
  }
  return out
}

/**
 * The full-history numbering for one window: the requestBaseIndex() plus the
 * anchor request and its base.  With no history the index is empty and the
 * base is 0, so a degraded host keeps the visible window's own numbering.
 */
export function requestBaseFor(history, firstRequestID) {
  const index = requestBaseIndex(Array.isArray(history) ? history : [])
  return { ...index, anchor: firstRequestID ?? null, base: requestBase(index, firstRequestID) }
}

// ---- numbers, cost, usage --------------------------------------------------

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

// First finite number among several shape-dependent candidates.
function firstNum(...values) {
  for (const value of values) {
    const n = num(value)
    if (n != null) return n
  }
  return null
}

function modelLabel(model) {
  if (!model) return null
  if (typeof model === "string") return model
  return model.modelID ?? model.id ?? null
}

// A message's agent across the flat and {info}-wrapped shapes.  Trimmed;
// blank and non-string payloads mean no agent was recorded.
function agentLabel(msg) {
  const raw = msg?.agent ?? msg?.info?.agent
  if (typeof raw !== "string") return null
  const value = raw.trim()
  return value || null
}

/** A message's effort/variant across message shapes. Missing and "default"
 *  both mean no explicit variant; the global report may refine that from the
 *  model catalog's configured default. */
export function messageEffort(msg) {
  const raw = msg?.effort ?? msg?.info?.effort
    ?? msg?.variant ?? msg?.info?.variant
    ?? msg?.model?.variant ?? msg?.info?.model?.variant
  if (typeof raw !== "string") return "default"
  const value = raw.trim()
  return value && value.toLowerCase() !== "default" ? value : "default"
}

/** Parse a message's reported cost into finite USD, or null when the payload
 *  reports none.  Missing costs must NOT read as a real $0 (`Number(null)` is
 *  0!), and dict-shaped costs (model pricing, older fixtures) must not leak
 *  through as NaN or [object Object].  Mirrors parseMessageCost in
 *  the companion TUI's stats module. */
export function parseMessageCost(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value !== "string" || value.trim() === "") return null
  const cost = Number(value)
  return Number.isFinite(cost) ? cost : null
}

/** One request's token accounting.  `prompt` is what the provider counted on
 *  the input side — opencode splits cached input out of `tokens.input`
 *  (the companion TUI's context module ctxPromptTokens), so prompt = input +
 *  cache.read + cache.write.  `context` is what the request leaves in the
 *  conversation afterwards: prompt + output + reasoning. */
export function usageOf(tokens) {
  const t = tokens && typeof tokens === "object" ? tokens : {}
  const cache = t.cache && typeof t.cache === "object" ? t.cache : {}
  const input = Number(t.input) || 0
  const cacheRead = Number(cache.read) || 0
  const cacheWrite = Number(cache.write) || 0
  const output = Number(t.output) || 0
  const reasoning = Number(t.reasoning) || 0
  const prompt = input + cacheRead + cacheWrite
  return {
    input, cacheRead, cacheWrite, output, reasoning,
    prompt,
    context: prompt + output + reasoning,
  }
}

/** usageOf over one message's reported tokens (flat `tokens` first, then the
 *  older wrapper's info.tokens — message-level usage is the aggregate of any
 *  per-step records, per the companion TUI's context module). */
export function messageUsage(msg) {
  return usageOf(msg?.tokens ?? msg?.info?.tokens)
}

// ---- the model -------------------------------------------------------------

/**
 * Normalize raw messages into per-request statistics:
 *   {requests: [{index, id, created, cost, cumCost, context, usage, model,
 *                effort, modelSlot, agent, agentSlot, durationMs, tps, hit,
 *                task, live}],
 *    totals: {cost, tin, tout, context}, tasks, live,
 *    models: [{model, slot, requests}],
 *    agents: [{agent, slot, requests}]}
 *
 * One assistant message is one LLM request (the timeline plugin's
 * convention); `index` is the request number the histograms plot against.
 * `context` is the conversation size AFTER the request (see usageOf) and is
 * null when the message reports no usage at all — callers must leave such
 * columns empty rather than draw a fake 0.  `cumCost` is the running total
 * including this request.
 *
 * `tps` is the request's output speed: produced tokens (output + reasoning)
 * per wall second from `created` to `completed`/`streamed`, null when either
 * the timing or the usage is unrecorded (a live request has no speed yet —
 * inflating it with now would redraw the bar every refresh).
 *
 * `hit` is the prompt's cache hit rate: cache reads ÷ prompt tokens, in
 * percent, null when the request reports no usage or no prompt tokens at
 * all (unknown stays unknown — never a fake 0%).
 *
 * `model` is the serving model's label ("unknown" when the payload reports
 * none), `effort` its variant ("default" when none was recorded), and
 * `modelSlot` its palette slot — `models` lists every model seen, in
 * first-use order, so the renderer can color each bar by model and draw
 * the legend (the TUI half maps slot -> color).
 *
 * `agent` is the agent that served the request (the message's flat or
 * {info}-wrapped `agent`, trimmed; "unknown" when none was recorded) and
 * `agentSlot` its palette slot.  `agents` lists every agent seen, in
 * first-use order, exactly like `models`; the renderer's history channel
 * picks one of the two lists (see historyEntries) without changing shapes.
 *
 * `task` segments the request stream the way the timeline groups turns: a
 * real prompt sent from idle starts the next task, while a prompt sent while
 * the previous response is still unsettled is a steer and continues the
 * current task (the companion TUI's timeline module busy-window semantics).  Idle /
 * compaction records close a turn so the next prompt always starts fresh.
 */
export function buildStatsModel(messages, now = Date.now()) {
  const requests = []
  const models = new Map()
  const agents = new Map()
  const totals = { cost: 0, tin: 0, tout: 0, context: 0 }
  let cum = 0
  let live = false
  let task = 0
  let prev = null // the previous assistant record's settle facts
  for (const msg of messages ?? []) {
    if (!msg || typeof msg !== "object") continue
    const role = messageRole(msg)
    if (!role) continue
    const created = firstNum(msg.time?.created, msg.info?.time?.created, msg.createdTs, msg.ts)
    const completed = firstNum(msg.time?.completed, msg.info?.time?.completed, msg.completedTs)
    const streamed = firstNum(msg.time?.streamed, msg.info?.time?.streamed)
    if (role === "user") {
      const prompt = messageText(msg).length > 0
      const spanEnd = prev ? prev.completed ?? prev.streamed ?? null : null
      const steer = Boolean(prev)
        && (!prev.settled || (spanEnd != null && created != null && created < spanEnd))
      if (prompt) {
        if (task === 0) task = 1
        else if (!steer) task += 1
      }
      continue
    }
    if (role === "idle" || role === "compaction") {
      prev = null // the turn is closed; the next prompt starts a new task
      continue
    }
    if (role !== "assistant") continue
    const isLive = completed == null && streamed == null
    const usage = messageUsage(msg)
    const cost = parseMessageCost(msg.cost ?? msg.info?.cost) ?? 0
    cum += cost
    totals.cost += cost
    totals.tin += usage.prompt
    totals.tout += usage.output + usage.reasoning
    const known = usage.context > 0
    if (known) totals.context = usage.context
    if (isLive) live = true
    // The model name across message shapes: `model` (object or string) on
    // fixtures and older payloads, `modelID` on the live wire shape (flat or
    // inside the {info} wrapper).  Missing the second form collapsed every
    // real request to "unknown" — one palette slot, one bar color — which is
    // exactly what the model channel exists to prevent.
    const model = modelLabel(msg.model ?? msg.info?.model)
      ?? modelLabel(msg.modelID ?? msg.info?.modelID)
      ?? "unknown"
    let entry = models.get(model)
    if (!entry) {
      entry = { model, slot: models.size, requests: 0 }
      models.set(model, entry)
    }
    entry.requests += 1
    const agent = agentLabel(msg) ?? "unknown"
    let agentEntry = agents.get(agent)
    if (!agentEntry) {
      agentEntry = { agent, slot: agents.size, requests: 0 }
      agents.set(agent, agentEntry)
    }
    agentEntry.requests += 1
    const end = completed ?? streamed
    const durationMs = end != null && created != null && end > created ? end - created : null
    const tps = durationMs != null && known
      ? ((usage.output + usage.reasoning) * 1000) / durationMs
      : null
    const hit = known && usage.prompt > 0 ? (usage.cacheRead / usage.prompt) * 100 : null
    requests.push({
      index: requests.length + 1,
      id: messageID(msg),
      created,
      cost,
      cumCost: cum,
      context: known ? usage.context : null,
      usage,
      model,
      effort: messageEffort(msg),
      modelSlot: entry.slot,
      agent,
      agentSlot: agentEntry.slot,
      durationMs,
      durationSec: !isLive && end != null && created != null && end >= created
        ? (end - created) / 1000 : null,
      tps,
      hit,
      task: Math.max(1, task),
      live: isLive,
    })
    prev = { created, completed, streamed, settled: !isLive }
  }
  const tasks = requests.reduce((max, req) => Math.max(max, req.task), 0)
  return { requests, totals, tasks, live, models: [...models.values()], agents: [...agents.values()] }
}

/**
 * Number a model's requests from the session start instead of its visible
 * window.  `anchor` must be the model's first request id.  `base` is either a
 * requestBaseFor() result (the full-history index, which numbers every
 * request by its own id and so survives gaps) or a plain count of requests
 * before the anchor (the older uniform shift).  Only `index` changes; the
 * request list, its window and every plotted value stay as they are.
 * Returns the number of requests numbered, or 0 when the anchor does not
 * match the window (an older client, a stale base, or a host without
 * full-history paging) so the caller keeps its window-relative numbers.
 */
export function anchorRequestBase(model, anchor, base) {
  if (!model?.requests?.length || typeof anchor !== "string" || !anchor) return 0
  if (model.requests[0].id !== anchor) return 0
  if (base && typeof base === "object" && Array.isArray(base.ids)) {
    const positions = new Map(base.ids.map((id, at) => [String(id), at]))
    const before = Array.isArray(base.before) ? base.before : []
    const assistants = Array.isArray(base.assistant) ? base.assistant : []
    const entries = model.requests.map((request) => {
      const at = positions.get(String(request.id))
      return {
        request,
        value: at != null && assistants[at] && Number.isFinite(before[at])
          ? Math.max(0, Math.floor(before[at])) + 1 : 0,
      }
    })
    // If the index knows none of the model's requests, leave the window's
    // own numbering alone instead of blanking every label.
    if (!entries.some((entry) => entry.value > 0)) return 0
    let applied = 0
    for (const { request, value } of entries) {
      if (value > 0) {
        // Exactly the index's number: never invent or clamp a session number.
        // If the persisted order and the index disagree, the true numbers
        // themselves may not increase; that mismatch is shown as it is.
        request.index = value
        applied += 1
      } else {
        request.index = 0 // unnumbered; rendered as "?"
      }
    }
    return applied
  }
  const shift = Number(base)
  if (!Number.isFinite(shift) || shift <= 0) return 0
  const applied = Math.floor(shift)
  for (const request of model.requests) request.index += applied
  return applied
}

/**
 * Number a model from a requestNumbers() array aligned with `messages`: 0
 * marks a non-request or a request the current index cannot place, a positive
 * value is that request's full-session number.  `anchor` is the first message
 * id the array was built from, so a window that moved is left alone.
 *
 * Every call re-reads the aligned entries (never the model's previous
 * numbers), so a newly discovered older request gets its index number.  Each
 * index-known request takes exactly that number: clamping or shifting would
 * invent a session number when the persisted order and the index disagree, so
 * an out-of-order pair is shown with its true values.  A request the index
 * cannot place stays unnumbered (0, rendered as "?") rather than borrowing a
 * neighbor's number.  A shorter array (the server saw a request after the
 * client's snapshot) continues the tail after the highest number assigned so
 * far.  Returns the number of numbered requests, or 0 — leaving the model
 * untouched — when the anchor is unusable or the index knows none of the
 * model's requests.
 */
export function applyRequestNumbers(model, anchor, numbers, messages) {
  if (!model?.requests?.length || typeof anchor !== "string" || !anchor
    || !Array.isArray(numbers) || !numbers.length || !Array.isArray(messages)) return 0
  if (messageID(messages[0]) !== anchor) return 0
  const entries = []
  let requestIndex = 0
  for (let at = 0; at < messages.length; at++) {
    if (messageRole(messages[at]) !== "assistant") continue
    const request = model.requests[requestIndex]
    if (!request) break
    const known = at < numbers.length ? Number(numbers[at]) : null
    entries.push({
      request,
      value: Number.isFinite(known) && known >= 1 ? Math.floor(known) : 0,
      tail: at >= numbers.length,
    })
    requestIndex += 1
  }
  // If the current index knows none of the model's requests, keep the
  // window-relative numbering instead of blanking every label.
  if (!entries.some((entry) => entry.value > 0)) return 0
  let highest = 0, applied = 0
  for (const { request, value, tail } of entries) {
    if (value > 0) {
      // Exactly the index's number; do not clamp an out-of-order entry.
      request.index = value
      highest = Math.max(highest, value)
      applied += 1
    } else if (tail) {
      // A request newer than the client's snapshot: continue after the
      // highest number already assigned, never reuse a gap's slot.
      request.index = highest + 1
      highest = request.index
      applied += 1
    } else {
      // Inside the snapshot but not in the current index: unnumbered.
      request.index = 0
    }
  }
  return applied
}

// Preserve the main request costs: child spend is an additional series.
export function applyAttribution(model, snapshot, parentIDs = []) {
  const valid = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0
  if (!snapshot || !Array.isArray(snapshot.records) || model.requests.some((r) => !r.id)
    || ![snapshot.count, snapshot.cost, snapshot.tin, snapshot.tout, snapshot.unattributed].every(valid)) return false
  const ids = new Map(model.requests.filter((r) => r.id).map((r) => [r.id, r]))
  const allParentIDs = new Set([...ids.keys(), ...parentIDs.filter((id) => typeof id === "string" && id)])
  const amounts = new Map(), seen = new Set()
  // owner -> Map(child agent -> {agent, cost, last}); `last` is the record
  // order, so an equal-cost tie goes to the later-seen agent.
  const agentAmounts = new Map()
  // A child agent name: trimmed, and "unknown" (any case) means the payload
  // reported none — such a record keeps its cost but no agent identity, so
  // the legend never shows "unknown" and renderers fall back to the parent.
  const agentName = (value) => {
    if (typeof value !== "string") return null
    const name = value.trim()
    return name && name.toLowerCase() !== "unknown" ? name : null
  }
  // Child agents join the model's agent list, so the existing agent legend
  // and palette cover them.  Idempotent by name (a parent agent with the
  // same name keeps its slot); older models may have no `agents` at all.
  // Registration happens on first sight; only winners increment the count.
  const registerAgent = (agent) => {
    if (!Array.isArray(model.agents)) model.agents = []
    let entry = model.agents.find((a) => a?.agent === agent)
    if (!entry) {
      entry = { agent, slot: model.agents.length, requests: 0 }
      model.agents.push(entry)
    }
    return entry
  }
  let cost = 0, tin = 0, tout = 0, complete = snapshot.complete === true, order = 0
  for (const item of snapshot.records) {
    if (typeof item?.id !== "string" || !item.id || seen.has(item.id)
      || ![item.cost, item.tin, item.tout].every(valid) || typeof item.usageKnown !== "boolean"
      || typeof item.owner !== "string" || !Array.isArray(item.ancestors)
      || !item.ancestors.every((id) => typeof id === "string" && id)) return false
    seen.add(item.id)
    order += 1
    if (allParentIDs.has(item.id)) {
      if (ids.has(item.id) && ids.get(item.id).cost !== item.cost) complete = false
      continue
    }
    cost += item.cost
    if (item.usageKnown) { tin += item.tin; tout += item.tout }
    if (item.owner && ids.has(item.owner) && !item.ancestors.some((id) => allParentIDs.has(id))) {
      amounts.set(item.owner, (amounts.get(item.owner) ?? 0) + item.cost)
      // The child's agent rides on the record as an optional string (older
      // snapshots omit it); ignore junk, blanks and "unknown".
      const agent = agentName(item.agent)
      if (agent) {
        registerAgent(agent)
        const byAgent = agentAmounts.get(item.owner) ?? new Map()
        const hit = byAgent.get(agent) ?? { agent, cost: 0, last: -1 }
        hit.cost += item.cost
        hit.last = order
        byAgent.set(agent, hit)
        agentAmounts.set(item.owner, byAgent)
      }
    }
  }
  let cumSub = 0, assigned = 0
  for (const r of model.requests) {
    const child = ids.get(r.id) === r ? amounts.get(r.id) ?? 0 : 0
    r.subagentCost = child
    r.totalCost = r.cost + child
    cumSub += child; assigned += child
    r.cumSubagentCost = cumSub
    r.cumTotalCost = r.cumCost + cumSub
    // The request's FULL attributed child-agent breakdown (registered
    // slots), so task aggregation can sum each agent across the task's
    // requests instead of weighing only each request's winner.  Empty when
    // no record named an agent.
    const byAgent = agentAmounts.get(r.id)
    r.subagentAgentCosts = byAgent
      ? [...byAgent].map(([agent, hit]) => ({
        slot: registerAgent(agent).slot, agent, cost: hit.cost, last: hit.last,
      }))
      : []
    // The dominant child agent: the one with the most attributed child cost
    // on this request; an equal-cost tie goes to the later-seen record
    // (matching the column-tone rule).  No attributable records -> null, so
    // renderers fall back to the parent agent.
    let dominant = null
    for (const hit of byAgent?.values() ?? [])
      if (!dominant || hit.cost > dominant.cost || (hit.cost === dominant.cost && hit.last > dominant.last))
        dominant = hit
    if (dominant) {
      const entry = registerAgent(dominant.agent)
      entry.requests += 1
      r.subagentAgent = entry.agent
      r.subagentAgentSlot = entry.slot
    } else {
      r.subagentAgent = null
      r.subagentAgentSlot = null
    }
  }
  model.subagents = { count: snapshot.count, cost, tin, tout,
    unattributed: Math.max(0, cost - assigned), complete,
    countComplete: snapshot.countComplete !== false, usageComplete: snapshot.usageComplete === true }
  return true
}

/** Prepare x-axis entries BEFORE zooming/packing, so tasks are never split.
 * Cost and completed-request seconds sum; speed/cache are unweighted means
 * of known request values; context is the final request's value (not peak).
 * Missing measurements stay unknown. A task's
 * model color is its last request's; request-level data/totals are untouched.
 */
export function plotEntries(model, xAxis = "requests") {
  const requests = model.requests || []
  if (xAxis !== "tasks") return requests
  const groups = new Map()
  for (const req of requests) {
    if (!groups.has(req.task)) groups.set(req.task, [])
    groups.get(req.task).push(req)
  }
  const known = (rs, key) => rs.map((r) => r[key]).filter((v) => v != null && Number.isFinite(v))
  const sum = (vs) => vs.length ? vs.reduce((a, b) => a + b, 0) : null
  const mean = (vs) => vs.length ? sum(vs) / vs.length : null
  // The task's child agent: sum each agent's attributed cost across the
  // task's requests (the full per-request breakdown), NOT each request's
  // winner weighed by its total child cost; ties go to the later request,
  // then to the later-seen child within that request (the same order the
  // request-level picker uses).  Models without the breakdown fall back to
  // the request's dominant slot and total child cost.
  const childAgentOf = (rs) => {
    const sums = new Map()
    let order = 0
    for (const r of rs) {
      order += 1
      if (Array.isArray(r.subagentAgentCosts)) {
        for (const item of r.subagentAgentCosts) {
          if (item?.slot == null || !Number.isFinite(item.cost)) continue
          const hit = sums.get(item.slot)
            ?? { slot: item.slot, agent: item.agent ?? null, cost: 0, lastRequest: -1, lastOrder: -1 }
          hit.cost += item.cost
          hit.agent = item.agent ?? hit.agent
          hit.lastRequest = order
          hit.lastOrder = Number.isFinite(item.last) ? item.last : -1
          sums.set(item.slot, hit)
        }
      } else if (r.subagentAgentSlot != null) {
        const hit = sums.get(r.subagentAgentSlot)
          ?? { slot: r.subagentAgentSlot, agent: r.subagentAgent ?? null, cost: 0, lastRequest: -1, lastOrder: -1 }
        hit.cost += Number.isFinite(r.subagentCost) ? r.subagentCost : 0
        hit.lastRequest = order
        sums.set(r.subagentAgentSlot, hit)
      }
    }
    let best = null
    const later = (hit) => !best
      || hit.cost > best.cost
      || (hit.cost === best.cost
        && (hit.lastRequest > best.lastRequest
          || (hit.lastRequest === best.lastRequest && hit.lastOrder > best.lastOrder)))
    for (const hit of sums.values()) if (later(hit)) best = hit
    const last = rs.at(-1)
    return best
      ? { subagentAgentSlot: best.slot, subagentAgent: best.agent }
      : { subagentAgentSlot: last?.subagentAgentSlot ?? null, subagentAgent: last?.subagentAgent ?? null }
  }
  return [...groups.entries()].map(([task, rs]) => ({
    ...rs.at(-1), index: task, task, requestCount: rs.length,
    ...childAgentOf(rs),
    cost: sum(known(rs, "cost")),
    ...(rs.some((r) => r.subagentCost != null) ? {
      subagentCost: sum(known(rs, "subagentCost")), totalCost: sum(known(rs, "totalCost")),
      cumSubagentCost: rs.at(-1).cumSubagentCost, cumTotalCost: rs.at(-1).cumTotalCost,
    } : {}),
    // Last cumulative spend is the total through the end of this task.
    cumCost: rs.at(-1).cumCost,
    durationSec: sum(known(rs, "durationSec")),
    context: rs.at(-1).context,
    tps: mean(known(rs, "tps")),
    hit: mean(known(rs, "hit")),
    live: rs.some((r) => r.live),
  }))
}

export const fmtSeconds = (v) => `${Number(v.toFixed(2))}s`

/**
 * Fold a main session's subagent (child) sessions into one spend line:
 *   {count, cost, tin, tout}
 *
 * The server half collects the children by walking the session tree
 * (`parentID`, see index.js subagentSessions) and hands the flat
 * Session.Info rows here.  Each child carries its own `cost` and `tokens`,
 * already aggregated over its whole conversation — no message fetch needed.
 *
 * Only spend is summed; `context` deliberately is NOT: the context window
 * plot and the "now" readout stay the MAIN conversation's own size (a
 * subagent has a separate window).  Same for `tin`/`tout` — they are the
 * children's spend, for the subagent line only, never the session's
 * per-request plots.
 */
export function sumSubagents(sessions) {
  const out = { count: 0, cost: 0, tin: 0, tout: 0 }
  for (const s of sessions ?? []) {
    if (!s || typeof s !== "object") continue
    out.count += 1
    out.cost += parseMessageCost(s.cost ?? s.info?.cost) ?? 0
    const usage = usageOf(s.tokens ?? s.info?.tokens)
    out.tin += usage.prompt
    out.tout += usage.output + usage.reasoning
  }
  return out
}

/**
 * The x-axis window start (0-based request index) for zoom level `zoom`.
 * Level 0 shows the whole session (the axes reach back to request #1);
 * level L keeps the last max(2, ceil(N / 2^L)) requests.  The right edge —
 * the newest request — is always the anchor, so zooming in slides the
 * starting point of every axis forward while zooming out walks it back.
 */
export function zoomFrom(total, zoom = 0) {
  const n = Math.max(0, Math.floor(Number(total) || 0))
  const level = Math.max(0, Math.min(8, Math.round(Number(zoom) || 0)))
  if (n <= 2) return 0
  return Math.max(0, n - Math.max(2, Math.ceil(n / 2 ** level)))
}

// ---- formatting (mirrors the companion TUI's stats module) ---------------------

// Cost label mirroring the v1 client's fmtCost (unit is the cents glyph).
export function fmtCost(usd, unit = "¢") {
  if (!Number.isFinite(usd) || usd <= 0) return `0${unit}`
  if (usd >= 1) return `$${usd.toFixed(2)}`
  const cents = usd * 100
  if (cents >= 10) return `${Math.round(cents)}${unit}`
  if (cents >= 1) return `${cents.toFixed(1).replace(/\.0$/, "")}${unit}`
  return `${cents.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")}${unit}`
}

export function fmtTokens(n) {
  const v = Number(n)
  const value = Number.isFinite(v) ? v : 0
  if (value < 1000) return String(Math.round(value))
  if (value < 1_000_000) return `${(value / 1000).toFixed(1).replace(/\.0$/, "")}k`
  return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
}

// Tokens/sec axis label (produced tokens per request second).
export function fmtTps(v) {
  return `${fmtTokens(v)}/s`
}

// Cache hit rate axis label (percent of prompt tokens read from cache).
export function fmtPct(v) {
  const value = Number(v)
  return Number.isFinite(value) && value > 0 ? `${Math.round(value)}%` : "0%"
}

export function clipLine(line, width) {
  return String(line ?? "").slice(0, Math.max(0, width))
}

// ---- histogram rendering ---------------------------------------------------

// Braille-only drawing glyphs (U+2800 + dot mask).  Block and box-drawing
// characters (▁-█, ─│┤└┴┬) are East-Asian *ambiguous* width — terminals
// that render them double-wide break every column alignment, while a
// braille cell is unambiguously one column.  Dots in one cell:
//   1 4
//   2 5
//   3 6
//   7 8
const brl = (mask) => String.fromCharCode(0x2800 + mask)

// Bar fill, bottom-up dot rows 0..4 (four dot rows of height resolution per
// rendered row): blank, then dots 7-8, +3-6, +2-5, +1-4.
const FILL = [brl(0), brl(0xc0), brl(0xe4), brl(0xf6), brl(0xff)]
// The two HALF-cell dot columns' fills, bottom-up 0..4 (FILL[k] is their
// union): a braille cell is 2 dot columns x 4 dot rows, so a cell holding
// two requests gives each its own column — the full 256-pattern braille set.
const LFILL = [0x00, 0x40, 0x44, 0x46, 0x47] // left column: dots 7, 3, 2, 1
const RFILL = [0x00, 0x80, 0xa0, 0xb0, 0xb8] // right column: dots 8, 6, 5, 4
const VLINE = brl(0xb8) // right dot column: y axis + task gridlines
const HLINE = brl(0xc0) // bottom dot row: x axis line, band fill
const CORNER = brl(0xf8) // VLINE + HLINE: where the two axes meet

// Legend swatch: a full braille cell, the same glyph a full bar draws.
export const SWATCH = FILL[4]

// Bars are colored by the model that served each request (the model switch
// history).  Colors are a TUI fact, so shared.js only NAMES palette slots
// ("m:0".."m:7", cycling) and the TUI half maps the names to theme colors.
export const MODEL_TONE_SLOTS = 8
export const modelTone = (slot) => `m:${Math.abs(Number(slot) || 0) % MODEL_TONE_SLOTS}`

// Rows are [{text, tone, parts}]: `parts` are the maximal same-tone runs of
// columns (the TUI colors each run on its own), `text` their concatenation
// and `tone` the first part's — a single-tone row stays one part, backward
// compatible with [{text, tone}] consumers.  A part may carry a `shade`
// ("h:N" value shade) alongside its `tone`: `tone` paints the foreground
// glyph (in the mini: its model), `shade` the cell's background.
function rowOf(parts) {
  let text = ""
  for (const part of parts) text += part.text
  return { text, tone: parts[0]?.tone ?? "base", parts }
}

// Append one run to a parts list, merging into the previous run when the
// tone AND shade repeat (fewer spans, identical colors).
function pushRun(parts, text, tone, shade) {
  if (!text) return
  const last = parts[parts.length - 1]
  if (last && last.tone === tone && last.shade === shade) last.text += text
  else parts.push(shade == null ? { text, tone } : { text, tone, shade })
}

/**
 * Fold N request values into `count` columns (count < N once the panel is
 * narrower than the request count).  Each column keeps {value, first, last}
 * where `first`/`last` are 1-based request numbers; nulls (unknown values)
 * are skipped, and a column with no known value gets value null (an empty
 * column — never a fake 0).
 *
 * aggregate: "last" keeps a monotone running total honest (the step curve's
 * end-of-bucket value); "max" shows the peak inside the bucket; "mean" is
 * for rates — a folded hit rate is the mean of the bucket's requests.
 */
export function bucketValues(values, count, aggregate = "max") {
  const list = Array.isArray(values) ? values : []
  const n = list.length
  const buckets = Math.max(1, Math.min(Math.floor(count) || 1, n))
  const out = []
  for (let j = 0; j < buckets; j++) {
    const from = Math.floor((j * n) / buckets)
    const to = Math.max(from + 1, Math.floor(((j + 1) * n) / buckets))
    let value = null
    let sum = 0
    let seen = 0
    for (let i = from; i < to && i < n; i++) {
      if (list[i] == null) continue // Number(null) is 0 — unknown stays unknown
      const v = Number(list[i])
      if (!Number.isFinite(v)) continue
      if (aggregate === "last") value = v
      else if (value == null || v > value) value = v
      sum += v
      seen += 1
    }
    if (aggregate === "mean" && seen) value = sum / seen
    out.push({ value, first: from + 1, last: Math.min(to, n) })
  }
  return out
}

// Fold one request range [from, to] (1-based positions in `values`) into a
// single value with the given aggregate — finite values only, null when the
// range holds none.  Used per folded cell (the mini) and per chart column
// half (renderChart's split mode).
function foldRangeOf(values, from, to, aggregate) {
  const vals = []
  for (let i = from - 1; i < to; i++) {
    const v = values[i]
    if (v == null || !Number.isFinite(Number(v))) continue
    vals.push(Number(v))
  }
  if (!vals.length) return null
  return aggregate === "last" ? vals[vals.length - 1]
    : aggregate === "mean" ? vals.reduce((a, b) => a + b, 0) / vals.length
      : Math.max(...vals)
}

/**
 * One vertical-bar histogram over `values` (one value per request), rendered
 * as plain braille rows (four dot rows of height resolution per bar row):
 *     $1.23 ⢸          ⣤⣿⣿⣿
 *           ⢸      ⢸  ⣿⣿⣿⣿⣿
 *     $0.00 ⢸⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿
 *           ⣸⣀⣀⣀1⣀⣀⣀⣀⣀5⣀⣀⣀9
 *
 * opts: width, height (bar rows), fmt(value) -> y-axis label,
 *       aggregate "max"|"last"|"mean", tone (fallback bar tone), tasks and
 *       tones (optional per-request task number / tone name — e.g. a model
 *       slot or an agent slot, the color history — both the length of
 *       values), stripTones (optional per-request tones for the strip row
 *       only: the panel keeps the strip on the parent channel while one
 *       chart's bars use the child channel), labelW (force
 *       the y-label column at least this wide — renderStatsRows passes one
 *       shared width so every chart's x axis lines up), from (0-based
 *       positional label offset fallback) and numbers (per-entry x labels,
 *       aligned with `values`; request/task numbers may have gaps), `display`
 *       (the /sstats-mini menu's options bag —
 *       the bars then honor the SAME knobs as the sidebar mini: the fold
 *       rule, background value shades as the part
 *       `shade`, model foregrounds, and where a column folds several
 *       requests the split double-x braille halves, older left).
 * Returns {rows: [{text, tone, parts}], max, columns, stripRow} — `columns`
 * is how many columns the buckets ended up using (callers derive
 * requests-per-column); `stripRow` is the history strip (the menu's "history style: strip row") built from the columns' tones
 * but NOT pushed — the panel places ONE such row under all its plots.
 * When `tasks` is given, the histogram visibly splits into task segments: a
 * gridline at each new task's first column runs from a band above the bars
 * through every bar row (overwriting that column's glyph), and the band
 * floats "task N" into the segment where it fits.  Bar rows carry the axis
 * label + y axis + one glyph per column; positive sub-row values still show
 * one dot row, null values stay empty.  Bar cells take their column's tone —
 * the tone covering the most requests in the bucket (ties to the later one),
 * so a model switch colors the bars — while the axis, band and task
 * gridlines stay muted.  The x axis is a single row: each
 * labeled bucket's 1-based first request number is written into the axis
 * line, never colliding — a label is placed only when its cell clears the
 * previous label by its own width (the last bucket included when it fits).
 */
export function renderChart(values, opts = {}) {
  const list = Array.isArray(values) ? values : []
  const empty = { rows: [], max: 0, columns: 0, stripRow: null }
  if (!list.length) return empty
  const w = clampWidth(opts.width)
  const h = Math.max(2, Math.min(200, Math.round(Number(opts.height) || 10)))
  const fmt = typeof opts.fmt === "function" ? opts.fmt : (v) => String(v)
  const aggregate = opts.aggregate === "last" ? "last"
    : opts.aggregate === "mean" ? "mean" : "max"
  const tone = opts.tone || "base"
  const tasks = Array.isArray(opts.tasks) ? opts.tasks : null
  const tones = Array.isArray(opts.tones) ? opts.tones : null
  const stackMain = Array.isArray(opts.stackMain) && opts.stackMain.length === list.length ? opts.stackMain : null
  const from = Math.max(0, Math.floor(Number(opts.from) || 0))
  // Per-entry x labels: request/task numbers need not be contiguous (a
  // persisted history can miss messages, and task numbers can skip an empty
  // task).  `numbers` is aligned one-for-one with `values`; without it the
  // labels fall back to the old positional `from + position`.
  const numbers = Array.isArray(opts.numbers) && opts.numbers.length === list.length ? opts.numbers : null
  const labelNumber = (position) => requestLabel(numbers ? numbers[position - 1] : from + position)
  // The display menu's knobs (MINI_OPTIONS — shared with the sidebar mini)
  // arrive as `display`.  A bare renderChart call keeps the classic look.
  const display = opts.display ? miniOptions(opts.display) : null

  let max = 0
  for (const v of list) {
    const value = Number(v)
    if (Number.isFinite(value) && value > max) max = value
  }
  // The y axis spans the shared RANGE (display mode: the visible min..max —
  // same as the mini), not just the raw max: the labels name exactly the
  // two ends the bar heights map to.
  const range = display ? levelMap(list, display, stackMain ? { scale: max, lo: 0 } : undefined) : null
  const scaleTop = range ? range.scale : max
  const scaleLo = range ? range.lo : 0
  const labelTop = fmt(scaleTop)
  const labelMid = fmt((scaleTop + scaleLo) / 2)
  const labelFloor = fmt(scaleLo)
  const naturalW = Math.max(labelTop.length, labelMid.length, labelFloor.length, 3)
  // A forced label width (never narrower than the natural one) keeps every
  // chart's bar area the same width — so the x axes of charts sharing one
  // request window come out byte-identical.
  const forcedW = Math.round(Number(opts.labelW))
  const labelW = Number.isFinite(forcedW) && forcedW > 0 ? Math.max(naturalW, forcedW) : naturalW
  const axis = labelW + 2 // "label ┤"
  const bw = Math.max(4, w - axis)
  const buckets = bucketValues(list, bw, aggregate)
  const nb = buckets.length
  // Spread the buckets across the full bar width: one column per request
  // while they fit (fat bars when few), one per bucket otherwise.
  const cellBucket = (c) => Math.min(nb - 1, Math.floor((c * nb) / bw))
  const bucketCell = (j) => Math.floor((j * bw) / nb)

  // One tone per column: the tone covering the most requests in the bucket
  // (ties go to the later one).  Without per-request tones every column gets
  // the chart's fallback tone; an active history channel that is off
  // (the menu's "history style: off") flattens every column to
  // "base" (the TUI's uniform bar tint).
  const historyOff = !!display && historyColor(display) === "off"
  const columnTonesFor = (names) => {
    const out = []
    for (let j = 0; j < nb; j++) {
      const counts = new Map()
      for (let i = buckets[j].first - 1; i < buckets[j].last; i++) {
        const name = names[i] ?? tone
        const hit = counts.get(name) ?? { n: 0, last: -1 }
        hit.n += 1
        hit.last = i
        counts.set(name, hit)
      }
      let best = { name: tone, n: 0, last: -1 }
      for (const [name, hit] of counts)
        if (hit.n > best.n || (hit.n === best.n && hit.last > best.last))
          best = { name, n: hit.n, last: hit.last }
      out.push(best.name)
    }
    return out
  }
  const columnTones = historyOff ? Array(nb).fill("base") : tones ? columnTonesFor(tones) : []
  const toneAt = (c) => (columnTones.length ? columnTones[cellBucket(c)] : tone)
  // The strip row's own channel: the panel colors one chart's bars by the
  // child agent while keeping the shared strip on the parent history.
  const stripTones = Array.isArray(opts.stripTones) && opts.stripTones.length === list.length
    ? opts.stripTones : null
  const stripColumnTones = historyOff ? columnTones : stripTones ? columnTonesFor(stripTones) : columnTones
  const stripToneAt = (c) => (stripColumnTones.length ? stripColumnTones[cellBucket(c)] : tone)

  const rows = []

  // Task segmentation, visible in the bars themselves: a gridline at each
  // new task's first column runs from the band through every bar row (it
  // overwrites that one column's glyph — one cell of data per task), and the
  // band floats "task N" into the segment where it fits.
  const boundary = Array(bw).fill(false)
  if (tasks) {
    for (let c = 0; c < bw; c++)
      boundary[c] = c === 0 || tasks[buckets[cellBucket(c)].first - 1]
        !== tasks[buckets[cellBucket(c - 1)].first - 1]
    const band = Array(bw).fill(HLINE)
    let start = 0
    while (start < bw) {
      const task = tasks[buckets[cellBucket(start)].first - 1]
      let end = start + 1
      while (end < bw && !boundary[end]) end++
      band[start] = VLINE
      const label = ` task ${task} `
      if (end - start >= label.length + 2)
        for (let i = 0; i < label.length; i++) band[start + 1 + i] = label[i]
      start = end
    }
    rows.push(rowOf([{ text: `${" ".repeat(axis)}${band.join("")}`, tone: "muted" }]))
  }

  // Display-mode bars (the menu's knobs, shared with the mini): one level
  // per column on the chart's scale, and — where a column FOLDS several
  // requests — the braille cell splits across its two dot columns (older
  // left): double the x resolution, the mini's SPLIT.  Cells precompute per
  // COLUMN (each bar row picks its slice of them).
  let colCells = null
  let colShades = null
  if (stackMain) {
    // Main occupies left dots, child the right. One folded sample per cell:
    // a braille cell cannot encode two independently stacked split bars.
    const pair = (b) => {
      const indexes = Array.from({ length: b.last - b.first + 1 }, (_, k) => b.first - 1 + k)
        .filter((i) => Number.isFinite(list[i]) && Number.isFinite(stackMain[i]))
      if (!indexes.length) return [0, 0]
      if (aggregate === "mean") return [indexes.reduce((s, i) => s + stackMain[i], 0) / indexes.length,
        indexes.reduce((s, i) => s + list[i], 0) / indexes.length]
      const i = aggregate === "last" ? indexes.at(-1) : indexes.reduce((best, i) => list[i] >= list[best] ? i : best)
      return [stackMain[i], list[i]]
    }
    // Stacks must be linear: nonlinear sharpening changes component shares.
    const levels = levelMap(buckets.flatMap(pair), { ...display, sharpen: 1 }, { scale: scaleTop, lo: 0 }).levels
    colCells = []
    for (let c = 0; c < bw; c++) {
      const j = cellBucket(c), main = Math.round((levels[2 * j] ?? 0) * h * 4)
      const total = Math.round((levels[2 * j + 1] ?? 0) * h * 4)
      const cells = []
      for (let r = 0; r < h; r++) {
        const floor = (h - 1 - r) * 4
        const m = Math.max(0, Math.min(4, main - floor))
        const t = Math.max(0, Math.min(4, total - floor))
        cells.push(m || t ? brl(LFILL[m] | (RFILL[t] ^ RFILL[m])) : " ")
      }
      colCells.push(cells)
    }
  } else if (display) {
    const levels = levelMap(buckets.map((b) => b.value), display, { scale: scaleTop, lo: scaleLo }).levels
    const multi = nb > 0 && Math.ceil(list.length / nb) > 1
    const split = display.glyphs !== "blocks" && multi
    let halfLevels = null
    if (split) {
      const halves = []
      for (let j = 0; j < nb; j++) {
        const b = buckets[j]
        const mid = b.first + Math.ceil((b.last - b.first + 1) / 2) - 1
        halves.push(foldRangeOf(list, b.first, mid, aggregate), foldRangeOf(list, mid + 1, b.last, aggregate))
      }
      halfLevels = levelMap(halves, display, { scale: scaleTop, lo: scaleLo }).levels
    }
    colCells = []
    colShades = []
    for (let c = 0; c < bw; c++) {
      if (boundary[c] && !opts.taskAxis) {
        colCells.push(null)
        colShades.push(undefined)
        continue
      }
      const j = cellBucket(c)
      const t = levels[j]
      colCells.push(split
        ? barCellsPair(halfLevels[2 * j], halfLevels[2 * j + 1], h, false)
        : barCells(t, h, display.glyphs, false))
      colShades.push(t == null ? undefined : heatTone(t))
    }
  }

  for (let r = 0; r < h; r++) {
    const parts = []
    const label = r === 0 ? labelTop
      : r === h - 1 ? labelFloor
        : (h >= 5 && r === Math.floor(h / 2) ? labelMid : "")
    // The label, the y axis and the task gridlines stay muted; the bar cells
    // carry their column's tone (the active color history: model or agent).
    pushRun(parts, `${label.padStart(labelW)} ${VLINE}`, "muted")
    for (let c = 0; c < bw; c++) {
      if (boundary[c] && !opts.taskAxis && !stackMain) {
        pushRun(parts, VLINE, "muted")
        continue
      }
      if (stackMain) {
        // The ordinary "base" bar tint relies on a heat background and can
        // be near-black; the unshaded stack needs a visible foreground.
        pushRun(parts, colCells[c][r], historyOff ? "warn" : toneAt(c))
        continue
      }
      if (display) {
        // The mini's bar channels at chart height: height is the coarse
        // level, the cell BACKGROUND (shade) the fine one.
        pushRun(parts, colCells[c][r], toneAt(c), colShades[c])
        continue
      }
      const v = buckets[cellBucket(c)].value
      const units = !Number.isFinite(v) || v <= 0
        ? 0
        : Math.max(1, Math.round((v / (max || 1)) * h * 4))
      const fill = Math.max(0, Math.min(4, units - (h - 1 - r) * 4))
      pushRun(parts, FILL[fill], toneAt(c))
    }
    rows.push(rowOf(parts))
  }

  // X axis: one row — the axis line with each labeled bucket's first entry
  // number written into it.  With `numbers` the label is that entry's own
  // request/task number (gaps included); otherwise it stays positional.
  // Labels never collide: a label is placed only when its cell clears the
  // previous label by the new label's own width (the last bucket included
  // when it fits).
  const axisRow = Array(bw).fill(HLINE)
  let lastEnd = -Infinity
  const place = (j) => {
    const text = String(labelNumber(buckets[j].first))
    const at = bucketCell(j)
    if (at < lastEnd + 1) return
    for (let i = 0; i < text.length && at + i < bw; i++) axisRow[at + i] = text[i]
    lastEnd = at + text.length
  }
  place(0)
  const lastLabel = String(labelNumber(list.length))
  const step = Math.max(1, Math.ceil(nb / Math.max(1, Math.floor(bw / (lastLabel.length + 2)))))
  for (let j = step; j < nb - 1; j += step) place(j)
  place(nb - 1)
  rows.push(rowOf([{ text: `${" ".repeat(labelW)} ${CORNER}${axisRow.join("")}`, tone: "muted" }]))
  // The history strip (the menu's "history style: strip row"): one swatch
  // per column in its slot's color, no shade.  Built
  // here (it needs the columns' tones and the task gridlines) but NOT
  // pushed — renderStatsRows places ONE strip row under all its plots, the
  // way the mini has a single strip.
  let stripRow = null
  if (display && historyColor(display) === "strip") {
    const parts = []
    const glyph = display.glyphs === "blocks" ? EIGHTHS[7] : SWATCH
    pushRun(parts, " ".repeat(axis), "muted")
    for (let c = 0; c < bw; c++)
      pushRun(parts, boundary[c] && !opts.taskAxis ? " " : glyph, stripToneAt(c), undefined)
    stripRow = rowOf(parts)
  }
  return { rows, max, columns: nb, stripRow }
}

/**
 * Render the model as panel rows [{text, tone, parts}]: a model legend on
 * top (one swatch-colored entry per model seen), then FOUR request-number
 * histograms — cost (per request or cumulative; the menu's "cost values"
 * governs both views), context-window size after each request,
 * per-request tokens/sec, and per-request cache hit rate, every bar colored
 * by the active history channel (the model that served it, or the agent
 * while the agent channel is selected) — and a totals footer.  `height` is one
 * SCREEN and the panel is one screen: the four plots take EVERY row but the
 * legend's, the one history strip row's (the menu's "history style: strip row") and
 * the footer's, split as evenly as integers allow (heights
 * differ by at most one row).  opts.focus (the "[+]" button on a
 * plot's title — keys 1-4 / 0 in the TUI) maximizes ONE plot over all of
 * those rows ("[-]" restores).
 *
 * opts.zoom (see zoomFrom) windows all four x axes onto the recent
 * requests; the cumulative mode keeps its session-wide running total regardless
 * — the window only moves the axes' starting point.  All charts share one
 * y-label width, so their x axes (same request numbers) are identical row
 * for row.  The display knobs (MINI_OPTIONS — fold rule, scale policy,
 * background value shades, the history channel and style, the braille/blocks glyph
 * set) are SHARED with the sidebar mini: `opts` carries them and every
 * chart honors them (renderChart `display`).
 */
export function renderStatsRows(model, width, height, now = Date.now(), opts = {}) {
  const w = clampWidth(width)
  const h = clampHeight(height)
  const rows = []
  // Clip the runs, not just the joined text: the parts must concatenate to
  // exactly row.text so the TUI's colored spans re-form the same line.
  const push = (parts, extra) => {
    const out = []
    let used = 0
    for (const part of parts) {
      const piece = String(part.text ?? "").slice(0, Math.max(0, w - used))
      if (!piece) continue
      out.push(part.shade == null
        ? { text: piece, tone: part.tone }
        : { text: piece, tone: part.tone, shade: part.shade })
      used += piece.length
    }
    if (out.length) rows.push({ ...rowOf(out), ...(extra ?? {}) })
  }

  const o = miniOptions(opts)
  const taskAxis = o.xAxis === "tasks"
  const unit = taskAxis ? "task" : "request"
  const all = plotEntries(model, o.xAxis)
  if (!all.length) {
    push([{ text: "(no requests yet \u2014 send a prompt to start a session)", tone: "muted" }])
    const s = model.subagents
    if (s && (s.count > 0 || s.complete === false)) {
      push([{ text: s.costKnown === false ? "subagents · incomplete"
        : `subagents · ${s.complete === false ? "incomplete · " : ""}${fmtCost(s.cost)} known`, tone: "muted" }])
      if (s.costKnown === false) push([{ text: "child cost · unavailable", tone: "muted" }])
      if (s.costKnown === false) push([{ text: "total with subagents · unavailable", tone: "muted" }])
      if (s.awaitingParentIDs) push([{ text: "child costs · awaiting parent IDs", tone: "muted" }])
      if (s.countKnown === false) push([{ text: "sessions · count unavailable", tone: "muted" }])
      else push([{ text: `sessions · ${s.countComplete === false ? "at least " : ""}${s.count}`, tone: "muted" }])
      if (s.estimateCost != null) {
        push([{ text: s.estimatePartial ? "estimate · partial / may overlap" : "estimate · may overlap", tone: "muted" }])
        push([{ text: fmtCost(s.estimateCost), tone: "muted" }])
      }
      if (s.estimateTin != null) {
        push([{ text: "est. tokens · may overlap", tone: "muted" }])
        push([{ text: `${fmtTokens(s.estimateTin)} in / ${fmtTokens(s.estimateTout)} out`, tone: "muted" }])
      }
      if (s.circuitOpen) push([{ text: "scan unavailable · circuit open", tone: "muted" }])
    }
    return rows
  }
  // Subagent spend (the server half's collection over the child sessions).
  // Only the cost chart adds attributable child spend; the other charts
  // describe the main session's separate context, rates, and timing.
  const subs = model.subagents && (model.subagents.count > 0 || model.subagents.complete === false) ? model.subagents : null
  const mainCost = model.totals?.cost ?? 0
  const totalCost = mainCost + (subs?.cost ?? 0)
  const costDisplay = o.costDisplay ?? "combined"
  // Any unresolved attribution makes a combined total a lower bound; say so
  // in the title rather than implying the plotted sum is complete.
  const costLowerBound = !!(subs && (subs.costKnown === false || subs.complete === false
    || subs.awaitingParentIDs || (subs.unattributed ?? 0) > 0 || subs.circuitOpen))

  // The x-axis window (arrow-key zoom), always anchored on the newest
  // request: level 0 reaches back to request #1.  Cumulative cost keeps its
  // session-wide running total — the window only moves the axes.
  const from = zoomFrom(all.length, opts.zoom)
  const requests = all.slice(from)
  // Each x label is the entry's own request/task number: those can start
  // above 1 (an anchored window) and can have gaps (a persisted history with
  // missing messages, or a task with no requests).  Positions in the window
  // are not numbers.
  const numbers = requests.map((entry) => entry.index)

  // The legend on top: one entry per used model — or agent, while agent
  // history is active — in first-use order, the swatch carrying the exact
  // color its bars use.  Entries wrap at the width.  The row keeps its
  // "model-legend" kind either way: attribution filters on it.
  const entries = historyEntries(model, o)
  const history = entries.length
    ? entries
    : [{ model: "unknown", agent: "unknown", slot: 0, requests: all.length }]
  const legendPrefix = historyBy(o) === "agent" ? "agents \u00b7 " : "models \u00b7 "
  {
    let line = [{ text: legendPrefix, tone: "muted" }]
    let used = legendPrefix.length
    let onLine = 0 // entries placed on the current line (the prefix is not one)
    const flush = () => {
      push(line, opts.stablePanel ? { kind: "model-legend" } : undefined) // clips long names
      line = []
      used = 0
    }
    for (const entry of history) {
      const parts = [
        { text: `${SWATCH} `, tone: modelTone(entry.slot) },
        { text: String(entry.agent ?? entry.model), tone: "base" },
        ...(opts.stablePanel ? [] : [{ text: ` (${entry.requests})`, tone: "muted" }]),
      ]
      const entryW = parts.reduce((n, part) => n + part.text.length, 0) + (onLine ? 2 : 0)
      if (onLine && used + entryW > w) {
        flush()
        onLine = 0
      }
      if (onLine) {
        line.push({ text: "  ", tone: "muted" })
        used += 2
      }
      for (const part of parts) {
        line.push({ ...part })
        used += part.text.length
      }
      onLine += 1
    }
    if (line.length) flush()
  }
  // Layout: the five (or six, when subagent cost has its own plot) blocks
  // tile the screen TOGETHER with the legend
  // and the totals footer — every row that is not one of those is plot
  // (no blank pad rows).  The space splits as evenly as integers allow:
  // the first `remainder` blocks get one row more, so heights differ by at
  // most one row.  A block is 1 title + the chart's own rows (task band +
  // The active history strip ("history style: strip row") adds ONE strip row
  // under the last plot (all four charts share one request window and one
  // set of palette tones, so a single strip tells the whole history — the
  // sidebar mini shows its one strip the same way).  opts.focus (the "[+]"
  // button on a plot's title, keys 1-6 / 0) maximizes ONE plot over every
  // row but the legend's, the strip's and the footer's.
  const plotCount = costDisplay === "separate" ? 6 : 5
  const legendRows = rows.length
  const focus = Number.isInteger(opts.focus) && opts.focus >= 0 && opts.focus < plotCount ? opts.focus : -1
  const strip = historyColor(o) === "strip"
  const subRows = (subs ? 1 : 0) + (subs?.unattributed > 0 ? 1 : 0) + (subs?.estimateCost != null ? 2 : 0)
    + (subs?.countKnown === false || subs?.countComplete === false ? 1 : 0)
    + (subs?.circuitOpen ? 1 : 0) + (subs?.estimateTin != null ? 2 : 0) + (subs?.awaitingParentIDs ? 1 : 0)
    + (subs?.costKnown === false ? 2 : 0)
  const minBlock = 5 // title + band + >=2 bar rows + axis; short panels scroll
  // The legend, the totals footer, the subagents summary line (when the
  // session has children) and — under the active history strip — the ONE
  // strip row sit outside the plots' share of the screen.
  const avail = h - legendRows - 1 - (strip ? 1 : 0) - (opts.stablePanel ? 0 : subRows)
  const base = Math.floor(avail / plotCount)
  const rem = avail - base * plotCount
  const blockRowsOf = (k) => Math.max(minBlock,
    focus >= 0 ? avail : base + (k < rem ? 1 : 0))
  const barRowsOf = (k) => blockRowsOf(k) - 3
  const tasks = requests.map((req) => req.task)
  const tones = requests.map((req) => modelTone(historySlotOf(req, o)))
  const meanOf = (values) => {
    const vs = values.filter((v) => v != null && Number.isFinite(v))
    return vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : null
  }
  // The fold rule (menu "fold rule", shared with the mini): peak inside a
  // folded column, rates mean ("smart"), or mean / last outright.
  const aggregateOf = (spec) => o.fold === "mean" ? "mean" : o.fold === "last" ? "last"
    : spec.rate ? "mean" : "max"

  // One shared y-label width -> one bar width for all four charts -> their
  // x axes (same request numbers) come out byte-identical.  The width
  // covers the SCALE labels every chart draws (renderChart's visible
  // min..max range), not just the raw max.
  const labelWFor = (values, fmt) => {
    const { scale, lo } = levelMap(values, o)
    return Math.max(fmt(scale).length, fmt((scale + lo) / 2).length, fmt(lo).length, 3)
  }

  const meanTps = meanOf(requests.map((req) => req.tps))
  const meanHit = meanOf(requests.map((req) => req.hit))
  // Fall back to the main series before attribution has filled totalCost /
  // cumTotalCost, so an unattributed model renders exactly like the old one.
  const costValues = (req) => costDisplay === "combined"
    ? (o.costMode === "cumulative" ? (req.cumTotalCost ?? req.cumCost) : (req.totalCost ?? req.cost))
    : (o.costMode === "cumulative" ? req.cumCost : req.cost)
  // Combined keeps the child spend in the same series; hidden leaves the
  // main-only plot (the footer may still report child cost).  Mark a lower
  // bound whenever attribution is incomplete so the title never claims a
  // complete total.
  const costTitle = costDisplay === "combined"
    ? `${costLowerBound ? "\u2265 " : ""}${fmtCost(totalCost)}${costLowerBound ? " known" : ""} total`
    : `${fmtCost(mainCost)} ${subs ? "main" : "total"}`
  const specs = [
    {
      values: requests.map(costValues), fmt: fmtCost,
      aggregate: o.costMode === "cumulative" ? "last" : "max", tone: "warn",
      head: `${o.costMode === "cumulative" ? "cumulative cost" : `cost per ${unit}`} \u00b7 `
        + costTitle
        + ` \u00b7 ${VLINE} = task start`,
      one: o.costMode === "cumulative" ? "spend as of that request" : "spend on that request",
      many: o.costMode === "cumulative" ? "spend at its last request" : "peak spend",
    },
    ...(costDisplay === "separate" ? [{
      // Dedicated child series: no split-cell stacking.  The slot is always
      // present in this mode, even with no children, so the layout does not
      // move when the first child arrives.  While the agent channel is selected
      // the bars take the request's child agent (falling back to the parent
      // agent when unknown/absent); the model channel keeps the pre-slice
      // model tones byte for byte.  In cumulative mode the bar is a running
      // total, but its color is still the request's LOCAL child agent.
      values: requests.map((req) => o.costMode === "cumulative"
        ? (req.cumSubagentCost ?? 0)
        : (req.subagentCost ?? 0)),
      tones: historyBy(o) === "agent"
        ? requests.map((req) => modelTone(req.subagentAgentSlot ?? req.agentSlot))
        : undefined,
      fmt: fmtCost,
      aggregate: o.costMode === "cumulative" ? "last" : "max", tone: "ok",
      head: `${o.costMode === "cumulative" ? "cumulative subagent cost" : `subagent cost per ${unit}`} \u00b7 `
        + (subs
          ? `${subs.costKnown === false ? "\u2265 " : ""}${fmtCost(subs.cost)}${subs.costKnown === false ? " known" : ""}`
          : fmtCost(0))
        + (subs && subs.costKnown !== false
          && (subs.complete === false || subs.awaitingParentIDs || (subs.unattributed ?? 0) > 0 || subs.circuitOpen)
          ? " \u00b7 lower bound" : ""),
      one: o.costMode === "cumulative" ? "child spend as of that request" : "child spend on that request",
      many: o.costMode === "cumulative" ? "child spend at its last request" : "peak child spend",
    }] : []),
    {
      values: requests.map((req) => req.context), fmt: fmtTokens,
      aggregate: "max", tone: "info",
      head: taskAxis ? "context at end of task" : `context window after request \u00b7 now ${fmtTokens(model.totals?.context ?? 0)}`,
      one: "prompt + produced tokens after it", many: "peak context",
    },
    {
      values: requests.map((req) => req.tps), fmt: fmtTps,
      aggregate: "max", tone: "accent",
      head: `${taskAxis ? "mean request tokens/sec per task" : "tokens/sec per request"} \u00b7 mean ${meanTps != null ? fmtTps(meanTps) : "n/a"}`,
      one: "(output + reasoning) \u00f7 its seconds", many: "peak speed",
    },
    {
      values: requests.map((req) => req.hit), fmt: fmtPct,
      aggregate: "mean", tone: "ok", rate: true,
      head: `${taskAxis ? "mean request cache hit rate per task" : "cache hit rate per request"} \u00b7 mean ${meanHit != null ? fmtPct(meanHit) : "n/a"}`,
      one: "cache reads \u00f7 prompt tokens", many: "mean hit rate",
    },
    {
      values: requests.map((req) => req.durationSec), fmt: fmtSeconds,
      tone: "warn",
      head: `duration per ${unit} (sec)`,
      one: taskAxis ? "sum of completed request seconds" : "start to finish in seconds",
      many: "peak duration",
    },
  ]
  let labelW = 3
  for (const spec of specs) labelW = Math.max(labelW, labelWFor(spec.values, spec.fmt))

  const drawPlot = (spec, k) => {
    const chart = renderChart(spec.values, {
      width: w, height: barRowsOf(k), fmt: spec.fmt, aggregate: aggregateOf(spec),
      tone: spec.tone, tasks, tones: spec.tones ?? tones, stripTones: spec.tones ? tones : undefined,
      labelW, from, numbers, taskAxis, stackMain: spec.stackMain,
      display: o,
    })
    const perCell = Math.ceil(requests.length / Math.max(1, chart.columns))
    // The title row IS the plot's maximize button ("[+]" / "[-]" — the TUI
    // toggles the plot to full-screen height on click, keys 1-4 / 0).
    push([{
      text: `${focus === k ? "[-]" : "[+]"} ${spec.head} \u00b7 `
        + (perCell > 1
          ? `each column = ${perCell} ${unit}s, ${spec.many}`
          : `one column per ${unit}, ${spec.one}`),
      tone: "title",
    }], { plot: k, kind: "title" })
    for (const row of chart.rows) push(row.parts, { plot: k, kind: "chart" })
    return chart.stripRow
  }

  // Every chart builds the SAME strip row (one request window, one set of
  // palette tones), so the first one stands for all of them.
  let stripRow = null
  if (focus >= 0) {
    // Maximized: the one plot takes every row but the legend's, the
    // strip's and the footer's.
    stripRow = drawPlot(specs[focus], focus)
  } else {
    for (let k = 0; k < specs.length; k++) stripRow = drawPlot(specs[k], k) ?? stripRow
  }
  // ONE history strip under all the plots (the menu's "history style: strip row").
  if (stripRow) push(stripRow.parts, { plot: 0, kind: "strip" })

  // Subagent spend sits on its own line, labelled as such: the charts above
  // it are the main session's requests, these numbers are the children's
  // whole-conversation totals.
  if (subs) {
    push([{
      text: `subagents \u00b7 ${subs.costKnown === false ? "incomplete" : subs.complete === false ? `incomplete · ${fmtCost(subs.cost)} known` : `cost ${fmtCost(subs.cost)}`}`
        + ` \u00b7 ${subs.countKnown === false ? "count unavailable" : subs.countComplete === false ? "count incomplete" : `${subs.count} session${subs.count === 1 ? "" : "s"}`}`
        + (subs.usageComplete === false ? " · tokens unavailable" : ` \u00b7 ${fmtTokens(subs.tin)} in / ${fmtTokens(subs.tout)} out`)
        + (subs.costKnown === false ? "" : ` \u00b7 ${subs.complete === false ? "known " : ""}total with subagents ${fmtCost(totalCost)}`),
      tone: "muted",
    }])
    if (subs.costKnown === false) push([{ text: "child cost · unavailable", tone: "muted" }])
    if (subs.costKnown === false) push([{ text: "total with subagents · unavailable", tone: "muted" }])
    if (subs.unattributed > 0) push([{ text: `unattributed · ${fmtCost(subs.unattributed)}`, tone: "muted" }])
    if (subs.awaitingParentIDs) push([{ text: "child costs · awaiting parent IDs", tone: "muted" }])
    if (subs.countKnown === false) push([{ text: "sessions · count unavailable", tone: "muted" }])
    else if (subs.countComplete === false)
      push([{ text: `sessions · at least ${subs.count}`, tone: "muted" }])
    if (subs.estimateCost != null) {
      push([{ text: subs.estimatePartial ? "estimate · partial / may overlap" : "estimate · may overlap", tone: "muted" }])
      push([{ text: fmtCost(subs.estimateCost), tone: "muted" }])
    }
    if (subs.estimateTin != null) {
      push([{ text: "est. tokens · may overlap", tone: "muted" }])
      push([{ text: `${fmtTokens(subs.estimateTin)} in / ${fmtTokens(subs.estimateTout)} out`, tone: "muted" }])
    }
    if (subs.circuitOpen) push([{ text: "scan unavailable · circuit open", tone: "muted" }])
  }

  const taskCount = model.tasks ?? 0
  // Time/live live in the TUI status line and the RPC envelope's
  // generatedAt.  No explanatory tail (the band labels teach the task
  // segmentation) so the whole footer — including the zoom window marker —
  // fits 100 columns.
  push([{
    text: `${model.requests.length} request${model.requests.length === 1 ? "" : "s"}`
      + ` \u00b7 ${taskCount} task${taskCount === 1 ? "" : "s"}`
      + ` \u00b7 cost ${fmtCost(mainCost)}`
      + (subs && subs.costKnown !== false ? ` + ${fmtCost(subs.cost)} subagents = ${subs.complete === false ? "known " : ""}${fmtCost(totalCost)}` : "")
      + ` \u00b7 ${fmtTokens(model.totals?.tin ?? 0)} in / ${fmtTokens(model.totals?.tout ?? 0)} out`
      + (from > 0
        ? ` \u00b7 showing ${taskAxis ? "tasks " : ""}${requestLabel(requests[0].index)}\u2013${requestLabel(requests[requests.length - 1].index)}`
        : ""),
    tone: "muted",
  }])
  return rows
}

// ---- mini sidebar histograms -----------------------------------------------

// The sidebar block: the per-request plots (cost, context, tokens/sec, cache
// rate, duration) over the recent requests — every knob in the /sstats-mini
// menu (MINI_OPTIONS, options.json) applied here.  Each plot carries its OWN
// style: "bar" (height-coded histogram, rowsPerPlot rows), "heat" (ONE row of
// solid blocks whose foreground color is the value) or "off".  The defaults
// shown throughout the comments: FIVE two-row plots (MINI_ROWS = 2 * 5 plots
// = 10 rows), ONE
// request per cell over the most recent `width` requests (no folding — the
// record<->cell mapping is 1:1), braille everywhere.  Plot order top to
// bottom: cost (per request, or cumulative up to each request — the menu's
// "cost values"), context size after the request, per-request tokens/sec,
// per-request cache hit rate.
// Almost no text: no axes, titles or task bands (the plots' order is
// fixed; every number lives in the full /sstats panel and the tips) —
// except each BAR plot's RANGE LABELS when it is two or more rows tall: the
// window's max at the very left of the top row and its min
// on the bottom row, in a right-aligned gutter the bars
// never enter (the window simply loses those columns; a mini too narrow
// to keep six chart columns drops the labels).
//
// Drawing set: BRAILLE by default, same as the panel charts.  Eighth blocks
// (▁-█) are missing outright in some terminals — PuTTY and friends — and
// East-Asian *ambiguous* width in others (a double-wide rendering breaks
// every row's alignment); a braille cell is unambiguously one column
// everywhere.  The "glyphs" option opts back into the blocks (8 height
// levels per cell) for terminals known to draw them single-wide.  Braille
// also SPLITs multi-request cells across the cell's two dot columns (the
// full 256-pattern set) — double the x resolution where the blocks fold.
//
// Resolution: a bar's HEIGHT is the coarse level and its cell BACKGROUND
// COLOR the fine one (heatTone — the TUI maps "h:N" onto the menu's
// background: a constant-brightness hue ramp by default, grayscale shades
// or nothing) — 8 dot levels across the default two-row bar (4 per cell).
// The dots themselves carry the active history channel's PALETTE SLOT
// (modelTone as the part's foreground: the model by default, the agent
// while the agent channel is selected, unless the style is strip
// row or turned it off): a model or agent switch reads along every BAR plot
// as a color change.  Only ONE channel is visible at a time.
//
// A "heat" plot is ONE row of full-cell blocks: the block's FOREGROUND color
// is the value (heatFgTone -> "v:N", the same ramp/brightness/luma the
// background uses; the menu's background setting is irrelevant here) and
// there is no height channel, no range labels and no split double-width
// braille.  A known zero still draws a block at the coolest level; unknown
// or padding columns stay blank.  A solid block cannot carry a history
// foreground too, so history colors are not visible in heat rows (the
// "strip" row still shows them).
//
// Row separation: the default "none" underlines each plot's BOTTOM row (a
// rule between stacked plots, `rule` on the row); "row" adds a blank row
// under every plot and "stats" fills that row with the plot's terse
// stats (N req, [min,max] ~avg in bare numbers — decimals and the unit
// only when a value would round to 0).
export const MINI_ROWS = 10

// Row count for the given options: each visible plot takes its effective
// plotSettings() rows — a "bar" plot's per-plot `rows` override (else
// rowsPerPlot), a "heat" plot exactly one, "off" none — plus the per-plot
// gap rows (any separation but "none") and the active history strip.  The
// TUI reserves nothing else except the hover-tip row.  A separate
// subagent-cost plot shares the cost plot's style and overrides.
export function miniRowCount(opts) {
  const o = miniOptions(opts)
  const plots = [
    ["cost", o.plotCost],
    ...(o.plotCost !== "off" && o.costDisplay === "separate" ? [["subagent", o.plotCost]] : []),
    ["context", o.plotContext],
    ["tps", o.plotTps],
    ["hit", o.plotHit],
    ["duration", o.plotDuration],
  ].filter(([, style]) => style !== "off")
  const barRows = plots.reduce((n, [key, style]) => n + plotSettings(o, key, style).rows, 0)
  const gaps = o.separator === "none" ? 0 : plots.length
  const strip = historyColor(o) === "strip" ? 1 : 0
  return barRows + gaps + strip
}

// The blocks glyph set's eighth bars (U+2581..U+2588; index = eighths - 1).
const EIGHTHS = ["\u2581", "\u2582", "\u2583", "\u2584", "\u2585", "\u2586", "\u2587", "\u2588"]

// Value-shade levels per cell, named "h:N" (only the TUI half maps them to
// colors — the same contract as the "m:N" model slots).
export const HEAT_LEVELS = 32
function heatLevel(t) {
  const n = Number(t)
  return Number.isFinite(n)
    ? Math.round(Math.max(0, Math.min(1, n)) * (HEAT_LEVELS - 1))
    : 0
}
// "h:N" is a cell BACKGROUND shade (the bar plots' fine channel below the
// height).  "v:N" is the same level as a FOREGROUND color — a heat row's
// solid block carries its value in the glyph's color instead.
export function heatTone(t) {
  return `h:${heatLevel(t)}`
}
export function heatFgTone(t) {
  return `v:${heatLevel(t)}`
}

/**
 * Normalized level t in [0,1] per cell value — the shared input of the
 * height (coarse) and shade (fine) channels.  Every plot scales to its
 * VISIBLE values' min..max (no scale knobs in the menu: the range labels
 * then name exactly what the heights map to — the min and the max, no
 * quantiles in between), with a mild mid-range lift (SHARPEN) so small
 * values keep readable height.  Unknown values stay null — never a fake 0.
 */
const SHARPEN = 0.8

function levelMap(values, opts, rangeOverride) {
  const known = []
  for (const value of values) {
    const v = Number(value)
    if (value != null && Number.isFinite(v)) known.push(v)
  }
  const lift = Number(opts?.sharpen)
  const sharpen = Number.isFinite(lift) ? Math.min(1, Math.max(0.5, lift)) : SHARPEN
  const sorted = [...known].sort((a, b) => a - b)
  let lo = sorted[0] ?? 0
  let scale = sorted[sorted.length - 1] ?? 0
  // `rangeOverride` pins the range (renderChart normalizes its bars to the
  // axis it labeled): a number pins the top, {scale, lo} the floor too.
  // Without it the range comes from the values.
  const pinHi = rangeOverride && typeof rangeOverride === "object"
    ? Number(rangeOverride.scale)
    : Number(rangeOverride)
  if (Number.isFinite(pinHi) && pinHi >= 0) scale = pinHi
  const pinLo = rangeOverride && typeof rangeOverride === "object" ? Number(rangeOverride.lo) : NaN
  if (Number.isFinite(pinLo)) lo = pinLo
  const span = scale - lo
  return {
    scale,
    lo,
    levels: values.map((value) => {
      const v = Number(value)
      if (value == null || !Number.isFinite(v)) return null
      if (span > 0) return Math.min(1, Math.max(0, (v - lo) / span)) ** sharpen
      // A constant series has no span: it fills or blanks as one.
      return scale > 0 ? 1 : 0
    }),
  }
}

function miniLevels(values, opts) {
  return levelMap(values, opts).levels
}

// One bar as [TOP cell, ..., BOTTOM cell] — `rowsPerPlot` stacked cells,
// bottom-up fill, plain round(t * totalUnits) quantization.  Units per cell:
// 4 braille dot rows (FILL) or 8 eighths (EIGHTHS) — total resolution is
// rowsPerPlot * units (8 at the default two-row braille bar).  The `headroom`
// flag (an internal cap — every caller passes false today) reserves the
// TOP cell's top unit(s) (1 dot row / 2 eighths = a
// quarter of the cell) so a full-scale bar still stops short of the plot
// above.  A KNOWN zero draws
// no bar at all (its cell keeps the model color and the floor shade) and
// unknown/padding cells stay blank — never a fake floor-high bar.  FILL[0]
// is the blank braille cell U+2800: return a real space for "no dots", or
// the empty-looking cell would steal a background shade.
function barCells(t, rowsPerPlot, glyphs, headroom) {
  const cells = Array(rowsPerPlot).fill(" ")
  const n = Number(t)
  if (!(n > 0)) return cells
  const per = glyphs === "blocks" ? 8 : 4
  const total = rowsPerPlot * per
  const usable = total - (headroom ? (glyphs === "blocks" ? 2 : 1) : 0)
  let units = Math.min(usable, Math.max(0, Math.round(n * total)))
  for (let i = rowsPerPlot - 1; i >= 0 && units > 0; i--) {
    const u = Math.min(per, units)
    cells[i] = glyphs === "blocks" ? EIGHTHS[u - 1] : FILL[u]
    units -= u
  }
  return cells
}

// One bar drawn as TWO half-cell dot columns — left = the cell's older
// requests, right = the newer ones (split mode: braille, multi-request
// cells).  Each half keeps the full bar's rowsPerPlot * 4 dot levels (a
// braille column is 4 dots per cell) while the pair doubles the x
// resolution — LFILL | RFILL, any of the 256 patterns.  Known zeros and
// empty halves draw no dots; both halves empty means a real space (U+2800
// would steal the background shade).
function barCellsPair(tLeft, tRight, rowsPerPlot, headroom) {
  const cells = Array(rowsPerPlot).fill(" ")
  const total = rowsPerPlot * 4
  const usable = total - (headroom ? 1 : 0)
  const dots = [tLeft, tRight].map((t) => {
    const n = Number(t)
    return n > 0 ? Math.min(usable, Math.round(n * total)) : 0
  })
  for (let i = rowsPerPlot - 1; i >= 0; i--) {
    const lu = Math.min(4, dots[0])
    const ru = Math.min(4, dots[1])
    dots[0] -= lu
    dots[1] -= ru
    if (lu || ru) cells[i] = brl(LFILL[lu] | RFILL[ru])
  }
  return cells
}

/**
 * The sidebar mini as {rows, idle} — rows are [{text, tone, parts, tips,
 * rule, plot, kind}]: a "bar" plot takes its effective rows (rowsPerPlot at
 * the default, or the plot's options.json `rows` override), a "heat" plot
 * exactly one (see MINI_ROWS and miniRowCount): the most
 * recent window's requests of `model`
 * (ONE per cell, oldest left, at the default packing; a multi-request cell
 * splits across the braille cell's two dot columns — older left), shaped by `opts`
 * (anything miniOptions accepts — the /sstats-mini menu's options.json,
 * including the options.json-only per-plot plotOverrides map).
 * A "bar" plot spans its plot's effective rows, one glyph per cell carrying
 * the bar's HEIGHT (coarse: rows * 4 braille dot rows — or * 8 eighths in
 * the blocks set, per-plot selectable) and its cell BACKGROUND COLOR (fine:
 * heatTone as the part's `shade` — the TUI paints the menu's background
 * behind the bar; a plot override may drop it, leaving height only), while
 * the dots' FOREGROUND color names the active history channel — the
 * request's MODEL by default, or its AGENT while the agent channel is selected
 * (modelTone as the part's `tone`, unless the active history moved to a
 * strip row or was turned off — then the bars take "base" and the TUI tints
 * them uniformly), so a model or agent switch reads as a color change
 * between adjacent cells.  Only ONE channel is visible at a time; the separate subagent-cost plot is the one exception — its
 * cells carry the request's CHILD agent (falling back to the parent agent
 * when absent), while the single strip row stays the parent channel.  A
 * "heat" plot is exactly ONE row: one full-cell
 * glyph per column
 * whose FOREGROUND is the value (heatFgTone "v:N" as the part's `tone`, no
 * shade), so the color — never the height or the background — carries the
 * magnitude; a known zero still draws at the ramp's coolest level, unknown
 * and padding columns stay blank.  Heat rows take a blank label gutter and
 * never split a cell's braille.  Each plot scales to its own window's
 * min..max (the sharpen knob shapes the bars), so the range labels name
 * exactly what the bar heights map to.  The
 * cost plot is PER-REQUEST cost by default (the mini is a window on the
 * recent past, not a running total) — or the cumulative cost up to each
 * request when the menu's "cost values" says "cumulative".  Two-row-and-
 * taller plots also print their
 * displayed range at the very left of their top and bottom rows (the
 * window's max and min — as bare whole numbers: cents /
 * k-tokens / whole values, no unit glyphs or decimals — decimals only to
 * tell the two ends apart, and the ¢ / % glyphs back whenever the label
 * area has a free column), flush against the bars with no separator
 * column.  Under the "1 row with stats" separation every plot also gets a
 * one-row stats line beneath it (N req, [min,max] ~avg — bare numbers, decimals and units only when a value would round to 0; "1 row"
 * shows the row blank).  `zoom` (the wheel over the mini) rescales the
 * window by powers of two around the x-axis window option (+ halving,
 * - doubling, floor: the whole session), always right-anchored on the
 * newest request; `idle` is "" at zoom 0 and otherwise the zoom note.
 * Empty sessions render no rows at all.
 */
export function renderMini(model, width, opts, zoom = 0) {
  const o = miniOptions(opts)
  const w = clampMiniWidth(width)
  const taskAxis = o.xAxis === "tasks"
  const all = plotEntries(model, o.xAxis)
  if (!all.length) return { rows: [], idle: "" }
  // Wheel zoom (the TUI's onMouseScroll over the mini): a signed ladder of
  // powers of two around the packing baseline — zoom 0 draws exactly the
  // x-axis window option's window, +N halves it (fewer requests, finer
  // bins), -N doubles it (floor: the whole session) — always
  // RIGHT-ANCHORED on the newest request, like the full-screen panel's
  // arrow-key zoom.  Clamped to -8..8 like the panel's ladder.
  const z = Math.max(-8, Math.min(8, Math.round(Number(zoom) || 0)))
  // Range labels: a plot of TWO or more rows writes its displayed range at
  // the very left — the window's max on the top row, its min on the
  // bottom row (the same ticks the full panel's y axis shows) — as BARE
  // WHOLE NUMBERS (cost in whole cents, context in whole k/M-tokens, speed
  // and cache in whole numbers: no ¢ / $ / % and no decimals — the tips
  // carry the full unit formats).  They sit in a right-aligned GUTTER (the
  // widest label + one space — row.labelW) that the bars never enter, so
  // heights stay honest and the window simply loses those columns; minis
  // under 12 columns drop the labels entirely.
  // Cell packing (opts.packing): ONE request per cell by default (window =
  // the last `width` requests — no folding, record<->cell 1:1), TWO per
  // cell (window 2×width), as many as it takes to fit the WHOLE session,
  // or a fixed window of the most recent 20/40/80/100 requests folded into
  // the same columns.  Folded cells keep every request in their tips; in
  // the braille set a multi-request cell also keeps each request's own dot
  // column (SPLIT below).  The blocks set has no halves and folds the cell
  // into one bar.
  const fixedWindow = Number(o.packing) > 2 ? Math.min(all.length, Number(o.packing)) : 0
  // The window a chart of `cellsWide` cells shows (called twice — once to
  // size the label gutter below, once for real).  The zoom ladder scales
  // the window length by powers of two around the packing baseline and
  // keeps it right-anchored; zoom 0 reproduces the unzoomed window exactly.
  const windowOf = (cellsWide) => {
    const perCell0 = fixedWindow ? Math.max(1, Math.ceil(fixedWindow / cellsWide))
      : o.packing === "fit" ? Math.max(1, Math.ceil(all.length / cellsWide))
        : o.packing === 2 ? 2 : 1
    const len0 = fixedWindow || perCell0 * cellsWide
    const len = z === 0 ? len0
      : z > 0 ? Math.max(2, Math.ceil(len0 / 2 ** z))
        : len0 * 2 ** (-z)
    const perCell = z === 0 ? perCell0
      : Math.max(1, Math.ceil(Math.min(all.length, len) / cellsWide))
    const requests = all.slice(-Math.min(all.length, len))
    const nCells = Math.min(cellsWide, requests.length)
    // One cell per bucket over the window: {first, last} are 1-based request
    // positions INSIDE the window (bucketValues partitions the same way per
    // spec, so folded values line up with these spans).
    const spans = bucketValues(requests.map((_, i) => i + 1), nCells, "last")
    // A zoomed-in window narrower than the sidebar SPREADS its bins over
    // every column (the panel's cellBucket mapping — wide bars, full width
    // at every zoom, newest at the right edge).  Unzoomed short windows
    // keep the classic left-aligned drawing.
    const spread = z !== 0 && nCells < cellsWide
    const bucketOf = (c) => (spread ? Math.min(nCells - 1, Math.floor((c * nCells) / cellsWide)) : c)
    return { perCell, requests, nCells, spans, bucketOf }
  }
  // Tooltip formatting: SHORT — the tip row is one sidebar-width line that
  // must hold all requests of a cell without wrapping.  No label words (the
  // hovered row already says which plot it is): cost in $ / ¢ (fmtCost, the
  // cents glyph under $1), context in tok, speed in TPS, cache in % — and no
  // dangling .0.
  const trim1 = (v) => v.toFixed(1).replace(/\.0$/, "")
  // Range-label formatting: BARE WHOLE NUMBERS — cost in whole cents below
  // $1 ("48" for 48¢) and in dollars from $1 up ("$10.5" for $10.50,
  // "$1.23k" past $999), context in whole k/M-tokens (10.4k tok -> "10k"),
  // speed and cache in whole numbers ("23", "100"): no ¢ / % and no
  // decimals, so the gutter stays as narrow as possible.  `axis` carries
  // it; the tips use the fuller `fmt`.  The cost spec's `axes` chooses the
  // unit for BOTH ends of a range at once — dollars or cents, never one of
  // each.  Two exceptions: labelPair below widens both
  // ends with decimals when the range's two ends round to the SAME whole
  // number (0.2¢..0.4¢ -> "0"/"0") until they differ, and withUnit brings
  // the ¢ / % glyph back when the gutter has a free column for it.
  const trimNum = (s) => s.replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1")
  const axisInt = (v, dec = 0) => dec ? trimNum(v.toFixed(dec)) : String(Math.round(v))
  const axisMetric = (v, dec = 0) => {
    const n = Math.round(v)
    const unit = Math.abs(n) < 1000 ? 1 : Math.abs(n) < 1e6 ? 1000 : 1e6
    const suffix = unit === 1 ? "" : unit === 1000 ? "k" : "M"
    return dec ? trimNum((v / unit).toFixed(dec)) + suffix
      : String(Math.round(n / unit)) + suffix
  }
  const axisCents = (v, dec = 0) => dec ? trimNum((v * 100).toFixed(dec)) : String(Math.round(v * 100))
  // Dollars from $1 up (fmtCost's dollar form + axisMetric's k/M step):
  // "$10.5" for $10.50, "$1.23k" for 1234.56; `dec` widens as (2 + dec)
  // decimals — labelPair's same pair ladder the cents axis uses.
  const axisDollars = (v, dec = 0) => {
    const unit = Math.abs(v) < 1000 ? 1 : Math.abs(v) < 1e6 ? 1000 : 1e6
    const suffix = unit === 1 ? "" : unit === 1000 ? "k" : "M"
    return `$${trimNum((v / unit).toFixed(2 + dec))}${suffix}`
  }
  // Dollars detail (the "would round to 0" fallback): two decimals — four
  // when even those would print "$0" for a non-zero end of the range.
  const detailDollars = (v) => {
    const s = trimNum(v.toFixed(2))
    return `$${s === "0" && v !== 0 ? trimNum(v.toFixed(4)) : s}`
  }
  // Format a range's two ends as a PAIR: whole numbers first; if both ends
  // label the same while the range is NOT collapsed, widen both with
  // decimals (the same step for both, so they stay mutually readable)
  // until they differ — MAX_DEC decimals at most, clipped to `maxChars`.
  // The gutter probe and the real pass share this so the two labels never
  // contradict each other.
  const MAX_DEC = 2
  const labelPair = (scale, lo, axis, maxChars) => {
    let first = null
    for (let dec = 0; dec <= MAX_DEC; dec++) {
      const top = clipLine(axis(scale, dec), maxChars)
      const bottom = clipLine(axis(lo, dec), maxChars)
      if (first === null) first = [top, bottom]
      if (top !== bottom || scale === lo) return [top, bottom]
    }
    return first
  }
  // Units (¢ / %) come BACK when the label area has room: the gutter is as
  // wide as the WIDEST bare pair, so a narrower plot has free columns —
  // spend one on its glyph ("48" -> "48¢") only if both ends fit.  One
  // decision per pair: both ends carry the glyph or neither does.
  const withUnit = (pair, unit, room) =>
    unit && pair[0].length + unit.length <= room && pair[1].length + unit.length <= room
      ? [pair[0] + unit, pair[1] + unit]
      : pair
  // The cost range's unit is a PAIR decision over its min/max: dollars
  // once either end reaches $1 (mirroring fmtCost's switch), bare cents
  // below — both ends always print in the same unit.
  const costDetailCents = (v) => `${trimNum((v * 100).toFixed(2))}¢`
  const costAxes = (scale, lo) =>
    Math.max(Math.abs(scale), Math.abs(lo)) >= 1
      ? { axis: axisDollars, unit: "", detail: detailDollars }
      : { axis: axisCents, unit: "¢", detail: costDetailCents }
  const specsFor = (requests) => [
    // Same cost-display contract as the full panel: combined folds child
    // spend into the one series, separate gives it its own mini plot, hidden
    // leaves the main-only series.  `key` selects the plot's options.json
    // plotOverrides entry ("subagent" falls back to "cost").  The separate
    // subagent plot is the one plot whose FOREGROUND comes from the child
    // agent (see childTones below); its values are always the child spend.
    { key: "cost", values: requests.map((req) => o.costDisplay === "combined"
      ? (o.costMode === "cumulative" ? (req.cumTotalCost ?? req.cumCost) : (req.totalCost ?? req.cost))
      : (o.costMode === "cumulative" ? req.cumCost : req.cost)), fmt: fmtCost, num: (v) => fmtCost(v).replace(/^\$/, "").replace(/¢$/, ""), axes: costAxes, rate: false, style: o.plotCost },
    ...(o.plotCost !== "off" && o.costDisplay === "separate" ? [{
      key: "subagent",
      values: requests.map((req) => o.costMode === "cumulative" ? (req.cumSubagentCost ?? 0) : (req.subagentCost ?? 0)),
      fmt: fmtCost, num: (v) => fmtCost(v).replace(/^\$/, "").replace(/¢$/, ""), axes: costAxes, rate: false, style: o.plotCost,
    }] : []),
    { key: "context", values: requests.map((req) => req.context), fmt: (v) => `${fmtTokens(v)} tok`, num: fmtTokens, axis: axisMetric, rate: false, style: o.plotContext },
    { key: "tps", values: requests.map((req) => req.tps), fmt: (v) => `${trim1(v)} TPS`, num: trim1, axis: axisInt, detail: (v) => `${trimNum(v.toFixed(2))} TPS`, rate: false, style: o.plotTps },
    { key: "hit", values: requests.map((req) => req.hit), fmt: (v) => `${trim1(v)}%`, num: trim1, axis: axisInt, unit: "%", detail: (v) => `${trimNum(v.toFixed(2))}%`, rate: true, style: o.plotHit },
    { key: "duration", values: requests.map((req) => req.durationSec), fmt: fmtSeconds, num: trim1, axis: axisInt, unit: "s", detail: fmtSeconds, rate: false, style: o.plotDuration },
  ].filter((spec) => spec.style !== "off")
  // Fold rule (menu "fold rule"): peak inside a folded cell, rates mean
  // ("smart"), or mean / last outright.
  const aggregate = (spec) => o.fold === "mean" ? "mean" : o.fold === "last" ? "last"
    : spec.rate ? "mean" : "max"
  // Hover tips clip to the tip row's room — the sidebar's width — with the
  // old 24-column floor so very narrow sidebars keep their short entries.
  const tipClip = Math.max(24, w)
  // Gutter sizing: one quick pass over the UN-guttered window measures the
  // range labels and reserves the widest (capped at MAX_LABEL chars — no
  // separator column, the bars start right at the labels' edge); the real
  // pass below re-derives the labels from its own, one-label-narrower
  // window and clips to fit.
  const MAX_LABEL = 7 // "$123.45" — the widest dollar label — fits whole
  // Only visible BAR plots of two or more effective rows print labels (a
  // per-plot `rows` override decides that row count); when every visible
  // plot is a one-row heat plot or one-row bar the gutter collapses
  // entirely.
  const probe = w >= 12 ? windowOf(w) : null
  const probeBars = probe ? specsFor(probe.requests).filter((spec) => spec.style !== "heat" && plotSettings(o, spec.key, spec.style).rows > 1) : []
  let labelW = 0
  if (probe && probeBars.length) {
    let widest = 0
    for (const spec of probeBars) {
      const folded = bucketValues(spec.values, probe.nCells, aggregate(spec))
      const values = folded.map((f) => f.value)
      if (!values.some((v) => v != null && Number.isFinite(v))) continue
      const { scale, lo } = levelMap(values, o)
      const axes = spec.axes ? spec.axes(scale, lo) : spec
      const [top, bottom] = labelPair(scale, lo, axes.axis ?? ((v) => spec.fmt(v)), MAX_LABEL)
      widest = Math.max(widest, top.length, bottom.length)
    }
    labelW = widest ? widest : 0
  }
  const labelCols = labelW
  const cellsWide = w - labelW
  const { perCell, requests, nCells, spans, bucketOf } = windowOf(cellsWide)
  const n = requests.length
  const specs = specsFor(requests)
  // One foreground color per cell for every plot: the palette slot of the
  // active history channel for the cell's NEWER request (the strip row's
  // channel) — the model by default, the agent while the agent channel is selected —
  // unless that history is off ("base" — the TUI tints the bars uniformly
  // then).  Past the last request the cell is muted padding.  `cellHistory`
  // is the PRE-SLICE model-mode tip source: the cell's newest request's
  // model.  Model-mode folded tips intentionally keep naming the newest
  // request (compatibility); only agent mode names every request itself.
  const cellTones = []
  const cellHistory = []
  for (let c = 0; c < nCells; c++) {
    const newer = requests[spans[c].last - 1]
    cellTones.push(historyColor(o) === "off" ? "base" : newer ? modelTone(historySlotOf(newer, o)) : "muted")
    cellHistory.push(newer ? newer.model ?? "unknown" : "")
  }
  // The separate subagent-cost plot colors by the request's CHILD agent
  // (falling back to the parent agent when unknown/absent); every other
  // plot and the ONE strip row keep the parent history channel.  The model
  // channel leaves every plot on the pre-slice model tones byte for byte,
  // so this array is built only while the agent channel is selected.  With
  // the history style OFF every plot falls back to the uniform "base" tone
  // (cellTones above): no child-agent colors survive either.
  const childTones = historyBy(o) === "agent" && historyColor(o) !== "off" && o.costDisplay === "separate"
    ? Array.from({ length: nCells }, (_, c) => {
      const newer = requests[spans[c].last - 1]
      return newer ? modelTone(newer.subagentAgentSlot ?? newer.agentSlot) : "muted"
    })
    : null
  const rows = []
  specs.forEach((spec, plot) => {
    // Per-plot settings: this plot's options.json override, else the global
    // rowsPerPlot / glyphs (heat is always one row, never split).
    const cfg = plotSettings(o, spec.key, spec.style)
    const heat = spec.style === "heat"
    const plotRows = cfg.rows
    // Per-spec foregrounds: the separate subagent plot uses the child-agent
    // channel on the agent channel; all other plots (and the model channel)
    // use the parent channel.
    const tonesFor = spec.key === "subagent" && childTones ? childTones : cellTones
    const folded = bucketValues(spec.values, nCells, aggregate(spec))
    const { scale, lo, levels } = levelMap(folded.map((f) => f.value), o)
    // The BAR plot's displayed range (its gutter labels): the window's max
    // and min — exactly what the bar heights map to (no quantiles in
    // between).  A plot with no known value prints nothing; a heat plot has
    // no gutter label at all (its color, not its height, is the value), and
    // a one-row bar has no room for a range pair.
    const axes = spec.axes ? spec.axes(scale, lo) : spec
    const axis = axes.axis ?? ((v) => spec.fmt(v))
    const hasValues = folded.some((f) => f.value != null && Number.isFinite(f.value))
    const [topLabel, bottomLabel] = !heat && plotRows > 1 && labelW && hasValues
      ? withUnit(labelPair(scale, lo, axis, labelCols), axes.unit, labelCols)
      : ["", ""]
    // SPLIT mode folds each half of a cell on its own (the cell's older
    // requests left) with the same fold rule — one value per dot column,
    // one shared scale across all halves.  A heat plot never splits (one
    // block per column), and neither does a plot overridden to the blocks
    // glyph set, which has no half-cell columns.
    const agg = aggregate(spec)
    const foldRange = (from, to) => foldRangeOf(spec.values, from, to, agg)
    const plotSplit = !heat && cfg.glyphs !== "blocks" && perCell > 1
    let halfLevels = null
    if (plotSplit) {
      const halves = []
      for (let c = 0; c < nCells; c++) {
        const span = spans[c]
        const mid = span.first + Math.ceil((span.last - span.first + 1) / 2) - 1
        halves.push(foldRange(span.first, mid), foldRange(mid + 1, span.last))
      }
      halfLevels = miniLevels(halves, o)
    }
    // One tooltip per cell (mouse coordinates resolve to whole terminal
    // columns, no half-cell precision): "#N value" for a one-request
    // cell, "#103–107 [25,50] ~38¢" (units only after the average) when
    // the cell folds several; cells past the last request have no tip.
    // Tips clip to the sidebar's width (tipClip) so they never wrap.
    const partsRows = Array.from({ length: plotRows }, () => [])
    const tips = []
    for (let c = 0; c < cellsWide; c++) {
      // A zoomed-in spread puts several columns in one bin (bucketOf) —
      // each column draws that bin's bar and repeats its tip below.
      const b = bucketOf(c)
      const span = spans[b]
      const value = span ? folded[b].value : null
      const t = span && value != null ? levels[b] : null
      // A heat cell is one full block whose FOREGROUND is the value; a bar
      // cell is plotRows stacked glyphs whose height is the value and whose
      // background carries the shade.  A known zero keeps its block (level
      // 0's color); unknown/padding cells stay a plain space.
      const cells = heat
        ? [t == null ? " " : cfg.glyphs === "blocks" ? EIGHTHS[7] : FILL[4]]
        : plotSplit
          ? (span
            ? barCellsPair(halfLevels[2 * b], halfLevels[2 * b + 1], plotRows, false)
            : Array(plotRows).fill(" "))
          : t == null
            ? Array(plotRows).fill(" ")
            : barCells(t, plotRows, cfg.glyphs, false)
      const shade = t == null || heat || !cfg.shade ? undefined : heatTone(t)
      for (let r = 0; r < plotRows; r++)
        pushRun(partsRows[r], cells[r], heat && t != null ? heatFgTone(t) : span ? tonesFor[b] : "muted", shade)
      if (span) {
        const known = []
        for (let i = span.first - 1; i < span.last; i++) {
          const v = spec.values[i]
          if (v != null && Number.isFinite(v)) known.push(v)
        }
        const first = requestLabel(requests[span.first - 1].index)
        const last = requestLabel(requests[span.last - 1].index)
        // A cell that folds SEVERAL requests reads as its range plus the
        // min/max/avg of its values — "#103–107 [25,50] ~38¢" (the stats
        // line's grammar; units only after the average) — instead of a
        // per-request listing that runs off the tip row.  A one-request
        // cell keeps "#N value".
        const tip = span.last > span.first
          ? (known.length
            ? `#${first}–${last} [${spec.num(Math.min(...known))},${spec.num(Math.max(...known))}] ~${spec.fmt(known.reduce((a, b) => a + b, 0) / known.length)}`
            : `#${first}–${last} unknown`)
          : `#${first} ${known.length ? spec.fmt(known[0]) : "unknown"}`
        tips.push(clipLine(taskAxis ? tip.replace(/^#/, "task #") : tip, tipClip))
      }
    }
    // Top row first (screen order); all rows of a plot share the cell tips.
    // The plot's baseline row carries `rule` (the TUI's underline
    // separator — only in the "none" separation).
    partsRows.forEach((parts, r) => {
      if (labelW) {
        // Right-aligned range label: the top row's y-range top, the bottom
        // row's floor (¢ / % when the area has room), blank between.  The
        // bars start immediately at its right — no separator column.  A
        // heat row keeps the gutter blank so every plot's x axis aligns.
        const label = heat ? "" : r === 0 ? topLabel : r === plotRows - 1 ? bottomLabel : ""
        parts.unshift({ text: label.padStart(labelCols), tone: "muted" })
      }
      rows.push({
        ...rowOf(parts),
        tips,
        plot,
        kind: "bar",
        rule: o.separator === "none" && r === plotRows - 1,
        labelW,
      })
    })
    if (o.separator !== "none") {
      // One row under every plot: blank ("1 row") or the plot's terse stats
      // (N req, [min,max] ~avg in bare numbers — decimals and the unit only
      // when a value would round to 0; "1 row with stats").
      let text = ""
      if (o.separator === "stats") {
        const known = spec.values.filter((v) => v != null && Number.isFinite(v))
        if (known.length) {
          const min = Math.min(...known)
          const max = Math.max(...known)
          const avg = known.reduce((sum, v) => sum + v, 0) / known.length
          // The same unit decision as the gutter labels (dollars vs
          // cents), so line and labels never contradict each other.
          const axes = spec.axes ? spec.axes(max, min) : spec
          const axis = axes.axis ?? ((v) => spec.fmt(v))
          const detail = axes.detail ?? ((v) => spec.fmt(v))
          const nums = [min, max, avg]
          // Bare whole numbers — unless one would round to "0" (or "$0")
          // while not actually zero; then all three print decimals and
          // the unit.
          const fmt = nums.some((v) => (axis(v) === "0" || axis(v) === "$0") && v !== 0) ? detail : axis
          text = `${n} ${taskAxis ? "tasks" : "req"}, [${fmt(min)},${fmt(max)}] ~${fmt(avg)}`
        }
      }
      text = clipLine(text, w).padEnd(w)
      rows.push({
        text,
        tone: "muted",
        parts: [{ text, tone: "muted" }],
        tips: [],
        plot,
        kind: "gap",
        rule: false,
        labelW: 0,
      })
    }
  })
  if (historyColor(o) === "strip") {
    // The history strip row: one swatch per cell in the newer request's
    // palette slot (no shade — the strip is pure model or agent history,
    // whichever channel is active).  Its tips name that cell's requests
    // with the active channel's model or agent.
    const parts = []
    const tips = []
    const glyph = o.glyphs === "blocks" ? EIGHTHS[7] : SWATCH
    for (let c = 0; c < cellsWide; c++) {
      const b = bucketOf(c)
      const span = spans[b]
      pushRun(parts, span ? glyph : " ", span ? cellTones[b] : "muted", undefined)
      if (span) {
        const entries = []
        for (let i = span.first - 1; i < span.last; i++) {
          // Agent mode names each request's own agent.  Model mode keeps the
          // approved pre-feature contract (newest cell model for every
          // entry), so the model channel renders byte-identically to the
          // approved pre-feature output.
          const name = historyBy(o) === "agent" ? historyNameOf(requests[i], o) : cellHistory[b]
          entries.push(`${taskAxis ? "task " : ""}#${requestLabel(requests[i].index)} ${clipLine(name, 8)}`)
        }
        tips.push(clipLine(entries.join("  "), tipClip))
      }
    }
    if (labelW) parts.unshift({ text: " ".repeat(labelW), tone: "muted" })
    rows.push({ ...rowOf(parts), tips, plot: specs.length, kind: "strip", rule: false, labelW })
  }
  // `idle` carries only the WHEEL-ZOOM note (the tip row falls back to it,
  // so a zoomed mini always says how much it shows) — the cost readout
  // moved to the per-plot stats rows under the "1 row with stats"
  // separation.  Unzoomed it stays "".
  const idle = z === 0 ? ""
    : clipLine(`zoom ${z > 0 ? "+" : ""}${z} · ${n} of ${all.length} ${taskAxis ? "tasks" : "req"}`, tipClip)
  return { rows, idle }
}

// The rows-only view (backward-compatible one-liner).
export function renderMiniRows(model, width, opts, zoom = 0) {
  return renderMini(model, width, opts, zoom).rows
}

// Mouse coordinates and renderable.x are screen-relative; each mini cell
// occupies one terminal column and its tip lists the cell's requests.  A
// row may reserve `labelW` left columns (the range-label gutter) — the
// tips index the cells AFTER it.  Padding and malformed coordinates have
// no tip.
export function miniHoverText(row, x, left) {
  if (!Number.isFinite(x) || !Number.isFinite(left)) return ""
  const column = Math.floor(x - left) - (Number(row?.labelW) || 0)
  return column >= 0 && typeof row?.tips?.[column] === "string" ? row.tips[column] : ""
}
