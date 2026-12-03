// Manual ladder editor for the fav-models plugin.
//
// The same custom dialog surface as the F3 picker, but this one owns the
// ladder: rows can be reordered and deleted in place, `a` opens the model
// catalog, and `n` opens a two-field editor for the row's name and right-hand
// note. Moves
// and deletes are persisted by the caller through onMove/onDelete, then the
// dialog re-renders from the returned ladder instead of closing.
//
// Helpers are exported separately so the list semantics can be unit tested
// with plain node.

import { jsx } from "@opentui/solid/jsx-runtime";
import { createSignal } from "solid-js";

import { normalizeLadder } from "./ladder-store.js";

function h(type, props, ...children) {
  const p = {};
  for (const [key, value] of Object.entries(props ?? {})) {
    if (typeof value === "function" && !key.startsWith("on") && key !== "ref")
      Object.defineProperty(p, key, { get: value, enumerable: true });
    else p[key] = value;
  }
  if (children.length) p.children = children.length === 1 ? children[0] : children;
  return jsx(type, p);
}

const safe = (fn) => { try { return fn(); } catch { return undefined; } };
const clip = (text, width) => {
  const value = String(text ?? "");
  return value.length <= width ? value : `${value.slice(0, Math.max(0, width - 1))}…`;
};
const padRight = (text, width) => text + " ".repeat(Math.max(0, width - text.length));

const TITLE_WIDTH = 160;
const FOOTER_WIDTH = 120;

const clampIndex = (index, total) =>
  total
    ? Math.min(Math.max(Number.isInteger(index) ? index : 0, 0), total - 1)
    : 0;

/** Wrap-around navigation index. An empty list always yields 0. */
export function nextIndex(index, delta, length) {
  const size = Number.isInteger(length) ? Math.max(0, length) : 0;
  if (!size) return 0;
  const start = Number.isInteger(index) ? index : 0;
  return ((start + delta) % size + size) % size;
}

/**
 * Move the entry at `from` to `to` in a fresh ladder.
 *
 * The persisted cursor follows the moved row when it was the cursor and stays
 * on the same logical row for the rows that shift around it. Out-of-range
 * indexes leave the ladder unchanged (still a normalized copy).
 */
export function moveEntry(ladder, from, to) {
  const next = normalizeLadder(ladder);
  const entries = next.entries;
  const total = entries.length;
  if (!total) return next;
  if (
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from === to ||
    from < 0 ||
    from >= total ||
    to < 0 ||
    to >= total
  ) {
    return next;
  }

  const [entry] = entries.splice(from, 1);
  entries.splice(to, 0, entry);

  let cursor = next.cursor;
  if (cursor === from) cursor = to;
  else if (from < to && cursor > from && cursor <= to) cursor -= 1;
  else if (to < from && cursor >= to && cursor < from) cursor += 1;
  next.cursor = cursor;
  return normalizeLadder(next);
}

/**
 * Remove the entry at `index` from a fresh ladder. The cursor clamps to the
 * same logical row (the row that followed it) or the last row.
 */
export function deleteEntry(ladder, index) {
  const next = normalizeLadder(ladder);
  const total = next.entries.length;
  if (!Number.isInteger(index) || index < 0 || index >= total) return next;

  next.entries.splice(index, 1);
  if (!next.entries.length) next.cursor = 0;
  else if (next.cursor > index) next.cursor -= 1;
  else if (next.cursor === index) next.cursor = Math.min(index, next.entries.length - 1);
  return normalizeLadder(next);
}

/**
 * Replace the name (left-hand column) and note (right-hand column) of the
 * entry at `index`. Empty text removes that field. Out-of-range indexes leave
 * the ladder unchanged (still a normalized copy).
 */
export function setEntryFields(ladder, index, { label, note } = {}) {
  const next = normalizeLadder(ladder);
  if (!Number.isInteger(index) || index < 0 || index >= next.entries.length) return next;
  const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
  const name = clean(label);
  const text = clean(note);
  if (name) next.entries[index].label = name;
  else delete next.entries[index].label;
  if (text) next.entries[index].note = text;
  else delete next.entries[index].note;
  return normalizeLadder(next);
}

/** Rows for the editor list, with the persisted cursor marked as current. */
export function editorRows(ladder) {
  const normalized = normalizeLadder(ladder);
  return normalized.entries.map((entry, index) => {
    const label = entry.label || "(unlabeled)";
    const effort = entry.variant ? `@${entry.variant}` : "";
    return {
      index,
      label: entry.label ?? "",
      providerID: entry.providerID,
      modelID: entry.modelID,
      variant: entry.variant,
      note: entry.note ?? "",
      title: clip(`${index + 1}. ${label} · ${entry.providerID}/${entry.modelID}${effort}`, TITLE_WIDTH),
      footer: clip(entry.note ?? "", FOOTER_WIDTH),
      current: index === normalized.cursor,
    };
  });
}

/**
 * Open the ladder editor. Resolves to `{ action: "close" }`, `{ action: "add" }`
 * when the user presses `a` (the model-catalog seam), or `{ action: "edit",
 * index, label, note }` when the user presses `n` (the rung-editor seam).
 */
