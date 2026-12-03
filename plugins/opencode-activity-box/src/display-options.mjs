// Display options for opencode-activity-box: the glyph background mode, the
// shading ramp, the per-action glyph remaps and the per-action glyph colors.
// Pure data + normalization lives here, next to the options-file plumbing, so
// the menu model, the sidebar and the full-screen viewer all read one schema.
//
// Stored shape (all fields optional; defaults apply when absent):
//
//   {
//     "glyphBackground": "time" | "cost" | "off",
//     "glyphRamp": "black-red" | "blue-red" | ...,
//     "glyphs": { "shell": "$", "thought": "*", ... },
//     "glyphColors": { "shell": { "fg": "green", "bg": "#112233" }, ... }
//   }
//
// `glyphRamp` picks the palette that paints the heat tile in BOTH shaded
// modes (`time` and `cost`). `glyphs` holds only explicit overrides keyed by
// GLYPH_ACTIONS' `key` (action categories plus the `failure`/`running` status
// decorations); an absent, invalid, wide or multi-cell value falls
// back to the action's default. `glyphColors` holds per-action foreground
// and background colors: foregrounds paint in every mode, while backgrounds
// paint only when `glyphBackground` is "off" because a shaded mode reserves
// the background for its ramp tile. They are stored and validated in every
// mode so switching the shading off restores a saved background. Precedence
// is registration options > the user options file
// ($XDG_CONFIG_HOME/opencode/plugin-options/opencode-activity-box.json, with
// ~/.config as a fallback) > the adjacent options.json > these defaults.

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"

import {
  ACTION_TONES,
  DEFAULT_RAMP,
  DEFAULT_STATUS_GLYPHS,
  DEFAULT_TONE,
  GLYPH_RAMPS,
  RAMP_NAMES,
  cellWidth,
  hexColor,
  toneForAction,
} from "./activity-items.mjs"

// Re-exported so the menu and the TUI import the whole schema from one place.
export { ACTION_TONES, DEFAULT_RAMP, DEFAULT_TONE, GLYPH_RAMPS, RAMP_NAMES, toneForAction }

const PLUGIN = "opencode-activity-box"

// Action categories and the default one-cell glyph each one draws, followed
// by the two STATUS decorations (failure and in-flight). The keys are stable
// option names; the defaults are also the `item.icon` characters
// activityItems()/toolIcon() emit, which is how a remap finds its category.
// Status entries are decoration PREFIXES (`Xr`, `…g`), not actions: they are
// listed after every action category so an action glyph always wins a
// collision in KEY_BY_DEFAULT and in glyph parsing.
export const GLYPH_ACTIONS = Object.freeze([
  { key: "shell", label: "Shell", glyph: ">" },
  { key: "thought", label: "Thought", glyph: "@" },
  { key: "reply", label: "Reply", glyph: "\u00bb" },
  { key: "read", label: "Read", glyph: "r" },
  { key: "edit", label: "Edit", glyph: "\u0394" },
  { key: "todo", label: "Todo", glyph: "*" },
  { key: "grep", label: "Grep", glyph: "g" },
  { key: "glob", label: "Glob", glyph: "o" },
  { key: "webfetch", label: "Webfetch", glyph: "f" },
  { key: "websearch", label: "Websearch", glyph: "s" },
  { key: "skill", label: "Skill", glyph: "k" },
  { key: "task", label: "Task/subagent", glyph: "t" },
  { key: "question", label: "Question", glyph: "?" },
  { key: "execute", label: "Execute", glyph: "x" },
  { key: "compress", label: "Compress", glyph: "c" },
  { key: "request", label: "Request marker", glyph: ":" },
  { key: "failure", label: "Failure", glyph: DEFAULT_STATUS_GLYPHS.failure, status: true },
  { key: "running", label: "Running", glyph: DEFAULT_STATUS_GLYPHS.running, status: true },
])

export const DEFAULT_GLYPHS = Object.freeze(
  Object.fromEntries(GLYPH_ACTIONS.map((action) => [action.key, action.glyph])),
)

