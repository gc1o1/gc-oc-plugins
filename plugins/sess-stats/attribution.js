// Read-only, bounded snapshot of the session tree. Full root messages stay in
// TUI memory for local charts; only sanitized numeric facts/IDs go to the RPC.
import { messageID, messageRole, parseMessageCost, usageOf, extractMessages, buildStatsModel,
  applyAttribution, renderStatsRows, fmtCost, mergeMessages } from "./shared.js"

const MAX_SESSIONS = 300, MAX_DEPTH = 12, MAX_CALLS = 800, MAX_ROWS = 30000
const MESSAGE_TYPES = new Set(["user", "assistant", "idle", "compaction", "synthetic", "system", "skill", "shell",
  "agent-switched", "model-switched", "location-switched"])

export function abortable(promise, signal) {
  if (!signal) return Promise.resolve(promise)
  if (signal.aborted) return Promise.reject(new Error("collection aborted"))
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error("collection aborted"))
    signal.addEventListener("abort", abort, { once: true })
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}

export async function collectWithin(collect, root, { signal, timeoutMs = 1500 } = {}) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (signal?.aborted) return null
  signal?.addEventListener("abort", abort, { once: true })
  const timer = setTimeout(abort, timeoutMs)
  try { return await abortable(collect(root, { signal: controller.signal }), controller.signal) }
  catch (e) { if (controller.signal.aborted) return null; throw e }
  finally { clearTimeout(timer); signal?.removeEventListener("abort", abort) }
}

// A launch with no usable child ID (absent or empty) has no window of its
// own. An id-less running follow-up may instead resume a child that is
// already known.
function childID(part) {
  const id = part?.state?.metadata?.sessionID ?? part?.state?.metadata?.sessionId
  return typeof id === "string" && id ? id : ""
}

function facts(message) {
  const info = message?.info ?? message
  if (messageRole(message) !== "assistant") return null
  const parts = message?.parts ?? message?.content ?? info?.parts ?? []
  const invocations = []
  for (const part of Array.isArray(parts) ? parts : []) {
    const state = part?.state
    const child = childID(part)
    if (!child || part?.type !== "tool"
      || !["task", "subagent"].includes(part?.tool ?? part?.name)) continue
    // A background subagent invocation reports its tool call as completed
    // while the child session keeps running; metadata.status remains
    // "running". The tool call's completion time then says nothing about
    // when the child work ended, so leave the window open; only a later
    // background invocation of the same child bounds it (or the snapshot).
    const background = state?.metadata?.status === "running"
    const start = state?.time?.start ?? part?.time?.start ?? part?.time?.ran
    const end = background ? null : state?.time?.end ?? part?.time?.end ?? part?.time?.completed
    invocations.push({ child, start: Number.isFinite(start) ? start : null,
      end: Number.isFinite(end) ? end : null, background,
      running: background || state?.status === "running" })
  }
  const tokens = info?.tokens
  const hasTokens = [tokens?.input, tokens?.output, tokens?.reasoning, tokens?.cache?.read, tokens?.cache?.write]
    .every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0)
  const usage = hasTokens ? usageOf(tokens) : null
  const rawAgent = message?.agent ?? message?.info?.agent
  const agent = typeof rawAgent === "string" && rawAgent.trim() ? rawAgent.trim() : null
  return { id: messageID(message), created: info?.time?.created, cost: parseMessageCost(info?.cost),
    tin: usage?.prompt ?? null, tout: usage ? usage.output + usage.reasoning : null, hasTokens, invocations,
    ...(agent ? { agent } : {}) }
}

// An idle record closes one child turn. Its recorded time is the only evidence
// that lets a later background launch start a new turn instead of joining the
// previous one.
function idleFact(message) {
  const info = message?.info ?? message
  const created = info?.time?.created
  return { id: messageID(message), created: Number.isFinite(created) ? created : null }
}

/** Snapshot full message timelines; failures and truncation are never cached
 * as complete. No invocation is inferred from session chronology alone. */
