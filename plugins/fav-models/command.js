// The picker command, kept free of the TUI module so it can be tested with a
// fake context. tui.js only registers the commands and delegates here.

import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import {
  describeEntry,
  findEntryIndex,
  readLadder,
  writeLadder,
} from "./ladder-store.js";
import { pickerActions, pickerOptions, pickerStart } from "./picker.js";
import { captureDraftHandoff } from "./draft.js";

// Automatic switching is toggled with the `a` key inside the dialog, so the
// menu contains only ladder rungs.
const TOAST_INFO = "info";
const TOAST_WARN = "warning";
const TOAST_ERROR = "error";

function currentRoute(context) {
  try {
    return context.ui?.router?.current?.();
  } catch {
    return undefined;
  }
}

function activeSessionID(context) {
  const route = currentRoute(context);
  return route?.type === "session" ? route.sessionID : undefined;
}

function isNewSessionScreen(context) {
  return currentRoute(context)?.type === "home";
}

/**
 * The location used for a new session. Sibling plugins use the same
 * `context.location ?? data.location.default()` fallback.
 */
function currentLocation(context) {
  try {
    const location = context.location ?? context.data?.location?.default?.();
    if (!location) return undefined;
    if (typeof location === "string") return { directory: location };
    return location.directory ? { directory: location.directory } : undefined;
  } catch {
    return undefined;
  }
}

function modelRef(entry) {
  return {
    providerID: entry.providerID,
    id: entry.modelID,
    variant: entry.variant,
  };
}

// The composer-side shape used by the TUI's model store.
function composerRef(entry) {
  return {
    providerID: entry.providerID,
    modelID: entry.modelID,
    variant: entry.variant,
  };
}

function sameComposerModel(a, b) {
  if (!a || !b) return false;
  return (
    a.providerID === b.providerID &&
    (a.modelID || a.id) === (b.modelID || b.id)
  );
}

function sameComposerSelection(a, b) {
  return sameComposerModel(a, b) && (a.variant || "") === (b.variant || "");
}

/**
 * The TUI keeps its recent models in this file and watches it. Writing a
 * model into `recent` and dispatching `model.cycle_recent` changes the
 * composer's selection for the current agent - including an agent whose
 * switch is still pending. This is the only stock API that reaches it.
 */
function defaultModelState() {
  const stateHome =
    process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  const file = join(stateHome, "opencode", "model.json");
  return {
    read() {
      try {
        return readFileSync(file, "utf8");
      } catch {
        return undefined;
      }
    },
    write(text) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    },
    remove() {
      try {
        unlinkSync(file);
      } catch {
        /* already gone */
      }
    },
  };
}

// Same cap as the stock model store's recent list.
const RECENT_LIMIT = 10;

/**
 * Record an explicitly chosen model at the front of the TUI's recent list,
 * with the dedupe-and-cap rule the stock model picker uses
 * (`model.set(..., { recent: true })`). Without this, F2
 * (`model.cycle_recent`) cannot continue from a model chosen here: the cycle
 * looks for the current model in the persisted list and, when it is absent,
 * jumps to the first entry.
 */
function rememberModel(store, entry) {
  let text;
  let state;
  try {
    text = store.read();
    state = text ? JSON.parse(text) : {};
  } catch {
    return false;
  }
  if (!state || typeof state !== "object" || Array.isArray(state)) state = {};

  const recent = Array.isArray(state.recent) ? state.recent : [];
  const target = { providerID: entry.providerID, modelID: entry.modelID };
  const next = [
    target,
    ...recent.filter(
      (r) =>
        !(
          r?.providerID === target.providerID &&
          r?.modelID === target.modelID
        ),
    ),
  ].slice(0, RECENT_LIMIT);

  const written = JSON.stringify({ ...state, recent: next });
  // A same-model rung change usually leaves the list already correct.
  if (written === text) return true;

  try {
    store.write(written);
    return true;
  } catch {
    return false;
  }
}

