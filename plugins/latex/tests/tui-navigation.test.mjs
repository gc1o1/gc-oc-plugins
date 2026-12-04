import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("viewer registers active panel keys and navigates rendered pages", (t) => {
  const root = mkdtempSync(join(tmpdir(), "latex-tui-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (name) => fileURLToPath(new URL(name, import.meta.url));
  const result = spawnSync(process.execPath, ["--no-warnings", "--experimental-loader", new URL("./fixtures/loader.mjs", import.meta.url).href, file("./fixtures/tui-runner.mjs")], {
    env: { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") },
    encoding: "utf8", timeout: 15000,
  });
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
});
