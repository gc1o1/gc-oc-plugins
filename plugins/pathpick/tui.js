// pathpick/tui.js — TUI half of the pathpick plugin: @-style INLINE path
// completion rooted at ~, redesigned from scratch 2026-10-20 (user: "I don't
// like the menu… behave like the @ does, but start the search from ~/ instead
// of the CWD, and… just insert the file path as text").
//
// How it behaves (mirroring the native @ popup):
//   * <leader>i = Ctrl+X then i (or /f, or the palette) opens a small list
//     ABOVE the composer
//     (the exact strip the native @ popup floats over: session.composer.top;
//     on the home screen it transiently replaces the footer row, the only
//     full-width anchor there).
//   * Whatever you type next IS the query — it lands in the composer at the
//     caret, like an @mention does — and the list re-ranks on every keystroke.
//     Matching is fuzzy over paths RELATIVE TO ~ (shared.js rankPathEntries),
//     so "projects/de" finds ~/projects/demo/.  Rows show the full path.
//   * up/down move, Enter ACCEPTS: the typed span is replaced by the path
//     WRAPPED IN BACKQUOTES (insertPathText; user choice 2026-10-22), the
//     path itself formatted as if typed by hand (displayPath: cwd-relative,
//     else ~/, else absolute).  Tab adopts the pick into the query BARE (a
//     live query fragment) and keeps browsing.  Esc closes and removes the
//     typed span.  Edits/cursor moves outside the span close the list.
//   * The native @ is NEVER touched (user requirement): its trigger is
//     text-state-driven (probed 2026-10-20 — even a programmatic insertText of
//     "@x" reopens it), so pathpick never puts "@" in the text.  Ctrl+i is
//     byte-identical to Tab on classic terminals (probed through tmux 3.6a
//     with extended-keys off: \t parses as "tab", "ctrl+i" never fires), so
//     "tab" shares pathpick's action — but ONLY outside native contexts
//     (shared.js nativeTabContext): inside an @mention or a leading "/"- or
//     ":"-command, Tab falls through to the native autocomplete untouched.
//
// Mechanics proven elsewhere in this tree: the composer is an OpenTUI
// EditBufferRenderable driven via plainText/cursorOffset/setSelection/
// deleteSelection/insertText (killring); keymap layers register from a mounted
// component (mcp-toggle); children ride in props.children and `each` is a
// getter under h() (no babel-preset-solid in plugin .js).

