// Pure helpers for the "add from the model catalog" flow.
//
// The catalog comes from the TUI's location model store; this module only
// turns Model.Info records into select rows, filters, effort choices and
// ladder entries. It has no OpenCode imports so it can be unit tested with
// plain node.

const CAPABILITY_TAGS = {
  image: "vision",
  document_pdf: "pdf",
  audio: "audio",
  video: "video",
};

const SNAPSHOT_SUFFIX = /(?:[\s-]+)\d{4}-\d{2}-\d{2}$/;
const LABEL_LIMIT = 48;

function modelID(model) {
  return String(model?.modelID || model?.id || "");
}

function modelName(model) {
  const name = typeof model?.name === "string" ? model.name.trim() : "";
  return name || modelID(model);
}

function trimNumber(value) {
  if (!Number.isFinite(value)) return null;
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(4)));
}

function compactCount(value) {
  if (!Number.isFinite(value) || value < 0) return null;
  if (value >= 1_000_000) return `${trimNumber(value / 1_000_000)}m`;
  if (value >= 1_000) return `${trimNumber(value / 1_000)}k`;
  return String(value);
}

/** Cost line from the first tier, e.g. `$1/$5`. */
function costText(model) {
  const cost = Array.isArray(model?.cost) ? model.cost[0] : undefined;
  if (!cost || typeof cost !== "object") return null;
  const hasInput = typeof cost.input === "number" && Number.isFinite(cost.input);
  const hasOutput = typeof cost.output === "number" && Number.isFinite(cost.output);
  if (hasInput && hasOutput) return `$${trimNumber(cost.input)}/$${trimNumber(cost.output)}`;
  if (hasInput) return `$${trimNumber(cost.input)} in`;
  if (hasOutput) return `$${trimNumber(cost.output)} out`;
  return null;
}

function capabilityTags(model) {
  const input = Array.isArray(model?.capabilities?.input)
    ? model.capabilities.input
    : [];
  const tags = [];
  for (const capability of input) {
    const tag = CAPABILITY_TAGS[capability];
    if (tag && !tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

function compareText(left, right) {
  const a = String(left ?? "");
  const b = String(right ?? "");
  const folded = a.toLowerCase().localeCompare(b.toLowerCase());
  if (folded) return folded;
  return a < b ? -1 : a > b ? 1 : 0;
}

function describeModel(model) {
  const parts = [`${model?.providerID ?? ""}/${modelID(model)}`];
  const context = compactCount(model?.limit?.context);
  if (context) parts.push(`ctx ${context}`);
  const cost = costText(model);
  if (cost) parts.push(cost);
  const tags = capabilityTags(model);
  if (tags.length) parts.push(tags.join(", "));
  if (model?.status && model.status !== "active") parts.push(String(model.status));
  return parts.join(" · ");
}

/**
 * Select rows for every enabled model, sorted by provider and then name. The
 * `value` is the stable string index into the returned array, so a filtered
 * search can hand the same values back.
 */
export function catalogRows(models) {
  const list = Array.isArray(models) ? models : [];
  const filtered = list.filter(
    (model) => model && typeof model === "object" && model.enabled !== false,
  );
  filtered.sort((a, b) => {
    const provider = compareText(a.providerID, b.providerID);
    if (provider) return provider;
    const name = compareText(modelName(a), modelName(b));
    if (name) return name;
    return compareText(modelID(a), modelID(b));
  });
  return filtered.map((model, index) => ({
    value: String(index),
    title: modelName(model),
    description: describeModel(model),
    model,
  }));
}

/** Case-insensitive, whitespace-separated terms matched over every row field. */
export function filterCatalog(rows, query) {
  const list = Array.isArray(rows) ? rows : [];
  const needle = String(query ?? "").trim().toLowerCase();
  if (!needle) return list;
  const terms = needle.split(/\s+/);
  return list.filter((row) => {
    const model = row?.model ?? {};
    const variants = Array.isArray(model.variants)
      ? model.variants.map((variant) => variant?.id).filter(Boolean)
      : [];
    const haystack = [
      row?.title,
      row?.description,
      model.providerID,
      modelID(model),
      model.name,
      ...variants,
    ]
      .filter((value) => typeof value === "string" && value)
      .join(" ")
      .toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

/** `default (no effort)` followed by every named variant of the model. */
export function effortChoices(model) {
  const variants = Array.isArray(model?.variants) ? model.variants : [];
  const choices = [{ value: "", title: "default (no effort)" }];
  for (const variant of variants) {
    const id = typeof variant?.id === "string" ? variant.id.trim() : "";
    if (id) choices.push({ value: id, title: id });
  }
  return choices;
}

function slug(text) {
  return String(text ?? "")
    .replace(SNAPSHOT_SUFFIX, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function effortSlug(variant) {
  const value = typeof variant === "string" ? variant.trim() : "";
  if (!value) return "";
  const mapped = value.toLowerCase() === "medium" ? "med" : value;
  return mapped
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Fit `<base>-<effort><tail>` into LABEL_LIMIT. The effort suffix is reserved
 * first, then the base is truncated, and the collision tail is reserved too,
 * so the final label never exceeds the cap and always keeps the effort.
 */
function fitLabel(base, effort, tail) {
  const tailLength = tail.length;
  const effortRoom = Math.max(0, LABEL_LIMIT - 2 - tailLength);
  const trimmedEffort = effort.slice(0, effortRoom);
  const suffix = trimmedEffort ? `-${trimmedEffort}` : "";
  const baseRoom = Math.max(1, LABEL_LIMIT - suffix.length - tailLength);
  const root = base.slice(0, baseRoom).replace(/-+$/, "") || "model";
  return `${root}${suffix}${tail}`;
}

/**
 * Readable, unique ladder label. The name (or model id) loses a trailing
 * snapshot date, is slugged, gets the effort suffix (`medium` becomes `med`)
 * and is capped at 48 characters. Collisions get `-2`, `-3`, ... while the
 * effort suffix and the numeric suffix still fit inside the same cap.
 */
export function entryLabel(model, variant, existingLabels = []) {
  const name = slug(model?.name);
  const base = name || slug(modelID(model)) || "model";
  const effort = effortSlug(variant);
  const used = new Set(
    (Array.isArray(existingLabels) ? existingLabels : [])
      .filter((label) => typeof label === "string" && label.trim())
      .map((label) => label.trim().toLowerCase()),
  );
  let label = fitLabel(base, effort, "");
  let suffix = 2;
  while (used.has(label.toLowerCase())) {
    label = fitLabel(base, effort, `-${suffix}`);
    suffix += 1;
  }
  return label;
}

/** Compact storage note: context, cost, input abilities and a non-active status. */
export function modelNote(model) {
  const parts = [];
  const context = compactCount(model?.limit?.context);
  if (context) parts.push(`ctx ${context}`);
  const cost = costText(model);
  if (cost) parts.push(cost);
  parts.push(...capabilityTags(model));
  if (model?.status && model.status !== "active") parts.push(String(model.status));
  return parts.join(" · ");
}

/** Ladder entry for a picked model and optional effort. */
export function entryFromModel(model, variant, existingLabels = []) {
  const entry = {
    label: entryLabel(model, variant, existingLabels),
    providerID: model?.providerID,
    modelID: modelID(model),
  };
  const effort = typeof variant === "string" ? variant.trim() : "";
  if (effort) entry.variant = effort;
  const note = modelNote(model);
  if (note) entry.note = note;
  return entry;
}
