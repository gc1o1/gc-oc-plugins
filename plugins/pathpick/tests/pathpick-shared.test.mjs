import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_RESULTS_DEFAULT,
  WALK_DEFAULTS,
  clipPathMiddle,
  clipText,
  displayPath,
  expandUserPath,
  insertPathText,
  fuzzyScoreDP,
  homeRel,
  masksAllow,
  matchTl,
  mruBump,
  mruMatchEntries,
  mruMerge,
  mruPin,
  nativeTabContext,
  rankPathEntries,
  readSpan,
  spanState,
  matchQuery,
  splitPathQuery,
  subseqMasks,
  walkIter,
  walkNames,
  walkTreeAsync,
} from "../shared.js";

const HOME = "/home/u";
const CWD = `${HOME}/work/project`;

test("expandUserPath expands leading ~ only", () => {
  assert.equal(expandUserPath("~", HOME), HOME);
  assert.equal(expandUserPath("~/x.txt", HOME), `${HOME}/x.txt`);
  assert.equal(expandUserPath("/abs/path", HOME), "/abs/path");
  assert.equal(expandUserPath("~user/x", HOME), "~user/x");
  assert.equal(expandUserPath("a/~/b", HOME), "a/~/b");
  assert.equal(expandUserPath("", HOME), "");
  assert.equal(expandUserPath(undefined, HOME), "");
});

test("displayPath formats like hand-typing: cwd-relative, then ~/, then absolute", () => {
  assert.equal(displayPath(`${CWD}/src/app/x.js`, CWD, HOME), "src/app/x.js");
  assert.equal(displayPath(CWD, CWD, HOME), ".");
  assert.equal(displayPath(`${HOME}/projects/demo`, CWD, HOME), "~/projects/demo");
  assert.equal(displayPath(HOME, CWD, HOME), "~");
  assert.equal(displayPath("/data/x", CWD, HOME), "/data/x");
  // A sibling sharing cwd's text prefix is NOT cwd-relative.
  assert.equal(displayPath(`${HOME}/work/projectx/f`, CWD, HOME), "~/work/projectx/f");
  // Trailing slashes on the bases do not confuse the prefix tests.
  assert.equal(displayPath(`${CWD}/f`, `${CWD}/`, `${HOME}/`), "f");
  assert.equal(displayPath("", CWD, HOME), "");
});

test("insertPathText wraps the display path in backquotes", () => {
  assert.equal(insertPathText(`${HOME}/projects/demo/x.txt`, CWD, HOME), "`~/projects/demo/x.txt`");
  assert.equal(insertPathText(`${CWD}/src/app/x.js`, CWD, HOME), "`src/app/x.js`");
  assert.equal(insertPathText("/data/x", CWD, HOME), "`/data/x`");
  assert.equal(insertPathText(CWD, CWD, HOME), "`.`");
});

test("matchQuery ignores enclosing backquotes but keeps interior text", () => {
  assert.equal(matchQuery("`src/app/index"), "src/app/index");
  assert.equal(matchQuery("src/app/index`"), "src/app/index");
  assert.equal(matchQuery("`~/projects/demo/x.txt`"), "~/projects/demo/x.txt");
  assert.equal(matchQuery("``a`b``"), "a`b");
  assert.equal(matchQuery("`"), "");
  assert.equal(matchQuery("plain/path"), "plain/path");
  assert.equal(matchQuery(""), "");
  assert.equal(matchQuery(undefined), "");
});

test("a typed leading backquote is span text but ignored for matching (2026-10-22)", () => {
  // The user's report: caret after "`src/app/plugins/pathpick/index".
  const text = "see `src/app/plugins/pathpick/index";
  const st = spanState(text, text.length);
  assert.equal(st.orig, "`src/app/plugins/pathpick/index");
  // …and the ticky span still completes, because matching strips the ticks.
  assert.equal(matchQuery(st.orig), "src/app/plugins/pathpick/index");
});

test("homeRel strips home for match scoring", () => {
  assert.equal(homeRel(`${HOME}/projects/demo/x.txt`, HOME), "projects/demo/x.txt");
  assert.equal(homeRel(HOME, HOME), "");
  assert.equal(homeRel("/data/x", HOME), "/data/x");
  assert.equal(homeRel(`${HOME}2/x`, HOME), `${HOME}2/x`);
});

