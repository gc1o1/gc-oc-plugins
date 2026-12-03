import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { BUILTIN_STYLES, normalizeStyle } from "./prompt.js";
import { utf8Bytes } from "./text.js";

export const SETTINGS_VERSION = 1;

const DEFAULTS = {
  version: 1,
  quickScope: "nearby",
  style: "direct",
  model: "inherit",
  presentation: "auto",
  notify: "footer",
  recentMessages: 6,
  customStyles: [],
};

// Keep console/inspect output machine-readable JSON as well as the object.
Object.defineProperty(DEFAULTS, inspect.custom, {
  enumerable: false,
  value() {
    return JSON.stringify({ ...this, customStyles: Array.from(this.customStyles) });
  },
});

export const DEFAULT_SETTINGS = Object.freeze(DEFAULTS);
Object.freeze(DEFAULTS.customStyles);

const FIELD_ORDER = [
  "version",
  "quickScope",
  "style",
  "model",
  "presentation",
  "notify",
  "recentMessages",
  "customStyles",
];

const STYLE_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function has(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function cloneJson(value) {
  if (value === undefined) return null;
  try {
    return structuredClone(value);
  } catch {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch {
      return null;
    }
  }
}

function defaultSettings() {
  return {
    version: SETTINGS_VERSION,
    quickScope: DEFAULTS.quickScope,
    style: DEFAULTS.style,
    model: DEFAULTS.model,
    presentation: DEFAULTS.presentation,
    notify: DEFAULTS.notify,
    recentMessages: DEFAULTS.recentMessages,
    customStyles: [],
  };
}

function orderedInvalid(fields) {
  const set = new Set(fields);
  return FIELD_ORDER.filter((field) => set.has(field));
}

function absoluteDir(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return null;
  return trimmed;
}

function homeDir(home) {
  if (typeof home === "string" && home.trim()) return home.trim();
  return homedir();
}

/** `$XDG_CONFIG_HOME/opencode/plugin-options/better-btw.json`, else ~/.config. */
export function userSettingsPath(env = process.env, home = homedir()) {
  const base = absoluteDir(env?.XDG_CONFIG_HOME) ?? path.join(homeDir(home), ".config");
  return path.join(base, "opencode", "plugin-options", "better-btw.json");
}

function validModel(value) {
  if (value === "inherit") return "inherit";
  if (!isPlainObject(value)) return null;
  const providerID = typeof value.providerID === "string" ? value.providerID.trim() : "";
  const id = typeof value.id === "string" ? value.id.trim() : "";
  if (!providerID || !id) return null;
  const model = { providerID, id };
  if (has(value, "variant")) {
    if (typeof value.variant !== "string" || !value.variant.trim()) return null;
    model.variant = value.variant.trim();
  }
  return model;
}

function validCustomStyle(entry) {
  if (!isPlainObject(entry)) return null;
  const id = typeof entry.id === "string" ? entry.id : "";
  if (!STYLE_ID.test(id) || has(BUILTIN_STYLES, id)) return null;
  const label = typeof entry.label === "string" ? entry.label : "";
  const labelLength = Array.from(label).length;
  if (labelLength === 0 || labelLength > 32) return null;
  const instruction = typeof entry.instruction === "string" ? entry.instruction : "";
  if (!instruction.trim() || utf8Bytes(instruction) > 1024) return null;
  return { id, label, instruction };
}

/**
 * A usable custom style list, or null when the field is unusable as a whole.
 * Individual bad entries are dropped and reported; the field still supplies
 * its valid subset so one typo cannot discard the rest.
 */
function validateCustomStyles(input) {
  if (!Array.isArray(input) || input.length > 20) return null;
  const styles = [];
  const seen = new Set();
  for (const entry of input) {
    const valid = validCustomStyle(entry);
    if (!valid || seen.has(valid.id)) continue;
    seen.add(valid.id);
    styles.push(valid);
  }
  return { styles, changed: styles.length !== input.length };
}

/**
 * Validate one raw layer independently. Only fields that are present and valid
 * appear in `values`; invalid fields fall through to a lower layer.
 */
function validateLayer(raw) {
  const values = {};
  const invalid = [];
  let styleCandidate;
  if (!isPlainObject(raw)) return { values, invalid, styleCandidate };

  if (has(raw, "version")) {
    if (raw.version === 1) values.version = 1;
    else invalid.push("version");
  }
  if (has(raw, "quickScope")) {
    if (raw.quickScope === "nearby" || raw.quickScope === "blank") values.quickScope = raw.quickScope;
    else invalid.push("quickScope");
  }
  if (has(raw, "style")) styleCandidate = raw.style;
  if (has(raw, "model")) {
    const model = validModel(raw.model);
    if (model) values.model = model;
    else invalid.push("model");
  }
  if (has(raw, "presentation")) {
    if (raw.presentation === "auto" || raw.presentation === "fullscreen") {
      values.presentation = raw.presentation;
    } else {
      invalid.push("presentation");
    }
  }
  if (has(raw, "notify")) {
    if (raw.notify === "footer" || raw.notify === "quiet" || raw.notify === "toast") {
      values.notify = raw.notify;
    } else {
      invalid.push("notify");
    }
  }
  if (has(raw, "recentMessages")) {
    if (Number.isInteger(raw.recentMessages) && raw.recentMessages >= 1 && raw.recentMessages <= 6) {
      values.recentMessages = raw.recentMessages;
    } else {
      invalid.push("recentMessages");
    }
  }
  if (has(raw, "customStyles")) {
    const custom = validateCustomStyles(raw.customStyles);
    if (custom) {
      values.customStyles = custom.styles;
      if (custom.changed) invalid.push("customStyles");
    } else {
      invalid.push("customStyles");
    }
  }
  return { values, invalid, styleCandidate };
}

/**
 * Normalize one settings object over the defaults. Fields are validated
 * independently; an invalid field keeps its default instead of rejecting the
 * file. Unknown fields are ignored.
 */
export function normalizeSettings(raw) {
  const settings = defaultSettings();
  if (!isPlainObject(raw)) return { settings, invalid: [] };

  const layer = validateLayer(raw);
  const customs = layer.values.customStyles ?? [];
  Object.assign(settings, layer.values);
  settings.customStyles = customs;
  settings.version = SETTINGS_VERSION;

  const invalid = [...layer.invalid];
  if (layer.styleCandidate !== undefined) {
    const resolved = normalizeStyle(layer.styleCandidate, customs);
    if (resolved) settings.style = resolved.id;
    else invalid.push("style");
  }
  const finalStyle = normalizeStyle(settings.style, settings.customStyles);
  if (!finalStyle) {
    settings.style = "direct";
    invalid.push("style");
  }
  return { settings, invalid: orderedInvalid(invalid) };
}

function readLayer(name, file, readFile, errors) {
  try {
    const raw = readFile(file, "utf8");
    const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed)) {
      errors.push(`${name} settings: expected a JSON object at ${file}`);
      return { name, raw: null };
    }
    return { name, raw: parsed };
  } catch (error) {
    if (error?.code !== "ENOENT") {
      errors.push(`${name} settings: ${error?.message ?? String(error)}`);
    }
    return { name, raw: null };
  }
}

