import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readSettings, resolvePublishDir, settingsPath, writeSettings } from "../settings.js";

async function freshHome(t) {
  const dir = await mkdtemp(join(tmpdir(), "canvas-settings-"));
  const oldHome = process.env.CANVAS_HOME;
  const oldPublish = process.env.CANVAS_PUBLISH_DIR;
  process.env.CANVAS_HOME = dir;
  delete process.env.CANVAS_PUBLISH_DIR;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.CANVAS_HOME;
    else process.env.CANVAS_HOME = oldHome;
    if (oldPublish === undefined) delete process.env.CANVAS_PUBLISH_DIR;
    else process.env.CANVAS_PUBLISH_DIR = oldPublish;
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test("missing settings read as empty and publish is unset", async (t) => {
  const home = await freshHome(t);
  assert.deepEqual(await readSettings(), {});
  assert.deepEqual(await resolvePublishDir(), { dir: "", source: "none" });
  assert.equal(settingsPath(), join(home, "config", "settings.json"));
});

test("writes merge and survive as JSON", async (t) => {
  await freshHome(t);
  await writeSettings({ publishDir: "/tmp/shots" });
  await writeSettings({ other: true });
  const stored = JSON.parse(await readFile(settingsPath(), "utf8"));
  assert.deepEqual(stored, { publishDir: "/tmp/shots", other: true });
  assert.deepEqual(await resolvePublishDir(), { dir: "/tmp/shots", source: "settings" });
});

test("a damaged settings file is ignored rather than fatal", async (t) => {
  const home = await freshHome(t);
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(settingsPath(), "{not json", "utf8");
  assert.deepEqual(await readSettings(), {});
  await writeSettings({ publishDir: "/tmp/ok" });
  assert.equal((await readSettings()).publishDir, "/tmp/ok");
});

test("CANVAS_PUBLISH_DIR overrides the remembered directory", async (t) => {
  await freshHome(t);
  await writeSettings({ publishDir: "/tmp/stored" });
  process.env.CANVAS_PUBLISH_DIR = "/tmp/from-env";
  assert.deepEqual(await resolvePublishDir(), { dir: "/tmp/from-env", source: "env" });
});
