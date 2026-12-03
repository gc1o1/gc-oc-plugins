const replacements = {
  "@opencode/plugin/tui": "plugin.mjs",
  "@opentui/solid/jsx-runtime": "jsx.mjs",
  "@opentui/solid": "solid.mjs",
  "solid-js": "solid.mjs",
};

export function resolve(specifier, context, nextResolve) {
  if (replacements[specifier]) {
    return { url: new URL(replacements[specifier], import.meta.url).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