test("clipText elides with … keeping the useful end", () => {
  assert.equal(clipText("/very/long/path/file.txt", 10), "…/file.txt");
  assert.equal(clipText("abcdefghij", 4, "start"), "abc…");
  assert.equal(clipText("abc", 10), "abc");
});

test("clipPathMiddle keeps head and tail, elides middle", () => {
  const s = "/home/u/projects/src/app/plugins/pathpick/tui.js";
  // No-op when it fits
  assert.equal(clipPathMiddle(s, s.length), s);
  assert.equal(clipPathMiddle(s, 100), s);
  // Property: result <= max, one ellipsis, head is prefix, tail is suffix
  for (const max of [10, 14, 20, 24, 30, 38]) {
    const r = clipPathMiddle(s, max);
    assert.ok(r.length <= max, `max ${max}: got length ${r.length}`);
    const parts = r.split("\u2026");
    assert.equal(parts.length, 2, `max ${max}: expected one ellipsis: ${r}`);
    const [head, tail] = parts;
    assert.ok(s.startsWith(head), `max ${max}: head not prefix: ${r}`);
    assert.ok(s.endsWith(tail), `max ${max}: tail not suffix: ${r}`);
    assert.ok(head.length + tail.length < s.length, `max ${max}: nothing elided: ${r}`);
  }
  // No-slash string still clips correctly
  assert.equal(clipPathMiddle("abcdefghij", 8), "ab\u2026fghij");
  // Tiny width degrades to hard slice, never overlaps
  assert.equal(clipPathMiddle(s, 2), s.slice(0, 2));
  assert.equal(clipPathMiddle(s, 1), s.slice(0, 1));
});

test("spanState + readSpan track the typed query until an outside edit", () => {
  // Blank spot: empty span at the caret; typed text becomes the query.
  const s = spanState("go ", 3);
  assert.deepEqual(s, { anchor: 3, prefix: "go ", suffix: "", orig: "" });
  assert.deepEqual(readSpan(s, "go projects/de", 8), { ok: true, query: "projects/de" });
  // Backspacing inside the query stays valid (the query just shrinks).
  assert.deepEqual(readSpan(s, "go tmp", 6), { ok: true, query: "tmp" });
  // Cursor before the span / prefix edited / newline in the query: broken.
  assert.equal(readSpan(s, "go tmp", 2).ok, false);
  assert.equal(readSpan(s, "got tmp", 7).ok, false);
  assert.equal(readSpan(s, "go t\nmp", 7).ok, false);
  // Text after the caret at open stays intact and out of the query.
  const m = spanState("go  x", 3); // suffix " x"
  assert.deepEqual(readSpan(m, "go tmp x", 6), { ok: true, query: "tmp" });
  assert.equal(readSpan(m, "go tmp y", 6).ok, false);
});

test("spanState adopts the string around the caret as the starting query", () => {
  // At the END of a string: the whole string is the span and the query.
  const end = spanState("see projects/sample", 10);
  assert.deepEqual(end, { anchor: 4, prefix: "see ", suffix: "", orig: "projects/sample" });
  assert.deepEqual(readSpan(end, "see projects/sample", 10), { ok: true, query: "projects/sample" });
  // Refining keeps the span: the query grows from the string.
  assert.deepEqual(readSpan(end, "see projects/sample/", 11), { ok: true, query: "projects/sample/" });
  // INSIDE a string: the span covers it all — the query is the whole string
  // and a pick replaces all of it.
  const mid = spanState("see projects/sample now", 7);
  assert.deepEqual(mid, { anchor: 4, prefix: "see ", suffix: " now", orig: "projects/sample" });
  assert.deepEqual(readSpan(mid, "see projects/sample now", 7), { ok: true, query: "projects/sample" });
  assert.deepEqual(readSpan(mid, "see projects/Xsample now", 8), { ok: true, query: "projects/Xsample" });
  // Edits outside the string break the span (prefix or suffix).
  assert.equal(readSpan(mid, "sea projects/sample now", 7).ok, false);
  assert.equal(readSpan(mid, "see projects/sample noW", 7).ok, false);
  // At the START of a string the caret is between words: no adoption.
  assert.deepEqual(spanState("see tmp", 4), { anchor: 4, prefix: "see ", suffix: "tmp", orig: "" });
  // Quotes and brackets delimit strings (a closer ends one).
  const q = spanState('say "projects/sample"', 11);
  assert.deepEqual(q, { anchor: 5, prefix: 'say "', suffix: '"', orig: "projects/sample" });
});

