// tui.js - the minimal better-btw TUI: `/bbtw`, side threads kept in memory
// per session, with an inline composer and a distinct prompt/answer style.
//
//   /bbtw <question>   ask, or continue the newest thread with the session context
//   /bbtw              open the side threads, newest first
//   palette            "Open side conversation", "Ask in side conversation…"
//
// Each thread is a real dialogue: later questions are appended to it and are
// never inserted into the parent conversation. Previous threads stay available
// until the process exits; `[`/`]` and the header counter step between them.
// The controller owns cards, turns and jobs; this file owns registration,
// rendering and user intentions only.

import { Plugin } from "@opencode/plugin/tui";
import { jsx } from "@opentui/solid/jsx-runtime";
import { For, Show, createEffect, createSignal, onCleanup } from "solid-js";
import { mixHex } from "./core/color.js";
import { deleteForward, moveRight } from "./core/editor.js";
import { sessionCards, stepSessionCard, viewedSessionCard } from "./core/history.js";
import { MarginStore, STORE_LIMITS, sameScope } from "./core/store.js";
import { MarginController } from "./core/controller.js";
import { buildSessionAsk } from "./core/session-prompt.js";
import { completionNotice, replyLabel, turnStatus } from "./core/progress.js";
import { createHost } from "./host.js";

const PANEL_NAME = "better-btw.margin";
const CONTEXT_LINE = "Full session context · transient · like /btw";
const CORE_DEFAULTS = Object.freeze({ presentation: "auto" });

