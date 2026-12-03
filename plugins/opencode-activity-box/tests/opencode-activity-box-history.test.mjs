// Message-window paging for request numbering: listMessages() must return
// only the newest window on every refresh, even after the host cache has
// been expanded by loadMore({ all: true }), while indexing the full history
// for activityItems' reqBase.
import { test } from "node:test";
import assert from "node:assert/strict";
import { listMessages } from "../src/message-history.mjs";
import { requestBase, requestBaseIndex } from "../src/activity-items.mjs";

// Full history: three assistants precede the newest window (u4, a5, a6), so
// the window starts at request 4.
const full = [
  { id: "u0", role: "user", text: "first" },
  { id: "a1", role: "assistant" },
  { id: "a2", role: "assistant" },
  { id: "a3", role: "assistant" },
  { id: "u4", role: "user", text: "second" },
  { id: "a5", role: "assistant" },
  { id: "a6", role: "assistant" },
];
const newest = full.slice(4);
const ids = (rows) => rows.map((row) => row.id);

// Fake host message API. `list` returns the fake cache (the newest page
// initially); `loadMore({ all: true })` replaces it with the full history and
// leaves it expanded, exactly the regression case a refresh must survive.
function fakeHost({ older = true, failMore = false, failLoad = false, noMore = false, noLoad = false } = {}) {
  let cache = newest.slice();
  let loads = 0;
  const message = {
    async sync() {},
    list() {
      return cache;
    },
    async loadMore(_sessionID, options) {
      loads += 1;
      if (failLoad) throw new Error("loadMore failed");
      if (options?.all) cache = full.slice();
    },
  };
  if (!noMore) {
    message.more = () => {
      if (failMore) throw new Error("more failed");
      return older && cache.length < full.length;
    };
  }
  if (noLoad) delete message.loadMore;
  return {
    context: { data: { session: { message } } },
    loads: () => loads,
    cached: () => cache,
  };
}

test("listMessages returns the newest window and indexes the full history", async () => {
  const host = fakeHost();
  const cache = new Map();
  const first = await listMessages(host.context, "ses_1", cache);

  assert.deepEqual(ids(first), ["u4", "a5", "a6"]);
  assert.equal(host.loads(), 1);
  assert.deepEqual(ids(host.cached()), ids(full)); // loadMore expanded the host cache

  const index = cache.get("ses_1");
  assert.deepEqual(index.ids, ids(full));
  assert.deepEqual(index.before, [0, 0, 1, 2, 3, 3, 4]);
  assert.equal(requestBase(index, first[0].id), 3);
});

test("a second refresh after paging still returns only the newest window", async () => {
  const host = fakeHost();
  const cache = new Map();
  const first = await listMessages(host.context, "ses_1", cache);
  assert.deepEqual(ids(host.cached()), ids(full));

  const second = await listMessages(host.context, "ses_1", cache);
  // The host cache is the whole history now; the drawn window is unchanged.
  assert.deepEqual(ids(second), ids(first));
  assert.deepEqual(ids(second), ["u4", "a5", "a6"]);
  // The cached index already covers the window: no second paging pass.
  assert.equal(host.loads(), 1);
  assert.equal(requestBase(cache.get("ses_1"), second[0].id), 3);
});

test("the returned window is a snapshot, not an alias of the host cache", async () => {
  // A host may page older history into the very array it just listed, in
  // place; the first call must still hand back only the original window.
  const rows = [{ id: "new" }];
  const message = {
    list: () => rows,
    more: () => true,
    async loadMore() {
      rows.unshift({ id: "old" });
    },
  };
  const cache = new Map();
  const window = await listMessages({ data: { session: { message } } }, "s", cache);
  assert.deepEqual(ids(window), ["new"]);
  // The index covers the expanded cache: "old" precedes "new".
  assert.deepEqual(cache.get("s").ids, ["old", "new"]);

  // With an assistant role, the older message is counted before "new".
  const rows2 = [{ id: "new" }];
  const message2 = {
    list: () => rows2,
    more: () => true,
    async loadMore() {
      rows2.unshift({ id: "old", role: "assistant" });
    },
  };
  const cache2 = new Map();
  assert.deepEqual(ids(await listMessages({ data: { session: { message: message2 } } }, "s", cache2)), ["new"]);
  assert.equal(requestBase(cache2.get("s"), "new"), 1);
});

test("failing or absent paging still returns the window without throwing", async () => {
  const failingMore = fakeHost({ failMore: true });
  const cacheMore = new Map();
  assert.deepEqual(ids(await listMessages(failingMore.context, "ses_1", cacheMore)), ["u4", "a5", "a6"]);
  assert.equal(cacheMore.has("ses_1"), false);

  const failingLoad = fakeHost({ failLoad: true });
  const cacheLoad = new Map();
  assert.deepEqual(ids(await listMessages(failingLoad.context, "ses_1", cacheLoad)), ["u4", "a5", "a6"]);
  assert.equal(cacheLoad.has("ses_1"), false);

  // No more()/loadMore() at all: the page is its own index.
  const absent = fakeHost({ noMore: true, noLoad: true });
  const cacheAbsent = new Map();
  const rows = await listMessages(absent.context, "ses_1", cacheAbsent);
  assert.deepEqual(ids(rows), ["u4", "a5", "a6"]);
  assert.equal(requestBase(cacheAbsent.get("ses_1"), rows[0].id), 0);
});

test("an Assistant-cased role counts like activityItems counts it", () => {
  const index = requestBaseIndex([
    { id: "a", role: "Assistant" },
    { id: "b", role: "assistant" },
  ]);
  assert.equal(requestBase(index, "b"), 1);
});
