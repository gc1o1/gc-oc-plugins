// latex/tui.js — TUI half. `/latex` opens a full-screen reader for the current
// rendered document: page navigation, fit width/text/page, zoom and pan, dark mode,
// image-protocol display with a coloured block fallback, and no-LLM compilation
// of a reply or the whole session. The panel polls the same state
// file the server tool writes, so a new render appears without reopening it.

import { readFile } from "node:fs/promises";
import { Plugin } from "@opencode/plugin/tui";
import { jsx } from "@opentui/solid/jsx-runtime";
import { For, Show, createMemo, createSignal, onCleanup } from "solid-js";
import { fittedBlockRows } from "./src/blocks.js";
import { buildDocument, formatBuildFailure } from "./src/build.js";
import { decodePng, encodePng, invertColor, invertLuminance } from "./src/image.js";
import { pickAssistant, pickerEntries, previewLines, sessionMarkdown, sessionTimeline, windowRange } from "./src/messages.js";
import { resolveOptions } from "./src/options.js";
import { mirrorLivePdf, readCurrent } from "./src/store.js";
import { cropImage, pageRect, screenCenter, scrollCenter, textColumnCenter, ZOOM_LEVELS } from "./src/view.js";

const PANEL_NAME = "latex.viewer";
const POLL_MS = 1000;
const PICKER_LIMIT = 20;
// Manual JSX helper (same idiom as the canvas plugin): function props become
// getters so Solid tracks signals, and children are packed into props.children.
function h(type, props, ...children) {
  const p = {};
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (typeof value === "function" && !key.startsWith("on") && key !== "children" && key !== "ref") {
        Object.defineProperty(p, key, { get: value, enumerable: true, configurable: true });
      } else {
        p[key] = value;
      }
    }
  }
  if (children.length >= 1) p.children = children.length === 1 ? children[0] : children;
  return jsx(type, p);
}
const safe = (fn) => { try { return fn(); } catch { return undefined; } };

const keyName = (event) => event?.name ?? event?.sequence ?? "";

