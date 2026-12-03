// pathpick/shared.js — the pure core of the pathpick plugin
// (src/app/plugins/pathpick): @-style inline path completion rooted at
// `~` (redesigned 2026-10-20 from scratch at the user's request: no menu, no
// attachment queue — the picker behaves like the native `@` popup but searches
// under ~/ instead of the CWD and inserts the path as text; since 2026-10-22
// the Enter insertion is wrapped in backquotes, see insertPathText).
//
// Everything here is pure JS (node builtins only, no fs — directory access is
// injected into walkNames so tests can fake it).  The TUI half (tui.js) and
// the unit tests import it.

// ---- knobs (options.json / ctx.options override these) ---------------------
export const MAX_RESULTS_DEFAULT = 50
export const WALK_DEFAULTS = { maxDepth: 8, maxDirs: 2500, maxEntries: 30000 }

// Directory names the fuzzy walk never descends into.
export const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".cache",
  ".npm",
  ".nvm",
  ".cargo",
  ".rustup",
  ".venv",
  "venv",
  ".tox",
  "__pycache__",
  ".Trash",
  ".local",
])

// ---- path formatting -------------------------------------------------------

/** Expand a leading `~` / `~/...` against `home`; anything else is untouched. */
export function expandUserPath(input, home) {
  const s = String(input ?? "")
  if (s === "~") return String(home ?? "")
  if (s.startsWith("~/")) return String(home ?? "") + s.slice(1)
  return s
}

/**
 * Format an absolute path for insertion into the prompt, the way hand-typing
 * looks (user choice 2026-10-20): cwd-relative inside the working directory
 * ("src/app/x.js"), else `~`-relative under home ("~/projects/demo"), else
 * absolute ("/data/x").  cwd itself -> ".", home itself -> "~".  A sibling of
 * cwd that merely shares its text prefix is NOT cwd-relative.
 */
export function displayPath(abs, cwd, home) {
  const s = String(abs ?? "")
  const c = String(cwd ?? "").replace(/\/+$/, "")
  const h = String(home ?? "").replace(/\/+$/, "")
  if (c && s === c) return "."
  if (c && s.startsWith(`${c}/`)) return s.slice(c.length + 1)
  if (h && s === h) return "~"
  if (h && s.startsWith(`${h}/`)) return `~${s.slice(h.length)}`
  return s
}

/**
 * Format `abs` for the FINAL (Enter) insertion: displayPath wrapped in
 * backquotes (user choice 2026-10-22) so the path reads as code in the prompt.
 * Tab-adopt stays bare on purpose — it is a live query fragment, and the Enter
 * insertion replaces the whole span with this backquoted text anyway.  A
 * backquote is NOT a span-break char (spanState/TOKEN_BREAK), so a backquote
 * the user typed before the query belongs to the span and is replaced by this
 * one — no doubling.
 */
export function insertPathText(abs, cwd, home) {
  return `\`${displayPath(abs, cwd, home)}\``
}

/**
 * The path of `abs` relative to `home` ("projects/demo/x.txt") — the string fuzzy
 * matching runs on, so "projects/de" finds ~/projects/demo/.  Paths outside home come back
 * absolute.  home itself -> "".
 */
export function homeRel(abs, home) {
  const s = String(abs ?? "")
  const h = String(home ?? "").replace(/\/+$/, "")
  if (h && s === h) return ""
  if (h && s.startsWith(`${h}/`)) return s.slice(h.length + 1)
  return s
}

/**
 * The string fuzzy matching runs on for an entry (`tl`): the home-relative
 * path, lowercased, with a trailing "/" for DIRECTORIES (2026-10-21).  That
 * slash is what makes a slash-terminated query ("projects/reports/") find the
 * directory ITSELF ("projects/sample/reports/") and not only paths inside it — and it
 * keeps lookalike files ("projects/reports-notes.md") out of slash queries, since
 * "/" in a query then requires a real directory boundary.
 */