test("nativeTabContext yields Tab to the native autocomplete triggers", () => {
  // @mention token at the caret.
  assert.equal(nativeTabContext("mail me @alp", 12), true);
  assert.equal(nativeTabContext("mail me @alp more", 12), true); // caret mid-text
  assert.equal(nativeTabContext("@", 1), true);
  // Leading slash / colon commands (only before the first space of the line).
  assert.equal(nativeTabContext("/f", 2), true);
  assert.equal(nativeTabContext(":bu", 3), true);
  assert.equal(nativeTabContext("line one\n/f", 11), true);
  assert.equal(nativeTabContext("/f tmp", 6), false); // command already tokenized
  // Ordinary typing: pathpick may open.
  assert.equal(nativeTabContext("see ~/tm", 8), false);
  assert.equal(nativeTabContext("hello world", 11), false);
  assert.equal(nativeTabContext("", 0), false);
});

test("fuzzyScoreDP rejects non-subsequences, rewards runs, reuses scratch", () => {
  const mk = (n) => [new Array(n).fill(-Infinity), new Array(n).fill(-Infinity)]
  {
    const [M, F] = mk(2)
    assert.equal(fuzzyScoreDP("ba", "ab", M, F), null)
  }
  const [M, F] = mk(3)
  const run = fuzzyScoreDP("abc", "zzabczz", M, F)
  const spread = fuzzyScoreDP("abc", "azbzczz", M, F)
  assert.ok(run !== null && spread !== null, "both must match")
  assert.ok(run > spread, `run ${run} must beat spread ${spread}`)
  // Scratch arrays are reusable across candidates (the whole point).
  assert.equal(fuzzyScoreDP("abc", "zzabczz", M, F), run)
})

test("subseqMasks + masksAllow reject impossible queries cheaply", () => {
  const m = subseqMasks("ab")
  assert.equal(m.present, (1 << 0) | (1 << 1))
  assert.equal(m.follow[0], 1 << 1) // b follows a
  assert.equal(m.follow[1], 0) // nothing follows b
  assert.ok(masksAllow(subseqMasks("alpha.txt"), "alp"))
  assert.ok(!masksAllow(subseqMasks("ab"), "ba"))
  assert.ok(!masksAllow(subseqMasks("ab"), "zz"))
  assert.ok(masksAllow(subseqMasks("anything"), "A.B")) // non a-z disables the test
  assert.ok(masksAllow(subseqMasks("anything"), "")) // empty query matches
})

test("rankPathEntries matches PATHS so prefixes with slashes work", () => {
  const mk = (name, path, rel) => ({
    name,
    path,
    rel,
    isDir: false,
    tl: rel.toLowerCase(),
    ...subseqMasks(rel.toLowerCase()),
  })
  const entries = [
    mk("series.csv", `${HOME}/projects/demo/series.csv`, "projects/demo/series.csv"),
    mk("other.csv", `${HOME}/projects/sample/other.csv`, "projects/sample/other.csv"),
    mk("tui.js", `${HOME}/projects/src/app/plugins/pathpick/tui.js`, "projects/src/app/plugins/pathpick/tui.js"),
  ]
  const hit = rankPathEntries(entries, "projects/de", 10)
  assert.deepEqual(hit.map((e) => e.path), [`${HOME}/projects/demo/series.csv`])
  // A path substring with slashes reaches deep entries too.
  assert.deepEqual(rankPathEntries(entries, "pathpick/tui", 10).map((e) => e.name), ["tui.js"])
  // Slash-less queries still find by name anywhere in the path.
  assert.deepEqual(rankPathEntries(entries, "series", 10).map((e) => e.name), ["series.csv"])
})

