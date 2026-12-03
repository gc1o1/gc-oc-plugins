import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  DEFAULT_SETTINGS,
  SETTINGS_VERSION,
  loadSettings,
  normalizeSettings,
  saveSettings,
  settingsForQuickAsk,
  userSettingsPath,
} from "../core/settings.js";

const TRADEOFF = {
  id: "tradeoff",
  label: "Trade-off",
  instruction: "Name the two options, then the condition that decides between them.",
};

async function withTemp(fn) {
  const directory = await mkdtemp(path.join(tmpdir(), "better-btw-"));
  try {
    return await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("defaults match the documented example shape exactly", () => {
  assert.equal(SETTINGS_VERSION, 1);
  assert.deepEqual({ ...DEFAULT_SETTINGS }, {
    version: 1,
    quickScope: "nearby",
    style: "direct",
    model: "inherit",
    presentation: "auto",
    notify: "footer",
    recentMessages: 6,
    customStyles: [],
  });
  assert.ok(Object.isFrozen(DEFAULT_SETTINGS));
  assert.deepEqual(JSON.parse(JSON.stringify(DEFAULT_SETTINGS)), { ...DEFAULT_SETTINGS });
});

test("userSettingsPath honors absolute XDG values and ignores relative or empty ones", () => {
  assert.equal(
    userSettingsPath({ XDG_CONFIG_HOME: "/xdg" }, "/fixture/user"),
    "/xdg/opencode/plugin-options/better-btw.json",
  );
  assert.equal(
    userSettingsPath({ XDG_CONFIG_HOME: "  /xdg  " }, "/fixture/user"),
    "/xdg/opencode/plugin-options/better-btw.json",
  );
  assert.equal(
    userSettingsPath({ XDG_CONFIG_HOME: "relative" }, "/fixture/user"),
    "/fixture/user/.config/opencode/plugin-options/better-btw.json",
  );
  assert.equal(
    userSettingsPath({ XDG_CONFIG_HOME: "   " }, "/fixture/user"),
    "/fixture/user/.config/opencode/plugin-options/better-btw.json",
  );
  assert.equal(
    userSettingsPath({}, " /fixture/user "),
    "/fixture/user/.config/opencode/plugin-options/better-btw.json",
  );
});

test("normalizeSettings validates each field independently", () => {
  const empty = normalizeSettings(null);
  assert.deepEqual(empty.settings, { ...DEFAULT_SETTINGS, customStyles: [] });
  assert.deepEqual(empty.invalid, []);

  const valid = normalizeSettings({
    version: 1,
    quickScope: "blank",
    style: "tradeoff",
    model: { providerID: "provider-x", id: "model-y", variant: "fast", extra: "ignored" },
    presentation: "fullscreen",
    notify: "quiet",
    recentMessages: 2,
    customStyles: [TRADEOFF],
    unknown: "ignored",
  });
  assert.deepEqual(valid.invalid, []);
  assert.equal(valid.settings.quickScope, "blank");
  assert.equal(valid.settings.style, "tradeoff");
  assert.deepEqual(valid.settings.model, { providerID: "provider-x", id: "model-y", variant: "fast" });
  assert.equal(valid.settings.presentation, "fullscreen");
  assert.equal(valid.settings.notify, "quiet");
  assert.equal(valid.settings.recentMessages, 2);
  assert.deepEqual(valid.settings.customStyles, [TRADEOFF]);
  assert.equal("unknown" in valid.settings, false);

  const bad = normalizeSettings({
    version: 2,
    quickScope: "session",
    style: "missing",
    model: { providerID: "", id: "" },
    presentation: "pane",
    notify: "beep",
    recentMessages: 7,
    customStyles: [{ id: "BAD" }],
  });
  assert.deepEqual(bad.invalid, [
    "version",
    "quickScope",
    "style",
    "model",
    "presentation",
    "notify",
    "recentMessages",
    "customStyles",
  ]);
  assert.deepEqual(bad.settings, { ...DEFAULT_SETTINGS, customStyles: [] });

  const partial = normalizeSettings({ notify: "toast", recentMessages: 0 });
  assert.equal(partial.settings.notify, "toast");
  assert.equal(partial.settings.recentMessages, 6);
  assert.deepEqual(partial.invalid, ["recentMessages"]);

  assert.deepEqual(normalizeSettings({ model: "inherit" }).settings.model, "inherit");
  assert.deepEqual(normalizeSettings({ model: { providerID: "p", id: "m" } }).settings.model, {
    providerID: "p",
    id: "m",
  });
  assert.deepEqual(normalizeSettings({ recentMessages: 2.5 }).invalid, ["recentMessages"]);
});

test("custom styles are filtered, deduplicated, bounded and built-in collisions rejected", () => {
  const mixed = normalizeSettings({
    customStyles: [TRADEOFF, { id: "BAD" }, { ...TRADEOFF, label: "Duplicate" }],
    style: "tradeoff",
  });
  assert.deepEqual(mixed.settings.customStyles, [TRADEOFF]);
  assert.equal(mixed.settings.style, "tradeoff");
  assert.deepEqual(mixed.invalid, ["customStyles"]);

  const many = normalizeSettings({
    customStyles: Array.from({ length: 21 }, (_, index) => ({
      id: `style-${index}`,
      label: `Style ${index}`,
      instruction: "Instruction.",
    })),
  });
  assert.deepEqual(many.settings.customStyles, []);
  assert.deepEqual(many.invalid, ["customStyles"]);

  const collision = normalizeSettings({
    customStyles: [{ id: "direct", label: "Shadow", instruction: "Nope." }],
  });
  assert.deepEqual(collision.settings.customStyles, []);
  assert.deepEqual(collision.invalid, ["customStyles"]);
});

test("loadSettings precedence is options > user > legacy > defaults per field", async () => {
  await withTemp(async (directory) => {
    const env = { XDG_CONFIG_HOME: path.join(directory, "config") };
    const home = path.join(directory, "home");
    const userPath = userSettingsPath(env, home);
    fs.mkdirSync(path.dirname(userPath), { recursive: true });
    fs.writeFileSync(userPath, JSON.stringify({
      version: 1,
      notify: "toast",
      recentMessages: 3,
      style: "tradeoff",
      customStyles: [TRADEOFF],
    }));
    const legacyPath = path.join(directory, "legacy-options.json");
    fs.writeFileSync(legacyPath, JSON.stringify({
      quickScope: "blank",
      notify: "quiet",
      recentMessages: 5,
    }));

    const loaded = loadSettings({
      options: { recentMessages: 2, style: "challenge", enabled: false },
      env,
      home,
      legacyPath,
    });
    assert.deepEqual(loaded.errors, []);
    assert.deepEqual(loaded.invalid, []);
    assert.deepEqual(loaded.sources, ["defaults", "legacy", "user", "options"]);
    assert.equal(loaded.enabled, false);
    assert.equal(loaded.settings.quickScope, "blank");
    assert.equal(loaded.settings.notify, "toast");
    assert.equal(loaded.settings.recentMessages, 2);
    assert.equal(loaded.settings.style, "challenge");
    assert.deepEqual(loaded.settings.customStyles, [TRADEOFF]);
  });
});

test("registration options may reference a user-defined custom style", async () => {
  await withTemp(async (directory) => {
    const env = { XDG_CONFIG_HOME: path.join(directory, "config") };
    const home = path.join(directory, "home");
    const userPath = userSettingsPath(env, home);
    fs.mkdirSync(path.dirname(userPath), { recursive: true });
    fs.writeFileSync(userPath, JSON.stringify({ customStyles: [TRADEOFF] }));

    const loaded = loadSettings({ options: { style: "tradeoff" }, env, home });
    assert.equal(loaded.settings.style, "tradeoff");
    assert.deepEqual(loaded.invalid, []);
  });
});

test("missing and corrupt files never throw and never block defaults", async () => {
  await withTemp(async (directory) => {
    const env = { XDG_CONFIG_HOME: path.join(directory, "config") };
    const home = path.join(directory, "home");
    const missing = loadSettings({ env, home, legacyPath: path.join(directory, "none.json") });
    assert.deepEqual(missing.sources, ["defaults"]);
    assert.deepEqual(missing.errors, []);
    assert.deepEqual(missing.invalid, []);
    assert.equal(missing.enabled, true);

    const userPath = userSettingsPath(env, home);
    fs.mkdirSync(path.dirname(userPath), { recursive: true });
    fs.writeFileSync(userPath, "{not json");
    const legacyPath = path.join(directory, "legacy.json");
    fs.writeFileSync(legacyPath, JSON.stringify({ quickScope: "blank" }));

    const corrupt = loadSettings({ env, home, legacyPath });
    assert.equal(corrupt.settings.quickScope, "blank");
    assert.equal(corrupt.errors.length, 1);
    assert.match(corrupt.errors[0], /user settings/);
    assert.deepEqual(corrupt.sources, ["defaults", "legacy"]);

    fs.writeFileSync(userPath, "[]");
    const notObject = loadSettings({ env, home });
    assert.match(notObject.errors[0], /expected a JSON object/);
  });
});

test("an invalid higher-precedence field falls through without rejecting the file", async () => {
  await withTemp(async (directory) => {
    const env = { XDG_CONFIG_HOME: path.join(directory, "config") };
    const home = path.join(directory, "home");
    const userPath = userSettingsPath(env, home);
    fs.mkdirSync(path.dirname(userPath), { recursive: true });
    fs.writeFileSync(userPath, JSON.stringify({ quickScope: "bogus", notify: "quiet" }));
    const legacyPath = path.join(directory, "legacy.json");
    fs.writeFileSync(legacyPath, JSON.stringify({ quickScope: "blank" }));

    const loaded = loadSettings({ env, home, legacyPath });
    assert.equal(loaded.settings.quickScope, "blank");
    assert.equal(loaded.settings.notify, "quiet");
    assert.deepEqual(loaded.invalid, ["quickScope"]);
    assert.deepEqual(loaded.sources, ["defaults", "legacy", "user"]);
  });
});

test("saveSettings writes the normalized user file atomically with mode 0600", async () => {
  await withTemp(async (directory) => {
    const env = { XDG_CONFIG_HOME: path.join(directory, "config") };
    const home = path.join(directory, "home");
    const result = saveSettings(
      { notify: "quiet", recentMessages: 2, customStyles: [TRADEOFF] },
      { env, home },
    );
    assert.equal(result.ok, true);
    const expectedPath = userSettingsPath(env, home);
    assert.equal(result.path, expectedPath);
    assert.equal(fs.statSync(expectedPath).mode & 0o777, 0o600);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(expectedPath, "utf8")),
      normalizeSettings({ notify: "quiet", recentMessages: 2, customStyles: [TRADEOFF] }).settings,
    );
    const names = fs.readdirSync(path.dirname(expectedPath));
    assert.deepEqual(names, ["better-btw.json"]);
    assert.equal(fs.existsSync(path.join(path.dirname(expectedPath), "options.json")), false);

    const failing = saveSettings({}, {
      env,
      home,
      writeFileSync() {
        throw new Error("disk full");
      },
    });
    assert.equal(failing.ok, false);
    assert.equal(failing.error.code, "write_failed");
  });
});

