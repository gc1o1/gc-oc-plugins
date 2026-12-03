
/**
 * In-memory session state cache over the persistence layer. One state object
 * per session id per process; tools, the request pipeline and commands all
 * share it.
 */

import { newSessionData, type SessionData } from "./state.js"
import { loadState, saveState } from "./persistence.js"

const cache = new Map<string, SessionData>()

export function getSession(sessionId: string, manualDefault = false): SessionData {
  const cached = cache.get(sessionId)
  if (cached) return cached
  const loaded = loadState(sessionId) ?? newSessionData(sessionId, manualDefault)
  cache.set(sessionId, loaded)
  return loaded
}

export function saveSession(state: SessionData): void {
  cache.set(state.sessionId, state)
  saveState(state)
}

export function dropSession(sessionId: string): void {
  cache.delete(sessionId)
}

export function cachedSessionIds(): string[] {
  return [...cache.keys()]
}
