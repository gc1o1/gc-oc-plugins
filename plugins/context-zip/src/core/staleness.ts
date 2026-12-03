// Superseded-read detection ("staleness ranking").
//
// A completed file read goes stale when later activity on the same file makes
// its captured output redundant:
//   - "edited" — a later write/edit/patch touched the file;
//   - "covered"   — later reads cover its whole line range (one covering read,
//                  or several later reads whose union covers it);
//   - "repeated" — the exact same read range was taken again later.
// The earliest superseding event wins; events before the read never count;
// different paths never interact. Reads stay ranked oldest-first so guidance
// can push the cheapest material into compression first.
import { inputFilePaths, type CallRecord } from "./toolmeta.ts"

export type { CallRecord }

export type SupersessionReason = "edited" | "covered" | "repeated"

export interface Supersession {
  callID: string
  tool: string
  path: string
  rawIndex: number
  reason: SupersessionReason
  supersededAt: number
}

export interface ReadEvent {
  callID: string
  path: string
  rawIndex: number
  start: number
  end: number
}

const READ_TOOLS = new Set(["read"])
const MUTATION_TOOLS = new Set(["write", "edit", "multiedit", "patch", "apply_patch"])

export function readEvents(records: readonly CallRecord[]): ReadEvent[] {
  const reads: ReadEvent[] = []
  for (const record of records) {
    if (record.status !== "completed") continue
    if (typeof record.output !== "string" || record.output === "") continue
    if (!READ_TOOLS.has(record.tool)) continue
    const paths = inputFilePaths(record.tool, record.input)
    if (paths.length === 0) continue
    const input = (record.input ?? {}) as Record<string, unknown>
    const offset = Number.isFinite(input.offset as number) ? (input.offset as number) : undefined
    const limit = Number.isFinite(input.limit as number) ? (input.limit as number) : undefined
    const start = offset ?? 1
    const end = offset !== undefined && limit !== undefined ? offset + limit - 1 : Infinity
    reads.push({ callID: record.callID, path: paths[0], rawIndex: record.callIndex, start, end })
  }
  return reads
}

interface Interval {
  start: number
  end: number
}

function coversUnion(intervals: readonly Interval[], target: Interval): boolean {
  if (target.end === Infinity) {
    // An unlimited read is covered only by another unlimited-or-wider read.
    return intervals.some((interval) => interval.start <= target.start && interval.end === Infinity)
  }
  const sorted = intervals
    .filter((interval) => interval.end >= target.start && interval.start <= target.end)
    .slice()
    .sort((a, b) => a.start - b.start || a.end - b.end)
  let reach = target.start
  for (const interval of sorted) {
    // Line ranges are integer-inclusive: [1,5] and [6,10] touch.
    if (interval.start > reach + 1) break
    reach = Math.max(reach, interval.end)
    if (reach >= target.end) return true
  }
  return reach >= target.end
}

export function findSupersessions(records: readonly CallRecord[]): Supersession[] {
  const reads = readEvents(records)
  const mutations = new Map<string, number[]>()
  for (const record of records) {
    if (record.status !== "completed") continue
    if (!MUTATION_TOOLS.has(record.tool)) continue
    for (const path of inputFilePaths(record.tool, record.input)) {
      const list = mutations.get(path) ?? []
      list.push(record.callIndex)
      mutations.set(path, list)
    }
  }

  const stale: Supersession[] = []
  for (const read of reads) {
    let supersede: { reason: SupersessionReason; at: number } | null = null

    const laterMutations = (mutations.get(read.path) ?? []).filter((index) => index > read.rawIndex)
    if (laterMutations.length > 0) supersede = { reason: "edited", at: Math.min(...laterMutations) }

    // Same range re-read later: all but the newest occurrence are snapshots.
    const snapshots = reads.filter(
      (other) =>
        other.path === read.path &&
        other.rawIndex > read.rawIndex &&
        other.start === read.start &&
        other.end === read.end,
    )

    // Union coverage by later reads of the same path.
    const laterReads = reads
      .filter((other) => other.path === read.path && other.rawIndex > read.rawIndex)
      .sort((a, b) => a.rawIndex - b.rawIndex)
    let coverage: { at: number } | null = null
    for (let i = 0; i < laterReads.length; i++) {
      const prefix = laterReads.slice(0, i + 1).map((other) => ({ start: other.start, end: other.end }))
      if (coversUnion(prefix, { start: read.start, end: read.end })) {
        coverage = { at: laterReads[i].rawIndex }
        break
      }
    }

    if (snapshots.length > 0) {
      const at = Math.min(...snapshots.map((other) => other.rawIndex))
      if (!supersede || at < supersede.at) supersede = { reason: "repeated", at }
    }
    if (coverage && (!supersede || coverage.at < supersede.at)) supersede = { reason: "covered", at: coverage.at }

    if (supersede) {
      stale.push({
        callID: read.callID,
        tool: "read",
        path: read.path,
        rawIndex: read.rawIndex,
        reason: supersede.reason,
        supersededAt: supersede.at,
      })
    }
  }
  return stale.sort((a, b) => a.rawIndex - b.rawIndex)
}

/** Drop reads already absorbed by compression or already archived. */
export function liveSupersessions(
  stale: readonly Supersession[],
  options: { absorbedCallIds?: ReadonlySet<string>; archivedCallIds?: ReadonlySet<string> },
): Supersession[] {
  return stale.filter(
    (read) => !options.absorbedCallIds?.has(read.callID) && !options.archivedCallIds?.has(read.callID),
  )
}