test("saveSettings preserves an existing config symlink by writing its target", async () => {
  await withTemp(async (directory) => {
    const env = { XDG_CONFIG_HOME: path.join(directory, "config") };
    const home = path.join(directory, "home");
    const userPath = userSettingsPath(env, home);
    const target = path.join(directory, "dotfiles", "better-btw.json");
    fs.mkdirSync(path.dirname(userPath), { recursive: true });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify({ ...DEFAULT_SETTINGS }));
    fs.symlinkSync(target, userPath);

    const result = saveSettings({ notify: "toast" }, { env, home });
    assert.equal(result.ok, true);
    assert.equal(fs.lstatSync(userPath).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(userPath), target);
    assert.equal(JSON.parse(fs.readFileSync(target, "utf8")).notify, "toast");
    assert.equal(fs.readdirSync(path.dirname(target)).filter((name) => name.endsWith(".tmp")).length, 0);
  });
});

test("saveSettings preserves a dangling config symlink and writes its target", async () => {
  await withTemp(async (directory) => {
    const env = { XDG_CONFIG_HOME: path.join(directory, "config") };
    const home = path.join(directory, "home");
    const userPath = userSettingsPath(env, home);
    const target = path.join(directory, "missing-target", "better-btw.json");
    fs.mkdirSync(path.dirname(userPath), { recursive: true });
    const relativeTarget = path.relative(path.dirname(userPath), target);
    fs.symlinkSync(relativeTarget, userPath);
    assert.equal(fs.existsSync(userPath), false);

    const result = saveSettings({ notify: "quiet" }, { env, home });
    assert.equal(result.ok, true);
    assert.equal(fs.lstatSync(userPath).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(userPath), relativeTarget);
    assert.equal(fs.existsSync(target), true);
    assert.equal(JSON.parse(fs.readFileSync(target, "utf8")).notify, "quiet");
  });
});

