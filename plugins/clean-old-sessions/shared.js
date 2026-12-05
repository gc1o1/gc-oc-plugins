import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const DEFAULTS = Object.freeze({
  enabled: true,
  days: 30,
  minCandidates: 50,
  dryRun: false,
  protectPinned: true,
  protectTabs: true,
  protectCurrent: true,
  protectBusy: true,
})

export function userOptionsPath(env = process.env, home = env.HOME ?? homedir()) {
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode", "plugin-options", "clean-old-sessions.json")
}

export function readOptionsFile(env, home) {
  try {
    const value = JSON.parse(readFileSync(userOptionsPath(env, home), "utf8"))
    if (value && typeof value === "object" && !Array.isArray(value)) return value
  } catch {
    // Missing or malformed configuration falls back to defaults.
  }
  return {}
}

const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0

export function normalizeOptions(raw) {
  return Object.fromEntries(Object.entries(DEFAULTS).map(([key, fallback]) => {
    const value = raw?.[key]
    const valid = typeof fallback === "boolean"
      ? typeof value === "boolean"
      : positiveInteger(value) || (key === "minCandidates" && value === 0)
    return [key, valid ? value : fallback]
  }))
}

export function saveOptionsFile(raw, env, home) {
  let temp
  try {
    const opts = normalizeOptions(raw)
    const target = userOptionsPath(env, home)
    mkdirSync(dirname(target), { recursive: true })
    temp = `${target}.tmp-${process.pid}`
    try {
      writeFileSync(temp, `${JSON.stringify(opts, null, 2)}\n`, { mode: 0o600, flag: "wx" })
    } catch (error) {
      if (error?.code === "EEXIST") return null // The temp file belongs to another write.
      throw error
    }
    renameSync(temp, target)
    return opts
  } catch {
    if (temp) {
      try { unlinkSync(temp) } catch { /* Best effort. */ }
    }
    return null
  }
}

export function parseRunArgs(text, defaultsNow = DEFAULTS) {
  const { days: defaultDays, dryRun: defaultDryRun } = defaultsNow
  let days = defaultDays
  let dryRun = defaultDryRun
  let sawDays = false
  let sawDry = false
  const input = typeof text === "string" ? text.trim() : ""
  for (const token of input ? input.split(/\s+/) : []) {
    if (token === "dry" && !sawDry) {
      sawDry = dryRun = true
    } else if (!sawDays && /^\d+$/.test(token) && positiveInteger(Number(token))) {
      sawDays = true
      days = Number(token)
    } else {
      return { days: defaultDays, dryRun: defaultDryRun, error: "Usage: /clean-old-sessions [days] [dry]; days must be a positive integer." }
    }
  }
  return { days, dryRun, error: null }
}

export function stateDir(env = process.env, home = env.HOME ?? homedir()) {
  if (env.XDG_STATE_HOME) return join(env.XDG_STATE_HOME, "opencode")
  return join(env.OPENCODE_DATA_DIR || home, ".local", "state", "opencode")
}

export function pinsFile(env, home) {
  return join(stateDir(env, home), "session.json")
}

export function parsePinned(text) {
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return []
  }
  return Array.isArray(value?.pinned) ? value.pinned.filter((id) => typeof id === "string") : []
}

export function readPinned(file, { strict = false } = {}) {
  let text
  try {
    text = readFileSync(file, "utf8")
  } catch (error) {
    if (!strict || error?.code === "ENOENT") return []
    throw error
  }
  if (!strict) return parsePinned(text)
  const value = JSON.parse(text)
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid pin store.")
  if (!Object.hasOwn(value, "pinned")) return []
  if (!Array.isArray(value.pinned) || value.pinned.some((id) => typeof id !== "string" || !id)) {
    throw new Error("Invalid pinned session IDs.")
  }
  return value.pinned
}

export function activityOf(session) {
  const { updated = 0, viewed = 0 } = session?.time ?? {}
  const activity = Math.max(finitePositive(updated) ? updated : 0, finitePositive(viewed) ? viewed : 0)
  return activity || null
}

const finitePositive = (value) => Number.isFinite(value) && value > 0