function setComposerVariant(context, variant) {
  let current;
  try {
    current = context.ui?.model?.current?.();
  } catch {
    return false;
  }
  if ((current?.variant || "") === (variant || "")) return true;
  const setter = context.ui?.model?.variant?.set;
  if (typeof setter !== "function") return false;
  try {
    return setter.call(context.ui.model.variant, variant) !== false;
  } catch {
    return false;
  }
}

async function applyComposerViaRecent(context, target, wait, store) {
  if (typeof context.keymap?.dispatch !== "function") return false;
  if (typeof context.ui?.model?.current !== "function") return false;

  const original = store.read();
  let state;
  try {
    state = original ? JSON.parse(original) : {};
  } catch {
    return false;
  }
  if (!state || typeof state !== "object" || Array.isArray(state)) state = {};

  const recent = Array.isArray(state.recent) ? state.recent : [];
  const hasTarget = recent.some(
    (r) =>
      r?.providerID === target.providerID && r?.modelID === target.modelID,
  );
  let written;

  const current = () => {
    try {
      return context.ui.model.current();
    } catch {
      return undefined;
    }
  };
  const matches = () => sameComposerModel(current(), target);

  if (!matches()) {
    if (!hasTarget) {
      state.recent = [
        { providerID: target.providerID, modelID: target.modelID },
        ...recent,
      ];
      written = JSON.stringify(state);
      try {
        store.write(written);
      } catch {
        return false;
      }
      await wait(150);
    }
    // If the current model is absent from the recent list, one dispatch
    // lands on the first entry; otherwise the list wraps.
    const limit = Math.min((state.recent?.length || 0) + 1, 25);
    for (let i = 0; i < limit && !matches(); i++) {
      try {
        context.keymap.dispatch("model.cycle_recent");
      } catch {
        return false;
      }
      await wait(25);
    }
  }

  // Restore the user's recent list unless the store already rewrote the
  // file, in which case the new contents belong to the store.
  if (written !== undefined) {
    try {
      if (store.read() === written) {
        if (original === undefined) store.remove();
        else store.write(original);
      }
    } catch {
      /* best effort */
    }
  }

  return matches() && setComposerVariant(context, target.variant);
}

/**
 * Make the composer agree with the ladder row. The server switch alone only
 * moves a composer that is already on the session's agent; when a different
 * agent is pending, the composer keeps its own model and the next prompt
 * would revert the switch.
 */
async function applyComposer(context, target, wait, store) {
  let current;
  try {
    current = context.ui?.model?.current?.();
  } catch {
    current = undefined;
  }
  if (sameComposerSelection(current, target)) return true;

  // The model may already be right while only the rung changed. The variant
  // setter is stock API and reaches the pending composer directly.
  if (
    sameComposerModel(current, target) &&
    setComposerVariant(context, target.variant) &&
    (await confirmComposerModel(context, target, wait))
  ) {
    return true;
  }

  // Stock builds follow the server switch after a tick.
  if (await confirmComposerModel(context, target, wait)) return true;

  // Future builds may expose a real setter.
  if (typeof context.ui?.model?.set === "function") {
    try {
      context.ui.model.set(target);
    } catch {
      /* fall through */
    }
    if (await confirmComposerModel(context, target, wait)) return true;
  }

  return applyComposerViaRecent(context, target, wait, store);
}

// An enabled session must also update a pending agent's composer, which can
// otherwise send its old model even though the server switch succeeded.
export async function syncAutoComposer(context, entry) {
  return applyComposer(context, composerRef(entry), (ms) => new Promise((resolve) => setTimeout(resolve, ms)), defaultModelState());
}

/**
 * Apply a ladder row. In a session this is a plain model switch. On the
 * home/new-session screen there is no session to switch, so create one with
 * the chosen model first and open it; otherwise the first prompt would use
 * the untouched draft model.
 */