export async function collectAttribution(client, root, now = Date.now(), { signal, onRootMessages } = {}) {
  let complete = true, pathsSafe = true, countComplete = true, calls = 0, rowCount = 0
  const sessions = new Map([[root, { id: root, parent: null, depth: 0 }]])
  const rows = new Map(), idles = new Map(), seqs = new Map(), resumes = new Map()
  const rootIDs = new Set()
  const rootMessages = []
  let rootIDsComplete = true
  async function pages(call, base, consume) {
    let cursor
    const seen = new Set()
    try {
      for (;;) {
        if (signal?.aborted) throw Error("collection aborted")
        if (++calls > MAX_CALLS) throw Error("call limit")
        const res = await abortable(call({ ...base, limit: 100, ...(cursor ? { cursor } : { order: "asc" }) }), signal)
        const data = res?.data ?? res
        if (!Array.isArray(data) || res?.error) throw Error("invalid page")
        rowCount += data.length
        if (rowCount > MAX_ROWS) throw Error("row limit")
        consume(data)
        const next = res?.cursor?.next
        if (res?.cursor != null && (typeof res.cursor !== "object" || (next != null && typeof next !== "string"))) throw Error("invalid cursor")
        if (!next) return true
        if (!data.length || seen.has(next)) throw Error("cursor did not advance")
        seen.add(next); cursor = next
      }
    } catch (e) { if (signal?.aborted) throw e; complete = false; pathsSafe = false; return false }
  }
  if (typeof client?.session?.list !== "function" || typeof client?.message?.list !== "function")
    return null // Let the server's older-client count fallback run.

  let rootComplete = false, rootListed = false
  for (const session of sessions.values()) {
    const messagesComplete = await pages((args) => client.message.list(args, { signal }), { sessionID: session.id }, (batch) => {
      if (session.id === root) for (const message of batch) {
        rootMessages.push(message)
        const id = messageID(message)
        if (typeof id === "string" && id) rootIDs.add(id)
        else rootIDsComplete = false
      }
      const list = rows.get(session.id) ?? [], idleList = idles.get(session.id) ?? []
      for (const message of batch) {
        const role = messageRole(message), id = messageID(message)
        if (!message || typeof message !== "object" || !MESSAGE_TYPES.has(role)
          || typeof id !== "string" || !id) {
          complete = false; pathsSafe = false
          if (session.id === root) rootIDsComplete = false
          continue
        }
        const seq = seqs.get(session.id) ?? 0
        seqs.set(session.id, seq + 1)
        if (role === "assistant") {
          const parts = message.parts ?? message.content ?? message.info?.parts ?? []
          if (!Array.isArray(parts) || parts.some((p) => !p || typeof p !== "object")) {
            complete = false; pathsSafe = false
          } else {
            const unknown = parts.filter((p) => p.type === "tool"
              && ["task", "subagent"].includes(p.tool ?? p.name) && !childID(p)
              && p.state?.status !== "error" && p.state?.error == null)
            if (unknown.length) {
              // A launch that has no child id yet (a background subagent still
              // starting) has no window to attribute, so it keeps the count and
              // totals incomplete — but it cannot make the OTHER children's
              // explicit invocations unsafe.  Previously this set pathsSafe
              // false, which dropped every child's per-request attribution for
              // the whole tree while a single launch was in flight.
              complete = false
              // A running launch may be a follow-up that resumed an
              // already-running child.  It carries no id, so it cannot claim
              // or extend a window; it only fences the open background windows
              // it might have resumed (see the window pass below).  A launch
              // that never recorded an id, including an empty string, is
              // always a lower bound, never a silently skipped complete part.
              for (const part of unknown) {
                const start = part.state?.time?.start ?? part.time?.start ?? part.time?.ran
                if (part.state?.status === "running" && Number.isFinite(start)) {
                  const list = resumes.get(session.id) ?? []
                  list.push(start); resumes.set(session.id, list)
                }
              }
            }
          }
          const record = facts(message)
          if (record) { record.seq = seq; list.push(record) }
        } else if (role === "idle") {
          idleList.push({ ...idleFact(message), seq })
        }
      }
      rows.set(session.id, list); idles.set(session.id, idleList)
    })
    if (session.id === root) rootComplete = messagesComplete && rootIDsComplete
    if (session.id === root && !messagesComplete) return null
    if (session.id === root && rootComplete) onRootMessages?.(rootMessages)
    if (session.depth >= MAX_DEPTH) { complete = false; pathsSafe = false; countComplete = false; continue }
    const listed = await pages((args) => client.session.list(args, { signal }), { parentID: session.id }, (batch) => {
      for (const child of batch) {
        if (typeof child?.id !== "string" || !child.id) { complete = false; pathsSafe = false; countComplete = false; continue }
        if (sessions.has(child.id)) {
          if (sessions.get(child.id).parent !== session.id) { complete = false; pathsSafe = false; countComplete = false }
          continue
        }
        if (child.parentID !== session.id || sessions.size >= MAX_SESSIONS) { complete = false; pathsSafe = false; countComplete = false; continue }
        sessions.set(child.id, { id: child.id, parent: session.id, depth: session.depth + 1 })
      }
    })
    if (!listed) countComplete = false
    if (session.id === root) rootListed = listed
    if (session.id === root && !listed) return null
  }
  if (!rootComplete || !rootListed) return null
  // With no full root timeline we cannot rule out inherited IDs.
  if (!rows.has(root)) return null

  const rootRecords = new Map((rows.get(root) ?? []).filter((r) => r.id).map((r) => [r.id, r]))
  const records = new Map(), unique = new Map()
  for (const session of sessions.values()) {
    const local = new Map(), invalid = new Set()
    for (const r of rows.get(session.id) ?? []) {
      if (typeof r.id !== "string" || !r.id) { complete = false; pathsSafe = false; continue }
      if (invalid.has(r.id)) continue
      // Later pages can repeat an ID. Conflicting records are unknown.
      const previous = local.get(r.id)
      if (previous && (previous.cost !== r.cost || previous.created !== r.created
        || JSON.stringify(previous.invocations) !== JSON.stringify(r.invocations))) {
        complete = false; pathsSafe = false; local.delete(r.id); invalid.add(r.id); continue
      }
      local.set(r.id, r)
    }
    records.set(session.id, [...local.values()])
    if (session.id === root) continue
    for (const r of local.values()) {
      if (rootIDs.has(r.id)) {
        if (rootRecords.has(r.id) && rootRecords.get(r.id).cost !== r.cost) { complete = false; pathsSafe = false }
        continue
      }
      const list = unique.get(r.id) ?? []
      list.push({ session: session.id, record: r })
      unique.set(r.id, list)
    }
  }

  // Idle markers close child turns. A duplicate page may repeat a marker, but
  // a missing or conflicting marker time leaves the whole child timeline
  // unusable instead of guessing where a turn ended.
  const idleUncertain = new Set(), idleTimeline = new Map(), idleOwners = new Map()
  for (const session of sessions.values()) {
    const seen = new Map(), list = []
    for (const idle of idles.get(session.id) ?? []) {
      // A marker inherited from another session is not this child's boundary.
      if (rootIDs.has(idle.id)) { idleUncertain.add(session.id); continue }
      const previous = seen.get(idle.id)
      if (previous) {
        if (previous.created !== idle.created) idleUncertain.add(session.id)
        continue
      }
      seen.set(idle.id, idle); list.push(idle)
      const owners = idleOwners.get(idle.id) ?? []
      owners.push(session.id); idleOwners.set(idle.id, owners)
    }
    idleTimeline.set(session.id, list)
  }
  for (const owners of idleOwners.values())
    if (owners.length > 1) for (const id of owners) idleUncertain.add(id)
  const timelines = new Map()
  for (const session of sessions.values()) {
    if (session.id === root) continue
    const events = []
    for (const r of records.get(session.id) ?? [])
      if (!rootIDs.has(r.id)) events.push({ kind: "assistant", seq: r.seq ?? 0, record: r })
    for (const idle of idleTimeline.get(session.id) ?? [])
      events.push({ kind: "idle", seq: idle.seq, created: idle.created })
    events.sort((a, b) => a.seq - b.seq)
    const turns = []
    let uncertain = idleUncertain.has(session.id), start = null, previous = null,
      lastIdle = null
    for (const event of events) {
      if (event.kind === "idle") {
        const end = event.created
        if (end == null || end > now || (previous != null && end < previous)
          || (lastIdle != null && end === lastIdle)) uncertain = true
        turns.push({ start, end })
        if (end != null) start = end
        lastIdle = end; previous = end
      } else {
        const created = event.record.created
        if (Number.isFinite(created)) {
          if (previous != null && created < previous) uncertain = true
          previous = created
        }
      }
    }
    turns.push({ start, end: null })
    timelines.set(session.id, { turns, uncertain })
  }

  // Resolve each assistant's parent invocation in breadth-first order. Idle
  // markers close the child turn a background launch started, so its work
  // window ends there instead of at the next launch. Foreground invocations
  // keep their recorded start/end bounds and need no marker. Only the earliest
  // launch of a turn that had not produced a request yet can own that turn: a
  // later launch, or one that follows work in the same turn, joined a running
  // turn and cannot claim what happens after it. A launch exactly on a turn
  // boundary or exactly when a request was created is ambiguous, and a
  // malformed marker timeline disables attribution for that child rather than
  // closing a window by guesswork.
  const owners = new Map(), windows = new Map()
  for (const session of sessions.values()) {
    const timeline = timelines.get(session.id)
    const parentWindows = windows.get(session.id) ?? []
    let uncertainWindows = parentWindows.some((w) => w.start == null
      || (w.end == null && !w.running) || (w.end != null && w.end < w.start))
    for (const w of parentWindows) {
      if (w.background) continue
      w.claimEnd = w.end
      w.claimRunning = w.end == null && w.running === true
    }
    if (timeline) {
      const idleTimes = new Set(timeline.turns.map((t) => t.end).filter((v) => v != null))
      if (timeline.uncertain) uncertainWindows = true
      const claims = new Map()
      for (const w of parentWindows) {
        if (!w.background || w.start == null || w.start > now) continue
        if (idleTimes.has(w.start)) { w.ambiguous = true; uncertainWindows = true; continue }
        const turn = timeline.turns.findIndex((t) => w.start > (t.start ?? -Infinity)
          && (t.end == null || w.start < t.end))
        if (turn < 0) { w.ambiguous = true; uncertainWindows = true; continue }
        const list = claims.get(turn) ?? []
        list.push(w); claims.set(turn, list)
      }
      for (const [turn, launches] of claims) {
        launches.sort((a, b) => a.start - b.start)
        const first = launches[0], began = timeline.turns[turn].start
        // Work already present in the turn before this launch means the turn
        // was started by something else (a manual resume), so the launch
        // joined it and nothing after it can be separated from that work.
        const busy = (records.get(session.id) ?? []).some((r) => Number.isFinite(r.created)
          && r.created >= (began ?? -Infinity) && r.created < first.start)
        if (busy) { for (const w of launches) w.ambiguous = true; continue }
        const next = launches[1]?.start
        first.claimEnd = next ?? timeline.turns[turn].end
        // An id-less running launch in the parent may be a follow-up that
        // resumed this child. It cannot extend the known background window:
        // work after that launch stays unattributed instead of being charged
        // to the earlier invocation.
        let resumed = null
        for (const at of resumes.get(session.parent) ?? []) {
          if (at <= first.start) continue
          if (first.claimEnd != null && at >= first.claimEnd) continue
          if (resumed == null || at < resumed) resumed = at
        }
        if (resumed != null) first.claimEnd = resumed
        first.claimRunning = first.claimEnd == null
        for (let i = 1; i < launches.length; i++) launches[i].ambiguous = true
      }
    }
    for (const r of records.get(session.id) ?? []) {
      let path = session.id === root ? { owner: r.id, bounds: [], lineage: [] } : null
      if (session.id !== root && !uncertainWindows && Number.isFinite(r.created) && r.created <= now
        && !rootIDs.has(r.id) && unique.get(r.id)?.length === 1) {
        const matching = parentWindows.filter((w) => {
          if (w.ambiguous || w.start == null || r.created <= w.start || r.created > now) return false
          return w.claimEnd != null ? r.created < w.claimEnd : w.claimRunning === true
        })
        if (matching.length === 1) {
          const w = matching[0]
          const within = (b) => b.start != null && r.created > b.start && r.created <= now
            && (b.end != null ? r.created < b.end : b.running === true)
          if (w.owner && w.ancestors.every(within))
            path = { owner: w.owner, lineage: w.lineage,
              bounds: [...w.ancestors, { start: w.start, end: w.claimEnd, running: w.claimRunning === true }] }
        }
      }
      owners.set(`${session.id}\0${r.id}`, path)
      for (const inv of r.invocations) {
        const target = sessions.get(inv.child)
        if (!target || target.parent !== session.id) continue
        const list = windows.get(inv.child) ?? []
        list.push({ ...inv, owner: path?.owner ?? null, ancestors: path?.bounds ?? [],
          lineage: path ? [...path.lineage, ...(session.id === root ? [] : [r.id])] : [] })
        windows.set(inv.child, list)
      }
    }
  }
  let cost = 0, tin = 0, tout = 0, unattributed = 0, usageComplete = complete
  const byRequest = new Map(), childRecords = []
  for (const occurrences of unique.values()) {
    const first = occurrences[0].record
    if (!first.hasTokens || first.cost == null || first.cost < 0 || occurrences.some(({ record }) =>
      !record.hasTokens || record.cost !== first.cost || record.tin !== first.tin || record.tout !== first.tout)) usageComplete = false
    // A live request has no recorded cost yet. Its settled siblings can still
    // be attributed; only mixed or invalid costs make the timelines unsafe.
    const costsAgree = occurrences.every(({ record }) => record.cost === first.cost)
    const pending = first.cost == null && costsAgree
    if (!costsAgree || first.cost == null || first.cost < 0) complete = false
    if (!pending && (first.cost == null || first.cost < 0 || !costsAgree)) pathsSafe = false
  }
  for (const occurrences of unique.values()) {
    const first = occurrences[0].record
    if (first.cost == null || first.cost < 0 || occurrences.some(({ record }) => record.cost !== first.cost)) continue
    const path = pathsSafe && occurrences.length === 1 ? owners.get(`${occurrences[0].session}\0${first.id}`) : null
    childRecords.push({ id: first.id, cost: first.cost, tin: first.tin ?? 0, tout: first.tout ?? 0,
      usageKnown: first.hasTokens, owner: path?.owner ?? "", ancestors: path?.lineage ?? [],
      ...(first.agent ? { agent: first.agent } : {}) })
    cost += first.cost
    if (first.hasTokens) { tin += first.tin; tout += first.tout }
    if (path?.owner) byRequest.set(path.owner, (byRequest.get(path.owner) ?? 0) + first.cost)
    else unattributed += first.cost
  }
  return { complete, countComplete, usageComplete, count: sessions.size - 1, cost, tin, tout, unattributed,
    byRequest: [...byRequest].map(([id, cost]) => ({ id, cost })), records: childRecords }
}

