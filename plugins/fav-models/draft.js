// Native stash commands preserve PromptInfo, including attachments and pasted
// text extmarks. Copying plainText alone would lose those parts. Renderer
// access is experimental (as in the sibling prompt-complete plugin), so use it
// only to identify composers and preserve the cursor, not to rebuild host state.
function promptEditor(context) {
  const editor = context.renderer?.currentFocusedEditor;
  return editor && !editor.isDestroyed && editor.traits?.role === "prompt" &&
    editor.traits?.owner === "opencode" && typeof editor.plainText === "string"
    ? editor : undefined;
}

function command(context, id) {
  return context.keymap?.commands?.().find((item) => item.id === id);
}

function enabled(item) {
  return item && (typeof item.enabled === "function" ? item.enabled() : item.enabled !== false);
}

export function captureDraftHandoff(context, {
  wait = () => new Promise((resolve) => setTimeout(resolve, 25)),
  attempts = 80,
} = {}) {
  // Remember identity before F3 steals focus, but stash only just before
  // navigation so edits during creation/enablement are included too.
  const original = promptEditor(context);
  return async (destination) => {
    const stash = command(context, "prompt.stash");
    const source = original && !original.isDestroyed ? original : promptEditor(context);
    if (!enabled(stash)) {
      if (source?.plainText) throw new Error("cannot preserve the draft: native prompt stash is unavailable");
      context.ui.router.navigate(destination);
      return;
    }
    if (!source || typeof context.keymap?.dispatch !== "function") {
      throw new Error("cannot preserve the draft: prompt handoff is unavailable");
    }

    const cursor = source.cursorOffset;
    let stashed = false;
    try {
      context.keymap.dispatch("prompt.stash");
      stashed = true;
      if (source.plainText) throw new Error("native prompt stash did not clear the draft");
      context.ui.router.navigate(destination);
      for (let i = 0; i < attempts; i++) {
        const route = context.ui.router.current();
        if (route?.type !== "session" || route.sessionID !== destination.sessionID) {
          throw new Error("screen changed during draft handoff");
        }
        const target = promptEditor(context);
        if (source.isDestroyed && target && target !== source && enabled(command(context, "prompt.stash.pop"))) {
          if (target.plainText) throw new Error("the new session already has a draft");
          context.keymap.dispatch("prompt.stash.pop");
          if (!target.plainText) throw new Error("native prompt restore did not restore the draft");
          if (Number.isInteger(cursor)) target.cursorOffset = cursor;
          return;
        }
        await wait();
      }
      throw new Error("the new session composer did not become ready");
    } catch (error) {
      // Failed navigation: restore home. Otherwise retain the full draft in
      // the native stash rather than popping it into an unrelated editor.
      if (stashed && context.ui.router.current()?.type === "home" &&
          !source.isDestroyed && !source.plainText && promptEditor(context) === source &&
          enabled(command(context, "prompt.stash.pop"))) {
        context.keymap.dispatch("prompt.stash.pop");
        if (Number.isInteger(cursor)) source.cursorOffset = cursor;
        throw error;
      }
      if (stashed) throw new Error(`${error?.message || String(error)}; draft saved in prompt stash — use Stash pop to recover it`);
      throw error;
    }
  };
}
