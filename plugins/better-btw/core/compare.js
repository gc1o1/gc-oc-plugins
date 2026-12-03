// compare.js — pure helpers for "Ask again here": turn a frozen packet back
// into selections, summarize a packet diff and prepare bounded display rows.
// No I/O and no model calls; the controller owns previews and new cards.

function countOf(value) {
  if (Array.isArray(value)) return value.length;
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.floor(value));
  return 0;
}

function listOf(value) {
  return Array.isArray(value) ? value : [];
}

/**
 * Ordered selections for `previewAgain` / `ask`, copied out of a frozen
 * packet so callers cannot mutate the packet through the result. Local
 * excerpts (`local:<key>`) also carry their bare `localKey`.
 */
export function selectionsFromPacket(packet) {
  const excerpts = Array.isArray(packet?.excerpts) ? packet.excerpts : [];
  const selections = [];
  for (const excerpt of excerpts) {
    if (!excerpt || typeof excerpt !== "object") continue;
    const sourceKey = typeof excerpt.sourceKey === "string" ? excerpt.sourceKey : "";
    const selection = {
      text: typeof excerpt.text === "string" ? excerpt.text : "",
      sourceKey,
      messageID: excerpt.messageID ?? null,
      partID: excerpt.partID ?? null,
      role: excerpt.role === "assistant" ? "assistant" : "user",
      created: Number.isFinite(excerpt.created) ? excerpt.created : null,
    };
    if (sourceKey.startsWith("local:")) {
      selection.localKey = sourceKey.slice("local:".length);
    }
    selections.push(selection);
  }
  return selections;
}

/**
 * One compact line for a `comparePackets` result. Zero categories are omitted
 * except `unchanged`, which is always named when anything is shown. A wholly
 * empty diff says so explicitly.
 */
export function compareSummary(diff) {
  const added = countOf(diff?.added);
  const removed = countOf(diff?.removed);
  const edited = countOf(diff?.edited);
  const unchanged = countOf(diff?.unchanged);

  if (added + removed + edited + unchanged === 0) {
    return {
      added,
      removed,
      edited,
      unchanged,
      empty: true,
      text: "No change in excerpts.",
    };
  }

  const parts = [];
  if (added > 0) parts.push(`+${added} added`);
  if (removed > 0) parts.push(`-${removed} removed`);
  if (edited > 0) parts.push(`~${edited} edited`);
  parts.push(`${unchanged} unchanged`);

  return {
    added,
    removed,
    edited,
    unchanged,
    empty: false,
    text: parts.join(" · "),
  };
}

/**
 * Display rows in added/removed/edited order, preserving packet order inside
 * each group. At most 12 rows are returned; `remaining` counts the rest.
 */
export function diffRows(diff) {
  const groups = [
    ["added", listOf(diff?.added)],
    ["removed", listOf(diff?.removed)],
    ["edited", listOf(diff?.edited)],
  ];
  const rows = [];
  let total = 0;

  for (const [kind, items] of groups) {
    total += items.length;
    for (const item of items) {
      if (rows.length >= 12) continue;
      const before = typeof item?.beforeLabel === "string" ? item.beforeLabel : "";
      const after = typeof item?.afterLabel === "string" ? item.afterLabel : "";
      const generic = typeof item?.label === "string" ? item.label : "";
      const label = kind === "removed"
        ? before || after || generic
        : after || before || generic;
      rows.push({
        kind,
        label,
        text: typeof item?.text === "string" ? item.text : "",
      });
    }
  }

  return { rows, remaining: Math.max(0, total - rows.length) };
}