import { appendFileSync, mkdirSync } from "node:fs"
import { mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { dirname, join, resolve as resolvePath } from "node:path"
import { Plugin } from "@opencode/plugin/tui"
import { jsx as h } from "@opentui/solid/jsx-runtime"
import { For, createSignal } from "solid-js"
import {
  MAX_RESULTS_DEFAULT,
  MRU_DEFAULT_CAP,
  SKIP_DIRS,
  WALK_DEFAULTS,
  clipPathMiddle,
  clipText,
  displayPath,
  expandUserPath,
  homeRel,
  insertPathText,
  masksAllow,
  matchQuery,
  matchTl,
  mruBump,
  mruMatchEntries,
  mruMerge,
  mruPin,
  nativeTabContext,
  rankPathEntries,
  readSpan,
  spanState,
  splitPathQuery,
  subseqMasks,
  walkTreeAsync,
} from "./shared.js"

// Breadcrumb trail (pinned-sessions idiom).
const LOG = join(tmpdir(), "opencode", "pathpick.log")
function dbg(stage, detail) {
  try {
    mkdirSync(dirname(LOG), { recursive: true })
    appendFileSync(LOG, `${new Date().toISOString()} ${stage}${detail ? " " + JSON.stringify(detail) : ""}\n`)
  } catch {}
}

function safe(fn) {
  try {
    return fn()
  } catch {
    return undefined
  }
}

// ---- prompt editor access (killring's proven surface) ----------------------
// isEditor — duck-type the EditBufferRenderable surface we drive.  The plugin
// never imports @opentui/core: it calls methods on whatever the renderer
// hands us, so a core version skew degrades to "not an editor" instead of a
// crash.
function isEditor(candidate) {
  return (
    !!candidate &&
    typeof safe(() => candidate.plainText) === "string" &&
    typeof candidate.insertText === "function" &&
    typeof candidate.deleteToLineEnd === "function" &&
    typeof candidate.deleteCharBackward === "function"
  )
}

// resolveEditor(context) — the focused editor, or null.  Primary path is
// `renderer.currentFocusedEditor`; the fallbacks exist because the binary
// bundles its own @opentui/core and the exact surface shifts between
// versions.
function resolveEditor(context) {
  const renderer = safe(() => context.renderer)
  if (!renderer) return null
  const direct = safe(() => renderer.currentFocusedEditor)
  if (isEditor(direct)) return direct
  const focused = safe(() => renderer.currentFocusedRenderable)
  if (isEditor(focused)) return focused
  // Last resort: walk the renderable tree for a focused editor.
  const seen = new Set()
  const walk = (node) => {
    if (!node || seen.has(node)) return null
    seen.add(node)
    if (safe(() => node.focused) && isEditor(node)) return node
    const kids = node.children ?? node._childrenInZIndexOrder ?? node._childrenInLayoutOrder ?? []
    for (const kid of kids) {
      const hit = walk(kid)
      if (hit) return hit
    }
    return null
  }
  return walk(safe(() => renderer.root))
}

export default Plugin.define({
  id: "pathpick",
  async setup(context) {
    dbg("setup.enter")
    if (context.options?.enabled === false) return
    const cleanups = []

    const opts = {
      maxResults: MAX_RESULTS_DEFAULT,
      showHidden: false,
      ...WALK_DEFAULTS,
      ...(context.options ?? {}),
    }
    const home = homedir()
    dbg("setup.opts", opts)

    const toast = (message, variant = "info", duration = 2200) =>
      safe(() => context.ui.toast.show({ title: "pathpick", message, variant, duration }))

    // ---- most-recently-used memory (2026-10-21) ----------------------------
    // The native @ popup pins files attached in SENT prompts to the top of its
    // results, across sessions (probed 2026-10-21).  pathpick keeps the same
    // memory explicitly: every Enter-inserted or Tab-adopted path is bumped
    // into a small JSON that survives restarts, and recents that still match
    // the query pin above the fuzzy results (shared.js mruMatchEntries/mruPin).
    // Records are ABSOLUTE paths ({path, isDir}) — display formatting is
    // render-time.
    const MRU_FILE = `${home}/.config/opencode/pathpick-mru.json`
    let mru = [] // newest first

    async function loadMru() {
      const raw = await withTimeout(
        readFile(MRU_FILE, "utf8").catch((e) => {
          dbg("mru.read", { error: String(e?.message ?? e) })
          return null
        }),
        "read",
        MRU_FILE,
        null,
      )
      let parsed = null
      try {
        parsed = JSON.parse(String(raw ?? "null"))
      } catch {
        dbg("mru.parse", { file: MRU_FILE })
      }
      const recs = (Array.isArray(parsed) ? parsed : [])
        .map((r) => (typeof r === "string" ? { path: r } : r))
        .filter((r) => typeof r?.path === "string" && r.path.startsWith("/"))
        .slice(0, MRU_DEFAULT_CAP)
      // Drop vanished paths (a deleted file must not pin a phantom row) and
      // refresh isDir while we are at it.
      const kept = await Promise.all(
        recs.map(async (r) => {
          const st = await withTimeout(stat(r.path), "stat", r.path, null)
          return st ? { path: r.path, isDir: st.isDirectory(), at: Number(r.at) || 0 } : null
        }),
      )
      mru = kept.filter(Boolean)
      dbg("mru.load", { entries: mru.length })
      if (sess) recompute()
    }

    let saveChain = Promise.resolve()
    function saveMru() {
      // Merge with what is on DISK first (two TUIs share the file: a stale
      // in-memory save must not clobber the other's newer picks), then write.
      // Serialized on a promise chain; the file is tiny and writes are rare
      // (Enter/Tab only) — fire-and-forget is fine.
      saveChain = saveChain
        .then(async () => {
          const raw = await withTimeout(
            readFile(MRU_FILE, "utf8").catch(() => null),
            "read",
            MRU_FILE,
            null,
          )
          let disk = []
          try {
            const parsed = JSON.parse(String(raw ?? "null"))
            if (Array.isArray(parsed)) disk = parsed
          } catch {}
          mru = mruMerge(disk, mru)
          await withTimeout(
            mkdir(`${home}/.config/opencode`, { recursive: true }).then(() =>
              writeFile(MRU_FILE, `${JSON.stringify(mru, null, 2)}\n`),
            ),
            "write",
            MRU_FILE,
          )
        })
        .catch((e) => dbg("mru.save", { error: String(e?.message ?? e) }))
    }

    function noteMru(item) {
      if (!item || typeof item.path !== "string" || !item.path) return
      mru = mruBump(mru, { path: item.path, isDir: item.isDir === true })
      saveMru()
      dbg("mru.bump", { path: item.path })
    }

    // ---- non-blocking directory listings (2026-10-11 freeze lesson) ----------
    // The home tmp tree lives on NFS; a cold SYNCHRONOUS readdir blocked the
    // tty-owning process and swallowed keystrokes.  Every listing is async and
    // timeout-guarded; one listing per directory per TTL window keeps fast
    // typing instant.
    const LIST_TTL_MS = 400
    const NEG_TTL_MS = 3000 // failed dirs: do not retry on every keystroke
    const READ_TIMEOUT_MS = 2500
    const listCache = new Map() // dir -> { at, names, pending?, failed? }

    const TIMEOUT = Symbol("timeout")
    function withTimeout(p, op, abs, fallback = null) {
      return Promise.race([
        p,
        new Promise((res) => {
          const t = setTimeout(() => res(TIMEOUT), READ_TIMEOUT_MS)
          t.unref?.()
        }),
      ])
        .then((v) => {
          if (v === TIMEOUT) {
            dbg("fs.timeout", { op, abs })
            return fallback
          }
          return v
        })
        .catch((e) => {
          dbg("fs.err", { op, abs, error: String(e?.message ?? e) })
          return fallback
        })
    }

    function asyncReadDir(abs) {
      return withTimeout(readdir(abs, { withFileTypes: true }), "readdir", abs).then((ents) => {
        if (!Array.isArray(ents)) return null
        return Promise.all(
          ents.map(async (e) => {
            let dir = e.isDirectory()
            // A symlink dirent says nothing about its target: resolve it so a
            // symlinked DIRECTORY (~/scratch -> /mnt/data/scratch) is descended like
            // any other dir (2026-10-20 "projects/sample" bug).  Broken links stay
            // pickable files.
            if (!dir && e.isSymbolicLink()) {
              const p = `${abs}/${e.name}`
              const st = await withTimeout(stat(p), "stat", p)
              dir = st ? st.isDirectory() : false
            }
            return { name: e.name, dir }
          }),
        )
      })
    }

    // Symlink loop/dup guard: directories are deduped by their REAL path, so
    // ~/scratch/a and ~/projects/demo (same target) cannot re-walk one
    // subtree, and a link back into an ancestor cannot loop the walk.
    const realOf = (p) => withTimeout(realpath(p), "realpath", p, p)

    function listDirCached(abs) {
      const now = Date.now()
      const hit = listCache.get(abs)
      if (hit) {
        const ttl = hit.pending ? READ_TIMEOUT_MS + 500 : hit.failed ? NEG_TTL_MS : LIST_TTL_MS
        if (now - hit.at < ttl) return hit.names ?? null
      }
      const stale = hit?.names ?? null
      if (listCache.size >= 16) {
        const oldest = listCache.keys().next().value
        listCache.delete(oldest)
      }
      listCache.set(abs, { at: now, names: stale, pending: true })
      void asyncReadDir(abs).then((names) => {
        if (names) listCache.set(abs, { at: Date.now(), names })
        else listCache.set(abs, { at: Date.now(), names: null, failed: true })
      })
      return stale
    }

    // ---- fuzzy index over ~ --------------------------------------------------
    // One async BFS walk of ~ (the search root is home, per the 2026-10-20
    // redesign), built once and cached — a cold walk is many slow NFS readdirs.
    // Entries carry the ~-relative path (`rel`) and subsequence-reject masks
    // built once; matching runs on `rel` so "projects/de" finds ~/projects/demo/.
    // Prune the platform scratch directory from discovery. Shallow-first BFS
    // keeps near-home paths inside the
    // entry budget before any giant subtree (~/projects) can eat it.
    const INDEX_TTL_MS = 20 * 60 * 1000
    let fuzzyIndex = null
    let fuzzyIndexAt = 0
    let fuzzyBuilding = false

    function mkEntry(name, path, isDir = false) {
      const rel = homeRel(path, home)
      // matchTl: dirs carry a trailing "/" so "projects/reports/" finds the
      // directory itself, not only what is inside it (2026-10-21).
      const tl = matchTl(rel, isDir === true)
      return { name, path, rel, isDir: isDir === true, tl, ...subseqMasks(tl) }
    }

    function ensureIndex() {
      const now = Date.now()
      if (fuzzyBuilding) return
      if (fuzzyIndex && now - fuzzyIndexAt < INDEX_TTL_MS) return
      fuzzyBuilding = true
      const cwd = safe(() => process.cwd()) || home
      dbg("walk.start", { home, cwd, maxDirs: opts.maxDirs, maxEntries: opts.maxEntries })
      void (async () => {
        const out = []
        try {
          // Phase 1: the session CWD subtree first (the tree the native @
          // covers) — deep and wide, so work files always get indexed.  Phase
          // 2: fair-share walk of ~ for the rest (the CWD subtree is pruned
          // there when under home; shared state dedupes real subtrees).
          const walkOpts = {
            maxDepth: opts.maxDepth,
            showHidden: opts.showHidden === true,
            skipSubstr: opts.skipDirSubstrings ?? [],
          }
          const deps = { readDir: asyncReadDir, realOf }
          const state = { seenDirs: new Set(), seenReal: new Set() }
          const inHome = cwd === home || cwd.startsWith(`${home}/`)
          const A = await walkTreeAsync(
            deps,
            cwd,
            {
              ...walkOpts,
              maxDirs: Math.floor(opts.maxDirs * 0.6),
              maxEntries: Math.floor(opts.maxEntries * 0.6),
              skipPaths: new Set([tmpdir()]),
            },
            state,
          )
          for (const e of A.items) out.push(mkEntry(e.name, e.path, e.isDir))
          const skipPaths = new Set([tmpdir()])
          if (inHome && cwd !== home) {
            skipPaths.add(cwd)
            out.push(mkEntry(cwd.slice(cwd.lastIndexOf("/") + 1), cwd, true))
          }
          const B = await walkTreeAsync(
            deps,
            home,
            {
              ...walkOpts,
              maxDirs: opts.maxDirs - A.dirs,
              maxEntries: opts.maxEntries - A.entries,
              skipPaths,
            },
            state,
          )
          for (const e of B.items) out.push(mkEntry(e.name, e.path, e.isDir))
          dbg("walk.done", {
            a: { dirs: A.dirs, entries: A.entries, hitMax: A.hitMaxDirs || A.hitMaxEntries },
            b: { dirs: B.dirs, entries: B.entries, hitMax: B.hitMaxDirs || B.hitMaxEntries },
          })
        } catch (e) {
          dbg("walk.err", { error: String(e?.message ?? e) })
          // keep whatever was collected
        }
        fuzzyIndex = out
        fuzzyIndexAt = Date.now()
        fuzzyBuilding = false
        if (sess) recompute() // fresh index while the list is open
        dbg("index.built", { entries: fuzzyIndex.length })
      })()
    }

    // ---- direct path completion (2026-10-21) ------------------------------
    // Path-shaped queries ("projects/sample/reports", "src/sh/lo") resolve against the
    // real filesystem — split at the last slash, list the directory part,
    // match the fragment against its children (the native @ idiom).  Exact
    // and complete at ANY depth, independent of the bounded fuzzy walk; the
    // walk's fuzzy matches merge in after for name-shaped queries.
    const DIRECT_TTL_MS = 1500
    const directQueryCache = new Map() // query -> { at, items, pending }
    const directDirCache = new Map() // abs dir -> { at, list, failed, promise }

    function directDirList(abs) {
      const now = Date.now()
      const hit = directDirCache.get(abs)
      if (hit?.promise) return hit.promise
      if (hit && now - hit.at < (hit.failed ? NEG_TTL_MS : LIST_TTL_MS)) {
        return Promise.resolve(hit.list ?? null)
      }
      if (directDirCache.size >= 32) directDirCache.delete(directDirCache.keys().next().value)
      const entry = { at: now, list: hit?.list ?? null, failed: hit?.failed === true }
      entry.promise = asyncReadDir(abs).then((list) => {
        const ok = Array.isArray(list)
        directDirCache.set(abs, { at: Date.now(), list: ok ? list : null, failed: !ok })
        return ok ? list : null
      })
      directDirCache.set(abs, entry)
      return entry.promise
    }

    function resolveDirAbses(dirPart) {
      // A bare dirPart resolves against the session CWD first (displayPath
      // prints cwd-relative text after a Tab-adopt), then ~; "~/…"/"/…"
      // resolve as themselves.
      if (dirPart === "") return [home]
      if (/^[~/]/.test(dirPart)) return [expandUserPath(dirPart, home)]
      return [`${process.cwd()}/${dirPart}`, `${home}/${dirPart}`]
    }

    function kidEntry(dirAbs, ent) {
      const tl = matchTl(ent.name, ent.dir === true)
      return {
        name: ent.name,
        path: `${dirAbs}/${ent.name}`,
        isDir: ent.dir === true,
        tl,
        ...subseqMasks(tl),
      }
    }

    async function resolveDirect(query) {
      const { dirPart, frag } = splitPathQuery(query)
      let list = null
      let dirAbs = null
      for (const cand of resolveDirAbses(dirPart)) {
        const l = await directDirList(cand)
        if (Array.isArray(l)) {
          list = l
          dirAbs = cand
          break
        }
      }
      if (!Array.isArray(list)) return []
      const rankable = []
      for (const ent of list) {
        if (!ent.name || (ent.name.startsWith(".") && !opts.showHidden)) continue
        rankable.push(kidEntry(dirAbs, ent))
      }
      let items = rankPathEntries(rankable, frag.toLowerCase(), opts.maxResults)
      if (frag === "") {
        // Browsing into a directory: the directory being typed is the pick.
        items = [{ name: dirAbs.split("/").pop() || dirAbs, path: dirAbs, isDir: true }, ...items]
      } else if (items[0]?.isDir === true && items[0].name.toLowerCase() === frag.toLowerCase()) {
        // Exact directory hit: surface its children as ready completions.
        const kids = await directDirList(items[0].path)
        if (Array.isArray(kids)) {
          const kr = []
          for (const ent of kids) {
            if (!ent.name || (ent.name.startsWith(".") && !opts.showHidden)) continue
            kr.push(kidEntry(items[0].path, ent))
          }
          items = [items[0], ...rankPathEntries(kr, "", 8)]
        }
      }
      dbg("direct", {
        query,
        dirPart,
        frag,
        dirAbs,
        n: items.length,
        paths: items.slice(0, 4).map((e) => e.path),
      })
      return items
    }

    function directSearch(query) {
      const now = Date.now()
      const hit = directQueryCache.get(query)
      if (hit?.pending) return hit.items
      if (hit && now - hit.at < DIRECT_TTL_MS) return hit.items
      const items = hit?.items ?? []
      directQueryCache.set(query, { at: now, items, pending: true })
      void resolveDirect(query)
        .catch(() => [])
        .then((fresh) => {
          if (directQueryCache.size >= 64) directQueryCache.delete(directQueryCache.keys().next().value)
          directQueryCache.set(query, { at: Date.now(), items: fresh })
          if (sess) recompute() // landed after the rows rendered: refresh
        })
      return items
    }

    // Fuzzy search over ~-relative paths: cheap mask prefilter, then the DP
    // ranker (shared.js).  While the index is still building, a shallow
    // listing of ~ keeps early keystrokes productive.  Direct path hits lead
    // (exact, depth-proof), fuzzy-walk hits follow, deduped by path.
    let lastSearchSig = ""
    function search(query, limit) {
      // Enclosing backquotes are ignored for matching (matchQuery) — they are
      // the user's quote characters, not part of the path being typed.
      const ql = matchQuery(query).toLowerCase()
      // Index rels are ~-relative WITHOUT the "~/" prefix — strip it so a
      // Tab-adopted "~/projects/sample/" query still matches the indexed paths.
      const iq = ql.replace(/^~\//, "")
      let source = fuzzyIndex
      if (!source) {
        source = []
        for (const ent of listDirCached(home) ?? []) {
          if (!ent.name.startsWith(".")) {
            source.push(mkEntry(ent.name, `${home}/${ent.name}`, ent.dir === true))
          }
        }
      }
      if (iq) source = source.filter((e) => masksAllow(e, iq))
      const ranked = rankPathEntries(source, iq, limit)
      // MRU pins (2026-10-21): recents picked with Enter/Tab that still match
      // the query float above the fuzzy results in recency order (the native @
      // idiom).  The direct, exact-path tier keeps leading below.
      const withPins = mruPin(ranked, mruMatchEntries(mru, iq))
      if (!ql) return withPins.slice(0, limit)
      // The direct tier keeps the query's CASE (filesystem paths are
      // case-sensitive) but not its enclosing backquotes.
      const direct = directSearch(matchQuery(query))
      const seen = new Set()
      const merged = []
      for (const e of [...direct, ...withPins]) {
        if (seen.has(e.path)) continue
        seen.add(e.path)
        merged.push(e)
        if (merged.length >= limit) break
      }
      // Breadcrumb: only when the picture CHANGES (recompute runs every 60ms
      // while the list is empty — unconditional logging floods the log).
      const sig = `${ql}|${direct.length}|${merged.map((e) => e.path).join(",")}`
      if (sig !== lastSearchSig) {
        lastSearchSig = sig
        dbg("search", {
          query: ql,
          directN: direct.length,
          rankedTop: ranked.slice(0, 3).map((e) => e.path),
          mergedTop: merged.slice(0, 3).map((e) => e.path),
        })
      }
      return merged
    }

    // ---- completion session --------------------------------------------------
    // The list never takes focus: the composer keeps typing, and a 60ms poll
    // re-reads the span (shared.js readSpan) so the rows track every keystroke.
    // `items`/`sel` are plain fields mirrored by the `rev` signal for render.
    let sess = null // {editor, anchor, prefix, tail, query}
    let items = []
    let sel = 0
    let pollTimer = null
    let listClaim = null
    const [rev, setRev] = createSignal(0)
    const bump = () => setRev((n) => n + 1)

    // "Thinking" signal for the UI: the background ~-index build, or a
    // filesystem lookup for the current query, is still in flight.
    function isBusy() {
      return fuzzyBuilding === true || directQueryCache.get(matchQuery(sess?.query ?? ""))?.pending === true
    }
    const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
    let spinAt = 0
    const busyNote = () =>
      `${SPIN[spinAt % SPIN.length]} ${fuzzyBuilding ? "building the index of ~" : "checking the filesystem"}…`

    function recompute() {
      items = search(sess?.query ?? "", opts.maxResults)
      sel = 0
      bump()
    }

    function startPoll() {
      stopPoll()
      pollTimer = setInterval(() => {
        if (!sess) return stopPoll()
        const text = safe(() => sess.editor.plainText)
        const caret = safe(() => sess.editor.cursorOffset)
        if (typeof text !== "string" || typeof caret !== "number") return
        const r = readSpan(sess, text, caret)
        if (!r.ok) {
          dbg("span.broken")
          closeKeepText()
          return
        }
        if (r.ok && (r.query !== sess.query || items.length === 0)) {
          // Also recompute while empty: the index and the shallow fallback
          // listing land asynchronously after the first keystrokes.
          sess.query = r.query
          recompute()
        }
        if (isBusy()) {
          // Animate the spinner and repaint the right-end busy marker.
          spinAt = (spinAt + 1) % SPIN.length
          bump()
        }
        // Repaint once the panel's measured width settles (rows are sized by
        // hand to it) and whenever the layout/terminal resizes.
        const w = panelW()
        if (w !== lastPanelW) {
          dbg("panel.width", { w })
          lastPanelW = w
          bump()
        }
      }, 60)
      pollTimer.unref?.()
    }

    function stopPoll() {
      if (pollTimer) clearInterval(pollTimer)
      pollTimer = null
    }

    // The popup renders where the native @ popup floats (session.composer.top).
    // On the home screen no such slot exists (probed 2026-10-20), so a claim
    // is registered transiently REPLACING prompt.footer — the only full-width
    // anchor there — and disposed on close so the footer returns.
    function showList() {
      hideList()
      const route = safe(() => context.ui.router.current?.())
      const anchor = route?.type === "session" ? { append: "session.composer.top" } : { replace: "prompt.footer" }
      try {
        listClaim = context.ui.slot({ ...anchor, render: () => h(List, {}) })
      } catch (e) {
        dbg("slot.err", { error: String(e?.message ?? e) })
      }
    }

    function hideList() {
      const off = listClaim
      listClaim = null
      if (typeof off === "function") safe(off)
    }

    // The claim region's real width (the prompt column: the full composer
    // width in session view, narrower when a sidebar shows).  Measured from
    // the mounted panel renderable (timeline plugin idiom: a ref'd node
    // exposes its laid-out .width) and only guessed at before the first
    // layout lands — every row string is hand-sized to it because text
    // frames self-truncate with an ugly "..." when they overflow.
    let listNode = null
    let lastPanelW = 0
    function panelW() {
      const w = safe(() => listNode?.width)
      if (Number.isFinite(w) && w > 20) return w
      return Math.max(24, (safe(() => context.renderer.width) ?? 80) - 8)
    }

    // Rows: 8-wide window over the matches (full paths, ~-style).  With
    // nothing to show one synthetic row carries the message instead; the
    // status footer carries the hints and, at its right end, the
    // "searching…" marker (animated by the 60ms poll via bump()).
    const ROW_WINDOW = 8
    function visibleItems() {
      rev()
      if (!items.length) return [{ item: null, idx: -1 }]
      const start = Math.max(0, Math.min(sel - 3, Math.max(0, items.length - ROW_WINDOW)))
      const out = []
      for (let i = start; i < Math.min(items.length, start + ROW_WINDOW); i++) out.push({ item: items[i], idx: i })
      return out
    }

    // Plain fixed lines (never wrap or grow), theme colors as GETTERS (plain
    // function-valued props pass through unevaluated on this runtime).
    const txt = { height: 1, wrapMode: "none", truncate: true, flexShrink: 0 }
    // Theme colors arrive as strings, [r,g,b] arrays, typed-array-backed
    // buffers or {r,g,b} channel objects (floats 0-1 or bytes 0-255) —
    // normalize every shape to a hex string.
    const css = (c) => {
      if (typeof c === "string") return c
      const src = c?.buffer ?? c
      let v = null
      if (Array.isArray(src) || ArrayBuffer.isView(src)) v = [src[0], src[1], src[2]]
      else if (src && typeof src === "object" && typeof src.r === "number") v = [src.r, src.g, src.b]
      if (!v || v.some((x) => typeof x !== "number" || !Number.isFinite(x))) return undefined
      const scale = v.every((x) => x <= 1) ? 255 : 1
      const ch = (x) => Math.max(0, Math.min(255, Math.round(x * scale))).toString(16).padStart(2, "0")
      return `#${ch(v[0])}${ch(v[1])}${ch(v[2])}`
    }
    // Themed palette — the tokens the native @ popup is built from (probe
    // 2026-10-21: body #1e1e1e = background.raised.high; the selected row is
    // an inverted accent chip #ec5b2b = background.action.primary.focused
    // carrying text.action.primary.focused on top).  Fallbacks = that probe.
    const col = (getter, fallback) => css(safe(getter)) ?? fallback
    // The vivid accent = the action chip color (probe 2026-10-21: #ec5b2b;
    // hue.accent[200] is a PALE ramp step in this theme and reads as plain
    // text, so the chip token is the reliable accent source).
    const accent = () => col(() => context.theme?.background?.action?.primary?.focused, "#ec5b2b")
    const muted = () => col(() => context.theme?.text?.muted, "#808080")
    const base = () => col(() => context.theme?.text?.base, "#eeeeee")
    const onAccent = () => col(() => context.theme?.text?.action?.primary?.focused, "#0a0a0a")
    const selBg = () => accent()
    const bodyBg = () => col(() => context.theme?.background?.raised?.high, "#1e1e1e")
    // scheduler/msg-summary idiom: box backgroundColor as a function prop;
    // text style records must ALWAYS carry both fg and bg — the record
    // patches per key and an omitted bg sticks.
    const colorText = (f, children, bg) =>
      h("text", {
        ...txt,
        get fg() {
          return f()
        },
        get style() {
          return { fg: f(), bg: (bg ?? bodyBg)() }
        },
        children,
      })

    // NOTE (platform constraint, proven from the 2.0.22 binary): the bundled
    // @opentui/solid `jsx(type, props)` IGNORES a 3rd argument — children MUST
    // ride in `props.children`; `h(For, {each}, mapFn)` crashes mapArray.
    // `each` must be a getter (mapArray reads it through its thunk).
    //
    // The panel mimics the native @ popup (probe 2026-10-21): a themed body
    // box that fills the claim width edge to edge, one full-width row per
    // match, and the selection as an INVERTED accent chip spanning the row.
    const List = () =>
      h("box", {
        flexDirection: "column",
        width: "100%",
        ref: (r) => {
          if (r) listNode = r
        },
        get backgroundColor() {
          rev()
          return bodyBg()
        },
        children: [
          h(For, {
            get each() {
              return visibleItems()
            },
            children: (row) =>
              h("box", {
                width: "100%",
                get backgroundColor() {
                  rev()
                  return row.item && row.idx === sel ? selBg() : bodyBg()
                },
                children: colorText(
                  () => (!row.item ? muted() : row.idx === sel ? onAccent() : row.item.isDir ? accent() : base()),
                  () => {
                    rev()
                    const w = panelW()
                    // Box backgrounds hug their content on this runtime — the
                    // row's colored band IS the padded text's style.bg, so
                    // every row string is padded to the full panel width.
                    const pad = (s) => s + " ".repeat(Math.max(0, w - s.length))
                    if (!row.item) {
                      const q = matchQuery(sess?.query ?? "")
                      return pad(` ${q ? `no matches for “${q}”` : "type to search under ~"}`)
                    }
                    const p = `${displayPath(row.item.path, process.cwd(), home)}${row.item.isDir ? "/" : ""}`
                    return pad(` ${clipPathMiddle(p, Math.max(4, w - 2))}`)
                  },
                  () => (row.item && row.idx === sel ? selBg() : bodyBg()),
                ),
              }),
          }),
          // Status footer: one line — the key hints on the left, and while a
          // lookup is in flight a quiet "searching…" mention at the RIGHT
          // END (text only, no chip or color block).  Strings are sized by
          // hand (clipText + space padding) to the measured panel width.
          h("box", {
            width: "100%",
            flexDirection: "row",
            children: [
              h("text", {
                ...txt,
                flexGrow: 0,
                flexShrink: 1,
                get style() {
                  return { fg: muted(), bg: bodyBg() }
                },
                get children() {
                  rev()
                  const esc = sess?.orig ? "restores the string" : "closes"
                  const hints = `tab adopts · enter inserts · esc ${esc}`
                  const left = items.length
                    ? `  ${items.length} match${items.length === 1 ? "" : "es"} · ${hints}`
                    : `  ${hints}`
                  const right = isBusy() ? busyNote() : ""
                  // Always pad to the panel width (the band IS the text bg);
                  // while busy the hints give way to the right-end marker.
                  const shown = right ? clipText(left, Math.max(4, panelW() - right.length - 2), "end") : left
                  return shown + " ".repeat(Math.max(2, panelW() - shown.length - right.length))
                },
              }),
              h("text", {
                ...txt,
                flexGrow: 0,
                flexShrink: 0,
                get style() {
                  rev()
                  return { fg: isBusy() ? accent() : muted(), bg: bodyBg() }
                },
                get children() {
                  rev()
                  return isBusy() ? busyNote() : ""
                },
              }),
            ],
          }),
        ],
      })

    // ---- open / accept / dismiss ---------------------------------------------
    // Invoked at the end of or inside a string, the picker adopts that string
    // as its starting query (the span covers it, Esc restores it).  `seed`
    // pre-fills the query explicitly (the /f command's raw input) — it is
    // typed into the span so the span stays authoritative.
    function open(seed) {
      if (sess) return
      const editor = resolveEditor(context)
      if (!editor) {
        toast("Focus the prompt first", "error", 2200)
        return
      }
      const text = safe(() => editor.plainText)
      const caret = safe(() => editor.cursorOffset)
      if (typeof text !== "string" || typeof caret !== "number") {
        toast("No prompt editor", "error", 2200)
        return
      }
      const st = spanState(text, caret)
      sess = { editor, ...st, query: st.orig }
      if (typeof seed === "string" && seed) {
        try {
          if (st.orig.length) {
            editor.setSelection(st.anchor, st.anchor + st.orig.length)
            editor.deleteSelection()
            editor.cursorOffset = st.anchor
          }
          editor.insertText(seed)
          sess.query = seed
        } catch (e) {
          dbg("seed.err", { error: String(e?.message ?? e) })
        }
      }
      ensureIndex()
      recompute()
      showList()
      startPoll()
      dbg("open", { anchor: sess.anchor, query: sess.query })
    }

    function closeKeepText() {
      sess = null
      items = []
      sel = 0
      stopPoll()
      hideList()
      bump()
    }

    // Accept: replace the span (the string being completed) with the picked
    // path WRAPPED IN BACKQUOTES (user choice 2026-10-22 — every Enter-inserted
    // path reads as code in the prompt), typed at the caret as if by hand
    // (killring's setSelection/deleteSelection/insertText).
    function accept() {
      const s = sess
      if (!s) return
      const item = items[Math.min(sel, items.length - 1)]
      if (!item) {
        dismiss()
        return
      }
      const text = insertPathText(item.path, process.cwd(), home)
      closeKeepText()
      try {
        if (s.query.length) {
          s.editor.setSelection(s.anchor, s.anchor + s.query.length)
          if (!s.editor.deleteSelection()) throw new Error("deleteSelection refused")
        }
        s.editor.cursorOffset = s.anchor
        s.editor.insertText(text)
      } catch (e) {
        toast(`Insert failed: ${String(e?.message ?? e)}`, "error", 3000)
        return
      }
      noteMru(item)
      dbg("accept", { text })
    }

    // Dismiss (Esc): close and restore the span to EXACTLY the text that was
    // there when the picker opened — the original string, or nothing.
    function dismiss() {
      const s = sess
      closeKeepText()
      if (!s) return
      try {
        if (s.query.length) {
          s.editor.setSelection(s.anchor, s.anchor + s.query.length)
          s.editor.deleteSelection()
        }
        if (s.orig) {
          s.editor.cursorOffset = s.anchor
          s.editor.insertText(s.orig)
        }
        if (s.query.length || s.orig) s.editor.cursorOffset = s.anchor + s.orig.length
      } catch (e) {
        dbg("dismiss.err", { error: String(e?.message ?? e) })
      }
    }

    // Tab-adopt: fold the selected row INTO the query span and KEEP the
    // session open — directories get a trailing "/" so typing continues into
    // them (deeper completion keeps working).  Enter inserts and closes; Esc
    // restores the original string and closes.
    function adopt() {
      const s = sess
      if (!s) return
      const item = items[Math.min(sel, items.length - 1)]
      if (!item) return
      const text = `${displayPath(item.path, process.cwd(), home)}${item.isDir ? "/" : ""}`
      try {
        if (s.query.length) {
          s.editor.setSelection(s.anchor, s.anchor + s.query.length)
          if (!s.editor.deleteSelection()) throw new Error("deleteSelection refused")
        }
        s.editor.cursorOffset = s.anchor
        s.editor.insertText(text)
        s.editor.cursorOffset = s.anchor + text.length
        s.query = text
        recompute()
      } catch (e) {
        dbg("adopt.err", { error: String(e?.message ?? e) })
        return
      }
      noteMru(item)
      dbg("adopt", { text })
    }

    function move(delta) {
      if (!items.length) return
      sel = (sel + delta + items.length) % items.length
      bump()
    }

    // Enter: insert the pick; with nothing typed/matched it dismisses and
    // RETURNS FALSE so Enter keeps its submit meaning.
    function onReturn() {
      if (!sess) return false
      if (!items.length) {
        dismiss()
        return false
      }
      accept()
      return undefined
    }

    // <leader>i (Ctrl+X then i; leader = ctrl+x per the V2 keybinds doc): the
    // context-sensitive trigger — open when closed, adopt when open.  The
    // 2026-10-21 rebind from ctrl+i/tab: those are one byte (0x09), which also
    // shadowed native Tab completion and `session.tab.history.forward`.
    function onTrigger(input) {
      if (sess) {
        adopt()
        return undefined
      }
      const editor = resolveEditor(context)
      const text = safe(() => editor?.plainText)
      const caret = safe(() => editor?.cursorOffset)
      // Never disturb the native @ (user requirement 2026-10-20).
      if (typeof text === "string" && typeof caret === "number" && nativeTabContext(text, caret)) return false
      open(typeof input === "string" ? input : undefined)
      return undefined
    }

    // Tab adopts the highlighted row while the list is open (the browse-deeper
    // chain); when closed it is FULLY native again — prompt.autocomplete.
    // complete and friends see it untouched — except inside native trigger
    // tokens either way, which always bubble ("don't change the native @").
    function onTab() {
      if (!sess) return false
      const text = safe(() => sess.editor.plainText) ?? ""
      const caret = safe(() => sess.editor.cursorOffset) ?? 0
      if (nativeTabContext(text, caret)) return false
      adopt()
      return undefined
    }

    // Commands register their keymap layer from a mounted component (layers
    // resolve the Keymap through Solid context — mcp-toggle/msg-summary idiom).
    cleanups.push(
      context.ui.slot({
        append: "app",
        render: () => {
          context.keymap.layer(() => ({
            mode: "global",
            priority: 100,
            commands: [
              {
                id: "pathpick.open",
                title: "Insert path (fuzzy search under ~)",
                group: "Path Pick",
                palette: true,
                bind: "<leader>i",
                slash: { name: "f", aliases: ["at", "pathpick"] },
                run: (input) => onTrigger(input),
              },
              { title: "pathpick: adopt match (stay open)", bind: "tab", run: () => onTab() },
              {
                title: "pathpick: insert path",
                bind: "return",
                enabled: () => (rev(), sess != null),
                run: () => onReturn(),
              },
              {
                title: "pathpick: next match",
                bind: "down",
                enabled: () => (rev(), sess != null),
                run: () => move(1),
              },
              {
                title: "pathpick: previous match",
                bind: "up",
                enabled: () => (rev(), sess != null),
                run: () => move(-1),
              },
              {
                title: "pathpick: close",
                bind: "escape",
                enabled: () => (rev(), sess != null),
                run: () => dismiss(),
              },
            ],
          }))
          return null
        },
      }),
    )

    void loadMru() // late call: `sess` is initialized by now
    // One-shot palette breadcrumb: the exact shapes css() normalizes.
    dbg("theme.probe", {
      accentCss: css(safe(() => context.theme?.background?.action?.primary?.focused)),
      hueAccent200: safe(() => JSON.stringify(safe(() => context.theme?.hue?.accent?.[200]))),
      onAccentCss: css(safe(() => context.theme?.text?.action?.primary?.focused)),
      bodyCss: css(safe(() => context.theme?.background?.raised?.high)),
      baseCss: css(safe(() => context.theme?.text?.base)),
      mutedCss: css(safe(() => context.theme?.text?.muted)),
    })
    dbg("setup.ok")
    return () => {
      closeKeepText()
      for (const fn of cleanups) {
        try {
          if (typeof fn === "function") fn()
        } catch {}
      }
    }
  },
})
