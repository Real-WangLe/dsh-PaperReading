// Paper Studio — one thin model gateway.
//
// Two routes, tried in this order:
//   1. the host's own `llm` service (ctx.llm): the account the user already
//      signed into DSH with — no API key to paste, no extra billing setup;
//   2. an OpenAI-compatible endpoint configured in the app when the user wants
//      a different model (GLM / Kimi / a self-hosted gateway).
//
// Everything the rest of the plugin does — translation, paper chat, diagram
// specs, suggested questions — goes through `streamText`, so a provider can be
// swapped in exactly one place.

// Only a last resort. It used to be the *first* answer — which silently billed
// the official DeepSeek account even when the user had picked another channel in
// DSH's own model picker. Never prefer this over what the host says.
const FALLBACK_SELECTION = { provider: 'deepseek-official', model: 'deepseek-flash' }

let cachedSelection = null
/** Bumped by resetSelection() so an in-flight auto-detection cannot resurrect. */
let cacheEpoch = 0

function pickId(item) {
  if (typeof item === 'string') return item
  if (!item || typeof item !== 'object') return null
  return item.id ?? item.model ?? item.name ?? item.provider ?? null
}

/** Cordis throws when reading an undeclared service, so ask defensively. */
function hostLlm(ctx) {
  try {
    return ctx?.llm ?? null
  } catch {
    return null
  }
}

/** Read any host service by name without tripping Cordis' undeclared-service guard. */
function hostService(ctx, name) {
  try {
    return ctx?.get?.(name) ?? null
  } catch {
    return null
  }
}

/**
 * The provider/model the user has actually selected in DSH's own model picker.
 *
 * This is the *only* honest source of truth: `llm.listProviders()` merely
 * enumerates every configured route in registration order, so reading
 * `providers[0]` meant "whatever was registered first" — in practice the
 * official DeepSeek account. A user who had switched to their own gateway was
 * still billed by the official one. Ask the picker instead.
 *
 * @returns `{ provider, model, via: 'host' }` or null when nothing is selected.
 */
function selectionFromHost(ctx) {
  const defaultModel = hostService(ctx, 'agentDefaultModel')
  if (!defaultModel) return null
  let picked = null
  try {
    picked = defaultModel.currentSelection?.() ?? null
  } catch {
    return null
  }
  const provider = pickId(picked?.provider)
  const model = pickId(picked?.model)
  if (!provider || !model) return null
  return { provider, model, via: 'host' }
}

/** Pick a provider that the host LLM service can actually serve. */
function routeExists(llm, selection) {
  if (!llm || !selection) return false
  try {
    const providers = (llm.listProviders?.() ?? []).map(pickId).filter(Boolean)
    return providers.includes(selection.provider)
  } catch {
    return false
  }
}

export async function resolveSelection(ctx, config = {}) {
  const wanted = config?.llm ?? {}
  // 1. An explicit provider/model saved in this plugin always wins: the user
  //    pinned it here on purpose, and a stale cache must not override it.
  if (wanted.provider && wanted.model && wanted.mode !== 'http') {
    cachedSelection = { provider: wanted.provider, model: wanted.model, via: 'host' }
    return cachedSelection
  }
  const llm = hostLlm(ctx)
  // Auto-detection awaits the host; a save landing mid-probe must win.
  const epoch = cacheEpoch
  const commit = (selection) => {
    if (cacheEpoch === epoch) cachedSelection = selection
    return selection
  }
  if (wanted.mode !== 'http') {
    // 2. Whatever DSH's model picker currently shows. This is what the chat
    //    window itself uses, so the plugin spends the same account the user
    //    believes they are spending. Read *before* the cache: the picker can
    //    change while the app is open, and serving a stale route means billing
    //    the previous channel after the user switched.
    const picked = selectionFromHost(ctx)
    if (picked && routeExists(llm, picked)) return commit(picked)
  }
  // 3. The cache only matters when nothing above produced a live answer.
  if (cachedSelection) return cachedSelection
  if (wanted.mode !== 'http') {
    // 4. Enumerate routes only to find a *working* one, never to pick a
    //    preferred vendor.
    if (llm) {
      try {
        const providers = (llm.listProviders?.() ?? []).map(pickId).filter(Boolean)
        for (const provider of providers) {
          try {
            const models = (await llm.listModels?.(provider)) ?? []
            const model = models.map(pickId).filter(Boolean)[0]
            if (model) return commit({ provider, model, via: 'host' })
          } catch { /* try the next provider */ }
        }
        if (providers.length) {
          return commit({ provider: providers[0], model: FALLBACK_SELECTION.model, via: 'host' })
        }
      } catch { /* fall through to the HTTP route */ }
    }
  }
  const direct = httpConfig(config)
  if (direct) return commit({ provider: 'custom-http', model: direct.model, via: 'http' })
  return commit({ ...FALLBACK_SELECTION, via: 'host' })
}