test("saveSettings follows a relative symlink chain without replacing links", async () => {
  await withTemp(async (directory) => {
    const env = { XDG_CONFIG_HOME: path.join(directory, "config") };
    const home = path.join(directory, "home");
    const userPath = userSettingsPath(env, home);
    const middle = path.join(directory, "config", "dotfiles", "middle.json");
    const target = path.join(directory, "config", "dotfiles", "target.json");
    fs.mkdirSync(path.dirname(userPath), { recursive: true });
    fs.mkdirSync(path.dirname(middle), { recursive: true });
    const firstLink = path.relative(path.dirname(userPath), middle);
    const secondLink = path.relative(path.dirname(middle), target);
    fs.symlinkSync(firstLink, userPath);
    fs.symlinkSync(secondLink, middle);

    const result = saveSettings({ notify: "quiet" }, { env, home });
    assert.equal(result.ok, true);
    assert.equal(fs.lstatSync(userPath).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(userPath), firstLink);
    assert.equal(fs.lstatSync(middle).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(middle), secondLink);
    assert.equal(fs.existsSync(target), true);
    assert.equal(JSON.parse(fs.readFileSync(target, "utf8")).notify, "quiet");
  });
});

test("saveSettings refuses a symlink loop without modifying links", async () => {
  await withTemp(async (directory) => {
    const env = { XDG_CONFIG_HOME: path.join(directory, "config") };
    const home = path.join(directory, "home");
    const userPath = userSettingsPath(env, home);
    const middle = path.join(directory, "middle.json");
    fs.mkdirSync(path.dirname(userPath), { recursive: true });
    fs.symlinkSync(path.relative(path.dirname(userPath), middle), userPath);
    fs.symlinkSync(path.relative(path.dirname(middle), userPath), middle);

    // Bypass the read (which would also detect ELOOP) so the save target
    // resolver itself must reject the cycle.
    const result = saveSettings(
      { notify: "quiet" },
      { env, home, readFileSync: () => "{}" },
    );
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "write_failed");
    assert.equal(fs.lstatSync(userPath).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(middle).isSymbolicLink(), true);
  });
});