/**
 * Load settings from defaults → legacy → user file → registration options.
 * Each field takes the first valid value in that order. Missing or corrupt
 * files are reported but never throw and never block registration.
 */
export function loadSettings({
  options = {},
  env = process.env,
  home = homedir(),
  legacyPath,
  readFile = fs.readFileSync,
} = {}) {
  const errors = [];
  const optionRaw = isPlainObject(options) ? { ...options } : {};
  const enabled = optionRaw.enabled !== false;
  delete optionRaw.enabled;

  const layers = [];
  if (typeof legacyPath === "string" && legacyPath.trim()) {
    layers.push(readLayer("legacy", legacyPath.trim(), readFile, errors));
  }
  layers.push(readLayer("user", userSettingsPath(env, home), readFile, errors));
  layers.push({ name: "options", raw: optionRaw });

  const passes = layers.map((layer) => ({
    name: layer.name,
    raw: layer.raw,
    pass: validateLayer(layer.raw),
  }));

  // Style ids must resolve against the custom styles that actually win, not
  // merely the list in the same layer.
  let effectiveCustoms = [];
  for (const item of passes) {
    if (item.pass.values.customStyles) effectiveCustoms = item.pass.values.customStyles;
  }
  for (const item of passes) {
    if (item.pass.styleCandidate === undefined) continue;
    const resolved = normalizeStyle(item.pass.styleCandidate, effectiveCustoms);
    if (resolved) item.pass.values.style = resolved.id;
    else if (!item.pass.invalid.includes("style")) item.pass.invalid.push("style");
  }

  const settings = defaultSettings();
  const sources = ["defaults"];
  const invalid = [];
  for (const item of passes) {
    Object.assign(settings, item.pass.values);
    invalid.push(...item.pass.invalid);
    if (Object.keys(item.pass.values).length > 0) sources.push(item.name);
  }
  settings.version = SETTINGS_VERSION;

  const finalStyle = normalizeStyle(settings.style, settings.customStyles);
  if (!finalStyle) {
    settings.style = "direct";
    invalid.push("style");
  }

  return {
    settings,
    sources,
    invalid: orderedInvalid(invalid),
    errors,
    enabled,
  };
}