const ACTION_GLYPH_VALUES = new Set(
  GLYPH_ACTIONS.filter((action) => !action.status).map((action) => action.glyph),
)
const ACTION_KEY_BY_GLYPH = new Map(
  GLYPH_ACTIONS.filter((action) => !action.status).map((action) => [action.glyph, action.key]),
)
// Action glyphs are installed first and status decorations only fill a free
// character, so `r` always means read even when the user remaps failure to
// `r` (that override is dropped by sanitizeGlyphOverrides; see its docs).
const KEY_BY_DEFAULT = new Map()
for (const action of GLYPH_ACTIONS) {
  if (!KEY_BY_DEFAULT.has(action.glyph)) KEY_BY_DEFAULT.set(action.glyph, action.key)
}
const KNOWN_KEYS = new Set(GLYPH_ACTIONS.map((action) => action.key))
const STATUS_KEYS = new Set(
  GLYPH_ACTIONS.filter((action) => action.status).map((action) => action.key),
)

// Background modes, in menu order. `time` is the long-standing duration heat
// ramp; `cost` shades by the request's charged cost; `off` paints no tile.
export const BACKGROUND_MODES = Object.freeze(["off", "time", "cost"])
export const DEFAULT_BACKGROUND = "time"

// Named colors accepted in `glyphColors` (and offered by the menu's color
// cycle). The names map to plain RGB hex so the stored value reads the same
// on every host theme and the renderer/test math has one representation.
export const NAMED_COLORS = Object.freeze({
  black: "#000000",
  white: "#ffffff",
  red: "#ff0000",
  green: "#00ff00",
  yellow: "#ffff00",
  blue: "#0000ff",
  magenta: "#ff00ff",
  cyan: "#00ffff",
  gray: "#808080",
  grey: "#808080",
  orange: "#ff8c00",
  purple: "#800080",
})

export const COLOR_NAMES = Object.freeze(Object.keys(NAMED_COLORS))

// Concrete per-category foreground colours, as palette tokens. The menu
// resolves an unset colour slot to the same token and glyphPaint() paints
// that token's hex, so a row always names, selects and displays the colour
// the glyph actually wears rather than a placeholder or a theme tone.
// Question prompts and failures draw the eye in red, in-flight calls use
// yellow, agent replies use white, the `:` request marker keeps its
// established orange, and every other action uses green.
export const DEFAULT_ACTION_COLORS = Object.freeze({
  question: "red",
  failure: "red",
  running: "yellow",
  reply: "white",
  request: "orange",
})
export const DEFAULT_ACTION_COLOR = "green"

/** The concrete palette token a category defaults to; every action without
 * its own entry defaults to green. */
export function defaultColorFor(key) {
  return Object.hasOwn(DEFAULT_ACTION_COLORS, key) ? DEFAULT_ACTION_COLORS[key] : DEFAULT_ACTION_COLOR
}

export const DISPLAY_DEFAULTS = Object.freeze({
  glyphBackground: DEFAULT_BACKGROUND,
  glyphRamp: DEFAULT_RAMP,
  glyphs: Object.freeze({}),
  glyphColors: Object.freeze({}),
})

// cellWidth() is the plugin's layout approximation: it marks the main CJK and
// fullwidth ranges as two cells, but some East-Asian-wide BMP code points are
// left at one (⌚ U+231A, ⏰ U+23F0, ...). Glyph validation promises one
// terminal cell, so it also rejects BMP emoji-presentation characters and the
// non-emoji wide ranges the layout table omits. Ambiguous-width characters
// (→, Δ, », ...) stay valid: terminals render them in one cell in the
// plugin's default non-CJK locale, and they include existing defaults and
// examples.
const STRICT_WIDE = /[\u2329\u232a\ua960-\ua97c\ufe10-\ufe19]|\p{Emoji_Presentation}/u

/**
 * The first single-cell character of `value`, or null when there is none.
 * Surrounding whitespace is ignored; a multi-character string falls back to
 * its first cell (`"ab"` -> `"a"`). Acceptance is by terminal cell width, not
 * code point: a character whose width is not exactly one (wide/fullwidth,
 * emoji-presentation, astral, combining or control) is rejected, and the
 * caller keeps the action's default.
 */
export function glyphCharInput(value) {
  const text = String(value ?? "").trim()
  if (!text) return null
  const ch = [...text][0]
  if (!ch) return null
  const code = ch.codePointAt(0)
  if (code < 0x21 || code > 0xffff) return null
  if (/[\p{C}\p{M}]/u.test(ch)) return null
  if (cellWidth(ch) !== 1 || STRICT_WIDE.test(ch)) return null
  return ch
}

