// Observe the serialized provider request, AFTER context-transform plugins.
// Only category totals survive this function: never retain prompt text, URLs,
// headers, credentials, media payloads, or opaque provider reasoning state.
import { estTokensOf, extractMessages, mcpServerFor, normalizeEntries, splitTextSections, usageOf } from "./shared.js"

const SECTION_IDS = {
  reminder: "reminders", instructions: "instructions", environment: "environment",
  skills: "skills-catalog", compaction: "compaction",
}
const MEDIA_TYPES = new Set(["image", "image_url", "input_image", "input_audio", "audio", "video", "document", "file", "input_file"])

// Recover the original provider-reported size of hidden reasoning only when
// ALL reasoning items from that response can be identified. Do not infer
// individual sizes from ciphertext length or spread a total across a subset.
export function reasoningTokenGroups(payload) {
  const groups = []
  for (const message of extractMessages(payload)) {
    if ((message.type || message.info?.role) !== "assistant" || message.error || message.info?.error) continue
    const tokens = usageOf(message.tokens || message.info?.tokens).reasoning
    if (!(tokens > 0)) continue
    const items = (message.content || message.parts || []).filter((item) => item?.type === "reasoning")
    if (!items.length || items.some((item) => item.text || !item.state?.itemId || !item.state?.reasoningEncryptedContent)) continue
    const ids = items.map((item) => item.state.itemId)
    if (new Set(ids).size === ids.length) groups.push({ ids, tokens })
  }
  return groups
}

