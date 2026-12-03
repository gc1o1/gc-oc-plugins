// The server-side entry point is intentionally inert. The todo list is a
// TUI-only plugin; this file exists so plugin discovery has a stable main.
const Plugin = { define: (definition) => definition }

export default Plugin.define({
  id: "todo-list",
  setup() {},
})