const SAVE_FIELDS = new Set(FIELD_ORDER);

function readUserDocument(file, readFileSync) {
  try {
    const raw = readFileSync(file, "utf8");
    const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : {};
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
}

function styleSources(input, existing, legacy) {
  const sources = [];
  if (Array.isArray(input.customStyles)) sources.push(input.customStyles);
  if (Array.isArray(existing.customStyles)) sources.push(existing.customStyles);
  if (Array.isArray(legacy?.customStyles)) sources.push(legacy.customStyles);
  return sources;
}

/** The one validated definition a dirty custom style needs, if available. */
function findStyleDefinition(id, sources) {
  if (typeof id !== "string" || Object.hasOwn(BUILTIN_STYLES, id)) return null;
  for (const list of sources) {
    for (const entry of list) {
      const resolved = normalizeStyle(id, [entry]);
      if (resolved && resolved.id === id) return resolved;
    }
  }
  return null;
}

/** Deduplicate by id, preserving first-seen order (user/effective wins). */
function dedupeStyles(list) {
  const seen = new Set();
  const out = [];
  for (const entry of Array.isArray(list) ? list : []) {
    if (!entry || typeof entry !== "object" || typeof entry.id !== "string") continue;
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    out.push(entry);
  }
  return out;
}

/**
 * Merge only the caller's dirty top-level keys into the existing user file.
 * Only those keys are normalized; untouched fields are copied verbatim,
 * including invalid raw values, so loader fallback still reaches
 * legacy/defaults. Keys the schema does not know are carried through.
 *
 * A dirty custom style also persists the complete effective `customStyles`
 * list: input customStyles when supplied, otherwise existing user entries plus
 * legacy entries, deduped by id with user/effective entries winning.
 */
function dirtySettingsDocument(settings, existing, dirty, legacy) {
  const input = isPlainObject(settings) ? settings : {};
  const partial = {};
  for (const key of dirty) {
    if (typeof key === "string" && SAVE_FIELDS.has(key) && has(input, key)) {
      partial[key] = cloneJson(input[key]);
    }
  }

  const sources = styleSources(input, existing, legacy);
  const definition = has(partial, "style")
    ? findStyleDefinition(partial.style, sources)
    : null;

  // A dirty custom style needs its definition as validation context. Existing
  // custom styles remain untouched unless customStyles itself is dirty.
  const validationInput = { ...partial };
  if (definition && !has(partial, "customStyles")) {
    validationInput.customStyles = [definition];
  }
  const result = normalizeSettings(validationInput);
  const invalid = new Set(result.invalid);
  const written = {};
  for (const key of Object.keys(partial)) {
    if (key === "version" || invalid.has(key)) continue;
    written[key] = result.settings[key];
  }

  if (has(written, "style") && definition) {
    let current;
    if (Array.isArray(written.customStyles)) {
      current = dedupeStyles(written.customStyles);
    } else if (Array.isArray(input.customStyles)) {
      current = dedupeStyles(input.customStyles);
    } else {
      current = dedupeStyles([
        ...(Array.isArray(existing.customStyles) ? existing.customStyles : []),
        ...(Array.isArray(legacy?.customStyles) ? legacy.customStyles : []),
      ]);
    }
    const index = current.findIndex(
      (entry) => entry && typeof entry === "object" && entry.id === definition.id,
    );
    if (index === -1) current.push(definition);
    else if (!normalizeStyle(definition.id, [current[index]])) current[index] = definition;
    written.customStyles = current;
  }

  return { ...existing, ...written, version: SETTINGS_VERSION };
}

/**
 * Follow the symlink chain to the final write target without ever replacing a
 * link. Relative targets resolve against the current link's directory; loops
 * and chains deeper than 10 links are errors.
 */
function resolveSaveTarget(userPath, lstatSync, readlinkSync) {
  let current = userPath;
  const seen = new Set();
  let depth = 0;
  while (true) {
    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      return current;
    }
    if (!info || typeof info.isSymbolicLink !== "function" || !info.isSymbolicLink()) {
      return current;
    }
    if (seen.has(current)) throw new Error(`Settings symlink loop at ${current}`);
    seen.add(current);
    if (depth >= 10) throw new Error(`Settings symlink chain exceeds 10 links at ${current}`);
    depth += 1;
    const link = String(readlinkSync(current));
    current = path.isAbsolute(link) ? link : path.resolve(path.dirname(current), link);
  }
}

