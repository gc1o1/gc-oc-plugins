// latex/index.js — server half. Registers latex_render and latex_pdf_path; the
// TUI half lives in tui.js. No timers and no network.
import { createLatexTools } from "./src/tools.js";

// The server runtime resolves no @opencode/plugin* import (same idiom as the
// canvas plugin): a local passthrough stands in for Plugin.define.
const Plugin = { define: (def) => def };

export default Plugin.define({
  id: "latex",

  async setup(ctx) {
    const registration = await ctx.tool.transform((editor) => {
      for (const tool of createLatexTools(ctx)) editor.add(tool);
    });
    return () => {
      Promise.resolve(registration).then((reg) => reg?.dispose?.()).catch(() => {});
    };
  },
});
