// sess-notes — quick per-session scratch notes for the OpenCode v2 TUI.
//
//   /notes          open the current session's notes in a modal editor
//   palette         "Session notes" (same action)
//
// The notes are plain text stored in the session's own metadata under
// `sessNotes` (see core/notes.js). A read-modify-write merge preserves every
// other metadata key, and an empty note removes the entry. Because the notes
// live on the session row, deleting the session deletes the notes with it:
// there is no sidecar file and nothing extra to clean up.
//
// Saves are explicit: Enter and Escape save then close, Ctrl+S saves without
// closing, and host dismissal or plugin disposal flushes best effort. The
// editor is deliberately the only surface: no footer slot and no global keys.

import { Plugin } from "@opencode/plugin/tui";
import { jsx } from "@opentui/solid/jsx-runtime";
import { createSignal, onCleanup } from "solid-js";
import { editText } from "./core/editor.js";
import {
  NOTE_LIMITS,
  displaySessionLabel,
  metadataWithNotes,
  noteBytes,
  noteEntryFromSession,
} from "./core/notes.js";

const PLUGIN_TITLE = "sess-notes";
const DIALOG_SIZE = "xlarge";
const EDITOR_ROWS = 16;

// Module reloads replace this module but keep one shared state object on
// globalThis. Newer setups get a higher epoch and own writes for the process;
// the newest typed intent and the newest explicit intent per session are kept
// here so an old instance's in-flight write can restore them after it lands.
const RELOAD_STATE_KEY = Symbol.for("opencode.sess-notes.reload-state");

function sharedReloadState() {
  const existing = globalThis[RELOAD_STATE_KEY];
  if (existing && typeof existing === "object" && existing.latest instanceof Map) {
    if (!(existing.latestExplicit instanceof Map)) existing.latestExplicit = new Map();
    if (!(existing.repairs instanceof Map)) existing.repairs = new Map();
    return existing;
  }
  const state = { epoch: 0, latest: new Map(), latestExplicit: new Map(), repairs: new Map() };
  globalThis[RELOAD_STATE_KEY] = state;
  return state;
}

