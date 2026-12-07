// Server-side entry point. All work happens in the TUI entry point; this
// export only lets the package be loaded by OpenCode's plugin loader.
const Plugin = { define: (definition) => definition }

export default Plugin.define({
  id: "go-usage",
  setup() {},
})