async function applySelection(context, entry, sessionID, beforeOpen, openSession) {
  const model = modelRef(entry);

  if (sessionID) {
    await context.client.session.switchModel({ sessionID, model });
    return sessionID;
  }

  if (!isNewSessionScreen(context)) {
    throw new Error("open a session first");
  }
  if (typeof context.client?.session?.create !== "function") {
    throw new Error("this OpenCode build cannot create a session");
  }
  if (typeof context.ui?.router?.navigate !== "function") {
    throw new Error("this OpenCode build cannot open a session");
  }

  const input = { model };
  const location = currentLocation(context);
  if (location) input.location = location;
  const created = await context.client.session.create(input);
  const createdID = created?.id ?? created?.data?.id;
  if (!createdID) throw new Error("session creation returned no id");

  // The native new-session flow also switches after create, so mirror it.
  await context.client.session.switchModel({ sessionID: createdID, model });

  if (!isNewSessionScreen(context)) {
    throw new Error("screen changed during session creation");
  }
  // Confirm the staged opt-in before the session can accept its first prompt.
  // A session.created listener would race that prompt and could also see
  // sessions belonging to another TUI.
  await beforeOpen?.(createdID);
  if (!isNewSessionScreen(context)) {
    throw new Error("screen changed during session creation");
  }
  const destination = { type: "session", sessionID: createdID };
  if (openSession) await openSession(destination);
  else context.ui.router.navigate(destination);
  return createdID;
}

function toast(context, message, variant = TOAST_INFO) {
  try {
    context.ui?.toast?.show?.({ variant, message });
  } catch {
    /* toasts are best-effort */
  }
}

/**
 * The prompt's selected model, falling back to the session record. Both
 * sources expose the same { providerID, modelID, variant } shape.
 */
function currentModel(context, sessionID) {
  try {
    const selected = context.ui?.model?.current?.();
    if (selected?.providerID && (selected.modelID || selected.id)) {
      return {
        providerID: selected.providerID,
        modelID: selected.modelID || selected.id,
        variant: selected.variant,
      };
    }
  } catch {
    /* fall through to the session record */
  }

  try {
    const model = sessionID
      ? context.data?.session?.get?.(sessionID)?.model
      : undefined;
    if (model?.providerID && (model.id || model.modelID)) {
      return {
        providerID: model.providerID,
        modelID: model.id || model.modelID,
        variant: model.variant,
      };
    }
  } catch {
    /* no current model is a valid state */
  }

  return undefined;
}

// The session can accept a model while the composer is still on a different
// agent and retains its own selection. Only the composer controls the next turn.
async function confirmComposerModel(context, model, wait = (ms) => new Promise((r) => setTimeout(r, ms))) {
  if (typeof context.ui?.model?.current !== "function") return false;
  for (let attempt = 0; attempt <= 10; attempt++) {
    let selected;
    try {
      selected = context.ui.model.current();
    } catch {
      return false;
    }
    if (
      selected?.providerID === model.providerID &&
      (selected.modelID || selected.id) === (model.modelID || model.id) &&
      (selected.variant || "") === (model.variant || "")
    ) return true;
    if (attempt < 10) await wait(100);
  }
  return false;
}