/** Filter a raw glyph-override bag to known keys and valid single-cell
 * characters. Unknown keys are dropped here (saveDisplayOptions preserves them
 * in the file for forward compatibility). By default a value equal to the
 * action's default is dropped too, because the stored bag holds overrides
 * only; `keepDefaults` keeps it so a registration can still pin an action
 * back to its default over a user file value (resolveDisplayOptions).
 *
 * A status decoration (failure/running) that collides with a real action
 * glyph is dropped as well: `r` must keep meaning read, not failure, so the
 * action wins and the status keeps its stock decoration. This makes the
 * remap deterministic for every stored value, old or new. */
export function sanitizeGlyphOverrides(raw, { keepDefaults = false } = {}) {
  const out = {}
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out
  for (const [key, value] of Object.entries(raw)) {
    if (!KNOWN_KEYS.has(key)) continue
    const ch = glyphCharInput(value)
    if (!ch) continue
    if (STATUS_KEYS.has(key) && ACTION_GLYPH_VALUES.has(ch)) continue
    if (!keepDefaults && ch === DEFAULT_GLYPHS[key]) continue
    out[key] = ch
  }
  return out
}

/** Normalize one stored/entered color to its canonical token: a lowercase
 * named palette entry (`"red"`, `"grey"`) or lowercase `#rrggbb`. Only the
 * documented forms are accepted — a named palette color, `#rgb` or
 * `#rrggbb`. `rgb()`/`rgba()` strings, alpha hex (`#rrggbbaa`, `#rgba`),
 * wrong-length hex, internal whitespace and control characters are rejected
 * (no silent alpha drop or loose parsing). The empty string marks an absent
 * value; anything unrecognized (including legacy words) also yields "" and
 * never throws, so callers can treat "" as "no stored colour" and fall back
 * to the category default. */
export function colorInput(value) {
  if (typeof value !== "string") return ""
  const text = value.trim().toLowerCase()
  if (!text) return ""
  if (Object.hasOwn(NAMED_COLORS, text)) return text
  if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/.test(text)) return ""
  return hexColor(text)
}

/** The paint value for a stored color token: named palette entries become
 * their hex, explicit hex passes through, and "" stays "" (no paint). */
export function paintColor(value) {
  const token = colorInput(value)
  if (!token) return ""
  return Object.hasOwn(NAMED_COLORS, token) ? NAMED_COLORS[token] : token
}

/** Filter a raw per-action color bag to known action keys and valid colors.
 * A slot whose value is invalid is dropped; an action with no valid slot
 * disappears. Unknown action keys are dropped here but preserved in the file
 * by saveDisplayOptions for forward compatibility. Colors are kept in every
 * background mode: a foreground paints in every mode, a background only when
 * shading is off, and persisting both while shaded is what makes switching
 * back restore the user's choice. */
export function sanitizeGlyphColors(raw) {
  const out = {}
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out
  for (const [key, value] of Object.entries(raw)) {
    if (!KNOWN_KEYS.has(key)) continue
    if (!value || typeof value !== "object" || Array.isArray(value)) continue
    const entry = {}
    for (const slot of ["fg", "bg"]) {
      const color = colorInput(value[slot])
      if (color) entry[slot] = color
    }
    if (Object.keys(entry).length) out[key] = entry
  }
  return out
}

/** Normalize one raw options bag into the stored display shape (overrides
 * only, defaults filled in for absent/invalid values). */
export function sanitizeDisplayOptions(raw) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  const mode = BACKGROUND_MODES.includes(source.glyphBackground)
    ? source.glyphBackground
    : DEFAULT_BACKGROUND
  const ramp = RAMP_NAMES.includes(source.glyphRamp) ? source.glyphRamp : DEFAULT_RAMP
  return {
    glyphBackground: mode,
    glyphRamp: ramp,
    glyphs: sanitizeGlyphOverrides(source.glyphs),
    glyphColors: sanitizeGlyphColors(source.glyphColors),
  }
}

/** Full effective glyph map: defaults overlaid with the display's overrides. */
export function effectiveGlyphs(display) {
  return { ...DEFAULT_GLYPHS, ...sanitizeGlyphOverrides(display?.glyphs) }
}

/** Effective background mode (invalid/absent -> `time`). */
export function effectiveBackground(display) {
  return sanitizeDisplayOptions(display).glyphBackground
}

