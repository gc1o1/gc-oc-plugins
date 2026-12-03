import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  PIN_LIMITS,
  canonicalScope,
  clearPins,
  deletePin,
  listPins,
  pinsDir,
  savePin,
  scopeHash,
  stateRoot,
} from "../core/pins.js";

const SCOPE = {
  connection: "connection-a",
  projectID: "project-a",
  sessionID: "session-a",
  sessionCreated: 1_700_000_000_000,
  location: { directory: "/work/project", workspace: "ignored-workspace" },
};

const id = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;

async function withTemp(fn) {
  const directory = await mkdtemp(path.join(tmpdir(), "better-btw-"));
  try {
    return await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function envFor(directory) {
  return { XDG_STATE_HOME: path.join(directory, "state") };
}

function homeFor(directory) {
  return path.join(directory, "home");
}

test("canonicalScope includes only whitelisted stable fields", () => {
  const reordered = {
    ...SCOPE,
    connection: "connection-a",
    location: { directory: "/work/project", other: "ignored-location" },
    unknown: "IGNORED_UNKNOWN",
    token: "SECRET_TOKEN",
  };
  const canonical = canonicalScope(reordered);
  assert.equal(canonical, canonicalScope(SCOPE));
  assert.ok(!canonical.includes("SECRET_TOKEN"));
  assert.ok(!canonical.includes("ignored-workspace"));
  assert.ok(!canonical.includes("ignored-location"));
  assert.ok(!canonical.includes("IGNORED_UNKNOWN"));

  const parsed = JSON.parse(canonical);
  assert.deepEqual(Object.keys(parsed), [
    "connection",
    "location",
    "projectID",
    "sessionCreated",
    "sessionID",
  ]);
  assert.deepEqual(parsed.location, { directory: "/work/project" });

  // Nested objects are key-sorted, so insertion order cannot change a hash.
  assert.equal(
    canonicalScope({ connection: { z: 1, a: 2 } }),
    canonicalScope({ connection: { a: 2, z: 1 } }),
  );
  assert.equal(scopeHash(SCOPE).length, 64);
  assert.notEqual(scopeHash(SCOPE), scopeHash({ ...SCOPE, sessionID: "session-b" }));
  assert.notEqual(
    scopeHash(SCOPE),
    scopeHash({ ...SCOPE, location: { directory: "/work/elsewhere" } }),
  );
});

test("stateRoot and pinsDir honor XDG state and ignore relative values", () => {
  assert.equal(stateRoot({ XDG_STATE_HOME: "  /state  " }, "/fixture/user"), "/state/opencode");
  assert.equal(
    stateRoot({ XDG_STATE_HOME: "relative" }, "/fixture/user"),
    "/fixture/user/.local/state/opencode",
  );
  assert.equal(
    stateRoot({}, "/fixture/user"),
    "/fixture/user/.local/state/opencode",
  );
  assert.equal(
    pinsDir(SCOPE, { env: { XDG_STATE_HOME: "/state" }, home: "/fixture/user" }),
    path.join("/state", "opencode", "better-btw", "pins", "v1", scopeHash(SCOPE)),
  );
});

test("savePin writes exactly the Pin v1 fields with restrictive modes", async () => {
  await withTemp(async (directory) => {
    const env = envFor(directory);
    const home = homeFor(directory);
    const text = "Keep retries in the worker.";
    const result = savePin(
      { scope: SCOPE, text, format: "quote" },
      { env, home, now: () => 1000, randomUUID: () => id(1) },
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.pin, {
      version: 1,
      id: id(1),
      scopeHash: scopeHash(SCOPE),
      created: 1000,
      text,
      format: "quote",
    });

    const directoryPath = pinsDir(SCOPE, { env, home });
    const file = path.join(directoryPath, `${id(1)}.json`);
    assert.equal(fs.statSync(directoryPath).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const raw = fs.readFileSync(file, "utf8");
    assert.deepEqual(JSON.parse(raw), result.pin);
    assert.ok(!raw.includes("/work/project"));
    assert.ok(!raw.includes("question"));
    assert.deepEqual(fs.readdirSync(directoryPath), [`${id(1)}.json`]);

    assert.deepEqual(listPins(SCOPE, { env, home }), [result.pin]);
    assert.deepEqual(listPins({ ...SCOPE, sessionID: "other" }, { env, home }), []);
  });
});

test("scopes are isolated by hash and list sorted newest first", async () => {
  await withTemp(async (directory) => {
    const env = envFor(directory);
    const home = homeFor(directory);
    const other = { ...SCOPE, sessionID: "session-b" };
    savePin(
      { scope: SCOPE, text: "first" },
      { env, home, now: () => 1000, randomUUID: () => id(1) },
    );
    savePin(
      { scope: other, text: "other scope" },
      { env, home, now: () => 1500, randomUUID: () => id(9) },
    );
    savePin(
      { scope: SCOPE, text: "third" },
      { env, home, now: () => 3000, randomUUID: () => id(3) },
    );
    savePin(
      { scope: SCOPE, text: "second" },
      { env, home, now: () => 2000, randomUUID: () => id(2) },
    );

    assert.deepEqual(listPins(SCOPE, { env, home }).map((pin) => pin.text), [
      "third",
      "second",
      "first",
    ]);
    assert.deepEqual(listPins(other, { env, home }).map((pin) => pin.text), ["other scope"]);
    assert.notEqual(scopeHash(SCOPE), scopeHash(other));
  });
});

test("pins require a connection namespace and never fall back to session fields", async () => {
  await withTemp(async (directory) => {
    const env = envFor(directory);
    const home = homeFor(directory);
    const withoutConnection = { ...SCOPE };
    delete withoutConnection.connection;
    const invalidScopes = [
      withoutConnection,
      { ...SCOPE, connection: "" },
      { ...SCOPE, connection: "   " },
      { ...SCOPE, connection: null },
      { ...SCOPE, connection: 42 },
      { ...SCOPE, connection: { id: "object-connection" } },
    ];
    for (const scope of invalidScopes) {
      const saved = savePin({ scope, text: "note" }, { env, home, randomUUID: () => id(1) });
      assert.equal(saved.ok, false);
      assert.equal(saved.error.code, "missing_connection");
      assert.deepEqual(listPins(scope, { env, home }), []);
      assert.deepEqual(clearPins(scope, { env, home }), { deleted: 0 });
      assert.equal(deletePin(scope, id(1), { env, home }), false);
    }

    // The guard is before any filesystem access, so a connection-less scope
    // cannot accidentally read the all-null fallback namespace.
    assert.deepEqual(
      listPins(withoutConnection, {
        env,
        home,
        readdirSync() {
          throw new Error("must not read");
        },
      }),
      [],
    );
    assert.deepEqual(
      clearPins(withoutConnection, {
        env,
        home,
        readdirSync() {
          throw new Error("must not read");
        },
      }),
      { deleted: 0 },
    );
    assert.equal(fs.existsSync(pinsDir(withoutConnection, { env, home })), false);
  });
});

test("two scopes identical except connection cannot see each other's pins", async () => {
  await withTemp(async (directory) => {
    const env = envFor(directory);
    const home = homeFor(directory);
    const scopeA = { ...SCOPE, connection: "connection-a" };
    const scopeB = { ...SCOPE, connection: "connection-b" };
    const savedA = savePin(
      { scope: scopeA, text: "A note" },
      { env, home, now: () => 1, randomUUID: () => id(1) },
    );
    const savedB = savePin(
      { scope: scopeB, text: "B note" },
      { env, home, now: () => 2, randomUUID: () => id(2) },
    );
    assert.equal(savedA.ok, true);
    assert.equal(savedB.ok, true);
    assert.deepEqual(listPins(scopeA, { env, home }).map((pin) => pin.text), ["A note"]);
    assert.deepEqual(listPins(scopeB, { env, home }).map((pin) => pin.text), ["B note"]);
    assert.notEqual(pinsDir(scopeA, { env, home }), pinsDir(scopeB, { env, home }));
    assert.notEqual(scopeHash(scopeA), scopeHash(scopeB));

    assert.deepEqual(clearPins(scopeA, { env, home }), { deleted: 1 });
    assert.deepEqual(listPins(scopeA, { env, home }), []);
    assert.deepEqual(listPins(scopeB, { env, home }).map((pin) => pin.text), ["B note"]);
  });
});

test("per-scope pin count is capped at 100", async () => {
  await withTemp(async (directory) => {
    const env = envFor(directory);
    const home = homeFor(directory);
    for (let index = 0; index < PIN_LIMITS.perScope; index += 1) {
      const result = savePin(
        { scope: SCOPE, text: `pin ${index}` },
        { env, home, now: () => index, randomUUID: () => id(index) },
      );
      assert.equal(result.ok, true);
    }
    const overflow = savePin(
      { scope: SCOPE, text: "one too many" },
      { env, home, now: () => 101, randomUUID: () => id(101) },
    );
    assert.equal(overflow.ok, false);
    assert.equal(overflow.error.code, "limit_reached");
    assert.equal(listPins(SCOPE, { env, home }).length, 100);
  });
});

test("pin text is limited to 4 KiB of UTF-8", async () => {
  await withTemp(async (directory) => {
    const env = envFor(directory);
    const home = homeFor(directory);
    const tooBig = savePin(
      { scope: SCOPE, text: "x".repeat(PIN_LIMITS.bytes + 1) },
      { env, home, randomUUID: () => id(1) },
    );
    assert.equal(tooBig.ok, false);
    assert.equal(tooBig.error.code, "too_large");

    const atLimit = savePin(
      { scope: SCOPE, text: "é".repeat(PIN_LIMITS.bytes / 2) },
      { env, home, now: () => 2, randomUUID: () => id(2) },
    );
    assert.equal(atLimit.ok, true);
    assert.equal(Buffer.byteLength(atLimit.pin.text), PIN_LIMITS.bytes);
  });
});

test("empty text and unknown formats are rejected", async () => {
  await withTemp(async (directory) => {
    const env = envFor(directory);
    const home = homeFor(directory);
    assert.equal(savePin({ scope: SCOPE, text: "" }, { env, home }).error.code, "empty");
    assert.equal(savePin({ scope: SCOPE, text: "   " }, { env, home }).error.code, "empty");
    assert.equal(
      savePin({ scope: SCOPE, text: "note", format: "fancy" }, { env, home }).error.code,
      "invalid_format",
    );
  });
});

test("corrupt files and sibling-scope notes are skipped without hiding valid pins", async () => {
  await withTemp(async (directory) => {
    const env = envFor(directory);
    const home = homeFor(directory);
    const saved = savePin(
      { scope: SCOPE, text: "valid" },
      { env, home, now: () => 1000, randomUUID: () => id(1) },
    );
    const directoryPath = pinsDir(SCOPE, { env, home });
    fs.writeFileSync(path.join(directoryPath, `${id(2)}.json`), "{not json");
    fs.writeFileSync(
      path.join(directoryPath, `${id(3)}.json`),
      JSON.stringify({
        version: 1,
        id: id(3),
        scopeHash: scopeHash({ ...SCOPE, sessionID: "sibling" }),
        created: 5,
        text: "sibling scope",
        format: "plain",
      }),
    );
    fs.writeFileSync(
      path.join(directoryPath, `${id(4)}.json`),
      JSON.stringify({ ...saved.pin, id: id(4), scopeHash: scopeHash(SCOPE), created: 4 }),
    );
    fs.writeFileSync(path.join(directoryPath, "not-a-pin.json"), "{}");
    fs.writeFileSync(path.join(directoryPath, `${id(5)}.json`), JSON.stringify({
      ...saved.pin,
      id: id(5),
      created: 2,
      text: "x".repeat(PIN_LIMITS.bytes + 1),
    }));

    // id(4) is a complete valid note for this scope; only the corrupt,
    // sibling-scope, foreign-name and oversized files are skipped.
    assert.deepEqual(listPins(SCOPE, { env, home }).map((pin) => pin.id), [id(1), id(4)]);
    assert.deepEqual(listPins(SCOPE, { env, home, readdirSync() { throw new Error("denied"); } }), []);
  });
});

test("deletePin validates filenames and never traverses", async () => {
  await withTemp(async (directory) => {
    const env = envFor(directory);
    const home = homeFor(directory);
    savePin(
      { scope: SCOPE, text: "delete me" },
      { env, home, now: () => 1, randomUUID: () => id(1) },
    );
    assert.equal(deletePin(SCOPE, id(1), { env, home }), true);
    assert.deepEqual(listPins(SCOPE, { env, home }), []);
    assert.equal(deletePin(SCOPE, id(1), { env, home }), false);
    assert.equal(deletePin(SCOPE, "../../escape", { env, home }), false);
    assert.equal(deletePin(SCOPE, "../sentinel.json", { env, home }), false);
    assert.equal(deletePin(SCOPE, "/tmp/absolute.json", { env, home }), false);
    assert.equal(deletePin(SCOPE, "..%2Fescape", { env, home }), false);
    assert.equal(deletePin(SCOPE, null, { env, home }), false);
  });
});

test("clearPins deletes only safe pin files in this scope directory", async () => {
  await withTemp(async (directory) => {
    const env = envFor(directory);
    const home = homeFor(directory);
    savePin(
      { scope: SCOPE, text: "one" },
      { env, home, now: () => 1, randomUUID: () => id(1) },
    );
    savePin(
      { scope: SCOPE, text: "two" },
      { env, home, now: () => 2, randomUUID: () => id(2) },
    );
    const directoryPath = pinsDir(SCOPE, { env, home });
    fs.writeFileSync(path.join(directoryPath, `${id(3)}.json`), "{corrupt");
    fs.writeFileSync(path.join(directoryPath, "notes.txt"), "keep me");

    assert.deepEqual(clearPins(SCOPE, { env, home }), { deleted: 3 });
    assert.deepEqual(listPins(SCOPE, { env, home }), []);
    assert.deepEqual(fs.readdirSync(directoryPath), ["notes.txt"]);
    assert.deepEqual(clearPins(SCOPE, { env, home }), { deleted: 0 });
    assert.deepEqual(clearPins(SCOPE, { env, home, readdirSync() { throw new Error("denied"); } }), {
      deleted: 0,
    });
  });
});

test("a failing filesystem returns an error instead of throwing", async () => {
  await withTemp(async (directory) => {
    const env = envFor(directory);
    const home = homeFor(directory);
    const result = savePin(
      { scope: SCOPE, text: "note" },
      {
        env,
        home,
        randomUUID: () => id(1),
        writeFileSync() {
          throw new Error("disk full");
        },
      },
    );
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "write_failed");
    assert.equal(listPins(SCOPE, { env, home }).length, 0);
  });
});
