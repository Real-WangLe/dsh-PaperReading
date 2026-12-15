// Paper Studio — host half.
//
// One prefix route owns everything the reader needs:
//   GET  /paper-studio/                the study desk (single-page app)
//   GET  /paper-studio/<asset>         its css/js/fonts/pdf.js vendor
//   *    /paper-studio/api/...         library, import, translate, chat, figures
//
// The host half owns all disk and model access. The browser never sees a file
// path, an API key, or a provider credential — only paper ids.

import { join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { existsSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'

import { Store, defaultDataDir, ensureDir, newId, readJson, writeJson } from './store.js'
import {
  HttpError, json, ndjson, readBody, readJsonBody, serveFile,
} from './http.js'
import { downloadPdf, fetchArxivMeta, guessTitleFromText, parseArxiv } from './import.js'
import { listAvailableModels, resetSelection, resolveSelection, setUsageReporter, streamText } from './llm.js'
import { buildChatRequest, suggestQuestions } from './chat.js'
import { hashText, languageName, translateParagraphs } from './translate.js'
import { generateFigure } from './figures.js'
import { babeldocStatus, outputPaths, runBabeldoc } from './babeldoc.js'
import { detectBaiduLocal, targetPathFor } from './sync/local.js'
import { estimateTokens, formatTokens } from './usage.js'
import { buildGlossary } from './glossary.js'
import { Recommender } from './recommend.js'
import { SyncEngine } from './sync/engine.js'
import {
  baiduAuthorizeUrl, baiduExchange, CALLBACK_PATH, CALLBACK_PORT,
  googleAuthorizeUrl, googleExchange, startAuthorization,
} from './sync/oauth.js'
import { DEFAULT_PROMPTS, PROMPT_LABELS, pickPrompts, promptFor, renderPrompt } from './prompts.js'

/** Target languages the translator can be asked for. The keys are what reaches
    the translate route and names the stored file; the values are what the settings
    panel shows. */
const LANG_CODES = {
  zh: '简体中文',
  en: 'English',
  ja: '日本語',
  ko: '한국어',
}

const WEB_ROOT = fileURLToPath(new URL('../web/', import.meta.url))
const PLUGIN_VERSION = JSON.parse(await readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const MAX_TEXT_BYTES = 24 * 1024 * 1024

export const name = 'paper-studio'

export function apply(ctx, config = {}) {
  const store = new Store(config.dataDir || defaultDataDir())

  // `llm` must be declared, not merely read: cordis traps every property access
  // on an undeclared service ("cannot get property 'llm' without inject"), which
  // is what broke translation, chat and diagrams at runtime.
  // `attachments` is optional: it ships in the base bundle, but a deployment
  // without a durable store must still boot — image upload then answers 501
  // instead of taking the whole plugin down. A nested inject() block simply
  // never runs when the service is absent.
  ctx.inject(['webServer', 'connection', 'llm'], (rctx) => {
    const connection = rctx.connection
    const webServer = rctx.webServer
    // `ctx.get` reads a service without declaring a dependency, so a host that
    // mounts no durable store still boots; image upload then answers 501.
    const handler = createHandler({
      ctx: rctx,
      store,
      config,
      attachments: () => rctx.get('attachments'),
    })
    const dispose = webServer.register({
      kind: 'prefix',
      path: '/paper-studio',
      handler: (req, res) => {
        // Plugin routes live outside the host's own /api authorization path, so
        // they must repeat the same Origin/Host guard themselves.
        try {
          const rejection = connection?.requestRejection?.(req)
          if (rejection !== undefined && rejection !== null) {
            json(res, rejection, { error: rejection === 401 ? 'unauthorized' : 'forbidden' })
            return
          }
        } catch { /* an older host without the guard: continue */ }
        handler(req, res).catch((err) => {
          if (res.headersSent) { try { res.end() } catch {} ; return }
          const status = err instanceof HttpError ? err.status : 500
          json(res, status, { error: String(err?.message || err), code: err?.code || 'error' })
        })
      },
    })
    rctx.effect(() => () => dispose(), 'paper-studio: routes')
    console.log('[paper-studio] ready at /paper-studio/')
  })
}

export function createHandler({ ctx, store, config = {}, attachments = () => undefined }) {
  /** Settings edited in the app, reloaded from disk at first use. */
  let appConfig = {}
  // Shape matters: services read `config.llm` for the model and `config.http`
  // for the direct endpoint. A flat object silently disabled both.
  // Everything a model call needs: the route, the endpoint, and the prompt
  // overrides. Prompt text used to be missing here, so a customised instruction
  // was saved and then ignored at every call site.
  const llmConfig = () => ({
    llm: { ...(config?.llm ?? {}), ...(appConfig?.llm ?? {}) },
    http: appConfig?.http,
    prompts: appConfig?.prompts || {},
    historyTurns: Number.isFinite(appConfig?.historyTurns) ? appConfig.historyTurns : 16,
  })

  /** Tokens are persisted into config.json, never returned to the browser. */
  const persistTokens = async (kind, tokens) => {
    const sync = { ...(appConfig?.sync || {}) }
    sync.target = { ...(sync.target || {}), ...tokens }
    appConfig = { ...appConfig, sync }
    await store.saveConfig({ sync })
  }
  const syncEngine = () => new SyncEngine({
    store,
    config: appConfig,
    onTokens: (tokens) => persistTokens(appConfig?.sync?.kind, tokens).catch(() => {}),
  })
  const recommender = new Recommender({ store, getLibrary: () => store.library() })
  /** Last OAuth attempt, polled by the settings panel. */
  let authState = { status: 'idle', error: null, at: 0 }

  /** The model an explicit config names, if any (beats auto-detection). */
  const explicitModel = () => {
    const wanted = llmConfig().llm || {}
    if (wanted.mode === 'http') return null
    if (!wanted.provider || !wanted.model) return null
    return { provider: wanted.provider, model: wanted.model, via: 'host' }
  }

  // Every model call reports here; tokens are attributed to the paper it served.
  setUsageReporter((entry) => {
    if (!entry?.paperId) return
    const prompt = estimateTokens(entry.promptText)
    const completion = estimateTokens(entry.completionText)
    if (!prompt && !completion) return
    store.addUsage(entry.paperId, { prompt, completion }, entry.kind)
      .catch((err) => ctx?.logger?.warn?.("paper-studio usage", err))
  })

  let initialized = null
  const ready = async () => {
    if (!initialized) {
      initialized = (async () => {
        await store.init()
        appConfig = await store.config()
      })()
    }
    return initialized
  }

  const handle = async function handle(req, res) {
    await ready()
    const url = new URL(req.url || '/', 'http://paper-studio.local')
    const sub = url.pathname.slice('/paper-studio'.length) || '/'
    const method = req.method || 'GET'

    if (!sub.startsWith('/api/')) {
      return serveStatic(req, res, sub)
    }

    const api = sub.slice('/api'.length)

    // ---- library -------------------------------------------------------
    if (api === '/state' && method === 'GET') {
      const [papers, folders, cfg] = await Promise.all([store.listPapers(), store.folders(), store.config()])
      let selection = explicitModel()
      if (!selection) {
        try { selection = await resolveSelection(ctx, llmConfig()) } catch { selection = null }
      }
      return json(res, 200, {
        papers,
        folders,
        config: publicConfig(cfg),
        selection,
        dataDir: store.root,
      })
    }

    if (api === '/import/upload' && method === 'POST') {
      const fileName = decodeURIComponent(req.headers['x-ps-name'] || 'paper.pdf')
      const folderId = req.headers['x-ps-folder'] ? String(req.headers['x-ps-folder']) : null
      const bytes = await readBody(req)
      if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
        throw new HttpError(400, '这不是一个 PDF 文件', 'not-pdf')
      }
      const paper = await createPaper(store, {
        bytes,
        fileName,
        folderId,
        source: 'upload',
        sourceUrl: null,
      })
      return json(res, 200, { paper })
    }

    if (api === '/import/url' && method === 'POST') {
      const body = await readJsonBody(req)
      const raw = String(body.url || '').trim()
      if (!raw) throw new HttpError(400, '请填写链接', 'bad-url')
      const folderId = body.folderId || null
      const arxiv = parseArxiv(raw)
      const target = arxiv ? arxiv.pdfUrl : raw
      if (!/^https?:\/\//i.test(target)) throw new HttpError(400, '只支持 http(s) 链接或 arXiv 编号', 'bad-url')
      const { bytes, finalUrl } = await downloadPdf(target)
      const meta = arxiv ? await fetchArxivMeta(arxiv.id) : null
      const paper = await createPaper(store, {
        bytes,
        fileName: arxiv ? `arXiv-${arxiv.id}.pdf` : guessFileName(finalUrl),
        folderId,
        source: arxiv ? 'arxiv' : 'url',
        sourceUrl: finalUrl,
        arxivId: arxiv?.id ?? null,
        prefill: meta,
      })
      return json(res, 200, { paper })
    }

    // ---- one paper ------------------------------------------------------
    const paperMatch = api.match(/^\/paper\/([a-zA-Z0-9_-]+)(\/[a-z-]+)?$/)
    if (paperMatch) {
      const id = paperMatch[1]
      const leaf = paperMatch[2] || ''
      const paper = await store.getPaper(id)
      if (!paper) throw new HttpError(404, '论文不存在', 'not-found')

      if (leaf === '' && method === 'GET') {
        const [notes, chats, figures, text, zh] = await Promise.all([
          store.notes(id), store.chats(id), store.figures(id), store.text(id), store.translations(id),
        ])
        return json(res, 200, {
          paper,
          notes,
          chats,
          figures,
          hasText: Boolean(text),
          summary: text ? { pages: text.pages?.length ?? 0, paragraphs: text.paragraphs?.length ?? 0, abstract: text.abstract ?? '' } : null,
          translated: Object.keys(zh?.entries ?? {}).length,
          translationModels: [...new Set(Object.values(zh?.entries ?? {}).map((e) => e.model).filter(Boolean))],
          usage: await store.usage(id),
          babeldoc: (() => {
            const paths = outputPaths(store.paperDir(id))
            return { dual: existsSync(paths.dual), mono: existsSync(paths.mono) }
          })(),
          suggestions: suggestQuestions(),
        })
      }

      if (leaf === '/pdf' && method === 'GET') {
        return serveFile(res, store.paperDir(id), 'paper.pdf', { cache: 'private, max-age=300' })
      }

      if (leaf === '/text' && method === 'GET') {
        const text = await store.text(id)
        if (!text) throw new HttpError(404, '这篇论文还没有解析文本', 'no-text')
        return json(res, 200, text)
      }

      if (leaf === '/zh' && method === 'GET') {
        // The name is historical; what it returns is the translation set for the
        // requested target, which defaults to Chinese.
        const target = String(url.searchParams.get('target') || 'zh')
        return json(res, 200, await store.translations(id, target))
      }

      if (leaf === '/index' && method === 'POST') {
        const body = await readJsonBody(req, MAX_TEXT_BYTES)
        const text = sanitizeText(body)
        if (!text.paragraphs.length) throw new HttpError(400, '没有解析到正文段落', 'empty-text')
        await store.saveText(id, text)
        const patch = {
          pages: text.pages.length,
          paragraphs: text.paragraphs.length,
          indexed: true,
          chars: text.paragraphs.reduce((n, p) => n + p.text.length, 0),
        }
        // A title derived from text is only a fallback. It used to replace the
        // file name whenever the two happened to differ by an extension, which
        // is exactly the case for every locally uploaded file — so a file named
        // "YT8521SH-CA_DS_v1.06.pdf" came back labelled with whatever the first
        // page's largest font said. Locally imported papers keep their name.
        const untitled = !paper.title || paper.title === '未命名论文' || paper.title === 'paper'
        if (untitled) {
          const guessed = guessTitleFromText(text.paragraphs.map((p) => p.text).join('\n'))
          if (guessed) patch.title = guessed
        }
        if (text.abstract && !paper.abstract) patch.abstract = text.abstract.slice(0, 1200)
        const updated = await store.patchPaper(id, patch)
        return json(res, 200, { paper: updated })
      }

      if (leaf === '/meta' && method === 'POST') {
        const body = await readJsonBody(req)
        const allowed = ['title', 'authors', 'year', 'venue', 'tags', 'folderId', 'progress']
        const patch = {}
        for (const key of allowed) if (body[key] !== undefined) patch[key] = body[key]
        const updated = await store.patchPaper(id, patch)
        return json(res, 200, { paper: updated })
      }

      if (leaf === '/notes' && method === 'GET') {
        return json(res, 200, { notes: await store.notes(id), updatedAt: paper.noteUpdatedAt ?? null })
      }

      if (leaf === '/notes' && method === 'POST') {
        const body = await readJsonBody(req, 4 * 1024 * 1024)
        await store.saveNotes(id, String(body.markdown ?? ''))
        return json(res, 200, { ok: true, updatedAt: Date.now() })
      }

      if (leaf === '/threads' && method === 'POST') {
        const body = await readJsonBody(req, 8 * 1024 * 1024)
        const data = { version: 1, threads: Array.isArray(body.threads) ? body.threads : [] }
        await store.saveChats(id, data)
        return json(res, 200, { ok: true })
      }

      if (leaf === '/figures' && method === 'GET') {
        return json(res, 200, await store.figures(id))
      }

      if (leaf === '/delete' && method === 'POST') {
        const ok = await store.removePaper(id)
        return json(res, 200, { ok })
      }
    }

    if (method === 'DELETE') {
      const m = api.match(/^\/paper\/([a-zA-Z0-9_-]+)$/)
      if (m) return json(res, 200, { ok: await store.removePaper(m[1]) })
    }

    // ---- translation ----------------------------------------------------
    const trMatch = api.match(/^\/paper\/([a-zA-Z0-9_-]+)\/(translate|translate-selection)$/)
    if (trMatch && method === 'POST') {
      const id = trMatch[1]
      const paper = await store.getPaper(id)
      if (!paper) throw new HttpError(404, '论文不存在', 'not-found')
      const body = await readJsonBody(req, 4 * 1024 * 1024)
      const target = String(body.target || 'zh')
      const text = await store.text(id)
      if (!text && trMatch[2] === 'translate') throw new HttpError(400, '还没有解析文本', 'no-text')
      const stream = ndjson(res)
      const controller = new AbortController()
      res.on('close', () => controller.abort())
      try {
        if (trMatch[2] === 'translate-selection') {
          const src = String(body.text || '').trim()
          if (!src) throw new HttpError(400, '没有选中文本', 'empty')
          let out = ''
          // A selection is often a whole paragraph, and a paragraph can be
          // 400+ Chinese characters — about 900 tokens. The old 480 cap cut
          // long selections off mid-sentence, which then looked like "the
          // translation never finished" rather than like a truncation.
          const budget = Math.min(4000, Math.max(800, Math.ceil(src.length * 2.2)))
          for await (const delta of streamText(ctx, llmConfig(), {
            system: renderPrompt(promptFor(llmConfig(), 'selection'), { target: languageName(target) }),
            messages: [{ role: 'user', content: src }],
            maxTokens: budget,
            signal: controller.signal,
            usage: { paperId: id, kind: 'selection' },
          })) {
            out += delta
            if (!stream.send({ type: 'delta', text: delta })) break
          }
          stream.send({ type: 'done', text: out.trim() })
          return stream.end()
        }
        const zh = await store.translations(id, target)
        const entries = zh.entries || (zh.entries = {})
        zh.target = target
        const all = text.paragraphs
        const wanted = Array.isArray(body.ids) && body.ids.length
          ? all.filter((p) => body.ids.includes(p.i))
          : all
        const style = String(body.style || appConfig?.translateStyle || 'academic')
        // Terminology is shared by every paragraph: build it once, reuse it.
        let glossary = await store.glossary(id).catch(() => null)
        if (!glossary && wanted.length > 25) {
          stream.send({ type: 'phase', text: '正在整理术语表…' })
          glossary = await buildGlossary(ctx, { ...llmConfig(), usage: { paperId: id, kind: 'glossary' } }, {
            title: paper.title,
            paragraphs: text.paragraphs,
            discipline: paper.discipline || appConfig?.discipline || '',
            signal: controller.signal,
          }).catch(() => null)
          if (glossary) await store.saveGlossary(id, glossary).catch(() => {})
        }
        const sectionMap = new Map()
        let currentSection = ''
        for (const p of text.paragraphs) {
          if (p.heading === 'h') currentSection = String(p.text || '').slice(0, 80)
          sectionMap.set(p.i, currentSection)
        }
        const selection = explicitModel() ?? await resolveSelection(ctx, llmConfig()).catch(() => null)
        const modelKey = selection ? selection.provider + '/' + selection.model : 'unknown'
        stream.send({ type: 'start', total: wanted.length, model: modelKey })
        let saved = 0
        for await (const item of translateParagraphs(ctx, { ...llmConfig(), usage: { paperId: id, kind: 'translate' } }, {
          paragraphs: wanted,
          target,
          discipline: paper.discipline || '',
          concurrency: Math.max(1, Math.min(6, Number(body.concurrency) || 3)),
          signal: controller.signal,
          cache: entries,
          modelKey,
          force: Boolean(body.force),
          style,
          glossary: glossary || [],
          sectionOf: (i) => sectionMap.get(i) || '',
        })) {
          if (item.error) {
            stream.send({ type: 'para', i: item.i, error: item.error, done: item.done, total: item.total })
            continue
          }
          const src = all.find((p) => p.i === item.i)?.text ?? ''
          entries[item.i] = { src: hashText(src), text: item.text, at: Date.now(), target, model: modelKey }
          saved++
          stream.send({ type: 'para', i: item.i, text: item.text, done: item.done, total: item.total })
          if (item.done % 12 === 0) await store.saveTranslations(id, zh, target)
        }
        await store.saveTranslations(id, zh, target)
        await store.patchPaper(id, { translatedAt: Date.now(), translatedCount: Object.keys(entries).length })
        stream.send({ type: 'done', saved, total: wanted.length })
        // Fire-and-forget: keep the cloud copy current after a translation run.
        if (appConfig?.sync?.kind) {
          void (async () => {
            try {
              for await (const _event of syncEngine().run()) { /* drain */ }
            } catch (err) {
              ctx?.logger?.warn?.('paper-studio sync after translate', err)
            }
          })()
        }
        return stream.end()
      } catch (err) {
        stream.fail(String(err?.message || err))
        return
      }
    }

    // ---- chat images ----------------------------------------------------
    // Accept a PNG/JPEG/WebP as base64 and hand the bytes to the host's durable
    // attachment store. The chat route then references it by id, so the image
    // survives in the conversation history instead of being an ephemeral blob.
    const shotMatch = api.match(/^\/paper\/([a-zA-Z0-9_-]+)\/chat-image$/)
    if (shotMatch && method === 'POST') {
      const id = shotMatch[1]
      const paper = await store.getPaper(id)
      if (!paper) throw new HttpError(404, '论文不存在', 'not-found')
      const attach = attachments()
      if (!attach?.saveImage) throw new HttpError(501, '这个环境没有挂载图片存储，无法上传图片', 'no-attachments')
      // 12 MB of base64 is ~9 MB of bytes: enough for a retina page crop, small
      // enough that the body parser cannot be used as a memory amplifier.
      const body = await readJsonBody(req, 12 * 1024 * 1024)
      const dataUrl = String(body.dataUrl || '')
      const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
      if (!m) throw new HttpError(400, '只支持 PNG / JPEG / WebP 的 data URL', 'bad-image')
      let bytes
      try { bytes = Buffer.from(m[2], 'base64') } catch { throw new HttpError(400, '图片数据不是合法 base64', 'bad-image') }
      if (!bytes.length) throw new HttpError(400, '图片是空的', 'bad-image')
      let ref
      try {
        ref = await attach.saveImage({ data: bytes, mediaType: m[1], name: String(body.name || 'selection.png').slice(0, 120) })
      } catch (err) {
        // Surface the store's own limit message: "too many pixels" and "too
        // large" are actionable, a generic 500 is not.
        throw new HttpError(400, String(err?.message || err), 'image-rejected')
      }
      return json(res, 200, {
        ok: true,
        image: {
          attachmentId: ref.attachmentId,
          mediaType: ref.mediaType,
          bytes: ref.bytes,
          width: ref.width,
          height: ref.height,
          ...(ref.name === undefined ? {} : { name: ref.name }),
        },
      })
    }

    // ---- chat -----------------------------------------------------------
    const chatMatch = api.match(/^\/paper\/([a-zA-Z0-9_-]+)\/chat$/)
    if (chatMatch && method === 'POST') {
      const id = chatMatch[1]
      const paper = await store.getPaper(id)
      if (!paper) throw new HttpError(404, '论文不存在', 'not-found')
      const body = await readJsonBody(req, 4 * 1024 * 1024)
      const question = String(body.question || '').trim()
      if (!question) throw new HttpError(400, '问题为空', 'empty')
      const text = await store.text(id)
      if (!text) throw new HttpError(400, '还没有解析文本，无法检索', 'no-text')
      // Images ride along as attachment references. The llm gateway projects
      // them to bytes for a vision model and to placeholder text for a text-only
      // one, so a stale model pick degrades instead of erroring.
      const images = (Array.isArray(body.images) ? body.images : [])
        .map((img) => ({
          type: 'image',
          attachment: {
            attachmentId: String(img?.attachmentId || ''),
            mediaType: String(img?.mediaType || 'image/png'),
            bytes: Number(img?.bytes) || 0,
            width: Number(img?.width) || 0,
            height: Number(img?.height) || 0,
            ...(img?.name === undefined ? {} : { name: String(img.name).slice(0, 120) }),
          },
        }))
        .filter((img) => img.attachment.attachmentId)
      const request = buildChatRequest({
        meta: paper,
        paragraphs: text.paragraphs,
        question,
        history: Array.isArray(body.history) ? body.history : [],
        mode: String(body.mode || 'auto'),
        selection: String(body.selection || ''),
        imageCount: images.length,
        config: llmConfig(),
      })
      const stream = ndjson(res)
      const controller = new AbortController()
      // A closed socket means the reader went away; a *finished* response also
      // fires close on some hosts, so only abort while we are still streaming.
      let finished = false
      res.on('close', () => { if (!finished) controller.abort() })
      let answer = ''
      try {
        // A chat-scoped model override. Never invent a provider here: falling
        // back to a hardcoded one billed the wrong account whenever the browser
        // sent only a model id. Without a provider we simply let the gateway
        // resolve the host's own current selection.
        const provider = String(body.provider || '').trim()
        const modelId = String(body.model || '').trim()
        const override = provider && modelId
          ? {
            provider,
            model: modelId,
            via: provider === 'custom-http' ? 'http' : 'host',
          }
          : null
        const messages = images.length
          ? request.messages.map((msg, i) => (i === request.messages.length - 1 && msg.role === 'user'
            ? { role: msg.role, content: [{ type: 'text', text: String(msg.content) }, ...images] }
            : msg))
          : request.messages
        // A reasoning model decides how much of the budget to spend thinking
        // before it writes anything. The old hard 3000-token cap was consumed by
        // thinking on longer prompts, the stream reached `max-tokens` with no
        // text, and the chat bubble stayed empty with no explanation. In host
        // mode no cap is sent, so the model's own default (the same one dsh's
        // own chat uses) applies; a direct HTTP endpoint still gets a cap.
        const cfgNow = llmConfig()
        const chatMaxTokens = cfgNow?.llm?.mode === 'http' ? 4096 : undefined
        for await (const delta of streamText(ctx, cfgNow, {
          system: request.system,
          messages,
          signal: controller.signal,
          ...(chatMaxTokens ? { maxTokens: chatMaxTokens } : {}),
          usage: { paperId: id, kind: 'chat' },
        }, override)) {
          answer += delta
          if (!stream.send({ type: 'delta', text: delta })) break
        }
        // A provider that returns nothing without erroring must still say so;
        // otherwise the assistant bubble is blank and the user cannot tell a
        // silent failure from a stopped one.
        if (!answer.trim()) {
          stream.fail('模型没有返回任何内容。再问一次，或换个模型试试。')
          return
        }
        stream.send({
          type: 'done',
          answer,
          citations: request.excerpts.map((p) => ({ page: p.page, i: p.i, heading: p.heading ?? '' })),
        })
        finished = true
        return stream.end()
      } catch (err) {
        stream.fail(String(err?.message || err))
        return
      }
    }

    // ---- figures --------------------------------------------------------
    const figMatch = api.match(/^\/paper\/([a-zA-Z0-9_-]+)\/figure$/)
    if (figMatch && method === 'POST') {
      const id = figMatch[1]
      const paper = await store.getPaper(id)
      if (!paper) throw new HttpError(404, '论文不存在', 'not-found')
      const body = await readJsonBody(req)
      const text = await store.text(id)
      if (!text) throw new HttpError(400, '还没有解析文本，无法生成框架图', 'no-text')
      const kind = ['framework', 'concept', 'compare'].includes(body.kind) ? body.kind : 'framework'
      const spec = await generateFigure(ctx, llmConfig(), {
        kind, meta: paper, text, note: String(body.note || ''),
      })
      const figures = await store.figures(id)
      spec.id = randomUUID().slice(0, 8)
      figures.items = [spec, ...(figures.items || [])].slice(0, 24)
      await store.saveFigures(id, figures)
      await store.patchPaper(id, { figureAt: Date.now() })
      return json(res, 200, { figure: spec })
    }

    // ---- discovery -----------------------------------------------------
    if (api === '/discover' && method === 'GET') {
      const paperId = url.searchParams.get('paperId')
      const force = url.searchParams.get('force') === '1'
      const paper = paperId ? await store.getPaper(paperId) : null
      const data = await recommender.discover(paper, { force })
      const library = (await store.listPapers()).map((p) => ({ id: p.id, title: p.title, arxivId: p.arxivId }))
      return json(res, 200, { ...data, library })
    }

    // ---- sync ----------------------------------------------------------
    if (api === '/sync/status' && method === 'GET') {
      const status = await syncEngine().status()
      return json(res, 200, {
        ...status,
        config: publicSyncConfig(appConfig?.sync),
        auth: authState,
        redirectUri: `http://127.0.0.1:${CALLBACK_PORT}${CALLBACK_PATH}`,
      })
    }

    // Local Baidu Netdisk folder: the desktop client keeps it in sync, so we
    // only have to write into it.
    if (api === '/sync/baidu-local' && method === 'GET') {
      const dirs = (await detectBaiduLocal()).map((dir) => ({ ...dir, target: targetPathFor(dir.path) }))
      const current = appConfig?.sync?.kind === 'folder' ? appConfig.sync.target?.root || null : null
      return json(res, 200, { dirs, current })
    }

    if (api === '/sync/config' && method === 'POST') {
      const body = await readJsonBody(req)
      const prev = appConfig?.sync || {}
      const prevTarget = prev.target || {}
      const incoming = body.target && typeof body.target === 'object' ? body.target : {}
      const target = { ...prevTarget, ...incoming }
      // Blank secret fields mean "keep the stored one" rather than "clear it".
      for (const key of ['clientSecret', 'password', 'appSecret']) {
        if (!incoming[key]) {
          if (prevTarget[key]) target[key] = prevTarget[key]
          else delete target[key]
        }
      }
      if (target.refreshToken === '' || target.refreshToken === undefined) {
        if (prevTarget.refreshToken) target.refreshToken = prevTarget.refreshToken
        else delete target.refreshToken
      }
      const kind = body.kind ?? prev.kind ?? null
      if (kind !== prev.kind) delete target.refreshToken
      // A new destination starts from scratch: the old snapshot describes a
      // different cloud, so keeping it would suppress the first full upload.
      const moved = kind !== prev.kind
        || (target.root || '') !== (prevTarget.root || '')
        || (target.baseUrl || '') !== (prevTarget.baseUrl || '')
        || (target.rootDir || '') !== (prevTarget.rootDir || '')
      if (moved) {
        await rm(join(store.root, '.sync', 'state.json'), { force: true }).catch(() => {})
      }
      const sync = { kind, includePdf: body.includePdf === undefined ? Boolean(prev.includePdf) : Boolean(body.includePdf), target }
      appConfig = { ...appConfig, sync }
      await store.saveConfig({ sync })
      authState = { status: 'idle', error: null, at: Date.now() }
      return json(res, 200, { config: publicSyncConfig(sync) })
    }

    if (api === '/sync/test' && method === 'POST') {
      try {
        const provider = syncEngine().provider()
        const detail = await provider.test()
        return json(res, 200, { ok: true, detail })
      } catch (err) {
        return json(res, 200, { ok: false, detail: String(err?.message || err) })
      }
    }

    if (api === '/sync/connect' && method === 'POST') {
      const body = await readJsonBody(req)
      const kind = body.kind || appConfig?.sync?.kind
      const target = { ...(appConfig?.sync?.target || {}), ...(body.target || {}) }
      if (kind === 'gdrive' && (!target.clientId || !target.clientSecret)) {
        throw new HttpError(400, '请先填写 Google 的 Client ID 与 Client Secret', 'need-credentials')
      }
      if (kind === 'baidu' && (!target.appKey || !target.appSecret)) {
        throw new HttpError(400, '请先填写百度开放平台的 AppKey 与 SecretKey', 'need-credentials')
      }
      if (!['gdrive', 'baidu'].includes(kind)) throw new HttpError(400, '这个同步目标不需要网页授权', 'no-oauth')
      const flow = await startAuthorization({
        provider: kind,
        buildUrl: ({ redirectUri, state }) => (kind === 'gdrive'
          ? googleAuthorizeUrl({ clientId: target.clientId, redirectUri, state })
          : baiduAuthorizeUrl({ appKey: target.appKey, redirectUri, state })),
      })
      authState = { status: 'pending', error: null, at: Date.now(), kind }
      flow.wait().then(async ({ code, redirectUri }) => {
        try {
          const tokens = kind === 'gdrive'
            ? await googleExchange({ code, clientId: target.clientId, clientSecret: target.clientSecret, redirectUri })
            : await baiduExchange({ code, appKey: target.appKey, appSecret: target.appSecret, redirectUri })
          const sync = {
            kind,
            includePdf: Boolean(appConfig?.sync?.includePdf),
            target: { ...target, ...tokens },
          }
          appConfig = { ...appConfig, sync }
          await store.saveConfig({ sync })
          authState = { status: 'done', error: null, at: Date.now(), kind }
        } catch (err) {
          authState = { status: 'error', error: String(err?.message || err), at: Date.now(), kind }
        }
      }).catch((err) => {
        authState = { status: 'error', error: String(err?.message || err), at: Date.now(), kind }
      })
      return json(res, 200, { url: flow.url, redirectUri: flow.redirectUri })
    }

    if (api === '/sync/run' && method === 'POST') {
      const stream = ndjson(res)
      try {
        for await (const event of syncEngine().run()) {
          if (!stream.send(event)) break
        }
        return stream.end()
      } catch (err) {
        stream.fail(String(err?.message || err))
        return
      }
    }

    // ---- meta: folders & config ----------------------------------------
    if (api === '/folders' && method === 'POST') {
      const body = await readJsonBody(req)
      const parentId = body.parentId ? String(body.parentId) : null
      return json(res, 200, { folder: await store.addFolder(body.name, parentId) })
    }
    const folderMatch = api.match(/^\/folders\/([a-zA-Z0-9_-]+)$/)
    if (folderMatch) {
      if (method === 'POST') {
        const body = await readJsonBody(req)
        // A POST with `parentId` (and no name) moves the folder; with `name` it
        // renames. Keeping both on one route matches how the rail uses it.
        if (body.parentId !== undefined && body.name === undefined) {
          const moved = await store.moveFolder(folderMatch[1], body.parentId ? String(body.parentId) : null)
          if (!moved) throw new HttpError(400, '不能把专题移动到它自己的子级里', 'folder-cycle')
          return json(res, 200, { folder: moved })
        }
        return json(res, 200, { folder: await store.renameFolder(folderMatch[1], body.name) })
      }
      if (method === 'DELETE') return json(res, 200, { ok: await store.removeFolder(folderMatch[1]) })
    }

    if (api === '/config' && method === 'POST') {
      const body = await readJsonBody(req)
      const patch = {}
      if (body.llm && typeof body.llm === 'object') {
        // Merge onto the stored value instead of rebuilding it. The model
        // picker only sends { provider, model }; rebuilding forced mode back to
        // 'auto' and silently undid a user's "API Key 直连" choice. saveConfig
        // is a shallow merge, so this key has to carry its full value.
        const next = { ...(appConfig?.llm ?? {}) }
        if (body.llm.mode !== undefined) {
          // Two sources now: the DSH account, or a third-party endpoint. Stored
          // configs may still say 'auto' from an older version, which meant
          // "host first, fall back to the direct key" — that fallback lives in
          // streamRaw and is not a user choice, so 'auto' collapses into 'host'.
          next.mode = body.llm.mode === 'http' ? 'http' : 'host'
        }
        for (const key of ['provider', 'model']) {
          if (body.llm[key] === undefined) continue
          const value = String(body.llm[key] || '').trim()
          // An explicit empty string clears the pin, which is how the picker
          // hands control back to DSH's own model selector.
          if (value) next[key] = value
          else delete next[key]
        }
        patch.llm = next
      }
      if (body.http && typeof body.http === 'object') {
        patch.http = {
          baseUrl: String(body.http.baseUrl || '').trim() || undefined,
          apiKey: String(body.http.apiKey || '').trim() || undefined,
          model: String(body.http.model || '').trim() || undefined,
        }
      }
      if (body.targetLang !== undefined) {
        // Only the codes the prompt builder can render; anything else keeps zh.
        patch.targetLang = Object.keys(LANG_CODES).includes(String(body.targetLang)) ? String(body.targetLang) : 'zh'
      }
      if (body.translateStyle !== undefined) {
        patch.translateStyle = ['academic', 'plain', 'concise'].includes(body.translateStyle) ? body.translateStyle : 'academic'
      }
      if (body.selectionTranslate !== undefined) {
        // 'button' = select first, translate only after an explicit click, so a
        // stray drag never spends tokens. 'auto' keeps the old behaviour.
        patch.selectionTranslate = body.selectionTranslate === 'auto' ? 'auto' : 'button'
      }
      if (body.discipline !== undefined) patch.discipline = String(body.discipline).slice(0, 40)
      if (body.historyTurns !== undefined) {
        const n = Number(body.historyTurns)
        patch.historyTurns = Number.isFinite(n) ? Math.max(8, Math.min(64, Math.round(n))) : 16
      }
      const prompts = pickPrompts(body.prompts)
      if (prompts) patch.prompts = { ...(appConfig?.prompts || {}), ...prompts }
      const saved = await store.saveConfig(patch)
      appConfig = saved
      resetSelection()
      return json(res, 200, { config: publicConfig(saved), selection: explicitModel() ?? await resolveSelection(ctx, llmConfig()) })
    }

    // Move the key over from the older paper-reading plugin, so a user who
    // already paid for translations does not have to find it again.
    if (api === '/import-key' && method === 'POST') {
      const candidates = [
        join(homedir(), '.dsh', '.dsh-paper-reader', 'translate.json'),
        join(homedir(), '.dsh-paper-reader', 'translate.json'),
      ]
      for (const file of candidates) {
        const data = await readJson(file, null).catch(() => null)
        if (!data) continue
        const apiKey = String(data.apiKey || data.key || '').trim()
        if (!apiKey) continue
        const http = {
          baseUrl: String(data.baseUrl || 'https://api.deepseek.com/v1').replace(/\/+$/, ''),
          model: String(data.model || 'deepseek-chat'),
          apiKey,
        }
        const saved = await store.saveConfig({ http, llm: { mode: 'auto' } })
        appConfig = saved
        resetSelection()
        return json(res, 200, {
          ok: true,
          source: file,
          http: { baseUrl: http.baseUrl, model: http.model, hasKey: true },
          selection: await resolveSelection(ctx, llmConfig()),
        })
      }
      throw new HttpError(404, '没有找到论文伴读的 translate.json（也可以手动填 Key）', 'no-key')
    }

    const usageMatch = api.match(/^\/paper\/([a-zA-Z0-9_-]+)\/usage$/)
    if (usageMatch && method === 'GET') {
      const usage = await store.usage(usageMatch[1])
      return json(res, 200, { usage, total: formatTokens((usage?.prompt || 0) + (usage?.completion || 0)) })
    }

    if (api === '/models' && method === 'GET') {
      const items = await listAvailableModels(ctx, llmConfig())
      let current = null
      const configured = explicitModel()
      if (configured) current = configured.provider + '/' + configured.model
      else {
        try {
          const selection = await resolveSelection(ctx, llmConfig())
          if (selection) current = selection.provider + '/' + selection.model
        } catch { /* no selection */ }
      }
      return json(res, 200, { items, current })
    }

    if (api === '/babeldoc' && method === 'GET') {
      const paperId = url.searchParams.get('paperId')
      const paper = paperId ? await store.getPaper(paperId) : null
      const status = await babeldocStatus(paper ? store.paperDir(paper.id) : join(store.root, 'papers', 'none'))
      const http = llmConfig().http || {}
      const apiKey = http.apiKey || process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY || ''
      return json(res, 200, {
        ...status,
        ready: Boolean(apiKey),
        endpoint: http.baseUrl || 'https://api.deepseek.com/v1',
        model: http.model || 'deepseek-chat',
      })
    }

    const bbRun = api.match(/^\/paper\/([a-zA-Z0-9_-]+)\/babeldoc$/)
    if (bbRun && method === 'POST') {
      const paper = await store.getPaper(bbRun[1])
      if (!paper) throw new HttpError(404, '论文不存在', 'not-found')
      const pdf = join(store.paperDir(paper.id), 'paper.pdf')
      const http = llmConfig().http || {}
      const apiKey = http.apiKey || process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY || ''
      const body = await readJsonBody(req).catch(() => ({}))
      const stream = ndjson(res)
      const controller = new AbortController()
      res.on('close', () => controller.abort())
      try {
        for await (const event of runBabeldoc({
          paperDir: store.paperDir(paper.id),
          sourcePdf: pdf,
          endpoint: body.endpoint || http.baseUrl || 'https://api.deepseek.com/v1',
          model: body.model || http.model || 'deepseek-chat',
          apiKey,
          signal: controller.signal,
        })) {
          if (!stream.send(event)) break
        }
        if (stream.closed) {
          stream.end()
          return
        }
        const paths = outputPaths(store.paperDir(paper.id))
        await store.patchPaper(paper.id, { babeldocAt: Date.now() })
        stream.send({ type: 'ready', dual: paths.dual, mono: paths.mono })
        return stream.end()
      } catch (err) {
        stream.fail(String(err?.message || err))
        return
      }
    }

    const bbFile = api.match(/^\/paper\/([a-zA-Z0-9_-]+)\/babeldoc\/(dual|mono)$/)
    if (bbFile && method === 'GET') {
      const paper = await store.getPaper(bbFile[1])
      if (!paper) throw new HttpError(404, '论文不存在', 'not-found')
      const paths = outputPaths(store.paperDir(paper.id))
      const target = bbFile[2] === 'dual' ? 'paper.dual.pdf' : 'paper.zh.pdf'
      return serveFile(res, paths.dir, target, { cache: 'private, max-age=300' })
    }

    if (api === '/ping' && method === 'GET') {
      let selection = null
      let error = null
      try { selection = await resolveSelection(ctx, llmConfig()) } catch (err) { error = String(err?.message || err) }
      return json(res, 200, { ok: !error, selection, error })
    }

    throw new HttpError(404, `未知接口 ${sub}`, 'unknown-route')
  }

  async function serveStatic(req, res, sub) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method not allowed')
    const rel = sub === '/' || sub === '' ? 'index.html' : sub.replace(/^\/+/, '')
    return serveFile(res, WEB_ROOT, rel, { cache: rel === 'index.html' ? 'no-cache' : 'public, max-age=600' })
  }

  // One place turns HttpError into a status code; without it a bad URL or a
  // missing paper would surface as an opaque 500.
  return async function dispatched(req, res) {
    try {
      return await handle(req, res)
    } catch (err) {
      if (res.headersSent) {
        try { res.end() } catch { /* already gone */ }
        return
      }
      const status = err instanceof HttpError ? err.status : 500
      if (status >= 500) console.error('[paper-studio]', err)
      json(res, status, { error: String(err?.message || err), code: err?.code || 'error' })
    }
  }
}

function publicConfig(cfg) {
  return {
    version: PLUGIN_VERSION,
    discipline: cfg?.discipline || '',
    translateStyle: cfg?.translateStyle || 'academic',
    targetLang: cfg?.targetLang || 'zh',
    // The choices the settings panel offers, with their labels.
    targetLangChoices: LANG_CODES,
    historyTurns: Number.isFinite(cfg?.historyTurns) ? cfg.historyTurns : 16,
    // What the settings editor shows: the user's text (empty when they have not
    // customised it) plus the built-in default so "恢复默认" needs no request.
    prompts: { ...(cfg?.prompts || {}) },
    promptDefaults: DEFAULT_PROMPTS,
    promptLabels: PROMPT_LABELS,
    // Default is 'button': selecting text must not cost money by itself.
    // Installs that predate this key inherit that default.
    selectionTranslate: cfg?.selectionTranslate === 'auto' ? 'auto' : 'button',
    // 'auto' is not offered any more; an old config that still carries it is
    // reported as 'host', which is what it effectively did.
    llm: { ...(cfg?.llm || {}), mode: cfg?.llm?.mode === 'http' ? 'http' : 'host' },
    http: {
      baseUrl: cfg?.http?.baseUrl || '',
      model: cfg?.http?.model || '',
      hasKey: Boolean(cfg?.http?.apiKey || process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY),
      fromEnv: Boolean(!cfg?.http?.apiKey && (process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY)),
    },
    sync: publicSyncConfig(cfg?.sync),
  }
}

/** Everything the settings panel needs, with every secret stripped. */
function publicSyncConfig(sync) {
  const target = sync?.target || {}
  return {
    kind: sync?.kind || null,
    includePdf: Boolean(sync?.includePdf),
    target: {
      root: target.root || '',
      baseUrl: target.baseUrl || '',
      username: target.username || '',
      clientId: target.clientId || '',
      folderName: target.folderName || 'DSH Paper Studio',
      appKey: target.appKey || '',
      rootDir: target.rootDir || '',
    },
    secrets: {
      webdav: Boolean(target.password),
      gdrive: Boolean(target.clientSecret),
      baidu: Boolean(target.appSecret),
    },
    connected: Boolean(target.refreshToken),
  }
}

function guessFileName(url) {
  try {
    const u = new URL(url)
    const last = u.pathname.split('/').filter(Boolean).pop() || 'paper.pdf'
    return /\.pdf$/i.test(last) ? decodeURIComponent(last) : `${decodeURIComponent(last)}.pdf`
  } catch {
    return 'paper.pdf'
  }
}

async function createPaper(store, { bytes, fileName, folderId, source, sourceUrl, arxivId, prefill }) {
  const id = newId()
  await ensureDir(store.paperDir(id))
  await store.importBytes(id, bytes)
  const size = bytes.length
  const meta = {
    id,
    title: prefill?.title || paperTitle(fileName),
    fileName,
    authors: Array.isArray(prefill?.authors) && prefill.authors.length
      ? prefill.authors.slice(0, 24)
      : guessAuthors(fileName),
    year: prefill?.year ?? null,
    venue: '',
    arxivId: arxivId ?? null,
    source,
    sourceUrl: sourceUrl ?? null,
    folderId: folderId ?? null,
    tags: [],
    abstract: prefill?.abstract ? String(prefill.abstract).slice(0, 1600) : '',
    sizeBytes: size,
    pages: 0,
    paragraphs: 0,
    indexed: false,
    progress: 0,
    addedAt: Date.now(),
    updatedAt: Date.now(),
  }
  await writeJson(join(store.paperDir(id), 'meta.json'), meta)
  await store.upsertPaper(meta)
  return meta
}

function paperTitle(fileName) {
  // Keep the file name as the user typed it. Underscores used to be rewritten
  // to spaces, which made the library card disagree with the file on disk and
  // with every other place the name appears.
  return String(fileName || 'paper.pdf')
    .replace(/\.pdf$/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 200) || '未命名论文'
}

function guessAuthors(fileName) {
  const base = String(fileName || '').replace(/\.pdf$/i, '')
  const m = base.match(/^([A-Z][a-zA-Z.\-']+(?:\s+(?:and|&)\s+[A-Z][a-zA-Z.\-']+)*)/)
  return m ? m[1].split(/\s+(?:and|&)\s+/).slice(0, 6) : []
}

/** Keep only the fields the reader needs, and bound their sizes. */
function sanitizeText(body) {
  const pages = Array.isArray(body?.pages) ? body.pages : []
  const paragraphs = Array.isArray(body?.paragraphs) ? body.paragraphs : []
  const clean = []
  let i = 0
  for (const p of paragraphs) {
    const text = String(p?.text ?? '').replace(/\u0000/g, '').trim()
    if (text.length < 2) continue
    const box = {}
    for (const key of ['x', 'y', 'w', 'h', 'size']) {
      const value = Number(p?.[key])
      if (Number.isFinite(value)) box[key] = Math.round(value * 10) / 10
    }
    clean.push({
      i: i++,
      page: Number(p?.page) || 1,
      text: text.slice(0, 8000),
      heading: p?.heading ? String(p.heading).slice(0, 160) : '',
      ...box,
    })
  }
  return {
    version: 1,
    pages: pages.map((p) => ({ page: Number(p?.page) || 1, chars: Number(p?.chars) || 0, w: Number(p?.w) || 0, h: Number(p?.h) || 0 })),
    paragraphs: clean,
    abstract: String(body?.abstract ?? '').slice(0, 2000),
    sections: Array.isArray(body?.sections)
      ? body.sections.slice(0, 60).map((s) => ({ title: String(s?.title ?? '').slice(0, 160), page: Number(s?.page) || 1 }))
      : [],
    extractedAt: Date.now(),
  }
}