export function snapshotFromRequestBody(body, opts = {}, now = Date.now()) {
  if (!body || typeof body !== "object") return null
  // A delta request cannot tell us what remains cached remotely. Do not
  // silently use its partial contents as a full-context capture.
  if (body.previous_response_id) return null
  const messages = Array.isArray(body.messages) ? body.messages
    : Array.isArray(body.input) ? body.input
    : typeof body.input === "string" ? [{ role: "user", content: body.input }]
    : Array.isArray(body.contents) ? body.contents : null
  if (!messages) return null
  const format = Array.isArray(body.contents) ? "gemini"
    : body.input !== undefined ? "responses"
    : body.system !== undefined ? "anthropic" : "chat"
  const buckets = new Map()
  const calls = new Map()
  const opaqueReasoning = new Map()
  let toolCount = 0
  let unpricedParts = 0
  function add(id, value, count = 1) {
    const tokens = typeof value === "number" ? value : estTokensOf(value)
    if (!(tokens > 0)) return
    const old = buckets.get(id) || { id, tokens: 0, count: 0 }
    old.tokens += tokens
    old.count += count
    buckets.set(id, old)
  }
  // Wrapper and bracket rules apply on message surfaces only — tool output
  // and assistant text keep their markup counted as ordinary content.
  const WRAPPED_FALLBACKS = new Set(["input", "system-prompt", "attachments", "reminders"])
  function text(value, fallback) {
    if (typeof value !== "string" || !value) return
    for (const section of splitTextSections(value, {
      wrappers: WRAPPED_FALLBACKS.has(fallback),
      sectionMarkers: opts.sectionMarkers,
      wrapperKinds: opts.wrapperKinds,
    })) add(SECTION_IDS[section.kind] || fallback, section.text)
  }
  function toolBucket(name, fallback) {
    if (name === "skill") return "skill"
    const server = mcpServerFor(name, opts.mcpServers, opts.mcpToolPatterns)
    return server ? "mcp:" + server : fallback
  }
  function json(value) {
    return typeof value === "string" ? value : JSON.stringify(value ?? {})
  }
  function call(id, name, input) {
    if (id && name) calls.set(id, name)
    // Unlike the transcript fallback, count compress arguments if they really
    // survived pruning and are present in this request. Nothing is guessed.
    add(toolBucket(name, "tool-calls"), json(input))
  }
  function content(value, fallback) {
    if (typeof value === "string") { text(value, fallback); return }
    if (Array.isArray(value)) { for (const item of value) content(item, fallback); return }
    if (!value || typeof value !== "object") return
    const type = value.type
    if (MEDIA_TYPES.has(type) || value.inlineData || value.fileData) {
      unpricedParts++ // image/audio tokens cannot be estimated from base64
    } else if (type === "tool_use" || type === "function_call") {
      call(value.id || value.call_id, value.name, value.input ?? value.arguments)
    } else if (type === "tool_result" || type === "function_call_output") {
      content(value.content ?? value.output, toolBucket(calls.get(value.tool_use_id || value.call_id), "tool-results"))
    } else if (value.functionCall) {
      call(value.functionCall.id, value.functionCall.name, value.functionCall.args)
    } else if (value.functionResponse) {
      content(json(value.functionResponse.response), toolBucket(value.functionResponse.name, "tool-results"))
    } else if (type === "thinking" || type === "reasoning" || value.thought === true) {
      if (typeof (value.thinking ?? value.text) === "string") text(value.thinking ?? value.text, "thoughts")
      else if (Array.isArray(value.summary)) content(value.summary, "thoughts")
      if (value.encrypted_content) {
        unpricedParts++
        const visible = value.thinking || value.text || value.summary?.some((item) => item?.text)
        if (!visible && typeof value.id === "string") opaqueReasoning.set(value.id, (opaqueReasoning.get(value.id) || 0) + 1)
      }
    } else if (type === "redacted_thinking") {
      unpricedParts++
    } else if (typeof value.text === "string") {
      text(value.text, fallback)
    } else {
      // Unknown blocks are not silently interpreted as text tokens (e.g.
      // provider-private signatures or media payloads). Leave an honest gap.
      unpricedParts++
    }
  }
  // Resolve tool-result names even when a protocol separates calls/results.
  for (const message of messages) {
    for (const c of message?.tool_calls || []) if (c.id && c.function?.name) calls.set(c.id, c.function.name)
    for (const c of Array.isArray(message?.content) ? message.content : []) {
      if (c?.type === "tool_use" && c.id && c.name) calls.set(c.id, c.name)
    }
    if (message?.type === "function_call" && message.call_id) calls.set(message.call_id, message.name)
  }
  content(body.system, "system-prompt")
  content(body.instructions, "system-prompt")
  content(body.systemInstruction?.parts, "system-prompt")
  for (const message of messages) {
    if (!message || typeof message !== "object") continue
    if (message.type === "function_call" || message.type === "function_call_output" || message.type === "reasoning") {
      content(message, "output")
      continue
    }
    const role = message.role
    const fallback = role === "system" || role === "developer" ? "system-prompt"
      : role === "assistant" || role === "model" ? "output"
      : role === "tool" ? toolBucket(calls.get(message.tool_call_id), "tool-results") : "input"
    content(message.content ?? message.parts, fallback)
    if (message.reasoning_content) text(message.reasoning_content, "thoughts")
    for (const c of message.tool_calls || []) call(c.id, c.function?.name, c.function?.arguments)
  }
  if (Array.isArray(body.tools) && body.tools.length) {
    toolCount = body.tools.reduce((n, tool) => n + (Array.isArray(tool.functionDeclarations) ? tool.functionDeclarations.length : 1), 0)
    add("tool-schemas", JSON.stringify(body.tools), toolCount)
  }
  if (Array.isArray(body.functions) && body.functions.length) {
    toolCount += body.functions.length
    add("tool-schemas", JSON.stringify(body.functions), body.functions.length)
  }
  const accountedReasoning = new Set()
  for (const group of opts.reasoning || []) {
    if (!Array.isArray(group.ids) || !group.ids.length || !Number.isFinite(group.tokens) || !(group.tokens > 0)) continue
    if (group.ids.some((id) => opaqueReasoning.get(id) !== 1 || accountedReasoning.has(id))) continue
    add("thoughts", group.tokens, group.ids.length)
    unpricedParts -= group.ids.length
    for (const id of group.ids) accountedReasoning.add(id)
  }
  return { at: now, format, buckets, toolCount, unpricedParts, source: "request" }
}

// The HTTP hook lacks a messageID. Bind ONLY to an unfinished primary
// assistant record, never the previous completed call or an auxiliary call.
export function pendingRequestID(payload, model) {
  const entries = normalizeEntries(payload)
  const last = entries.at(-1)
  if (!last || last.kind !== "assistant" || !last.id || last.error || last.tokens.prompt > 0 || last.time?.completed != null) return null
  if (model && last.model && (model.providerID !== last.model.providerID || (model.id || model.modelID) !== last.model.modelID)) return null
  return last.id
}

// Only call this on a session lookup, not on arbitrary provider/storage errors.
// Authentication, transport and server errors are not evidence of deletion.
export function isMissingSession(error) {
  const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status ?? error?.data?.status)
  if (status === 404) return true
  if (status) return false
  const tag = String(error?._tag ?? error?.name ?? error?.data?._tag ?? "")
  if (/^NotFound(?:Error)?$/i.test(tag)) return true
  const message = String(error?.message ?? "")
  return /^(?:not.?found|notfounderror)[.!]?$/i.test(message)
    || /session.*(?:not.?found|does not exist)|(?:unknown|no such) session|not.?found.*session/i.test(message)
}