// Session summaries cannot be deduplicated against parent or sibling messages.
// Retain their estimates separately, never in the known total or stack.
export async function collectSessionFallback(client, root, { signal } = {}) {
  if (typeof client?.session?.list !== "function") return null
  let complete = true, countKnown = false, calls = 0, rowCount = 0
  const seen = new Set([root]), queue = [{ id: root, depth: 0 }], children = []
  for (const session of queue) {
    if (session.depth >= MAX_DEPTH) { complete = false; continue }
    let cursor
    const cursors = new Set()
    for (;;) {
      try {
        if (signal?.aborted) throw Error("collection aborted")
        if (++calls > MAX_CALLS) throw Error("call limit")
        const res = await abortable(client.session.list({ parentID: session.id, limit: 100,
          ...(cursor ? { cursor } : { order: "asc" }) }, { signal }), signal)
        const data = res?.data ?? res
        if (!Array.isArray(data) || res?.error) throw Error("invalid page")
        if (session.id === root) countKnown = true
        rowCount += data.length
        if (rowCount > MAX_ROWS) throw Error("row limit")
        for (const child of data) {
          if (typeof child?.id !== "string" || !child.id || child.parentID !== session.id) { complete = false; continue }
          if (seen.has(child.id)) { complete = false; continue }
          if (seen.size >= MAX_SESSIONS) { complete = false; continue }
          seen.add(child.id); children.push(child)
          queue.push({ id: child.id, depth: session.depth + 1 })
        }
        const next = res?.cursor?.next
        if (res?.cursor != null && (typeof res.cursor !== "object" || (next != null && typeof next !== "string"))) throw Error("invalid cursor")
        if (!next) break
        if (!data.length || cursors.has(next)) throw Error("cursor did not advance")
        cursors.add(next); cursor = next
      } catch (error) {
        if (signal?.aborted) throw error
        complete = false; break
      }
    }
  }
  if (complete && countKnown && children.length === 0)
    return { complete: true, countComplete: true, usageComplete: true, count: 0, cost: 0,
      tin: 0, tout: 0, unattributed: 0, byRequest: [], records: [] }
  const result = { kind: "session-summary", count: children.length, countKnown, countComplete: complete,
    complete: false, costKnown: false, usageComplete: false, cost: 0, tin: 0, tout: 0 }
  const costs = children.map((s) => parseMessageCost(s.cost ?? s.info?.cost)).filter((v) => v != null && v >= 0)
  if (costs.length) {
    result.estimateCost = costs.reduce((a, b) => a + b, 0)
    result.estimatePartial = !complete || costs.length !== children.length
  }
  if (children.length && children.every((s) => {
    const t = s.tokens ?? s.info?.tokens
    return [t?.input, t?.output, t?.reasoning, t?.cache?.read, t?.cache?.write]
      .every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0)
  })) {
    const usages = children.map((s) => usageOf(s.tokens ?? s.info?.tokens))
    result.estimateTin = usages.reduce((sum, u) => sum + u.prompt, 0)
    result.estimateTout = usages.reduce((sum, u) => sum + u.output + u.reasoning, 0)
  }
  return result
}