test("a dirty save does not mask legacy settings for untouched fields", async () => {
  await withTemp(async (directory) => {
    const env = { XDG_CONFIG_HOME: path.join(directory, "config") };
    const home = path.join(directory, "home");
    const legacyPath = path.join(directory, "legacy.json");
    fs.writeFileSync(legacyPath, JSON.stringify({ recentMessages: 2 }));

    const saved = saveSettings({ notify: "quiet" }, { env, home, dirty: ["notify"] });
    assert.equal(saved.ok, true);
    const file = JSON.parse(fs.readFileSync(userSettingsPath(env, home), "utf8"));
    assert.deepEqual(file, { version: 1, notify: "quiet" });

    const loaded = loadSettings({ env, home, legacyPath });
    assert.equal(loaded.settings.recentMessages, 2);
    assert.equal(loaded.settings.notify, "quiet");
  });
});

test("a dirty save leaves untouched invalid fields for loader fallback", async () => {
  await withTemp(async (directory) => {
    const env = { XDG_CONFIG_HOME: path.join(directory, "config") };
    const home = path.join(directory, "home");
    const userPath = userSettingsPath(env, home);
    const legacyPath = path.join(directory, "legacy.json");
    fs.mkdirSync(path.dirname(userPath), { recursive: true });
    fs.writeFileSync(userPath, JSON.stringify({ recentMessages: 0 }));
    fs.writeFileSync(legacyPath, JSON.stringify({ recentMessages: 2 }));

    const saved = saveSettings({ notify: "quiet" }, { env, home, dirty: ["notify"] });
    assert.equal(saved.ok, true);
    const file = JSON.parse(fs.readFileSync(userPath, "utf8"));
    assert.equal(file.recentMessages, 0);
    assert.equal(file.notify, "quiet");

    const loaded = loadSettings({ env, home, legacyPath });
    assert.equal(loaded.settings.recentMessages, 2);
    assert.equal(loaded.settings.notify, "quiet");
    assert.ok(loaded.invalid.includes("recentMessages"));
  });
});

test("an invalid dirty field is skipped rather than written", async () => {
  await withTemp(async (directory) => {
    const env = { XDG_CONFIG_HOME: path.join(directory, "config") };
    const home = path.join(directory, "home");
    const userPath = userSettingsPath(env, home);
    fs.mkdirSync(path.dirname(userPath), { recursive: true });
    fs.writeFileSync(userPath, JSON.stringify({ recentMessages: 3 }));

    const saved = saveSettings({ recentMessages: 99 }, { env, home, dirty: ["recentMessages"] });
    assert.equal(saved.ok, true);
    const file = JSON.parse(fs.readFileSync(userPath, "utf8"));
    assert.equal(file.recentMessages, 3);
    assert.equal(file.version, 1);
  });
});

