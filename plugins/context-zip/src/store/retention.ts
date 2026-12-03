// Orphan sweep: drop state + archive of sessions OpenCode no longer has.

import fs from "node:fs"
import path from "node:path"

import { archiveDir } from "./archive.js"
import { listArchiveSessionIds, listStateSessionIds, storageRoot } from "./persistence.js"

const SWEEP_GRACE_PERIOD = 60 * 60 * 1000
const SWEEP_INTERVAL_MS = 60 * 60 * 1000

export interface SweepResult {
  removedSessions: number
  removedDirs: number
  skipped: boolean
}

function markerFile(): string {
  return path.join(storageRoot(), ".last-orphan-sweep")
}

function newestMtime(sessionId: string): number {
  const candidates = [path.join(storageRoot(), `${sessionId}.json`), archiveDir(sessionId)]
  let newest = 0
  for (const target of candidates) {
    try {
      const stat = fs.statSync(target)
      newest = Math.max(newest, stat.mtimeMs)
      if (stat.isDirectory()) {
        for (const f of fs.readdirSync(target)) {
          try {
            newest = Math.max(newest, fs.statSync(path.join(target, f)).mtimeMs)
          } catch {
            // skip
          }
        }
      }
    } catch {
      // skip
    }
  }
  return newest
}

/**
 * Fail-safes: throttled unless forced, fresh sessions untouched, `keep`
 * sessions always survive, and when the live session list is empty or
 * unavailable nothing is deleted and the throttle marker is not advanced.
 */
export function sweepOrphans(
  liveSessionIds: ReadonlySet<string> | undefined,
  opts: { force?: boolean; now?: number; keep?: Iterable<string> } = {},
): SweepResult {
  const now = opts.now ?? Date.now()
  const result: SweepResult = { removedSessions: 0, removedDirs: 0, skipped: false }
  if (!liveSessionIds || liveSessionIds.size === 0) {
    result.skipped = true
    return result
  }
  const keep = new Set(opts.keep ?? [])
  if (!fs.existsSync(storageRoot())) return result
  if (!opts.force) {
    try {
      const last = Number(fs.readFileSync(markerFile(), "utf8"))
      if (Number.isFinite(last) && now - last < SWEEP_INTERVAL_MS) return result
    } catch {
      // no marker yet
    }
  }
  const sessions = new Set([...listStateSessionIds(), ...listArchiveSessionIds()])
  for (const sessionId of sessions) {
    if (liveSessionIds.has(sessionId) || keep.has(sessionId)) continue
    if (now - newestMtime(sessionId) < SWEEP_GRACE_PERIOD) continue
    try {
      fs.rmSync(path.join(storageRoot(), `${sessionId}.json`), { force: true })
      result.removedSessions += 1
    } catch {
      // skip
    }
    try {
      fs.rmSync(archiveDir(sessionId), { recursive: true, force: true })
      result.removedDirs += 1
    } catch {
      // skip
    }
  }
  try {
    fs.mkdirSync(storageRoot(), { recursive: true })
    fs.writeFileSync(markerFile(), String(now), "utf8")
  } catch {
    // skip
  }
  return result
}

/** Storage candidates (state files and archive dirs), deduplicated. */
export function sweepCandidateIds(): string[] {
  return [...new Set([...listStateSessionIds(), ...listArchiveSessionIds()])]
}

/** Classify a failed ctx.session.get probe: true only for a definite
 *  "session is gone" answer. Anything ambiguous (transport, auth, shape)
 *  must keep the candidate — fail safe, never delete on uncertainty. */
export function isSessionNotFound(error: unknown): boolean {
  const err = error as { _tag?: string; name?: string; status?: number; message?: string } | undefined
  const haystack = `${err?._tag ?? ""} ${err?.name ?? ""} ${err?.message ?? String(error)}`.toLowerCase()
  if (err?.status === 404) return true
  return /not.?found|nosuch|unknown session|does not exist|404/.test(haystack)
}

/** Live session ids straight from the server — the only list the sweep may
 *  trust (the same source DCP's listLiveSessionIdsViaClient uses).  Throws
 *  when the listing is unavailable; an empty set means "came back empty", so
 *  callers must fail safe and delete nothing. */
export async function listLiveSessionIds(
  session: { list?: () => Promise<unknown> } | undefined,
): Promise<Set<string>> {
  const response = session?.list ? await session.list() : undefined
  const rows = Array.isArray(response)
    ? response
    : Array.isArray((response as { data?: unknown[] } | undefined)?.data)
      ? (response as { data: unknown[] }).data
      : []
  const ids = new Set<string>()
  for (const row of rows as Record<string, unknown>[]) {
    const id =
      typeof row?.id === "string" ? row.id : typeof row?.sessionID === "string" ? row.sessionID : undefined
    if (id) ids.add(id)
  }
  return ids
}
