// Whether the full-screen viewer's global keymap layer may consume keys.
//
// The viewer binds single letters (`n`/`p` stream navigation, `m` model
// picker, `o` display options, ...) in a `mode: "global"`, priority-100
// layer. Global layers stay registered while a host dialog is open, and the
// host pushes the keymap mode "modal" whenever its dialog stack is non-empty.
// A viewer layer that stays enabled in that mode is consulted first and
// swallows the letter, so the dialog's own filter field never sees it (typing
// "nano" in a model select used to jump to the next activity item instead of
// filtering). Disable the layer in "modal"; every other mode ("base", ...)
// keeps the viewer fully usable.
export function viewerKeysEnabled(mode) {
  return mode !== "modal"
}