// Shared across panel lifetimes: two uncooperative calls open the circuit.
// A single stuck call leaves a retry slot; settlement automatically resets it.
const pools = new WeakMap()
function poolFor(client, group) {
  let groups = pools.get(client)
  if (!groups) { groups = new Map(); pools.set(client, groups) }
  if (!groups.has(group)) groups.set(group, { outstanding: new Set() })
  return groups.get(group)
}
export function attributionCache(client, ttl = 5000, { callTimeoutMs = 1500 } = {}) {
  let lastRoot, last, time = 0, inflight = null, historyRoot, history
  const pool = poolFor(client, "collection")
  const guard = (fn, receiver) => typeof fn !== "function" ? undefined : (...args) => {
    if (pool.outstanding.size >= 2) throw Error("collection circuit open")
    const outer = args[1]?.signal, controller = new AbortController()
    const abort = () => controller.abort()
    if (outer?.aborted) throw Error("collection aborted")
    outer?.addEventListener("abort", abort, { once: true })
    const timer = setTimeout(abort, callTimeoutMs)
    args[1] = { ...args[1], signal: controller.signal }
    let promise
    try { promise = Promise.resolve(fn.apply(receiver, args)) }
    catch (error) { clearTimeout(timer); outer?.removeEventListener("abort", abort); throw error }
    pool.outstanding.add(promise)
    promise.then(() => pool.outstanding.delete(promise), () => pool.outstanding.delete(promise))
    return abortable(promise, controller.signal).finally(() => {
      clearTimeout(timer); outer?.removeEventListener("abort", abort)
    })
  }
  const guarded = { session: { list: guard(client?.session?.list, client?.session) },
    message: { list: guard(client?.message?.list, client?.message) } }
  const get = async (root, { signal } = {}) => {
    const now = Date.now()
    if (last && lastRoot === root && now - time < ttl) return last
    if (inflight) {
      const current = inflight
      try {
        const result = await abortable(current.promise, signal)
        if (current.root === root) return result
      } catch (error) { if (signal?.aborted) throw error }
      if (inflight === current) inflight = null
      return get(root, { signal })
    }
    const promise = collectAttribution(guarded, root, now, { signal, onRootMessages: (messages) => {
      if (!signal?.aborted) { historyRoot = root; history = messages }
    } }).then(async (result) => result ?? collectSessionFallback(guarded, root, { signal })).then((result) => {
      if (result?.complete) { lastRoot = root; last = result; time = Date.now() }
      else { last = null; time = 0 }
      return result
    })
    inflight = { root, promise }
    try { return await promise } finally { if (inflight?.promise === promise) inflight = null }
  }
  get.circuitOpen = () => pool.outstanding.size >= 2
  get.parentHistory = (root) => historyRoot === root ? history : null
  return get
}

