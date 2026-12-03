// Test-only stub for the host-provided TUI module. The renderer fixtures import
// production components; only this small registration surface is needed for the
// module to load. OpenCode provides the real module at runtime.
export const Plugin = {
  define: (definition) => definition,
}

let context = null

export function setPluginContext(value) {
  context = value
}

export function usePlugin() {
  if (!context) throw new Error("the test host stub has no plugin context")
  return context
}
