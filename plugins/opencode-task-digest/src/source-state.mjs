// Source-state merging for opencode-task-digest.
//
// Every periodic message read allocates fresh arrays and objects. Publishing a
// new state object for an unchanged read reruns the digest source effect and
// re-renders the view, which looks like constant refreshing even when a task
// has finished. These helpers publish a new state only when the content the
// digest consumes actually changed.

function revertKey(revert) {
  if (!revert) return ""
  if (typeof revert === "string") return revert
  return String(revert.messageID ?? revert.messageId ?? revert.id ?? "")
}

/** A cheap structural fingerprint of everything the digest consumes. Message
 *  arrays are freshly allocated on every host read, so reference equality is
 *  not enough; text lengths and part statuses catch streaming growth. */
export function sourceFingerprint(messages, revert) {
  const list = Array.isArray(messages) ? messages : []
  let signature = `${revertKey(revert)}|${list.length}`
  for (const message of list) {
    const info = message?.info ?? message
    const parts = message?.parts ?? info?.parts ?? message?.content ?? []
    signature += `|${message?.id ?? info?.id ?? message?.messageID ?? info?.messageID ?? ""}#${Array.isArray(parts) ? parts.length : 0}`
    if (Array.isArray(parts)) {
      for (const part of parts) {
        signature += `:${part?.id ?? ""}:${part?.type ?? ""}:${typeof part?.text === "string" ? part.text.length : 0}:${part?.state?.status ?? ""}`
      }
    }
  }
  return signature
}

/** Return the state to publish for a successful read. When the session, the
 *  consumed content and the error marker are unchanged, the previous object is
 *  returned untouched so solid does not notify and no reader reruns. */
export function sourceStateFor(state, sessionID, messages, revert) {
  const list = Array.isArray(messages) ? messages : []
  const signature = sourceFingerprint(list, revert)
  if (
    state &&
    state.sessionID === sessionID &&
    state.signature === signature &&
    state.error === null &&
    state.loaded === true
  ) {
    return { state, changed: false }
  }
  return {
    state: { sessionID, messages: list, revert, signature, loaded: true, error: null },
    changed: true,
  }
}

/** Return the state to publish for a failed read. Repeating the same error for
 *  the same session is not a change; a different error or session is. */
export function sourceErrorState(state, sessionID, error) {
  const message = String(error ?? "")
  if (state && state.sessionID === sessionID && state.error === message) {
    return { state, changed: false }
  }
  return {
    state: state && state.sessionID === sessionID
      ? { ...state, loaded: true, error: message }
      : { sessionID, messages: [], revert: null, signature: "", loaded: true, error: message },
    changed: true,
  }
}