// Separate bounded lanes keep an uncooperative child scan from blocking the
// ordinary panel. Timed-out promises retain their slot until they settle.
export async function boundedPanelCall(client, lane, call, timeoutMs = 1500) {
  const pool = poolFor(client, lane)
  if (pool.outstanding.size >= 2) throw Error(`${lane} unavailable: circuit open`)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const pending = Promise.resolve().then(() => call(controller.signal))
  pool.outstanding.add(pending)
  pending.then(() => pool.outstanding.delete(pending), () => pool.outstanding.delete(pending))
  try { return await abortable(pending, controller.signal) }
  finally { clearTimeout(timer) }
}

// The active context is available without calling the server's panel RPC,
// whose older implementation may synchronously walk the entire child tree.
export async function renderLocalPanel(client, args, opts, attribution, circuitOpen = false, history = null, serverIDs = undefined) {
  let messages, contextUnavailable = false
  try {
    const response = await boundedPanelCall(client, "context", (signal) =>
      client.session.context({ sessionID: args.sessionID }, { signal }))
    const body = response?.data ?? response
    if (response?.error || !(Array.isArray(body) || Array.isArray(body?.messages))) throw Error("context unavailable")
    messages = history ? mergeMessages(history, extractMessages(response)) : extractMessages(response)
  } catch (error) {
    if (!history) throw error
    messages = history; contextUnavailable = true
  }
  return buildLocalPanel({ messages, args, opts, attribution, circuitOpen, hasHistory: Boolean(history), contextUnavailable }, serverIDs)
}

