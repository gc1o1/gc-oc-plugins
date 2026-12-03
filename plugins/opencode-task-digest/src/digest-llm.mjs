// opencode-task-digest — self-contained direct (non-server) model client for
// the full-screen task-digest view.
//
// The digest needs exactly one thing from a model: one chat completion
// against the configured (or server-default) model. This module owns that
// path end to end so the plugin carries NO cross-plugin imports. The server
// client's provider catalogs become a `pc` config, a "provider/model[:effort]"
// reference resolves to a direct provider endpoint, and one fetch runs the
// completion. Resolution and request/response shaping are pure and
// unit-tested; `fetchImpl` is injectable.
//
// Security: provider credentials are read from the server and used only for
// direct provider calls. They are never logged.

/** Parse a "provider/model[:effort]" reference. The omp-style :effort suffix
 *  is split off — it rides in the provider-specific reasoning field, never
 *  inside the model name (the gateway 404s on that). Accepts an
 *  already-parsed {providerID, modelID[, effort]} object pass-through.
 *  Returns null for anything that is not provider/model. */
export function parseModelReference(value) {
  if (value && typeof value === "object" && value.providerID && value.modelID)
    return {
      providerID: String(value.providerID), modelID: String(value.modelID),
      effort: typeof value.effort === "string" ? value.effort : null,
    };
  if (typeof value !== "string") return null;
  const raw = value.trim();
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash >= raw.length - 1) return null;
  const providerID = raw.slice(0, slash);
  let modelID = raw.slice(slash + 1);
  if (!providerID || !modelID) return null;
  let effort = null;
  const colon = modelID.lastIndexOf(":");
  if (colon > 0 && colon < modelID.length - 1) {
    const suffix = modelID.slice(colon + 1);
    if (!/^[a-z0-9_-]+$/i.test(suffix)) return null;
    effort = suffix;
    modelID = modelID.slice(0, colon);
  }
  return { providerID, modelID, effort };
}

/** The name a direct provider call must send: a config alias key is resolved
 *  through its entry's "id" field (sending the alias key itself 404s at the
 *  gateway); a real model (or an unknown entry) passes through unchanged. */
export function gatewayModelID(provider, modelID) {
  const entry = provider && provider.models && provider.models[modelID];
  const id = entry && typeof entry.id === "string" ? entry.id.trim() : "";
  return id || modelID;
}

/** The effort a direct request should run at: the reference's explicit
 *  :effort suffix when given, else — for a config alias only (its "id"
 *  differs from the key) — the operating point baked into its options. A
 *  real model entry contributes nothing: its baked default is for the
 *  interactive path and must not leak into these short-timeout calls. */
export function directRequestEffort(provider, modelID, explicit) {
  if (explicit) return explicit;
  const entry = provider && provider.models && provider.models[modelID];
  if (!entry || typeof entry.id !== "string" || entry.id === modelID) return null;
  const options = entry.options || {};
  if (typeof options.reasoningEffort === "string") return options.reasoningEffort;
  if (typeof options.effort === "string") return options.effort;
  return null;
}

/** The resolved catalog entry's advertised output-token limit, or null when
 *  the entry (or its limit block) is missing — callers treat null as
 *  "unknown" and must not invent a cap. */
export function directModelOutputLimit(provider, modelID) {
  const entry = provider && provider.models && provider.models[modelID];
  const limit = entry && entry.limit;
  const output = limit && Number(limit.output);
  return Number.isSafeInteger(output) && output > 0 ? output : null;
}

/** The effective provider package on a model entry. /config may expose the
 *  normalized `npm` field, while raw config entries carry `provider.npm`. */
function modelProviderNpm(entry) {
  return entry && (entry.npm || entry.provider?.npm || entry.package);
}

/** Config `{env:NAME}` values resolve against the process environment at use
 *  time; everything else passes through unchanged. */
export function resolveConfigValue(value) {
  if (typeof value !== "string") return value;
  const match = value.match(/^\{env:([^}]+)\}$/);
  return match ? process.env[match[1]] || "" : value;
}

/** Provider `options.headers` entries carry string values only. */
export function configHeaderMap(value) {
  if (!value || typeof value !== "object") return {};
  return Object.fromEntries(Object.entries(value).filter(([, item]) => typeof item === "string"));
}

/** The provider packages supported by the direct transport: the wire API is
 *  selected by package — @ai-sdk/openai uses Responses, while
 *  @ai-sdk/openai-compatible uses Chat Completions. */
export function directTransportForNpm(npm) {
  if (npm === "@ai-sdk/openai") return "responses";
  if (npm === "@ai-sdk/openai-compatible") return "chat";
  return null;
}

/** Map a server-reported provider package to the wire-protocol npm the
 *  transport understands (e.g. `@opencode/ai/providers/openai-compatible`
 *  → `@ai-sdk/openai-compatible`). */