export function createModelPicker(context, deps = {}) {
  const read = deps.readLadder ?? readLadder;
  const write = deps.writeLadder ?? writeLadder;
  const modelState = deps.modelState ?? defaultModelState();
  const pause = deps.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  // Last row this plugin applied, plus the selection it started from. The
  // UI's selected model can lag behind a switch by a tick, so a repeated
  // press that still reports the previous selection walks from the row we
  // just applied instead of selecting the same rung twice.
  let lastIndex = null;
  let lastSelection;
  // Fingerprint of the ladder those caches belong to. Any edit - palette,
  // dialog or hand edit - changes the file and invalidates them.
  let lastFingerprint;
  let busy = false;
  // On the home/new-session screen there is no session to enable yet, so the
  // `a` toggle stages an opt-in here and it is applied to the session this
  // picker creates. The staged labels are kept after a session is created, so
  // the next new session starts from the same candidates.
  let homeEnabled = false;
  let homeAllowed = [];

  async function enableHomeSession(createdID) {
    const labels = [...homeAllowed];
    // Consume the opt-in once; remembered candidates do not enable later
    // sessions unless the user explicitly presses `a` again.
    homeEnabled = false;
    if (typeof deps.enableForSession !== "function" || !labels.length) {
      return { message: "fav-models: session created, but automatic switching is unavailable here", variant: TOAST_WARN };
    }
    try {
      await deps.enableForSession(createdID, labels);
      return { message: `automatic switching enabled · ${labels.join(", ")}`, variant: TOAST_INFO };
    } catch (error) {
      // Keep the created session even if enabling fails, but never silently
      // claim the opt-in survived. The TUI helper handles rollback/confirmation.
      return { message: `fav-models: session created, but automatic switching was not enabled: ${error?.message || String(error)}`, variant: TOAST_WARN };
    }
  }

  function sameSelection(a, b) {
    if (!a || !b) return false;
    const aModel = a.modelID || a.id;
    const bModel = b.modelID || b.id;
    return (
      a.providerID === b.providerID &&
      aModel === bModel &&
      (a.variant || "") === (b.variant || "")
    );
  }

  async function pick(delta) {
    if (busy) return;
    busy = true;
    try {
      const sessionID = activeSessionID(context);
      const routeType = currentRoute(context)?.type;
      const onHome = !sessionID && isNewSessionScreen(context);
      const openSession = onHome ? captureDraftHandoff(context) : undefined;
      if (!sessionID && !onHome) {
        toast(context, "fav-models: open a session first", TOAST_WARN);
        return;
      }

      let ladder = read();
      let total = ladder.entries.length;

      // A missing/empty ladder still opens the picker: the user can press `e`
      // to open the ladder editor and add rungs by hand.  The dialog renders
      // an empty list rather than hiding the whole surface.

      // A palette edit or a hand edit can change the file between two opens.
      // The cached applied row only means something for the ladder it was
      // applied on, so drop it as soon as the file no longer matches.
      const fingerprint = JSON.stringify(ladder);
      if (fingerprint !== lastFingerprint) {
        lastIndex = null;
        lastSelection = undefined;
        lastFingerprint = undefined;
      }

      const selection = currentModel(context, sessionID);
      let matched = findEntryIndex(ladder, selection);
      let base = matched;
      // A selection still equal to the one we just stepped away from is a
      // lagging UI, not a manual switch: continue from the applied row.
      if (
        (sameSelection(selection, lastSelection) || base < 0) &&
        Number.isInteger(lastIndex) &&
        lastIndex < total
      ) {
        base = lastIndex;
      }

      let initial = total ? pickerStart(ladder, base, delta) : 0;
      if (initial < 0) return;

      // The dialog header shows the session's automatic-switching state, and
      // `a` toggles it without going through a menu row. On the home screen it
      // shows the staged opt-in for the session this menu creates. The status
      // is refreshed after a toggle, so the reopened dialog reflects the change.
      const homeStatus = () => ({
        sessionID: "",
        pending: true,
        enabled: homeEnabled,
        allowed: homeEnabled ? homeAllowed : [],
        remembered: homeAllowed,
        used: 0,
        limit: null,
        cooldownEndsAt: 0,
      });
      const fetchStatus = () =>
        sessionID
          ? typeof deps.getStatus === "function"
            ? deps.getStatus(sessionID).catch(() => undefined)
            : Promise.resolve(undefined)
          : Promise.resolve(homeStatus());
      // Only await when a status provider exists; without one the dialog opens
      // synchronously, exactly as before.
      let status;
      if (sessionID && typeof deps.getStatus === "function") {
        status = await fetchStatus();
      } else if (onHome) {
        status = homeStatus();
      }

      if (typeof context.ui?.dialog?.select !== "function") {
        toast(
          context,
          "fav-models: this OpenCode build has no dialog API",
          TOAST_ERROR,
        );
        return;
      }

      let selected;
      for (;;) {
        try {
          const select = deps.selectDialog ?? ((args) => context.ui.dialog.select(args));
          selected = await select({
            title: onHome
              ? "Favourite models · new session"
              : "Favourite models",
            current: String(initial),
            options: pickerOptions(ladder, matched),
            numberCount: total,
            status,
            // The search box is replaced by number keys: each action moves the
            // dialog's highlight and submits it in one keystroke.
            renderFilter: false,
            // The F3 picker offers the manual ladder editor; the automatic-
            // switching multi-select does not pass this option.
            edit: true,
            actions: pickerActions(total, (command) => {
              try {
                context.keymap?.dispatch?.(command);
              } catch {
                /* the dialog owns the commands; a missing keymap is harmless */
              }
            }),
          });
        } catch (error) {
          toast(
            context,
            `fav-models: ${error?.message || String(error)}`,
            TOAST_ERROR,
          );
          return;
        }
        if (selected === "@edit") {
          if (typeof deps.editLadder !== "function") {
            toast(context, "fav-models: the ladder editor is unavailable here", TOAST_ERROR);
            continue;
          }
          try {
            await deps.editLadder();
          } catch (error) {
            toast(context, `fav-models: ${error?.message || String(error)}`, TOAST_ERROR);
            continue;
          }
          // The editor may have navigated away or created a session. Never
          // apply a stale ladder to a different session or screen.
          if (activeSessionID(context) !== sessionID || currentRoute(context)?.type !== routeType) return;
          // The cached "last applied row" belongs to the pre-edit ladder. A
          // later F3 must derive its base from the fresh ladder instead of
          // falling back to an index that now points at another rung.
          lastIndex = null;
          lastSelection = undefined;
          lastFingerprint = undefined;
          // Editing can reorder, delete or (in a later slice) add rungs. Re-read
          // the file and reopen the picker on the current row instead of
          // showing stale options.
          ladder = read();
          total = ladder.entries.length;
          // An edit can leave the ladder empty (all rungs deleted).  Reopen
          // the empty picker instead of refusing the UI; another `e` can
          // reopen the editor.
          matched = findEntryIndex(ladder, currentModel(context, sessionID));
          initial = total ? pickerStart(ladder, matched, 0) : 0;
          status = await fetchStatus();
          // The status read can yield long enough for the user to navigate or
          // switch sessions. Do not reopen the picker on the new screen.
          if (activeSessionID(context) !== sessionID || currentRoute(context)?.type !== routeType) return;
          continue;
        }
        if (selected !== "@auto:toggle") break;
        if (sessionID) {
          if (typeof deps.onToggle !== "function") {
            toast(context, "fav-models: automatic switching is unavailable here", TOAST_WARN);
            return;
          }
          try {
            await deps.onToggle(sessionID);
          } catch (error) {
            toast(context, `fav-models: ${error?.message || String(error)}`, TOAST_ERROR);
            return;
          }
        } else if (onHome) {
          // No session exists yet: stage the opt-in and apply it to the
          // session this picker creates. Disabling here only clears the
          // stage; it never touches an existing session.
          if (homeEnabled) {
            homeEnabled = false;
            toast(
              context,
              "automatic switching will stay off for the new session",
              TOAST_INFO,
            );
          } else {
            if (typeof deps.chooseLabels !== "function") {
              toast(context, "fav-models: automatic switching is unavailable here", TOAST_WARN);
              return;
            }
            let labels;
            try {
              labels = await deps.chooseLabels([...homeAllowed]);
            } catch (error) {
              toast(context, `fav-models: ${error?.message || String(error)}`, TOAST_ERROR);
              return;
            }
            // Cancelling the candidate list returns to the picker with the
            // staged opt-in unchanged.
            if (labels === undefined || labels === null) continue;
            if (!Array.isArray(labels) || !labels.length) {
              toast(context, "fav-models: select at least one labeled rung", TOAST_WARN);
              continue;
            }
            homeAllowed = [...labels];
            homeEnabled = true;
            toast(
              context,
              `automatic switching will be enabled for the new session: ${homeAllowed.join(", ")}`,
              TOAST_INFO,
            );
          }
        } else {
          toast(context, "fav-models: automatic switching is unavailable here", TOAST_WARN);
          return;
        }
        if (activeSessionID(context) !== sessionID) return;
        status = await fetchStatus();
      }
      // Esc normally cancels. A home opt-in instead prepares a session on its
      // first allowed model so the first prompt uses that enabled session.
      if (selected === undefined || selected === null) {
        if (onHome && homeEnabled) {
          try {
            const matches = read().entries.filter((entry) => entry.label === homeAllowed[0]);
            if (matches.length !== 1) throw new Error("first automatic candidate is missing or ambiguous; select candidates again");
            const model = matches[0];
            let notice;
            await applySelection(context, model, undefined, async (createdID) => {
              notice = await enableHomeSession(createdID);
            }, openSession);
            toast(context, notice.message, notice.variant);
          } catch (error) {
            toast(context, `fav-models: ${error?.message || String(error)}`, TOAST_ERROR);
          }
        }
        return;
      }

      let index = Number(selected);
      if (!Number.isInteger(index) || index < 0 || index >= total) return;
      if (onHome && homeEnabled) {
        const matches = ladder.entries.map((entry, i) => entry.label === homeAllowed[0] ? i : -1).filter((i) => i >= 0);
        if (matches.length !== 1) {
          toast(context, "fav-models: first automatic candidate is missing or ambiguous; select candidates again", TOAST_ERROR);
          return;
        }
        index = matches[0];
      }
      const entry = ladder.entries[index];

      let autoNotice;
      try {
        // A manual rung choice must win over automatic switching. Confirm the
        // session control is off immediately before the switch; opening the
        // menu itself leaves the control untouched so status and the `a`
        // toggle report the real state.
        if (sessionID && typeof deps.beforeApply === "function") {
          await deps.beforeApply(sessionID);
        }
        await applySelection(context, entry, sessionID, async (createdID) => {
          if (homeEnabled) autoNotice = await enableHomeSession(createdID);
        }, openSession);
      } catch (error) {
        toast(
          context,
          `fav-models: ${error?.message || String(error)}`,
          TOAST_ERROR,
        );
        return;
      }

      if (sessionID) {
        const target = composerRef(entry);
        // A stock build follows the server switch on its own; when a
        // different agent is still pending in the composer it does not.
        if (!(await applyComposer(context, target, pause, modelState))) {
          toast(
            context,
            "fav-models: composer did not switch; send a prompt in the selected agent, then try F3 again",
            TOAST_WARN,
          );
          return;
        }
      }

      // F2 cycles the persisted recent list, so a model chosen here must be
      // in it; otherwise F2 cannot continue from this model.
      rememberModel(modelState, entry);

      lastIndex = index;
      lastSelection = selection;
      try {
        ladder.cursor = index;
        write(ladder);
      } catch {
        /* the switch already succeeded; a stale cursor is harmless */
      }
      lastFingerprint = JSON.stringify(ladder);

      const applied = describeEntry(entry, index, total);
      toast(
        context,
        onHome ? `new session · ${applied}` : applied,
        TOAST_INFO,
      );

      if (autoNotice) toast(context, autoNotice.message, autoNotice.variant);
    } finally {
      busy = false;
    }
  }

  return { pick };
}