/** Direct OpenAI-compatible endpoint, including a key from the environment. */
export function httpConfig(config) {
  const http = config?.http || {}
  const apiKey = http.apiKey || process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY || ''
  if (!apiKey) return null
  return {
    baseUrl: http.baseUrl || 'https://api.deepseek.com/v1',
    model: http.model || 'deepseek-chat',
    apiKey,
  }
}

/** Turn low-level failures into something a reader can act on. */
export function explainModelError(message) {
  const text = String(message || '')
  if (/without inject|inactive context|not available/i.test(text)) {
    return new Error('DSH 的模型服务在这个版本里不可用。打开「设置 → 模型来源」，选「API Key 直连」并填入 Key 即可，不需要重启。')
  }
  // A host-internal TypeError means the request and the running dsh build
  // disagree at some seam; the raw stack means nothing to a reader.
  if (/TypeError|Cannot read propert/i.test(text)) {
    return new Error('和 dsh 模型服务的会话结构不兼容。重试一次或换个模型通常能恢复；如果每次都出现，请到插件仓库反馈。')
  }
  return new Error(text || '模型调用失败')
}

/** Every model this installation can actually call, for the chat picker.
 *
 * Each item carries both the provider's route id and its human-readable name.
 * The picker groups by `providerName` and shows only `model` while closed, the
 * way DSH's own model menu reads: "DeepSeek 账号 / DeepSeek-V4.1-Flash". Showing
 * the raw route key there ("deepseek-official") leaked an internal identifier,
 * and showing only the model id lost the vendor entirely. */
export async function listAvailableModels(ctx, config) {
  const items = []
  const llm = hostLlm(ctx)
  if (llm) {
    let providers = []
    try {
      // Keep the {id, name} pair: the id routes the call, the name is what a
      // person recognises in the menu.
      providers = (llm.listProviders?.() ?? [])
        .map((p) => (typeof p === 'string' ? { id: p, name: p } : { id: pickId(p), name: String(p?.name || pickId(p) || '') }))
        .filter((p) => p.id)
    } catch { providers = [] }
    const providerName = (id) => providers.find((p) => p.id === id)?.name || id
    const push = (provider, model, displayName = '') => {
      const name = String(displayName || '').trim()
      items.push({
        provider,
        providerName: providerName(provider),
        model,
        // `name` is the vendor's own label ("DeepSeek-V4.1-Flash"); `model` is
        // the wire id ("deepseek-flash"). The menu shows the former and sends
        // the latter.
        ...(name ? { name } : {}),
        via: 'host',
        label: providerName(provider) + ' / ' + (name || model),
      })
    }
    // Show the host's picker selection first, so the dropdown opens on the
    // model the user is actually paying for rather than on registration order.
    const picked = selectionFromHost(ctx)
    if (picked && providers.some((p) => p.id === picked.provider)) push(picked.provider, picked.model)
    for (const provider of providers) {
      try {
        const models = (await llm.listModels?.(provider.id)) ?? []
        for (const entry of models) {
          const id = pickId(entry)
          if (!id) continue
          if (picked && provider.id === picked.provider && id === picked.model) continue
          const display = typeof entry === 'object' && entry ? String(entry.name || '') : ''
          push(provider.id, id, display)
        }
      } catch { /* provider without a catalogue */ }
    }
    if (!items.length && providers.length) push(providers[0].id, FALLBACK_SELECTION.model)
  }
  const direct = httpConfig(config)
  if (direct) {
    items.push({
      provider: 'custom-http',
      providerName: '直连 API',
      model: direct.model,
      via: 'http',
      label: '直连 API / ' + direct.model,
    })
  }
  return items
}