export function normalizeProviderNpm(pkg) {
  const s = String(pkg || "").trim();
  if (!s) return null;
  if (/openai-compatible/i.test(s)) return "@ai-sdk/openai-compatible";
  if (/anthropic/i.test(s)) return "@ai-sdk/anthropic";
  if (/openai/i.test(s)) return "@ai-sdk/openai";
  return s;
}

/** Project a server Model onto the catalog entry the resolver reads
 *  (the models.dev-shaped `provider.<pid>.models.<mid>` entry): the gateway
 *  name, the advertised limits, effort settings, and the wire npm. Only
 *  effort strings are copied from model-level `settings`: on the wire that
 *  object also carries the provider apiKey. */
export function modelCatalogEntry(m, npm = null) {
  m = m?.raw ?? m;
  const options = {};
  const reasoningEffort = m?.settings?.reasoningEffort ?? m?.effort;
  if (typeof reasoningEffort === "string") options.reasoningEffort = reasoningEffort;
  if (typeof m?.settings?.effort === "string") options.effort = m.settings.effort;
  return {
    // The entry's id is the gateway model, not the selectable alias key.
    id: m?.modelID ?? m?.id,
    limit: { context: m?.limit?.context, output: m?.limit?.output },
    npm, provider: { npm },
    options,
  };
}

/** Build the `pc` provider config from the server catalogs (the
 *  context.client config.get / provider.list / model.list / model.default
 *  payloads): { provider: {pid: {models, options, npm, package, name}},
 *  smallModel, smallModelRef }. */
export function buildProviderConfig({ configDocuments = [], providers = [], models = [], defaultModel = null } = {}) {
  const provider = {};
  const ensure = (pid) => (provider[pid] ??= { models: {}, options: {} });

  for (const p of providers) {
    if (!p?.id) continue;
    const e = ensure(p.id);
    e.name = p.name ?? e.name;
    e.npm = normalizeProviderNpm(p.package) ?? e.npm;
    e.package = e.npm;
    if (p.settings) {
      e.options.apiKey = p.settings.apiKey ?? e.options.apiKey;
      e.options.baseURL = p.settings.baseURL ?? p.settings.baseUrl ?? e.options.baseURL;
    }
  }
  // Config documents carry the authoritative provider settings (incl. apiKey).
  for (const doc of configDocuments) {
    const provs = doc?.info?.providers;
    if (!provs || typeof provs !== "object") continue;
    for (const [pid, cfg] of Object.entries(provs)) {
      const e = ensure(pid);
      if (cfg?.settings) {
        e.options.apiKey = cfg.settings.apiKey ?? e.options.apiKey;
        e.options.baseURL = cfg.settings.baseURL ?? cfg.settings.baseUrl ?? e.options.baseURL;
      }
    }
  }
  for (const m of models) {
    if (!m?.id || !m?.providerID) continue;
    const e = ensure(m.providerID);
    const npm = normalizeProviderNpm(m.package) ?? e.npm;
    e.models[m.id] = modelCatalogEntry(m, npm);
    if (npm) { e.npm = e.npm ?? npm; e.package = e.package ?? npm; }
  }

  const defaultEntry = defaultModel && modelCatalogEntry(defaultModel);
  const smallModel = defaultModel
    ? { providerID: defaultModel.providerID, modelID: defaultModel.id,
        effort: defaultEntry.options.reasoningEffort ?? defaultEntry.options.effort }
    : undefined;
  return {
    provider,
    smallModel,
    smallModelRef: smallModel ? `${smallModel.providerID}/${smallModel.modelID}` : undefined,
  };
}

/** Resolve a direct provider endpoint for an ordered chain of
 *  "provider/model[:effort]" references. The first ref that parses to a model
 *  listed in its provider's catalog wins (an unknown model walks the chain,
 *  so a typo falls to the next tier instead of 404ing at the gateway). When
 *  no ref resolves — including the all-empty case — the server's default
 *  model is used as-is (it is the server's own choice). Returns
 *  { model: {providerID, modelID, gatewayModel, outputLimit}, effort, npm,
 *  transport, ref, baseURL, apiKey, headers } or null (unsupported provider
 *  transport, or no baseURL). */
