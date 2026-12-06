// /btw-style picker, with a dialog-scoped keymap and no filter field.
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
const clip = (text, width) => {
  const value = String(text ?? "");
  return value.length <= width ? value : `${value.slice(0, Math.max(0, width - 1))}…`;
};
const padRight = (text, width) => text + " ".repeat(Math.max(0, width - text.length));

export function showModelDialog(context, { title, current, options, multi = false, numberCount = options.length, status, initialChecked = [], edit = false }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
      safe(() => context.ui.dialog.clear());
    };
    const close = () => { if (!settled) { settled = true; resolve(undefined); } };
    const theme = () => context.theme;
    const surface = () => safe(() => theme().surface?.("dialog")) ?? theme();
    const accent = () => theme().hue?.accent?.[200] ?? theme().text.base;
    const base = () => surface().text?.base ?? theme().text.base;
    const muted = () => surface().text?.muted ?? theme().text.muted ?? base();
    const raised = () => theme().background?.raised?.high;
    // The native pickers paint the selected row as an inverted accent chip:
    // background.action.primary.focused behind text.action.primary.focused.
    // Keep the probe fallbacks from pathpick so a sparse theme still shows
    // the full-row band instead of an invisible selection.
    const selectedBg = () =>
      safe(() => theme().background?.action?.primary?.focused) ?? "#ec5b2b";
    const selectedFg = () =>
      safe(() => theme().text?.action?.primary?.focused) ?? "#0a0a0a";
    const rowBg = (index) => selected() === index ? selectedBg() : raised();
    const rowFg = (index, included) => selected() === index ? selectedFg() : included ? accent() : base();
    const noteFg = (index) => selected() === index ? selectedFg() : muted();
    const [selected, setSelected] = createSignal(Math.max(0, Number(current) || 0));
    const [checked, setChecked] = createSignal(new Set(options.filter((option) => initialChecked.includes(option.value)).map((option) => option.value)));
    const toggle = (index) => {
      const value = options[index]?.value;
      if (value === undefined) return;
      setChecked((previous) => { const next = new Set(previous); if (next.has(value)) next.delete(value); else next.add(value); return next; });
    };
    // Number keys are an opt-in quick-select for the first `numberCount`
    // rows. The fav-models picker uses digits for ladder rungs.
    const numbered = Math.max(0, Math.min(10, options.length, Number.isInteger(numberCount) ? numberCount : options.length));
    // The dialog doubles as the automatic-switching control surface: the
    // header always shows the session state, included rungs are marked, and
    // `a` sends the toggle action back to the picker. On the home screen the
    // status carries `pending`, because the opt-in applies to the session the
    // menu is about to create. The multi-select enable dialog passes no
    // status, so it stays exactly as before.
    const allowed = new Set(Array.isArray(status?.allowed) ? status.allowed : []);
    const canToggle = status !== undefined;
    const autoStatus = () => {
      if (!status) return undefined;
      const scope = status.pending ? " for the new session" : "";
      if (!status.enabled) return `Automatic switching: OFF${scope} · press a to enable`;
      const parts = [`Automatic switching: ON${scope}`, `${allowed.size} rung${allowed.size === 1 ? "" : "s"}`];
      if (!status.pending) {
        if (Number.isInteger(status.used)) parts.push(Number.isInteger(status.limit) ? `${status.used}/${status.limit} used` : `${status.used} switches`);
        const left = Number(status.cooldownEndsAt) - Date.now();
        if (Number.isFinite(left) && left > 0) parts.push(`cooldown ${Math.ceil(left / 1000)}s`);
      }
      return parts.join(" · ");
    };
    let scroller;
    const visible = () => Math.max(1, Math.min(options.length, Math.floor((context.renderer?.height ?? 40) * 0.6)));
    const cols = () => Math.max(12, Math.min(110, (context.renderer?.width ?? 80) - 8));
    const move = (delta) => {
      if (!options.length) return;
      setSelected((i) => (i + delta + options.length) % options.length);
      const top = Number(scroller?.scrollTop) || 0;
      if (selected() < top) safe(() => { scroller.scrollTop = selected(); });
      else if (selected() >= top + visible()) safe(() => { scroller.scrollTop = selected() - visible() + 1; });
    };
    const View = () => {
      context.keymap.layer(() => ({ mode: "global", priority: 20, commands: [
        { id: "fav-models.dialog.up", bind: "up", run: () => move(-1) },
        { id: "fav-models.dialog.down", bind: "down", run: () => move(1) },
        { id: "fav-models.dialog.enter", bind: "enter", run: () => finish(multi ? options.filter((option) => checked().has(option.value)).map((option) => option.value) : options[selected()]?.value) },
        { id: "fav-models.dialog.escape", bind: "escape", run: () => finish(undefined) },
        { id: "fav-models.dialog.close", bind: "f3", run: () => finish(undefined) },
        ...(canToggle ? [{ id: "fav-models.dialog.auto", bind: "a", run: () => finish("@auto:toggle") }] : []),
        ...(edit ? [{ id: "fav-models.dialog.edit", bind: "e", run: () => finish("@edit") }] : []),
        ...(multi ? [{ id: "fav-models.dialog.toggle", bind: "space", run: () => toggle(selected()) }] : []),
        ...options.slice(0, numbered).map((option, index) => ({
          id: `fav-models.dialog.number-${index}`, bind: index === 9 ? "0" : String(index + 1),
          run: () => multi ? toggle(index) : finish(option.value),
        })),
      ] }));
      return h("box", { flexDirection: "column", gap: 1, paddingBottom: 1 },
        h("box", { flexDirection: "row", paddingLeft: 2, paddingRight: 2, height: 1 },
          h("text", { style: () => ({ fg: accent() }) }, h("b", {}, title)),
          h("text", { flexGrow: 1 }),
          h("text", { style: () => ({ fg: muted() }), onMouseUp: () => finish(undefined) }, "esc")),
        ...(autoStatus() ? [h("box", { flexDirection: "row", paddingLeft: 2, paddingRight: 2, height: 1 },
          h("text", { style: () => ({ fg: status?.enabled ? accent() : muted() }) }, autoStatus()))] : []),
        h("scrollbox", { ref: (r) => { scroller = r; }, maxHeight: () => visible() + 2,
          contentOptions: { minHeight: 0 }, scrollbarOptions: { visible: false }, backgroundColor: () => raised() },
          h("box", { flexDirection: "column", paddingLeft: 2, paddingRight: 2, paddingTop: 1, paddingBottom: 1 },
            ...options.map((option, i) => {
              // The band is painted on the text cells too: on this runtime a
              // box background hugs its content, so both the left title and
              // the right note are padded to fill the row edge to edge.
              const rowW = () => Math.max(8, cols());
              const note = () => clip(option.footer ?? "", Math.max(0, rowW() - 24));
              const leftW = () => Math.max(4, rowW() - note().length);
              const included = !!status?.enabled && allowed.has(option.label);
              const marker = status?.enabled ? (included ? "● " : "  ") : "";
              const left = () =>
                padRight(clip(`${selected() === i ? "› " : "  "}${multi ? (checked().has(option.value) ? "[x] " : "[ ] ") : ""}${marker}${option.title}`, leftW()), leftW());
              const rowProps = {
                flexDirection: "row",
                height: 1,
                width: "100%",
                backgroundColor: () => rowBg(i),
                onMouseOver: () => setSelected(i),
                onMouseUp: () => multi ? toggle(i) : finish(option.value),
              };
              const titleProps = {
                style: () => ({ fg: rowFg(i, included), bg: rowBg(i) }),
                flexGrow: 1,
                height: 1,
                wrapMode: "none",
                truncate: true,
              };
              const noteProps = {
                style: () => ({ fg: noteFg(i), bg: rowBg(i) }),
                flexShrink: 0,
                height: 1,
                wrapMode: "none",
              };
              return h(
                "box",
                rowProps,
                h("text", titleProps, () => left()),
                h("text", noteProps, () => note()),
              );
            }))),
        h("box", { flexDirection: "row", paddingLeft: 2, paddingRight: 2, height: 1 },
          h("text", { style: () => ({ fg: muted() }) }, `${options.slice(0, numbered).map((_, i) => i === 9 ? "0" : String(i + 1)).join(" ")}    ↑/↓ move    ${edit ? "e edit    " : ""}${canToggle ? "a auto on/off    " : ""}${multi ? "space/number toggle    enter confirm" : "enter select"}`)));
    };
    try {
      context.ui.dialog.show(() => h(View, {}), close);
      context.ui.dialog.set?.({ size: "xlarge", centered: true });
    } catch (error) { if (!settled) { settled = true; reject(error); } }
  });
}