/** Effective shading ramp name (invalid/absent -> `black-red`). */
export function effectiveRamp(display) {
  return sanitizeDisplayOptions(display).glyphRamp
}

/** Effective per-action colors (invalid/absent -> `{}`). */
export function effectiveGlyphColors(display) {
  return sanitizeGlyphColors(display?.glyphColors)
}

// The status (failure/running) a single icon cell names, or "". An action
// glyph always wins: a configured decoration that happens to equal a stock
// action glyph is never treated as a status here (the schema drops such an
// override, but raw/legacy values must stay deterministic too).
function statusKeyForChar(ch, display) {
  if (!ch || ACTION_KEY_BY_GLYPH.has(ch)) return ""
  const glyphs = effectiveGlyphs(display)
  // The stock prefix still parses while a remap is active: activityItems()
  // builds item icons before the display is known, so an "Xr" item must keep
  // resolving even when the user paints failures `!`.
  if (ch === DEFAULT_STATUS_GLYPHS.failure || ch === glyphs.failure) return "failure"
  if (ch === DEFAULT_STATUS_GLYPHS.running || ch === glyphs.running) return "running"
  return ""
}

// Parse one item icon into its action category and its status decoration.
// `item.icon` is either a bare action/unknown glyph (`r`, `Δ`, `f`) or a
// status-decorated tool icon: the decoration cell followed by the base action
// glyph (`Xr`, `…g`, or the configured `!r`/`~g`). A bare decoration stays
// unknown (no action). Both lookups are deterministic; an action glyph in the
// first cell always wins over a colliding decoration.
function parseGlyphIcon(icon, display) {
  const chars = [...String(icon ?? "")]
  if (chars.length === 0) return { action: "", status: "" }
  const direct = ACTION_KEY_BY_GLYPH.get(chars[0]) ?? ""
  if (chars.length < 2) return { action: direct, status: "" }
  const status = statusKeyForChar(chars[0], display)
  if (!status) return { action: direct, status: "" }
  const action = ACTION_KEY_BY_GLYPH.get(chars[1])
  if (!action) return { action: direct, status: "" }
  return { action, status }
}

/** Action category key for an item's original icon, or "" for characters
 * outside the known action set (an unknown tool's initial). Remapped glyphs
 * must be resolved from the original icon, not the displayed character.
 * Tool icons whose status replaced the first cell (`X` failure, `…` in
 * flight, or their configured remaps) carry the base action glyph as a
 * decoration after it (`Xr`, `…r`, `!g`); the decoration is stripped here so
 * the base action is still recoverable. A bare `X`/`…` stays unknown, and an
 * action glyph always wins over a colliding configured decoration. `display`
 * is the display-options bag (or an effective glyph map) whose configured
 * failure/running glyphs are accepted alongside the stock ones. */
export function glyphActionKey(icon, display) {
  return parseGlyphIcon(icon, display).action
}

/** Status category key (`failure`/`running`) for a decorated tool icon, or
 * "" for a plain action glyph. The renderers use this as the paint key for a
 * status-decorated cell, so the failure/running colour rows apply to it; the
 * base action from glyphActionKey() remains the per-slot fallback. Same
 * configured/stock prefix rules as glyphActionKey. */
export function glyphStatusKey(icon, display) {
  return parseGlyphIcon(icon, display).status
}

/**
 * The paint for one glyph cell, as `{ mode, ramp, fg, bg }`.
 *
 * - `fg`: the action's configured foreground, in EVERY mode. When the slot is
 *   unset (or only its fallback is), it resolves to the category's concrete
 *   default palette colour via `defaultColorFor` and `paintColor` — the same
 *   token the display menu names and selects, so the shown colour is always
 *   the painted one. `tone` is accepted for caller compatibility and is used
 *   only as a last-resort ink if the palette cannot resolve; it never decides
 *   an unset category's colour. In a shaded mode the foreground is the ink
 *   the tile is capped for: `rampTile` darkens the ramp to keep that ink
 *   readable, but it never substitutes a different colour. If the ink is too
 *   dark for even the ramp's darkest tile, the user's colour still wins (the
 *   glyph may be hard to read, but an explicit choice outranks the
 *   readability cap), exactly as an unparseable ink does for the default
 *   colours.
 * - `bg`: the action's configured background, only in `off` mode. A shaded
 *   mode owns the background with its ramp tile, so a stored per-action `bg`
 *   is kept but not painted there.
 * - `fallback` is an optional second category whose slots fill in where
 *   `action` has none: a status-decorated cell passes the base action here,
 *   so a failure/running foreground wins when set while an untouched status
 *   row still keeps the action's colours.
 *
 * `bg` is `undefined` rather than null so it drops straight into the host's
 * optional background prop. Unknown action keys paint the default green and
 * have no background.
 */