test('matchTl: "projects/reports/" finds the DIR itself, then its contents', () => {
  // 2026-10-21 bug: dir match strings had no trailing "/" so a
  // slash-terminated query matched everything INSIDE a directory but never
  // the directory itself ("it only suggests subdirectories of that").
  const mk = (rel, isDir) => {
    const tl = matchTl(rel, isDir);
    return { name: rel.split("/").pop(), path: `${HOME}/${rel}`, rel, isDir, tl, ...subseqMasks(tl) };
  };
  const entries = [
    mk("projects/sample/reports", true),
    mk("projects/sample/reports/demo-project", true),
    mk("projects/sample/reports/demo-project/notes.txt", false),
    mk("projects/reports-notes.md", false),
  ];
  const hit = rankPathEntries(entries, "projects/reports/", 10);
  // The dir itself matches its own typed form and leads its contents (equal
  // scores, shorter path first).
  assert.deepEqual(hit.map((e) => e.rel), [
    "projects/sample/reports",
    "projects/sample/reports/demo-project",
    "projects/sample/reports/demo-project/notes.txt",
  ]);
  // A lookalike FILE never matches a slash-terminated query (no boundary
  // after "explore") — but still matches without the slash (historic).
  assert.equal(hit.some((e) => e.rel === "projects/reports-notes.md"), false);
  assert.equal(rankPathEntries(entries, "projects/reports", 10).some((e) => e.rel === "projects/reports-notes.md"), true);
});

test("rankPathEntries dedupes by PATH (same names in different dirs stay)", () => {
  const mk = (path, rel) => ({ name: "index.js", path, rel, isDir: false, tl: rel, ...subseqMasks(rel) })
  const entries = [mk("/a/index.js", "a/index.js"), mk("/b/index.js", "b/index.js")]
  assert.equal(rankPathEntries(entries, "index", 10).length, 2);
});

test("rankPathEntries: empty query lists the shallowest entries first", () => {
  const mk = (rel, isDir = false) => ({
    name: rel.split("/").pop(),
    path: `${HOME}/${rel}`,
    rel,
    isDir,
    tl: rel,
    ...subseqMasks(rel),
  })
  const ranked = rankPathEntries([mk("a/deep/file.txt"), mk("b"), mk("c.txt")], "", 10)
  assert.deepEqual(ranked.map((e) => e.rel), ["b", "c.txt", "a/deep/file.txt"])
  assert.equal(rankPathEntries([mk("a"), mk("b")], "", 1).length, 1);
  assert.equal(rankPathEntries([], "x", 10).length, 0);
  assert.equal(MAX_RESULTS_DEFAULT > 0, true);
});

test("splitPathQuery splits at the last slash for direct completion", () => {
  assert.deepEqual(splitPathQuery("projects/sample/reports"), { dirPart: "projects/sample", frag: "reports" });
  assert.deepEqual(splitPathQuery("projects/sample/"), { dirPart: "projects/sample", frag: "" });
  assert.deepEqual(splitPathQuery("load_cfg"), { dirPart: "", frag: "load_cfg" });
  assert.deepEqual(splitPathQuery("~/projects/sample"), { dirPart: "~/projects", frag: "sample" });
  assert.deepEqual(splitPathQuery("/usr/lo"), { dirPart: "/usr", frag: "lo" });
  assert.deepEqual(splitPathQuery(""), { dirPart: "", frag: "" });
});

// ---- most-recently-used memory ---------------------------------------------

test("mruBump keeps pick history newest-first, deduped and capped", () => {
  let m = [];
  m = mruBump(m, { path: "/a/x", isDir: false }, 20, 100);
  m = mruBump(m, { path: "/a/d", isDir: true }, 20, 200);
  m = mruBump(m, "/a/y", 20, 300);
  assert.deepEqual(m.map((r) => r.path), ["/a/y", "/a/d", "/a/x"]);
  assert.deepEqual(m.map((r) => r.at), [300, 200, 100]); // recency stamps
  // Re-picking moves to the front (with a fresh stamp) and never duplicates.
  m = mruBump(m, { path: "/a/x", isDir: false }, 20, 400);
  assert.deepEqual(m.map((r) => r.path), ["/a/x", "/a/y", "/a/d"]);
  assert.equal(m[0].at, 400);
  assert.equal(m[0].isDir, false);
  assert.equal(m[2].isDir, true);
  // The cap keeps the newest; junk records leave the list untouched.
  assert.deepEqual(mruBump(m, "/a/z", 2, 500).map((r) => r.path), ["/a/z", "/a/x"]);
  assert.deepEqual(mruBump(m, null).map((r) => r.path), m.map((r) => r.path));
});

