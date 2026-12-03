// TUI side of the fav-models plugin.
//
// F3 opens a picker over a user-editable ladder of real model+effort pairs,
// starting at the current or last-used rung. Enter or a number key
// switches, Esc leaves the model unchanged. Unlike alias-based favourites,
// these target the real model id and pass the effort as the `variant`, so
// changing the ladder never requires regenerating provider aliases. The
// ladder is re-read every time the picker opens, so hand edits take effect
// immediately.

import { Plugin } from "@opencode/plugin/tui";
import { catalogRows, effortChoices, entryFromModel, filterCatalog } from "./catalog.js";
import { FavModelsRpc } from "./control.js";
import { createModelPicker, syncAutoComposer } from "./command.js";
import { showModelDialog } from "./dialog.js";
import { setEntryFields, showLadderEditor } from "./ladder-editor.js";
import { showRungEditor } from "./rung.js";
import { addEntry, readLadder, writeLadder } from "./ladder-store.js";

async function rollbackEnable(rpc, sessionID, wasEnabled) {
  try {
    const off = await rpc.disable({ sessionID });
    if (off?.sessionID !== sessionID || off.enabled !== false) throw new Error("invalid disable confirmation");
    return wasEnabled ? "automatic switching was rolled back" : "automatic switching is off (disable confirmed)";
  } catch {
    return "automatic switching may be enabled; run the status command or press F3 to disable it";
  }
}

