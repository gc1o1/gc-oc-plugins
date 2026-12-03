// Two-field editor for one ladder rung: its left-hand name and its right-hand
// note. The catalog seeds the note from the model's known properties, but both
// fields are ordinary free text the user can replace (or clear).
//
// This is a small custom dialog with two focused-capable inputs. Tab switches
// between them; the keymap layer owns tab/enter/escape so the editor's other
// single-letter commands cannot run while the dialog is open.
//
// `cleanField` is exported so the save semantics can be unit tested without
// mounting the dialog.

import { jsx } from "@opentui/solid/jsx-runtime";
import { createSignal } from "solid-js";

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

/** Collapse whitespace and trim; an empty draft means "no value". */
export function cleanField(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

/**
 * Open the rung editor. Resolves to `{ action: "save", label, note }` with both
 * fields cleaned (empty clears that field), or `{ action: "cancel" }`.
 */
export function showRungEditor(context, { label = "", note = "" } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const inputs = {};
    const finish = (value) => {
      if (settled) return;
      settled = true;
      safe(() => context.ui.dialog.clear());
      resolve(value);
    };
    const [draftLabel, setDraftLabel] = createSignal(cleanField(label));
    const [draftNote, setDraftNote] = createSignal(cleanField(note));
    const [field, setField] = createSignal("label");
    const save = () => finish({ action: "save", label: cleanField(draftLabel()), note: cleanField(draftNote()) });
    const cancel = () => finish({ action: "cancel" });

    const theme = () => context.theme;
    const surface = () => safe(() => theme().surface?.("dialog")) ?? theme();
    const accent = () => theme().hue?.accent?.[200] ?? theme().text.base;
    const base = () => surface().text?.base ?? theme().text.base;
    const muted = () => surface().text?.muted ?? theme().text.muted ?? base();
    const cols = () => Math.max(20, Math.min(110, (context.renderer?.width ?? 80) - 8));

    // Both inputs stay mounted so each shows its current value. Changing the
    // focus signal moves the cursor; the explicit focus() call covers hosts
    // that only read `focused` when the element is attached.
    const focus = (which) => {
      setField(which);
      safe(() => setTimeout(() => safe(() => inputs[which]?.focus()), 0));
    };

    const View = () => {
      context.keymap.layer(() => ({
        mode: "global",
        priority: 20,
        commands: [
          { id: "fav-models.rung.save", bind: "return", run: save },
          { id: "fav-models.rung.cancel", bind: "escape", run: cancel },
          { id: "fav-models.rung.next", bind: "tab", run: () => focus(field() === "label" ? "note" : "label") },
          { id: "fav-models.rung.prev", bind: "shift+tab", run: () => focus(field() === "label" ? "note" : "label") },
        ],
      }));

      const fieldRow = (which, caption, draft, setDraft, placeholder) => {
        const active = () => field() === which;
        return h("box", { flexDirection: "row", paddingLeft: 2, paddingRight: 2, height: 1, gap: 1 },
          h("text", { style: () => ({ fg: active() ? accent() : muted() }) }, caption),
          h("input", {
            width: () => Math.max(10, cols() - 12),
            height: 1,
            focused: active,
            focusable: true,
            maxLength: 200,
            placeholder,
            keyBindings: [
              { name: "tab", action: "noop" },
              { name: "shift+tab", action: "noop" },
              { name: "return", action: "submit" },
              { name: "kpenter", action: "submit" },
              { name: "linefeed", action: "submit" },
            ],
            ref: (el) => {
              inputs[which] = el;
              safe(() => { el.value = draft(); if (active()) el.focus(); });
            },
            onFocus: () => { if (field() !== which) setField(which); },
            onInput: (value) => setDraft(typeof value === "string" ? value : (inputs[which]?.value ?? "")),
            onSubmit: save,
          }));
      };

      return h("box", { flexDirection: "column", gap: 1, paddingBottom: 1 },
        h("box", { flexDirection: "row", paddingLeft: 2, paddingRight: 2, height: 1 },
          h("text", { style: () => ({ fg: accent() }) }, h("b", {}, "Favourite models · edit rung")),
          h("text", { flexGrow: 1 }),
          h("text", { style: () => ({ fg: muted() }), onMouseUp: cancel }, "esc")),
        fieldRow("label", "name ", draftLabel, setDraftLabel, "name shown on the left"),
        fieldRow("note", "note ", draftNote, setDraftNote, "text shown on the right"),
        h("box", { flexDirection: "row", paddingLeft: 2, paddingRight: 2, height: 1 },
          h("text", { style: () => ({ fg: muted() }) }, "tab switch    enter save    esc cancel    empty clears the field")));
    };

    try {
      context.ui.dialog.show(() => h(View, {}), cancel);
      context.ui.dialog.set?.({ size: "xlarge", centered: true });
    } catch (error) {
      if (!settled) {
        settled = true;
        reject(error);
      }
    }
    // The dialog attaches after the first render and steals focus; take it
    // back once the window exists (same delay as the activity picker).
    safe(() => setTimeout(() => {
      safe(() => inputs[field()]?.focus());
    }, 150));
  });
}
