// msg-summary/tui.js — TUI half of the msg-summary plugin: summarize one
// transcript message into a /btw-style dialog.
//
// Triggers:
//   /msgsum          (also palette "Summarize a message") — picker over the
//                    current session's messages, then the summary dialog;
//                    the picker footer also carries an `alt+m` ("Model / effort")
//                    action that runs the same two-step chooser and reopens
//                    the picker afterward;
//   right click      on a transcript message row — straight to the summary
//                    dialog (on a thought block: the digest covers that
//                    reasoning passage instead); falls back to the picker
//                    when the clicked row cannot be mapped to a message;
//   /msgsum-probe    (also palette) — dump the renderable tree + message
//                    shapes to OpenCode's temp msg-summary-probe-<ts>.log so the
//                    click->message mapping can be finalized.
//
// The summary dialog (user direction 2026-10-08): the digest renders as
// Markdown (concealed markers, themed colors like the host windows) in a
// native scrollbox — wheel scrolling included, with a themed vertical
// scrollbar on the body's right edge (user direction 2026-10-17) shown
// while the digest is scrollable.  The dialog mirrors the
// host's built-in /btw window (same layout, sizing and theme mapping,
// extracted from the OpenCode 2.0.24 binary): header row, content-sized
// body up to 60% of the terminal, footer with key hints; bullets are
// loosened up for legibility.  Keys 1/2/3 pick a verbosity (brief /
// medium / longer) and re-generate in one keystroke; r re-summarizes at
// the current verbosity; m opens a two-step model/effort picker whose
// choice is saved to the user options file (effective on the next summary).
// The same model/effort chooser is reachable from the message picker's
// footer as a dialog.select action bound to `alt+m` (the native select owns
// its key layer); the picker reopens after the change or a cancel.  Plain
// `m` is deliberately left typeable in the "Filter messages…" field.
//
// Right-click capture: the host opens its own "Message Actions" menu on
// message rows and mouse events never reach renderer.addInputHandler
// (probed 2026-10-08), so the renderer's mouse dispatch is wrapped
// (processSingleMouseEvent): right-button downs landing on a message row are
// swallowed and summarized; everything else falls through to the host.
//
// Full-screen views of OTHER plugins (2026-10-13): while one is open (the
// session.panel slot at presentation "fullscreen") the transcript behind it
// is NOT visible, so
// mapping clicks to those hidden rows is wrong.  A null-rendering
// session.panel slot claim tracks the host's PanelInput (any plugin's view,
// no imports needed); while a full-screen view is open a right click
// ANYWHERE in it digests the view's visible text (RPC kind "view") and the
// transcript mapping is skipped entirely.  Independently of that state, the
// behind-overlay fallback only fires when what covers the click is a textless
// full-screen dim background (a dialog's dim cell shows the transcript
// through) or the click is beside our own dialog — opaque content (dialog
// boxes, views) never exposes what it hides.  Digests requested while a
// full-screen view is open present INSIDE the view (an overlay card from a
// second session.panel claim): the host dialog is painted under the view
// and would only surface after it closes.

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { SyntaxStyle } from "@opentui/core"
import { Plugin } from "@opencode/plugin/tui"
import { jsx } from "@opentui/solid/jsx-runtime"
import { Show, createSignal, onCleanup } from "solid-js"
import {
  MsgSummaryRpc,
  VERBOSITY_LEVELS,
  applySummaryModelChoice,
  buildSummaryRequest,
  clipText,
  coversScreen,
  extractMessageID,
  flattenTree,
  hostSyntaxScopes,
  isThoughtToggleText,
  messageID,
  messageLabel,
  messageRole,
  messageText,
  normalizeVerbosity,
  parsePartRef,
  parseSgrMouse,
  classifyClick,
  pickMessageForClick,
  pickSessionForClick,
  pickSummaryModel,
  pinSummaryTarget,
  probeLine,
  readOptionsFile,
  spaceListItems,
  summaryEffortChoices,
  summaryLabel,
  summaryModelRowFor,
  summaryModelRows,
  thoughtBodyEvidence,
  thoughtText,
  viewDigestAllowed,
  viewRootOf,
  viewText,
  writeSummaryOptions,
} from "./shared.js"

// Breadcrumb trail — one TUI reload shows which stages ran and where they
// failed.
const LOG = join(tmpdir(), "opencode", "msg-summary.log")
function dbg(stage, detail) {
  try {
    mkdirSync(dirname(LOG), { recursive: true })
    // [pid] separates interleaved instances sharing this log.
    appendFileSync(LOG, `${new Date().toISOString()} [${process.pid}] ${stage}${detail ? " " + JSON.stringify(detail) : ""}\n`)
  } catch {}
}
dbg("module")

function h(type, props, ...children) {
  const p = {}
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      // "ref" must stay a plain prop: the runtime calls it with the new
      // renderable (getter-wrapping would invoke it with no args).
      if (typeof value === "function" && !key.startsWith("on") && key !== "children" && key !== "ref") {
        Object.defineProperty(p, key, { get: value, enumerable: true, configurable: true })
      } else {
        p[key] = value
      }
    }
  }
  if (children.length >= 1) p.children = children.length === 1 ? children[0] : children
  return jsx(type, p)
}

// ---- renderable-tree accessors (defensive: internals vary by build) ------

function safe(fn) {
  try {
    return fn()
  } catch {
    return undefined
  }
}

// BaseRenderable keeps children in protected _childrenInLayoutOrder (real at
// runtime); some builds also expose .children.
function childrenOf(node) {
  const kids = safe(() => node?._childrenInLayoutOrder) ?? safe(() => node?.children)
  return Array.isArray(kids) ? kids : []
}

function textPreview(node, max = 60) {
  // TextRenderable keeps its buffer as StyledText ({chunks: TextChunk[]});
  // .text is not reliable across builds and .content alone is a StyledText
  // OBJECT (not a string) — join .chunks[].text instead.  Markdown/bare
  // string content still comes through the .content fallback; custom text
  // renderables (sidebar titles) expose none of these, so the last resort
  // is raw strings in a TextNode children tree (2026-10-09 probe).
  const join = (arr) =>
    arr
      .map((seg) => (typeof seg === "string" ? seg : safe(() => seg?.text) ?? ""))
      .join(" ")
  // plainText is THE documented text getter of TextBufferRenderable
  // (TextRenderable + the host's custom title/text renderables all extend
  // it) — proven by the 2026-10-09 introspection probe (chunks[].text and
  // content come up empty on those nodes).
  let s = typeof safe(() => node?.plainText) === "string" ? safe(() => node?.plainText) : ""
  const chunks = safe(() => node?.chunks) ?? safe(() => node?.content?.chunks)
  if (!s && Array.isArray(chunks)) s = join(chunks)
  if (!s) {
    const raw =
      safe(() => node?.content) ??
      safe(() => node?.text) ??
      safe(() => node?._text) ??
      safe(() => node?.props?.content) ??
      safe(() => node?.props?.text)
    s = Array.isArray(raw) ? join(raw) : typeof raw === "string" ? raw : ""
  }
  if (!s) {
    const kids = safe(() => node?.children) ?? []
    const parts = (Array.isArray(kids) ? kids : [])
      .filter((k) => typeof k === "string")
      .concat(
        (Array.isArray(kids) ? kids : []).flatMap((k) =>
          typeof k === "object" && k
            ? (safe(() => k?.children) ?? []).filter((kk) => typeof kk === "string")
            : [],
        ),
      )
    if (parts.length) s = parts.join(" ")
  }
  return s.replace(/\s+/g, " ").trim().slice(0, max)
}

function describeNode(node) {
  return {
    num: safe(() => node?.num),
    id: safe(() => node?.id),
    kind: safe(() => node?.constructor?.name) ?? "?",
    x: safe(() => node?.screenX),
    y: safe(() => node?.screenY),
    w: safe(() => node?.width),
    h: safe(() => node?.height),
    text: textPreview(node),
    siblingIndex: -1,
    siblingCount: -1,
  }
}