export function glyphPaint(display, action, tone = "", fallback = "") {
  const mode = effectiveBackground(display)
  const ramp = effectiveRamp(display)
  const colors = effectiveGlyphColors(display)
  const base = fallback && fallback !== action ? (colors[fallback] ?? {}) : {}
  const own = { ...base, ...(colors[action] ?? {}) }
  const ink = paintColor(defaultColorFor(action || fallback)) || tone
  return {
    mode,
    ramp,
    fg: own.fg ? paintColor(own.fg) : ink,
    bg: mode === "off" && own.bg ? paintColor(own.bg) : undefined,
  }
}

/**
 * Layer registered (plugin registration) options over a file options bag.
 * Registration wins per field: a valid registered mode or ramp overrides the
 * file's, and registered glyph/color overrides win per action key (per slot
 * for colors) while file overrides for other actions survive. A registered
 * glyph equal to the action's default is explicit intent, so it also masks a
 * file override (unlike a stored file value, a registration value is not an
 * override the menu wrote and can therefore legitimately name the default).
 */
export function resolveDisplayOptions(registered, file) {
  const base = sanitizeDisplayOptions(file)
  const reg = registered && typeof registered === "object" && !Array.isArray(registered) ? registered : {}
  const mode = BACKGROUND_MODES.includes(reg.glyphBackground) ? reg.glyphBackground : base.glyphBackground
  const ramp = RAMP_NAMES.includes(reg.glyphRamp) ? reg.glyphRamp : base.glyphRamp
  const glyphColors = { ...base.glyphColors }
  for (const [key, value] of Object.entries(sanitizeGlyphColors(reg.glyphColors))) {
    glyphColors[key] = { ...(glyphColors[key] ?? {}), ...value }
  }
  return {
    glyphBackground: mode,
    glyphRamp: ramp,
    glyphs: { ...base.glyphs, ...sanitizeGlyphOverrides(reg.glyphs, { keepDefaults: true }) },
    glyphColors,
  }
}

/** Map an original icon character to its configured glyph. Characters
 * outside the known action set (unknown-tool initials) pass through
 * unchanged; a stock status decoration (`X` failure, `…` in flight) resolves
 * to its configured failure/running glyph. `glyphs` is an effective map, as
 * returned by effectiveGlyphs(). An action glyph always wins over a
 * colliding configured decoration, because KEY_BY_DEFAULT installs the
 * actions first. */
export function remapGlyph(char, glyphs) {
  const key = KEY_BY_DEFAULT.get(char)
  const mapped = key ? glyphs?.[key] : undefined
  return mapped || char
}

// ---- options-file plumbing ------------------------------------------------

export function userOptionsPath(env = process.env, home = homedir()) {
  const base =
    typeof env.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME.trim()
      ? env.XDG_CONFIG_HOME.trim()
      : join(home, ".config")
  return join(base, "opencode", "plugin-options", `${PLUGIN}.json`)
}

/** `~/.config` fallback used when XDG_CONFIG_HOME points elsewhere and its
 * plugin-options file does not exist (read-only fallback; writes go to the
 * primary user path). */
export function legacyOptionsPath(home = homedir()) {
  return join(home, ".config", "opencode", "plugin-options", `${PLUGIN}.json`)
}