test("mruMerge unions pick lists by true recency (multi-TUI persistence)", () => {
  // A stale in-memory copy must not clobber the other TUI's newer picks.
  const disk = [
    { path: "/a/old", isDir: false, at: 100 },
    { path: "/a/other", isDir: true, at: 300 },
  ];
  const mine = [
    { path: "/a/mine", isDir: false, at: 200 },
    { path: "/a/old", isDir: true, at: 50 }, // older copy: disk's wins
  ];
  assert.deepEqual(mruMerge(disk, mine).map((r) => [r.path, r.at, r.isDir]), [
    ["/a/other", 300, true],
    ["/a/mine", 200, false],
    ["/a/old", 100, false],
  ]);
  // Records without a stamp count as oldest; the cap keeps the freshest.
  assert.deepEqual(mruMerge([{ path: "/a/nostamp" }], [{ path: "/a/new", at: 5 }], 1).map((r) => r.path), ["/a/new"]);
});

test("mruMatchEntries matches home-relative, in recency order", () => {
  const recs = [
    { path: `${HOME}/projects/src/app/plugins/pathpick/tui.js`, isDir: false },
    { path: `${HOME}/projects/sample`, isDir: true },
  ];
  // Empty query matches everything, in recency order.
  assert.deepEqual(mruMatchEntries(recs, "", HOME).map((e) => e.path), [recs[0].path, recs[1].path]);
  // A name query finds the record via its home-relative path; "~/..." is
  // normalized like the index side.
  assert.deepEqual(mruMatchEntries(recs, "pathpick", HOME).map((e) => e.name), ["tui.js"]);
  assert.deepEqual(mruMatchEntries(recs, "~/projects/sample", HOME).map((e) => e.path), [recs[1].path]);
  assert.deepEqual(mruMatchEntries(recs, "zzz", HOME), []);
  // Entries carry what the row renderer needs (rel for matching/labels).
  const hit = mruMatchEntries(recs, "projects/sample", HOME)[0];
  assert.equal(hit.isDir, true);
  assert.equal(hit.rel, "projects/sample");
});

test("mruPin floats matching recents above the fuzzy results", () => {
  const mk = (p) => ({ name: p, path: p, rel: p, isDir: false, tl: p });
  const items = [mk("/a"), mk("/b"), mk("/c")];
  // Pins not in items are added, items they duplicate are dropped (no double
  // rows), the rest keep their order — and pins keep RECENCY order.
  assert.deepEqual(mruPin(items, [mk("/b"), mk("/zz")]).map((e) => e.path), ["/b", "/zz", "/a", "/c"]);
  assert.deepEqual(mruPin(items, []).map((e) => e.path), ["/a", "/b", "/c"]);
});

// ---- bounded fuzzy walk (injected readDir) ----------------------------------

const TREE = {
  "/a": [
    { name: "one.txt", dir: false },
    { name: "sub", dir: true },
    { name: "node_modules", dir: true },
    { name: ".hidden", dir: true },
    { name: ".dotfile", dir: false },
    { name: "link", dir: false }, // symlink to a dir: counts as file
  ],
  "/a/sub": [{ name: "two.md", dir: false }],
  "/a/node_modules": [{ name: "junk.js", dir: false }],
  "/a/.hidden": [{ name: "secret.txt", dir: false }],
  "/a/link": [{ name: "loop.txt", dir: false }],
  "/b": [
    { name: "three.txt", dir: false },
    { name: "sub", dir: true },
  ],
  "/b/sub": [{ name: "four.txt", dir: false }],
};
const readDir = (d) => {
  if (!TREE[d]) throw new Error(`unreadable: ${d}`);
  return TREE[d];
};

test("walkNames collects files across roots, skipping junk and symlinks", () => {
  const { results, truncated } = walkNames(readDir, ["/a", "/b"]);
  assert.deepEqual(
    results.map((r) => r.path),
    // /a/link (a symlink to a dir) is listed as a pickable FILE but never
    // descended.
    ["/a/one.txt", "/a/link", "/b/three.txt", "/a/sub/two.md", "/b/sub/four.txt"],
  );
  assert.equal(truncated, false);
  assert.deepEqual(results.filter((r) => r.name === "junk.js" || r.name === "secret.txt" || r.name === "loop.txt"), []);
});

test("walkNames tolerates unreadable dirs and missing roots", () => {
  const { results } = walkNames(readDir, ["/missing", "/b"]);
  assert.deepEqual(results.map((r) => r.name), ["three.txt", "four.txt"]);
});