export function showLadderEditor(context, { ladder, onMove, onDelete } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    // Writes are serialized in keypress order. The queue is declared before
    // the settlement helpers so both closing paths can flush it before the
    // picker re-reads the file.
    let queue = Promise.resolve();
    const finish = (value) => {
      if (settled) return;
      settled = true;
      safe(() => context.ui.dialog.clear());
      queue.catch(() => {}).then(() => resolve(value));
    };
    const close = () => finish({ action: "close" });
    const theme = () => context.theme;
    const surface = () => safe(() => theme().surface?.("dialog")) ?? theme();
    const accent = () => theme().hue?.accent?.[200] ?? theme().text.base;
    const base = () => surface().text?.base ?? theme().text.base;
    const muted = () => surface().text?.muted ?? theme().text.muted ?? base();
    const raised = () => theme().background?.raised?.high;
    const selectedBg = () =>
      safe(() => theme().background?.action?.primary?.focused) ?? "#ec5b2b";
    const selectedFg = () =>
      safe(() => theme().text?.action?.primary?.focused) ?? "#0a0a0a";
    const showError = (error) =>
      safe(() => context.ui?.toast?.show?.({ variant: "error", message: `fav-models: ${error?.message || String(error)}` }));

    const initialLadder = normalizeLadder(ladder);
    const [current, setCurrent] = createSignal(initialLadder);
    // Last ladder known to be in the file; the rollback target after a failed
    // write. `current` can be ahead of it while writes are in flight.
    let saved = initialLadder;
    const [selected, setSelected] = createSignal(clampIndex(current().cursor, current().entries.length));
    // The delete confirmation is in-dialog: the first `d` arms the row, the
    // second one deletes it. Any navigation or action key disarms.
    const [armed, setArmed] = createSignal(null);

    const rows = () => editorRows(current());
    const rowBg = (index) => selected() === index ? selectedBg() : raised();
    const rowFg = (index) => selected() === index ? selectedFg() : base();
    const noteFg = (index) => selected() === index ? selectedFg() : muted();
    const cols = () => Math.max(12, Math.min(110, (context.renderer?.width ?? 80) - 8));
    let scroller;
    const visible = () => {
      const total = Math.max(1, current().entries.length);
      return Math.max(1, Math.min(total, Math.floor((context.renderer?.height ?? 40) * 0.6)));
    };
    const scrollTo = (index) => {
      const top = Number(scroller?.scrollTop) || 0;
      if (index < top) safe(() => { scroller.scrollTop = index; });
      else if (index >= top + visible()) safe(() => { scroller.scrollTop = index - visible() + 1; });
    };

    const selectRow = (index) => {
      setArmed(null);
      const total = current().entries.length;
      if (!total) return;
      setSelected(clampIndex(index, total));
      scrollTo(selected());
    };
    const highlight = (delta) => {
      setArmed(null);
      const total = current().entries.length;
      if (!total) return;
      setSelected((index) => nextIndex(index, delta, total));
      scrollTo(selected());
    };
    const canPersist = (handler) => {
      if (typeof handler === "function") return true;
      showError(new Error("the ladder editor cannot save changes"));
      return false;
    };
    // Serialize writes in keypress order. The dialog state is updated
    // optimistically, so each move/delete is computed from the previous
    // optimistic result; the queue guarantees the file ends on the newest one.
    const persist = (handler, next) => {
      const result = queue.then(async () => {
        try {
          await handler(next);
        } catch (error) {
          showError(error);
          return false;
        }
        saved = next;
        return true;
      });
      // Keep the queue alive even if a handler fails unexpectedly.
      queue = result.then(() => undefined, () => undefined);
      return result;
    };
    const rollback = (next, index) => {
      // A stale failure must not hide newer state that a later queued write
      // has already persisted. Only the newest optimistic ladder rolls back.
      if (current() !== next) return;
      // The armed row belongs to the rolled-back ladder; never let a second
      // `d` delete whichever row now sits at the old index.
      setArmed(null);
      setCurrent(saved);
      setSelected(clampIndex(index, saved.entries.length));
      scrollTo(selected());
    };
    const moveRow = (delta) => {
      setArmed(null);
      if (!canPersist(onMove)) return;
      const from = selected();
      const total = current().entries.length;
      const to = from + delta;
      if (from < 0 || from >= total || to < 0 || to >= total) return;
      const next = moveEntry(current(), from, to);
      // Optimistic: a second keypress in the same tick must see this move even
      // though the write is still queued.
      setCurrent(next);
      setSelected(to);
      scrollTo(to);
      return persist(onMove, next).then((ok) => {
        if (!ok) rollback(next, from);
      });
    };
    const deleteRow = () => {
      const index = selected();
      const total = current().entries.length;
      if (!total) {
        setArmed(null);
        return;
      }
      if (armed() !== index) {
        setArmed(index);
        return;
      }
      setArmed(null);
      if (!canPersist(onDelete)) return;
      const next = deleteEntry(current(), index);
      setCurrent(next);
      setSelected(clampIndex(index, next.entries.length));
      scrollTo(selected());
      return persist(onDelete, next).then((ok) => {
        if (!ok) rollback(next, index);
      });
    };

    const rowLabel = (row) => row?.label || row?.modelID || "this rung";
    const statusLine = () => {
      const list = rows();
      if (!list.length) return "the ladder is empty · press a to add a model";
      if (armed() !== null && list[armed()]) return `press d again to delete ${rowLabel(list[armed()])}`;
      return `row ${selected() + 1}/${list.length} · current ${current().cursor + 1}`;
    };

    const View = () => {
      // Same dialog-scoped layer as the picker: global mode, raised priority.
      context.keymap.layer(() => ({
        mode: "global",
        priority: 20,
        commands: [
          { id: "fav-models.editor.up", bind: "up", run: () => highlight(-1) },
          { id: "fav-models.editor.down", bind: "down", run: () => highlight(1) },
          { id: "fav-models.editor.move-up", bind: "shift+up", run: () => moveRow(-1) },
          { id: "fav-models.editor.move-down", bind: "shift+down", run: () => moveRow(1) },
          { id: "fav-models.editor.delete", bind: "d", run: () => deleteRow() },
          { id: "fav-models.editor.add", bind: "a", run: () => finish({ action: "add" }) },
          {
            id: "fav-models.editor.edit",
            bind: "n",
            run: () => {
              const entries = current().entries;
              const index = selected();
              if (!entries.length || !entries[index]) return;
              finish({
                action: "edit",
                index,
                label: entries[index].label ?? "",
                note: entries[index].note ?? "",
              });
            },
          },
          { id: "fav-models.editor.enter", bind: "enter", run: () => finish({ action: "close" }) },
          { id: "fav-models.editor.escape", bind: "escape", run: () => finish({ action: "close" }) },
          { id: "fav-models.editor.close", bind: "f3", run: () => finish({ action: "close" }) },
        ],
      }));

      const rowView = (row) => {
        const rowW = () => Math.max(8, cols());
        const note = () => clip(row.footer ?? "", Math.max(0, rowW() - 26));
        const leftW = () => Math.max(4, rowW() - note().length);
        // The band is painted on both text cells, like the picker: a box
        // background hugs its content, so the left and right halves are each
        // padded to fill the row edge to edge.
        const left = () =>
          padRight(
            clip(`${selected() === row.index ? "› " : "  "}${row.current ? "● " : "  "}${row.title}`, leftW()),
            leftW(),
          );
        return h(
          "box",
          {
            flexDirection: "row",
            height: 1,
            width: "100%",
            backgroundColor: () => rowBg(row.index),
            onMouseOver: () => selectRow(row.index),
            onMouseUp: () => selectRow(row.index),
          },
          h("text", {
            style: () => ({ fg: rowFg(row.index), bg: rowBg(row.index) }),
            flexGrow: 1,
            height: 1,
            wrapMode: "none",
            truncate: true,
          }, () => left()),
          h("text", {
            style: () => ({ fg: noteFg(row.index), bg: rowBg(row.index) }),
            flexShrink: 0,
            height: 1,
            wrapMode: "none",
          }, () => note()),
        );
      };

      return h("box", { flexDirection: "column", gap: 1, paddingBottom: 1 },
        h("box", { flexDirection: "row", paddingLeft: 2, paddingRight: 2, height: 1 },
          h("text", { style: () => ({ fg: accent() }) }, h("b", {}, "Favourite models · edit ladder")),
          h("text", { flexGrow: 1 }),
          h("text", { style: () => ({ fg: muted() }), onMouseUp: () => finish({ action: "close" }) }, "esc")),
        h("box", { flexDirection: "row", paddingLeft: 2, paddingRight: 2, height: 1 },
          h("text", { style: () => ({ fg: armed() !== null ? accent() : muted() }) }, () => statusLine())),
        h("scrollbox", { ref: (r) => { scroller = r; }, maxHeight: () => visible() + 2,
          contentOptions: { minHeight: 0 }, scrollbarOptions: { visible: false }, backgroundColor: () => raised() },
          h("box", { flexDirection: "column", paddingLeft: 2, paddingRight: 2, paddingTop: 1, paddingBottom: 1 },
            () => {
              const list = rows();
              if (!list.length) {
                return [h("text", { style: () => ({ fg: muted() }) }, "the ladder is empty · press a to add a model")];
              }
              return list.map(rowView);
            })),
        h("box", { flexDirection: "row", paddingLeft: 2, paddingRight: 2, height: 1 },
          h("text", { style: () => ({ fg: muted() }) }, "↑/↓ select    shift+↑/↓ move    n edit    d delete    a add    enter/esc done")));
    };

    try {
      context.ui.dialog.show(() => h(View, {}), close);
      context.ui.dialog.set?.({ size: "xlarge", centered: true });
    } catch (error) {
      if (!settled) {
        settled = true;
        reject(error);
      }
    }
  });
}
