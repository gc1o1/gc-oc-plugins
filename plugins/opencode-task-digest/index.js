// The server-side entry point is intentionally inert. The task digest is a
// TUI-only plugin; this file exists so plugin discovery has a stable main.
const Plugin = { define: (definition) => definition }

export default Plugin.define({
  id: "task-digest",
  setup() {},
})