function buildLocalPanel(data, serverIDs, fallback) {
  const { messages, args, opts, attribution, circuitOpen, hasHistory, contextUnavailable } = data
  const now = Date.now(), model = buildStatsModel(messages, now)
  const needsReconciliation = Array.isArray(attribution?.records) && attribution.records.length > 0
  const verified = Array.isArray(serverIDs)
  const applied = (!needsReconciliation || verified)
    && applyAttribution(model, attribution, [...messages.map(messageID), ...(serverIDs ?? [])])
  if (!applied) {
    model.subagents = { count: 0, cost: 0, tin: 0, tout: 0, complete: false, usageComplete: false, countKnown: false, costKnown: false }
    if (attribution?.kind === "session-summary") Object.assign(model.subagents, attribution)
    else if (needsReconciliation) Object.assign(model.subagents, {
      count: attribution.count, countKnown: true, countComplete: attribution.countComplete !== false, awaitingParentIDs: true,
    })
    else if (fallback && typeof fallback.complete === "boolean") {
      for (const key of ["count", "countKnown", "countComplete", "complete", "costKnown", "circuitOpen", "estimateCost", "estimatePartial", "estimateTin", "estimateTout"])
        if (fallback[key] != null) model.subagents[key] = fallback[key]
    }
  }
  const localIDs = new Set(messages.map(messageID))
  const newer = serverIDs?.some((id) => !localIDs.has(id)) === true
  const missingIDs = serverIDs === null && needsReconciliation
  if (newer || missingIDs || contextUnavailable) model.subagents.complete = false
  if (circuitOpen) Object.assign(model.subagents, { circuitOpen: true, complete: false, countComplete: false })
  const rows = renderStatsRows(model, args.width, args.height, now, { ...opts, zoom: args.zoom, focus: args.focus, stablePanel: true })
  if (!hasHistory) rows.unshift({ text: "main · history loading", tone: "muted" })
  if (contextUnavailable) rows.unshift({ text: "main · history snapshot; incomplete", tone: "muted" })
  if (newer) rows.unshift({ text: "main · incomplete; newer server IDs", tone: "muted" })
  if (missingIDs) rows.unshift({ text: "server IDs unavailable · incomplete", tone: "muted" })
  return { rows, generatedAt: now, live: model.live, requests: model.requests.length,
    tasks: model.tasks, cost: model.totals.cost, totalCost: model.totals.cost + (model.subagents?.cost ?? 0),
    subagents: model.subagents, _localData: data }
}

// Server rows may use compacted history even when their request count matches.
// Rebuild the local full-history model using all newer server IDs instead.
function attachSessionFallback(panel, summary, width) {
  if (summary?.kind !== "session-summary") return panel
  const line = (text) => ({ text: text.slice(0, width), tone: "muted" })
  const rows = [...panel.rows, line(summary.countKnown === false ? "client sessions · unavailable"
    : `client sessions · ${summary.countComplete ? "" : "at least "}${summary.count}`), line("child cost · unavailable")]
  if (summary.estimateCost != null) rows.push(line(summary.estimatePartial ? "estimate · partial / may overlap" : "client estimate · may overlap"), line(fmtCost(summary.estimateCost)))
  if (summary.estimateTin != null) rows.push(line("est. tokens · may overlap"),
    line(`${summary.estimateTin} in / ${summary.estimateTout} out`))
  return { ...panel, rows, totalCost: panel.cost, subagents: summary }
}