// Ancestor chain of a clicked renderable, innermost first, with sibling
// position attached (pickMessageForClick strategy (b) keys off it).
function chainOf(node) {
  const chain = []
  let cur = node
  while (cur && chain.length < 16) {
    const desc = describeNode(cur)
    const siblings = childrenOf(safe(() => cur?.parent))
    desc.siblingIndex = siblings.indexOf(cur)
    desc.siblingCount = siblings.length
    chain.push(desc)
    cur = safe(() => cur?.parent) ?? null
  }
  return chain
}

// hitTest returns the hit-grid id (= renderable num).  Find that renderable:
// root.getRenderable(String(num)) first, then a tree walk comparing .num.
function findByNum(node, num, depth = 0) {
  if (!node || depth > 20) return null
  if (safe(() => node.num) === num) return node
  for (const kid of childrenOf(node)) {
    const hit = findByNum(kid, num, depth + 1)
    if (hit) return hit
  }
  return null
}

function nodeAt(renderer, x, y) {
  const num = safe(() => renderer.hitTest(x, y))
  if (num == null) return null
  return (
    safe(() => renderer.root.getRenderable(String(num))) ??
    findByNum(renderer.root, num) ??
    null
  )
}

// Dialog chrome (ours and the host's) lives at zIndex 3000 (overlay box +
// dim background) and owns hitTest for every cell while a dialog is open —
// such subtrees must not absorb click mapping.
function isOverlayNode(node) {
  let cur = node
  while (cur) {
    const z = safe(() => cur?.zIndex)
    if (typeof z === "number" && z >= 3000) return true
    cur = safe(() => cur?.parent) ?? null
  }
  return false
}

function isUnder(node, root) {
  if (!root) return false
  let cur = node
  while (cur) {
    if (cur === root) return true
    cur = safe(() => cur?.parent) ?? null
  }
  return false
}

// Whether a renderable is still mounted in the live tree (walks up to the
// renderer root).  Disposed/unmounted renderables lose their parents.
function attachedTo(node, root) {
  return Boolean(node) && isUnder(node, root)
}

// Some transcript rows (long thought bodies inside nested scrollboxes,
// spacer/padding rows) carry no message id anywhere in their ancestor
// chain.  The transcript lays rows top-down per message, so the nearest
// row ABOVE the click that carries a message id owns the click: walk the
// tree in layout order, find the clicked node, scan backwards.  The result
// also reports whether the click is structurally inside an expanded thought
// body (indented body under a thought toggle; see thoughtBodyEvidence).
function owningRowContext(renderer, node) {
  if (!node) return { chain: [], thoughtBody: false, ancestor: false }
  const rows = []
  const parents = []
  const walk = (n, depth, parentIndex) => {
    if (!n || depth > 24 || rows.length > 4000) return
    const self = rows.length
    rows.push(n)
    parents.push(parentIndex)
    for (const kid of childrenOf(n)) walk(kid, depth + 1, self)
  }
  walk(safe(() => renderer?.root), 0, -1)
  const idx = rows.indexOf(node)
  if (idx <= 0) return { chain: [], thoughtBody: false, ancestor: false }
  // One descriptor array for the whole scan.  Rebuilding it per candidate
  // made a deep click O(rows²) and could freeze the TUI in a large session.
  const desc = rows.map((row, ri) => ({
    x: safe(() => row?.screenX),
    parentIndex: parents[ri],
  }))
  const isTextPartRow = (ri) =>
    chainOf(rows[ri]).some((e) => parsePartRef(e?.id)?.type === "text")
  const evaluate = (i, ancestor) => {
    // The owner row must CARRY the id itself.  Checking the whole ancestor
    // chain would make every descendant qualify, so a deep container chain
    // would burn the ancestor budget before reaching the message row that
    // actually holds the thought toggle.
    const ownId = safe(() => rows[i]?.id)
    if (!extractMessageID(String(ownId ?? ""))) return undefined
    const ch = chainOf(rows[i])
    for (let j = i + 1; j < idx; j++) {
      if (desc[j].text !== undefined) continue
      desc[j].text = textPreview(rows[j])
      if (isThoughtToggleText(desc[j].text)) desc[j].textPart = isTextPartRow(j)
    }
    if (desc[idx].textPart === undefined) desc[idx].textPart = isTextPartRow(idx)
    return {
      chain: ch,
      thoughtBody: thoughtBodyEvidence(desc, i, idx),
      ancestor,
    }
  }
  let ancestorFallback
  let detachedFallback
  let detachedThought
  let ancestorTried = 0
  let detachedTried = 0
  // Budgets are hard limits: at most 8 ancestor owners (the clicked body's
  // own parent can carry the bare message id, with the message-level owner
  // above it) and at most 3 detached preceding owners.  Once both are spent
  // the scan stops instead of evaluating every row above the click.
  for (let i = idx - 1; i >= 0; i--) {
    if (ancestorTried >= 8 && detachedTried >= 3) break
    const ancestor = isUnder(node, rows[i])
    if (ancestor) {
      if (ancestorTried >= 8) continue
      const ctx = evaluate(i, true)
      if (!ctx) continue
      ancestorTried++
      ancestorFallback ??= ctx
      if (ctx.thoughtBody) return ctx
    } else {
      if (detachedTried >= 3) continue
      const ctx = evaluate(i, false)
      if (!ctx) continue
      detachedTried++
      detachedFallback ??= ctx
      // A detached row is OUTSIDE the click's subtree, so it must never
      // override an ancestor owner.  Keep the nearest detached candidate with
      // structural evidence only for the case where no ancestor owner exists.
      if (ctx.thoughtBody) detachedThought ??= ctx
    }
  }
  return (
    ancestorFallback ??
    detachedThought ??
    detachedFallback ?? { chain: [], thoughtBody: false, ancestor: false }
  )
}

// Right-click mapping is scoped to the transcript (2026-10-09): only the
// scroll-box-content pane that holds msg_* / session-part:* rows counts —
// sidebar, tab bar, and composer clicks belong to the host.  Nested
// thought-body scrollboxes sit inside such a pane, so ANY qualifying
// ancestor passes; a message id in the chain passes by definition.
function inTranscript(node) {
  let cur = node
  for (let i = 0; cur && i < 16; i++) {
    const id = String(safe(() => cur?.id) ?? "")
    if (extractMessageID(id)) return true
    if (id.startsWith("scroll-box-content")) {
      const rows = childrenOf(cur)
      if (rows.some((r) => extractMessageID(String(safe(() => r?.id) ?? "")))) return true
    }
    cur = safe(() => cur?.parent) ?? null
  }
  return false
}

// Blank spacer/gap rows carry no text anywhere in their subtree; thought
// bodies and message content rows do.  Row-order fallbacks may only map
// rows that actually show content.
function rowHasText(node, depth = 6) {
  if (!node || depth < 0) return false
  if (textPreview(node)) return true
  return childrenOf(node).some((kid) => rowHasText(kid, depth - 1))
}

// Deepest renderable whose geometry contains the point, optionally filtered
// (accept).  Geometric depth ~= visual depth within one subtree; overlays
// are picked through accept (see below).
function deepestCovering(renderer, x, y, accept = () => true) {
  let best = null
  let bestDepth = -1
  const walk = (node, depth) => {
    if (!node || depth > 24) return
    const nx = safe(() => node.screenX)
    const ny = safe(() => node.screenY)
    const nw = safe(() => node.width)
    const nh = safe(() => node.height)
    if (
      Number.isFinite(nx) &&
      Number.isFinite(ny) &&
      Number.isFinite(nw) &&
      Number.isFinite(nh) &&
      x >= nx &&
      x < nx + nw &&
      y >= ny &&
      y < ny + nh &&
      depth > bestDepth &&
      accept(node)
    ) {
      best = node
      bestDepth = depth
    }
    for (const kid of childrenOf(node)) walk(kid, depth + 1)
  }
  walk(safe(() => renderer?.root), 0)
  return best
}