export function matchTl(rel, isDir) {
  const s = String(rel ?? "")
  return (isDir === true ? `${s}/` : s).toLowerCase()
}

/**
 * Clip `text` to `max` display chars with "…".  keep = "end" (default) drops
 * the front (good for paths — the filename stays visible); keep = "start"
 * drops the tail (good for names).
 */
export function clipText(text, max, keep = "end") {
  const s = String(text ?? "")
  if (s.length <= max) return s
  return keep === "start" ? `${s.slice(0, max - 1)}…` : `…${s.slice(s.length - max + 1)}`
}

/**
 * Middle-clip `text` (typically a path) to `max` display chars: keep the head
 * and tail, join with "…".  Cut points snap to "/" boundaries when possible so
 * partial segments are avoided.  Returns the string unchanged if it fits.
 */
export function clipPathMiddle(text, max) {
  const s = String(text ?? "")
  if (s.length <= max) return s
  const ELL = "…"
  if (max < ELL.length + 2) return s.slice(0, Math.max(0, max))

  const avail = max - ELL.length
  const h0 = Math.floor(avail * 0.35)
  const t0 = avail - h0

  // Head: extend to next "/" (inclusive) if within +8
  let hEnd = h0
  const ns = s.indexOf("/", h0)
  if (ns !== -1 && ns - h0 <= 8) hEnd = ns + 1

  // Tail: snap start to previous "/" if within -8; else next "/" if within +8
  let tStart = s.length - t0
  const ps = s.lastIndexOf("/", tStart - 1)
  const fs = s.indexOf("/", tStart)
  if (ps !== -1 && ps >= hEnd && tStart - ps <= 8) {
    tStart = ps
  } else if (fs !== -1 && fs > hEnd && fs - tStart <= 8) {
    tStart = fs
  }

  // If snapping caused overflow, revert to raw split (with a small tail nudge)
  if (hEnd + ELL.length + (s.length - tStart) > max) {
    hEnd = h0
    tStart = s.length - t0
    const fs2 = s.indexOf("/", tStart)
    if (fs2 !== -1 && fs2 > hEnd && fs2 - tStart <= 3 && hEnd + ELL.length + (s.length - fs2) <= max) {
      tStart = fs2
    }
  }

  // Safety: no overlap
  if (hEnd >= tStart) {
    hEnd = Math.floor(s.length / 2)
    tStart = hEnd + 1
    if (hEnd >= tStart) return s.slice(0, Math.max(0, max))
  }

  return s.slice(0, hEnd) + ELL + s.slice(tStart)
}

// ---- the inline query span -------------------------------------------------
//
// The completion session owns a span of composer text: the string around the
// trigger caret (`anchor` .. span end).  Invoked at the end of or inside a
// string, the span IS that string and starts as the query (2026-10-21);
// invoked at a blank spot the span starts empty at the caret.  `orig` is the
// span's text at open — Esc restores exactly that — and `suffix` is the text
// after the span, which must stay intact.  Any edit or cursor move outside the
// span invalidates it (the popup closes, the text stays).

