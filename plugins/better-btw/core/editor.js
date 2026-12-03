// Keymap helpers for a focused textarea.
//
// The keymap convention used by the host layers is: a handler returning
// `undefined` consumes the key, while returning `false` lets the host binding
// run. These helpers hand a key back to the editor component's own native
// actions; they never implement editing logic themselves.

// Delete the character ahead of the caret, exactly as the editor's native
// "delete" action does (including selection handling).
export function deleteForward(editor) {
  if (!editor || typeof editor.deleteChar !== "function") return false;
  try {
    editor.deleteChar();
  } catch {
    // The editor owns this key even when its action fails; do not fall
    // through to the host binding.
  }
  return undefined;
}

// Move the caret one character to the right, using the editor's native action.
// The key stays consumed even if the action throws, for the same reason.
export function moveRight(editor) {
  if (!editor || typeof editor.moveCursorRight !== "function") return false;
  try {
    editor.moveCursorRight();
  } catch {
    // Keep the key consumed; see above.
  }
  return undefined;
}