// Deepest non-overlay renderable whose geometry contains the point: what
// the click would hit if no dialog were open.  Skips our own dialog subtree
// (renderer.__msgSummaryDialogRoot) as belt-and-braces.
function nodeBehindOverlays(renderer, x, y) {
  const skip = safe(() => renderer?.__msgSummaryDialogRoot)
  return deepestCovering(renderer, x, y, (node) => !isOverlayNode(node) && !isUnder(node, skip))
}

// The deepest overlay renderable (dialog/panel chrome, zIndex >= 3000) at
// the point — what actually covers the click.  A dialog's dim background is
// a textless full-screen node (the transcript shows through, dimmed); dialog
// boxes and full-screen views carry text and hide everything behind them.
function overlayAt(renderer, x, y) {
  return deepestCovering(renderer, x, y, (node) => isOverlayNode(node))
}

// The clicked node's ancestors, innermost first, as RAW renderables (chainOf
// returns plain descriptors for the pure helpers; geometry flags for
// viewRootOf are annotated on top of this).
function chainNodesOf(node) {
  const out = []
  let cur = node
  while (cur && out.length < 16) {
    out.push(cur)
    cur = safe(() => cur?.parent) ?? null
  }
  return out
}

// Host chrome marker ids: message rows carry msg_* ids (or embed one in
// session-part refs), the transcript pane is "session-pane", the sidebar's
// container and rows carry sidebar/title/composer ids.  A full-screen view's
// content lives in its own subtree with NONE of these (plugin JSX nodes get
// generated box-N/text-N ids), so "subtree free of chrome markers" identifies
// view surfaces (shared.js viewRootOf).
function isChromeID(id) {
  const s = String(id ?? "")
  return Boolean(extractMessageID(s)) || s === "session-pane" || /^(sidebar|title|composer)/i.test(s)
}

function subtreeHasChrome(node, depth = 0) {
  if (!node || depth > 24) return false
  if (isChromeID(safe(() => node.id))) return true
  return childrenOf(node).some((kid) => subtreeHasChrome(kid, depth + 1))
}

// The visible text of a subtree: textPreview per node.  Over-collection is
// safe — parents that merely repeat their children's text collapse in
// shared.js viewText — and the digest input is capped there.
function collectViewLines(node, out = [], depth = 0) {
  if (!node || depth > 24 || out.length > 4000) return out
  const t = textPreview(node, 20_000)
  if (t) out.push(t)
  for (const kid of childrenOf(node)) collectViewLines(kid, out, depth + 1)
  return out
}

// Message list with a sync retry (mirror of the picker path): a fresh
// client cache can be empty on the first click.
function listMessages(context, sid) {
  let msgs = safe(() => context.data.session.message.list(sid)) ?? []
  if (!Array.isArray(msgs) || msgs.length === 0) {
    try {
      context.data.session.message.sync?.(sid)
    } catch {}
    msgs = safe(() => context.data.session.message.list(sid)) ?? []
  }
  return Array.isArray(msgs) ? msgs : []
}

// Session list for sidebar title matching (same sync-cache idea as
// listMessages): the sidebar rendered from this cache, so it is warm.
function listSessions(context) {
  const rows = safe(() => context.data.session.list()) ?? []
  return (Array.isArray(rows) ? rows : []).map((s) => ({
    id: safe(() => s?.id) ?? safe(() => s?.sessionID) ?? safe(() => s?.info?.id),
    title: String(safe(() => s?.title) ?? safe(() => s?.info?.title) ?? "").trim(),
    directory: String(safe(() => s?.directory) ?? safe(() => s?.info?.directory) ?? "").trim(),
  }))
}

// ---- flows ----------------------------------------------------------------

function currentSessionID(context) {
  const route = safe(() => context.ui.router.current?.())
  return route?.type === "session" ? route.sessionID : undefined
}

// Reusable two-step model/effort chooser, shared by the summary dialog's `m`
// key and the message picker's footer action.  Loads the enabled model
// catalog, runs the model then effort selects, validates + persists the
// choice to the user options file, and toasts the outcome.  It deliberately
// does NOT open, close, or reopen any dialog — the callers own presentation
// (the summary dialog reopens itself; the picker reopens from its loop).
// Returns { title, variant } on success, or null on cancel/failure.
const chooseSummaryModel = async (context) => {
  const toastError = (message) =>
    context.ui.toast.show({ title: "msg-summary", message, variant: "error", duration: 8000 })
  let rows
  try {
    const location = context.location ?? context.data.location.default()
    await context.data.location.model.sync(location)
    const models = context.data.location.model.list(location) ?? []
    rows = summaryModelRows(models)
  } catch (e) {
    toastError(`Model list failed: ${String(e?.message ?? e).slice(0, 200)}`)
    return null
  }
  if (!rows.length) {
    toastError("No models available for summaries")
    return null
  }
  // Pre-highlight the configured model and, for that model, its effort
  // variant; a model not in the enabled list leaves the select at its default.
  const before = readOptionsFile()
  const current = pickSummaryModel(before)
  const currentRow = summaryModelRowFor(rows, current)
  try {
    const picked = await context.ui.dialog.select({
      title: "Summary model",
      placeholder: "Filter models…",
      options: rows,
      current: currentRow?.value,
    })
    if (picked == null) return null
    const value = picked?.value ?? picked
    const row = rows.find((r) => r.value === String(value))
    if (!row) {
      toastError("Could not map that pick to a model")
      return null
    }
    const effort = await context.ui.dialog.select({
      title: `Effort for ${row.title}`,
      options: summaryEffortChoices(row.model),
      current: row === currentRow ? (current?.variant ?? "") : "",
    })
    if (effort == null) return null
    const variant = String(effort?.value ?? effort)
    const raw = readOptionsFile()
    const next = applySummaryModelChoice(raw, row.model, variant)
    writeSummaryOptions(next)
    context.ui.toast.show({
      title: "msg-summary",
      message: `Summary model: ${row.title}${variant ? "@" + variant : " (default)"}`,
      duration: 6000,
    })
    return { title: row.title, variant }
  } catch (e) {
    toastError(`Could not set the summary model: ${String(e?.message ?? e).slice(0, 200)}`)
    return null
  }
}