export function resetSelection() {
  // The epoch invalidates auto-detections already in flight: they compare it
  // before writing the cache, so a save cannot be silently overwritten by a
  // probe that started before the user changed the model.
  cacheEpoch += 1
  cachedSelection = null
}

function normalizeMessages(system, messages) {
  const out = []
  if (system) out.push({ role: 'system', content: [{ type: 'text', text: String(system) }] })
  for (const m of messages) {
    const role = m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user'
    const content = typeof m.content === 'string'
      ? [{ type: 'text', text: m.content }]
      : Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content ?? '') }]
    out.push({ role, content })
  }
  return out
}

/** Turn a DSH LLM failure payload into a sentence the reader can act on.
    The host reports adapter failures as a terminal `finish` chunk whose reason
    carries `{ message, code }`; the code is the part worth translating. */
function hostFailureMessage(failure) {
  const code = String(failure?.code || '')
  const message = String(failure?.message || '')
  if (code === 'ACCOUNT_QUOTA' || code === 'QUOTA') {
    return 'DeepSeek 账号的额度用完了。充值，或在 dsh 里换一个模型再试。'
  }
  if (code === 'CONTEXT_WINDOW_EXCEEDED') {
    return '这篇论文的请求超过了模型的上下文上限。换一个上下文更大的模型，或把问题拆小。'
  }
  if (code === 'EMPTY_RESPONSE') {
    return '模型返回了空内容。可能是这段内容被过滤了，换个问法再试。'
  }
  if (code === 'INVALID_CREDENTIAL' || code === 'ACCOUNT_SIGN_IN_REQUIRED') {
    return 'dsh 的模型凭据不可用。去 dsh 里重新登录账号，或改选其它模型来源。'
  }
  if (code === 'MODEL_UNSUPPORTED' || code === 'CLIENT_UPGRADE_REQUIRED') {
    return '当前 dsh 版本不支持这个模型。升级 dsh，或在设置里换一个模型。'
  }
  return message || '模型调用失败'
}

async function* streamHost(ctx, selection, { system, messages, maxTokens, signal }) {
  // DSH requires every assistant message in the history to carry a `source`
  // naming the model that produced it, and `LlmRuntime.forAdapter` reads
  // `message.source.replayState` with no undefined guard. Our stored history
  // is bare {role, content}, so from the second question on — the first time a
  // previous answer rides along — the host crashed the stream with
  // "Cannot read properties of undefined (reading 'replayState')". Tag each
  // assistant turn with the route we are about to call: the deepseek adapter
  // treats a source without replayState as an ordinary foreign assistant,
  // which is exactly what these are.
  const hostMessages = normalizeMessages(system, messages).map((m) =>
    m.role === 'assistant'
      ? { ...m, source: { kind: 'model', provider: selection.provider, model: selection.model } }
      : m,
  )
  const options = {
    provider: selection.provider,
    model: selection.model,
    messages: hostMessages,
  }
  if (Number.isFinite(maxTokens) && maxTokens > 0) options.maxTokens = maxTokens
  if (signal) options.signal = signal
  const stream = ctx.llm.stream(options)
  let produced = false
  let thoughtChars = 0
  for await (const chunk of stream) {
    if (!chunk || typeof chunk !== 'object') continue
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text) {
      produced = true
      yield chunk.text
    } else if (chunk.type === 'reasoning-delta') {
      // Thinking tokens are not part of the answer, but their size explains an
      // empty one: a reasoning model given a small output cap can spend the whole
      // budget thinking and never emit a sentence. Without this the stream ended
      // silently and the chat bubble stayed blank.
      thoughtChars += String(chunk.text || '').length
    } else if (chunk.type === 'error' || chunk.type === 'failure') {
      throw new Error(chunk.message || chunk.error?.message || '模型调用失败')
    } else if (chunk.type === 'finish') {
      const reason = chunk.reason || {}
      if (reason.kind === 'error') throw new Error(hostFailureMessage(reason.failure))
      if (reason.kind === 'aborted') {
        const err = new Error('生成被中断')
        err.name = 'AbortError'
        throw err
      }
      if (reason.kind === 'max-tokens') {
        if (!produced) {
          throw new Error('模型把输出额度用在了思考上，没有留下正文。换一个非推理模型，或降低推理档位后重试。')
        }
        // The answer is real but truncated; say so instead of ending mid-sentence
        // with no explanation.
        yield '\n\n（回答达到输出长度上限，在此截断）'
      }
    }
  }
  if (!produced) {
    throw new Error(thoughtChars > 0
      ? '模型只输出了思考过程，没有给出正文。换一个非推理模型，或降低推理档位后重试。'
      : '模型没有返回任何内容。再问一次，或换个模型试试。')
  }
}