// For deletion, an interrupted listing is unsafe: a missing row could be a
// protected descendant. A report can still use the rows up to the stop point.
export async function fetchAllSessions(client, { requireComplete = false } = {}) {
  const sessions = []
  const seenIDs = new Map()
  const seenCursors = new Set()
  let cursor
  for (let page = 0; page < 1000; page += 1) {
    const response = await client.session.list({ limit: 100, ...(cursor ? { cursor } : { order: "desc" }) })
    if (response?.error != null || response?.response?.ok === false) throw new Error("Session listing failed.")
    const body = response?.data ?? response
    const batch = Array.isArray(body) ? body : body?.data
    if (!Array.isArray(batch)) throw new Error("Unrecognized session list response.")
    for (const session of batch) {
      if (typeof session?.id !== "string" || !session.id) {
        if (requireComplete) throw new Error("Session listing returned a row without an ID.")
        continue
      }
      if (seenIDs.has(session.id)) {
        // If two pages disagree about the same row, the family snapshot is unstable.
        const previous = seenIDs.get(session.id)
        if (requireComplete && (previous.parentID !== session.parentID || activityOf(previous) !== activityOf(session))) {
          throw new Error("Session listing changed during pagination.")
        }
        continue
      }
      seenIDs.set(session.id, session)
      sessions.push(session)
    }
    const next = response?.cursor?.next ?? body?.cursor?.next
    if (!next) return sessions
    if (seenCursors.has(next)) break
    seenCursors.add(next)
    cursor = next
  }
  if (requireComplete) throw new Error("Could not finish paginating sessions.")
  return sessions
}

export function selectCandidates({ sessions, protectedIDs, now, days }) {
  const cutoff = now - days * 86400_000
  const children = new Map()
  for (const session of sessions) {
    if (!session.parentID) continue
    if (!children.has(session.parentID)) children.set(session.parentID, [])
    children.get(session.parentID).push(session)
  }

  const candidates = []
  let skipped = 0
  for (const root of sessions) {
    if (root.parentID) continue
    let activity = 0
    const family = [root]
    // Descend the full tree, not just one level: removing a root can cascade.
    while (family.length) {
      const member = family.pop()
      const last = activityOf(member)
      if (protectedIDs.has(member.id) || last === null || last >= cutoff) {
        activity = 0
        break
      }
      activity = Math.max(activity, last)
      for (const child of children.get(member.id) ?? []) family.push(child)
    }
    if (activity) {
      const { id, title = id } = root
      candidates.push({
        id, title, directory: root.location?.directory ?? root.directory ?? "", activity,
        updated: root.time?.updated ?? null, viewed: root.time?.viewed ?? null,
      })
    } else {
      skipped += 1
    }
  }
  candidates.sort((a, b) => a.activity - b.activity)
  return { cutoff, candidates, skipped, oldest: candidates[0]?.activity ?? null, newest: candidates.at(-1)?.activity ?? null }
}

export function relativeAge(ms, now) {
  if (!finitePositive(ms)) return "never"
  const days = Math.floor(Math.max(0, now - ms) / 86400_000)
  return days ? `${days}d ago` : "today"
}

const singleLine = (text) => String(text ?? "").replace(/[\x00-\x20\x7f-\x9f\u2028\u2029]+/g, " ").trim()

export function sessionTitle({ id, title }, limit = 60) {
  const text = singleLine(title) || singleLine(id) || "Untitled session"
  return text.length <= limit ? text : `${text.slice(0, limit - 3)}...`
}

export function compactPath(path, max = 40) {
  const text = singleLine(path) || "-"
  if (max <= 0) return ""
  if (text.length <= max) return text
  if (max <= 3) return "...".slice(0, max)
  const tail = Math.floor((max - 3) / 2)
  return `${text.slice(0, max - 3 - tail)}...${tail ? text.slice(-tail) : ""}`
}

export function matchRows(candidates, now) {
  // Preserve the scan's oldest-first family ordering, but show the root's times.
  return candidates.map((candidate) => ({
    title: sessionTitle(candidate), workspace: compactPath(candidate.directory),
    visited: relativeAge(candidate.viewed, now), modified: relativeAge(candidate.updated, now),
  }))
}

export async function deleteCandidates({ candidates, remove, onProgress }) {
  const deleted = []
  const failed = []
  let done = 0
  for (const { id } of candidates) {
    try {
      const result = await remove({ sessionID: id })
      if (result?.error != null) throw result.error
      if (result === false || result?.data === false || result?.response?.ok === false) {
        throw new Error("Session removal was not acknowledged.")
      }
      deleted.push(id)
    } catch (error) {
      failed.push({ id, error: String(error?.message ?? error) })
    }
    done += 1
    try { onProgress?.(done, candidates.length) } catch { /* Progress is advisory. */ }
  }
  return { deleted, failed }
}

export function manifestPath(stateHome, now) {
  return join(stateHome, "clean-old-sessions", `${now}.json`)
}

export function writeManifest({ stateHome, now, cutoff, days, deleted, failed, titles }) {
  let temp
  try {
    const path = manifestPath(stateHome, now)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    temp = `${path}.${randomUUID()}.tmp`
    writeFileSync(temp, JSON.stringify({ now, cutoff, days, deleted, failed, titles }, null, 2) + "\n", { flag: "wx", mode: 0o600 })
    renameSync(temp, path)
    return path
  } catch {
    if (temp) {
      try { unlinkSync(temp) } catch { /* Best effort. */ }
    }
    return null
  }
}