export function unavailablePanel(attribution, message, width) {
  const rows = [{ text: message.slice(0, width), tone: "muted" }]
  if (attribution?.kind === "session-summary")
    return attachSessionFallback({ rows, cost: 0 }, attribution, width).rows
  if (attribution?.records?.length)
    rows.push({ text: "child costs · awaiting parent IDs".slice(0, width), tone: "muted" })
  return rows
}

export function panelCostStatus(out) {
  if (out?.subagents?.costKnown === false) {
    const main = Number.isFinite(out.cost) ? `main $${out.cost.toFixed(2)}` : "main cost unavailable"
    return `${main} · total unavailable`
  }
  const total = out?.totalCost ?? out?.cost
  if (!Number.isFinite(total)) return "total unavailable"
  return `${out?.subagents?.complete === false ? "known " : ""}$${total.toFixed(2)}`
}

export function selectRemotePanel(result, local, width, attribution = local?._localData?.attribution) {
  const out = result?.data ?? result
  if (!Array.isArray(out?.rows)) throw Error("no rows returned")
  const modern = typeof out.subagents?.complete === "boolean"
  if (local?._localData) {
    const ids = Array.isArray(out.parentIDs) && out.parentIDs.every((id) => typeof id === "string" && id)
      ? out.parentIDs : null
    const rebuilt = buildLocalPanel(local._localData, ids, modern ? out.subagents : null)
    return modern ? rebuilt : sanitizeLegacyPanel(out, rebuilt, width, true)
  }
  // Opaque server rows do not advertise their layout algorithm, even when
  // they contain modern attribution fields. Never substitute them for a
  // locally rendered panel: their heights can change on the next scan.
  if (local) return local
  const unavailable = { ...out, rows: [
    { text: "chart unavailable · unsafe server layout".slice(0, width), tone: "muted" },
    { text: "main · history completeness unknown".slice(0, width), tone: "muted" },
  ], totalCost: out.cost, subagents: { count: 0, cost: 0, tin: 0, tout: 0,
    complete: false, countKnown: false, costKnown: false, usageComplete: false } }
  return attachSessionFallback(unavailable, attribution, width)
}

// Fixed notice slots stay outside the chart scrollbox. Full details remain
// scrollable after the plots; every uncertainty gets its own short notice.
export function panelPresentation(out, width) {
  const rows = out?.rows ?? [], texts = rows.map((r) => r.text ?? "")
  const has = (s) => texts.some((t) => t.includes(s))
  const s = out?.subagents
  const legacyEstimate = texts.findIndex((t) => t.includes("legacy estimate") && t.includes("overlap"))
  const history = has("newer server IDs") ? "main history · newer IDs missing"
    : has("history snapshot") ? "main history · snapshot incomplete"
    : has("history loading") ? "main history · incomplete (loading)"
    : has("history completeness unknown") ? "main history · unknown" : ""
  const error = texts.find((t) => t.includes("circuit open") || t.startsWith("server panel unavailable"))
  const ids = has("server IDs unavailable") ? "server IDs unavailable · incomplete"
    : has("awaiting parent IDs") ? "child costs · awaiting parent IDs" : ""
  const child = s?.costKnown === false ? "child cost · unavailable"
    : s?.complete === false ? `child incomplete · ${fmtCost(s.cost ?? 0)} known`
    : s?.count > 0 ? `child cost · ${fmtCost(s.cost ?? 0)}` : ""
  const estimate = s?.estimateCost != null ? `estimate ${fmtCost(s.estimateCost)} · ${s.estimatePartial ? "partial / overlap" : "may overlap"}`
    : legacyEstimate >= 0 ? `legacy ${texts[legacyEstimate + 1] ?? "estimate"} · partial / overlap` : ""
  const notices = [history, error, ids, child,
    s?.unattributed > 0 ? `unattributed · ${fmtCost(s.unattributed)}` : "",
    estimate, s?.usageComplete === false ? "child tokens · unavailable" : "",
    s?.countKnown === false ? "sessions · count unavailable"
      : s?.countComplete === false ? `sessions · at least ${s.count}` : ""]
    .map((text) => String(text || " ").slice(0, width))
  const chart = rows.filter((r) => ["model-legend", "cost-legend", "title", "chart", "strip"].includes(r.kind))
  if (!chart.length) return { rows, notices }
  const details = rows.filter((r) => !["model-legend", "cost-legend", "title", "chart", "strip"].includes(r.kind))
  return { rows: [...chart, ...details], notices }
}

// The full-screen panel reserves exactly this many rows for chrome: one
// footer line.  Warnings replace the key hints on that line instead of
// occupying rows of their own, so charts never move when a warning appears.
export const PANEL_CHROME_ROWS = 1

export function panelFooter(status, notices, width, plotCount = 5) {
  const warnings = (Array.isArray(notices) ? notices : [notices])
    .map((text) => String(text ?? "").trim())
    .filter(Boolean)
    .join(" · ")
  const max = plotCount === 6 ? "1–6 max" : "1–5 max"
  const text = warnings
    ? `${warnings}${status ? ` · ${status}` : ""}`
    : `${status ? `${status} · ` : ""}${max} · 0 all · left/right zoom · tab axis · a all sessions · o options · esc close`
  return text.slice(0, width)
}