/**
 * Turn one typed content block into the OpenAI-compatible chat shape.
 *
 * Text-only blocks become a plain string (every endpoint accepts that). A
 * message carrying images becomes a parts array, and each image reference is
 * resolved to real bytes through the host attachment store — without this, a
 * direct API-Key endpoint silently receives an empty string in place of the
 * picture: the request succeeds and the model answers about nothing.
 */
function projectionBlocks(content, images) {
  const text = content.map((c) => c.text ?? '').join('')
  if (!images?.length) return text
  return [
    { type: 'text', text },
    ...images.map((img) => ({
      type: 'image_url',
      image_url: { url: `data:${img.mediaType};base64,${img.base64}` },
    })),
  ]
}

/** Resolve image attachment references to base64 for a direct endpoint.
    Returns a map keyed by attachment id so two messages sharing one image cost
    one read. Throws a readable error when the deployment has no attachment
    service — silently dropping the image is the failure mode we refuse. */
async function resolveImagesForHttp(ctx, messages) {
  const refs = []
  for (const m of messages) {
    for (const c of m.content) {
      if (c?.type === 'image' && c.attachment?.attachmentId) refs.push(c.attachment)
    }
  }
  if (!refs.length) return new Map()
  const attachments = hostService(ctx, 'attachments')
  if (!attachments?.readImage) {
    throw new Error('这个环境没有挂载图片存储，无法把图片发给直连端点。请改用「DSH 账号」模型来源，或去掉图片。')
  }
  const out = new Map()
  for (const ref of refs) {
    const key = String(ref.attachmentId)
    if (out.has(key)) continue
    const stored = await attachments.readImage(ref)
    out.set(key, Buffer.from(stored.data).toString('base64'))
  }
  return out
}

async function* streamHttp(http, { system, messages, maxTokens, signal }, imageMap = null) {
  const base = String(http.baseUrl).replace(/\/+$/, '')
  const url = /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`
  const body = {
    model: http.model,
    messages: normalizeMessages(system, messages).map((m) => {
      const images = imageMap
        ? m.content.filter((c) => c?.type === 'image' && c.attachment?.attachmentId)
          .map((c) => ({ mediaType: c.attachment.mediaType || 'image/png', base64: imageMap.get(String(c.attachment.attachmentId)) }))
          .filter((img) => img.base64)
        : []
      return { role: m.role, content: projectionBlocks(m.content, images) }
    }),
    stream: true,
  }
  if (Number.isFinite(maxTokens) && maxTokens > 0) body.max_tokens = maxTokens
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${http.apiKey || ''}`,
    },
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok || !res.body) {
    const detail = await res.text().catch(() => '')
    throw new Error(`模型端点返回 ${res.status}：${detail.slice(0, 300)}`)
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) continue
      const payload = trimmed.slice(5).trim()
      if (payload === '[DONE]') return
      try {
        const parsed = JSON.parse(payload)
        const delta = parsed.choices?.[0]?.delta?.content
        const classic = parsed.choices?.[0]?.text
        if (typeof delta === 'string' && delta) yield delta
        else if (typeof classic === 'string' && classic) yield classic
      } catch { /* keep-alive or partial frame */ }
    }
  }
}

