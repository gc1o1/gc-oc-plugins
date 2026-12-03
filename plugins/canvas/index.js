// canvas/index.js — server half of the canvas plugin. It registers the five
// model tools: no timers, no network. The TUI half lives in tui.js. State lives
// in the canvas store (tmpdir()/canvas by default), which the CLI shares.

import { mkdirSync } from "node:fs";
import { createCanvasTools } from "./tools.js";
import { canvasHome } from "./store.js";

// The server runtime resolves no @opencode/plugin* import (same idiom as
// scheduler/index.js): a local passthrough stands in for Plugin.define.
const Plugin = { define: (def) => def };

export default Plugin.define({
  id: "canvas",

  async setup(ctx) {
    try {
      mkdirSync(canvasHome(), { recursive: true });
    } catch {}

    const registration = await ctx.tool.transform((editor) => {
      for (const tool of createCanvasTools()) editor.add(tool);
    });

    return () => {
      Promise.resolve(registration)
        .then((reg) => reg?.dispose?.())
        .catch(() => {});
    };
  },
});