// Exact prompt/generated totals from a transcript entry, when available.
// Captures are written from the request body, which knows the category
// breakdown but not the provider's usage record; /context exposes that record
// only until the next compaction drops it. Annotating every capture we can
// still see preserves the exact height of that request's histogram column.
function annotateUsage(snapshot, tokens) {
  if (!snapshot || !tokens) return false
  const prompt = Number(tokens.prompt) || 0
  if (prompt <= 0) return false
  const generated = (Number(tokens.output) || 0) + (Number(tokens.reasoning) || 0)
  let changed = false
  if (snapshot.prompt !== prompt) { snapshot.prompt = prompt; changed = true }
  if (snapshot.generated !== generated) { snapshot.generated = generated; changed = true }
  return changed
}

// Durable, bounded per-request aggregates. Late/retried captures replace only
// their own request; neither sessions nor historical histogram points share
// the latest snapshot by accident. Storage receives totals, NEVER body text.
export class RequestSnapshots {
  constructor(storage, maxRequests = 512, maxSessions = 256) {
    this.storage = storage
    this.maxRequests = maxRequests
    this.maxSessions = maxSessions
    this.sessions = new Map()
    this.pending = new Map()
    this.loading = new Map()
    this.writing = new Map()
    this.deleting = new Map()
    this.sweeping = null
  }
  key(sessionID) { return "requests-v1/" + sessionID }
  decode(entry) {
    if (!Array.isArray(entry?.buckets)) return null
    const buckets = new Map()
    for (const b of entry.buckets) {
      if (typeof b?.id === "string" && Number.isFinite(b.tokens) && b.tokens >= 0 && Number.isFinite(b.count) && b.count >= 0) buckets.set(b.id, { id: b.id, tokens: b.tokens, count: b.count })
    }
    const snapshot = { at: entry.at, format: entry.format, toolCount: entry.toolCount, unpricedParts: entry.unpricedParts, source: "request", buckets }
    if (Number.isFinite(entry.prompt) && entry.prompt > 0) snapshot.prompt = entry.prompt
    if (Number.isFinite(entry.generated) && entry.generated >= 0) snapshot.generated = entry.generated
    return snapshot
  }
  encode(snapshot) {
    const saved = { at: snapshot.at, format: snapshot.format, toolCount: snapshot.toolCount, unpricedParts: snapshot.unpricedParts, buckets: [...snapshot.buckets.values()] }
    if (Number.isFinite(snapshot.prompt) && snapshot.prompt > 0) saved.prompt = snapshot.prompt
    if (Number.isFinite(snapshot.generated) && snapshot.generated >= 0) saved.generated = snapshot.generated
    return saved
  }
  async get(sessionID) {
    if (this.deleting.has(sessionID)) return new Map()
    if (this.sessions.has(sessionID)) return this.sessions.get(sessionID)
    if (this.loading.has(sessionID)) return this.loading.get(sessionID)
    const load = (async () => {
      let saved
      try { saved = await this.storage?.get(this.key(sessionID)) } catch {}
      const requests = new Map()
      const records = Array.isArray(saved) ? saved : Array.isArray(saved?.requests) ? saved.requests : []
      for (const entry of records.slice(-this.maxRequests)) {
        const snapshot = this.decode(entry)
        if (typeof entry?.id === "string" && snapshot) requests.set(entry.id, snapshot)
      }
      const queued = saved?.pending
      const snapshot = this.decode(queued)
      if (snapshot && (queued.afterID === null || typeof queued.afterID === "string")) {
        this.pending.set(sessionID, { afterID: queued.afterID, model: queued.model, snapshot })
      }
      this.sessions.set(sessionID, requests)
      while (this.sessions.size > this.maxSessions) {
        const oldest = this.sessions.keys().next().value
        this.sessions.delete(oldest)
        this.pending.delete(oldest)
      }
      return requests
    })()
    this.loading.set(sessionID, load)
    try { return await load } finally { this.loading.delete(sessionID) }
  }
  async set(sessionID, messageID, snapshot) {
    const requests = await this.get(sessionID)
    if (this.deleting.has(sessionID) || this.sessions.get(sessionID) !== requests) return
    requests.delete(messageID)
    requests.set(messageID, snapshot)
    while (requests.size > this.maxRequests) requests.delete(requests.keys().next().value)
    await this.save(sessionID, requests)
  }
  async save(sessionID, requests) {
    if (this.deleting.has(sessionID) || this.sessions.get(sessionID) !== requests) return
    const pending = this.pending.get(sessionID)
    const saved = {
      requests: [...requests].map(([id, s]) => ({ id, ...this.encode(s) })),
      pending: pending ? { afterID: pending.afterID, model: pending.model || null, ...this.encode(pending.snapshot) } : null,
    }
    const write = (this.writing.get(sessionID) || Promise.resolve()).then(() => this.storage?.set(this.key(sessionID), saved)).catch(() => {})
    this.writing.set(sessionID, write)
    await write
    if (this.writing.get(sessionID) === write) this.writing.delete(sessionID)
  }
  async capture(sessionID, payload, model, snapshot) {
    const requests = await this.reconcile(sessionID, payload)
    if (this.deleting.has(sessionID) || this.sessions.get(sessionID) !== requests) return null
    const id = pendingRequestID(payload, model)
    if (id) { await this.set(sessionID, id, snapshot); return id }
    // OpenCode 2.0.26 can expose the record AFTER http.request. Remember the
    // preceding record as a barrier, then bind when the new record appears.
    const last = normalizeEntries(payload).filter((e) => e.kind === "assistant").at(-1)
    this.pending.set(sessionID, { afterID: last?.id || null,
      model: model ? { providerID: model.providerID, modelID: model.id || model.modelID } : null, snapshot })
    await this.save(sessionID, requests)
    return null
  }
  async reconcile(sessionID, payload) {
    const requests = await this.get(sessionID)
    if (this.deleting.has(sessionID) || this.sessions.get(sessionID) !== requests) return requests
    const entries = normalizeEntries(payload)
    // Exact usage is visible only while the record is still in the projected
    // context. Annotate every stored capture on every reconcile, before a
    // compaction can drop the record and before a pending capture binds.
    let changed = false
    for (const entry of entries) {
      if (entry.kind !== "assistant" || entry.error || !entry.id) continue
      const snapshot = requests.get(entry.id)
      if (snapshot && annotateUsage(snapshot, entry.tokens)) changed = true
    }
    const pending = this.pending.get(sessionID)
    if (!pending) {
      if (changed) await this.save(sessionID, requests)
      return requests
    }
    const after = pending.afterID === null ? -1 : entries.findIndex((e) => e.id === pending.afterID)
    if (pending.afterID !== null && after < 0) {
      if (changed) await this.save(sessionID, requests)
      return requests
    }
    const next = entries.slice(after + 1).find((e) => e.kind === "assistant")
    if (!next?.id) {
      if (changed) await this.save(sessionID, requests)
      return requests
    }
    this.pending.delete(sessionID)
    const model = pending.model
    const matches = !model || !next.model || (model.providerID === next.model.providerID && model.modelID === next.model.modelID)
    // The record's creation timestamp can precede this hook even though it
    // does not appear in /context until streaming starts. The preceding ID,
    // not a wall-clock comparison, is the reliable chronological barrier.
    if (matches) {
      annotateUsage(pending.snapshot, next.tokens)
      await this.set(sessionID, next.id, pending.snapshot)
    } else if (changed) await this.save(sessionID, requests)
    return requests
  }
  async remove(sessionID) {
    if (typeof this.storage?.remove !== "function") return false
    if (this.deleting.has(sessionID)) return this.deleting.get(sessionID)
    // Block new writes before awaiting old reads/writes. Otherwise a queued
    // save can recreate a key immediately after the orphan sweep removes it.
    const deletion = (async () => {
      await this.loading.get(sessionID)
      await this.writing.get(sessionID)
      await this.storage.remove(this.key(sessionID))
      this.sessions.delete(sessionID)
      this.pending.delete(sessionID)
      return true
    })()
    this.deleting.set(sessionID, deletion)
    try { return await deletion } finally { this.deleting.delete(sessionID) }
  }
  async sweep(probe, onRemove = () => {}) {
    if (typeof probe !== "function" || typeof this.storage?.scan !== "function" || typeof this.storage?.remove !== "function") return { removed: 0 }
    if (this.sweeping) return this.sweeping
    const sweep = (async () => {
      let after
      let removed = 0
      const cursors = new Set()
      do {
        const page = await this.storage.scan({ prefix: "requests-v1/", after, limit: 100 })
        for (const { key } of page.entries) {
          if (!key.startsWith("requests-v1/")) continue
          const sessionID = key.slice("requests-v1/".length)
          if (!sessionID) continue
          try { await probe(sessionID) } catch (error) {
            // Out-of-band session cleanup emits no plugin event. Probe ALL
            // durable keys, not just the bounded in-memory session cache.
            if (!isMissingSession(error)) continue
            if (await this.remove(sessionID)) {
              removed++
              onRemove(sessionID)
            }
          }
        }
        after = page.next
        if (after && cursors.has(after)) throw Error("Repeated storage scan cursor")
        if (after) cursors.add(after)
      } while (after)
      return { removed }
    })()
    this.sweeping = sweep
    try { return await sweep } finally { this.sweeping = null }
  }
}