/**
 * Stream plain text from the configured model.
 * @returns async generator of string deltas
 */
let usageReporter = null

/** index.js installs a sink so every call can be billed to its paper. */
export function setUsageReporter(fn) { usageReporter = typeof fn === 'function' ? fn : null }

function reportUsage(request, config, promptText, completionText, exactUsage) {
  if (!usageReporter) return
  const meta = request?.usage || config?.usage || {}
  try {
    usageReporter({
      paperId: meta.paperId || null,
      kind: meta.kind || "other",
      promptText,
      completionText,
      exactUsage: exactUsage || null,
    })
  } catch { /* never break a reply over bookkeeping */ }
}

async function* streamRaw(ctx, config, request, override = null) {
  const mode = config?.llm?.mode || 'auto'
  const direct = httpConfig(config)
  const llm = hostLlm(ctx)

  if (override?.via === 'http') {
    const directConfig = {
      baseUrl: direct?.baseUrl || 'https://api.deepseek.com/v1',
      apiKey: direct?.apiKey,
      model: override.model,
    }
    if (!directConfig.apiKey) throw explainModelError('还没有配置直连 API Key')
    yield* streamHttp(directConfig, request, await resolveImagesForHttp(ctx, normalizeMessages(request.system, request.messages)))
    return
  }

  if (mode !== 'http' && llm) {
    const selection = override ?? await resolveSelection(ctx, config)
    let produced = false
    try {
      for await (const delta of streamHost(ctx, selection, request)) {
        produced = true
        yield delta
      }
      return
    } catch (err) {
      // Nothing streamed yet: a direct endpoint may still save the request.
      if (mode === 'host' || produced || !direct) {
        const wrapped = explainModelError(err?.message || err)
        // explainModelError builds a fresh Error; keep the abort marker so
        // callers can tell a stopped stream from a failed one.
        if (err?.name === 'AbortError') wrapped.name = 'AbortError'
        throw wrapped
      }
    }
  }

  if (direct) {
    yield* streamHttp(direct, request, await resolveImagesForHttp(ctx, normalizeMessages(request.system, request.messages)))
    return
  }
  throw explainModelError(
    'DSH 的模型服务不可用，而且还没有配置 API Key。打开「设置 → 模型来源 → API Key 直连」，填一个 DeepSeek（或任意 OpenAI 兼容）Key。',
  )
}

/** Public gateway: identical stream, plus per-call token accounting. */
export async function* streamText(ctx, config, request, override = null) {
  // Only text contributes to the token estimate; an image block counts as a
  // fixed nominal cost so the usage line does not read "[object Object]".
  const contentText = (m) => (Array.isArray(m.content)
    ? m.content.map((c) => (c?.type === 'image' ? '[图]' : String(c?.text ?? ''))).join('')
    : String(m.content ?? ''))
  const promptText = String(request?.system || '') + '\n'
    + (request?.messages || []).map(contentText).join('\n')
  let completionText = ''
  try {
    for await (const delta of streamRaw(ctx, config, request, override)) {
      completionText += delta
      yield delta
    }
  } finally {
    reportUsage(request, config, promptText, completionText, null)
  }
}

/** Collect a full completion (non-streaming callers). */
export async function complete(ctx, config, request) {
  let out = ''
  for await (const delta of streamText(ctx, config, request)) out += delta
  return out.trim()
}

/** Collect a completion that should be JSON, tolerating fenced code blocks. */
export async function completeJson(ctx, config, request) {
  const raw = await complete(ctx, config, request)
  return parseJsonLoose(raw)
}

export function parseJsonLoose(raw) {
  const text = String(raw ?? '').trim()
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidates = [fenced?.[1], text]
  for (const candidate of candidates) {
    if (!candidate) continue
    const start = candidate.search(/[[{]/)
    if (start < 0) continue
    const slice = candidate.slice(start)
    for (let end = slice.length; end > 0; end--) {
      const ch = slice[end - 1]
      if (ch !== '}' && ch !== ']') continue
      try {
        return JSON.parse(slice.slice(0, end))
      } catch { /* shrink */ }
    }
  }
  throw new Error('模型没有返回可解析的 JSON')
}
