import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("fake host: open, load, explicit saves, copy, editor, close, limits, deletion, flush, serialization", (t) => {
  const root = mkdtempSync(join(tmpdir(), "sess-notes-ui-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
  const result = spawnSync(
    process.execPath,
    ["--no-warnings", "--experimental-loader", fixture("loader.mjs"), fixture("ui-runner.mjs")],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: {
        ...process.env,
        HOME: root,
        XDG_CONFIG_HOME: join(root, "config"),
        XDG_STATE_HOME: join(root, "state"),
        TZ: "UTC",
      },
      encoding: "utf8",
      timeout: 30000,
    },
  );
  assert.equal(result.status, 0, `harness failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  const passed = /# PASS (\d+) checks/.exec(result.stdout);
  assert.ok(passed, `missing pass summary\n${result.stdout}`);
  assert.ok(Number(passed[1]) >= 313, `expected at least 313 checks, got ${passed[1]}`);
});