function readObject(path) {
  try {
    if (!existsSync(path)) return null
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function readOptionsFile(env = process.env, home = homedir()) {
  return (
    readObject(userOptionsPath(env, home)) ??
    readObject(legacyOptionsPath(home)) ??
    readObject(new URL("../options.json", import.meta.url)) ??
    {}
  )
}

export function readOptionsModel(env = process.env, home = homedir()) {
  const options = readOptionsFile(env, home)
  return typeof options.model === "string" ? options.model : ""
}

/** Effective display options for this run: registration options first, then
 * the user file chain, then defaults. */
export function readDisplayOptions(registered, env = process.env, home = homedir()) {
  return resolveDisplayOptions(registered, readOptionsFile(env, home))
}

// Atomic same-directory replace: a crash leaves the old file or the complete
// new one, never a half-written options file. The caller resolves symlinks
// first, so this always operates on a real file path. The replaced file keeps
// its existing permission bits (or 0o600 for a brand-new file); the temp is
// opened with `wx` so a stale temp can never be clobbered, and a `finally`
// removes it on any failure so no `*.tmp` litter survives a broken save.
function writeObjectAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  let mode = 0o600
  try {
    mode = statSync(path).mode & 0o7777
  } catch (error) {
    if (error?.code !== "ENOENT") throw error
  }
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode, flag: "wx" })
    // writeFileSync's mode is masked by umask; set it explicitly so the rename
    // lands with the exact preserved (or 0o600) mode.
    chmodSync(temp, mode)
    renameSync(temp, path)
  } finally {
    try {
      rmSync(temp, { force: true })
    } catch {}
  }
}

// The file an atomic replace must land on. A config path that is a symlink
// (the common dotfiles layout: ~/.config/... -> a repo file) must keep its
// link; writing the link path with temp+rename would replace the link itself
// and leave the target untouched. Resolve the link first, so the temp file
// lives in the target's directory and the link stays intact. A dangling link
// resolves relative to its own directory: the first save creates the target.
function writeTarget(path) {
  try {
    if (!lstatSync(path).isSymbolicLink()) return path
  } catch (error) {
    if (error?.code === "ENOENT") return path // nothing there yet
    throw error
  }
  try {
    return realpathSync(path)
  } catch (error) {
    if (error?.code !== "ENOENT") throw error
    const link = readlinkSync(path)
    return isAbsolute(link) ? link : resolve(dirname(path), link)
  }
}

/**
 * Persist the display options to the primary user path, preserving every
 * unrelated key (notably `model`) from the file being shadowed: the existing
 * primary file when there is one, otherwise the fallback chain that supplied
 * the active configuration (`~/.config`, then the adjacent `options.json`).
 * Without that fallback merge, the first save under an XDG path would hide a
 * `model` pin that only lived in the fallback. A symlinked settings path (a
 * dotfiles setup) is updated through its link: the resolved target is
 * replaced atomically and the link itself is left in place. Defaults (the
 * default background mode and the default ramp) are removed rather than
 * written, so future default changes apply to a user who never changed that
 * field. Per-action colors are stored only when the user picks one (the
 * category defaults are never written), so resetting the display removes
 * them and every row falls back to its default token. Unknown glyph/color keys
 * (from a newer version) are preserved.
 * Returns true on success; a write failure is reported to the caller and
 * leaves the in-memory options in effect.
 */
export function saveDisplayOptions(display, env = process.env, home = homedir()) {
  try {
    const clean = sanitizeDisplayOptions(display)
    const path = userOptionsPath(env, home)
    const next = { ...(readObject(path) ?? readOptionsFile(env, home)) }
    if (clean.glyphBackground === DEFAULT_BACKGROUND) delete next.glyphBackground
    else next.glyphBackground = clean.glyphBackground
    if (clean.glyphRamp === DEFAULT_RAMP) delete next.glyphRamp
    else next.glyphRamp = clean.glyphRamp
    const glyphs =
      next.glyphs && typeof next.glyphs === "object" && !Array.isArray(next.glyphs) ? { ...next.glyphs } : {}
    for (const key of KNOWN_KEYS) {
      if (clean.glyphs[key]) glyphs[key] = clean.glyphs[key]
      else delete glyphs[key]
    }
    if (Object.keys(glyphs).length) next.glyphs = glyphs
    else delete next.glyphs
    const glyphColors =
      next.glyphColors && typeof next.glyphColors === "object" && !Array.isArray(next.glyphColors)
        ? { ...next.glyphColors }
        : {}
    for (const key of KNOWN_KEYS) {
      if (clean.glyphColors[key]) glyphColors[key] = clean.glyphColors[key]
      else delete glyphColors[key]
    }
    if (Object.keys(glyphColors).length) next.glyphColors = glyphColors
    else delete next.glyphColors
    writeObjectAtomic(writeTarget(path), next)
    return true
  } catch {
    return false
  }
}

