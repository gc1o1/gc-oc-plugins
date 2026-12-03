// Pure helpers for the fav-models picker dialog.
//
// Kept free of OpenCode imports so they can be unit tested with plain node.

/**
 * Row the picker should start on.
 *
 * `baseIndex` is the row matching the current model, or -1 when the model is
 * not in the ladder. With delta 0 the picker opens on the current row (or the
 * persisted cursor when the current model is unknown). Non-zero deltas keep
 * the old next/previous behaviour.
 */
export function pickerStart(ladder, baseIndex, delta = 0) {
  const entries = ladder && Array.isArray(ladder.entries) ? ladder.entries : [];
  const total = entries.length;
  if (!total) return -1;

  if (delta === 0) {
    if (Number.isInteger(baseIndex) && baseIndex >= 0 && baseIndex < total) {
      return baseIndex;
    }
    const cursor = Number.isInteger(ladder.cursor) ? ladder.cursor : 0;
    return Math.min(Math.max(cursor, 0), total - 1);
  }

  if (!Number.isInteger(baseIndex) || baseIndex < 0 || baseIndex >= total) {
    return delta > 0 ? 0 : total - 1;
  }
  return ((baseIndex + delta) % total + total) % total;
}

const NUMBER_BINDS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"];

/**
 * Number-key actions for the picker. Each action is registered by the dialog
 * as a keymap command, so pressing the digit moves the highlight to that row
 * and submits it in one step. The dialog's search box is disabled; these
 * actions replace it as the quick-selection mechanism.
 *
 * Only the first ten rows get a digit: 1-9 for rows 1-9, 0 for row 10. Rows
 * beyond ten remain reachable with the arrow keys.
 */
export function pickerActions(total, dispatch) {
  const count = Number.isInteger(total)
    ? Math.max(0, Math.min(total, NUMBER_BINDS.length))
    : 0;
  return NUMBER_BINDS.slice(0, count).map((key, index) => ({
    title: key,
    label: key,
    command: `fav-models.select-${key}`,
    bind: key,
    selection: "none",
    group: "secondary",
    onTrigger: () => {
      if (typeof dispatch !== "function") return;
      dispatch("dialog.select.home");
      for (let step = 0; step < index; step += 1) {
        dispatch("dialog.select.next");
      }
      dispatch("dialog.select.submit");
    },
  }));
}

/**
 * Dialog options for the ladder. `matchedIndex` marks the row the session is
 * currently using; the dialog itself highlights the row that will be applied.
 */
export function pickerOptions(ladder, matchedIndex = -1) {
  const entries = ladder && Array.isArray(ladder.entries) ? ladder.entries : [];
  return entries.map((entry, index) => {
    const effort = entry.variant ? `@${entry.variant}` : "";
    const current = index === matchedIndex ? "current · " : "";
    const title = entry.label
      ? `${index + 1}. ${entry.label}`
      : `${index + 1}. ${entry.modelID}${effort}`;
    const option = {
      title,
      value: String(index),
      label: entry.label,
      description: `${current}${entry.providerID} · ${entry.modelID}${effort}`,
    };
    // `footer` is the right-hand column; `searchFooter` replaces it while the
    // dialog's filter is open. Set both so the note never disappears.
    if (entry.note) {
      option.footer = entry.note;
      option.searchFooter = entry.note;
    }
    return option;
  });
}