export function startServerFallback(args, scanner, remote) {
  const attribution = scanner.get(args.sessionID)
  scanner.start(args.sessionID)
  remote.request({ args, local: null, attribution })
}

// Old servers include overlapping summaries in both footer and status. Retain
// their main-only charts/history, replace those totals with explicit estimates.
export function sanitizeLegacyPanel(result, local, width, preferLocal = false) {
  const out = result?.data ?? result
  if (!Array.isArray(out?.rows) || !Number.isFinite(out?.cost)) return local
  const footer = out.rows.findIndex((r) => /^\d+ requests? · \d+ tasks? · cost /.test(r?.text ?? ""))
  if (footer < 0) return local
  const rows = out.rows.filter((r, i) => i !== footer && !(r?.text ?? "").startsWith("subagents ·"))
  const child = out.subagents, count = child?.count, estimate = parseMessageCost(child?.cost)
  const line = (text) => ({ text: text.slice(0, width), tone: "muted" })
  if (preferLocal) {
    const localRows = [...local.rows]
    if (estimate != null && estimate > 0 && count > 0)
      localRows.push(line("legacy estimate · partial / overlap"), line(fmtCost(estimate)))
    else if (count > 0) localRows.push(line("legacy cost · unavailable"))
    if (count > 0) localRows.push(line("legacy tokens · unavailable"))
    return { ...local, rows: localRows }
  }
  rows.push(line("subagents · incomplete (legacy)"))
  if (Number.isFinite(count) && count >= 0) rows.push(line(`legacy count · ${count} (unverified)`))
  if (estimate != null && estimate > 0 && count > 0) rows.push(line("legacy estimate · partial / overlap"), line(fmtCost(estimate)))
  else if (count > 0) rows.push(line("legacy cost · unavailable"))
  if (count > 0) rows.push(line("legacy tokens · unavailable"))
  rows.push(line(`${out.requests ?? 0} requests · ${out.tasks ?? 0} tasks · cost ${fmtCost(out.cost)}`))
  return { ...out, rows, totalCost: out.cost,
    subagents: { count: 0, cost: 0, tin: 0, tout: 0, complete: false, countKnown: false, costKnown: false, usageComplete: false } }
}

// Start only after ordinary rows are painted. Undefined means not yet scanned;
// null means a scan failed and the server's older-client fallback may be used.
export function backgroundScanner(collect, changed, ttl = 5000) {
  let root, result, finished = 0, controller, generation = 0, stopped = false
  return {
    get(id) {
      if (id !== root) return undefined
      // Stale-while-revalidate: keep the last complete snapshot while the
      // next scan runs. Marking it incomplete on every refresh repainted the
      // panel twice per cycle and made the stacked cost chart flash.
      return result
    },
    start(id) {
      if (stopped) return
      if (id !== root) { controller?.abort(); root = id; result = undefined; finished = 0; controller = null; generation++ }
      if (controller || (finished && Date.now() - finished < ttl)) return
      const current = new AbortController(), job = ++generation
      controller = current
      Promise.resolve().then(() => collect(id, { signal: current.signal })).then(
        (value) => {
          if (stopped || current.signal.aborted || job !== generation) return
          result = value; finished = Date.now(); controller = null; changed(id)
        },
        () => {
          if (stopped || current.signal.aborted || job !== generation) return
          result = null; finished = Date.now(); controller = null; changed(id)
        },
      )
    },
    cancel() { controller?.abort(); controller = null; generation++; root = undefined; result = undefined; finished = 0 },
    stop() { this.cancel(); stopped = true },
  }
}

// Coalesce refreshes into one worker and publish only the newest request.
export function latestRunner(work, publish, busy = () => {}) {
  let running = false, pending = null, generation = 0, stopped = false
  const drain = async () => {
    running = true; busy(true)
    try {
      while (pending && !stopped) {
        const job = pending; pending = null
        let value, error
        try { value = await work(job.args) } catch (e) { error = e }
        if (!stopped && job.generation === generation) publish(error, value, job.args)
      }
    } finally { running = false; busy(false) }
  }
  return {
    request(args) {
      if (stopped) return
      pending = { args, generation: ++generation }
      if (!running) void drain()
    },
    cancel() { pending = null; generation++ },
    stop() { stopped = true; pending = null; generation++ },
  }
}

export async function renderWithAttribution(rpc, args, attribution, { signal } = {}) {
  if (!attribution && !args.childScanPending) return rpc.render(args, { signal })
  try {
    const result = await rpc.render(attribution ? { ...args, attribution } : args, { signal })
    if (!Array.isArray((result?.data ?? result)?.rows)) throw Error("older RPC")
    return result
  } catch (error) {
    if (signal?.aborted) throw error
    const { childScanPending: _pending, ...compatible } = args
    return rpc.render(compatible, { signal })
  }
}