// ---- activity model picker (`m`) ------------------------------------------
// The viewer's `m` key chooses the model (and its reasoning-effort variant)
// used by the beautify/gist aux jobs. Both jobs re-read the `model` pin on
// every request (readOptionsModel), so persisting it here applies to the NEXT
// job without a reload or manual JSON editing. Effort is stored INSIDE the
// model string as an omp-style `provider/model:effort` suffix (the direct
// client splits it into its reasoning field); there is deliberately no
// top-level `effort`/`variant` key. These are pure helpers (no TUI/runtime
// imports) in the msg-summary/scheduler model-picker idiom.

const ACTIVITY_EFFORT_RE = /^[A-Za-z0-9._-]+$/

function activityRowModelID(model) {
  return String(model?.modelID || model?.id || "").trim()
}

function activityRowModelName(model) {
  const name = typeof model?.name === "string" ? model.name.trim() : ""
  return name || activityRowModelID(model)
}

function activityFoldCompare(a, b) {
  const x = String(a ?? "").toLowerCase()
  const y = String(b ?? "").toLowerCase()
  return x < y ? -1 : x > y ? 1 : 0
}

/** Enabled, usable models only (a provider and a model id are required),
 *  sorted by provider, then name, then model id (case-insensitive). `value` is
 *  the stable string index into the returned array so a filtered select can
 *  hand the same value back for lookup. `model` is the original catalog record. */
export function activityModelRows(models) {
  const list = (Array.isArray(models) ? models : []).filter(
    (model) =>
      model &&
      typeof model === "object" &&
      !Array.isArray(model) &&
      model.enabled !== false &&
      String(model.providerID ?? "").trim() &&
      activityRowModelID(model),
  )
  list.sort(
    (a, b) =>
      activityFoldCompare(a.providerID, b.providerID) ||
      activityFoldCompare(activityRowModelName(a), activityRowModelName(b)) ||
      activityFoldCompare(activityRowModelID(a), activityRowModelID(b)),
  )
  return list.map((model, i) => ({
    value: String(i),
    title: activityRowModelName(model),
    description: `${model.providerID ?? ""}/${activityRowModelID(model)}`,
    model,
  }))
}

/** The catalog row matching a parsed model reference ({providerID, modelID,
 *  effort}), if any. `ref.id` is accepted too for scheduler-style {id} refs. */
export function activityModelRowFor(rows, ref) {
  const providerID = String(ref?.providerID ?? "").trim()
  const modelID = String(ref?.modelID ?? ref?.id ?? "").trim()
  if (!providerID || !modelID) return undefined
  return (Array.isArray(rows) ? rows : []).find(
    (row) => row?.model?.providerID === providerID && activityRowModelID(row.model) === modelID,
  )
}

/** The named reasoning-effort variants of a model as select options (no
 *  "default" row). Blank/whitespace ids and non-object entries are ignored. */
export function activityModelVariants(model) {
  const out = []
  for (const variant of Array.isArray(model?.variants) ? model.variants : []) {
    const id = typeof variant?.id === "string" ? variant.id.trim() : ""
    if (id) out.push({ value: id, title: id })
  }
  return out
}

/** Compose the stored `model` string: "provider/model" with an optional
 *  ":effort" suffix. Empty provider/model or an effort outside
 *  [A-Za-z0-9._-] throws (the picker surfaces that as an error toast). */
export function composeActivityModel(providerID, modelID, effort) {
  const provider = String(providerID ?? "").trim()
  const model = String(modelID ?? "").trim()
  if (!provider || !model) throw new TypeError("model is missing a providerID or model id")
  const suffix = String(effort ?? "").trim()
  if (suffix && !ACTIVITY_EFFORT_RE.test(suffix)) throw new TypeError(`invalid effort: ${suffix}`)
  return suffix ? `${provider}/${model}:${suffix}` : `${provider}/${model}`
}

/** Persist a `model` string to the primary user path, preserving every other
 *  key (the file chain has the same precedence as readOptionsFile). The write
 *  is symlink-following, atomic and mode-preserving through writeTarget +
 *  writeObjectAtomic. Returns true on success; a write failure is reported to
 *  the caller and leaves the file untouched. */
export function saveActivityModel(model, env = process.env, home = homedir()) {
  try {
    const reference = String(model ?? "").trim()
    if (!reference) return false
    const path = userOptionsPath(env, home)
    const next = { ...(readObject(path) ?? readOptionsFile(env, home)) }
    next.model = reference
    writeObjectAtomic(writeTarget(path), next)
    return true
  } catch {
    return false
  }
}
