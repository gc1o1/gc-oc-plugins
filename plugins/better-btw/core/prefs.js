// core/prefs.js — pure helpers for the Preferences view. No I/O and no Solid:
// the TUI owns signals and writes; these functions only validate a user's
// draft so nothing half-valid reaches the settings file.

import { parseModelString } from "../host.js";
import { BUILTIN_STYLES } from "./prompt.js";
import { utf8Bytes } from "./text.js";

export const PREFS_LIMITS = Object.freeze({
  styleID: 32,
  label: 32,
  instructionBytes: 1024,
  customStyles: 20,
});

const BUILTIN_IDS = new Set(Object.keys(BUILTIN_STYLES));
const INVALID_LABEL = "Enter a style label.";

function error(code, message) {
  return { ok: false, error: { code, message } };
}

function styleIDs(existingStyles) {
  const ids = new Set(BUILTIN_IDS);
  for (const entry of Array.isArray(existingStyles) ? existingStyles : []) {
    const id = typeof entry === "string"
      ? entry
      : entry && typeof entry === "object" && typeof entry.id === "string"
        ? entry.id
        : "";
    if (id) ids.add(id);
  }
  return ids;
}

function slug(label) {
  const text = (typeof label === "string" ? label : String(label ?? ""))
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return text.slice(0, PREFS_LIMITS.styleID).replace(/-+$/g, "");
}

/** Stable id for a custom style label, made unique against built-ins and drafts. */
export function styleIDFromLabel(label, existingStyles = []) {
  const base = slug(label);
  if (!base) return error("invalid_label", INVALID_LABEL);
  const taken = styleIDs(existingStyles);
  if (!taken.has(base)) return { ok: true, id: base };
  for (let count = 2; count < 1000; count += 1) {
    const suffix = `-${count}`;
    const stem = base.slice(0, PREFS_LIMITS.styleID - suffix.length).replace(/-+$/g, "");
    if (!stem) break;
    const candidate = `${stem}${suffix}`;
    if (!taken.has(candidate)) return { ok: true, id: candidate };
  }
  return error("invalid_label", "Could not make a unique style id.");
}

/** Validate one new custom style against the draft list; returns the stored shape. */
export function validateCustomStyle({ label, instruction } = {}, existingStyles = []) {
  const list = Array.isArray(existingStyles) ? existingStyles : [];
  if (list.length >= PREFS_LIMITS.customStyles) {
    return error("too_many_styles", `You can have at most ${PREFS_LIMITS.customStyles} custom styles.`);
  }

  const cleanLabel = typeof label === "string" ? label.trim() : "";
  const labelLength = Array.from(cleanLabel).length;
  if (labelLength === 0 || labelLength > PREFS_LIMITS.label) {
    return error("invalid_label", `Enter a label of 1–${PREFS_LIMITS.label} characters.`);
  }

  if (typeof instruction !== "string" || !instruction.trim()) {
    return error("invalid_instruction", "Enter an instruction for the style.");
  }
  const bytes = utf8Bytes(instruction);
  if (bytes > PREFS_LIMITS.instructionBytes) {
    return error(
      "instruction_too_long",
      `The instruction is ${bytes} bytes; the limit is ${PREFS_LIMITS.instructionBytes}.`,
    );
  }

  const id = styleIDFromLabel(cleanLabel, list);
  if (!id.ok) return id;
  return {
    ok: true,
    style: { id: id.id, label: cleanLabel, instruction },
  };
}

/** `inherit`, `provider/model`, or `provider/model#variant`. */
export function modelSettingFromText(text) {
  if (typeof text !== "string") {
    return error("invalid_model", "Use provider/model or provider/model#variant.");
  }
  if (text === "") return { ok: true, value: "inherit" };
  const trimmed = text.trim();
  if (!trimmed) return error("invalid_model", "Use provider/model or provider/model#variant.");
  if (trimmed.toLowerCase() === "inherit") return { ok: true, value: "inherit" };

  const hashes = trimmed.split("#").length - 1;
  if (hashes > 1) {
    return error("invalid_model", "Use provider/model or provider/model#variant.");
  }

  let body = trimmed;
  let variant = "";
  if (hashes === 1) {
    const hash = trimmed.indexOf("#");
    body = trimmed.slice(0, hash).trim();
    variant = trimmed.slice(hash + 1).trim();
    if (!variant) return error("invalid_model", "Add a variant after #.");
  }

  const parsed = parseModelString(body);
  if (!parsed) return error("invalid_model", "Use provider/model or provider/model#variant.");
  const value = { providerID: parsed.providerID, id: parsed.id };
  if (variant) value.variant = variant;
  return { ok: true, value };
}

/** Next value in a short option cycle, wrapping at both ends. */
export function optionAt(list, current, delta) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  const index = list.indexOf(current);
  if (index < 0) return list[step < 0 ? list.length - 1 : 0];
  const next = ((index + step) % list.length + list.length) % list.length;
  return list[next];
}