/**
 * Save settings to the user config path atomically, creating parents and a
 * same-directory 0600 temp before rename. Existing symlinks survive, including
 * dangling ones: lstat/readlink resolve the target and its parent is created.
 *
 * `deps.dirty` is an optional array of top-level setting names. When present,
 * only those keys are written: existing user JSON is read and merged, unknown
 * keys are preserved, and the merged document is validated. A dirty custom
 * style also persists exactly the one definition it references, sourced from
 * the input, the user file, `deps.legacy` or `deps.legacyPath`. Without
 * `dirty`, the full normalized document is written for backward compatibility.
 */
export function saveSettings(settings, deps = {}) {
  const {
    env = process.env,
    home = homedir(),
    mkdirSync = fs.mkdirSync,
    writeFileSync = fs.writeFileSync,
    renameSync = fs.renameSync,
    chmodSync = fs.chmodSync,
    lstatSync = fs.lstatSync,
    readlinkSync = fs.readlinkSync,
    readFileSync = fs.readFileSync,
    legacy,
    legacyPath,
    dirty,
  } = deps;

  const userPath = userSettingsPath(env, home);
  let temp = null;
  try {
    let document;
    if (Array.isArray(dirty)) {
      let legacyDocument = isPlainObject(legacy) ? legacy : null;
      if (!legacyDocument && typeof legacyPath === "string" && legacyPath.trim()) {
        try {
          legacyDocument = readUserDocument(legacyPath.trim(), readFileSync);
        } catch {
          legacyDocument = null;
        }
      }
      document = dirtySettingsDocument(
        settings,
        readUserDocument(userPath, readFileSync),
        dirty,
        legacyDocument,
      );
    } else {
      document = normalizeSettings(settings).settings;
    }
    const target = resolveSaveTarget(userPath, lstatSync, readlinkSync);
    const directory = path.dirname(target);
    mkdirSync(directory, { recursive: true });
    temp = path.join(
      directory,
      `.better-btw-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.tmp`,
    );
    writeFileSync(temp, `${JSON.stringify(document, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(temp, 0o600);
    } catch {
      // The create mode already requests 0600; a chmod denial is not a reason
      // to lose the user's settings write.
    }
    renameSync(temp, target);
    return { ok: true, path: userPath };
  } catch (error) {
    if (temp) {
      try {
        fs.unlinkSync(temp);
      } catch {
        // Best effort; the rename may already have consumed it.
      }
    }
    return { ok: false, error: { code: "write_failed", message: error?.message ?? String(error) } };
  }
}

/** The three values that define a quick `/bbtw <question>` submission. */
export function settingsForQuickAsk(settings) {
  const normalized = normalizeSettings(settings).settings;
  return {
    quickScope: normalized.quickScope,
    style: normalized.style,
    model: cloneJson(normalized.model),
  };
}
