import { CompletionRpc, cleanCandidates, completionPrompt, contextDigest, eligible, modelRef, settings } from "./shared.js"
import { readOptionsFile, writeOptionsFile } from "./config.js"

export function readOptions(input = {}) {
  return settings({ ...readOptionsFile(), ...input })
}

// Persist one tuning key from the settings dialog. The model and any other
// file keys survive; the clamped settings are returned for live application.
export function writeOption(key, value) {
  const raw = readOptionsFile()
  raw[key] = value
  writeOptionsFile(raw)
  return readOptions()
}

export default {
  id: "prompt-complete",
  async setup(ctx) {
    if (!readOptions(ctx.options).enabled) return
    let busy = false
    const controllers = new Set()
    const registration = await ctx.rpc.register(CompletionRpc, {
      async complete({ prefix, sessionID }, rpc) {
        // Re-read the tuning file per request so the settings dialog reaches
        // this half without a restart (explicit ctx.options still win).
        const opts = readOptions(ctx.options)
        const model = modelRef(opts.model)
        const unavailable = (message) => rpc.error("unavailable", message, message)
        if (!opts.enabled) return { suffixes: [], model: "", ms: 0 }
        if (!model) throw unavailable("Configure a fast completion model in the prompt-complete plugin config")
        if (!eligible(prefix, opts)) return { suffixes: [], model: "", ms: 0 }
        const start = Date.now()
        if (busy) throw unavailable("A completion is already running")
        busy = true
        const controller = new AbortController()
        controllers.add(controller)
        const abort = () => controller.abort()
        rpc.signal?.addEventListener("abort", abort, { once: true })
        if (rpc.signal?.aborted) controller.abort()
        const timer = setTimeout(abort, opts.timeoutMs)
        try {
          // Bounded recent-conversation context, fetched here where the session
          // API lives; any failure degrades to a context-free completion.
          let context = ""
          if (typeof sessionID === "string" && sessionID && opts.contextChars > 0) {
            try {
              context = contextDigest(await ctx.session?.context?.({ sessionID }), opts.contextChars)
            } catch { context = "" }
          }
          // One generation returns all the alternatives the picker offers.
          // The host honors {providerID, id, variant}; the configured effort is
          // a separate top-level options key, applied here (not folded into the
          // stored "provider/model" string).
          const variant = typeof opts.variant === "string" ? opts.variant.trim() : ""
          const generationModel = variant ? { ...model, variant } : model
          const result = await ctx.generate.text({
            model: generationModel, prompt: completionPrompt(prefix, opts.maxSuffix, context),
          }, { signal: controller.signal })
          if (controller.signal.aborted) throw unavailable("Completion cancelled or timed out")
          const text = typeof result === "string" ? result : result?.text ?? result?.data?.text
          return {
            suffixes: cleanCandidates(text, prefix, opts.maxSuffix),
            model: model.providerID + "/" + model.id,
            ms: Date.now() - start,
          }
        } finally {
          clearTimeout(timer)
          rpc.signal?.removeEventListener("abort", abort)
          controllers.delete(controller)
          busy = false
        }
      },
    })
    return () => {
      for (const controller of controllers) controller.abort()
      return registration?.unregister?.()
    }
  },
}
