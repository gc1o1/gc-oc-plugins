// Minimal native PromptInfo/stash lifecycle, shared by handoff and picker tests.
export function draftHost(prompt = { text: "" }, previous = []) {
  const editor = (prompt) => ({
    prompt: structuredClone(prompt), cursorOffset: 2, isDestroyed: false,
    traits: { role: "prompt", owner: "opencode" },
    get plainText() { return this.prompt.text; },
  });
  const home = editor(prompt);
  const target = editor({ text: "" });
  const stash = structuredClone(previous);
  const calls = [];
  let route = { type: "home" };
  const renderer = { currentFocusedEditor: home };
  const context = {
    renderer,
    keymap: {
      commands: () => [
        { id: "prompt.stash", enabled: () => !!(home.isDestroyed ? target : home).plainText },
        ...(stash.length ? [{ id: "prompt.stash.pop", enabled: true }] : []),
      ],
      dispatch: (id) => {
        calls.push(id);
        const current = home.isDestroyed ? target : home;
        if (id === "prompt.stash") {
          stash.push(structuredClone(current.prompt));
          current.prompt = { text: "" };
          current.cursorOffset = 0;
        } else if (id === "prompt.stash.pop") {
          if (stash.length) current.prompt = stash.pop();
          current.cursorOffset = current.plainText.length;
        }
      },
    },
    ui: { router: {
      current: () => route,
      navigate: (destination) => {
        route = destination;
        home.isDestroyed = true;
        renderer.currentFocusedEditor = target;
      },
    } },
  };
  return { context, home, target, stash, calls, setRoute: (next) => { route = next; } };
}