test("a dirty custom style persists the complete effective legacy style list", async () => {
  await withTemp(async (directory) => {
    const env = { XDG_CONFIG_HOME: path.join(directory, "config") };
    const home = path.join(directory, "home");
    const legacyPath = path.join(directory, "legacy.json");
    const tradeoff = {
      id: "tradeoff",
      label: "Trade-off",
      instruction: "Name both options, then the deciding condition.",
    };
    const unrelated = {
      id: "unrelated",
      label: "Unrelated",
      instruction: "Keep this style available too.",
    };
    fs.writeFileSync(legacyPath, JSON.stringify({
      style: "tradeoff",
      customStyles: [tradeoff, unrelated],
    }));

    const saved = saveSettings({ style: "tradeoff" }, {
      env,
      home,
      legacyPath,
      dirty: ["style"],
    });
    assert.equal(saved.ok, true);
    const file = JSON.parse(fs.readFileSync(userSettingsPath(env, home), "utf8"));
    assert.equal(file.style, "tradeoff");
    assert.deepEqual(file.customStyles, [tradeoff, unrelated]);

    const loaded = loadSettings({ env, home, legacyPath });
    assert.equal(loaded.settings.style, "tradeoff");
    assert.deepEqual(loaded.settings.customStyles, [tradeoff, unrelated]);
    assert.equal(loaded.settings.customStyles.length, 2);
    assert.deepEqual(loaded.invalid, []);
  });
});

test("a dirty custom style persists its definition from effective input settings", async () => {
  await withTemp(async (directory) => {
    const env = { XDG_CONFIG_HOME: path.join(directory, "config") };
    const home = path.join(directory, "home");
    const tradeoff = {
      id: "tradeoff",
      label: "Trade-off",
      instruction: "Name both options.",
    };

    const saved = saveSettings(
      { style: "tradeoff", customStyles: [tradeoff] },
      { env, home, dirty: ["style"] },
    );
    assert.equal(saved.ok, true);
    const file = JSON.parse(fs.readFileSync(userSettingsPath(env, home), "utf8"));
    assert.equal(file.style, "tradeoff");
    assert.deepEqual(file.customStyles, [tradeoff]);
  });
});

test("saving a built-in style does not add customStyles", async () => {
  await withTemp(async (directory) => {
    const env = { XDG_CONFIG_HOME: path.join(directory, "config") };
    const home = path.join(directory, "home");
    const legacyPath = path.join(directory, "legacy.json");
    fs.writeFileSync(legacyPath, JSON.stringify({
      style: "tradeoff",
      customStyles: [{
        id: "tradeoff",
        label: "Trade-off",
        instruction: "Name both options.",
      }],
    }));

    const saved = saveSettings({ style: "walk" }, {
      env,
      home,
      legacyPath,
      dirty: ["style"],
    });
    assert.equal(saved.ok, true);
    const file = JSON.parse(fs.readFileSync(userSettingsPath(env, home), "utf8"));
    assert.equal(file.style, "walk");
    assert.equal("customStyles" in file, false);

    const loaded = loadSettings({ env, home, legacyPath });
    assert.equal(loaded.settings.style, "walk");
  });
});

test("a dirty save preserves other user fields and unknown keys", async () => {
  await withTemp(async (directory) => {
    const env = { XDG_CONFIG_HOME: path.join(directory, "config") };
    const home = path.join(directory, "home");
    const userPath = userSettingsPath(env, home);
    fs.mkdirSync(path.dirname(userPath), { recursive: true });
    fs.writeFileSync(userPath, JSON.stringify({
      version: 1,
      notify: "toast",
      style: "walk",
      futureOption: { enabled: true },
    }));

    const saved = saveSettings(
      { notify: "quiet", recentMessages: 2, style: "challenge" },
      { env, home, dirty: ["notify", "recentMessages"] },
    );
    assert.equal(saved.ok, true);
    const file = JSON.parse(fs.readFileSync(userPath, "utf8"));
    assert.equal(file.notify, "quiet");
    assert.equal(file.recentMessages, 2);
    assert.equal(file.style, "walk");
    assert.deepEqual(file.futureOption, { enabled: true });

    const loaded = loadSettings({ env, home });
    assert.equal(loaded.settings.notify, "quiet");
    assert.equal(loaded.settings.recentMessages, 2);
    assert.equal(loaded.settings.style, "walk");
  });
});

test("settingsForQuickAsk returns exactly the quick defaults", () => {
  const source = {
    quickScope: "blank",
    style: "tradeoff",
    customStyles: [TRADEOFF],
    model: { providerID: "p", id: "m" },
  };
  const quick = settingsForQuickAsk(source);
  assert.deepEqual(quick, {
    quickScope: "blank",
    style: "tradeoff",
    model: { providerID: "p", id: "m" },
  });
  quick.model.id = "changed";
  assert.equal(source.model.id, "m");
});