const TOKEN_BREAK = /[\s"'()[\]{}]/ // what delimits a "string" around the caret

/** Snapshot the span state around the current caret. */
export function spanState(text, caret) {
  const t = String(text ?? "")
  const c = Math.max(0, Math.min(caret ?? t.length, t.length))
  let start = c
  while (start > 0 && !TOKEN_BREAK.test(t[start - 1])) start--
  let end = c
  while (end < t.length && !TOKEN_BREAK.test(t[end])) end++
  // Seed with the string only when the caret sits at its end or inside it —
  // at its start the caret is between words, not in one.
  const seeded = start < c
  const anchor = seeded ? start : c
  const spanEnd = seeded ? end : c
  return {
    anchor,
    prefix: t.slice(0, anchor),
    suffix: t.slice(spanEnd),
    orig: t.slice(anchor, spanEnd),
  }
}

/**
 * Re-read the span for the current text/caret: {ok: true, query} while the
 * user is still typing inside it, {ok: false} once they edit or move outside.
 * The query is the WHOLE span (the string being completed, even with the
 * caret mid-string).  A newline in the query also invalidates (it is a new
 * prompt line, not a path).
 */
export function readSpan(state, text, caret) {
  const t = String(text ?? "")
  const c = Math.max(0, Math.min(caret ?? t.length, t.length))
  const anchor = state?.anchor ?? -1
  const suffix = String(state?.suffix ?? "")
  if (typeof state?.prefix !== "string" || !t.startsWith(state.prefix)) return { ok: false }
  if (!t.endsWith(suffix)) return { ok: false }
  const spanEnd = t.length - suffix.length
  if (spanEnd < anchor || c < anchor || c > spanEnd) return { ok: false }
  const query = t.slice(anchor, spanEnd)
  if (query.includes("\n")) return { ok: false }
  return { ok: true, query }
}

/**
 * The query MATCHING runs on: `query` with ENCLOSED BACKQUOTES ignored (user
 * report 2026-10-22: with the caret after "`src/app/x" the span swallows
 * the backquote — it is not a TOKEN_BREAK char — and the ticky query matched
 * nothing).  The span itself keeps the backquotes: Enter's insertion REPLACES
 * them with the balanced `path`, which is exactly what the user typed it for.
 */
export function matchQuery(query) {
  return String(query ?? "").replace(/^`+/, "").replace(/`+$/, "")
}

/**
 * Should the Tab key fall through to the NATIVE prompt autocomplete?  True
 * when the caret sits in a native trigger token: an `@mention`-ish word, or a
 * first-word `/"`slash"/`:`agent` command being typed.  The plugin must never
 * disturb the native `@` (user requirement 2026-10-20), and classic terminals
 * deliver Ctrl+i as Tab — so "tab" opens pathpick only outside those contexts.
 */
export function nativeTabContext(text, caret) {
  const t = String(text ?? "")
  const c = Math.max(0, Math.min(caret ?? t.length, t.length))
  const before = t.slice(0, c)
  const token = /(^|[\s\n])([^\s\n]*)$/.exec(before)?.[2] ?? ""
  if (token.includes("@")) return true
  const line = before.slice(before.lastIndexOf("\n") + 1)
  if ((line.startsWith("/") || line.startsWith(":")) && !line.includes(" ")) return true
  return false
}

// ---- matching --------------------------------------------------------------
//
// Fast fuzzy matching ported 2026-10-11 from the companion TUI's file
// completion: a DP scorer with shared scratch arrays and O(query)
// subsequence-reject masks built once per entry.

/** -Infinity sentinel for the DP scorer's scratch arrays. */
export const FZ_NEG = -Infinity

/**
 * Fuzzy subsequence score of the LOWERCASED `q` against the LOWERCASED
 * `t`: higher is better, null for no match.  Best alignment via dynamic
 * programming (not greedy first-match, so a run like "beta" inside
 * "…/alpha-beta.mjs" scores as a full run): bonus for matching at the
 * start (8) or a segment start after / . _ - (6), +4 per character
 * immediately after the previous match, and −1 per character skipped
 * between matches (the gap before the first match is free).  `M`/`F` are
 * scratch arrays of length q.length, shared across candidates (refilled
 * per call) — zero allocation per candidate.
 */
export function fuzzyScoreDP(q, t, M, F) {
  const m = q.length, n = t.length
  if (m > n) return null
  M.fill(FZ_NEG)
  F.fill(FZ_NEG)
  let best = FZ_NEG
  for (let i = 0; i < n; i++) {
    const tc = t[i]
    const boundary = i === 0 ? 8 : (t[i - 1] === "/" || t[i - 1] === "." || t[i - 1] === "_" || t[i - 1] === "-") ? 6 : 0
    // M[j] after this position must mean "q[0..j] ended exactly at t[i]".
    // Descending j makes that safe in place: M[j-1] is still the i-1 value
    // when j reads it.  Entries that don't match here are cleared, else the
    // "+4 consecutive" term would credit matches with a gap in between.
    for (let j = m - 1; j >= 0; j--) {
      if (tc !== q[j]) { M[j] = FZ_NEG; continue }
      if (j > 0) {
        const prev = M[j - 1] + 4 > F[j - 1] - (i - 1) ? M[j - 1] + 4 : F[j - 1] - (i - 1)
        if (prev === FZ_NEG) { M[j] = FZ_NEG; continue }
        M[j] = boundary + prev
      } else {
        M[j] = boundary
      }
      if (j === m - 1 && M[j] > best) best = M[j]
    }
    for (let j = 0; j < m; j++) {
      if (M[j] !== FZ_NEG && M[j] + i > F[j]) F[j] = M[j] + i
    }
  }
  return best === FZ_NEG ? null : best
}

/**
 * Subsequence prefilter masks for one lowercased string: `present` (26-bit
 * a-z presence) and `follow[c]` (mask of chars appearing after at least
 * one c).  A query is a subsequence only if its first char is present and
 * every consecutive pair (a,b) has bit b in follow[a] — an O(query-length)
 * reject test before any scoring.
 */
export function subseqMasks(lower) {
  const tl = String(lower ?? "")
  let present = 0
  let seen = 0
  const follow = new Array(26).fill(0)
  for (let i = tl.length - 1; i >= 0; i--) {
    const cc = tl.charCodeAt(i)
    if (cc < 97 || cc > 122) continue // a-z only
    const bit = 1 << (cc - 97)
    follow[cc - 97] |= seen
    present |= bit
    seen |= bit
  }
  return { present, follow }
}

/**
 * Could `query` (any case) be a subsequence of the string whose
 * `subseqMasks` are `masks`?  Approximate (necessary, not sufficient —
 * fuzzyScoreDP is the truth) and O(query).  Non a-z query chars disable
 * the test (returns true).
 */
export function masksAllow(masks, query) {
  const q = String(query ?? "").toLowerCase()
  if (!q) return true
  const present = (masks?.present ?? 0) | 0
  const follow = masks?.follow
  let prev = -1
  for (let i = 0; i < q.length; i++) {
    const cc = q.charCodeAt(i)
    if (cc < 97 || cc > 122) return true
    const bit = 1 << (cc - 97)
    if (prev < 0) {
      if (!(present & bit)) return false
    } else if (!((follow?.[prev] ?? 0) & bit)) return false
    prev = cc - 97
  }
  return true
}

/**
 * Rank index entries ({name, path, rel, tl, present, follow, …}) for a query
 * by their PATH (the DP runs over `tl`, the lowercased `rel` path, so "projects/de"
 * finds ~/projects/demo/).  Deduplicated by PATH (same-named files in different
 * directories all stay), sorted score desc → shorter path → path, capped at
 * `limit`.  Empty query lists the SHALLOWEST entries first (top of ~/), then
 * alphabetically.  Callers prefilter with `masksAllow` for cheap narrowing.
 */
export function rankPathEntries(entries, query, limit = MAX_RESULTS_DEFAULT) {
  const ql = String(query ?? "").toLowerCase()
  const list = []
  const seen = new Set()
  for (const e of entries ?? []) {
    if (!e || typeof e.path !== "string" || seen.has(e.path)) continue
    seen.add(e.path)
    list.push(e)
  }
  const depth = (e) => (typeof e.rel === "string" ? e.rel : e.path).split("/").length
  const byPath = (a, b) => (a.rel ?? a.path).localeCompare(b.rel ?? b.path)
  if (!ql) return list.sort((a, b) => depth(a) - depth(b) || byPath(a, b)).slice(0, limit)
  const m = ql.length
  const M = new Array(m).fill(FZ_NEG)
  const F = new Array(m).fill(FZ_NEG)
  const out = []
  for (const e of list) {
    const tl = typeof e.tl === "string" ? e.tl : (e.rel ?? e.name ?? "").toLowerCase()
    const s = fuzzyScoreDP(ql, tl, M, F)
    if (s !== null) out.push({ e, s })
  }
  out.sort((a, b) => b.s - a.s || a.e.path.length - b.e.path.length || byPath(a.e, b.e))
  return out.slice(0, limit).map((x) => x.e)
}

/**
 * Split a query at the LAST slash into {dirPart, frag}
 * ("projects/sample/reports" -> dirPart "projects/sample", frag "reports"; "load_cfg" ->
 * dirPart "", frag "load_cfg"; "projects/sample/" -> frag "").  Drives direct path
 * completion: resolve dirPart under ~, match frag against its children —
 * path-shaped queries then never depend on the bounded fuzzy walk having
 * reached that subtree.
 */
export function splitPathQuery(query) {
  const q = String(query ?? "")
  const i = q.lastIndexOf("/")
  if (i < 0) return { dirPart: "", frag: q }
  return { dirPart: q.slice(0, i), frag: q.slice(i + 1) }
}

// ---- most-recently-used memory (2026-10-21) --------------------------------
//
// The native @ popup pins files attached in SENT prompts to the top of its
// results, across sessions (probed 2026-10-21); pathpick mirrors that with an
// explicit MRU of picked paths (Enter inserts, Tab adopts), persisted by
// tui.js as JSON (~/.config/opencode/pathpick-mru.json).  Recents that still
// match the query pin ABOVE the fuzzy results, in recency order.

export const MRU_DEFAULT_CAP = 20

/**
 * Newest-first pick history with `rec` ({path, isDir} or a path string) bumped
 * to the front — deduped by path and capped at `cap`.  Each record carries an
 * `at` stamp (`now`, injectable for tests) so lists from different TUIs can be
 * merged by true recency (mruMerge).  Pure: returns a fresh array.
 */
export function mruBump(list, rec, cap = MRU_DEFAULT_CAP, now = Date.now()) {
  const path = typeof rec === "string" ? rec : String(rec?.path ?? "")
  const norm = (r) =>
    typeof r === "string"
      ? { path: r, isDir: false, at: 0 }
      : { path: r.path, isDir: r?.isDir === true, at: Number(r?.at) || 0 }
  if (!path) return (list ?? []).filter((r) => r && (typeof r === "string" ? r : r.path)).map(norm)
  const at = Number.isFinite(rec?.at) ? rec.at : now
  const out = [{ path, isDir: typeof rec === "object" && rec?.isDir === true, at }]
  for (const r of list ?? []) {
    const p = typeof r === "string" ? r : r?.path
    if (typeof p === "string" && p && p !== path) out.push(norm(r))
  }
  return out.slice(0, Math.max(1, cap))
}

/**
 * Union two pick lists into one recency order: per path the FRESHEST record
 * wins (a missing `at` counts as 0), newest first, capped.  Persistence merges
 * with the on-disk file through this before writing, so two running TUIs never
 * clobber each other's picks (2026-10-21 — observed live: a stale in-memory
 * save wiped the other session's newer entries).
 */
export function mruMerge(a, b, cap = MRU_DEFAULT_CAP) {
  const best = new Map()
  for (const r of [...(a ?? []), ...(b ?? [])]) {
    const path = typeof r === "string" ? r : r?.path
    if (typeof path !== "string" || !path) continue
    const at = (typeof r === "object" && Number(r?.at)) || 0
    const isDir = typeof r === "object" && r?.isDir === true
    const cur = best.get(path)
    if (!cur || at > cur.at) best.set(path, { path, isDir, at })
  }
  return [...best.values()].sort((x, y) => y.at - x.at).slice(0, Math.max(1, cap))
}

/**
 * The MRU records that match `query` (fuzzy over their home-relative path —
 * the index's normalization: a leading "~/" is stripped), kept in RECENCY
 * order — that is the point, not score order — and expanded to full entries
 * ({name, path, rel, isDir, tl, …masks}) ready for the row renderer.  Empty
 * query matches everything.  Duplicates in the records are ignored.
 */
export function mruMatchEntries(records, query, home) {
  const q = String(query ?? "").toLowerCase().replace(/^~\//, "")
  const M = q ? new Array(q.length).fill(FZ_NEG) : null
  const F = q ? new Array(q.length).fill(FZ_NEG) : null
  const out = []
  const seen = new Set()
  for (const r of records ?? []) {
    const path = typeof r === "string" ? r : String(r?.path ?? "")
    if (!path || seen.has(path)) continue
    const rel = homeRel(path, home)
    const isDir = typeof r === "object" && r?.isDir === true
    const tl = matchTl(rel, isDir)
    const masks = subseqMasks(tl)
    if (q && (!masksAllow(masks, q) || fuzzyScoreDP(q, tl, M, F) === null)) continue
    seen.add(path)
    out.push({
      name: path.slice(path.lastIndexOf("/") + 1) || path,
      path,
      rel,
      isDir,
      tl,
      ...masks,
    })
  }
  return out
}

/**
 * Pin `pins` (already-matched entries, in recency order) ABOVE `items`,
 * dropping any items they duplicate by path; the rest keep their order.
 */
export function mruPin(items, pins) {
  const pinPaths = new Set()
  for (const p of pins ?? []) if (p?.path) pinPaths.add(p.path)
  const rest = (items ?? []).filter((e) => e && !pinPaths.has(e.path))
  return [...(pins ?? []), ...rest]
}

// ---- bounded fuzzy walk ----------------------------------------------------

/**
 * Generator form of the bounded fuzzy walk: yields {name, path, root} for
 * each FILE found across `roots`.  With opts.includeDirs it ALSO yields
 * non-skipped directories as {name, path, root, dir: true} — directories are
 * pick targets too.  opts.skipPaths (a Set of absolute paths) removes entries
 * outright: no yield, no descent.  `readDir(absDir)` must return
 * [{name, dir}] (dir: true for directories the walk may descend — including
 * symlinked directories once the caller has resolved their target type; pass
 * opts.canonical (abs -> real path) to collapse symlink loops and duplicate
 * subtrees to one walk) or throw.  Never descends into SKIP_DIRS or
 * dot-directories; caps depth/dirs/entries via opts (WALK_DEFAULTS +
 * options.json).  Draining asynchronously (yield to the event loop every few
 * dozen entries) keeps a big tree walk from blocking typing — the live
 * dialog's index builder does exactly that.
 */
export function* walkIter(readDir, roots, opts = {}) {
  const maxDepth = Number.isFinite(opts.maxDepth) ? opts.maxDepth : WALK_DEFAULTS.maxDepth
  const maxDirs = Number.isFinite(opts.maxDirs) ? opts.maxDirs : WALK_DEFAULTS.maxDirs
  const maxEntries = Number.isFinite(opts.maxEntries)
    ? opts.maxEntries
    : WALK_DEFAULTS.maxEntries
  const showHidden = opts.showHidden === true
  const includeDirs = opts.includeDirs === true
  const skipPaths = opts.skipPaths instanceof Set ? opts.skipPaths : null
  const skip = opts.skip ?? SKIP_DIRS
  const canonicalRaw = typeof opts.canonical === "function" ? opts.canonical : null
  const canonical = (p) => {
    if (!canonicalRaw) return p
    try {
      return canonicalRaw(p) ?? p
    } catch {
      return p
    }
  }
  const seenDirs = new Set()
  // Fair-share BFS: one FIFO per top-level branch, served round-robin, so a
  // single wide tree (a cache with hundreds of dirs) cannot eat the walk
  // budget before shallower paths elsewhere are seen.
  const branchQ = new Map() // branch key -> [item]
  const rot = [] // branch keys with pending items, rotation order
  const push = (item) => {
    const q = branchQ.get(item.branch)
    if (q) q.push(item)
    else {
      branchQ.set(item.branch, [item])
      rot.push(item.branch)
    }
  }
  const shiftItem = () => {
    const b = rot.shift()
    if (b === undefined) return null
    const q = branchQ.get(b)
    const item = q.shift()
    if (q.length) rot.push(b)
    else branchQ.delete(b)
    return item
  }
  for (const r of [...new Set((roots ?? []).filter((x) => typeof x === "string" && x))]) {
    const key = canonical(r)
    if (!seenDirs.has(key)) {
      seenDirs.add(key)
      push({ dir: r, root: r, depth: 0, branch: r })
    }
  }
  let dirs = 0
  let entries = 0
  let truncated = false
  for (;;) {
    if (dirs >= maxDirs || entries >= maxEntries) {
      truncated = true
      break
    }
    const cur = shiftItem()
    if (!cur) break
    const { dir, root, depth, branch } = cur
    dirs++
    let list
    try {
      list = readDir(dir)
    } catch {
      continue
    }
    if (!Array.isArray(list)) continue
    for (const ent of list) {
      if (entries >= maxEntries) {
        truncated = true
        break
      }
      const name = ent?.name
      if (typeof name !== "string" || !name) continue
      entries++
      const hidden = name.startsWith(".")
      if (hidden && !showHidden) continue
      const path = dir === "/" ? `/${name}` : `${dir}/${name}`
      if (skipPaths && skipPaths.has(path)) continue
      if (ent.dir === true) {
        // includeDirs: yield directories too (pick targets); SKIP_DIRS
        // names stay invisible either way.
        if (includeDirs && !skip.has(name)) yield { name, path, root, dir: true }
        if (depth < maxDepth && !skip.has(name) && !(hidden && !showHidden)) {
          const key = canonical(path)
          if (!seenDirs.has(key)) {
            seenDirs.add(key)
            // Top-level dirs open their own budget branch (fair share).
            push({ dir: path, root, depth: depth + 1, branch: depth === 0 ? `${root}:${name}` : branch })
          }
        }
      } else {
        yield { name, path, root }
      }
    }
  }
  return { truncated }
}

/**
 * Synchronous drain of `walkIter` (see walkIter for the walk semantics):
 * collects the files across `roots` into
 * {results: [{name, path, root}], truncated}.
 */
export function walkNames(readDir, roots, opts = {}) {
  const results = []
  const it = walkIter(readDir, roots, opts)
  for (;;) {
    const r = it.next()
    if (r.done) return { results, truncated: r.value?.truncated === true }
    results.push(r.value)
  }
}

// ---- async tree walk (the live index builder) ------------------------------
//
// The async twin of walkIter: same skip/cap/fair-share semantics (the
// rotation is across the ROOT's children, so every top-level branch advances
// one level per round and wide trees cannot starve narrow ones), plus
// symlinked-directory descent with a realpath loop guard, batched concurrent
// listings, and opts.skipSubstr (name-substring junk filter, e.g. ["cache"]).
// `state` ({seenDirs, seenReal}) may be shared across calls so several roots
// (e.g. the session cwd first, then ~) never walk one real subtree twice.
// Returns {items: [{name, path, isDir}], dirs, entries, hitMaxDirs,
// hitMaxEntries}; items are the kept entries (budget counts kept ones).
export async function walkTreeAsync(deps, root, opts = {}, state = null) {
  const { readDir, realOf } = deps
  const maxDepth = Number.isFinite(opts.maxDepth) ? opts.maxDepth : WALK_DEFAULTS.maxDepth
  const maxDirs = Number.isFinite(opts.maxDirs) ? opts.maxDirs : WALK_DEFAULTS.maxDirs
  const maxEntries = Number.isFinite(opts.maxEntries)
    ? opts.maxEntries
    : WALK_DEFAULTS.maxEntries
  const showHidden = opts.showHidden === true
  const skipPaths = opts.skipPaths instanceof Set ? opts.skipPaths : null
  const skip = opts.skip ?? SKIP_DIRS
  const skipSubstr = Array.isArray(opts.skipSubstr) ? opts.skipSubstr : []
  const isSkippedName = (name) =>
    skip.has(name) || skipSubstr.some((s) => s && name.toLowerCase().includes(String(s).toLowerCase()))
  const seenDirs = state?.seenDirs ?? new Set()
  const seenReal = state?.seenReal ?? new Set()
  const items = []
  let dirs = 0
  let entries = 0
  let hitMaxDirs = false
  let hitMaxEntries = false
  if (typeof root !== "string" || !root) return { items, dirs, entries, hitMaxDirs, hitMaxEntries }
  if (!seenDirs.has(root)) {
    seenDirs.add(root)
    seenReal.add(await realOf(root))
    // Fair-share: one FIFO per branch, served round-robin.
    const branchQ = new Map()
    const rot = []
    const push = (item) => {
      const q = branchQ.get(item.branch)
      if (q) q.push(item)
      else {
        branchQ.set(item.branch, [item])
        rot.push(item.branch)
      }
    }
    const shiftItem = () => {
      const b = rot.shift()
      if (b === undefined) return null
      const q = branchQ.get(b)
      const item = q.shift()
      if (q.length) rot.push(b)
      else branchQ.delete(b)
      return item
    }
    push({ dir: root, depth: 0, branch: root })
    const CONCURRENCY = 8
    for (;;) {
      if (dirs >= maxDirs) {
        hitMaxDirs = true
        break
      }
      if (entries >= maxEntries) {
        hitMaxEntries = true
        break
      }
      const batch = []
      while (batch.length < CONCURRENCY && dirs < maxDirs && entries < maxEntries) {
        const cur = shiftItem()
        if (!cur) break
        batch.push(cur)
        dirs++
      }
      if (!batch.length) break
      const lists = await Promise.all(batch.map((it2) => readDir(it2.dir)))
      const descend = []
      for (let i = 0; i < batch.length; i++) {
        const { dir, depth, branch } = batch[i]
        const list = lists[i]
        if (!Array.isArray(list)) continue
        for (const ent of list) {
          if (entries >= maxEntries) {
            hitMaxEntries = true
            break
          }
          const name = ent?.name
          if (typeof name !== "string" || !name) continue
          const hidden = name.startsWith(".")
          if (hidden && !showHidden) continue
          const path = dir === "/" ? `/${name}` : `${dir}/${name}`
          if (skipPaths && skipPaths.has(path)) continue
          const isDir = ent.dir === true
          if (isDir && isSkippedName(name)) continue
          entries++
          items.push({ name, path, isDir })
          if (isDir && depth < maxDepth && !seenDirs.has(path)) {
            // Top-level dirs open their own budget branch (fair share).
            descend.push({
              path,
              depth: depth + 1,
              branch: depth === 0 ? `${root}:${name}` : branch,
            })
          }
        }
      }
      const reals = await Promise.all(descend.map((d) => realOf(d.path)))
      for (let i = 0; i < descend.length; i++) {
        const { path, depth: ddep, branch: br } = descend[i]
        const key = reals[i]
        if (seenReal.has(key)) continue
        seenDirs.add(path)
        seenReal.add(key)
        push({ dir: path, depth: ddep, branch: br })
      }
    }
  }
  return { items, dirs, entries, hitMaxDirs, hitMaxEntries }
}