test("walkNames honors depth and entry caps with truncated flag", () => {
  const shallow = walkNames(readDir, ["/a"], { maxDepth: 0 });
  assert.deepEqual(shallow.results.map((r) => r.name), ["one.txt", "link"]);
  assert.equal(shallow.truncated, false);
  const capped = walkNames(readDir, ["/a", "/b"], { maxEntries: 2 });
  assert.equal(capped.truncated, true);
  assert.equal(capped.results.length <= 2, true);
  const fewDirs = walkNames(readDir, ["/a", "/b"], { maxDirs: 1 });
  assert.equal(fewDirs.truncated, true);
});

test("walkNames dedupes roots and respects showHidden", () => {
  const dup = walkNames(readDir, ["/a", "/a"]);
  assert.deepEqual(dup.results.filter((r) => r.name === "one.txt").length, 1);
  const hidden = walkNames(readDir, ["/a"], { showHidden: true });
  assert.deepEqual(hidden.results.map((r) => r.name).sort(), [".dotfile", "link", "one.txt", "secret.txt", "two.md"]);
});

test("walkNames defaults are sane", () => {
  assert.deepEqual(WALK_DEFAULTS, { maxDepth: 8, maxDirs: 2500, maxEntries: 30000 });
});

test("walkTreeAsync reaches deep chains, prunes junk, shares state across roots", async () => {
  // The 2026-10-21 deep-path bug: ~/projects/sample/2024-12/deep/reports/result.py
  // sits under a depth-5 dir and must be indexed (maxDepth 8), while
  // maxDepth 4 never reaches it.
  const tree = {
    "/h": [{ name: "work", dir: true }, { name: "meta_cache_x", dir: true }],
    "/h/work": [{ name: "proj", dir: true }],
    "/h/work/proj": [{ name: "2024-12", dir: true }],
    "/h/work/proj/2024-12": [{ name: "sample", dir: true }],
    "/h/work/proj/2024-12/sample": [{ name: "reports", dir: true }],
    "/h/work/proj/2024-12/sample/reports": [{ name: "result.py", dir: false }],
    "/h/meta_cache_x": [{ name: "junk.bin", dir: false }],
  };
  const deps = {
    readDir: async (d) => (tree[d] ? tree[d] : null),
    realOf: async (p) => p,
  };
  const state = { seenDirs: new Set(), seenReal: new Set() };
  const deep = await walkTreeAsync(deps, "/h", { maxDepth: 8, skipSubstr: ["cache"] }, state);
  const paths = deep.items.map((i) => i.path);
  assert.equal(paths.includes("/h/work/proj/2024-12/sample/reports/result.py"), true);
  assert.equal(paths.some((p) => p.includes("cache")), false); // junk pruned
  // maxDepth 4 (the bug's setting): reports is never descended into.
  const shallow = await walkTreeAsync(deps, "/h", { maxDepth: 4, skipSubstr: ["cache"] });
  assert.equal(shallow.items.some((i) => i.path.endsWith("result.py")), false);
  // Shared state: re-walking an already-walked root yields nothing new.
  const again = await walkTreeAsync(deps, "/h", { maxDepth: 8 }, state);
  assert.equal(again.items.length, 0);
});

test("walkIter skipPaths prunes a subtree outright", () => {
  const tree = {
    "/a": [{ name: "one.txt", dir: false }, { name: "blocked", dir: true }],
    "/a/blocked": [{ name: "junk.js", dir: false }, { name: "deep", dir: true }],
    "/a/blocked/deep": [{ name: "gone.txt", dir: false }],
  }
  const rd = (d) => {
    if (!tree[d]) throw new Error("enoent")
    return tree[d]
  }
  const out = walkNames(rd, ["/a"], { includeDirs: true, skipPaths: new Set(["/a/blocked"]) }).results
  assert.deepEqual(out.map((r) => r.path), ["/a/one.txt"])
})

test("walkIter includeDirs yields directory entries too", () => {
  const tree = {
    "/a": [{ name: "one.txt", dir: false }, { name: "sub", dir: true }, { name: "node_modules", dir: true }],
    "/a/sub": [{ name: "two.md", dir: false }],
    "/a/node_modules": [{ name: "junk.js", dir: false }],
  }
  const rd = (d) => {
    if (!tree[d]) throw new Error("enoent")
    return tree[d]
  }
  const out = walkNames(rd, ["/a"], { includeDirs: true }).results
  assert.deepEqual(
    out.map((r) => [r.path, r.dir === true]),
    [["/a/one.txt", false], ["/a/sub", true], ["/a/sub/two.md", false]],
  )
  // Default stays files-only (walkNames' historic contract).
  assert.deepEqual(walkNames(rd, ["/a"], {}).results.map((r) => r.path), ["/a/one.txt", "/a/sub/two.md"])
})

