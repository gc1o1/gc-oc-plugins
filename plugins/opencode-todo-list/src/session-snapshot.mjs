// Session-scoped view state helpers for opencode-todo-list.
//
// The TUI stores one session snapshot in a signal. On a session switch the
// new session ID can be observed before its messages have loaded; rendering
// or summarizing the previous session's messages under the new ID would show
// and send the wrong task. These helpers make that boundary explicit, and the
// serial gate rejects out-of-order refresh responses.

export function blankSessionState(sessionID = null) {
  return {
    sessionID,
    snapshots: [],
    current: null,
    messages: [],
    revert: null,
    loaded: false,
    error: null,
  }
}

/** State to publish when a refresh for `sessionID` begins. A refresh for the
 *  same session leaves the current state alone; a switch blanks immediately,
 *  before the first await, so no renderer can pair the new ID with old data. */
export function beginSessionRefresh(state, sessionID) {
  if (!sessionID) return state
  if (state && state.sessionID === sessionID) return state
  return blankSessionState(sessionID)
}

/** The session-scoped view of state: the real snapshot only when its ID
 *  matches, otherwise an empty snapshot for the requested session. */
export function sessionSnapshot(state, sessionID) {
  if (!sessionID) return blankSessionState(null)
  if (state && state.sessionID === sessionID) return state
  return blankSessionState(sessionID)
}

/** Monotonic gate for refresh requests. Only the newest ticket is current;
 *  an older response arriving later is dropped. */
export function createSerialGate() {
  let current = 0
  return {
    begin() {
      current += 1
      return current
    },
    isCurrent(ticket) {
      return ticket === current
    },
  }
}