export default Plugin.define({
  id: "latex",
  async setup(context) {
    if (context.options?.enabled === false) return;
    const cleanups = [];
    const initial = resolveOptions(context.options ?? {}).options;

    let useTerminalDimensions = null;
    for (const spec of ["@opentui/solid", "@opentui/core"]) {
      try {
        const mod = await import(spec);
        if (typeof mod.useTerminalDimensions === "function") { useTerminalDimensions = mod.useTerminalDimensions; break; }
      } catch {}
    }

    const [open, setOpen] = createSignal(false);
    const [record, setRecord] = createSignal(null);
    const [pageIndex, setPageIndex] = createSignal(0);
    const [pageImage, setPageImage] = createSignal(null);
    const [fit, setFit] = createSignal(initial.defaultFit);
    const [zoomIndex, setZoomIndex] = createSignal(0);
    const [center, setCenter] = createSignal({ x: 0.5, y: 0.5 });
    const [blocksMode, setBlocksMode] = createSignal(false);
    const [imageBroken, setImageBroken] = createSignal(false);
    const [dark, setDark] = createSignal(initial.defaultDark);
    const [busy, setBusy] = createSignal("");
    const [error, setError] = createSignal("");
    const [pickerOpen, setPickerOpen] = createSignal(false);
    const [pickerIndex, setPickerIndex] = createSignal(0);
    const [pickerMessages, setPickerMessages] = createSignal([]);

    let loadToken = 0;
    // Edge intent belongs to one load request, and only a decoded page counts
    // as loaded: pageIndex advances optimistically while the read is pending.
    let loadedPage = -1;
    let activeLoad = null;
    const zoom = () => ZOOM_LEVELS[zoomIndex()] ?? 1;
    const dims = typeof useTerminalDimensions === "function" ? useTerminalDimensions() : null;
    const terminal = () => {
      const d = typeof dims === "function" ? safe(() => dims()) : dims;
      const w = Number(safe(() => d?.width)) || Number(safe(() => context.renderer?.width)) || 80;
      const h = Number(safe(() => d?.height)) || Number(safe(() => context.renderer?.height)) || 24;
      return { w, h };
    };
    const termWidth = () => Math.max(20, terminal().w);
    const termHeight = () => Math.max(8, terminal().h);
    // Full-screen panel, 1-cell padding, one header row and one footer row.
    const cols = () => Math.max(10, termWidth() - 2);
    const rows = () => Math.max(3, termHeight() - 4);

    async function loadPage(index, edge = "top") {
      const current = record();
      if (!current?.pages?.length) { setPageImage(null); return; }
      const next = Math.max(0, Math.min(current.pages.length - 1, index));
      setPageIndex(next);
      const token = ++loadToken;
      const request = { token, index: next, edge };
      activeLoad = request;
      try {
        const buffer = await readFile(current.pages[next]);
        if (token !== loadToken) return;
        const image = decodePng(buffer);
        loadedPage = next;
        setPageImage(image);
        if (fit() === "text") setCenter(textColumnCenter(image, cols(), rows(), zoom(), request.edge === "bottom"));
        if (activeLoad === request) activeLoad = null;
        setError("");
      } catch (err) {
        if (token !== loadToken) return;
        activeLoad = null;
        setPageImage(null);
        setError(`page ${next + 1}: ${err?.message ?? err}`);
      }
    }

    function adopt(next) {
      if (!next) return;
      if (record()?.id === next.id) { setRecord(next); return; }
      setRecord(next);
      setPageIndex(0);
      setZoomIndex(0);
      setCenter({ x: 0.5, y: 0 });
      loadedPage = -1;
      setImageBroken(false);
      void loadPage(0);
    }

    function refresh() {
      try { adopt(readCurrent()); } catch (err) { setError(`state: ${err?.message ?? err}`); }
    }
    refresh();
    const timer = setInterval(refresh, POLL_MS);
    cleanups.push(() => clearInterval(timer));

    function close() {
      if (!open()) return;
      setPickerOpen(false);
      const api = safe(() => context.ui.panel);
      safe(() => api?.close?.(PANEL_NAME));
      setOpen(false);
    }

    function pan(dx, dy) {
      const scale = 1 / Math.max(1, zoom());
      setCenter((current) => ({ x: Math.min(1, Math.max(0, current.x + dx * scale)), y: Math.min(1, Math.max(0, current.y + dy * scale)) }));
    }

    function scrollBy(direction) {
      const image = pageImage();
      if (!image) return;
      const rect = pageRect(image, cols(), rows(), fit(), zoom(), center());
      const y = scrollCenter(image, rect, direction);
      if (y === null) { changePage(direction); return; }
      setCenter((current) => ({ ...current, y }));
    }

    // One screen in either direction; at the page edge, turn the page.
    function screenBy(direction) {
      const image = pageImage();
      if (!image) return;
      const rect = pageRect(image, cols(), rows(), fit(), zoom(), center());
      const y = screenCenter(image, rect, direction);
      if (y === null) { changePage(direction); return; }
      setCenter((current) => ({ ...current, y }));
    }

    // Home shows the top of the first page, End the bottom of the last one.
    function jumpPage(toLast) {
      const current = record();
      if (!current?.pages?.length) return;
      const index = toLast ? current.pages.length - 1 : 0;
      const image = pageImage();
      const edge = toLast ? "bottom" : "top";
      // A request for the same page and edge will land where we are aligning,
      // so keep it; any other in-flight request is cancelled and ignored.
      const pending = activeLoad?.index === index && activeLoad?.edge === edge;
      if ((index === loadedPage || pending) && image) {
        if (activeLoad && !pending) { loadToken++; activeLoad = null; }
        setPageIndex(index);
        setCenter(fit() === "text"
          ? textColumnCenter(image, cols(), rows(), zoom(), toLast)
          : { x: 0.5, y: toLast ? 1 : 0 });
        return;
      }
      setCenter({ x: 0.5, y: toLast ? 1 : 0 });
      void loadPage(index, edge);
    }

    function wheel(event) {
      const dir = event?.scroll?.direction
        ?? (event?.button === 4 ? "up" : event?.button === 5 ? "down" : null);
      if (dir !== "up" && dir !== "down") return;
      safe(() => event.preventDefault());
      safe(() => event.stopPropagation());
      scrollBy(dir === "up" ? -1 : 1);
    }

    function copyLive() {
      const current = record();
      if (!current?.pdf) { setError("no PDF available"); return; }
      const { options } = resolveOptions(context.options ?? {});
      const result = mirrorLivePdf(current.pdf, options.livePdfPath);
      if (result.warning) setError(result.warning);
      else safe(() => context.ui.toast.show({
        title: "latex",
        message: options.livePdfPath ? `copied to ${options.livePdfPath}` : "livePdfPath is not configured",
        variant: options.livePdfPath ? "info" : "error",
      }));
    }

    function changePage(delta) {
      const current = record();
      if (!current?.pages?.length) return;
      const next = Math.max(0, Math.min(current.pages.length - 1, pageIndex() + delta));
      if (next === pageIndex()) return;
      setCenter({ x: 0.5, y: delta < 0 ? 1 : 0 });
      void loadPage(next, delta < 0 ? "bottom" : "top");
    }

    const FIT_MODES = ["width", "text", "page"];
    function toggleFit() {
      const next = FIT_MODES[(FIT_MODES.indexOf(fit()) + 1) % FIT_MODES.length] ?? "width";
      setFit(next);
      setZoomIndex(0);
      const image = pageImage();
      if (next === "text") {
        // An explicit mode switch overrides a pending backward page turn.
        if (activeLoad) activeLoad.edge = "top";
        setCenter(image ? textColumnCenter(image, cols(), rows(), 1, false) : { x: 0.5, y: 0 });
      } else {
        setCenter({ x: 0.5, y: 0 });
      }
    }

    function zoomBy(delta) {
      setZoomIndex((index) => Math.max(0, Math.min(ZOOM_LEVELS.length - 1, index + delta)));
    }

    function sessionID() {
      return safe(() => context.ui.router.current?.()?.sessionID) ?? null;
    }

    function messages() {
      const id = sessionID();
      if (!id) return [];
      const list = safe(() => context.data.session.message.list(id)) ?? [];
      return Array.isArray(list) ? list : [];
    }

    async function compile(messageId, wholeSession = false) {
      if (busy()) return;
      setBusy(wholeSession ? "compiling session" : messageId ? "compiling selected reply" : "compiling latest reply");
      setError("");
      try {
        let source;
        if (wholeSession) {
          source = sessionMarkdown(await sessionTimeline(context.client, sessionID()));
          if (!source) throw new Error("no user inputs or completed replies in this session");
        } else {
          const list = messages();
          if (!list.length) {
            const sync = safe(() => context.data.session.message.sync);
            if (typeof sync === "function") await safe(async () => sync(sessionID()));
          }
          const picked = pickAssistant(messages(), { messageId });
          if (!picked) throw new Error("no assistant reply with text in this session");
          source = picked.text;
        }
        const { options, diagnostics } = resolveOptions(context.options ?? {});
        const result = await buildDocument({ source, kind: "markdown", options: wholeSession ? { ...options, title: "Session" } : options });
        if (!result.ok) throw new Error(formatBuildFailure(result));
        if (diagnostics.length) setError(diagnostics.slice(0, 3).join("; "));
        if (result.pngWarning) setError(`PNG: ${result.pngWarning.split("\n")[0]}`);
        setPickerOpen(false);
        refresh();
        void loadPage(0);
      } catch (err) {
        setError(String(err?.message ?? err).slice(0, 500));
      } finally {
        setBusy("");
      }
    }

    function openPicker() {
      const list = pickerEntries(messages(), PICKER_LIMIT);
      setPickerMessages(list);
      setPickerIndex(list.length > 1 ? 1 : 0);
      setPickerOpen(true);
    }

    function handlePickerKey(event) {
      const name = keyName(event);
      const consume = () => { safe(() => event.preventDefault()); safe(() => event.stopPropagation()); };
      if (name === "escape") { consume(); setPickerOpen(false); return; }
      if (name === "up" || name === "k") { consume(); setPickerIndex((i) => Math.max(0, i - 1)); return; }
      if (name === "down" || name === "j") { consume(); setPickerIndex((i) => Math.min(pickerMessages().length - 1, i + 1)); return; }
      if (name === "return" || name === "enter") {
        consume();
        const picked = pickerMessages()[pickerIndex()];
        if (picked?.wholeSession) void compile(undefined, true);
        else if (picked) void compile(picked.id);
      }
    }

    {
      const keyInput = safe(() => context.renderer?.keyInput);
      const onKey = (event) => {
        if (!open()) return;
        if (pickerOpen()) { handlePickerKey(event); return; }
        // Escape is a global fallback; all other panel keys are keymap binds.
        if (keyName(event) === "escape") {
          safe(() => event.preventDefault());
          safe(() => event.stopPropagation());
          close();
        }
      };
      if (keyInput && typeof keyInput.on === "function") {
        keyInput.on("keypress", onKey);
        cleanups.push(() => safe(() => keyInput.off?.("keypress", onKey)));
      }
    }

    // Mounted by the panel itself so the layer only exists while it is open.
    const PanelKeys = (props) => {
      context.keymap.layer(() => ({
        mode: "global",
        priority: 20,
        enabled: open() && !pickerOpen() && (typeof props.panel.focused === "function" ? props.panel.focused() : props.panel.focused) !== false,
        commands: [
          { id: "latex.viewer.next", title: "Next page", bind: "n", run: () => changePage(1) },
          { id: "latex.viewer.prev", title: "Previous page", bind: "p", run: () => changePage(-1) },
          { id: "latex.viewer.first", title: "First page, top", bind: "home", run: () => jumpPage(false) },
          { id: "latex.viewer.last", title: "Last page, bottom", bind: "end", run: () => jumpPage(true) },
          { id: "latex.viewer.screen-down", title: "One screen down", bind: "space,pagedown", run: () => screenBy(1) },
          { id: "latex.viewer.screen-up", title: "One screen up", bind: "pageup", run: () => screenBy(-1) },
          { id: "latex.viewer.up", title: "Scroll up", bind: "up", run: () => scrollBy(-1) },
          { id: "latex.viewer.down", title: "Scroll down", bind: "down", run: () => scrollBy(1) },
          { id: "latex.viewer.left", title: "Pan left", bind: "left", run: () => pan(-0.08, 0) },
          { id: "latex.viewer.right", title: "Pan right", bind: "right", run: () => pan(0.08, 0) },
          { id: "latex.viewer.zoom-in", title: "Zoom in", bind: "=", run: () => zoomBy(1) },
          { id: "latex.viewer.zoom-in-plus", title: "Zoom in", bind: "+", run: () => zoomBy(1) },
          { id: "latex.viewer.zoom-out", title: "Zoom out", bind: "-", run: () => zoomBy(-1) },
          { id: "latex.viewer.fit", title: "Cycle fit width/text/page", bind: "f", run: toggleFit },
          { id: "latex.viewer.blocks", title: "Toggle image/blocks", bind: "b", run: () => setBlocksMode((value) => !value) },
          { id: "latex.viewer.dark", title: "Toggle dark background", bind: "d", run: () => setDark((value) => !value) },
          { id: "latex.viewer.latest", title: "Compile latest reply", bind: "l", run: () => void compile() },
          { id: "latex.viewer.session", title: "Compile whole session", bind: "s", run: () => void compile(undefined, true) },
          { id: "latex.viewer.picker", title: "Choose a reply", bind: "m", run: openPicker },
          { id: "latex.viewer.live", title: "Copy live PDF", bind: "e", run: copyLive },
        ],
      }));
      return null;
    };

    const PagePanel = (props) => {
      const theme = () => context.theme;
      const muted = () => theme()?.text?.muted ?? theme()?.text?.base ?? "#888888";
      const base = () => theme()?.text?.base ?? "#ffffff";
      const accent = () => theme()?.hue?.accent?.[200] ?? base();
      const danger = () => theme()?.text?.feedback?.error?.base ?? theme()?.hue?.red?.[200] ?? "#ff5555";
      const width = termWidth;
      const height = termHeight;
      const contentCols = cols;
      const contentRows = rows;
      const pickerWindow = () => {
        const total = pickerMessages().length;
        const size = Math.max(1, Math.floor((rows() - 4) / 3));
        const { start, end } = windowRange(pickerIndex(), total, size);
        return { start, total, items: pickerMessages().slice(start, end) };
      };
      const picture = createMemo(() => {
        const image = pageImage();
        if (!image) return null;
        try { return cropImage(image, pageRect(image, contentCols(), contentRows(), fit(), zoom(), center())); }
        catch { return image; }
      });
      const png = createMemo(() => {
        const image = picture();
        if (!image) return new Uint8Array(0);
        return encodePng(dark() ? invertLuminance(image) : image, { level: 3 });
      });
      const blocks = createMemo(() => (picture() ? fittedBlockRows(picture(), contentCols(), contentRows(), 2).rows : []));
      const heading = () => {
        const current = record();
        if (!current) return "LaTeX — no document";
        const page = current.pages?.length ? `${pageIndex() + 1}/${current.pages.length}` : "PDF only";
        return `${current.title || "document"}  ${page}  ${fit()}  ${zoom()}x`;
      };
      return h("box", {
        flexDirection: "column", padding: 1,
        width: () => width(), height: () => height(),
        backgroundColor: () => (dark() ? "#101010" : undefined),
      },
        h(PanelKeys, { panel: props.panel }),
        h("text", { style: () => ({ fg: accent() }), height: 1, flexShrink: 0, wrapMode: "none" }, () => heading()),
        h("box", { flexGrow: 1, minHeight: 0, position: "relative", flexDirection: "column", onMouseScroll: wheel },
          h(Show, { when: () => pickerOpen() }, () =>
            h("box", { flexDirection: "column", flexGrow: 1, padding: 1 },
              h("text", { style: () => ({ fg: accent() }), height: 1 }, () => {
                const { total, items } = pickerWindow();
                if (total <= items.length) return "Compile a reply or the whole session";
                const position = `${pickerIndex() + 1}/${total}`;
                const available = Math.max(1, width() - 4);
                return [
                  `Compile a reply or the whole session  ${position}`,
                  `Compile a reply  ${position}`,
                  `Pick ${position}`,
                  position,
                ].find((text) => text.length <= available) ?? position;
              }),
              h(For, { each: () => pickerWindow().items }, (item, index) => {
                const selected = () => pickerWindow().start + index() === pickerIndex();
                const style = () => ({ fg: selected() ? base() : muted(), bg: selected() ? "#333333" : undefined });
                const lines = () => previewLines(item.text, Math.max(20, width() - 8), 2);
                return h("box", { flexDirection: "column", flexShrink: 0 },
                  h("text", { style, height: 1, wrapMode: "none" }, () => `${selected() ? "> " : "  "}${lines()[0]}`),
                  h("text", { style, height: 1, wrapMode: "none" }, () => (lines()[1] ? `  ${lines()[1]}` : "")),
                  h("box", { height: 1 }),
                );
              }),
              h("text", { style: () => ({ fg: muted() }), height: 1 }, "up/down select · enter compile · escape cancel"),
            ),
          ),
          h(Show, { when: () => !pickerOpen() }, () =>
            h(Show, { when: () => pageImage() !== null }, () =>
              blocksMode() || imageBroken()
                ? h("box", { flexDirection: "column", flexGrow: 1 },
                    h(For, { each: () => blocks() }, (runs, index) =>
                      h("text", { key: `row-${index()}`, wrapMode: "none", height: 1, flexShrink: 0 },
                        ...runs.map((run) => h("span", { style: () => ({ fg: dark() ? invertColor(run.color) : run.color }) }, run.text)))),
                  )
                : h("image", {
                    source: () => png(),
                    fit: () => (fit() === "page" ? "fit" : "fill"),
                    width: "100%", height: "100%",
                    flexGrow: 1, flexShrink: 1, flexBasis: 0, minHeight: 0,
                    onError: () => setImageBroken(true),
                    onMouseScroll: wheel,
                  }),
            ),
          ),
          h(Show, { when: () => pageImage() === null && !pickerOpen() }, () =>
            h("text", { style: () => ({ fg: muted() }), wrapMode: "word" },
              record() ? "This document has no page images. Press e to copy its PDF, or re-render with PNG enabled." :
                "No document yet. Press l for the latest reply, m to choose one, or s for the session."),
          ),
        ),
        h("text", { style: () => ({ fg: error() ? danger() : muted() }), height: 1, flexShrink: 0, wrapMode: "none" },
          () => (busy() ? `${busy()}…` : error() ? error() : "n/p page · space, pgup/pgdn screen · home/end · f fit · +/- zoom · arrows/wheel scroll · b blocks · d dark · l latest · m picker · s session · e live pdf · esc close")),
      );
    };

    cleanups.push(
      context.ui.slot({
        append: "session.panel",
        render: (panel) => h(Show, { when: () => panel.name === PANEL_NAME }, () => h(PagePanel, { panel })),
      }),
    );

    cleanups.push(
      context.ui.slot({
        append: "app",
        render: () => {
          context.keymap.layer(() => ({
            mode: "global", priority: 10,
            commands: [{
              id: "latex.viewer.open", title: "LaTeX viewer", group: "LaTeX",
              palette: true, slash: { name: "latex" },
              run: () => {
                const api = safe(() => context.ui.panel);
                if (typeof api?.open !== "function") {
                  safe(() => context.ui.toast.show({ title: "latex", message: "panel API unavailable — restart the TUI", variant: "error" }));
                  return;
                }
                const wasOpen = open();
                let ok;
                try { ok = api.open(PANEL_NAME, { presentation: "fullscreen" }); } catch { ok = false; }
                if (ok === false) safe(() => context.ui.toast.show({ title: "latex", message: "No active session", variant: "error" }));
                else {
                  setOpen(true);
                  refresh();
                  // Opening the reader is the same as pressing `l` the first time.
                  if (!wasOpen) void compile();
                }
              },
            }],
          }));
          return null;
        },
      }),
    );

    return () => {
      for (const fn of cleanups) safe(fn);
    };
  },
});