export function resolveDirectModel(pc, refs) {
  if (!pc) return null;
  let model = null;
  let provider = null;
  let usedRef = "";
  let effort = null;
  for (const ref of refs) {
    if (typeof ref !== "string" || !ref.trim()) continue;
    const parsed = parseModelReference(ref.trim());
    const candProvider = parsed && pc.provider ? pc.provider[parsed.providerID] : null;
    const candEntry = candProvider && candProvider.models
      ? candProvider.models[parsed.modelID] : null;
    if (parsed && candProvider && candEntry) {
      model = { providerID: parsed.providerID, modelID: parsed.modelID };
      provider = candProvider;
      usedRef = ref.trim();
      effort = parsed.effort;
      break;
    }
  }
  if (!model || !provider) {
    model = pc.smallModel;
    provider = model && pc.provider ? pc.provider[model.providerID] : null;
    usedRef = pc.smallModelRef || (model ? `${model.providerID}/${model.modelID}` : "");
    effort = model ? model.effort : null;
  }
  if (!model || !provider) return null;
  // Alias-safe, effort-aware direct target: a config alias key would 404 at
  // the gateway, and an alias's baked operating point must survive.
  const gatewayModel = gatewayModelID(provider, model.modelID);
  effort = directRequestEffort(provider, model.modelID, effort);
  // Advertised output limit from the RESOLVED entry (the alias key's own
  // entry as fallback — merged configs may hang the limit on either).
  const outputLimit = directModelOutputLimit(provider, gatewayModel)
    ?? directModelOutputLimit(provider, model.modelID);
  const providerNpm = provider.npm || provider.package;
  const modelNpm = provider.models && provider.models[model.modelID]
    ? modelProviderNpm(provider.models[model.modelID]) : undefined;
  const npm = modelNpm || providerNpm;
  const transport = directTransportForNpm(npm);
  if (npm && !transport) return null;
  const options = provider.options || {};
  const baseURL = resolveConfigValue(options.baseURL || options.baseUrl);
  if (typeof baseURL !== "string" || !baseURL) return null;
  return {
    model: {
      providerID: model.providerID,
      modelID: model.modelID,
      // The alias-resolved gateway name the request must carry.
      gatewayModel,
      // The advertised output-token limit, or null when unknown (sparse
      // metadata) — request builders keep any configured cap in that case.
      outputLimit,
    },
    // The ref's :effort suffix (or an alias's baked operating point) —
    // forwarded in the provider-specific reasoning field, never in the name.
    effort,
    npm,
    transport: transport || "chat",
    // The reference that resolved: the explicit ref when it did, else the
    // server default model fallback.
    ref: usedRef,
    baseURL: baseURL.replace(/\/+$/, ""),
    apiKey: resolveConfigValue(options.apiKey),
    headers: configHeaderMap(options.headers),
  };
}

function responseInputContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content ?? "");
  return content.map((part) => {
    if (typeof part === "string") return { type: "input_text", text: part };
    if (!part || typeof part !== "object") return null;
    if (part.type === "text" || part.type === "input_text") {
      return { type: "input_text", text: String(part.text || "") };
    }
    return null;
  }).filter(Boolean);
}

/** Convert chat-style messages into the input shape accepted by Responses. */
export function responsesInput(messages) {
  return (Array.isArray(messages) ? messages : []).map((message) => ({
    role: message?.role === "system" ? "developer" : String(message?.role || "user"),
    content: responseInputContent(message?.content),
  }));
}

/** Build the non-streaming request body for one direct call: Chat
 *  Completions (`messages`) for @ai-sdk/openai-compatible, Responses
 *  (`input`) for @ai-sdk/openai. `maxTokens` is a runaway guard, not a
 *  budget: when it meets or exceeds the model's advertised output limit the
 *  field is omitted so the provider default applies (some providers
 *  hard-reject an oversized max_tokens). */
export function directRequestBody(config, messages, maxTokens) {
  const transport = config?.transport || "chat";
  const body = transport === "responses"
    ? {
        model: config.model.gatewayModel || config.model.modelID,
        input: responsesInput(messages),
        stream: false,
      }
    : {
        model: config.model.gatewayModel || config.model.modelID,
        messages,
      };
  if (maxTokens !== undefined && maxTokens !== null) {
    const outputLimit = config?.model?.outputLimit;
    const guardExceedsModel = Number.isSafeInteger(outputLimit) && outputLimit > 0
      && maxTokens >= outputLimit;
    if (!guardExceedsModel) {
      body[transport === "responses" ? "max_output_tokens" : "max_tokens"] = maxTokens;
    }
  }
  if (config.effort) {
    if (transport === "responses") body.reasoning = { effort: config.effort };
    else body.reasoning_effort = config.effort;
  }
  return body;
}

/** The provider endpoint suffix for one direct call. */
export function directRequestPath(config) {
  return config?.transport === "responses" ? "/responses" : "/chat/completions";
}

function chatResponseText(result) {
  const content = result?.choices?.[0]?.message?.content ?? result?.choices?.[0]?.text;
  if (Array.isArray(content)) {
    return content.map((part) => typeof part === "string" ? part : part?.text || "").join("");
  }
  return typeof content === "string" ? content : "";
}