export default Plugin.define({
  id: "fav-models",
  async setup(context) {
    let active = true;
    const toast = (message, variant = "info") => context.ui.toast.show({ title: "fav-models", variant, message });
    const session = () => {
      const route = context.ui.router.current();
      if (route?.type !== "session" || typeof route.sessionID !== "string" || !route.sessionID.trim()) throw new Error("open a session first");
      return route.sessionID;
    };
    const rpc = () => context.client.rpc(FavModelsRpc);

    function ladderOptions() {
      const ladder = readLadder();
      if (!ladder.entries.length) throw new Error("the ladder is empty");
      return ladder.entries.map((entry, i) => ({
        title: `${i + 1}. ${entry.label || "(unlabeled)"} · ${entry.providerID}/${entry.modelID}${entry.variant ? `@${entry.variant}` : ""}`,
        value: entry.label,
        footer: entry.note,
      }));
    }

    // Shared by the session toggle and the home-screen staged opt-in: ask for
    // the candidate labels, then enable and confirm the control state.
    async function chooseLabels(remembered = []) {
      const options = ladderOptions();
      const labels = await showModelDialog(context, { title: "Allow automatic switching", current: "0", options, multi: true, initialChecked: remembered });
      if (labels === undefined || labels === null || !active) return undefined;
      return labels;
    }

    async function applyEnable(sessionID, labels) {
      let enabled;
      try {
        enabled = await rpc().enable({ sessionID, labels });
        if (!active) return undefined;
        if (enabled?.sessionID !== sessionID || enabled.enabled !== true || !Array.isArray(enabled.allowed) || enabled.allowed.length !== labels.length || labels.some((label, i) => enabled.allowed[i] !== label) || enabled.initial?.label !== labels[0] || typeof enabled.initial.providerID !== "string" || typeof enabled.initial.modelID !== "string") throw new Error("invalid enable confirmation");
      } catch (error) {
        if (!active) return undefined;
        throw new Error(`${error?.message || "enable confirmation failed"}; ${await rollbackEnable(rpc(), sessionID, false)}`);
      }
      let status;
      try {
        status = await rpc().status({ sessionID });
        if (!active) return undefined;
        if (status?.sessionID !== sessionID || status.enabled !== true || !(status.limit === null || Number.isInteger(status.limit))) throw new Error("invalid status confirmation");
      } catch (error) {
        if (!active) return undefined;
        throw new Error(`${error?.message || "post-enable confirmation failed"}; ${await rollbackEnable(rpc(), sessionID, true)}`);
      }
      return { enabled, status };
    }

    async function enableAuto(sessionID, remembered) {
      const labels = await chooseLabels(remembered);
      if (labels === undefined) return;
      if (session() !== sessionID) throw new Error("session changed during selection");
      if (!labels.length) throw new Error("select at least one labeled rung");
      const confirmation = await applyEnable(sessionID, labels);
      if (!confirmation) return;
      const { enabled, status } = confirmation;
      try {
        if (session() !== sessionID) throw new Error("session changed during enablement");
        if (!(await syncAutoComposer(context, enabled.initial))) throw new Error("composer did not switch to the first candidate");
        if (session() !== sessionID) throw new Error("session changed during enablement");
        const confirmed = await statusFor(sessionID);
        if (!confirmed?.enabled || confirmed.allowed.length !== labels.length || labels.some((label, i) => confirmed.allowed[i] !== label)) throw new Error("automatic switching was disabled during composer synchronization");
      } catch (error) {
        throw new Error(`${error?.message || "initial model switch failed"}; ${await rollbackEnable(rpc(), sessionID, true)}`);
      }
      toast(`Automatic switching enabled: ${enabled.allowed.join(", ")} · ${status.limit === null ? "no switch limit" : `limit ${status.limit}`}, cooldown ends ${status.cooldownEndsAt || "none"}`);
    }

    // The home-screen opt-in is applied to the session the picker just
    // created. It has no pre-selection to compare against, and command.js
    // reports the outcome next to the new-session message.
    async function enableForSession(sessionID, labels) {
      await applyEnable(sessionID, labels);
    }

    // The dialog header and `a` key use these. A failed status read hides the
    // header rather than showing a stale or invented state.
    async function statusFor(sessionID) {
      try {
        const result = await rpc().status({ sessionID });
        if (!active || result?.sessionID !== sessionID || typeof result.enabled !== "boolean" || !Array.isArray(result.allowed) || !Number.isInteger(result.used) || !(result.limit === null || Number.isInteger(result.limit)) || typeof result.cooldownEndsAt !== "number") return undefined;
        return result;
      } catch {
        return undefined;
      }
    }

    async function toggleAuto(sessionID) {
      const current = await statusFor(sessionID);
      if (!current) throw new Error("status unavailable");
      if (current.enabled) {
        const result = await rpc().disable({ sessionID });
        if (!active) return;
        if (result?.sessionID !== sessionID || result.enabled !== false) throw new Error("invalid disable confirmation");
        toast("Automatic switching disabled");
        return;
      }
      await enableAuto(sessionID, current.remembered ?? []);
    }

    // Choosing a rung still wins over automatic switching. Confirm the
    // session control is off immediately before the switch, not when the menu
    // opens: that keeps the menu's status and enable actions useful while
    // refusing to switch when the confirmation fails.
    async function beforeApply(sessionID) {
      const rpc = context.client.rpc(FavModelsRpc);
      const result = await rpc.disable({ sessionID });
      if (!active) throw new Error("plugin unloaded");
      if (result?.sessionID !== sessionID || result?.enabled !== false) throw new Error("invalid disable confirmation");
      const current = context.ui.router.current();
      if (current?.type !== "session" || current.sessionID !== sessionID) throw new Error("session changed during confirmation");
    }

    // `a` in the ladder editor opens the full model catalog. The catalog is
    // read from the TUI's location model store so the list, metadata and
    // effort variants match what the rest of the UI shows.
    //
    // The host draws `footer`/`searchFooter` as a right-hand column, so the
    // model metadata sits beside the name instead of wrapping underneath it.
    // `titleWidth` leaves room for that column on wide terminals.
    const catalogTitleWidth = () => {
      const width = Number(context.renderer?.width) || Number(process.stdout?.columns) || 0;
      return width ? Math.max(20, Math.min(60, width - 60)) : 56;
    };
    const catalogOption = (row) => {
      const meta = row.description;
      return {
        title: row.title,
        value: row.value,
        footer: meta,
        searchFooter: meta,
        titleWidth: catalogTitleWidth(),
      };
    };

    // Stable identity for the screen a dialog flow belongs to. Plugin routes
    // all share type "plugin" but differ by name, so the key includes it.
    const routeKey = (route) => JSON.stringify([
      route?.type ?? "",
      route?.sessionID ?? "",
      route?.name ?? "",
    ]);
    const currentRouteKey = () => {
      try {
        return routeKey(context.ui.router.current());
      } catch {
        return undefined;
      }
    };

    async function addFromCatalog(ctx, ladder) {
      // `ladder` is the snapshot the editor opened on; labels and the append
      // use fresh reads so a concurrent hand edit is not overwritten blindly.
      void ladder;
      // The catalog sync can yield for a while. Remember the screen it was
      // opened from and never show a dialog after navigation.
      const expectedRoute = currentRouteKey();
      const routeChanged = () =>
        expectedRoute === undefined || currentRouteKey() !== expectedRoute;
      let location;
      try {
        location = ctx.location ?? ctx.data.location.default();
      } catch (error) {
        if (active) toast(`failed to resolve the catalog location: ${error?.message || String(error)}`, "error");
        return false;
      }
      try {
        await ctx.data.location.model.sync(location);
      } catch (error) {
        if (active) toast(`failed to load the model catalog: ${error?.message || String(error)}`, "error");
        return false;
      }
      if (!active || routeChanged()) return false;
      let models;
      try {
        models = ctx.data.location.model.list(location) ?? [];
      } catch (error) {
        if (active) toast(`failed to read the model catalog: ${error?.message || String(error)}`, "error");
        return false;
      }
      if (!active || routeChanged()) return false;

      const rows = catalogRows(models);
      if (!rows.length) {
        toast("fav-models: no models are available", "warning");
        return false;
      }

      let selected;
      try {
        const picking = ctx.ui.dialog.select({
          title: "Add a model to the ladder",
          placeholder: "Filter by model, provider, effort or capability",
          options: rows.map(catalogOption),
          search: (query) => filterCatalog(rows, query).map(catalogOption),
        });
        // The native select opens at the default width. `set` only applies
        // after `show`, so widen once the call above has created the dialog.
        try {
          ctx.ui.dialog.set?.({ size: "xlarge" });
        } catch {}
        selected = await picking;
      } catch (error) {
        if (active) toast(`failed to open the model catalog: ${error?.message || String(error)}`, "error");
        return false;
      }
      if (!active || routeChanged() || selected === undefined || selected === null) return false;
      const row = rows[Number(selected)];
      if (!row) return false;

      let variant = "";
      const variants = Array.isArray(row.model.variants) ? row.model.variants : [];
      if (variants.length) {
        let chosen;
        try {
          chosen = await ctx.ui.dialog.select({
            title: `Effort for ${row.title}`,
            options: effortChoices(row.model),
          });
        } catch (error) {
          if (active) toast(`failed to choose an effort: ${error?.message || String(error)}`, "error");
          return false;
        }
        if (!active || routeChanged() || chosen === undefined || chosen === null) return false;
        variant = String(chosen);
      }

      let entry;
      let next;
      try {
        // One read for both the label collision check and the append: a
        // concurrent edit cannot make the freshly generated label duplicate
        // a row that this same snapshot already contains.
        const current = readLadder();
        entry = entryFromModel(row.model, variant, current.entries.map((item) => item.label));
        next = addEntry(current, entry);
        next.cursor = next.entries.length - 1;
        writeLadder(next);
      } catch (error) {
        if (active) toast(`failed to add the model: ${error?.message || String(error)}`, "error");
        return false;
      }
      if (!active) return false;
      toast(`added ${entry.label}`, "info");
      return true;
    }

    // Manual ladder editing: the dialog owns reorder/delete and persists each
    // change through the same atomic writer the picker uses. `a` opens the
    // model catalog and either outcome returns to the editor.
    async function editLadder() {
      if (!active) return;
      const expectedRoute = currentRouteKey();
      const sameRoute = () => expectedRoute !== undefined && currentRouteKey() === expectedRoute;
      for (;;) {
        let ladder;
        try {
          ladder = readLadder();
        } catch (error) {
          toast(`failed to read the ladder: ${error?.message || String(error)}`, "error");
          return;
        }
        let result;
        try {
          result = await showLadderEditor(context, {
            ladder,
            onMove: (next) => writeLadder(next),
            onDelete: (next) => writeLadder(next),
          });
        } catch (error) {
          if (!active) return;
          toast(`failed to edit the ladder: ${error?.message || String(error)}`, "error");
          return;
        }
        if (!active) return;
        if (result?.action === "edit") {
          // Navigation while the editor was open must not open the rung
          // editor either.
          if (!sameRoute()) return;
          let choice;
          try {
            choice = await showRungEditor(context, { label: result.label, note: result.note });
          } catch (error) {
            if (!active) return;
            toast(`failed to open the rung editor: ${error?.message || String(error)}`, "error");
            return;
          }
          if (!active) return;
          if (choice?.action === "save") {
            try {
              // The editor flushed its writes before resolving, so this
              // snapshot has every move/delete the user already made.
              writeLadder(setEntryFields(readLadder(), result.index, { label: choice.label, note: choice.note }));
            } catch (error) {
              if (!active) return;
              toast(`failed to save the rung: ${error?.message || String(error)}`, "error");
            }
          }
          if (!sameRoute()) return;
          continue;
        }
        if (result?.action !== "add") return;
        // Navigation while the editor was open must not open the catalog.
        if (!sameRoute()) return;
        // Moves and deletes are persisted by the editor, so refresh the
        // snapshot before the catalog opens.
        let snapshot;
        try {
          snapshot = readLadder();
        } catch (error) {
          toast(`failed to read the ladder: ${error?.message || String(error)}`, "error");
          return;
        }
        await addFromCatalog(context, snapshot);
        if (!active) return;
        // The catalog and effort dialogs can run long enough for the user to
        // navigate. Never reopen the editor on another screen or session.
        if (!sameRoute()) return;
      }
    }

    const picker = createModelPicker(context, {
      selectDialog: (args) => showModelDialog(context, args),
      editLadder,
      beforeApply,
      getStatus: statusFor,
      onToggle: toggleAuto,
      chooseLabels,
      enableForSession,
    });

    const dispose = context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "fav-models.show",
          title: "Favourite models: choose rung",
          group: "Model",
          bind: "f3",
          palette: true,
          run: () => picker.pick(0),
        },
        {
          id: "fav-models.edit",
          title: "Favourite models: edit ladder",
          group: "Model",
          palette: true,
          run: () => editLadder(),
        },
      ],
    }));

    return () => {
      active = false;
      try {
        dispose?.();
      } catch {
        /* the layer may already be gone during reload */
      }
    };
  },
});
