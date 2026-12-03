// Whether the digest viewer's global keymap layer may consume keys.
//
// The viewer binds single letters (`p`/`n`/`l` task navigation, `g` rebuild,
// `m` model picker, ...) in a `mode: "global"`, priority-100 layer. Global
// layers stay registered while a host dialog is open, and the host pushes the
// keymap mode "modal" whenever its dialog stack is non-empty. A viewer layer
// that stays enabled in that mode is consulted first and swallows the key, so
// the dialog's own filter field never sees a typed letter and its Escape never
// reaches the dialog to cancel it. Disable the layer in "modal"; every other
// mode ("base", "normal", "command", ...) keeps the viewer fully usable.
export function viewerKeysEnabled(mode) {
  return mode !== "modal"
}