test("walkIter yields the same walk as walkNames and reports truncation", () => {
  const tree = {
    "/a": [{ name: "one.txt", dir: false }, { name: "sub", dir: true }],
    "/a/sub": [{ name: "two.md", dir: false }],
  }
  const rd = (d) => {
    if (!tree[d]) throw new Error("enoent")
    return tree[d]
  }
  const yielded = []
  const it = walkIter(rd, ["/a"], {})
  for (;;) {
    const r = it.next()
    if (r.done) {
      assert.equal(r.value.truncated, false)
      break
    }
    yielded.push(r.value.path)
  }
  assert.deepEqual(yielded, ["/a/one.txt", "/a/sub/two.md"])
  assert.deepEqual(yielded, walkNames(rd, ["/a"], {}).results.map((x) => x.path))
  const it2 = walkIter(rd, ["/a"], { maxEntries: 1 })
  let truncated = null
  for (;;) {
    const r = it2.next()
    if (r.done) {
      truncated = r.value.truncated
      break
    }
  }
  assert.equal(truncated, true)
})

test("walkIter descends symlinked dirs the caller resolved, canonical collapses loops", () => {
  // Model: /a/up -> /a (loop), /a/alias -> /a/sub (duplicate subtree).  The
  // caller resolves link targets and marks them dir: true (tui.js stat path);
  // canonical maps each path to its real path so each real dir is walked once.
  const tree = {
    "/a": [{ name: "sub", dir: true }, { name: "up", dir: true }, { name: "alias", dir: true }],
    "/a/sub": [{ name: "two.md", dir: false }],
    "/a/up": [{ name: "sub", dir: true }, { name: "up", dir: true }],
    "/a/alias": [{ name: "two.md", dir: false }],
  }
  const rd = (d) => {
    if (!tree[d]) throw new Error("enoent")
    return tree[d]
  }
  const REAL = { "/a/up": "/a", "/a/alias": "/a/sub" }
  const canonical = (p) => REAL[p] ?? p
  const out = walkNames(rd, ["/a"], { includeDirs: true, canonical }).results
  // up/alias stay pickable dir entries but are never descended (their real
  // dirs were already walked) — the walk terminates despite the loop.
  assert.deepEqual(
    out.map((r) => [r.path, r.dir === true]),
    [["/a/sub", true], ["/a/up", true], ["/a/alias", true], ["/a/sub/two.md", false]],
  )
  // Without canonical the same tree still terminates (bounded walk) and
  // explores through the link, historic contract preserved.
  const plain = walkNames(rd, ["/a"], { includeDirs: true, maxDirs: 10 }).results
  assert.equal(plain.some((r) => r.path === "/a/up/two.md" || r.path === "/a/alias/two.md"), true)
})

test("walkIter fair-share BFS keeps a wide tree from starving narrow branches", () => {
  // Model of the 2026-10-21 budget bug: ~/large_cache (653 dirs)
  // ate 800-dir BFS budget before ~/projects/app and ~/projects/sample children were walked.
  const tree = {
    "/a": [{ name: "wide", dir: true }, { name: "narrow", dir: true }],
    "/a/wide": [],
    "/a/narrow": [{ name: "n1", dir: true }],
    "/a/narrow/n1": [{ name: "deep.txt", dir: false }],
  }
  for (let i = 1; i <= 5; i++) {
    tree["/a/wide"].push({ name: `w${i}`, dir: true })
    tree[`/a/wide/w${i}`] = [{ name: `x${i}.txt`, dir: false }]
  }
  const rd = (d) => {
    if (!tree[d]) throw new Error("enoent")
    return tree[d]
  }
  // 5 dir slots: /a, wide, narrow, then round-robin one dir per branch —
  // narrow/n1 gets its turn before wide's w2..w5 are walked.  Plain FIFO
  // would spend w2/w3/w4/w5 first and never see deep.txt.
  const out = walkNames(rd, ["/a"], { maxDirs: 5 }).results
  assert.equal(out.some((r) => r.path === "/a/narrow/n1/deep.txt"), true)
})