export default Plugin.define({
  id: "msg-summary",
  async setup(context) {
    dbg("setup.enter")
    if (context.options?.enabled === false) return

    const cleanups = []

    // useTerminalDimensions lives in one of the OpenTUI runtime modules;
    // the export exists in different builds, so try both.
    let useTerminalDimensions = null
    for (const spec of ["@opentui/solid", "@opentui/core"]) {
      const mod = await import(spec).catch(() => null)
      if (mod && typeof mod.useTerminalDimensions === "function") {
        useTerminalDimensions = mod.useTerminalDimensions
        break
      }
    }

    // Markdown syntax style for the summary body (MarkdownRenderable
    // requires one).  hostSyntaxScopes() mirrors the host TUI's
    // currentSyntax builder (OpenCode 2.0.24 internal pM, extracted from
    // the binary) so the digest gets EXACTLY the main window's markdown and
    // code colors.  Fallbacks: the hand-picked map, then an empty style.
    // Colors freeze at setup time.
    const syntaxStyle =
      safe(() => SyntaxStyle.fromTheme(hostSyntaxScopes(context.theme))) ??
      safe(() =>
        SyntaxStyle.fromStyles({
          default: { fg: context.theme?.text?.base },
          "markup.heading": { fg: context.theme?.hue?.accent?.[200], bold: true },
          "markup.raw.block": { fg: context.theme?.hue?.accent?.[200] },
          "markup.link": { fg: context.theme?.hue?.accent?.[200], underline: true },
          "markup.link.label": { fg: context.theme?.hue?.accent?.[200] },
          "markup.link.url": { fg: context.theme?.text?.muted },
          "string.special.url": { fg: context.theme?.hue?.accent?.[200], underline: true },
          conceal: { fg: context.theme?.text?.muted },
          "conceal.with.space": { fg: context.theme?.text?.muted },
        }),
      ) ?? safe(() => SyntaxStyle.create())
    dbg("syntaxStyle", { ok: !!syntaxStyle })

    // ---- in-view summary overlay state (2026-10-13) ---------------------
    // While a plugin's full-screen view is open the host dialog is painted
    // UNDER that view — it only surfaces after the view closes (observed
    // 2026-10-13).  So a digest requested during a full-screen view presents
    // as an overlay INSIDE the view instead: a second session.panel slot
    // claim (below) renders the card into the view's own stacking context.
    // The signal carries { owner, render } keyed per card — owner guards the
    // migration path so a REPLACED card never migrates to a stale dialog.
    const [overlayState, setOverlayState] = createSignal(null)
    let overlayOwner = null

    // ---- summary dialog: the host /btw window, retargeted ---------------
    // Layout copied from the built-in /btw dialog (extracted from the
    // OpenCode 2.0.24 binary): header row (title | label | "esc"), a
    // scrollbox whose height follows the content up to 60% of the terminal
    // (wheel + keys), and a footer row of key hints.  Dialog widths are
    // fixed per size (large = 88 cols) and dialog.set must run AFTER show —
    // the host does it in that order; set-before-show renders at the medium
    // width.  The digest goes through spaceListItems(): OpenTUI spaces a
    // list item only when its raw source ends with a blank line.
    const showSummary = (label, text, opts = {}) => {
      const theme = () => context.theme
      // /btw paints dialog chrome from theme.surface("dialog") and the body
      // from theme.markdown.text over background.raised.high.
      const dlg = () => safe(() => theme().surface?.("dialog")) ?? theme()
      const accent = () => theme().hue?.accent?.[200] ?? theme().text.base
      const muted = () => dlg().text?.muted ?? theme().text.muted ?? theme().text.base
      const base = () => dlg().text?.base ?? theme().text.base
      const mdText = () => theme().markdown?.text ?? theme().text.base
      const raised = () => theme().background?.raised?.high

      // Vertical-scrollbar thumb/track colors from the dialog theme (the
      // stock grays clash with light themes).  Keys are omitted when the
      // theme lacks the color so no undefined reaches SliderRenderable's
      // strict parseColor.
      const barTrack = () => {
        const track = raised()
        const thumb = muted()
        const o = {}
        if (track != null) o.backgroundColor = track
        if (thumb != null) o.foregroundColor = thumb
        return o
      }

      const [summary, setSummary] = createSignal(text)
      const [verbosity, setVerbosity] = createSignal(normalizeVerbosity(opts.verbosity))
      const [busy, setBusy] = createSignal(false)
      // Terminal size signal (created inside the mounted component below).
      let dims = () => ({})
      // Body scrollbox instance (captured via ref).  Keyboard scrolling
      // drives it; the mouse wheel is handled by ScrollBox itself.
      let scroller
      // /btw's own key handling: ±1 row per key, ±60% of the terminal
      // height per page.
      const pageRows = () =>
        Math.max(8, Math.floor((dims()?.height ?? safe(() => context.renderer.height) ?? 40) * 0.6))
      const scrollRows = (delta) => safe(() => scroller?.scrollBy(delta))
      const scrollPages = (delta) => safe(() => scroller?.scrollBy(delta * pageRows()))
      const scrollToTop = () => safe(() => { scroller.scrollTop = 0 })
      const scrollToBottom = () => safe(() => { scroller.scrollTop = scroller.scrollHeight })
      // One card per showSummary call; `owner` identifies it across the
      // overlay and dialog presentations (see the migration below).
      const owner = {}
      let presented = "dialog" // "dialog" | "overlay" | "closed"
      const close = () => {
        if (presented === "dialog") {
          presented = "closed"
          context.ui.dialog.clear()
          return
        }
        presented = "closed"
        if (overlayOwner === owner) {
          overlayOwner = null
          setOverlayState(null)
        }
      }

      // The header row is "… | label | esc"; dialog width is fixed per size
      // (large = 88 cols, capped at termW-2) and Yoga does not shrink a
      // flex item below its intrinsic width — a long message label used to
      // push "esc" outside the dialog box.  Clip the label to the leftover
      // budget: dialogW - padding(4) - "/msgsum"(7) - "esc"(3) - gaps(4) - 2.
      const labelBudget = () =>
        Math.max(12, Math.min(68, (dims()?.width ?? safe(() => context.renderer.width) ?? 80) - 22))

      const levelIndex = () => {
        const i = VERBOSITY_LEVELS.findIndex((l) => l.id === verbosity())
        return i < 0 ? 0 : i
      }
      const levelTitle = (id) => VERBOSITY_LEVELS.find((l) => l.id === id)?.title ?? id

      // Pick a verbosity level and re-generate — one keystroke per level
      // (1/2/3), so presses can race: only the LATEST request may update
      // the dialog (gen counter).
      let gen = 0
      const applyVerbosity = async (id) => {
        if (!opts.regenerate) {
          setVerbosity(id)
          return
        }
        const my = ++gen
        setBusy(true)
        context.ui.toast.show({
          title: "msg-summary",
          message: `Re-summarizing (${levelTitle(id)})…`,
          duration: 4000,
        })
        try {
          const next = await opts.regenerate(id)
          if (my !== gen) return
          setSummary(typeof next === "string" ? next : next?.text ?? "")
          setVerbosity(id)
          scrollToTop()
          dbg("regenerate.ok", { verbosity: id })
        } catch (e) {
          if (my !== gen) return
          dbg("regenerate.err", { verbosity: id, error: String(e?.message ?? e) })
          context.ui.toast.show({
            title: "msg-summary",
            message: `Re-summarize failed: ${String(e?.message ?? e).slice(0, 200)}`,
            variant: "error",
            duration: 8000,
          })
        } finally {
          if (my === gen) setBusy(false)
        }
      }

      // `m` opens a two-step picker (model, then effort) and persists the
      // choice to the user options file.  The host dialog is a single surface,
      // so the summary is CLOSED first, the selects run (via the shared
      // chooseSummaryModel helper, also used by the message picker footer),
      // and a fresh summary reopens with the captured label/digest/verbosity
      // whatever happens — the user is never left with no dialog.  The guard
      // blocks a second invocation while the async flow is in flight.
      let editingModel = false
      const editModel = async () => {
        if (editingModel) return
        editingModel = true
        const currentLabel = label
        const currentSummaryText = summary()
        const currentVerbosity = verbosity()
        close()
        try {
          await chooseSummaryModel(context)
        } finally {
          showSummary(currentLabel, currentSummaryText, {
            verbosity: currentVerbosity,
            regenerate: opts.regenerate,
            embedded: opts.embedded,
          })
          editingModel = false
        }
      }

      const SummaryView = () => {
        // Terminal dimensions signal — needs a Solid reactive context.
        if (useTerminalDimensions) dims = useTerminalDimensions()
        // Keymap layers register from a mounted component — and die with it,
        // so these binds only exist while the dialog is up.
        // One keystroke per verbosity level: 1 brief, 2 medium, 3 longer.
        // The in-view overlay bumps priority above the underlying view's
        // own layer (which binds escape/up/down at the default priority)
        // so the card — not the view — takes those keys.
        context.keymap.layer(() => ({
          mode: "global",
          priority: opts.embedded ? 40 : 20,
          commands: [
            { id: "msg-summary.scroll.down", title: "Scroll summary down", bind: "down", run: () => scrollRows(1) },
            { id: "msg-summary.scroll.up", title: "Scroll summary up", bind: "up", run: () => scrollRows(-1) },
            { id: "msg-summary.scroll.down.j", title: "Scroll summary down", bind: "j", run: () => scrollRows(1) },
            { id: "msg-summary.scroll.up.k", title: "Scroll summary up", bind: "k", run: () => scrollRows(-1) },
            { id: "msg-summary.scroll.page-down", title: "Page summary down", bind: "pagedown", run: () => scrollPages(1) },
            { id: "msg-summary.scroll.page-up", title: "Page summary up", bind: "pageup", run: () => scrollPages(-1) },
            { id: "msg-summary.scroll.home", title: "Summary to top", bind: "home", run: () => scrollToTop() },
            { id: "msg-summary.scroll.end", title: "Summary to bottom", bind: "end", run: () => scrollToBottom() },
            ...VERBOSITY_LEVELS.map((lvl, i) => ({
              id: `msg-summary.verbosity.${lvl.id}`,
              title: `Summarize: ${lvl.title.toLowerCase()} (${i + 1})`,
              bind: String(i + 1),
              run: () => void applyVerbosity(lvl.id),
            })),
            { id: "msg-summary.regenerate", title: "Re-summarize", bind: "r", run: () => void applyVerbosity(verbosity()) },
            { id: "msg-summary.model", title: "Choose summary model and effort", bind: "m", run: () => void editModel() },
            { id: "msg-summary.close", title: "Close summary", bind: "escape", run: close },
          ],
        }))
        return h(
          "box",
          {
            flexDirection: "column",
            gap: 1,
            paddingBottom: 1,
            // Geometric click fallback skips this subtree (nodeBehindOverlays).
            ref: (r) => {
              try {
                context.renderer.__msgSummaryDialogRoot = r
              } catch {}
            },
          },
          // Header row: title | message label (truncated) | "esc".
          h(
            "box",
            { flexDirection: "row", gap: 2, paddingLeft: 2, paddingRight: 2, height: 1 },
            h("text", { style: () => ({ fg: accent() }), height: 1, flexShrink: 0 }, h("b", {}, "/msgsum")),
            h("text", { style: () => ({ fg: muted() }), height: 1, wrapMode: "none", truncate: true, flexGrow: 1, flexShrink: 1 }, () => clipText(String(label), labelBudget())),
            h("text", { style: () => ({ fg: muted() }), height: 1, flexShrink: 0, onMouseUp: () => close() }, "esc"),
          ),
          // Digest: Markdown with the theme's colors and concealed md
          // markers in a scrollbox sized to the content up to 60% of the
          // terminal.  spaceListItems() gives the bullets breathing room.
          // Plain-text fallback if no SyntaxStyle is available.
          h(
            "scrollbox",
            {
              ref: (r) => { scroller = r },
              contentOptions: { minHeight: 0 },
              // Vertical scrollbar on the RIGHT edge of the body (the bar is
              // the scrollbox root row's second child, after the wrapper).
              // NEVER assign its `visible`: JSX props land through the
              // ScrollBox setters (Object.assign into the bar), and assigning
              // `visible` marks visibility MANUAL (ScrollBarRenderable
              // ._manualVisibility) and freezes it there — the old
              // `scrollbarOptions: { visible: false }` hid the bar for good.
              // Left in auto mode the bar appears exactly while the digest
              // overflows and retracts when it fits.
              verticalScrollbarOptions: { trackOptions: barTrack() },
              // The horizontal bar is pinned hidden instead: scrollX is off
              // (content maxWidth 100%), so it can never carry anything.
              horizontalScrollbarOptions: { visible: false },
              maxHeight: () => pageRows(),
              backgroundColor: raised(),
            },
            h(
              "box",
              { paddingLeft: 2, paddingRight: 2, paddingTop: 1, paddingBottom: 1 },
              syntaxStyle
                ? h("markdown", {
                    content: () => spaceListItems(summary()),
                    syntaxStyle,
                    conceal: true,
                    internalBlockMode: "top-level",
                    tableOptions: { style: "grid", cellPaddingX: 1 },
                    fg: () => mdText(),
                    bg: () => raised(),
                  })
                : h("text", { style: () => ({ fg: base() }) }, () => summary() || "(empty)"),
            ),
          ),
          // Footer row: one entry per verbosity level — the number key (or a
          // click) picks it and re-generates — plus re-run and scroll hints.
          // The current level shows in the accent color.
          h(
            "box",
            { flexDirection: "row", gap: 3, paddingLeft: 2, paddingRight: 2, height: 1 },
            ...VERBOSITY_LEVELS.map((lvl, i) =>
              h(
                "box",
                { flexDirection: "row", gap: 1, height: 1, onMouseDown: () => void applyVerbosity(lvl.id) },
                h("text", { style: () => ({ fg: muted() }), height: 1 }, String(i + 1)),
                h(
                  "text",
                  { style: () => ({ fg: levelIndex() === i ? accent() : muted() }), height: 1 },
                  lvl.title,
                ),
              ),
            ),
            h(
              "text",
              { style: () => ({ fg: muted() }), height: 1, onMouseDown: () => void applyVerbosity(verbosity()) },
              "r re-run",
            ),
            h(
              "text",
              { style: () => ({ fg: muted() }), height: 1, onMouseDown: () => void editModel() },
              "m model",
            ),
            h(Show, { when: () => busy() }, () =>
              h("text", { style: () => ({ fg: muted() }), height: 1 }, "re-summarizing…"),
            ),
          ),
        )
      }
      // The plain card (host dialog content) and the same card framed for
      // in-view presentation: dim background + centered dialog-colored box
      // between rule rows (the host dialog draws its own frame when it
      // presents).  Absolute, full-bleed, zIndex above the view content;
      // the ref marks the subtree as our dialog chrome so right clicks on
      // it never map to anything behind it.
      const card = () => h(SummaryView, {})
      const cardW = () =>
        Math.max(30, Math.min(88, (dims()?.width ?? safe(() => context.renderer.width) ?? 80) - 4))
      const overlayFrame = () =>
        h(
          "box",
          {
            position: "absolute",
            top: 0,
            left: 0,
            width: "100%",
            height: "100%",
            zIndex: 4000,
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: () => theme().background?.overlay ?? theme().background?.raised?.low,
            ref: (r) => {
              try {
                context.renderer.__msgSummaryDialogRoot = r
              } catch {}
            },
          },
          h(
            "box",
            { flexDirection: "column", width: () => cardW(), backgroundColor: () => raised() },
            h("text", { height: 1, style: () => ({ fg: muted() }) }, () => "─".repeat(cardW())),
            card(),
            h("text", { height: 1, style: () => ({ fg: muted() }) }, () => "─".repeat(cardW())),
          ),
        )
      // Mounted by the second session.panel claim.  If the view closes
      // while the card is up, that claim unmounts with it — migrate the
      // card to the host dialog instead of losing the digest (with the view
      // gone the dialog is visible again).
      const overlay = () => {
        onCleanup(() => {
          if (presented === "overlay" && overlayOwner === owner) {
            dbg("overlay.migrate", {})
            presented = "dialog"
            overlayOwner = null
            setOverlayState(null)
            context.ui.dialog.show(card)
            context.ui.dialog.set({ size: "large", centered: true })
          }
        })
        return overlayFrame()
      }
      // Single-arg show: the 2-arg (render, onClose) form coincided with a
      // half-rendered dialog on 2.0.24.  With a full-screen view open
      // (opts.embedded) the card mounts INSIDE the view — the host dialog
      // would be painted under it.
      if (opts.embedded) {
        presented = "overlay"
        overlayOwner = owner
        setOverlayState({ owner, render: overlay })
        dbg("overlay.show", { label })
      } else {
        presented = "dialog"
        context.ui.dialog.show(card)
        // The host's own /btw dialog sets the size AFTER show — set-before-
        // show leaves the window at the medium width (60 cols; large = 88).
        context.ui.dialog.set({ size: "large", centered: true })
      }
    }

    // ---- summarize one message through the server RPC --------------------
    const fetchSummary = async (sid, entry, verbosity) => {
      const input = buildSummaryRequest({ sid, entry, verbosity })
      const client = context.client.rpc(MsgSummaryRpc)
      const res = await client.summarize(input)
      const out = res?.data ?? res
      const text = out?.text
      if (typeof text !== "string" || !text.trim()) {
        throw new Error(typeof out?.error === "string" ? out.error : "empty summary")
      }
      // The server reports the target it actually summarized ("auto" can
      // resolve to message or thought server-side).
      return {
        text,
        kind: typeof out?.kind === "string" ? out.kind : input.kind,
        thoughtIndex: input.thoughtIndex,
      }
    }

    const baseLabel = (entry) =>
      entry.m
        ? messageLabel(entry.m, entry.i)
        : entry.kind === "session"
          ? String(entry.title ?? entry.id ?? "")
          : entry.kind === "view"
            ? String(entry.label ?? entry.id ?? "view")
            : `message ${String(entry.id ?? "").slice(0, 14)}`

    const labelFor = (entry, kind = entry.kind, thoughtIndex = entry.thoughtIndex) =>
      summaryLabel(baseLabel(entry), kind, thoughtIndex)

    const summarizeMessage = async (sid, entry, verbosity = normalizeVerbosity()) => {
      const provisional = labelFor(entry)
      context.ui.toast.show({ title: "msg-summary", message: `Summarizing ${provisional}…`, duration: 4000 })
      try {
        const result = await fetchSummary(sid, entry, verbosity)
        // Pin the target the server resolved: subsequent verbosity
        // regenerations must keep the same scope, never re-resolve "auto"
        // into a different kind while the header still names the old one.
        const pinned = pinSummaryTarget(entry, result)
        const label = labelFor(pinned, pinned.kind, pinned.thoughtIndex)
        dbg("summarize.ok", {
          sessionID: sid,
          entry: entry.id,
          kind: pinned.kind,
          thoughtIndex: pinned.thoughtIndex ?? null,
        })
        showSummary(label, result.text, {
          verbosity,
          regenerate: (v) => fetchSummary(sid, pinned, v),
          // A full-screen view is up: present inside it (see showSummary).
          embedded: viewOverlayActive(),
        })
      } catch (e) {
        dbg("summarize.err", { sessionID: sid, entry: entry.id, error: String(e?.message ?? e) })
        context.ui.toast.show({
          title: "msg-summary",
          message: `Summary failed: ${String(e?.message ?? e).slice(0, 200)}`,
          variant: "error",
          duration: 8000,
        })
      }
    }

    // ---- picker (the graceful fallback and the /msgsum flow) -------------
    const openPicker = async () => {
      const sid = currentSessionID(context)
      if (!sid) {
        context.ui.toast.show({ title: "msg-summary", message: "No active session", variant: "error" })
        return
      }
      let msgs = context.data.session.message.list(sid) ?? []
      if (!msgs.length) {
        try {
          await context.data.session.message.sync?.(sid)
          msgs = context.data.session.message.list(sid) ?? []
        } catch {}
      }
      // Textless entries (the trailing `idle` marker message) can only fail
      // server-side — keep the picker to summarizable messages.
      const entries = msgs
        .map((m, i) => ({
          m,
          i,
          id: messageID(m) ?? `#${i}`,
          // A user prompt row digests the whole ensuing task instead of the
          // prompt text (same as right-clicking it in the transcript).
          kind: messageRole(m) === "user" ? "task" : "message",
        }))
        .filter((e) => messageText(e.m).trim())
      if (!entries.length) {
        context.ui.toast.show({ title: "msg-summary", message: "No messages in this session", variant: "error" })
        return
      }
      // Latest first — that is where the user usually is.  Option items are
      // {title, value} (V2 plugins/cli docs "Dialogs and toasts"; a `label`
      // field crashes the wrapper).
      const options = [...entries].reverse().map((e) => ({ title: messageLabel(e.m, e.i), value: e.id }))
      // `alt+m` is a host dialog.select footer action, not a keymap bind: the
      // native select owns its own key layer and a plain keymap layer cannot
      // catch keys while the "Filter messages…" field is focused.  The action
      // only flags the request and clears the dialog (resolving this select
      // to undefined); the two-step model flow runs AFTER the await, then the
      // picker reopens.  entries/options are built once and stay valid.
      for (;;) {
        let modelRequested = false
        const value = await context.ui.dialog.select({
          title: "Summarize which message?",
          placeholder: "Filter messages…",
          options,
          actions: [{
            bind: "alt+m",
            title: "Model / effort",
            side: "right",
            selection: "none",
            onTrigger: () => { modelRequested = true; context.ui.dialog.clear() },
          }],
        })
        if (modelRequested) {
          await chooseSummaryModel(context)
          continue
        }
        if (value == null) return
        const picked = entries.find((e) => e.id === (value?.value ?? value))
        if (!picked) {
          dbg("picker.nomatch", { value })
          context.ui.toast.show({ title: "msg-summary", message: "Could not map that pick to a message", variant: "error" })
          return
        }
        void summarizeMessage(sid, picked)
        return
      }
    }

    // ---- session.panel tracking (2026-10-13) ----------------------------
    // A null-rendering claim on the session.panel slot: the host passes the
    // PanelInput (name / sessionID / presentation) reactively to EVERY claim
    // render targeting the slot, so this sees any plugin's view without
    // importing their code.
    // While a "fullscreen" view is open, right clicks digest the view instead
    // of mapping to the transcript hidden behind it (attachRightClick).
    // The claim is DISPOSED when the view closes without a re-render
    // (observed 2026-10-13), so freshness is verified through a 0x0 marker
    // renderable in the claim: once it leaves the render tree the state is
    // stale and gets dropped at click time.  The tree geometry (viewRootOf)
    // and the session id are re-checked there regardless.
    let panelView = null
    let panelMarker = null
    cleanups.push(
      context.ui.slot({
        append: "session.panel",
        render: (input) => {
          panelView = {
            name: String(safe(() => input?.name) ?? ""),
            sessionID: String(safe(() => input?.sessionID) ?? ""),
            presentation: String(safe(() => input?.presentation) ?? ""),
          }
          dbg("panel", panelView)
          return h("box", { width: 0, height: 0, ref: (r) => (panelMarker = r) })
        },
      }),
    )

    // The in-view summary card rides a SECOND claim on the same slot: its
    // render output lands in the view's own stacking context (the only
    // layer that paints above the view).  Show is keyed so a replacement
    // card remounts cleanly and the old one's cleanup never "migrates".
    cleanups.push(
      context.ui.slot({
        append: "session.panel",
        render: () =>
          h(Show, { when: () => overlayState(), keyed: true }, (st) =>
            safe(() => st?.render?.()) ?? h("box", { width: 0, height: 0 }),
          ),
      }),
    )

    // Is a plugin full-screen view covering the screen right now?  Used at
    // PRESENTATION time (the digest fetch is async — the view may close or
    // change while the model runs).
    const viewOverlayActive = () =>
      Boolean(
        panelView?.name &&
          panelView.presentation === "fullscreen" &&
          panelMarker &&
          attachedTo(panelMarker, safe(() => context.renderer.root)),
      )

    // ---- right-click capture ---------------------------------------------
    // The host opens its own "Message Actions" context menu on message rows,
    // and renderer.addInputHandler never sees SGR mouse reports (probed
    // 2026-10-08: mouse events enter below the input-handler layer).  So the
    // click is intercepted at the renderer's mouse dispatch instead:
    // processSingleMouseEvent is TS-private but a real runtime method; the
    // instance override runs before ANY renderable handler.  Right-button
    // downs that land on a message row are handled + swallowed (no orig()
    // call) so the host menu cannot open; every other event falls through
    // untouched (diff-viewer context actions etc. keep working).
    const attachRightClick = () => {
      const renderer = context.renderer
      const orig = renderer?.processSingleMouseEvent
      if (typeof orig !== "function") {
        dbg("rightclick.unsupported")
        return () => {}
      }
      if (renderer.__msgSummaryMouseWrapped) {
        dbg("rightclick.already")
        return () => {}
      }
      let swallowedUp = false
      const wrapped = function (arg) {
        try {
          // Accept the parsed MouseEvent or a raw SGR sequence (defensive).
          const evt =
            typeof arg === "string"
              ? parseSgrMouse(arg)
              : arg
          const btn = evt?.button
          const type = String(evt?.type ?? "").toLowerCase()
          const isDown = type === "down" || type === "mousedown"
          const isUp = type === "up" || type === "mouseup"
          if (btn === 2 && (isDown || isUp)) {
            if (isUp && swallowedUp) {
              swallowedUp = false
              evt.preventDefault?.()
              evt.stopPropagation?.()
              return
            }
            if (isDown) {
              // SGR strings are 1-based; MouseEvent x/y are 0-based cells.
              const x = typeof arg === "string" ? evt.x - 1 : evt.x
              const y = typeof arg === "string" ? evt.y - 1 : evt.y
              const sid = currentSessionID(context)
              if (Number.isFinite(x) && Number.isFinite(y)) {
                // Stale panel state?  The session.panel claim is disposed
                // when the view closes WITHOUT a re-render, so freshness is
                // checked through the 0x0 marker renderable: gone from the
                // tree => the view is closed => drop the state.
                if (panelView && panelMarker && !attachedTo(panelMarker, safe(() => renderer.root))) {
                  dbg("panel.stale", { name: panelView.name })
                  panelView = null
                  panelMarker = null
                }
                const direct = nodeAt(renderer, x, y)
                const ourRoot = safe(() => renderer.__msgSummaryDialogRoot)
                // What the click lands on geometrically (tree-deepest): at a
                // dialog cell this is the dialog's own content, at a dim cell
                // beside it a transcript row (the dim is shallower).
                const deepNode = deepestCovering(renderer, x, y)
                const inOwnDialog = Boolean(ourRoot) && isUnder(deepNode, ourRoot)
                // ---- full-screen view of another plugin --------------------
                // While one is open the transcript behind it is invisible:
                // a right click ANYWHERE in the view digests the view's
                // visible text (kind "view") and the transcript mapping is
                // skipped entirely.  The view surface is found geometrically
                // from what the click lands on (shared.js viewRootOf over the
                // chrome-free ancestors), so even a stale panel state can
                // never map hidden rows — worst case the digest is skipped
                // and the event falls through to the host.
                const view =
                  panelView?.name && panelView.presentation === "fullscreen" && panelView.sessionID === sid
                    ? panelView
                    : null
                if (view && !inOwnDialog) {
                  // Views that own their summarization (shared.js
                  // VIEW_DIGEST_EXCLUDED): swallow the click (down and its
                  // matching up) and digest nothing.
                  if (!viewDigestAllowed(view.name)) {
                    swallowedUp = true
                    evt.preventDefault?.()
                    evt.stopPropagation?.()
                    dbg("viewclick.skip", { name: view.name })
                    return
                  }
                  const seen = chainNodesOf(direct ?? deepNode)
                  const termW = safe(() => renderer.width) ?? 0
                  const termH = safe(() => renderer.height) ?? 0
                  const annotated = seen.map((n) => ({
                    w: safe(() => n.width),
                    h: safe(() => n.height),
                    clean: !subtreeHasChrome(n),
                  }))
                  const rootEntry = viewRootOf(annotated, termW, termH)
                  const screenText = rootEntry
                    ? viewText(collectViewLines(seen[annotated.indexOf(rootEntry)]))
                    : ""
                  dbg("viewclick", {
                    evt: { type: evt?.type, button: btn, x, y },
                    name: view.name,
                    root: rootEntry ? "yes" : "no",
                    chars: screenText.length,
                  })
                  if (screenText.trim()) {
                    swallowedUp = true
                    evt.preventDefault?.()
                    evt.stopPropagation?.()
                    void summarizeMessage(sid, {
                      kind: "view",
                      id: view.name,
                      text: screenText,
                      label: `full-screen view · ${view.name}`,
                      i: -1,
                    })
                    return // swallow: neither the host menu nor the view reacts
                  }
                  // No view surface under the click: fall through to the
                  // normal mapping.  That mapping only ever uses what the
                  // user SEES (the z-aware hit-grid node; the behind-overlay
                  // fallback stays gated below), so it can never reach rows
                  // hidden behind a view.
                }
                // ---- transcript / sidebar mapping --------------------------
                // Only transcript clicks summarize (2026-10-09): sidebar,
                // tab bar, composer etc. are the host's.  With a dialog open
                // the hit-grid node is the overlay, so try the node behind
                // it too and keep only nodes that live in the transcript.
                // The behind-overlay fallback is gated (2026-10-13): it may
                // only dig behind a textless full-screen dim background (a
                // dialog's dim cell — the transcript shows through) or beside
                // our own dialog; opaque content (dialog boxes, views) hides
                // the rows behind it, and mapping those would summarize text
                // the user cannot see.  With ANY panel view open the
                // transcript may be hidden behind it, so the fallback stays
                // off entirely.
                const ov = overlayAt(renderer, x, y)
                const termW = safe(() => renderer.width) ?? 0
                const termH = safe(() => renderer.height) ?? 0
                const dimCell =
                  Boolean(ov) &&
                  coversScreen({ w: safe(() => ov.width), h: safe(() => ov.height) }, termW, termH) &&
                  !rowHasText(ov, 24)
                const besideOwnDialog = Boolean(ourRoot) && !inOwnDialog
                const behindOk = !panelView?.name && (!ov || dimCell || besideOwnDialog)
                const alt = behindOk ? nodeBehindOverlays(renderer, x, y) : null
                const msgs = sid ? listMessages(context, sid) : []
                const tryNodes = []
                if (direct) tryNodes.push(["hitgrid", direct])
                if (alt && alt !== direct) tryNodes.push(["behind-overlay", alt])
                const inRows = tryNodes.filter(([, node]) => inTranscript(node))
                let chain = inRows.length ? chainOf(inRows[0][1]) : []
                let hit
                let hitNode
                let via = "none"
                for (const [how, node] of inRows) {
                  const ch = chainOf(node)
                  const idRow = ch.some((e) => extractMessageID(e?.id))
                  // Blank spacer/gap rows have no id and no text: not
                  // messages.
                  if (!idRow && !rowHasText(node)) continue
                  const found = pickMessageForClick(ch, msgs)
                  if (found) {
                    hit = found
                    hitNode = node
                    chain = ch
                    via = how
                    break
                  }
                }
                if (!hit) {
                  // Id-less body rows (thought bodies in nested
                  // scrollboxes): the message row directly above owns them —
                  // only for rows with actual text (blank gaps are not
                  // messages).  Structural thought-body evidence is carried
                  // into clickTarget so an expanded reasoning body is not
                  // downgraded to its bare owning message id.
                  for (const [how, node] of inRows) {
                    if (!rowHasText(node)) continue
                    const own = owningRowContext(renderer, node)
                    const ownHit = pickMessageForClick(own.chain, msgs)
                    if (ownHit) {
                      // A non-ancestor owner's part ref belongs to a sibling
                      // row, not to this id-less click: keep the message id
                      // but let content/structure decide the target.
                      hit = {
                        ...ownHit,
                        part: own.ancestor ? ownHit.part : undefined,
                        thoughtBody: own.thoughtBody,
                        excerpt: textPreview(node),
                      }
                      hitNode = node
                      chain = own.chain
                      via = how + "+row-above"
                      break
                    }
                  }
                }
                // A direct bare-owner mapping can still be an expanded
                // thought body (the body carries no part ref).  Apply the
                // same structural check used by the row-above fallback.
                if (hit && hitNode && !hit.part && !hit.thoughtBody) {
                  const structural = owningRowContext(renderer, hitNode)
                  if (structural.thoughtBody) {
                    hit = { ...hit, thoughtBody: true, excerpt: textPreview(hitNode) }
                  }
                }
                // Sidebar session titles (2026-10-09): right-clicking a
                // session TITLE in the side list digests that WHOLE session
                // (kind "session").  Only title text matches (workdir rows
                // and other chrome stay the host's) and only OUTSIDE the
                // session pane — the transcript header may show the title
                // too, and that area obeys the transcript-only rule.
                let sess
                if (!hit) {
                  for (const [how, node] of tryNodes) {
                    const ch = chainOf(node)
                    if (ch.some((e) => e?.id === "session-pane")) continue
                    // With a view open, only real sidebar title rows may map
                    // to sessions — a view's text can quote a session title.
                    if (panelView?.name && !ch.some((e) => /^title/i.test(String(e?.id ?? "")))) continue
                    const foundS = pickSessionForClick(
                      ch.map((e) => ({ text: e.text, id: e.id })),
                      listSessions(context),
                    )
                    if (foundS) {
                      sess = { ...foundS, via: how }
                      chain = ch
                      break
                    }
                  }
                }
                dbg("rightclick", {
                  evt: { type: evt?.type, button: btn, x, y },
                  gate: {
                    panel: panelView?.name ?? null,
                    presentation: panelView?.presentation ?? null,
                    behindOk,
                    dimCell,
                    besideOwnDialog,
                  },
                  via: hit ? via : sess ? sess.via : "none",
                  hit: hit?.reason ?? sess?.reason ?? null,
                  part: hit?.part ?? null,
                  thoughtBody: hit?.thoughtBody ?? null,
                  thoughts: thoughtText(hit?.message).length,
                  ...(hit || sess
                    ? {}
                    : {
                        miss: {
                          outside: inRows.length === 0,
                          // Full chain (≤16): the message id, if any, can sit
                          // deeper than the old slice(0,4) showed.
                          chain: chain.map((e) => e.id ?? e.kind),
                          msgIds: chain
                            .map((e) => String(e?.id ?? ""))
                            .filter((id) => id.includes("msg_")),
                          msgs: msgs.length,
                          msgsEnds: [
                            messageID(msgs[0]) ?? null,
                            messageID(msgs[msgs.length - 1]) ?? null,
                          ],
                        },
                      }),
                })
                if (hit) {
                  swallowedUp = true
                  evt.preventDefault?.()
                  evt.stopPropagation?.()
                  const target = classifyClick(hit, chain)
                  if (target.kind === "ambiguous") {
                    dbg("rightclick.ambiguous", { reason: target.reason ?? null, entry: hit.messageID ?? null })
                    context.ui.toast.show({
                      title: "msg-summary",
                      message:
                        `Cannot identify the exact target (${target.reason ?? "ambiguous click"}). ` +
                        "Right-click inside a specific message or reasoning passage, or use /msgsum.",
                      variant: "error",
                      duration: 8000,
                    })
                    return
                  }
                  const entry = {
                    m: hit.message,
                    i: hit.index,
                    id: hit.messageID ?? messageID(hit.message) ?? `#${hit.index}`,
                  }
                  // Explicit reasoning parts and unique excerpt matches carry
                  // their ordinal; a group toggle intentionally has none and
                  // summarizes the whole reasoning group.
                  entry.kind = target.kind
                  if (Number.isInteger(target.thoughtIndex)) entry.thoughtIndex = target.thoughtIndex
                  void summarizeMessage(sid, entry)
                  return // swallow: the host menu must not open
                }
                if (sess) {
                  swallowedUp = true
                  evt.preventDefault?.()
                  evt.stopPropagation?.()
                  void summarizeMessage(sess.session.id, {
                    kind: "session",
                    sessionID: sess.session.id,
                    title: sess.session.title,
                    id: sess.session.id,
                    m: undefined,
                    i: -1,
                  })
                  return // swallow: the host menu must not open
                }
              }
            }
          }
        } catch (e) {
          dbg("rightclick.err", { error: String(e?.message ?? e) })
        }
        return orig.call(this, arg)
      }
      renderer.processSingleMouseEvent = wrapped
      renderer.__msgSummaryMouseWrapped = true
      return () => {
        try {
          if (renderer.processSingleMouseEvent === wrapped) {
            renderer.processSingleMouseEvent = orig
            delete renderer.__msgSummaryMouseWrapped
          }
        } catch {}
      }
    }

    // ---- probe: dump tree + message shapes for mapping -------------------
    const runProbe = () => {
      try {
        const renderer = context.renderer
        const sid = currentSessionID(context)
        const msgs = sid ? (context.data.session.message.list(sid) ?? []) : []
        const rows = flattenTree(renderer?.root, describeNode, childrenOf).map(probeLine)
        // Click-path dry run: what a right click at these transcript points
        // would resolve to (hitTest -> node -> ancestor chain), no clicking.
        const samples = []
        for (const y of [2, 4, 6, 8, 10, 20, 30, 40]) {
          const x = 60
          const num = safe(() => renderer?.hitTest(x, y))
          const node = nodeAt(renderer, x, y)
          const chain = chainOf(node)
          samples.push(
            `${x},${y}: num=${num} resolved=${node ? "yes" : "no"} chain=${chain
              .map((c) => `${c.id}(sib ${c.siblingIndex}/${c.siblingCount})`)
              .join(" < ")}`,
          )
        }
        const lines = [
          `msg-summary probe ${new Date().toISOString()}`,
          `session: ${sid ?? "(none)"}  messages: ${msgs.length}`,
          "",
          "message ids (index: id | role | label):",
          ...msgs.map((m, i) => `${i}: ${messageID(m) ?? "?"} | ${messageRole(m) || "?"} | ${messageLabel(m, i)}`),
          "",
          "first message JSON (sliced 3000):",
          safe(() => JSON.stringify(msgs[0] ?? null, null, 2))?.slice(0, 3000) ?? "(unserializable)",
          "",
          "hit-test samples (click-path dry run):",
          ...samples,
          "",
          `renderable tree (${rows.length} nodes):`,
          ...rows,
        ]
        const file = join(tmpdir(), "opencode", `msg-summary-probe-${Date.now()}.log`)
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, lines.join("\n"))
        dbg("probe.ok", { file, nodes: rows.length, messages: msgs.length })
        context.ui.toast.show({ title: "msg-summary probe", message: `Wrote ${file}`, duration: 10000 })
      } catch (e) {
        dbg("probe.err", { error: String(e?.message ?? e) })
        context.ui.toast.show({ title: "msg-summary probe", message: String(e?.message ?? e), variant: "error" })
      }
    }

    // Commands register their keymap layer from a mounted component (layers
    // resolve the Keymap through Solid context, not setup()).
    cleanups.push(
      context.ui.slot({
        append: "app",
        render: () => {
          context.keymap.layer(() => ({
            mode: "global",
            priority: 10,
            commands: [
              {
                id: "msg-summary.open",
                title: "Summarize a message",
                group: "Message Summary",
                palette: true,
                slash: { name: "msgsum", aliases: ["summarize"] },
                run: () => void openPicker(),
              },
              {
                id: "msg-summary.probe",
                title: "msgsum probe: dump the renderable tree",
                group: "Message Summary",
                palette: true,
                slash: { name: "msgsum-probe" },
                run: () => runProbe(),
              },
            ],
          }))
          return null
        },
      }),
      attachRightClick(),
    )

    dbg("setup.ok")
    return () => {
      for (const fn of cleanups) {
        try {
          fn?.()
        } catch {}
      }
    }
  },
})