function responsesResponseText(result) {
  if (typeof result?.output_text === "string") return result.output_text;
  const chunks = [];
  for (const item of Array.isArray(result?.output) ? result.output : []) {
    for (const part of Array.isArray(item?.content) ? item.content : []) {
      if ((part?.type === "output_text" || part?.type === "text")
        && typeof part.text === "string") chunks.push(part.text);
    }
  }
  return chunks.join("");
}

/** Extract assistant text from either supported provider response shape. */
export function directResponseText(result, transport = "chat") {
  return transport === "responses" ? responsesResponseText(result) : chatResponseText(result);
}

/** True when the provider stopped because the requested output was incomplete. */
export function directResponseTruncated(result, transport = "chat") {
  if (transport === "responses") return result?.status === "incomplete";
  return (result?.choices?.[0]?.finish_reason ?? result?.choices?.[0]?.stop_reason) === "length";
}

/** The digest is text-only: never accept a structured tool invocation. */
export function directResponseHasToolCalls(result, transport = "chat") {
  if (transport === "responses") {
    return Array.isArray(result?.output) && result.output.some((item) =>
      typeof item?.type === "string" && /(?:^|_)call$/i.test(item.type));
  }
  const message = result?.choices?.[0]?.message;
  return (Array.isArray(message?.tool_calls) && message.tool_calls.length > 0)
    || Boolean(message?.function_call);
}

/** Reject with the abort reason as soon as `signal` fires — even when the
 *  pending promise's own transport ignores signals (a stalled body read). */
function withAbort(promise, signal) {
  if (!signal || typeof promise?.then !== "function") return promise;
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason ?? new Error("aborted")); return; }
    const onAbort = () => reject(signal.reason ?? new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** One direct (non-server) provider completion. `fetchImpl` is injectable
 *  for tests. The deadline governs the WHOLE exchange — connect, headers,
 *  AND body (not just the headers, so a stalled body cannot hang the job). */
export async function directCompletion(config, messages, maxTokens, {
  signal, timeoutMs = 60_000, fetchImpl = globalThis.fetch,
} = {}) {
  if (!config) throw new Error("directCompletion: no endpoint config");
  const headers = {
    "content-type": "application/json", accept: "application/json", ...(config.headers || {}),
  };
  if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
  const ac = new AbortController();
  const timer = timeoutMs ? setTimeout(() => ac.abort(new Error("timeout")), timeoutMs) : null;
  const combined = signal && typeof AbortSignal.any === "function"
    ? AbortSignal.any([signal, ac.signal]) : ac.signal;
  try {
    const resp = await fetchImpl(`${config.baseURL}${directRequestPath(config)}`, {
      method: "POST", headers, signal: combined,
      body: JSON.stringify(directRequestBody(config, messages, maxTokens)),
    });
    const text = await withAbort(resp.text(), combined);
    if (!resp.ok) {
      // Never attach the provider body to the error: it can echo prompt
      // content, credentials or other sensitive detail, and errors are shown
      // in the UI and persisted in the state log.
      const err = new Error(`direct model HTTP ${resp.status}`);
      err.status = resp.status;
      throw err;
    }
    let result;
    try {
      result = JSON.parse(text);
    } catch {
      // JSON.parse errors can quote the response body in some runtimes; keep
      // the diagnostic body-free for the same reason as the HTTP error.
      throw new Error("direct model returned invalid JSON");
    }
    if (directResponseHasToolCalls(result, config.transport)) {
      throw new Error("model reply contained a structured tool call");
    }
    return {
      text: directResponseText(result, config.transport),
      truncated: directResponseTruncated(result, config.transport),
      raw: result,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** One-shot text job (the digest): resolve `ref`
 *  ("provider/model[:effort]"; "" = the server default model), run one
 *  completion, return { text, truncated, model, ref, source, disabled }.
 *  `fallbackRef` is tried after `ref`, so the caller can give the default
 *  model an explicit effort without pinning its name.
 *  `source` names the tier that resolved ("ref" | "small_model").
 *  `disabled` (with empty text) means no endpoint resolved — the caller
 *  degrades to its raw view. */
export async function runTextJob({
  pc, ref = "", fallbackRef = "", messages, maxTokens, timeoutMs = 60_000, fetchImpl, signal,
} = {}) {
  const wanted = typeof ref === "string" ? ref.trim() : "";
  const fallback = typeof fallbackRef === "string" ? fallbackRef.trim() : "";
  const endpoint = resolveDirectModel(pc, [wanted, fallback]);
  if (!endpoint) {
    return { text: "", truncated: false, model: null, ref: wanted || null, source: null, disabled: true };
  }
  const completion = await directCompletion(endpoint, messages, maxTokens, { timeoutMs, fetchImpl, signal });
  return {
    text: completion.text,
    truncated: completion.truncated,
    model: endpoint.model,
    ref: endpoint.ref,
    source: endpoint.ref === wanted ? "ref" : "small_model",
    disabled: false,
  };
}
