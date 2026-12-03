import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installFile, publishName, safeStem } from "../publish.js";

test("publish names are timestamped, sanitized and never blank", () => {
  assert.equal(
    publishName("pnl report", "2026-11-02 21:27:28"),
    "2026-11-02_21_27_28-pnl-report.png",
  );
  assert.equal(publishName("demo", "fixed", ".png", 2), "fixed-demo_2.png");
  assert.equal(safeStem("../../evil name"), "evil-name");
  assert.equal(safeStem("   "), "canvas");
  assert.equal(safeStem("x".repeat(100)).length, 80);
});

test("installFile copies beside existing files instead of overwriting", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "canvas-publish-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source.png");
  await writeFile(source, "first");

  const dir = join(root, "channel");
  const first = await installFile(source, dir, "demo", "2026-01-01 00_00_00");
  const second = await installFile(source, dir, "demo", "2026-01-01 00_00_00");

  assert.equal(first, join(dir, "2026-01-01_00_00_00-demo.png"));
  assert.equal(second, join(dir, "2026-01-01_00_00_00-demo_1.png"));
  assert.equal(await readFile(first, "utf8"), "first");
  assert.equal(await readFile(second, "utf8"), "first");
});