function h(type, props, ...children) {
  const p = {};
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      // "ref" stays a plain prop: the runtime calls it with the renderable.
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

/** V2 can wrap a session.get body ({data: Session.Info}) or unwrap it. */
function unwrapSession(response) {
  return response?.data?.id !== undefined ? response.data : response;
}

/** Current route -> session id, accepting the legacy route spelling too. */
function routeSessionID(context) {
  const route = safe(() => context.ui?.router?.current());
  if (!route || typeof route !== "object") return null;
  if (route.type === "session" && typeof route.sessionID === "string" && route.sessionID) {
    return route.sessionID;
  }
  if (route.name === "session" && typeof route.params?.sessionID === "string" && route.params.sessionID) {
    return route.params.sessionID;
  }
  return null;
}

/** session.deleted payloads have changed shape across builds; probe safely. */
function eventSessionID(event) {
  const nested = [
    event?.details?.data?.sessionID,
    event?.details?.sessionID,
    event?.details?.data?.id,
    event?.data?.sessionID,
    event?.data?.id,
    event?.data?.info?.id,
    event?.properties?.sessionID,
    event?.info?.id,
    event?.sessionID,
  ];
  for (const id of nested) {
    if (typeof id === "string" && id) return id;
  }
  return null;
}

function formatClock(timestamp) {
  if (!Number.isFinite(timestamp)) return "";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Classify a failed metadata write. Only a missing session gets special copy. */
function isMissingSession(error) {
  const message = String(error?.message ?? error ?? "");
  return /not\s*found|does not exist|no longer exists|missing|404/i.test(message);
}

export default Plugin.define({
  id: PLUGIN_TITLE,
  async setup(context) {
    const cleanups = [];

    // "idle" -> "loading" -> "open". Only one dialog is ever mounted.
    let openState = "idle";
    let active = null;
    let disposed = false;

    const toast = (message, variant = "info", duration = 2200) =>
      safe(() => context.ui.toast.show({ title: PLUGIN_TITLE, message, variant, duration }));

    // Newest-desired repair: an in-flight write from a dialog that has since
    // closed can land after a newer dialog saved. Each dialog records the
    // latest value it wants per session, tagged with a monotonic generation;
    // a stale writer notices that a newer generation owns the session and
    // queues one serialized, best-effort read-modify-write of that value.
    // Repairs never block the editor and keep draining after disposal.
    const reloadState = sharedReloadState();
    const epoch = ++reloadState.epoch;
    const desired = new Map();
    let writeSeq = 0;

    /**
     * A setup is superseded only once a newer setup recorded an intent. This
     * governs the post-update path: a same-epoch newer generation still lets
     * the active dialog record the value it just persisted.
     */
    function superseded(sessionID) {
      const newest = reloadState.latest.get(sessionID);
      return Boolean(newest) && newest.epoch > epoch;
    }

    /**
     * True when a newer epoch or a newer same-epoch explicit intent exists
     * for this session. A queued write that is outdated before its get/update
     * must not land. Merely typed edits do not supersede an explicit save;
     * only a newer explicit save or close does. An immediate-reload disposal
     * flush is not outdated while the newest intent is still the old setup's.
     */
    function outdated(sessionID, seq) {
      const newest = reloadState.latestExplicit.get(sessionID);
      if (!newest) return false;
      if (newest.epoch > epoch) return true;
      return newest.epoch === epoch && newest.seq > seq;
    }

    /**
     * One per-session reconciliation authority. Tasks scheduled by old and
     * new setups share `reloadState.repairs`, so they never overlap. Each
     * pass re-reads the newest explicit intent and keeps going until the
     * store matches it; a clear that lands during our get/update is caught by
     * the next pass. Merely typed edits never participate.
     *
     * Returns `{ok:true, verified:true}` only when the current explicit
     * intent's text was confirmed in the store, `{ok:true, verified:false}`
     * when there is no intent or it belongs to an in-flight write, and
     * `{ok:false, error}` when the read or update fails or the bounded loop
     * cannot converge. A close that depends on the repair uses `verified`
     * plus intent ownership, so an in-flight newer save cannot be mistaken
     * for confirmation of the close's own text.
     */
    async function reconcile(sessionID) {
      for (let attempt = 0; attempt < 32; attempt += 1) {
        let want;
        try {
          want = reloadState.latestExplicit.get(sessionID);
          // A failed explicit intent is never retried automatically. Only a
          // later user or lifecycle action records a fresh intent.
          if (!want) return { ok: true, verified: false };
          if (want.failed) return { ok: false, error: want.error };
          if (want.inflight) return { ok: true, verified: false };
          const latest = unwrapSession(await context.client.session.get({ sessionID }));
          const now = reloadState.latestExplicit.get(sessionID);
          if (!now || now.epoch !== want.epoch || now.seq !== want.seq) continue;
          if (now.failed) return { ok: false, error: now.error };
          if (now.inflight) return { ok: true, verified: false };
          if (!latest || typeof latest !== "object") {
            return { ok: false, error: new Error("session missing") };
          }
          const stored = noteEntryFromSession(latest, sessionID)?.text ?? "";
          // Empty and whitespace-only intents both clear the stored key.
          const target = now.value.trim() === "" ? "" : now.value;
          if (stored === target) {
            now.confirmed = true;
            return { ok: true, verified: true };
          }
          const metadata = metadataWithNotes(latest.metadata, now.value, Date.now(), sessionID);
          await context.client.session.update({ sessionID, metadata });
        } catch (error) {
          const newest = reloadState.latestExplicit.get(sessionID);
          // A confirmed save is not poisoned by a later transient repair
          // failure; a later repair can still converge its text.
          if (want && newest && newest.epoch === want.epoch && newest.seq === want.seq && !newest.confirmed) {
            newest.failed = true;
            newest.error = error;
          }
          return { ok: false, error };
        }
      }
      return { ok: false, error: new Error("repair did not converge") };
    }

    /** Serialize one repair and return its settled result; it never rejects. */
    function scheduleRepair(sessionID) {
      const previous = reloadState.repairs.get(sessionID) ?? Promise.resolve();
      const next = previous
        .then(() => reconcile(sessionID))
        .then(
          (result) => result,
          (error) => ({ ok: false, error }),
        );
      reloadState.repairs.set(sessionID, next);
      return next;
    }

    async function openNotes() {
      if (disposed || openState !== "idle") return false;

      const sessionID = routeSessionID(context);
      if (!sessionID) {
        toast("Open a session first.", "error");
        return false;
      }

      openState = "loading";
      let session;
      try {
        session = unwrapSession(await context.client.session.get({ sessionID }));
        if (!session || typeof session !== "object" || typeof session.id !== "string") {
          throw new Error("session missing");
        }
      } catch {
        openState = "idle";
        // A route switch during the load means the error belongs to a session
        // that is no longer on screen; stay silent instead of toasting.
        if (!disposed && routeSessionID(context) === sessionID) {
          toast("Could not load session notes.", "error", 3000);
        }
        return false;
      }
      if (openState !== "loading") return false;
      if (disposed) {
        openState = "idle";
        return false;
      }
      // The route may have moved while session.get was in flight. Do not show
      // another session's notes under the current session's dialog.
      if (routeSessionID(context) !== sessionID) {
        openState = "idle";
        return false;
      }
      openState = "open";

      const initialEntry = noteEntryFromSession(session, sessionID);
      const initialText = initialEntry?.text ?? "";
      const initialSaved = Boolean(initialEntry);
      // A successful write (including one that cleared the note) makes the
      // in-memory baseline a legitimate "Saved" state for reverts.
      let savedOnce = initialSaved;

      let closed = false;
      let closing = false;
      // Newest <leader>e invocation owns the textarea. An older editor result
      // that finishes later applies nothing and reports nothing.
      let editorRun = 0;
      // Each editor run suspends the renderer. One reconciler per dialog
      // serializes every real suspend/resume: an editor starts only after its
      // suspend has completed, including waiting out a pending resume.
      let editorDepth = 0;
      let terminalSyncing = false;
      // Suspend requests are queued and resolved in FIFO order; each run also
      // owes one real resume once no editor is active.
      const suspendRequests = [];
      let pendingResumes = 0;
      // Identifies this dialog in the setup-wide newest-desired map.
      const owner = Symbol("sess-notes");
      let editor = null;
      let shadow = initialText;
      let disposeLayer = null;
      let offDeleted = null;
      // Serializes every write; each job captures the text at enqueue time.
      let chain = Promise.resolve();
      // Value captured by the most recently enqueued job, and how many jobs
      // have not settled yet. Closing uses these to make sure an older held
      // write cannot overwrite the editor's current (possibly reverted) text.
      let lastQueuedValue;
      let pendingWrites = 0;
      // Counts successful metadata updates, including ones that must not
      // overwrite a newer intent's baseline. A close uses this to notice an
      // older write landing while its own repair was awaited.
      let writeLandings = 0;

      const [text, setText] = createSignal(initialText);
      const [savedText, setSavedText] = createSignal(initialText);
      const [savedAt, setSavedAt] = createSignal(initialEntry?.updated ?? null);
      const [phase, setPhase] = createSignal(initialSaved ? "saved" : "loaded");
      const [deleted, setDeleted] = createSignal(false);
      const [gone, setGone] = createSignal(false);

      const theme = () => safe(() => context.theme) ?? {};
      const base = () => safe(() => theme().text?.base);
      const muted = () => safe(() => theme().text?.muted) ?? base();
      const accent = () => safe(() => theme().hue?.accent?.[200]) ?? base();
      const raised = () => safe(() => theme().background?.raised?.high);
      const errorColor = () => safe(() => theme().text?.feedback?.error?.base) ?? muted();

      const width = () => {
        const cols = safe(() => context.renderer?.width);
        const usable = Number.isFinite(cols) && cols > 0 ? cols : 100;
        return Math.max(40, Math.min(104, usable - 12));
      };

      const label = () => displaySessionLabel(session, 60) || "Session";

      function currentText() {
        if (editor && !editor.isDestroyed) {
          const live = safe(() => editor.plainText);
          if (typeof live === "string") return live;
        }
        return shadow;
      }

      /**
       * Record the dialog's newest intent locally and in the shared reload
       * state. A higher setup epoch always wins; within one epoch a higher
       * sequence wins. Returns the sequence for the caller's write job.
       */
      function recordIntent(value, { explicit = false } = {}) {
        const seq = ++writeSeq;
        desired.set(sessionID, { owner, value, seq });
        const prev = reloadState.latest.get(sessionID);
        if (!prev || epoch > prev.epoch || (epoch === prev.epoch && seq > prev.seq)) {
          reloadState.latest.set(sessionID, { value, epoch, seq, owner, explicit });
        }
        if (explicit) {
          const previous = reloadState.latestExplicit.get(sessionID);
          if (!previous || epoch > previous.epoch || (epoch === previous.epoch && seq > previous.seq)) {
            reloadState.latestExplicit.set(sessionID, { value, epoch, seq, owner, confirmed: false });
          }
        }
        return seq;
      }

      /** A settled job no longer owns its generation. */
      function settleIntent(seq) {
        const latest = reloadState.latest.get(sessionID);
        if (latest && latest.epoch === epoch && latest.seq === seq) latest.inflight = false;
        const explicit = reloadState.latestExplicit.get(sessionID);
        if (explicit && explicit.epoch === epoch && explicit.seq === seq) explicit.inflight = false;
      }

      /**
       * Stop an outdated queued write before its get/update. It settles only
       * its own generation and hands the newest intent to the shared
       * authority. The immediate pass covers a shared chain currently blocked
       * by a held repair, so this skip cannot delay the newest intent.
       */
      function skipOutdatedWrite(seq) {
        settleIntent(seq);
        scheduleRepair(sessionID);
        void reconcile(sessionID);
        return { ok: false, code: "stale" };
      }

      function applyText(next) {
        shadow = next;
        setText(next);
        if (closed) return;
        // A deleted session cannot save, but editing and copying still work.
        if (deleted() || gone()) return;
        if (noteBytes(next) > NOTE_LIMITS.bytes) {
          setPhase("toolong");
          return;
        }
        // Every saveable user edit is an intent, including a return to the
        // loaded baseline or a typed-then-cleared empty value. Typed intents
        // are never explicit writes: they stay unsaved and do not repair.
        recordIntent(next);
        if (next === savedText()) {
          setPhase(savedOnce ? "saved" : "loaded");
          return;
        }
        setPhase("unsaved");
      }

      function tooLongMessage(bytes) {
        return `Notes are ${bytes} bytes; the limit is ${NOTE_LIMITS.bytes}.`;
      }

      function writeNotes(value, seq) {
        return (async () => {
          // A newer epoch or a newer same-epoch generation already owns this
          // session; an immediate-reload disposal flush is not outdated while
          // its intent is still the newest. A skip settles only this exact
          // generation and asks the authority to repair the newest intent.
          if (outdated(sessionID, seq)) {
            return skipOutdatedWrite(seq);
          }
          try {
            const latest = unwrapSession(await context.client.session.get({ sessionID }));
            if (outdated(sessionID, seq)) {
              return skipOutdatedWrite(seq);
            }
            if (!latest || typeof latest !== "object") throw new Error("session missing");
            // Read-modify-write: fetch fresh metadata, change only sessNotes.
            // The entry carries this session's id so inherited metadata from a
            // parent session is never shown as this session's note.
            const metadata = metadataWithNotes(latest.metadata, value, Date.now(), sessionID);
            await context.client.session.update({ sessionID, metadata });
            settleIntent(seq);
            writeLandings += 1;
            if (superseded(sessionID)) {
              // The update landed after a newer setup saved. Hand the newest
              // intent to the shared authority without touching this old
              // dialog's baseline.
              scheduleRepair(sessionID);
              return { ok: true };
            }
            const explicit = reloadState.latestExplicit.get(sessionID);
            const ownsLatest = Boolean(explicit) && explicit.epoch === epoch && explicit.seq === seq;
            if (ownsLatest) explicit.confirmed = true;
            if (!ownsLatest) {
              // A newer explicit intent from this dialog owns the baseline
              // and UI. This value may already be stale, so do not reset
              // either; let the shared authority converge the newest intent.
              // Schedule even during a close: the close loop may be blocked
              // on this write, and the newer intent must still win.
              scheduleRepair(sessionID);
              return { ok: true };
            }
            // The persisted value is the saved baseline even when the editor
            // has already moved on, for example a revert during a held write.
            savedOnce = true;
            setSavedText(value);
            setSavedAt(Date.now());
            if (!closed) {
              if (currentText() === value) {
                setPhase("saved");
              } else if (!deleted() && !gone()) {
                // Typing continued during the write; the newer edit stays
                // dirty until the next explicit save or close.
                setPhase("unsaved");
              }
            }
            // Outside a close, ask the shared authority to keep this value
            // in the store. Reconcile ignores intents that were only typed
            // (never explicitly queued), so newer typing stays unsaved until
            // the next explicit save or close. During a close the loop owns
            // the text; if it exhausts, the dialog stays Unsaved.
            if (!closing) scheduleRepair(sessionID);
            return { ok: true };
          } catch (error) {
            settleIntent(seq);
            const want = desired.get(sessionID);
            // Only the failed generation may be forgotten; a newer enqueued
            // value must survive so it can still be written or repaired.
            if (want && want.owner === owner && want.seq === seq) desired.delete(sessionID);
            // A newer epoch or a newer same-epoch explicit generation owns
            // this session now. This failure is stale: hand it to the
            // reconciler without showing gone/failed UI or disabling saving.
            if (superseded(sessionID) || outdated(sessionID, seq)) {
              return skipOutdatedWrite(seq);
            }
            // Remember this failure on the intent so a stale repair cannot
            // adopt it and retry silently. Only a newer user or lifecycle
            // action records a fresh intent.
            const explicit = reloadState.latestExplicit.get(sessionID);
            if (explicit && explicit.epoch === epoch && explicit.seq === seq && !explicit.confirmed) {
              explicit.failed = true;
              explicit.error = error;
            }
            if (!closed) {
              if (isMissingSession(error)) {
                setGone(true);
                setPhase("gone");
                toast("Session no longer exists.", "error", 3500);
              } else {
                setPhase("failed");
                toast("Save failed.", "error", 3000);
              }
            }
            return { ok: false, code: gone() ? "gone" : "failed" };
          }
        })();
      }

      function enqueueSave({ interactive = false } = {}) {
        return enqueueWrite({ interactive, force: false });
      }

      /**
       * Queue one write of the current text. `force` bypasses the
       * "already saved" skip, so a close can restore the baseline text after
       * an older write of a different value is already on the chain.
       */
      function enqueueWrite({ interactive = false, force = false } = {}) {
        if (closed) return Promise.resolve({ ok: false, code: "closed" });
        if (deleted() || gone()) return Promise.resolve({ ok: false, code: "gone" });

        const value = currentText();
        const bytes = noteBytes(value);
        if (bytes > NOTE_LIMITS.bytes) {
          setPhase("toolong");
          if (interactive) toast(tooLongMessage(bytes), "error", 4000);
          return Promise.resolve({ ok: false, code: "too-long" });
        }

        // Record this explicit intent before the already-saved shortcut: a
        // newer explicit save or close supersedes an older in-flight explicit
        // write, even when it needs no write of its own. `savedText` is only
        // this dialog's last observed persisted value, so a no-op intent still
        // asks the shared reconciler to converge the store to it; otherwise a
        // store drift after an older writer's repair would go unnoticed. The
        // no-op deliberately leaves `inflight` false so reconcile runs.
        const seq = recordIntent(value, { explicit: true });
        if (!force && value === savedText()) {
          // No write of our own is needed, but the store may have drifted
          // since this baseline was observed. Await the reconciler and report
          // its outcome: a failed repair must not masquerade as a save.
          // This branch never turns a typed edit into a write.
          return (async () => {
            const repair = await scheduleRepair(sessionID);
            // A newer explicit intent may own the session now. Its save (or
            // failure) supersedes this no-op entirely: ignore the repair
            // result and touch no UI state, including a missing-session error
            // that belonged to a stale read. The newer save or typed edit
            // already owns the phase.
            const newest = reloadState.latestExplicit.get(sessionID);
            const current = Boolean(newest) && newest.epoch === epoch && newest.seq === seq;
            if (!current) return { ok: false, code: "stale" };
            if (!repair.ok) {
              if (isMissingSession(repair.error)) {
                setGone(true);
                setPhase("gone");
                toast("Session no longer exists.", "error", 3500);
                return { ok: false, code: "gone" };
              }
              setPhase("failed");
              toast("Save failed.", "error", 3000);
              return { ok: false, code: "failed" };
            }
            // Still our intent, but an unverified repair (for example one
            // that returned while our own write was in flight) must not be
            // reported as a successful save.
            if (!repair.verified) {
              setPhase("failed");
              toast("Save failed.", "error", 3000);
              return { ok: false, code: "failed" };
            }
            if (!closed) {
              if (currentText() === value && !deleted() && !gone()) {
                setPhase("saved");
              } else if (!deleted() && !gone() && noteBytes(currentText()) <= NOTE_LIMITS.bytes) {
                setPhase("unsaved");
              }
            }
            return { ok: true };
          })();
        }
        const queued = reloadState.latestExplicit.get(sessionID);
        if (queued && queued.epoch === epoch && queued.seq === seq) queued.inflight = true;
        setPhase("saving");
        lastQueuedValue = value;
        pendingWrites += 1;
        const job = chain.then(() => writeNotes(value, seq));
        chain = job.then(
          () => {
            pendingWrites -= 1;
          },
          () => {
            pendingWrites -= 1;
          },
        );
        return job;
      }

      /**
       * If a write is still on the chain and it captured a different value
       * than the editor currently holds, queue one forced write of the editor
       * text. It lands after the held job, so the latest text wins without
       * waiting for the chain, and a revert to the saved baseline still wins.
       */
      function reconcilePendingWrite() {
        const value = currentText();
        if (pendingWrites > 0 && lastQueuedValue !== value) {
          void enqueueWrite({ interactive: false, force: true });
          return true;
        }
        return false;
      }

      async function saveInteractive() {
        if (closed) return { ok: false, code: "closed" };
        if (deleted()) {
          toast("Session deleted", "info", 2200);
          return { ok: false, code: "deleted" };
        }
        if (gone()) {
          toast("Session no longer exists.", "error", 3000);
          return { ok: false, code: "gone" };
        }
        return enqueueSave({ interactive: true });
      }

      function copyAll() {
        const value = currentText();
        let ok = false;
        try {
          const copy = context.renderer?.copyToClipboardOSC52;
          ok = typeof copy === "function" && copy.call(context.renderer, value) === true;
        } catch {
          ok = false;
        }
        toast(ok ? "Copy requested" : "Clipboard unavailable", ok ? "info" : "error", ok ? 1800 : 3000);
        return ok;
      }

      /**
       * One serialized terminal-state reconciler per dialog. It performs one
       * real operation per iteration: service each queued suspend in FIFO
       * order, then one resume per finished run once no editor is active. A
       * suspend waits for any pending resume to settle, so an editor never
       * starts while the TUI is active.
       */
      async function reconcileEditorTerminal() {
        if (terminalSyncing) return null;
        terminalSyncing = true;
        let resumeRetries = 0;
        try {
          for (;;) {
            if (suspendRequests.length > 0) {
              const request = suspendRequests.shift();
              try {
                await context.renderer.suspend();
              } catch (error) {
                request.reject(error);
                return null;
              }
              request.resolve();
              continue;
            }
            if (editorDepth === 0 && pendingResumes > 0) {
              pendingResumes -= 1;
              try {
                await context.renderer.resume();
              } catch {
                // Keep the debt for a later pass and retry once here. A
                // persistently failing renderer must not spin.
                pendingResumes += 1;
                resumeRetries += 1;
                if (resumeRetries >= 2) return null;
                continue;
              }
              if (resumeRetries > 0) {
                // The retry proved the terminal can resume; it is active now,
                // so the whole resume debt is settled.
                pendingResumes = 0;
              }
              continue;
            }
            break;
          }
          return null;
        } finally {
          terminalSyncing = false;
          // Never strand a caller whose suspend request was not serviced.
          const remainder = suspendRequests.splice(0);
          for (const request of remainder) {
            request.reject(new Error("Editor terminal sync stopped"));
          }
        }
      }

      /** A renderer view that serializes terminal changes for editor runs. */
      function editorRenderer() {
        const renderer = context.renderer;
        if (!renderer || typeof renderer.suspend !== "function") return renderer;
        return {
          async suspend() {
            // Count the run before awaiting; this resolves only after the
            // reconciler has suspended the terminal for this run.
            editorDepth += 1;
            const request = {};
            const completed = new Promise((resolve, reject) => {
              request.resolve = resolve;
              request.reject = reject;
            });
            suspendRequests.push(request);
            if (!terminalSyncing) void reconcileEditorTerminal();
            try {
              await completed;
            } catch (error) {
              editorDepth = Math.max(0, editorDepth - 1);
              void reconcileEditorTerminal();
              throw error;
            }
          },
          resume() {
            editorDepth = Math.max(0, editorDepth - 1);
            pendingResumes += 1;
            void reconcileEditorTerminal();
          },
        };
      }

      /**
       * Edit the current note in $VISUAL/$EDITOR. A successful editor run
       * replaces the dialog text and saves it; an empty file clears the note.
       * Copying and editing never touch the composer.
       */
      async function editInEditor() {
        const run = ++editorRun;
        // The invocation's text is captured before the editor opens, so a
        // later run cannot change what this one edits.
        const value = currentText();
        if (closed || deleted() || gone()) return;
        let result;
        try {
          result = await editText({
            value,
            renderer: editorRenderer(),
            cwd: process.cwd(),
          });
        } catch {
          result = { ok: false, code: "editor-failed" };
        }
        if (closed) return;
        if (run !== editorRun) return;
        if (!result || !result.ok) {
          toast(
            result?.code === "no-editor"
              ? "Set $VISUAL or $EDITOR to use the editor."
              : "Failed to open editor.",
            "error",
            3000,
          );
          return;
        }
        applyText(result.text);
        safe(() => {
          if (editor && !editor.isDestroyed) {
            if (editor.plainText !== result.text) editor.setText?.(result.text);
            editor.gotoLineEnd?.();
            editor.focus?.();
          }
        });
        void saveInteractive();
      }

      function disposeHandles() {
        try {
          disposeLayer?.();
        } catch {
          // The host may already have disposed the layer with the view.
        }
        disposeLayer = null;
        try {
          offDeleted?.();
        } catch {
          // Best effort.
        }
        offDeleted = null;
      }

      /** Mark the dialog closed without touching the write chain. */
      function markClosed() {
        closed = true;
        openState = "idle";
        active = null;
        disposeHandles();
      }

      /**
       * Best-effort flush used by host dismissal and plugin disposal. A held
       * write of an older value is reconciled first, so the editor's current
       * text (including a revert to the saved baseline) lands last.
       */
      function flushOnClose() {
        if (deleted() || gone()) return;
        const value = currentText();
        if (noteBytes(value) > NOTE_LIMITS.bytes) return;
        if (reconcilePendingWrite()) return;
        if (value !== savedText()) {
          void enqueueSave({ interactive: false });
          return;
        }
        // Matching this dialog's baseline is not the same as matching the
        // store: an older writer's repair may have applied a newer clear
        // since that baseline was observed. Record the explicit intent and
        // let the shared reconciler converge the store; it reads first and
        // performs no update when the store already matches. Fire and forget:
        // host dismissal cannot await, and repairs drain after disposal.
        recordIntent(value, { explicit: true });
        scheduleRepair(sessionID);
      }

      function closeDialog() {
        if (closed) return;
        markClosed();
        safe(() => context.ui.dialog.clear());
      }

      /** Host-side dismissal: clear our handles, then best-effort flush. */
      function hostClosed() {
        if (closed) return;
        flushOnClose();
        markClosed();
      }

      /**
       * Plugin disposal: flush while saving is still allowed, then mark closed.
       * The write is not awaited, so disposal stays synchronous, and a later
       * host dismissal sees `closed` and does not write twice.
       */
      function shutdown() {
        if (closed) return;
        flushOnClose();
        markClosed();
        safe(() => context.ui.dialog.clear());
      }

      /**
       * Enter/Escape: exactly one explicit save of the text captured now.
       * If the editor changed while that save was in flight, leave the dialog
       * open with the newer text Unsaved; a second Enter/Escape starts a new
       * explicit save. Never chase edits with another write here.
       */
      async function requestClose() {
        if (closed || closing) return;
        if (deleted() || gone()) {
          closeDialog();
          return;
        }
        closing = true;
        try {
          const value = currentText();
          if (value === savedText()) {
            // This dialog's baseline is only the last value it observed
            // persisted; an older writer's repair may have cleared the store
            // since. Record a newer explicit intent so an older in-flight
            // write cannot clobber it, then await the shared reconciler so a
            // failed repair keeps the dialog open instead of losing the note
            // silently. `closing` already blocks a second close attempt.
            const closeSeq = recordIntent(value, { explicit: true });
            // A repair may confirm another intent, for example a newer save
            // already in flight, so close only when it verified this close's
            // own text and this setup's close intent is still the newest
            // explicit one. Otherwise stay open and leave the text Unsaved.
            const ownsClose = () => {
              const newest = reloadState.latestExplicit.get(sessionID);
              return Boolean(newest) && newest.epoch === epoch && newest.seq === closeSeq;
            };
            const confirmsClose = (result) => result.ok && result.verified === true && ownsClose();
            const markUnsaved = () => {
              if (!deleted() && !gone() && noteBytes(currentText()) <= NOTE_LIMITS.bytes) {
                setPhase("unsaved");
              }
            };
            // An older write from this dialog can land while the repair
            // reads, after the repair already saw the old store. `closing`
            // keeps that writer from scheduling its own repair, so converge
            // again whenever a write landed during the await. A write that
            // lands after this loop closes sees `closing` false and repairs
            // itself.
            let landings = writeLandings;
            let repair = await scheduleRepair(sessionID);
            for (let guard = 0; ; guard += 1) {
              if (closed) return;
              if (!repair.ok) {
                // A newer explicit save owns the session and its UI now. Its
                // state must stand, including a stale missing-session error
                // left over from this close's held read.
                if (!ownsClose()) return;
                if (isMissingSession(repair.error)) {
                  setGone(true);
                  setPhase("gone");
                  toast("Session no longer exists.", "error", 3500);
                } else {
                  setPhase("failed");
                  toast("Save failed.", "error", 3000);
                }
                return;
              }
              if (!confirmsClose(repair)) {
                if (ownsClose()) markUnsaved();
                return;
              }
              if (writeLandings === landings) break;
              if (guard >= 32) {
                markUnsaved();
                return;
              }
              landings = writeLandings;
              repair = await scheduleRepair(sessionID);
            }
            if (currentText() !== value) {
              markUnsaved();
              return;
            }
            closeDialog();
            return;
          }
          const result = await enqueueWrite({ interactive: true });
          if (!result.ok) return;
          if (closed) return;
          // Compare with the text captured for this close, not the saved
          // baseline: an outdated write may have skipped the baseline update
          // because a newer explicit intent owns it. Closing is safe only
          // when no newer explicit intent carries different text; that save
          // owns the store even if the editor has returned to `value`.
          const newest = reloadState.latestExplicit.get(sessionID);
          const latestValue = newest ? newest.value : value;
          if (currentText() === value && latestValue === value) {
            closeDialog();
            return;
          }
          if (!deleted() && !gone() && noteBytes(currentText()) <= NOTE_LIMITS.bytes) {
            setPhase("unsaved");
          }
        } finally {
          closing = false;
        }
      }

      function onDeleted(event) {
        if (closed) return;
        const id = eventSessionID(event);
        if (id !== sessionID) return;
        setDeleted(true);
        setPhase("deleted");
        toast("Session deleted", "info", 2500);
      }

      const statusText = () => {
        const bytes = noteBytes(text());
        const suffix = `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
        if (deleted()) return `Session deleted · ${suffix} · saving disabled`;
        if (gone()) return `Session no longer exists. · ${suffix} · saving disabled`;
        if (phase() === "saving") return `Saving… · ${suffix}`;
        if (phase() === "failed") return `Save failed · ${suffix}`;
        if (phase() === "toolong") return `Too long · ${suffix} (limit ${NOTE_LIMITS.bytes})`;
        if (phase() === "saved") {
          const stamp = formatClock(savedAt());
          return stamp ? `Saved ${stamp} · ${suffix}` : `Saved · ${suffix}`;
        }
        if (phase() === "loaded") return `Unsaved · ${suffix}`;
        return `Unsaved · ${suffix}`;
      };

      const statusColor = () => {
        if (deleted() || gone() || phase() === "failed" || phase() === "toolong") return errorColor();
        return muted();
      };

      const action = (caption, onClick) =>
        h(
          "text",
          {
            style: () => ({ fg: accent() }),
            height: 1,
            flexShrink: 0,
            onMouseUp: (event) => {
              event?.stopPropagation?.();
              onClick();
            },
          },
          caption,
        );

      const attachEditor = (element) => {
        editor = element;
        if (!element || element.isDestroyed) return;
        queueMicrotask(() => {
          if (!element || element.isDestroyed || closed) return;
          safe(() => {
            if (element.plainText !== initialText) element.setText?.(initialText);
            element.gotoLineEnd?.();
            element.focus?.();
          });
        });
      };

      const NotesView = () => {
        // Element key props are unreliable on this host; the dialog's own
        // keymap layer is the key channel. Avoid plain-letter bindings so the
        // textarea stays ordinary text.
        const dispose = context.keymap.layer(() => ({
          mode: "global",
          priority: 20,
          commands: [
            { id: "sess-notes.save", title: "Save notes", bind: "ctrl+s", run: () => saveInteractive() },
            {
              id: "sess-notes.copy",
              title: "Copy all notes",
              bind: "ctrl+c",
              // Always consume the key: a false result would let a host
              // Ctrl+C binding run, which can exit the TUI. The toast still
              // reports Copy requested or Clipboard unavailable.
              run: () => {
                copyAll();
                return true;
              },
            },
            { id: "sess-notes.copy-leader", title: "Copy all notes", bind: "<leader>y", run: () => copyAll() },
            { id: "sess-notes.edit", title: "Edit notes in editor", bind: "<leader>e", run: () => editInEditor() },
            {
              id: "sess-notes.newline",
              title: "Insert newline",
              bind: "return",
              run: () =>
                safe(() => {
                  if (typeof editor?.newLine === "function") editor.newLine();
                  else editor?.insertText?.("\n");
                }),
            },
            { id: "sess-notes.close", title: "Close notes", bind: "escape", run: () => requestClose() },
          ],
        }));
        if (typeof dispose === "function") disposeLayer = dispose;
        if (typeof onCleanup === "function") {
          onCleanup(() => {
            if (!closed) hostClosed();
          });
        }

        return h(
          "box",
          { flexDirection: "column", gap: 1, paddingBottom: 1 },
          h(
            "box",
            { flexDirection: "row", gap: 2, height: 1, paddingLeft: 2, paddingRight: 2, flexShrink: 0 },
            h(
              "text",
              { style: () => ({ fg: accent() }), height: 1, flexShrink: 0 },
              h("b", {}, "Session notes"),
            ),
            h(
              "text",
              {
                style: () => ({ fg: muted() }),
                height: 1,
                flexGrow: 1,
                wrapMode: "none",
                truncate: true,
              },
              () => label(),
            ),
            h(
              "text",
              {
                style: () => ({ fg: muted() }),
                height: 1,
                flexShrink: 0,
                onMouseUp: (event) => {
                  event?.stopPropagation?.();
                  void requestClose();
                },
              },
              "esc",
            ),
          ),
          h("textarea", {
            ref: attachEditor,
            width: width,
            minHeight: EDITOR_ROWS,
            maxHeight: EDITOR_ROWS,
            wrapMode: "word",
            focused: true,
            focusable: true,
            placeholder: "What's left?",
            backgroundColor: () => raised(),
            keyBindings: [
              { name: "return", action: "newline" },
              { name: "return", shift: true, action: "newline" },
              { name: "return", ctrl: true, action: "newline" },
              { name: "return", meta: true, action: "newline" },
              { name: "j", ctrl: true, action: "newline" },
            ],
            onContentChange: (value) => {
              const next = typeof value === "string" ? value : safe(() => editor?.plainText);
              if (typeof next === "string") applyText(next);
            },
            onMouseDown: () => safe(() => editor?.focus?.()),
          }),
          h(
            "box",
            { flexDirection: "row", gap: 2, height: 1, paddingLeft: 2, paddingRight: 2, flexShrink: 0 },
            h(
              "text",
              {
                style: () => ({ fg: statusColor() }),
                height: 1,
                flexShrink: 0,
                wrapMode: "none",
                truncate: true,
              },
              statusText,
            ),
            h("text", { height: 1, flexGrow: 1 }),
            h(
              "text",
              { style: () => ({ fg: muted() }), height: 1, flexShrink: 1, wrapMode: "none", truncate: true },
              "enter newline · ctrl+s save · esc close · ctrl+c copy · <leader>e edit",
            ),
          ),
          h(
            "box",
            { flexDirection: "row", gap: 3, height: 1, paddingLeft: 2, paddingRight: 2, flexShrink: 0 },
            action("Copy all", () => copyAll()),
            action("Close", () => void requestClose()),
          ),
        );
      };

      active = { close: requestClose, dispose: shutdown };

      try {
        context.ui.dialog.show(() => h(NotesView, {}), () => hostClosed());
        safe(() => context.ui.dialog.set?.({ size: DIALOG_SIZE, centered: true }));
      } catch {
        shutdown();
        toast("Could not open the notes editor.", "error", 3000);
        return false;
      }

      if (!closed) {
        try {
          offDeleted = context.data.on("session.deleted", onDeleted);
        } catch {
          offDeleted = null;
        }
      }

      return true;
    }

    cleanups.push(
      context.keymap.layer(() => ({
        mode: "global",
        commands: [
          {
            id: "sess-notes.open",
            title: "Session notes",
            group: "Session",
            palette: true,
            slash: { name: "notes" },
            run: openNotes,
          },
        ],
        bindings: [],
      })),
    );

    return () => {
      disposed = true;
      for (const cleanup of cleanups) {
        try {
          if (typeof cleanup === "function") cleanup();
        } catch {
          // One broken disposer must not leak the rest.
        }
      }
      try {
        active?.dispose?.();
      } catch {
        // Best effort.
      }
      active = null;
    };
  },
});