function h(type, props, ...children) {
  const p = {};
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      // "ref" must stay a plain prop: the runtime calls it with the new
      // renderable (getter-wrapping would invoke it with no args).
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

function safe(fn) {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

export default Plugin.define({
  id: "better-btw",
  async setup(context) {
    const store = new MarginStore();
    const host = createHost(context);
    const controller = new MarginController({ store, host, settings: { ...CORE_DEFAULTS } });

    const [tick, setTick] = createSignal(0);
    // Sessions whose side panel is currently mounted. A finished aside in
    // one of these is already visible, so it gets no toast.
    const openPanelSessions = new Set();
    const unsubscribe = store.subscribe((event) => {
      setTick((value) => value + 1);
      notifyFinished(event);
    });

    const cleanups = [];
    const theme = () => safe(() => context.theme) ?? {};
    const base = () => safe(() => theme().text?.base);
    const muted = () => safe(() => theme().text?.muted) ?? base();
    const accent = () => safe(() => theme().hue?.accent?.[200]) ?? base();
    const raised = () => safe(() => theme().background?.raised?.high);
    const warning = () => safe(() => theme().text?.feedback?.warning?.base) ?? muted();
    const errorColor = () => safe(() => theme().text?.feedback?.error?.base) ?? warning();

    // Two background bands keep the exchange readable: the question is tinted
    // from the accent over the panel background, the reply uses the raised
    // surface. A theme whose colours are not hex cannot be blended, so both
    // fall back to its own elevated surface tokens instead of putting a bright
    // accent behind legible text.
    const baseBg = () => safe(() => theme().background?.base);
    const promptBg = () =>
      mixHex(accent(), baseBg(), 0.16) ??
      safe(() => theme().background?.raised?.low) ??
      raised();
    const replyBg = () =>
      raised() ?? safe(() => theme().background?.raised?.mid) ?? baseBg();

    function toast(message, variant = "info") {
      try {
        context.ui.toast.show({ title: "Aside", message, variant });
      } catch {
        // A host without a toast API still gets the state change.
      }
    }

    function latestSessionCard(scope) {
      if (!scope) return null;
      const cards = store.cardsFor(scope);
      for (let index = cards.length - 1; index >= 0; index -= 1) {
        if (cards[index].mode === "session") return cards[index];
      }
      return null;
    }

    function latestTurnOf(card) {
      if (!card || !Array.isArray(card.turns) || card.turns.length === 0) return null;
      return card.turns[card.turns.length - 1];
    }

    function turnOf(card, turnID) {
      if (!card || !Array.isArray(card.turns)) return null;
      return card.turns.find((turn) => turn.id === turnID) ?? null;
    }

    function notifyFinished(event) {
      if (!event) return;
      const card = event.cardID ? store.getCard(event.cardID) : null;
      const turn = turnOf(card, event.turnID);
      const notice = completionNotice({
        type: event.type,
        card,
        turn,
        activeSessionID: host.activeSessionID(),
        openSessionIDs: openPanelSessions,
      });
      if (notice) toast(notice.message, notice.variant);
    }

    function hasActiveTurn(card) {
      return Boolean(card) && card.turns.some(
        (turn) => turn.status === "queued" || turn.status === "asking",
      );
    }

    /**
     * Make room for a new thread under the store cap. Only the oldest card from
     * a different scope without a queued or asking turn may go; the current
     * scope's card is never evicted here. Returns false when nothing is safe to
     * remove, so the caller can refuse without calling the controller.
     */
    function makeRoom(currentScope) {
      if (store.cards.length < STORE_LIMITS.cards) return true;
      const victim = store.cards.find(
        (card) => !sameScope(card.scope, currentScope) && !hasActiveTurn(card),
      );
      if (!victim) {
        toast("Too many side conversations.");
        return false;
      }
      store.removeCard(victim.id);
      return true;
    }

    /**
     * The same validation the controller applies, run before any store or
     * controller mutation so an invalid question never evicts another thread.
     */
    function checkedQuestion(text) {
      const asked = buildSessionAsk(typeof text === "string" ? text : "");
      if (!asked.ok) {
        toast(asked.error.message, "error");
        return null;
      }
      return asked.prompt;
    }

    function runningToast() {
      toast("This side conversation is still running.", "error");
    }

    // ------------------------------------------------------------ open / run

    function openMargin() {
      const api = safe(() => context.ui?.panel);
      if (typeof api?.open !== "function") {
        toast("Open a session to ask a side question.", "error");
        return false;
      }

      // The side panel is the normal presentation: the host's side-panel
      // layout keeps the thread and the docked composer visible together at a
      // normal terminal size. Fullscreen is only a compatibility fallback for
      // a host that cannot open a side panel (rejects the presentation or
      // returns false); a successful side panel is never replaced.
      let opened;
      let threw = false;
      try {
        opened = api.open(PANEL_NAME, { presentation: "panel" });
      } catch {
        threw = true;
      }
      if (threw || opened === false) {
        threw = false;
        try {
          opened = api.open(PANEL_NAME, { presentation: "fullscreen" });
        } catch {
          threw = true;
        }
        if (threw || opened === false) {
          toast("Open a session to ask a side question.", "error");
          return false;
        }
      }
      return true;
    }

    async function quickAsk(text) {
      const question = checkedQuestion(text);
      if (!question) return;

      try {
        const sessionID = host.activeSessionID();
        if (!sessionID) {
          toast("Open a session to ask a side question.", "error");
          return;
        }
        const scope = await host.scopeForSession(sessionID);
        if (!scope) {
          toast("Open a session to ask a side question.", "error");
          return;
        }

        // One continuous thread per session: an existing card continues, only
        // a scope with no card starts a new one (and may need capacity).
        const current = latestSessionCard(scope);
        let result;
        if (current) {
          if (hasActiveTurn(current)) {
            runningToast();
            return;
          }
          result = await controller.followUpSession({ cardID: current.id, question });
        } else {
          if (!makeRoom(scope)) return;
          result = await controller.askSession({ question, scope });
        }
        if (!result?.ok) {
          toast(result?.error?.message ?? "The request failed.", "error");
          return;
        }
        openMargin();
      } catch {
        toast("The request failed.", "error");
      }
    }

    function run(input) {
      const text = (typeof input === "string" ? input : "").trim();
      if (!text) {
        openMargin();
        return;
      }
      void quickAsk(text);
    }

    // --------------------------------------------------------------- keymaps

    cleanups.push(
      context.keymap.layer(() => ({
        mode: "global",
        commands: [
          {
            id: "better-btw.open",
            title: "Open side conversation",
            group: "Aside",
            palette: true,
            slash: { name: "bbtw", arguments: true },
            run,
          },
          {
            id: "better-btw.ask",
            title: "Ask in side conversation…",
            group: "Aside",
            palette: true,
            run: () => openMargin(),
          },
        ],
        bindings: [],
      })),
    );

    // ----------------------------------------------------------- side panel

    const AsidePanel = (props) => {
      const panel = props.panel;
      const sessionID = () => safe(() => panel.sessionID) || host.activeSessionID();

      const [scope, setScope] = createSignal(undefined);
      const [view, setView] = createSignal("loading");
      const [draft, setDraft] = createSignal("");
      const [busy, setBusy] = createSignal(false);
      const [stopping, setStopping] = createSignal(false);
      // The elapsed status repaints once a second; store events alone are too
      // sparse for a live clock.
      const [clock, setClock] = createSignal(Date.now());
      // Read-first: the panel opens in read mode with the composer unfocused.
      // `editing` owns the textarea focus and unmounts the reader shortcuts, so
      // letters are ordinary text. `fresh` is panel-local: New hides the
      // stored threads until a new ask succeeds. `viewedID` selects which
      // in-memory thread the panel shows; null means the newest.
      const [editing, setEditing] = createSignal(false);
      const [fresh, setFresh] = createSignal(false);
      const [viewedID, setViewedID] = createSignal(null);
      // Deletion is two-step: the first press arms the viewed card by id, and
      // only a second press on that same card removes it.
      const [deleteArmedID, setDeleteArmedID] = createSignal(null);
      const disarmDelete = () => {
        if (deleteArmedID() !== null) setDeleteArmedID(null);
      };

      let editor = null;
      let scroller = null;
      let disposed = false;
      let scopeToken = 0;
      // Set when New remounts the composer; the new textarea focuses itself on
      // attach instead of the soon-to-unmount old one.
      let pendingFocus = false;

      const close = () => {
        // Fresh mode is panel-local; closing always discards it so a reopen
        // returns to the stored thread.
        pendingFocus = false;
        if (fresh()) setFresh(false);
        if (editing()) setEditing(false);
        safe(() => panel.close());
      };

      const activeScope = () => {
        const current = scope();
        if (!current || current.sessionID !== sessionID()) return null;
        return current;
      };

      const sessionCardsFor = () => {
        tick();
        const current = activeScope();
        return current ? sessionCards(store.cardsFor(current), current) : [];
      };

      const card = () => {
        tick();
        if (fresh()) return null;
        const current = activeScope();
        return current
          ? viewedSessionCard(store.cardsFor(current), current, viewedID())
          : null;
      };

      // The newest stored thread stays available for New/removal even while
      // fresh mode hides the visible one.
      const storedCard = () => {
        tick();
        return latestSessionCard(activeScope());
      };

      const anySessionActive = () => sessionCardsFor().some(hasActiveTurn);

      const latestTurn = () => latestTurnOf(card());

      const latestReadyTurn = () => {
        const current = card();
        if (!current || !Array.isArray(current.turns)) return null;
        for (let index = current.turns.length - 1; index >= 0; index -= 1) {
          if (current.turns[index].status === "ready") return current.turns[index];
        }
        return null;
      };

      const activeTurn = () => {
        const turn = latestTurn();
        return !!turn && (turn.status === "queued" || turn.status === "asking");
      };

      const retryableTurn = () => {
        const turn = latestTurn();
        return turn && (turn.status === "failed" || turn.status === "cancelled") ? turn : null;
      };

      function clearEditor() {
        setDraft("");
        if (!editor || editor.isDestroyed) return;
        safe(() => editor.setText?.(""));
        safe(() => editor.gotoLineEnd?.());
      }

      function focusEditor() {
        if (!editor || editor.isDestroyed) return;
        safe(() => editor.focus?.());
        safe(() => editor.gotoLineEnd?.());
      }

      // Entering edit mode focuses the composer and disables the reader keys.
      function beginEdit() {
        disarmDelete();
        setEditing(true);
        focusEditor();
      }

      // Leaving edit mode blurs the composer but keeps the panel open.
      function leaveEdit() {
        pendingFocus = false;
        if (editing()) setEditing(false);
        if (!editor || editor.isDestroyed) return;
        safe(() => editor.blur?.());
      }

      function escapeAction() {
        if (editing()) {
          leaveEdit();
          return;
        }
        close();
      }

      const composeWidth = () => {
        const width = safe(() => panel.width);
        if (Number.isFinite(width) && width > 32) return Math.max(24, Math.floor(width) - 6);
        return 72;
      };

      const readDraft = () => {
        const live = safe(() => editor?.plainText);
        if (typeof live === "string") return live;
        const value = safe(() => editor?.value);
        if (typeof value === "string") return value;
        return draft();
      };

      async function resolveSession(id = sessionID()) {
        const token = ++scopeToken;
        if (!id) {
          setScope(null);
          return null;
        }
        let resolved = null;
        try {
          resolved = await host.scopeForSession(id);
        } catch {
          resolved = null;
        }
        if (disposed || token !== scopeToken || id !== sessionID()) return null;
        setScope(resolved);
        return resolved;
      }

      function initializeView(resolved) {
        if (!resolved) return;
        setView("thread");
      }

      // ---------------------------------------------------------- intentions

      const copyLatest = () => {
        disarmDelete();
        const turn = latestReadyTurn();
        if (!turn) {
          toast("No answer to copy yet.", "error");
          return;
        }
        const ok = host.copyText(turn.answer);
        toast(ok ? "Copy requested" : "Clipboard unavailable", ok ? "info" : "error");
      };

      const stopTurn = () => {
        const current = card();
        const turn = latestTurn();
        if (!current || !turn) return;
        if (turn.status !== "queued" && turn.status !== "asking") return;
        setStopping(true);
        if (!controller.cancel({ cardID: current.id, turnID: turn.id })) setStopping(false);
      };

      const retryTurn = (turn = latestTurn()) => {
        disarmDelete();
        const current = card();
        if (!current || !turn) return;
        if (turn.status !== "failed" && turn.status !== "cancelled") return;
        const result = controller.retry({ cardID: current.id, turnID: turn.id });
        if (!result?.ok) {
          toast(result?.error?.message ?? "The request failed.", "error");
          return;
        }
        setStopping(false);
      };

      // New starts a panel-local fresh thread while the stored threads are
      // kept. The new question is added on submit; the previous threads stay
      // navigable. askSession cancels same-scope jobs, so New waits until every
      // aside for this session is idle.
      const startFresh = () => {
        disarmDelete();
        if (!storedCard() || anySessionActive() || busy()) return;
        pendingFocus = true;
        setFresh(true);
        beginEdit();
      };

      // Bounded history: +1 is older, -1 is newer. The header counter uses the
      // same list, so a move always matches what the user sees.
      const stepAside = (delta) => {
        if (editing()) return;
        disarmDelete();
        const current = activeScope();
        if (!current) return;
        const next = stepSessionCard(
          store.cardsFor(current),
          current,
          viewedID() ?? card()?.id ?? null,
          delta,
        );
        if (!next) return;
        setFresh(false);
        setViewedID(next.id);
      };

      // Deletion takes two presses: the first arms the viewed card and shows a
      // prompt, and only a second press on that same card removes it. A queued
      // or running thread is refused (and disarmed) because its job would
      // still write to the removed card. Any stale arm for another card is
      // ignored. The replacement follows the reader's position: the thread
      // that took the deleted slot (the newer one), else the older one.
      const deleteAside = () => {
        if (editing()) return;
        const current = card();
        if (!current || !activeScope()) {
          disarmDelete();
          return;
        }
        if (busy() || hasActiveTurn(current)) {
          disarmDelete();
          runningToast();
          return;
        }
        if (deleteArmedID() !== current.id) {
          setDeleteArmedID(current.id);
          toast("Press d again to delete this side conversation.");
          return;
        }
        setDeleteArmedID(null);
        const list = sessionCardsFor();
        const index = list.findIndex((item) => item.id === current.id);
        if (!store.removeCard(current.id)) return;
        const remaining = sessionCardsFor();
        const next = remaining[index] ?? remaining[index - 1] ?? null;
        setFresh(false);
        setViewedID(next?.id ?? null);
        toast("Side conversation deleted.");
      };

      const submit = async () => {
        if (busy()) return;
        disarmDelete();
        const question = checkedQuestion(readDraft());
        if (!question) return;

        const id = sessionID();
        if (!id) {
          toast("Open a session to ask a side question.", "error");
          return;
        }

        setBusy(true);
        try {
          let current = activeScope();
          if (!current || current.sessionID !== id) current = await resolveSession(id);
          if (disposed || !current || current.sessionID !== sessionID()) {
            toast("Open a session to ask a side question.", "error");
            return;
          }

          // The viewed thread means follow-up; otherwise Ask creates one. In
          // fresh mode Ask always adds a new thread and keeps the previous
          // ones. The question was validated before any eviction.
          const existing = card();
          const replacing = fresh();
          let result;
          if (replacing) {
            if (!makeRoom(current)) return;
            result = await controller.askSession({ question, scope: current });
          } else if (existing) {
            if (hasActiveTurn(existing)) {
              runningToast();
              return;
            }
            result = await controller.followUpSession({
              cardID: existing.id,
              question,
            });
          } else {
            if (!makeRoom(current)) return;
            result = await controller.askSession({ question, scope: current });
          }
          if (!result?.ok) {
            toast(result?.error?.message ?? "The request failed.", "error");
            return;
          }

          if (disposed) return;
          setViewedID(result.card?.id ?? null);
          if (replacing) setFresh(false);
          clearEditor();
          leaveEdit();
        } catch {
          toast("The request failed.", "error");
        } finally {
          if (!disposed) setBusy(false);
        }
      };

      // ------------------------------------------------------------- render

      // One clickable button: the label plus, when it has a keyboard shortcut,
      // a muted key next to it. The key is the only hint; there is no separate
      // hint row repeating the same operations.
      const action = (label, onClick, options = {}) => {
        const disabled = () => (
          typeof options.disabled === "function" ? options.disabled() === true : options.disabled === true
        );
        const key = options.key;
        const children = [
          h(
            "text",
            {
              style: () => ({
                fg: disabled() ? muted() : options.accent ? accent() : base(),
              }),
              height: 1,
              flexShrink: 0,
            },
            label,
          ),
        ];
        if (typeof key === "string" && key !== "") {
          children.push(
            h(
              "text",
              { style: () => ({ fg: muted() }), height: 1, flexShrink: 0 },
              key,
            ),
          );
        }
        return h(
          "box",
          {
            flexDirection: "row",
            gap: 1,
            height: 1,
            flexShrink: 0,
            onMouseUp: (event) => {
              if (disabled()) return;
              event?.stopPropagation?.();
              onClick(event);
            },
          },
          ...children,
        );
      };

      // History navigation sits in the header only while several threads
      // exist. It mirrors the read-mode `[`/`]` keys and hides an end with
      // nowhere to go. The counter is in creation order, so the newest reads
      // n/n.
      const asideList = () => (fresh() ? [] : sessionCardsFor());
      const asideIndex = () => {
        const list = asideList();
        if (list.length === 0) return -1;
        const current = card();
        const found = list.findIndex((item) => item.id === current?.id);
        return found >= 0 ? found : list.length - 1;
      };
      const asideCounter = () => `${asideIndex() + 1}/${asideList().length}`;
      const olderAside = (event) => {
        event?.stopPropagation?.();
        stepAside(1);
      };
      const newerAside = (event) => {
        event?.stopPropagation?.();
        stepAside(-1);
      };

      const asideNav = () =>
        h(
          "box",
          { flexDirection: "row", gap: 1, height: 1, flexShrink: 0 },
          h(
            Show,
            { when: () => asideIndex() > 0 },
            () =>
              h(
                "text",
                {
                  style: () => ({ fg: base() }),
                  height: 1,
                  flexShrink: 0,
                  onMouseUp: olderAside,
                },
                "[",
              ),
          ),
          h(
            "text",
            { style: () => ({ fg: muted() }), height: 1, flexShrink: 0 },
            asideCounter,
          ),
          h(
            Show,
            { when: () => asideIndex() < asideList().length - 1 },
            () =>
              h(
                "text",
                {
                  style: () => ({ fg: base() }),
                  height: 1,
                  flexShrink: 0,
                  onMouseUp: newerAside,
                },
                "]",
              ),
          ),
        );

      const header = () => {
        const title = () => (fresh() ? "New side conversation" : card()?.title || "Side conversation");
        return h(
          "box",
          { flexDirection: "row", gap: 2, height: 1, flexShrink: 0 },
          h("text", { style: () => ({ fg: accent() }), height: 1, flexShrink: 0 }, "Aside"),
          h("text", { style: () => ({ fg: muted() }), height: 1, flexShrink: 0 }, "/"),
          h(
            "text",
            {
              style: () => ({ fg: base() }),
              height: 1,
              flexGrow: 1,
              wrapMode: "none",
              truncate: true,
            },
            title,
          ),
          h(
            Show,
            { when: () => !fresh() && sessionCardsFor().length > 1 },
            () => asideNav(),
          ),
          h("text", { onMouseUp: escapeAction }, "esc"),
        );
      };

      const turnView = (turn) => {
        // Each side of the exchange sits on its own full-width band: the
        // prompt is tinted from the accent over the panel background, the
        // reply uses the raised surface. Colour is never the only signal:
        // label, weight and spacing keep the two roles distinct, and a theme
        // without hex colours falls back to its neutral elevated surfaces.
        const nodes = [
          h(
            "box",
            {
              flexDirection: "column",
              gap: 0,
              paddingLeft: 1,
              paddingRight: 1,
              backgroundColor: () => promptBg(),
            },
            h(
              "text",
              {
                style: () => ({ fg: accent(), bg: promptBg() }),
                height: 1,
                flexShrink: 0,
              },
              h("b", {}, "You"),
            ),
            h(
              "text",
              {
                style: () => ({ fg: accent(), bg: promptBg() }),
                wrapMode: "word",
              },
              turn.question,
            ),
          ),
        ];
        if (turn.status === "queued" || turn.status === "asking") {
          nodes.push(
            h(
              "text",
              { style: () => ({ fg: muted() }) },
              () => turnStatus(turn, clock(), stopping()),
            ),
          );
        } else if (turn.status === "failed") {
          nodes.push(
            h(
              "text",
              { style: () => ({ fg: errorColor() }) },
              turn.error?.message ?? "The request failed.",
            ),
          );
          nodes.push(action("Retry", () => retryTurn(turn), { key: "r" }));
        } else if (turn.status === "cancelled") {
          nodes.push(h("text", { style: () => ({ fg: warning() }) }, "Stopped."));
        } else {
          nodes.push(
            h(
              "box",
              {
                flexDirection: "column",
                gap: 0,
                paddingLeft: 1,
                paddingRight: 1,
                backgroundColor: () => replyBg(),
              },
              h(
                "text",
                {
                  style: () => ({ fg: muted(), bg: replyBg() }),
                  height: 1,
                  flexShrink: 0,
                  wrapMode: "none",
                  truncate: true,
                },
                () => replyLabel(turn),
              ),
              h("markdown", {
                content: () => turn.answer,
                fg: () => base(),
                bg: () => replyBg(),
              }),
            ),
          );
          if (turn.answerClipped) {
            nodes.push(
              h("text", { style: () => ({ fg: warning() }) }, "Answer clipped at 64 KiB."),
            );
          }
        }
        return h("box", { flexDirection: "column", gap: 1 }, ...nodes);
      };

      function scrollToBottom() {
        if (!scroller || scroller.isDestroyed) return;
        safe(() => {
          scroller.scrollTop = scroller.scrollHeight;
        });
        safe(() => scroller.scrollToEnd?.());
      }

      const attachScroller = (element) => {
        scroller = element;
        queueMicrotask(() => {
          if (!element || element.isDestroyed) return;
          scrollToBottom();
        });
      };

      const attachEditor = (element) => {
        editor = element;
        queueMicrotask(() => {
          if (!element || element.isDestroyed) return;
          safe(() => {
            const want = draft();
            if (typeof element.plainText === "string" && element.plainText !== want) {
              element.setText?.(want);
            }
            element.gotoLineEnd?.();
          });
          if (pendingFocus && !disposed) {
            pendingFocus = false;
            safe(() => element.focus?.());
            safe(() => element.gotoLineEnd?.());
          }
        });
      };

      const textarea = () =>
        h("textarea", {
          ref: attachEditor,
          width: () => composeWidth(),
          minHeight: 3,
          maxHeight: 8,
          wrapMode: "word",
          // The panel opens read-first; only edit mode owns focus.
          focused: () => editing(),
          focusable: true,
          placeholder: () => (card() ? "Follow up..." : "Ask a side question..."),
          backgroundColor: () => raised(),
          "on:blurred": leaveEdit,
          onMouseDown: () => beginEdit(),
          keyBindings: [
            { name: "return", action: "submit" },
            { name: "kpenter", action: "submit" },
            { name: "linefeed", action: "submit" },
            { name: "shift+return", action: "newline" },
            { name: "enter", action: "newline" },
          ],
          onContentChange: () => {
            const text = safe(() => editor?.plainText);
            if (typeof text === "string") setDraft(text);
          },
          onSubmit: () => {
            void submit();
          },
        });

      const threadActions = () => {
        const children = [];
        if (editing()) {
          children.push(
            action(
              () => (busy() ? "Asking..." : "Ask"),
              () => void submit(),
              {
                disabled: () => busy() || activeTurn() || draft().trim() === "",
                accent: true,
                key: "enter",
              },
            ),
          );
        } else {
          children.push(action("Write", beginEdit, { key: "f" }));
        }
        // `c`, `f` and `n` are ordinary characters while editing, so only the
        // read-mode Copy shows its shortcut.
        children.push(action("Copy", copyLatest, editing() ? {} : { key: "c" }));
        if (!editing() && storedCard()) {
          children.push(
            action("New", startFresh, {
              disabled: () => busy() || anySessionActive(),
              key: "n",
            }),
          );
        }
        if (!editing() && card()) {
          const label = () => (
            deleteArmedID() === card()?.id ? "Confirm delete" : "Delete"
          );
          children.push(action(label, deleteAside, { key: "d" }));
        }
        // Stop has no keyboard shortcut: it stays a visible button only.
        if (activeTurn()) children.push(action("Stop", stopTurn));
        return h(
          "box",
          { flexDirection: "row", gap: 3, height: 1, flexShrink: 0 },
          ...children,
        );
      };

      // The keyed row remounts when the turn status, edit mode, fresh mode or
      // delete arm changes, so the button set and its shortcuts always match
      // the mode and the Delete label follows the arm.
      const actionKey = () => {
        if (scope() === undefined || scope() === null || view() === "loading") return undefined;
        return `thread:${fresh() ? "fresh" : card()?.id ?? "none"}:${latestTurn()?.status ?? "none"}:${editing() ? "edit" : "read"}:${deleteArmedID() ?? "none"}`;
      };

      const actionRow = () =>
        h(Show, { when: actionKey, keyed: true }, (_key) => threadActions());

      const threadView = () =>
        h(
          "box",
          { flexDirection: "column", flexGrow: 1 },
          h(
            Show,
            { when: () => card() !== null },
            () =>
              h(
                "scrollbox",
                { flexGrow: 1, ref: attachScroller },
                h(For, { each: () => card()?.turns ?? [] }, (turn) => turnView(turn)),
              ),
          ),
          h(
            Show,
            { when: () => card() === null },
            () =>
              h(
                "text",
                { style: () => ({ fg: muted() }) },
                () => (fresh() ? "New side conversation." : "No side conversation yet."),
              ),
          ),
          textarea(),
          actionRow(),
        );

      const bodyKey = () => {
        if (scope() === undefined) return "loading";
        if (scope() === null) return "error";
        if (view() === "loading") return "loading";
        // Fresh mode is its own view, so typing never remounts the editor.
        if (fresh()) return "thread:fresh";
        return `thread:${card()?.id ?? "none"}`;
      };

      const bodyView = () => {
        if (scope() === undefined) {
          return h("text", { style: () => ({ fg: muted() }) }, "Loading side conversation...");
        }
        if (scope() === null) {
          return h(
            "text",
            { style: () => ({ fg: warning() }) },
            "Open a session to ask a side question.",
          );
        }
        if (view() === "loading") {
          return h("text", { style: () => ({ fg: muted() }) }, "Loading side conversation...");
        }
        return threadView();
      };

      const body = () => h(Show, { when: bodyKey, keyed: true }, (_key) => bodyView());

      // Scroll to the newest turn when one is added or finishes. Typing only
      // changes the draft signal, so reading and scrolling are not yanked.
      createEffect(() => {
        const current = card();
        if (!current || !Array.isArray(current.turns) || current.turns.length === 0) return;
        // Read the status so a completed turn re-runs this and scrolls again.
        void latestTurnOf(current)?.status;
        queueMicrotask(scrollToBottom);
      });

      // ------------------------------------------------------- panel keymaps

      // Escape from every view: stop typing in edit mode, close in read mode.
      const disposeClose = context.keymap.layer(() => ({
        mode: "global",
        priority: 20,
        commands: [
          {
            id: "better-btw.close",
            title: "Close side conversation",
            bind: "escape",
            run: escapeAction,
          },
        ],
      }));

      onCleanup(() => {
        disposed = true;
        try {
          disposeClose?.();
        } catch {
          // The host may already have disposed the layer with this component.
        }
      });

      // The host's global app-exit and session-pin bindings run before the
      // docked textarea, so its native Ctrl+D/Ctrl+F actions never see those
      // keys. Hand exactly those two back to the composer's own actions while
      // this composer owns focus; with no focused live composer the helpers
      // return false and the host keeps its meaning.
      createEffect(() => {
        if (!editing()) return;
        const composer = () =>
          editor && !editor.isDestroyed && editor.focused ? editor : null;
        const dispose = context.keymap.layer(() => ({
          mode: "global",
          priority: 100,
          commands: [
            {
              id: "better-btw.input.delete",
              title: "Delete character",
              bind: "ctrl+d",
              run: () => deleteForward(composer()),
            },
            {
              id: "better-btw.input.move-right",
              title: "Move right",
              bind: "ctrl+f",
              run: () => moveRight(composer()),
            },
          ],
        }));
        onCleanup(() => {
          try {
            dispose?.();
          } catch {
            // The host may already have disposed the layer with this view.
          }
        });
      });

      // Reader letters exist only in read mode; edit mode unmounts this layer
      // so `c`, `f`, `n`, `r` and every other letter stay ordinary text. `x`
      // is gone: Stop is a visible button only. Brackets step through the kept
      // threads and are ordinary text while the composer is focused.
      createEffect(() => {
        if (view() !== "thread") return;
        if (editing()) return;
        const commands = [
          { id: "better-btw.reader.focus", title: "Write", bind: "f", run: beginEdit },
          { id: "better-btw.reader.copy", title: "Copy", bind: "c", run: copyLatest },
        ];
        if (retryableTurn()) {
          commands.push({
            id: "better-btw.reader.retry",
            title: "Retry",
            bind: "r",
            run: () => retryTurn(),
          });
        }
        if (card()) {
          commands.push({
            id: "better-btw.reader.delete",
            title: "Delete side conversation",
            bind: "d",
            run: deleteAside,
          });
        }
        if (storedCard()) {
          commands.push({
            id: "better-btw.reader.new",
            title: "New side conversation",
            bind: "n",
            run: startFresh,
          });
        }
        if (sessionCardsFor().length > 1) {
          commands.push(
            {
              id: "better-btw.reader.older",
              title: "Older aside",
              bind: "[",
              run: () => stepAside(1),
            },
            {
              id: "better-btw.reader.newer",
              title: "Newer aside",
              bind: "]",
              run: () => stepAside(-1),
            },
          );
        }
        const dispose = context.keymap.layer(() => ({
          mode: "global",
          priority: 20,
          commands,
        }));
        onCleanup(() => {
          try {
            dispose?.();
          } catch {
            // The host may already have disposed the layer with this view.
          }
        });
      });

      // One-second clock while this panel has a queued or asking turn. The
      // interval exists only for the duration of the active turn.
      createEffect(() => {
        if (!activeTurn()) {
          setClock(Date.now());
          return;
        }
        setClock(Date.now());
        const timer = setInterval(() => setClock(Date.now()), 1000);
        onCleanup(() => clearInterval(timer));
      });

      // Track this panel's mounted session so the setup subscription can skip
      // a toast for an aside the user can already see.
      createEffect(() => {
        const id = sessionID();
        if (!id) return;
        openPanelSessions.add(id);
        onCleanup(() => openPanelSessions.delete(id));
      });

      // "Stopping…" only stays on screen while the cancellation is settling.
      createEffect(() => {
        const turn = latestTurn();
        if (!turn || (turn.status !== "asking" && turn.status !== "queued")) {
          if (stopping()) setStopping(false);
        }
      });

      // Resolve the scope once, then follow host session changes.
      createEffect(() => {
        const id = sessionID();
        void resolveSession(id).then((resolved) => {
          if (!disposed) initializeView(resolved);
        });
      });

      return h(
        "box",
        { flexDirection: "column", flexGrow: 1, padding: 1, gap: 1 },
        header(),
        h(
          "text",
          { style: () => ({ fg: muted() }), height: 1, flexShrink: 0 },
          CONTEXT_LINE,
        ),
        body(),
      );
    };

    cleanups.push(
      context.ui.slot({
        append: "session.panel",
        render: (panel) =>
          h(
            Show,
            { when: () => panel.name === PANEL_NAME },
            (_track) => h(AsidePanel, { panel }),
          ),
      }),
    );

    return () => {
      for (const fn of cleanups) {
        try {
          if (typeof fn === "function") fn();
        } catch {
          // One broken disposer must not leak the rest.
        }
      }
      try {
        unsubscribe();
      } catch {
        // Best effort.
      }
      try {
        controller.dispose();
      } catch {
        // Best effort.
      }
    };
  },
});
