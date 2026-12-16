/* Paper Studio — reader application.
 *
 * Vanilla ES module on purpose: the desk is DOM- and canvas-heavy (PDF pages,
 * text layers, SVG figures) and lives in its own document, so a framework would
 * add weight without buying anything. Sections:
 *   1. helpers            6. reader rendering
 *   2. api                7. PDF extraction + canvas view
 *   3. state              8. translation
 *   4. library            9. chat / notes / figures
 *   5. import            10. boot
 */

import { dropTitleEcho, extractDocument } from './extract.js'

// ── 1. helpers ────────────────────────────────────────────────────────────

const $ = (sel, root = document) => root.querySelector(sel)
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)]

const esc = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;')

function debounce(fn, wait) {
  let timer
  const wrapped = (...args) => {
    clearTimeout(timer)
    timer = setTimeout(() => fn(...args), wait)
  }
  wrapped.flush = (...args) => { clearTimeout(timer); fn(...args) }
  return wrapped
}

function fmtBytes(n) {
  if (!n) return ''
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

function fmtDate(ts) {
  if (!ts) return ''
  const d = new Date(ts)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function timeAgo(ts) {
  if (!ts) return ''
  const diff = Date.now() - ts
  const min = Math.round(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hr = Math.round(min / 60)
  if (hr < 24) return `${hr} 小时前`
  return fmtDate(ts)
}

let toastTimer
function toast(message, kind = '') {
  const node = $('#toast')
  node.textContent = message
  node.className = `toast ${kind}`
  node.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { node.hidden = true }, kind === 'error' ? 5200 : 2600)
}

function progress(label) {
  const bar = $('#progress')
  if (label === null) { bar.hidden = true; return }
  bar.hidden = false
  $('span', bar).textContent = label
}

function setProgress(ratio) {
  $('#progress i').style.width = `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`
}

const STORE = {
  get(key, fallback) {
    try { const raw = localStorage.getItem(`paperstudio.${key}`); return raw === null ? fallback : JSON.parse(raw) } catch { return fallback }
  },
  set(key, value) {
    try { localStorage.setItem(`paperstudio.${key}`, JSON.stringify(value)) } catch { /* private mode */ }
  },
}

/** Minimal Markdown: exactly what a reading companion emits, nothing more. */
function renderMarkdown(src) {
  const lines = String(src || '').replace(/\r\n/g, '\n').split('\n')
  let html = ''
  let list = null
  let inCode = false
  let code = []
  const math = []
  const stashMath = (raw) => String(raw ?? '').replace(
    /\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$|\\\(([\s\S]+?)\\\)/g,
    (match, block, inlineTex, parenTex) => {
      const tex = (block ?? inlineTex ?? parenTex ?? '').trim()
      if (!tex) return match
      let rendered
      try {
        rendered = window.katex
          ? window.katex.renderToString(tex, { displayMode: Boolean(block), throwOnError: false, strict: false })
          : esc(tex)
      } catch { rendered = esc(tex) }
      math.push(rendered)
      return '\u0000' + (math.length - 1) + '\u0000'
    },
  )
  const unstash = (text) => text.replace(/\u0000(\d+)\u0000/g, (_, i) => math[Number(i)] ?? '')
  const inline = (text) => unstash(esc(stashMath(text))
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>'))
  const closeList = () => { if (list) { html += `</${list}>`; list = null } }
  for (const line of lines) {
    if (/^```/.test(line)) {
      if (inCode) { html += `<pre><code>${esc(code.join('\n'))}</code></pre>`; code = []; inCode = false }
      else { closeList(); inCode = true }
      continue
    }
    if (inCode) { code.push(line); continue }
    if (!line.trim()) { closeList(); continue }
    const heading = line.match(/^(#{1,4})\s+(.*)$/)
    if (heading) { closeList(); html += `<h4>${inline(heading[2])}</h4>`; continue }
    const ul = line.match(/^\s*[-*•]\s+(.*)$/)
    if (ul) {
      if (list !== 'ul') { closeList(); list = 'ul'; html += '<ul>' }
      html += `<li>${inline(ul[1])}</li>`
      continue
    }
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/)
    if (ol) {
      if (list !== 'ol') { closeList(); list = 'ol'; html += '<ol>' }
      html += `<li>${inline(ol[1])}</li>`
      continue
    }
    const quote = line.match(/^>\s?(.*)$/)
    if (quote) { closeList(); html += `<blockquote>${inline(quote[1])}</blockquote>`; continue }
    closeList()
    html += `<p>${inline(line)}</p>`
  }
  if (inCode) html += `<pre><code>${esc(code.join('\n'))}</code></pre>`
  closeList()
  return html
}

/** Turn [p.12] into a clickable page chip (after escaping). */
function linkCitations(html) {
  return html.replace(/\[p\.?\s?(\d{1,4})\]/g, '<button class="cite" data-page="$1">第 $1 页</button>')
}

// ── 2. api ────────────────────────────────────────────────────────────────

async function api(path, options = {}) {
  const res = await fetch(`./api${path}`, {
    headers: options.body && !(options.body instanceof Blob) ? { 'content-type': 'application/json' } : undefined,
    ...options,
  })
  if (!res.ok) {
    let detail = ''
    try { detail = (await res.json()).error } catch { detail = await res.text().catch(() => '') }
    throw new Error(detail || `请求失败 (${res.status})`)
  }
  return res.json()
}

/** POST and consume an NDJSON response line by line. */
async function streamApi(path, body, onEvent, signal) {
  const res = await fetch(`./api${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) {
    let detail = ''
    try { detail = (await res.json()).error } catch { detail = await res.text().catch(() => '') }
    throw new Error(detail || `请求失败 (${res.status})`)
  }
  if (!res.body) throw new Error('浏览器不支持流式读取')
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let event
      try { event = JSON.parse(line) } catch { continue }
      if (event.type === 'error') throw new Error(event.message || '生成失败')
      onEvent(event)
    }
  }
}

// ── 3. state ──────────────────────────────────────────────────────────────

const state = {
  papers: [],
  folders: [],
  config: {},
  selection: null,
  dataDir: '',
  activeId: null,
  paper: null,
  text: null,
  translations: {},
  notes: '',
  threads: [],
  figures: [],
  mode: STORE.get('mode', 'dual'),
  tab: STORE.get('tab', 'chat'),
  view: 'pdf',
  query: '',
  collapsed: STORE.get('collapsedFolders', []),
  railHidden: STORE.get('railHidden', false),
  messages: [],
  busy: { translate: false, chat: false, figure: false, import: false },
  selectionText: '',
  // Images staged for the next chat message (durable refs + local preview URLs).
  chatShots: [],
  // The passage the next question is about, shown above the composer.
  chatQuote: '',
  // The paper whose title is being edited in place, if any.
  renamingId: null,
  discover: { loading: false, loaded: false, related: [], trending: [], at: 0, error: null },
  pdf: { zoom: STORE.get('pdfZoom', 1), fit: 1, pages: [] },
  translate: { controller: null, done: 0, total: 0 },
  models: [],
  pdfVariant: 'source',
  babeldoc: null,
  babeldocBusy: false,
  chatModel: STORE.get('chatModel', null),
  sync: { kind: 'folder', config: null, running: false },
}

/** True when the stored译文 came from a different model than the current one. */
function needsRetranslate() {
  const used = state.translationModels || state.paper?.translationModels || []
  if (!used.length) return false
  const current = state.selectionLabel
  return Boolean(current) && !used.includes(current)
}

async function loadChatModels() {
  try {
    const data = await api('/models')
    state.models = data.items || []
    // The server's `current` is the authority (it already prefers an explicit
    // pin). localStorage is only a hint: trusting it first let a stale value
    // make the picker disagree with what the plugin was actually calling.
    const known = data.current && state.models.some((m) => m.provider + '/' + m.model === data.current)
    if (known) state.chatModel = data.current
    else if (!state.chatModel || !state.models.some((m) => m.provider + '/' + m.model === state.chatModel)) {
      state.chatModel = data.current || (state.models[0] ? state.models[0].provider + '/' + state.models[0].model : null)
    }
    renderChatModels()
  } catch { /* the picker simply stays empty */ }
}

/** The chat model picker.
 *
 * Closed: only the model name ("DeepSeek-V4.1-Flash"), because the row has 6px
 * of slack and a full "provider / model" string clipped the send button out of
 * the box. Open: grouped by provider with the name DSH uses, the way its own
 * model menu reads. The provider is never lost — it is the group header one
 * click away and the trigger's tooltip.
 */
function renderChatModels() {
  const trigger = $('#model-trigger')
  const label = $('#model-trigger-label')
  if (!trigger || !label) return
  if (!state.models.length) {
    label.textContent = '默认模型'
    trigger.disabled = true
    trigger.title = '还没有可用的模型'
    return
  }
  trigger.disabled = false
  const current = state.chatModel || ''
  const picked = state.models.find((m) => (m.provider + '/' + m.model) === current) || state.models[0]
  // Vendor label when the provider publishes one, wire id otherwise.
  label.textContent = picked.name || picked.model.split('/').pop()
  trigger.title = (picked.providerName || picked.provider) + ' / ' + (picked.name || picked.model)
  renderChatModelMenu()
}

function renderChatModelMenu() {
  const menu = $('#model-menu')
  if (!menu) return
  const current = state.chatModel || ''
  const pinned = modelIsPinned()
  const groups = new Map()
  for (const m of state.models) {
    const key = m.providerName || m.provider || '其他'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(m)
  }
  menu.innerHTML = [...groups.entries()].map(([name, list]) => `
    <div class="model-group">
      <div class="model-group-name">${esc(name)}</div>
      ${list.map((m) => {
        const value = m.provider + '/' + m.model
        const on = value === current
        return `<button type="button" role="menuitem" class="model-item${on ? ' on' : ''}" data-model="${esc(value)}">
          <span>${esc(m.name || m.model.split('/').pop())}</span>
          ${on ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7"/></svg>' : ''}
        </button>`
      }).join('')}
    </div>`).join('') + `
    <div class="model-group model-follow">
      <button type="button" role="menuitem" class="model-item${pinned ? '' : ' on'}" data-model="" data-follow="1">
        <span>跟随 DSH 的模型选择</span>
        ${pinned ? '' : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7"/></svg>'}
      </button>
    </div>`
}

/** True when this plugin pins its own model instead of following DSH's picker.
    Pinning matters because chat and the 划词/全文 translation must not spend
    different accounts — that is exactly how a selection translation ended up on
    a rate-limited channel while the chat answered fine. */
function modelIsPinned() {
  const llm = state.config?.llm || {}
  return Boolean(llm.provider && llm.model) && llm.mode !== 'http'
}

/** Persist the picker's choice so every model call uses it.
 *
 * The picker used to write localStorage only and attach provider/model to the
 * chat request alone. Translation calls resolve their own model server-side, so
 * switching here changed the chat but left 划词翻译 on the previous (possibly
 * rate-limited) channel, with nothing in the UI saying so.
 */
async function applyModelChoice(value) {
  const [provider, ...rest] = String(value || '').split('/')
  const model = rest.join('/')
  const mode = state.config?.llm?.mode || 'auto'
  if (mode === 'http') {
    // In direct mode the endpoint's own model name wins; pinning a host route
    // would look like it worked and then have no effect on the actual calls.
    closeModelMenu()
    toast('当前是「API Key 直连」模式，模型由设置里的模型名决定', 'error')
    return
  }
  try {
    const res = await api('/config', {
      method: 'POST',
      body: JSON.stringify({
        llm: provider && model ? { mode, provider, model } : { mode, provider: '', model: '' },
      }),
    })
    state.config = res.config || state.config
    state.selection = res.selection || null
    state.selectionLabel = res.selection ? res.selection.provider + '/' + res.selection.model : null
    if (res.selection) state.chatModel = res.selection.provider + '/' + res.selection.model
    STORE.set('chatModel', state.chatModel)
    closeModelMenu()
    renderChatModels()
    renderLibrary()
    // The settings panel shows the live selection; keep it honest while open.
    const llmCurrent = $('#llm-current')
    if (llmCurrent) {
      llmCurrent.textContent = state.selection
        ? '当前使用：' + state.selection.provider + ' / ' + state.selection.model
        : '还没有可用的模型'
    }
    toast(value ? '已切换到 ' + (rest.length ? model : provider) : '已改为跟随 DSH 的模型选择')
  } catch (err) {
    toast(`切换模型失败：${err.message || err}`, 'error')
    renderChatModels()
  }
}

function closeModelMenu() {
  const menu = $('#model-menu')
  const trigger = $('#model-trigger')
  if (!menu || menu.hidden) return
  menu.hidden = true
  trigger?.setAttribute('aria-expanded', 'false')
  $('#model-pick')?.classList.remove('open')
}

function wireModelPicker() {
  const trigger = $('#model-trigger')
  const menu = $('#model-menu')
  if (!trigger || !menu) return
  trigger.addEventListener('click', (e) => {
    e.stopPropagation()
    if (!menu.hidden) { closeModelMenu(); return }
    renderChatModelMenu()
    menu.hidden = false
    trigger.setAttribute('aria-expanded', 'true')
    $('#model-pick')?.classList.add('open')
    menu.querySelector('.model-item.on')?.scrollIntoView({ block: 'nearest' })
  })
  document.addEventListener('click', (e) => { if (!e.target.closest('#model-pick')) closeModelMenu() })
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModelMenu() })
  menu.addEventListener('click', (e) => {
    const item = e.target.closest('[data-model]')
    if (!item) return
    // Persist first: the server owns the model every call will use.
    applyModelChoice(item.dataset.model)
  })
}

/** Run BabelDOC on this paper and switch the viewer to its output. */
async function runBabeldoc() {
  if (!state.paper || state.babeldocBusy) return
  const status = await api('/babeldoc?paperId=' + state.paper.id).catch(() => null)
  if (!status) { toast('无法读取重排引擎状态', 'error'); return }
  if (!status.installed) {
    try { await navigator.clipboard.writeText(status.hint) } catch { /* ignore */ }
    toast('未安装 BabelDOC，安装命令已复制：' + status.hint, 'error')
    return
  }
  if (!status.ready) {
    toast('BabelDOC 需要 API Key：设置 → 模型来源 → API Key 直连（或「从论文伴读导入 Key」）', 'error')
    return
  }
  state.babeldocBusy = true
  renderReader()
  progress('重排翻译中…')
  try {
    await streamApi('/paper/' + state.paper.id + '/babeldoc', {}, (event) => {
      if (event.type === 'log') {
        const text = String(event.text || '')
        if (/translat|%|page|stage/i.test(text)) progress('重排：' + text.slice(0, 70))
      }
      if (event.type === 'ready') progress('重排完成，正在打开…')
    })
    state.babeldoc = { dual: true, mono: true }
    state.pdfVariant = 'babeldoc'
    toast('重排译文已生成')
  } catch (err) {
    toast('重排失败：' + (err.message || err), 'error')
  } finally {
    state.babeldocBusy = false
    progress(null)
    renderReader()
  }
}

/** Show the local Baidu Netdisk folder, if the desktop client is installed. */
async function refreshBaiduLocal() {
  const status = $('#baidu-local-status')
  const button = $('#sync-baidu-local')
  if (!status || !button) return
  status.textContent = '正在检测本机的百度网盘同步空间…'
  button.disabled = true
  let data = null
  try { data = await api('/sync/baidu-local') } catch { data = null }
  const dirs = data?.dirs || []
  state.baiduDirs = dirs
  if (!dirs.length) {
    status.textContent = '没有找到百度网盘同步文件夹。请在百度网盘客户端开启「同步空间」，或直接在上面的「本地文件夹」里填路径。'
    button.disabled = true
    return
  }
  const best = dirs[0]
  status.textContent = '检测到：' + best.path + '（' + best.flavour + '）'
  button.disabled = false
  button.textContent = '绑定到 ' + (best.flavour === '同步空间' ? '同步空间' : '下载目录')
  button.onclick = async () => {
    button.disabled = true
    try {
      await api('/sync/config', { method: 'POST', body: { kind: 'folder', target: { root: best.target } } })
      toast('已绑定：' + best.target)
      status.textContent = '已绑定：' + best.target + '（客户端会自动上传）'
      button.textContent = '已绑定'
      const fresh = await api('/state').catch(() => null)
      if (fresh?.config) state.config = fresh.config
    } catch (err) {
      toast('绑定失败：' + (err.message || err), 'error')
      button.disabled = false
    }
  }
}

// ── discovery ────────────────────────────────────────────────────────────

function discCard(item) {
  const meta = []
  if (item.year) meta.push(item.year)
  if (item.authors?.length) meta.push(`${item.authors.slice(0, 2).join('、')}${item.authors.length > 2 ? ' 等' : ''}`)
  if (item.reason) meta.push(`<span class="tag">${esc(item.reason)}</span>`)
  if (item.stars) meta.push(`★ ${item.stars}`)
  return `<article class="disc-card">
    <div class="disc-title">${esc(item.title || '未命名')}</div>
    <div class="disc-meta">${meta.join(' · ')}</div>
    ${item.abstract ? `<p class="disc-abstract">${esc(item.abstract)}</p>` : ''}
    <div class="disc-actions">
      <button class="ghost-btn sm" data-import="${esc(item.id)}">导入</button>
      <a class="chip" href="${esc(item.url)}" target="_blank" rel="noreferrer">arXiv:${esc(item.id)}</a>
    </div>
  </article>`
}

function renderDiscover() {
  const body = $('#discover-body')
  if (!body) return
  const { loading, related, trending, error } = state.discover
  if (loading) {
    body.innerHTML = '<p class="disc-empty">正在找同方向的论文…</p>'
    return
  }
  if (error) {
    body.innerHTML = `<p class="disc-empty">推荐加载失败：${esc(error)}</p>`
    return
  }
  const relatedHtml = related.length
    ? related.map(discCard).join('')
    : '<p class="disc-empty">这篇论文没有可用的相似推荐（需要 arXiv 编号，或稍后再试）。</p>'
  const trendingHtml = trending.length
    ? trending.map(discCard).join('')
    : '<p class="disc-empty">暂时没有取到热点列表，检查网络后点「刷新推荐」。</p>'
  body.innerHTML = `
    <section class="disc-block">
      <h5>和这篇相关 <span>${related.length} 篇</span></h5>
      ${relatedHtml}
    </section>
    <section class="disc-block">
      <h5>今日热门 <span>community · ${trending.length} 篇</span></h5>
      ${trendingHtml}
    </section>`
  const status = $('#discover-status')
  if (status) status.textContent = state.discover.at ? `更新于 ${timeAgo(state.discover.at)}` : ''
}

async function loadDiscover(force = false) {
  if (state.discover.loading) return
  state.discover.loading = true
  renderDiscover()
  try {
    const params = new URLSearchParams()
    if (state.paper) params.set('paperId', state.paper.id)
    if (force) params.set('force', '1')
    const data = await api(`/discover?${params}`)
    state.discover = {
      loading: false,
      loaded: true,
      related: data.related?.items || [],
      trending: data.trending?.items || [],
      at: Date.now(),
      error: null,
    }
  } catch (err) {
    state.discover = { ...state.discover, loading: false, loaded: true, error: String(err.message || err) }
  }
  renderDiscover()
}

const hasText = () => Boolean(state.text?.paragraphs?.length)

// ── 4. library ────────────────────────────────────────────────────────────

function filteredPapers() {
  const q = state.query.trim().toLowerCase()
  if (!q) return state.papers
  return state.papers.filter((p) => {
    const hay = [p.title, (p.authors || []).join(' '), p.venue, p.arxivId, ...(p.tags || [])].join(' ').toLowerCase()
    return hay.includes(q)
  })
}

function fmtTokens(n) {
  const v = Number(n) || 0
  if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M'
  if (v >= 1000) return (v / 1000).toFixed(1) + 'k'
  return String(Math.round(v))
}

function renderLibrary() {
  const list = $('#library-list')
  const papers = filteredPapers()
  // The library is a tree: a folder may hold folders as well as papers. Before
  // this it was a flat list of groups, so a datasheet collection and each
  // vendor inside it had to be siblings.
  const byFolder = new Map()
  for (const f of state.folders) {
    const key = f.parentId || ''
    if (!byFolder.has(key)) byFolder.set(key, [])
    byFolder.get(key).push(f)
  }
  const direct = new Map()
  for (const p of papers) {
    const key = p.folderId || ''
    if (!direct.has(key)) direct.set(key, [])
    direct.get(key).push(p)
  }
  // A parent's badge shows its whole subtree: 3 papers inside two subfolders is
  // still "3 papers under 高可靠数据手册".
  const countCache = new Map()
  const subtreeCount = (folderId) => {
    if (countCache.has(folderId)) return countCache.get(folderId)
    let n = (direct.get(folderId) || []).length
    for (const child of byFolder.get(folderId) || []) n += subtreeCount(child.id)
    countCache.set(folderId, n)
    return n
  }

  let html = ''
  const emitPaper = (p, folderId) => {
    const active = p.id === state.activeId
    const progressPct = Math.round((p.progress || 0) * 100)
    // Actions sit on one row at the card's top right and only appear on hover or
    // focus: a permanent ↩ on every filed paper read as decoration, not a control.
    html += `<div class="paper-card ${active ? 'active' : ''}" data-paper="${p.id}" draggable="true" role="button" tabindex="0">
      <div class="paper-tools">
        <button class="paper-tool" data-paper-rename="${p.id}" title="重命名这篇文献" aria-label="重命名">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M14 6l4 4"/></svg>
        </button>
        ${folderId ? `<button class="paper-tool" data-paper-unfile="${p.id}" title="移出专题" aria-label="移出专题">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14L4 9l5-5"/><path d="M4 9h9a6 6 0 0 1 0 12h-3"/></svg>
        </button>` : ''}
        <button class="paper-tool paper-tool-del" data-del-paper="${p.id}" title="删除这篇论文" aria-label="删除">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V5h6v2M7 7l1 13h8l1-13M10 11v6M14 11v6"/></svg>
        </button>
      </div>
      ${state.renamingId === p.id
        ? `<form class="paper-rename" data-rename-form="${p.id}">
             <input type="text" data-rename-input="${p.id}" value="${esc(p.title || '')}" spellcheck="false" aria-label="文献标题" />
             <div class="paper-rename-actions">
               <button type="submit" class="ghost-btn sm">保存</button>
               <button type="button" class="link-btn" data-rename-cancel="1">取消</button>
             </div>
           </form>`
        : `<div class="paper-title">${esc(p.title || '未命名论文')}</div>`}
      <div class="paper-meta">
        ${p.year ? `<span>${p.year}</span>` : ''}
        ${p.arxivId ? '<span class="badge">arXiv</span>' : ''}
        ${p.indexed ? '' : '<span class="unread">待解析</span>'}
        ${p.noteUpdatedAt ? '<span title="有笔记">✎</span>' : ''}
        ${p.translatedCount ? `<span title="已翻译">译 ${p.translatedCount}</span>` : ''}
        ${p.usage ? `<span class="tok" title="累计 token：输入 ${p.usage.prompt || 0} / 输出 ${p.usage.completion || 0}">${fmtTokens((p.usage.prompt || 0) + (p.usage.completion || 0))} tok</span>` : ''}
      </div>
      ${progressPct ? `<div class="paper-progress"><i style="width:${progressPct}%"></i></div>` : ''}
    </div>`
  }

  // The synthetic root has id `null`, while the maps key top-level entries by
  // '' — reading them with the raw id silently returned no children, so every
  // folder vanished except the root row.
  const keyOf = (id) => id || ''

  const emitFolder = (group, depth) => {
    // The root row's id is null, but its toggle key is the empty string (see
    // data-folder-toggle). `String(null)` is "null", so the root never matched
    // its own stored state and could not be collapsed.
    const closed = state.collapsed.includes(String(group.id ?? ''))
    const children = byFolder.get(keyOf(group.id)) || []
    const total = subtreeCount(keyOf(group.id))
    html += `<div class="folder-group ${group.id ? 'is-folder' : 'is-root'} depth-${Math.min(depth, 4)}" data-drop-folder="${esc(group.id ?? '')}">
      <div class="folder-row ${closed ? 'closed' : ''} ${group.id ? '' : 'is-root-row'}"
           data-folder-toggle="${esc(group.id ?? '')}" style="--depth:${depth}"
           role="button" tabindex="0" aria-expanded="${!closed}">
        <span class="caret" aria-hidden="true"></span>
        <span class="name">${esc(group.name)}</span>
        <span class="count">${group.id ? total : papers.length}</span>
        ${group.id ? `<span class="acts">
          <button class="icon-btn sm" data-folder-add="${esc(group.id)}" title="在下面新建子专题" aria-label="新建子专题">＋</button>
          <button class="icon-btn sm" data-folder-rename="${esc(group.id)}" title="重命名专题" aria-label="重命名专题">✎</button>
          <button class="icon-btn sm" data-folder-delete="${esc(group.id)}" title="删除专题（内容上移到上一层）" aria-label="删除专题">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V5h6v2M7 7l1 13h8l1-13M10 11v6M14 11v6"/></svg>
          </button>
        </span>` : ''}
      </div>`
    if (closed) { html += '</div>'; return }
    const own = direct.get(keyOf(group.id)) || []
    // 全部文献 is a synthetic header, not a real level: its children are the
    // top-level folders and must not be indented under it.
    const childDepth = group.id ? depth + 1 : depth
    for (const child of children) emitFolder(child, childDepth)
    for (const p of own) emitPaper(p, group.id)
    // Only the root needs a placeholder. A user folder's "0" badge already says
    // it is empty, and an extra row there sat directly above the next sibling's
    // papers, reading as if those papers belonged to the empty folder.
    if (!own.length && !children.length && !group.id) {
      html += '<div class="paper-meta folder-empty" style="padding:6px 10px">还没有论文</div>'
    }
    html += '</div>'
  }

  // 全部文献 is a synthetic row: it holds every unfiled paper plus the top-level
  // folders. It is skipped when there is nothing unfiled, so an empty library
  // shows the placeholder below instead of an empty header.
  const rootPapers = direct.get('') || []
  const rootFolders = byFolder.get('') || []
  if (rootPapers.length || rootFolders.length) {
    emitFolder({ id: null, name: '全部文献' }, 0)
  }
  list.innerHTML = html || '<div class="paper-meta" style="padding:12px">文献库是空的</div>'

  $('#lib-stat').textContent = `${state.papers.length} 篇`
}

// ── 5. import ─────────────────────────────────────────────────────────────

function showImport(title, detail) {
  $('#import-overlay').hidden = false
  $('#import-title').textContent = title
  $('#import-detail').textContent = detail || ''
  $('#import-bar').style.width = '4%'
}

function updateImport(detail, ratio) {
  $('#import-detail').textContent = detail
  if (typeof ratio === 'number') $('#import-bar').style.width = `${Math.round(Math.max(4, Math.min(1, ratio)) * 100)}%`
}

function hideImport() { $('#import-overlay').hidden = true }

async function importFiles(files) {
  const pdfs = [...files].filter((f) => /pdf$/i.test(f.name) || f.type === 'application/pdf')
  if (!pdfs.length) { toast('只支持 PDF 文件', 'error'); return }
  for (const file of pdfs) {
    try {
      showImport('正在导入', file.name)
      const res = await fetch(`./api/import/upload`, {
        method: 'POST',
        headers: { 'content-type': 'application/pdf', 'x-ps-name': encodeURIComponent(file.name) },
        body: file,
      })
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}))
        throw new Error(detail.error || `导入失败 (${res.status})`)
      }
      const { paper } = await res.json()
      await refreshLibrary()
      hideImport()
      await openPaper(paper.id)
      toast('已导入，正在解析正文')
    } catch (err) {
      hideImport()
      toast(String(err.message || err), 'error')
    }
  }
}

async function importUrl(raw) {
  const url = String(raw || '').trim()
  if (!url) return
  try {
    showImport('正在下载', url)
    const { paper } = await api('/import/url', { method: 'POST', body: JSON.stringify({ url }) })
    await refreshLibrary()
    hideImport()
    await openPaper(paper.id)
    toast('已导入，正在解析正文')
  } catch (err) {
    hideImport()
    toast(String(err.message || err), 'error')
    $('#empty-hint').textContent = String(err.message || err)
    $('#empty-hint').className = 'empty-hint error'
  }
}

async function refreshLibrary() {
  const data = await api('/state')
  state.papers = data.papers
  state.folders = data.folders
  state.config = data.config || {}
  state.selection = data.selection
  state.selectionLabel = data.selection ? data.selection.provider + '/' + data.selection.model : null
  state.translationModels = state.paper?.translationModels || state.translationModels || []
  state.dataDir = data.dataDir
  renderLibrary()
}

// ── 6. reader ─────────────────────────────────────────────────────────────

function setMode(mode, { update = true } = {}) {
  state.mode = mode === 'dual' ? 'dual' : 'source'
  STORE.set('mode', mode)
  document.body.dataset.mode = mode
  $$('#mode-switch button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.mode === mode)))
  if (update && state.paper) renderReader({ anchor: captureScrollAnchor() })
}

function renderReader(options = {}) {
  const scroll = $('#reader-scroll')
  if (!state.paper) {
    $('#empty').hidden = false
    scroll.innerHTML = ''
    $('#crumb').innerHTML = ''
    $('#btn-translate-all').disabled = true
    return
  }
  $('#empty').hidden = true
  $('#btn-translate-all').disabled = !hasText()
  $('#crumb').innerHTML = `<b>${esc(state.paper.title || '')}</b>`
  renderVariantSlot()
  renderPdfView(options)
  // The toolbar was just rebuilt, so the cached label no longer describes it.
  lastIndicator = ''
  requestAnimationFrame(updatePageIndicator)
}


function applyModeVisibility() {
  const mode = state.mode
  document.body.dataset.mode = mode
  for (const para of $$('.para')) {
    const tr = $('.tr', para)
    if (!tr) continue
    const has = tr.textContent.trim().length > 0
    tr.hidden = mode === 'source' || (mode === 'dual' && !has)
  }
}

/** Total pages of the open document.
    The extractor's page count is not it: a datasheet whose text only parsed 81 of
    162 pages reported "81 页" and the jump box refused page 120. The sheets the
    viewer built are authoritative, and their highest page number is the total. */
function totalPages() {
  const sheets = document.querySelectorAll('.pdf-pair[data-page], .pdf-page[data-page]')
  let max = 0
  for (const sheet of sheets) {
    const n = Number(sheet.dataset.page)
    if (Number.isFinite(n) && n > max) max = n
  }
  return max || pdfCache.doc?.numPages || state.paper?.pages || state.text?.pages?.length || 0
}

function renderToolbar() {
  // The total must be the PDF's page count, not the number of pages the text
  // extractor happened to cover: a datasheet whose PDF has 162 pages but whose
  // text only parsed 81 would otherwise claim "18/81" and the jump box would
  // refuse page 120.
  const pages = totalPages()
  // "12/162 · 644 段": where you are, how long the document is, how much text.
  // The position number is updated by the scroll handler rather than by
  // re-rendering the toolbar, so scrolling never rebuilds this row.
  const here = currentPdfPage()
  const position = here && pages ? `${here}/${pages}` : `${pages}`
  // Everything that changes *what* is being read lives in the top bar; this
  // strip holds view state (position, jump, zoom), so the reader keeps a single
  // row of controls instead of three groups fighting for attention.
  return `<div class="reader-toolbar">
    <div class="group page-position">
      <span id="page-indicator">${position} · ${state.text?.paragraphs?.length ?? 0} 段</span>
    </div>
    <div class="group page-jump-group">
      <label class="page-jump" title="输入页码，回车跳转">
        <input id="page-jump" type="number" min="1" inputmode="numeric" placeholder="页码" aria-label="跳转到页码" />
      </label>
      <button class="ghost-btn sm" id="page-jump-go" title="跳到这一页">跳转</button>
    </div>
    <span class="reader-hint" title="选中文字后点「译」翻译；按住 Alt 点一下选中整段">支持划词翻译，Alt+鼠标左键选中整段</span>
    ${state.view === 'pdf' ? '<div class="group pdf-zoom">'
      + '<button class="icon-btn sm" data-zoom="out" title="缩小">−</button>'
      + '<span id="zoom-label">' + Math.round((state.pdf.fit || 1) * (state.pdf.zoom || 1) * 100) + '%</span>'
      + '<button class="icon-btn sm" data-zoom="in" title="放大">+</button>'
      + '<button class="ghost-btn sm" data-zoom="fit" title="按阅读区宽度铺满">适应宽度</button>'
      + '<button class="ghost-btn sm" data-zoom="reset" title="回到 100%，通常是缩小">实际大小</button>'
      + '</div>' : ''}
  </div>`
}

/** The 原版 / 重排译版 switch. It swaps the PDF source, not the reading mode,
    so it sits next to the mode tabs as a quieter control instead of an equal
    segmented button inside the reader toolbar. Rendered into #variant-slot so a
    re-render of the reader never has to rebuild the top bar. */
function renderVariantSlot() {
  const slot = $('#variant-slot')
  if (!slot) return
  const hasVariant = Boolean(state.babeldoc?.dual || state.babeldoc?.mono)
  slot.innerHTML = hasVariant
    ? '<label class="variant-pick" title="切换 PDF 来源：原始文件 / BabelDOC 重排译版">'
      + '<select id="variant-select">'
      + '<option value="source"' + (state.pdfVariant === 'source' ? ' selected' : '') + '>原版 PDF</option>'
      + '<option value="babeldoc"' + (state.pdfVariant === 'babeldoc' ? ' selected' : '') + '>重排译版</option>'
      + '</select></label>'
    : ''
  const select = $('#variant-select')
  if (select) {
    select.onchange = () => {
      state.pdfVariant = select.value
      renderPdfView()
    }
  }
  // The BabelDOC row in the translate menu only makes sense as "produce one".
  const row = $('#translate-menu [data-translate="babeldoc"]')
  if (row) row.hidden = hasVariant && !state.babeldocBusy
}

/** Keep the translate dropdown honest about the current paper: "换模型重译"
    only exists when the stored translations came from another model, the
    BabelDOC row names what it will do right now, and while a pass is running
    the only sensible action is to stop it. */
function syncTranslateMenu() {
  const menu = $('#translate-menu')
  if (!menu) return
  const redo = $('#menu-retranslate')
  if (redo) redo.hidden = !needsRetranslate()
  const babeldoc = menu.querySelector('[data-translate="babeldoc"]')
  if (babeldoc) {
    const label = babeldoc.querySelector('span')
    const has = Boolean(state.babeldoc?.dual || state.babeldoc?.mono)
    if (label) label.textContent = state.babeldocBusy ? '重排中…' : (has ? '重新重排译版' : '重排译版')
    babeldoc.disabled = Boolean(state.babeldocBusy)
  }
  for (const row of menu.querySelectorAll('[data-translate]')) {
    if (row.dataset.translate === 'stop') continue
    row.disabled = Boolean(state.busy.translate) || Boolean(state.babeldocBusy)
  }
  const stop = menu.querySelector('[data-translate="stop"]')
  if (stop) stop.hidden = !state.busy.translate
}

// ── 7. pdf extraction + canvas view ──────────────────────────────────────

let pdfjsPromise = null
function getPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('./vendor/pdfjs/pdf.mjs').then((lib) => {
      // Cache-bust the worker: a stale negative cache leaves the reader dead.
      lib.GlobalWorkerOptions.workerSrc = './vendor/pdfjs/pdf.worker.mjs?v=6.5.438'
      return lib
    })
  }
  return pdfjsPromise
}

async function extractFromPdf(id) {
  const pdfjs = await getPdfjs()
  const res = await fetch(`./api/paper/${id}/pdf`)
  if (!res.ok) throw new Error('读取 PDF 失败')
  const data = new Uint8Array(await res.arrayBuffer())
  const doc = await pdfjs.getDocument({
    data,
    cMapUrl: './vendor/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: './vendor/pdfjs/standard_fonts/',
    wasmUrl: './vendor/pdfjs/wasm/',
    isEvalSupported: false,
  }).promise
  try {
    return await extractDocument(doc, (page, total) => {
      updateImport(`正在解析第 ${page} / ${total} 页`, page / total)
    })
  } finally {
    try { await doc.destroy?.() } catch { /* keep the page usable */ }
  }
}

async function parsePaper(id) {
  if (!id) return
  showImport('正在解析正文', '准备中…')
  const previous = state.text
  try {
    const text = dropTitleEcho(await extractFromPdf(id), state.paper?.title)
    // Re-indexing can shift paragraph numbers: keep a译文 only when the same
    // index still starts with the same text.
    const kept = {}
    for (const [index, entry] of Object.entries(state.translations)) {
      const before = previous?.paragraphs?.[Number(index)]?.text?.slice(0, 40)
      const after = text.paragraphs[Number(index)]?.text?.slice(0, 40)
      if (before && after && before === after) kept[index] = entry
    }
    state.translations = kept
    if (!text.paragraphs.length) throw new Error('没有解析到文字（可能是扫描版 PDF）')
    updateImport('正在建立索引', 0.96)
    const { paper } = await api(`/paper/${id}/index`, { method: 'POST', body: JSON.stringify(text) })
    state.text = text
    state.paper = paper
    hideImport()
    await refreshLibrary()
    renderReader()
    toast(`解析完成：${text.paragraphs.length} 段`)
  } catch (err) {
    hideImport()
    toast(`解析失败：${err.message || err}`, 'error')
  }
}
// PDF canvas view ---------------------------------------------------------

let pdfRenderToken = 0
const pdfCache = { doc: null, paperId: null, observer: null, host: null, scale: 1 }

/** Load (and cache) the PDF document; a new paper destroys the old one. */
async function getPdfDoc(paperId, variant = 'source') {
  const cacheKey = paperId + ':' + variant
  if (pdfCache.doc && pdfCache.paperId === cacheKey) return pdfCache.doc
  if (pdfCache.doc) {
    try { await pdfCache.doc.destroy?.() } catch { /* already gone */ }
    pdfCache.doc = null
  }
  const pdfjs = await getPdfjs()
  const suffix = variant === 'source' ? '/pdf' : '/babeldoc/' + variant
  const res = await fetch('./api/paper/' + paperId + suffix)
  if (!res.ok) throw new Error(variant === 'source' ? '读取 PDF 失败' : '读取重排译文失败')
  const data = new Uint8Array(await res.arrayBuffer())
  const doc = await pdfjs.getDocument({
    data,
    cMapUrl: './vendor/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: './vendor/pdfjs/standard_fonts/',
    wasmUrl: './vendor/pdfjs/wasm/',
  }).promise
  pdfCache.doc = doc
  pdfCache.paperId = cacheKey
  return doc
}

function noteParagraphs(page) {
  return (state.text?.paragraphs || []).filter((p) => p.page === page && p.heading !== 'h')
}

function translationOf(p) {
  return state.translations[p.i]?.text || ''
}

/** Old parses have no geometry: the laid-out bilingual page needs it. */
function hasLayout() {
  const paragraphs = state.text?.paragraphs || []
  return paragraphs.some((p) => typeof p.x === 'number')
}

function layoutBanner() {
  return '<div class="pdf-notice">'
    + '<span>这篇论文是旧版解析，没有保留版面坐标，整页对照需要重新解析一次（约 10–30 秒，不影响已有译文和笔记）。</span>'
    + '<button class="ghost-btn sm" data-reparse="1">重新解析</button>'
    + '</div>'
}

/** The text column used when geometry is unavailable. */
function notesColumnHtml(page) {
  const paras = noteParagraphs(page)
  if (!paras.length) return '<p class="pdf-notes-empty">这一页没有可用的文字层（可能是扫描页或纯图）。</p>'
  const untranslated = paras.filter((p) => !translationOf(p)).length
  const head = untranslated
    ? '<button class="ghost-btn sm" data-translate-page="' + page + '">翻译本页（' + untranslated + ' 段未译）</button>'
    : ''
  const body = paras.map((p) => {
    const zh = translationOf(p)
    return '<div class="pdf-note" data-i="' + p.i + '">'
      + (zh ? '<p class="zh">' + esc(zh) + '</p>' : '<p class="en muted">' + esc(p.text) + '</p>')
      + '</div>'
  }).join('')
  return '<div class="pdf-notes-head">第 ' + page + ' 页' + head + '</div>' + body
}

function sheetHtml(page, w, h, side) {
  return '<div class="pdf-sheet" data-side="' + side + '">'
    + '<div class="pdf-page" data-page="' + page + '" data-side="' + side + '" style="width:' + w + 'px;height:' + h + 'px">'
    + (side === 'zh' ? '<div class="pdf-overlay"></div>' : '')
    + '</div></div>'
}

/**
 * Build the reader surface. Modes:
 *   source  originals only
 *   dual    translated page beside the original, page by page
 *   target  translated pages only
 */
/** What the reader is currently looking at: page + offset inside it. */
function captureScrollAnchor() {
  const scroller = $('#reader-scroll')
  if (!scroller) return null
  const maxX = Math.max(1, scroller.scrollWidth - scroller.clientWidth)
  const top = scroller.getBoundingClientRect().top
  const nodes = scroller.querySelectorAll('.pdf-pair[data-page], .pdf-spread[data-page]')
  let anchor = null
  for (const el of nodes) {
    const rect = el.getBoundingClientRect()
    if (rect.bottom > top + 1) {
      anchor = { page: Number(el.dataset.page), offset: (top - rect.top) / Math.max(1, rect.height) }
      break
    }
  }
  return { anchor, xRatio: scroller.scrollLeft / maxX }
}

function restoreScrollAnchor(saved) {
  if (!saved) return false
  const scroller = $('#reader-scroll')
  if (!scroller) return false
  // `scroll-behavior: smooth` turns every assignment into an animation, which
  // makes repeated restore attempts fight each other. Force it off for the jump.
  const previous = scroller.style.scrollBehavior
  scroller.style.scrollBehavior = 'auto'
  try {
    if (saved.anchor) {
      const el = scroller.querySelector(
        '.pdf-pair[data-page="' + saved.anchor.page + '"], .pdf-spread[data-page="' + saved.anchor.page + '"]',
      )
      if (el) {
        const rect = el.getBoundingClientRect()
        const topInContent = rect.top - scroller.getBoundingClientRect().top + scroller.scrollTop
        scroller.scrollTop = Math.max(0, topInContent + saved.anchor.offset * rect.height)
      }
    }
    const maxX = Math.max(0, scroller.scrollWidth - scroller.clientWidth)
    scroller.scrollLeft = Math.round(saved.xRatio * maxX)
  } finally {
    scroller.style.scrollBehavior = previous
  }
  return true
}

/** Pages render async, so re-apply the anchor a few times as layout settles. */
function restoreScrollAnchorLater(saved) {
  if (!saved) return
  restoreScrollAnchor(saved)
  for (const delay of [60, 180, 420, 900]) {
    setTimeout(() => restoreScrollAnchor(saved), delay)
  }
}

function renderPdfView(options = {}) {
  const token = ++pdfRenderToken
  const scroll = $('#reader-scroll')
  const mode = state.mode
  const variant = state.pdfVariant === 'babeldoc' && (state.babeldoc?.dual || state.babeldoc?.mono)
    ? (state.babeldoc.dual ? 'dual' : 'mono')
    : 'source'
  const canLayout = hasLayout()
  const usePairs = variant === 'source' && mode !== 'source' && canLayout

  invalidatePageOffsets()
  scroll.innerHTML = renderToolbar()
    + '<div class="pdf-wrap" id="pdf-wrap">'
    + (mode !== 'source' && !canLayout ? layoutBanner() : '')
    + '<p class="pdf-status" id="pdf-status">正在加载 PDF…</p></div>'
  const wrap = $('#pdf-wrap')
  const status = $('#pdf-status')

  getPdfDoc(state.paper.id, variant).catch((err) => {
    // Recoverable: a failed worker fetch or a half-written cache usually heals.
    const host = document.querySelector('.pdf-host')
    if (host) {
      host.innerHTML = '<div class="pdf-fail">PDF 加载失败：' + esc(String(err?.message || err))
        + '<button class="ghost-btn sm" data-retry-pdf="1">重试</button></div>'
    }
    throw err
  }).then(async (doc) => {
    if (token !== pdfRenderToken) return
    status.remove()
    const width = Math.max(320, wrap.clientWidth - 24)
    const columnWidth = usePairs ? (mode === 'dual' ? width / 2 - 18 : width * 0.8)
      : mode === 'source' ? width : width * 0.86
    const count = doc.numPages
    const sizes = []
    let maxW = 0
    for (let i = 1; i <= count; i++) {
      const page = await doc.getPage(i)
      const viewport = page.getViewport({ scale: 1 })
      sizes.push({ page: i, w: viewport.width, h: viewport.height })
      if (viewport.width > maxW) maxW = viewport.width
    }
    if (token !== pdfRenderToken) return
    state.pdf.fit = (columnWidth - 26) / (maxW || 612)
    state.pdf.pages = sizes
    const scale = state.pdf.fit * (state.pdf.zoom || 1)
    state.pdf.scale = scale

    const host = document.createElement('div')
    host.className = 'pdf-host mode-' + mode
    const html = []
    for (const size of sizes) {
      const w = Math.round(size.w * scale)
      const h = Math.round(size.h * scale)
      if (usePairs) {
        html.push('<section class="pdf-pair mode-' + mode + '" data-page="' + size.page + '" data-translated="1">'
          + sheetHtml(size.page, w, h, 'zh')
          + sheetHtml(size.page, w, h, 'en')
          + '</section>')
      } else if (mode === 'source' || canLayout) {
        html.push('<section class="pdf-spread" data-page="' + size.page + '">'
          + sheetHtml(size.page, w, h, 'en')
          + (mode === 'dual' ? '<div class="pdf-notes">' + notesColumnHtml(size.page) + '</div>' : '')
          + '</section>')
      } else {
        html.push('<div class="pdf-notes full" data-page="' + size.page + '">' + notesColumnHtml(size.page) + '</div>')
      }
    }
    host.innerHTML = html.join('')
    wrap.appendChild(host)
    if (options.anchor) restoreScrollAnchorLater(options.anchor)
    observePages(host, scale)
    wirePdfPan()
    // The toolbar was painted before the document existed, so it fell back to
    // the number of pages the text extractor covered. Now that the PDF knows its
    // real page count, correct the label in place instead of re-rendering.
    lastIndicator = ''
    invalidatePageOffsets()
    updatePageIndicator()
  }).catch((err) => {
    const el = $('#pdf-status')
    if (el) el.textContent = 'PDF 加载失败：' + (err.message || err)
    console.error('[paper-studio] pdf load failed', err)
  })
}

/** Render pages only when they approach the viewport, at the current scale. */
function observePages(host, scale) {
  pdfCache.observer?.disconnect()
  pdfCache.host = host
  pdfCache.scale = scale
  const root = $('#reader-scroll')
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue
      observer.unobserve(entry.target)
      drawPage(entry.target, scale)
    }
  }, { root, rootMargin: '700px 0px' })
  pdfCache.observer = observer
  for (const el of host.querySelectorAll('.pdf-page[data-side="zh"], .pdf-page[data-side="en"]')) {
    if (el.closest('.pdf-pair')) {
      // Pairs render through the translated sheet only.
      if (el.dataset.side === 'zh') observer.observe(el)
    } else {
      observer.observe(el)
    }
  }
}

async function drawPage(pageEl, scale) {
  const doc = pdfCache.doc
  if (!doc) return
  const pageNo = Number(pageEl.dataset.page)
  const key = scale.toFixed(4)
  if (pageEl.dataset.renderedAt === key) return
  pageEl.dataset.renderedAt = key
  try {
    const page = await doc.getPage(pageNo)
    const viewport = page.getViewport({ scale })
    const ratio = Math.min(window.devicePixelRatio || 1, 2)
    const canvas = pageEl.querySelector('canvas') || document.createElement('canvas')
    canvas.width = Math.floor(viewport.width * ratio)
    canvas.height = Math.floor(viewport.height * ratio)
    canvas.style.width = Math.floor(viewport.width) + 'px'
    canvas.style.height = Math.floor(viewport.height) + 'px'
    const ctx = canvas.getContext('2d')
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.scale(ratio, ratio)
    if (!canvas.isConnected) pageEl.prepend(canvas)
    await page.render({ canvasContext: ctx, viewport }).promise
    await buildTextLayer(pageEl, page, scale).catch(() => {})

    const pair = pageEl.closest('.pdf-pair')
    if (pair) {
      const en = pair.querySelector('.pdf-page[data-side="en"]')
      if (en) {
        const enCanvas = en.querySelector('canvas') || document.createElement('canvas')
        enCanvas.width = canvas.width
        enCanvas.height = canvas.height
        enCanvas.style.width = canvas.style.width
        enCanvas.style.height = canvas.style.height
        enCanvas.getContext('2d').drawImage(canvas, 0, 0)
        if (!enCanvas.isConnected) en.prepend(enCanvas)
        const layer = pageEl.querySelector('.textLayer')
        if (layer) {
          en.querySelector('.textLayer')?.remove()
          const clone = layer.cloneNode(true)
          en.appendChild(clone)
        }
      }
      paintOverlay(pair, scale)
    }
  } catch (err) {
    console.error('[paper-studio] page render failed', err)
    delete pageEl.dataset.renderedAt
  }
}

/**
 * Lay the Chinese text back onto the page at the original block positions:
 * an opaque patch over the English, then the translation in the same box.
 * Untranslated blocks keep their English, so a half-translated paper reads
 * as a mixed page instead of losing content.
 */
/** Text that belongs to a figure, a stamp or a margin: leave it alone. */
function isFigureText(block) {
  const text = String(block.text || '').trim()
  if (!text) return true
  if (block.heading === 'h') return false
  // Figure labels, axis ticks and table cells are short and unpunctuated.
  if (text.length < 26 && !/[.。!?！？]$/.test(text)) return true
  // arXiv stamps and page furniture live in the margins.
  const page = state.text?.pages?.find((p) => p.page === block.page)
  const pageW = page?.w || 612
  if (block.x < pageW * 0.07 || block.x + block.w > pageW * 0.93) return true
  if ((block.size || 10) < 7.4) return true
  return false
}

/** Background colour around a block: probe just outside its text box, take
    the most common colour so dark glyph pixels never win. */
function sampleBlockBg(pageEl, block, scale) {
  const canvas = pageEl?.querySelector('canvas')
  if (!canvas) return '#ffffff'
  try {
    const ratio = canvas.width / (parseFloat(canvas.style.width) || canvas.width)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    const bx = block.x * scale
    const by = block.y * scale
    const bw = Math.max(8, block.w * scale)
    const bh = Math.max(6, block.h * scale)
    const pad = Math.max(3, 5 * scale)
    const probes = [
      [bx - pad, by + bh / 2], [bx + bw + pad, by + bh / 2],
      [bx + bw / 2, by - pad], [bx + bw / 2, by + bh + pad],
      [bx - pad, by - pad], [bx + bw + pad, by + bh + pad],
      [bx + bw / 2, by + bh / 2],
    ]
    const buckets = new Map()
    for (const [px, py] of probes) {
      const x = Math.round(px * ratio)
      const y = Math.round(py * ratio)
      if (x < 1 || y < 1 || x >= canvas.width - 1 || y >= canvas.height - 1) continue
      const data = ctx.getImageData(x, y, 1, 1).data
      if (data[3] < 8) continue
      const key = (data[0] >> 4) + ':' + (data[1] >> 4) + ':' + (data[2] >> 4)
      const entry = buckets.get(key) || { n: 0, r: 0, g: 0, b: 0 }
      entry.n += 1; entry.r += data[0]; entry.g += data[1]; entry.b += data[2]
      buckets.set(key, entry)
    }
    if (!buckets.size) return '#ffffff'
    const best = [...buckets.values()].sort((a, b) => b.n - a.n)[0]
    const r = Math.round(best.r / best.n)
    const g = Math.round(best.g / best.n)
    const b = Math.round(best.b / best.n)
    // Never cover text with a dark slab: unreadable pages fall back to white.
    const lum = 0.299 * r + 0.587 * g + 0.114 * b
    return lum < 70 ? '#ffffff' : 'rgb(' + r + ',' + g + ',' + b + ')'
  } catch {
    return '#ffffff'
  }
}

function paintOverlay(pair, scale) {
  const layer = pair.querySelector('.pdf-overlay')
  if (!layer) return
  const pageEl = pair.querySelector('.pdf-page[data-side="zh"]') || pair.querySelector('.pdf-page')
  const page = Number(pair.dataset.page)
  const blocks = (state.text?.paragraphs || [])
    .filter((p) => p.page === page && typeof p.x === 'number' && !isFigureText(p))

  layer.innerHTML = ''
  for (const block of blocks) {
    const zh = translationOf(block)
    if (!zh) continue
    const left = block.x * scale
    const top = block.y * scale
    const width = Math.max(20, block.w * scale)
    const height = Math.max(8, block.h * scale)

    const patch = document.createElement('i')
    patch.className = 'pdf-ov-patch'
    patch.style.left = (left - 1) + 'px'
    patch.style.top = (top - 1) + 'px'
    patch.style.width = (width + 3) + 'px'
    patch.style.height = (height + 3) + 'px'
    patch.style.background = sampleBlockBg(pageEl, block, scale)

    const text = document.createElement('div')
    text.className = 'pdf-ov-text'
    text.style.left = left + 'px'
    text.style.top = top + 'px'
    text.style.width = (width + 2) + 'px'
    text.textContent = zh
    text.dataset.baseSize = String(Math.max(5.5, (block.size || 9) * scale * 0.96))
    text.dataset.maxHeight = String(height + 2)
    layer.append(patch, text)
  }

  // Second pass: shrink until the translation fits the original block.
  requestAnimationFrame(() => {
    for (const el of layer.querySelectorAll('.pdf-ov-text')) {
      let size = parseFloat(el.dataset.baseSize) || 9
      let line = size * 1.14
      const maxH = parseFloat(el.dataset.maxHeight) || 20
      for (let i = 0; i < 10; i++) {
        el.style.fontSize = size.toFixed(1) + 'px'
        el.style.lineHeight = line.toFixed(1) + 'px'
        if (el.scrollHeight <= maxH + line * 0.55) break
        size *= 0.93
        line *= 0.93
        if (size < 4.4) break
      }
    }
  })
}

function setPdfZoom(next) {
  const zoom = Math.max(0.5, Math.min(3, next))
  state.pdf.zoom = zoom
  STORE.set('pdfZoom', zoom)
  const anchor = captureScrollAnchor()
  renderPdfView({ anchor })
}

/** Drag to pan the PDF surface. */
function wirePdfPan() {
  const wrap = $('#pdf-wrap')
  const scroller = $('#reader-scroll')
  if (!wrap || !scroller || wrap.dataset.panWired) return
  wrap.dataset.panWired = '1'
  // No drag-to-pan: the mouse is for selecting text. Moving around the page is
  // zoom + the scrollbars (the horizontal one at the bottom of the reader).
  wrap.addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return
    e.preventDefault()
    setPdfZoom((state.pdf.zoom || 1) * (e.deltaY < 0 ? 1.12 : 0.89))
  }, { passive: false })
}

/** Scroll the reader to an absolute offset over a fixed time.
    The browser's own smooth scrolling scales its duration with the distance:
    jumping 40 pages took 1.6s and fired a render for every page it passed. A
    fixed duration keeps long and short jumps feeling the same. */
function smoothScrollTo(scroller, top, duration = 320) {
  const start = scroller.scrollTop
  const max = scroller.scrollHeight - scroller.clientHeight
  const end = Math.max(0, Math.min(max, top))
  const delta = end - start
  if (!delta) return Promise.resolve()
  const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
  if (reduce) { scroller.scrollTop = end; return Promise.resolve() }

  // Stop the lazy renderer for the trip: every page that passes through the
  // observer's margin would otherwise start a canvas draw mid-animation, which is
  // what made the jump stutter.
  pdfCache.observer?.disconnect()

  // `scroll-behavior: smooth` on the scroller turns every `scrollTop =` into its
  // own animation, so a per-frame animation fights the browser's. This is the
  // single biggest reason the jump felt stuck: the two eased towards each other
  // and the page only drifted. Force it off for the trip.
  const previousBehavior = scroller.style.scrollBehavior
  scroller.style.scrollBehavior = 'auto'

  return new Promise((resolve) => {
    const t0 = performance.now()
    const ease = (t) => 1 - Math.pow(1 - t, 3)
    const step = (now) => {
      const t = Math.min(1, (now - t0) / duration)
      scroller.scrollTop = start + delta * ease(t)
      if (t < 1) { requestAnimationFrame(step); return }
      scroller.scrollTop = end
      scroller.style.scrollBehavior = previousBehavior
      // Re-attach rendering at the destination; the observer fires for whatever
      // is visible now and nothing in between was drawn.
      if (pdfCache.host) observePages(pdfCache.host, pdfCache.scale)
      resolve()
    }
    requestAnimationFrame(step)
  })
}

/** The page currently filling most of the reader viewport.
    Used by the auto-bookmark: the page a person leaves the plugin on is the one
    they want back next time. */
/** Absolute offsets of every page sheet inside the scroller.
    Measuring sheets on every scroll event cost 162 `getBoundingClientRect` calls
    per frame; the offsets only change when the layout is rebuilt, so they are
    cached and thrown away there. */
let pageOffsets = null

function pageOffsetTable() {
  if (pageOffsets) return pageOffsets
  const scroller = $('#reader-scroll')
  if (!scroller) return []
  const base = scroller.getBoundingClientRect().top - scroller.scrollTop
  const table = []
  for (const sheet of scroller.querySelectorAll('.pdf-pair[data-page], .pdf-page[data-page]')) {
    const page = Number(sheet.dataset.page)
    if (!Number.isFinite(page) || page <= 0) continue
    const r = sheet.getBoundingClientRect()
    // Skip the duplicate sheet in dual mode: one entry per page number.
    if (table.length && table[table.length - 1].page === page) continue
    table.push({ page, top: r.top - base, height: r.height })
  }
  pageOffsets = table
  return table
}

/** Drop the cached offsets; called whenever the reader rebuilds its sheets. */
function invalidatePageOffsets() { pageOffsets = null }

function currentPdfPage() {
  const scroller = $('#reader-scroll')
  if (!scroller) return null
  const table = pageOffsetTable()
  if (!table.length) return null
  // The page filling most of the viewport is the one whose middle is nearest the
  // viewport's middle: a single comparison per page instead of four rect reads.
  const viewportMiddle = scroller.scrollTop + scroller.clientHeight / 2
  let best = null
  let bestDistance = Infinity
  for (const row of table) {
    const centre = row.top + row.height / 2
    const distance = Math.abs(centre - viewportMiddle)
    if (distance < bestDistance) { bestDistance = distance; best = row.page }
  }
  return best
}

/** Update the "12/162 · 644 段" label without re-rendering the toolbar.
    Called on scroll and after a jump; cheap enough to run every frame because it
    only writes textContent when the number actually changed. */
let lastIndicator = ''
function updatePageIndicator() {
  const el = $('#page-indicator')
  if (!el) return
  const pages = totalPages()
  const here = currentPdfPage()
  const position = here && pages ? `${here}/${pages}` : `${pages}`
  const text = `${position} · ${state.text?.paragraphs?.length ?? 0} 段`
  if (text === lastIndicator) return
  lastIndicator = text
  el.textContent = text
}

/** Per-paper reading position, kept in localStorage so it survives a reload and
    switching papers: A→5, B→10, C→15, come back to C on 15, switch to A on 5. */
const bookmarkKey = (paperId) => `bookmark.${paperId}`

function saveBookmark() {
  if (!state.paper || !state.view || state.view !== 'pdf') return
  const page = currentPdfPage()
  if (page) STORE.set(bookmarkKey(state.paper.id), page)
}

function restoreBookmark() {
  if (!state.paper) return
  const page = Number(STORE.get(bookmarkKey(state.paper.id), 0))
  if (!page) return
  // Run after the sheets exist and have laid out; jumpToPage scrolls a real
  // element, not an offset, so it needs them measured.
  requestAnimationFrame(() => {
    if (state.paper && jumpToPage(page, { smooth: false })) {
      toast(`已回到上次阅读的第 ${page} 页`)
    }
  })
}

function wireBookmarks() {
  const scroller = $('#reader-scroll')
  if (scroller) {
    let timer = null
    let frame = null
    scroller.addEventListener('scroll', () => {
      // The position label follows the scroll immediately; the bookmark write is
      // debounced so a fast scroll does not hammer localStorage.
      if (frame === null) {
        frame = requestAnimationFrame(() => { frame = null; updatePageIndicator() })
      }
      clearTimeout(timer)
      timer = setTimeout(saveBookmark, 400)
    }, { passive: true })
  }
  window.addEventListener('beforeunload', saveBookmark)
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveBookmark() })

  // Page jump box in the reader toolbar (re-rendered often, so delegate).
  const form = $('#reader-scroll')
  form?.addEventListener('keydown', (e) => {
    if (e.target.id !== 'page-jump' || e.key !== 'Enter') return
    e.preventDefault()
    doPageJump()
  })
  form?.addEventListener('click', (e) => {
    if (e.target.id === 'page-jump-go') { e.preventDefault(); doPageJump() }
  })
}

function doPageJump() {
  const input = $('#page-jump')
  const page = Number(input?.value)
  if (!Number.isFinite(page) || page < 1) { toast('输入一个页码', 'error'); return }
  if (jumpToPage(page)) {
    input.value = ''
    if (state.paper) STORE.set(bookmarkKey(state.paper.id), page)
    setTimeout(updatePageIndicator, 120)
  } else {
    toast(`没有找到第 ${page} 页`, 'error')
  }
}

function jumpToPage(page, { smooth = true } = {}) {
  const scroller = $('#reader-scroll')
  const printed = $(`.para[data-page="${page}"]`) || $(`.heading-para[data-page="${page}"]`)
  if (printed) {
    flashTarget(printed, scroller, 2200, 'hl', smooth, 'center')
    return true
  }
  // PDF view: bring the page sheet into view instead.
  const sheet = $(`.pdf-pair[data-page="${page}"]`) || $(`.pdf-page[data-page="${page}"]`)
  if (sheet) {
    flashTarget(sheet, scroller, 1200, 'flash', smooth, 'start')
    return true
  }
  return false
}

/** Scroll `el` into `scroller` and flash it, so a long jump is legible.
    The offset is computed here rather than left to scrollIntoView, which cannot
    animate with our own timing. */
function flashTarget(el, scroller, flashMs, flashClass, smooth, block) {
  const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
  // `block: center` for printed paragraphs, `start` for a PDF sheet.
  const offset = block === 'center'
    ? top - (scroller.clientHeight - el.offsetHeight) / 2
    : top - 8
  if (smooth) smoothScrollTo(scroller, offset)
  else scroller.scrollTop = offset
  el.classList.add(flashClass)
  setTimeout(() => el.classList.remove(flashClass), flashMs)
}

/** The target language the user chose, defaulting to Chinese. */
function targetLang() {
  const code = state.config?.targetLang
  return code && code !== '' ? String(code) : 'zh'
}

// ── 8. translation ────────────────────────────────────────────────────────

async function translateAll({ onlyMissing = false, ids: onlyIds = null, force = false, stop = false } = {}) {
  const style = state.config?.translateStyle || 'academic'
  if (!hasText()) return
  // Stopping is its own action now. Three menu entries share one run slot, so
  // "start a different kind of pass" must not silently kill the current one —
  // that used to look like the click did nothing.
  if (state.busy.translate) {
    if (!stop) { toast('正在翻译中，先停止或等它跑完', 'error'); return }
    state.translate.controller?.abort()
    return
  }
  if (stop) return
  state.busy.translate = true
  const controller = new AbortController()
  state.translate.controller = controller
  state.translate.done = 0
  state.translate.total = 0
  const button = $('#btn-translate-all')
  // The label lives in its own span: writing textContent on the button would
  // wipe the icon with it, and the icon never came back.
  const label = $('#translate-label')
  const setLabel = (text) => { if (label) label.textContent = text; else if (button) button.textContent = text }
  button.disabled = false
  button.dataset.busy = '1'
  setLabel('翻译中…')
  let done = 0
  let total = 0
  progress(onlyMissing ? '翻译未译段落…' : '翻译全文…')
  try {
    const ids = onlyIds
      ? onlyIds
      : onlyMissing
        ? state.text.paragraphs.filter((p) => !state.translations[p.i]?.text && (p.heading === 'h' || !isFigureText(p))).map((p) => p.i)
        : force
          ? state.text.paragraphs.filter((p) => p.heading === 'h' || !isFigureText(p)).map((p) => p.i)
          : undefined
    await streamApi(`/paper/${state.paper.id}/translate`, { target: targetLang(), ids, force, style }, (event) => {
      if (event.type === 'start') {
        total = event.total
        state.translate.total = total
      }
      if (event.type === 'para') {
        done = event.done || done + 1
        if (event.text) {
          state.translations[event.i] = { text: event.text, at: Date.now() }
          paintTranslation(event.i, event.text)
          paintPdfNote(event.i, event.text)
          repaintOverlayFor(event.i)
        }
        state.translate.done = done
        setProgress(total ? done / total : 0)
        progress(`翻译中 ${done}/${total}（再点一次停止）`)
        setLabel(done + '/' + total)
      }
      if (event.type === 'done') {
        setProgress(1)
        progress(`翻译完成 · ${event.saved} 段`)
        setTimeout(() => progress(null), 1800)
        refreshPdfNotes()
      }
    }, controller.signal)
  } catch (err) {
    progress(null)
    if (String(err?.message || err).includes('abort')) toast('已停止翻译，已完成的段落会保存')
    else toast(`翻译中断：${err.message || err}`, 'error')
  } finally {
    state.busy.translate = false
    state.translate.controller = null
    button.disabled = false
    delete button.dataset.busy
    setLabel('翻译全文')
    syncTranslateMenu()
    setTimeout(() => { if (!state.busy.translate) progress(null) }, 2000)
    if (state.paper) {
      try {
        const fresh = await api(`/paper/${state.paper.id}`)
        state.paper = fresh.paper
        state.translationModels = fresh.translationModels || []
      } catch { /* keep the old summary */ }
    }
    refreshPdfNotes()
    await refreshLibrary()
  }
}

/** Patch one paragraph's Chinese into the PDF translation column, if shown. */
/** Repaint the translated page that owns this paragraph. */
function repaintOverlayFor(index) {
  if (state.view !== 'pdf' || state.mode === 'source') return
  const block = state.text?.paragraphs?.[index]
  if (!block || typeof block.page !== 'number') return
  const pair = $('.pdf-pair[data-page="' + block.page + '"]')
  if (pair?.querySelector('.pdf-overlay')) paintOverlay(pair, state.pdf.scale || 1)
}

function paintPdfNote(index, text) {
  const note = $(`.pdf-note[data-i="${index}"]`)
  if (note) note.innerHTML = `<p class="zh">${esc(text)}</p>`
}

function refreshPdfNotes() {
  if (state.view !== 'pdf' || !state.text) return
  for (const column of $$('.pdf-notes')) {
    const page = Number(column.dataset.page || column.closest('.pdf-spread')?.dataset.page || 0)
    if (page) column.innerHTML = notesColumnHtml(page)
  }
}

function paintTranslation(index, text) {
  const para = $(`.para[data-i="${index}"]`)
  if (!para) return
  const tr = $('.tr', para)
  if (!tr) return
  tr.textContent = text
  tr.hidden = state.mode === 'source'
}

async function translateSelection(text) {
  const para = state.selectionPara
  if (!text) return
  if (para) {
    const tr = $('.tr', para)
    if (tr) {
      tr.hidden = false
      tr.classList.add('loading')
      tr.textContent = '翻译中…'
    }
  }
  try {
    let out = ''
    await streamApi(`/paper/${state.paper.id}/translate-selection`, { text, target: targetLang() }, (event) => {
      void 0
      if (event.type === 'delta') {
        out += event.text
        if (para) {
          const tr = $('.tr', para)
          if (tr) { tr.classList.remove('loading'); tr.textContent = out }
        }
      }
    })
    if (para) {
      const index = Number(para.dataset.i)
      if (Number.isFinite(index)) state.translations[index] = { text: out, at: Date.now() }
    }
  } catch (err) {
    toast(`翻译失败：${err.message || err}`, 'error')
    if (para) { const tr = $('.tr', para); if (tr) tr.textContent = '' }
  }
}

function exportParallel() {
  if (!hasText()) return
  const lines = [`# ${state.paper.title || ''}`, '']
  for (const p of state.text.paragraphs) {
    if (p.heading === 'h') { lines.push(`\n## ${p.text}`, ''); continue }
    lines.push(`> ${p.text}`, '')
    const zh = state.translations[p.i]?.text
    if (zh) lines.push(zh, '')
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = `${(state.paper.title || 'paper').slice(0, 60)}-对照.md`
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 3000)
}

// ── 9. chat / notes / figures ─────────────────────────────────────────────

function renderChat() {
  const log = $('#chat-log')
  if (!state.messages.length) {
    log.innerHTML = `<div class="chat-empty">
      <b>伴读</b> 已经读完这篇论文的 ${state.text?.paragraphs?.length ?? 0} 个段落。
      回答只依据原文，并给出页码——点「第 N 页」可以跳回那一行。
    </div>`
  } else {
    log.innerHTML = state.messages.map((m) => messageHtml(m)).join('')
  }
  log.scrollTop = log.scrollHeight
  renderStarters()
  updateSendButton()
}

function messageHtml(m) {
  const body = m.role === 'assistant' && m.error
    ? `<em>${esc(m.content || '')}</em>`
    : m.html ?? linkCitations(renderMarkdown(m.content || ''))
  const actions = m.role === 'assistant' && !m.pending
    ? '<div class="msg-actions">'
      + '<button data-msg-act="copy" title="复制回答">复制</button>'
      + '<button data-msg-act="regen" title="用同样的问题重新回答">重写</button>'
      + '</div>'
    : ''
  // A user turn may carry images. They are re-rendered from the stored preview
  // URL, so the conversation keeps showing what was actually sent.
  // Quoted passage: shown above the question, clipped for display but sent in
  // full. It is the user's own words, so it gets the muted quote treatment.
  const quoted = m.selection
    ? `<blockquote class="msg-quote">${esc(m.selection.slice(0, 240))}${m.selection.length > 240 ? '…' : ''}</blockquote>`
    : ''
  const shots = (m.images || []).length
    ? '<div class="msg-shots">' + m.images.map((img) => (img.preview
      ? `<img src="${img.preview}" alt="${esc(img.name || '截图')}" />`
      : '<span class="msg-shot-missing" title="这张图没有本地预览">图</span>')).join('') + '</div>'
    : ''
  return `<div class="msg ${m.role}">
    <div class="role">${m.role === 'user' ? '你' : '伴读'}${m.pending ? '<span class="caret"></span>' : ''}</div>
    ${shots}
    <div class="bubble">${quoted}${body}</div>
    ${actions}
  </div>`
}

/** Paint the composer button for the current state.
    Send and stop share one element so nothing shifts when a reply starts. The
    glyph is swapped by replacing the button's content rather than by toggling a
    class or a `hidden` attribute: `<svg hidden>` and a stylesheet rule on the
    same element disagree with each other, and the stop glyph stayed invisible
    while the class said otherwise. */
// The send arrow points up, as DSH's does. Drawn symmetric about x=12 on the
// 24-unit grid so it does not need an optical nudge.
const SEND_GLYPH = '<svg class="send-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5.5M5.5 12L12 5.5l6.5 6.5"/></svg>'
const STOP_GLYPH = '<svg class="stop-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="6.5" y="6.5" width="11" height="11" rx="2"/></svg>'

function updateSendButton() {
  const button = $('#chat-send')
  if (!button) return
  const busy = Boolean(state.busy.chat)
  const wanted = busy ? 'stop' : 'send'
  if (button.dataset.state !== wanted) {
    button.dataset.state = wanted
    button.innerHTML = busy ? STOP_GLYPH : SEND_GLYPH
  }
  button.title = busy ? '停止生成' : '发送 (Enter)'
  button.setAttribute('aria-label', busy ? '停止生成' : '发送')
  button.classList.toggle('is-stop', busy)
  // While idle the button is disabled only when there is nothing to send.
  // A question with an image but no extractable text is legitimate (a scanned
  // datasheet), so the gate is "neither text nor image", not just "no text".
  const hasImages = (state.chatShots || []).length > 0
  button.disabled = busy ? false
    : (!state.paper || (!hasText() && !hasImages) || Boolean(state.shotsPending))
}

/** Show the passage the next question is about, above the composer.
    This replaces the 引用选区 checkbox: the rail now states what is attached
    instead of keeping it in a hidden flag that had to be trusted. */
function renderChatQuote() {
  const box = $('#chat-quote')
  if (!box) return
  const quote = state.chatQuote || ''
  box.hidden = !quote
  const textEl = $('#chat-quote-text')
  if (textEl) textEl.textContent = quote.length > 80 ? quote.slice(0, 80) + '…' : quote
  if (textEl) textEl.title = quote.slice(0, 600)
}

function setChatQuote(text) {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  if (!value) return
  state.chatQuote = value
  // Keep the legacy field in sync: the 划词 card and the note action read it.
  state.selectionText = value
  renderChatQuote()
}

function wireChatQuote() {
  $('#chat-quote-clear')?.addEventListener('click', () => {
    state.chatQuote = ''
    renderChatQuote()
    toast('已取消引用，这条问题不再带上那段原文')
  })
}

function renderChatShots() {
  const box = $('#chat-shots')
  if (!box) return
  const shots = state.chatShots || []
  box.hidden = shots.length === 0
  box.innerHTML = shots.map((shot, i) => `
    <figure class="shot" data-shot="${i}">
      <img src="${shot.preview}" alt="${esc(shot.name || '截图')}" />
      <button type="button" class="shot-x" data-shot-remove="${i}" aria-label="移除这张图">×</button>
      ${shot.uploading ? '<span class="shot-busy">上传中…</span>' : ''}
      ${shot.error ? `<span class="shot-err">${esc(shot.error)}</span>` : ''}
    </figure>`).join('')
  // An image that is still uploading must block sending; fold that into the
  // shared button painter so there is only one place deciding its state.
  state.shotsPending = shots.some((shot) => shot.uploading || shot.error)
  updateSendButton()
}

/** Downscale before upload. A retina page crop is several MB of base64 for no
    benefit: the model downsamples to ~2k px anyway, and a smaller payload keeps
    the upload instant on a slow link. */
async function shrinkImage(file, maxEdge = 1600) {
  const bitmap = await createImageBitmap(file)
  const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height))
  const width = Math.max(1, Math.round(bitmap.width * scale))
  const height = Math.max(1, Math.round(bitmap.height * scale))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  ctx.drawImage(bitmap, 0, 0, width, height)
  bitmap.close?.()
  const mediaType = file.type === 'image/png' ? 'image/png' : 'image/jpeg'
  return { dataUrl: canvas.toDataURL(mediaType, 0.92), mediaType, width, height }
}

async function addChatImages(fileList) {
  if (!state.paper) { toast('先打开一篇论文', 'error'); return }
  const files = [...(fileList || [])].filter((f) => /^image\/(png|jpeg|webp)$/.test(f.type))
  if (!files.length) { toast('只支持 PNG / JPEG / WebP 图片', 'error'); return }
  state.chatShots = state.chatShots || []
  for (const file of files) {
    const entry = { uploading: true, preview: URL.createObjectURL(file), name: file.name }
    state.chatShots.push(entry)
    renderChatShots()
    try {
      const shrunk = await shrinkImage(file)
      const res = await api(`/paper/${state.paper.id}/chat-image`, {
        method: 'POST',
        body: JSON.stringify({ dataUrl: shrunk.dataUrl, name: file.name }),
      })
      Object.assign(entry, res.image, { uploading: false })
    } catch (err) {
      entry.uploading = false
      entry.error = String(err.message || err)
      toast(`图片上传失败：${entry.error}`, 'error')
    }
    renderChatShots()
  }
}

function wireChatImages() {
  const picker = $('#chat-file')
  $('#chat-attach')?.addEventListener('click', () => picker?.click())
  picker?.addEventListener('change', () => {
    addChatImages(picker.files)
    picker.value = ''
  })
  $('#chat-shots')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-shot-remove]')
    if (!btn) return
    const index = Number(btn.dataset.shotRemove)
    const shot = state.chatShots?.[index]
    if (shot?.preview) URL.revokeObjectURL(shot.preview)
    state.chatShots.splice(index, 1)
    renderChatShots()
  })
  // Paste: screenshots are the main source here, so Ctrl+V must work on the
  // composer without a modal in the way.
  $('#chat-input')?.addEventListener('paste', (e) => {
    const items = [...(e.clipboardData?.items || [])].filter((it) => it.type.startsWith('image/'))
    if (!items.length) return
    e.preventDefault()
    addChatImages(items.map((it) => it.getAsFile()).filter(Boolean))
  })
  // Drag & drop onto the chat pane, same path as the file picker.
  const pane = $('[data-pane="chat"]')
  if (pane) {
    pane.addEventListener('dragover', (e) => {
      if (![...(e.dataTransfer?.types || [])].includes('Files')) return
      e.preventDefault()
      pane.classList.add('drop-shots')
    })
    pane.addEventListener('dragleave', () => pane.classList.remove('drop-shots'))
    pane.addEventListener('drop', (e) => {
      if (!e.dataTransfer?.files?.length) return
      e.preventDefault()
      e.stopPropagation()
      pane.classList.remove('drop-shots')
      addChatImages(e.dataTransfer.files)
    })
  }
}

function renderStarters() {
  const box = $('#chat-starters')
  if (state.messages.length || !state.paper) { box.innerHTML = ''; return }
  const suggestions = state.suggestions || []
  box.innerHTML = suggestions.map((s) => `<button data-q="${esc(s.prompt)}">${esc(s.label)}</button>`).join('')
}

/** The durable shape of a screenshot reference. The preview is a blob URL that
    dies with the page; attachmentId is what the host and a later turn need. */
function durableImages(images) {
  return (Array.isArray(images) ? images : [])
    .filter((img) => img?.attachmentId)
    .map((img) => ({
      attachmentId: String(img.attachmentId),
      mediaType: String(img.mediaType || 'image/png'),
      bytes: Number(img.bytes) || 0,
      width: Number(img.width) || 0,
      height: Number(img.height) || 0,
      ...(img.name === undefined ? {} : { name: String(img.name).slice(0, 120) }),
    }))
}

/** A failed or stopped reply is display text, not model memory. This also
    recognises the old, unflagged notices already sitting in saved threads. */
function isFailedAssistant(m) {
  if (m.error) return true
  if (m.role !== 'assistant') return false
  const text = String(m.content || '')
  return text.startsWith('生成失败：')
    || text === '（已停止）'
    || text === '模型没有返回任何内容。再问一次，或换个模型试试。'
}

async function ask(question, seed = null) {
  const text = String(question || '').trim()
  // A regenerate supplies the old turn's quote and pictures directly; a normal
  // send takes whatever is staged above the composer.
  const staged = !seed
  const shots = seed ? (seed.images || []) : (state.chatShots || [])
  // An image with no words is a legitimate question ("这张图在讲什么"), so the
  // empty-text guard only applies when nothing is attached.
  if ((!text && !shots.length) || !state.paper) return
  // A reply that never settled (a stream whose socket stayed open, a failed
  // finally) used to leave this flag set, and every later question returned here
  // in silence: the second and third messages simply did nothing. Treat a stale
  // flag as not-busy instead of blocking the composer forever.
  if (state.busy.chat) {
    const age = Date.now() - (state.busySince || 0)
    if (age > 150000 || !state.chatController) {
      state.busy.chat = false
      state.chatController?.abort?.()
      state.chatController = null
    } else {
      toast('上一条还在生成：点「停止」可以中断，或等一下', 'error')
      return
    }
  }
  // Images are the one path that does not need parsed text: the picture is the
  // context. Text-only questions still require it for retrieval.
  if (!shots.length && !hasText()) { toast('先解析正文才能检索', 'error'); return }
  state.busy.chat = true
  state.busySince = Date.now()
  updateSendButton()
  const controller = new AbortController()
  state.chatController = controller
  // Watchdog: a stalled stream must never lock the composer forever.
  let watchdog = setTimeout(() => controller.abort(), 120000)
  const bump = () => { clearTimeout(watchdog); watchdog = setTimeout(() => controller.abort(), 120000) }
  // Whatever is staged above the composer is what goes with this question.
  const quote = seed ? (seed.selection || '') : (state.chatQuote || '')
  const assistant = { role: 'assistant', content: '', pending: true }
  // Keep the quoted passage on the message itself. It used to live only in the
  // request body, so the transcript showed the question without the text it was
  // asked about and you could not tell what had been quoted.
  const userMessage = {
    role: 'user',
    content: text || '（见截图）',
    images: shots.slice(),
    selection: quote,
  }
  state.messages.push(userMessage)
  state.messages.push(assistant)
  const log = $('#chat-log')
  log.innerHTML = state.messages.map((m) => messageHtml(m)).join('')
  log.scrollTop = log.scrollHeight
  renderStarters()
  const bubble = log.querySelector('.msg.assistant:last-child .bubble')
  const target = bubble?.closest('.msg')?.querySelector('.role')
  let answer = ''
  let doneSeen = false
  let clearedStaged = false
  const clearStaged = () => {
    if (!staged || clearedStaged) return
    clearedStaged = true
    state.chatShots = []
    renderChatShots()
    state.chatQuote = ''
    renderChatQuote()
  }
  try {
    await streamApi(`/paper/${state.paper.id}/chat`, {
      // A picture on its own still needs a question for the retrieval prompt;
      // the model sees the images, the retriever sees this sentence.
      question: text || '请说明这张截图里的内容，涉及公式或表格时逐项解释。',
      images: durableImages(shots),
      mode: 'auto',
      // -2 drops the assistant placeholder appended below; the rest is capped by
      // the same setting the server uses, so the two cannot disagree.
      history: (() => {
        const turns = Number.isFinite(state.config?.historyTurns) ? state.config.historyTurns : 16
        if (!turns) return []
        // One turn is a question plus its answer, and the trailing two entries are
        // the question being sent and its pending placeholder — so the window is
        // 2*turns messages ending two from the end.
        // A quoted passage rides on the message object, not inside its content —
        // so the plain mapping used to drop it, and later turns saw only
        // 「那翻译这段」 with nothing to translate. Rebuild the same
        // 「选中原文 + 问题」 shape the server composes for the current turn,
        // otherwise the model loses the very passage earlier turns were about.
        // A failed exchange is not part of the conversation the model had:
        // its "生成失败：" notice must not come back as a real answer. Drop
        // those before slicing, so they do not consume a memory slot either.
        return state.messages
          .filter((m) => !m.error && !isFailedAssistant(m))
          .slice(-(turns * 2 + 2), -2)
          .map((m) => {
            const images = m.role === 'user' ? durableImages(m.images) : []
            return {
              role: m.role,
              content: m.role === 'user' && m.selection && m.content
                ? `我选中了这段原文：\n"""${m.selection}"""\n\n我的问题：${m.content}`
                : m.content,
              ...(images.length ? { images } : {}),
            }
          })
      })(),
      selection: quote,
      ...(state.chatModel ? (function () {
        const parts = state.chatModel.split('/')
        return { provider: parts[0], model: parts.slice(1).join('/') }
      })() : {}),
    }, (event) => {
      void 0
      if (event.type === 'delta') {
        answer += event.text
        bump()
        if (bubble) bubble.innerHTML = linkCitations(renderMarkdown(answer)) + '<span class="caret"></span>'
        log.scrollTop = log.scrollHeight
      }
      if (event.type === 'done') {
        doneSeen = true
        answer = event.answer || answer
        // Never finish with a blank bubble: an empty answer is a failure to the
        // reader even when the transport called it success.
        if (!answer.trim()) {
          answer = '模型没有返回任何内容。再问一次，或换个模型试试。'
          assistant.error = true
          userMessage.error = true
        }
        assistant.content = answer
        assistant.citations = event.citations || []
        assistant.pending = false
        if (bubble) bubble.innerHTML = linkCitations(renderMarkdown(answer))
        if (target) target.querySelector('.caret')?.remove()
        // The answer is complete: release the composer even if the socket lingers.
        state.busy.chat = false
        state.busySince = 0
        updateSendButton()
        // The message went out; the staged quote and thumbnails have done their job.
        clearStaged()
      }
    }, controller.signal)
    assistant.pending = false
    saveThreads()
  } catch (err) {
    assistant.pending = false
    if (doneSeen && assistant.content) {
      // The complete answer already landed; a transport hiccup afterwards must
      // not replace it with a failure notice or poison the history with one.
      saveThreads()
      return
    }
    if (String(err?.name) === 'AbortError') {
      assistant.content = answer || '（已停止）'
      if (!answer) {
        // A stop before any text is not a model reply: keep it out of memory.
        assistant.error = true
        userMessage.error = true
      }
      if (bubble) bubble.innerHTML = linkCitations(renderMarkdown(assistant.content))
      if (target) target.querySelector('.caret')?.remove()
      saveThreads()
      return
    }
    assistant.content = `生成失败：${err.message || err}`
    // Persist the failed turn so a refresh keeps the reason, but mark it: the
    // next request must not send this notice back as an assistant answer.
    assistant.error = true
    userMessage.error = true
    if (bubble) bubble.innerHTML = `<em>${esc(assistant.content)}</em>`
    saveThreads()
    toast(`对话失败：${err.message || err}`, 'error')
  } finally {
    clearTimeout(watchdog)
    state.busy.chat = false
    state.busySince = 0
    updateSendButton()
    state.chatController = null
    clearStaged()
    renderChat()
    refreshLibrary().catch(() => {})
  }
}

function saveThreads() {
  if (!state.paper) return
  const thread = {
    id: 'main',
    title: state.messages.find((m) => m.role === 'user')?.content?.slice(0, 40) || '新对话',
    updatedAt: Date.now(),
    messages: state.messages
      .filter((m) => !m.pending && (m.role === 'user' || String(m.content || '').trim()))
      .map((m) => {
        // selection and image references must survive a reload, otherwise the
        // next session sees 「那翻译这段」 with no passage and no picture.
        const images = durableImages(m.images)
        return {
          role: m.role,
          content: m.content,
          ...(m.selection ? { selection: String(m.selection) } : {}),
          ...(images.length ? { images } : {}),
          ...(m.error ? { error: true } : {}),
        }
      }),
  }
  const others = (state.threads || []).filter((t) => t.id !== 'main')
  state.threads = [thread, ...others]
  api(`/paper/${state.paper.id}/threads`, { method: 'POST', body: JSON.stringify({ threads: state.threads }) }).catch(() => {})
}

// notes -------------------------------------------------------------------

const saveNotes = debounce(async () => {
  if (!state.paper) return
  $('#notes-state').textContent = '保存中…'
  $('#notes-state').className = 'save-state saving'
  try {
    await api(`/paper/${state.paper.id}/notes`, { method: 'POST', body: JSON.stringify({ markdown: state.notes }) })
    $('#notes-state').textContent = '已保存'
    $('#notes-state').className = 'save-state'
    const paper = state.papers.find((p) => p.id === state.paper.id)
    if (paper) paper.noteUpdatedAt = Date.now()
  } catch {
    $('#notes-state').textContent = '保存失败'
    $('#notes-state').className = 'save-state error'
  }
}, 900)

function appendNote(text) {
  const quote = String(text || '').trim()
  if (!quote) return
  const block = `\n> ${quote.split('\n').join('\n> ')}\n\n`
  state.notes = `${state.notes}${state.notes && !state.notes.endsWith('\n') ? '\n' : ''}${block}`
  $('#notes-editor').value = state.notes
  saveNotes()
  switchTab('notes')
  toast('已记入笔记')
}

// figures -----------------------------------------------------------------

function switchTab(tab) {
  state.tab = tab
  STORE.set('tab', tab)
  $$('.side-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab))
  $$('.pane').forEach((p) => { p.hidden = p.dataset.pane !== tab })
  if (tab === 'discover' && !state.discover.loaded && !state.discover.loading) loadDiscover()
}

async function generateFigure(kind) {
  if (!state.paper || state.busy.figure) return
  if (!hasText()) { toast('先解析正文才能生成图', 'error'); return }
  state.busy.figure = true
  const body = $('#fig-body')
  body.innerHTML = `<p class="fig-hint">正在阅读方法与结构，生成${kind === 'concept' ? '论证地图' : kind === 'compare' ? '方法对照' : '框架图'}…（约 20–60 秒）</p>`
  try {
    const { figure } = await api(`/paper/${state.paper.id}/figure`, {
      method: 'POST',
      body: JSON.stringify({ kind }),
    })
    state.figures = [figure, ...(state.figures || [])]
    renderFigures()
  } catch (err) {
    body.innerHTML = `<p class="fig-hint">生成失败：${esc(err.message || err)}</p>`
    toast(`生成失败：${err.message || err}`, 'error')
  } finally {
    state.busy.figure = false
  }
}

const FIG_HINTS = {
  framework: '框架图：从输入、核心模块到输出的数据流，生成可编辑、可导出的矢量图。',
  concept: '论证地图：把论文的主张、证据和反驳关系画成一张图，用来检查论证结构。',
  compare: '方法对照：把本文方法与相关方法放在同一张图上对比，突出差异。',
}

function renderFigures() {
  const body = $('#fig-body')
  if (!state.figures?.length) {
    const kind = $('#fig-kind')?.value || 'framework'
    body.innerHTML = `<p class="fig-hint">${FIG_HINTS[kind] || FIG_HINTS.framework}</p>`
    return
  }
  const [latest, ...rest] = state.figures
  body.innerHTML = `
    <div class="fig-card">
      <h4>${esc(latest.title)}</h4>
      <div class="sub">${esc(latest.subtitle || '')}</div>
      <div class="fig-svg" id="fig-main">${renderFigureSvg(latest)}</div>
      <p class="fig-zoom-hint">点击图放大查看 · ${latest.nodes?.length ?? 0} 个节点 · ${(latest.groups || []).map((g) => g.label).join(' → ')}</p>
      <div class="fig-actions">
        <button class="ghost-btn sm" data-fig-export="svg">导出 SVG</button>
        <button class="ghost-btn sm" data-fig-export="png">导出 PNG</button>
        <button class="ghost-btn sm" data-fig-regen="${esc(latest.kind || 'framework')}">重画</button>
      </div>
    </div>
    ${rest.length ? `<div class="fig-history"><h5>历史</h5>${rest.map((f) => `
      <div class="fig-card" data-fig-id="${esc(f.id || '')}">
        <h4 style="font-size:13px">${esc(f.title)}</h4>
        <div class="sub">${esc(f.subtitle || '')} · ${timeAgo(f.createdAt)}</div>
        <div class="fig-svg">${renderFigureSvg(f, 0.82)}</div>
      </div>`).join('')}</div>` : ''}`
}

const KIND_STYLE = {
  data: { fill: '#eef3f8', stroke: '#b9cbdc', label: '#1f4e79' },
  module: { fill: '#fffdf8', stroke: '#c9bda9', label: '#2f2a24' },
  loss: { fill: '#fbf3e2', stroke: '#dcc08a', label: '#7a5612' },
  result: { fill: '#eef4ee', stroke: '#b9cfba', label: '#2f5a36' },
  problem: { fill: '#f7eaea', stroke: '#dcb6b4', label: '#7d2b33' },
  insight: { fill: '#f1eef8', stroke: '#c5bade', label: '#453564' },
  limit: { fill: '#f2f0ec', stroke: '#cdc7bd', label: '#5b564e' },
  note: { fill: '#fffdf8', stroke: '#c9bda9', label: '#2f2a24' },
}

/** Deterministic band layout: stages top-to-bottom, nodes left-to-right. */
function renderFigureSvg(spec, scale = 1) {
  const nodes = spec.nodes || []
  const groups = (spec.groups?.length ? spec.groups : [{ id: 'g1', label: '方法' }])
  const W = 680
  const pad = 18
  const gapX = 14
  const headerH = 20
  const nodeH = 62
  const bandGap = 26
  const byGroup = new Map(groups.map((g) => [g.id, []]))
  for (const n of nodes) {
    if (!byGroup.has(n.group)) byGroup.set(n.group, [])
    byGroup.get(n.group).push(n)
  }
  const positions = new Map()
  let y = 12
  const bands = []
  for (const g of groups) {
    const items = byGroup.get(g.id) || []
    if (!items.length) continue
    const cols = items.length <= 3 ? items.length : Math.ceil(items.length / 2)
    const rows = Math.ceil(items.length / cols)
    const innerW = W - pad * 2 - 16
    const nodeW = Math.max(110, Math.floor((innerW - gapX * (cols - 1)) / cols))
    const bandH = headerH + rows * nodeH + (rows - 1) * 10 + 10
    bands.push({ group: g, y, h: bandH, items, cols, rows, nodeW })
    for (let i = 0; i < items.length; i++) {
      const row = Math.floor(i / cols)
      const col = i % cols
      const inRow = Math.min(cols, items.length - row * cols)
      const rowPad = (innerW - (inRow * nodeW + (inRow - 1) * gapX)) / 2
      positions.set(items[i].id, {
        x: pad + 8 + rowPad + col * (nodeW + gapX),
        y: y + headerH + 4 + row * (nodeH + 10),
        w: nodeW,
        h: nodeH,
      })
    }
    y += bandH + bandGap
  }
  const H = y + 20

  const arrow = (a, b, style) => {
    const from = positions.get(a)
    const to = positions.get(b)
    if (!from || !to) return ''
    const dash = style === 'dashed' ? ' stroke-dasharray="4 4"' : ''
    const sameRow = Math.abs(from.y - to.y) < 8
    if (sameRow && from.x < to.x) {
      const x1 = from.x + from.w
      const y1 = from.y + from.h / 2
      const x2 = to.x - 4
      return `<path d="M${x1} ${y1} H${x2}" fill="none" stroke="#a2937c" stroke-width="1.3"${dash} marker-end="url(#arrow)"/>`
    }
    const x1 = from.x + from.w / 2
    const y1 = from.y + from.h
    const x2 = to.x + to.w / 2
    const y2 = to.y - 3
    if (y2 <= y1 + 4) {
      // Upward/back edge: route around the right side.
      const midX = Math.max(from.x + from.w, to.x + to.w) + 16
      return `<path d="M${x1} ${y1 - from.h / 2} H${midX} V${to.y + to.h / 2} H${to.x + to.w + 3}" fill="none" stroke="#a2937c" stroke-width="1.3"${dash} marker-end="url(#arrow)"/>`
    }
    const midY = (y1 + y2) / 2
    return `<path d="M${x1} ${y1 + 2} V${midY} H${x2} V${y2}" fill="none" stroke="#a2937c" stroke-width="1.3"${dash} marker-end="url(#arrow)"/>`
  }

  const wrapText = (text, maxChars, maxLines) => {
    const chars = [...String(text)]
    const lines = []
    for (let i = 0; i < chars.length && lines.length < maxLines; i += maxChars) {
      lines.push(chars.slice(i, i + maxChars).join(''))
    }
    if ([...String(text)].length > maxChars * maxLines) lines[maxLines - 1] = lines[maxLines - 1].slice(0, -1) + '…'
    return lines
  }

  const bandSvg = bands.map((band, index) => {
    const style = KIND_STYLE[band.items[0]?.kind] || KIND_STYLE.module
    return `<g>
      <rect x="${pad}" y="${band.y}" width="${W - pad * 2}" height="${band.h}" rx="10"
        fill="${style.fill}" fill-opacity="0.42" stroke="${style.stroke}" stroke-opacity="0.55" stroke-dasharray="3 3"/>
      <text x="${pad + 12}" y="${band.y + 14}" font-size="10.5" fill="#8a7f6d"
        letter-spacing="1.4" font-family="'Segoe UI','PingFang SC',sans-serif">${esc(String(band.group.label || '').toUpperCase())}</text>
    </g>`
  }).join('')

  const nodeSvg = nodes.map((n) => {
    const p = positions.get(n.id)
    if (!p) return ''
    const style = KIND_STYLE[n.kind] || KIND_STYLE.module
    const lines = wrapText(n.label, Math.max(7, Math.floor((p.w - 22) / 13)), 2)
    const descLines = n.desc ? wrapText(n.desc, Math.max(9, Math.floor((p.w - 22) / 10.6)), 2) : []
    const textY = p.y + 20 + (lines.length === 1 ? 8 : 0)
    const label = lines.map((line, i) => `<text x="${p.x + p.w / 2}" y="${textY + i * 15}" text-anchor="middle"
      font-size="12.4" font-weight="600" fill="${style.label}" font-family="'PingFang SC','Segoe UI',sans-serif">${esc(line)}</text>`).join('')
    const desc = descLines.map((line, i) => `<text x="${p.x + p.w / 2}" y="${textY + lines.length * 15 + 2 + i * 12}" text-anchor="middle"
      font-size="9.8" fill="#7d7364" font-family="'PingFang SC','Segoe UI',sans-serif">${esc(line)}</text>`).join('')
    return `<g class="fig-node" data-node="${esc(n.id)}">
      <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="7" fill="#fffdf8" stroke="${style.stroke}" stroke-width="1.1"/>
      <rect x="${p.x}" y="${p.y}" width="3" height="${p.h}" rx="1.5" fill="${style.label}" opacity="0.55"/>
      ${label}${desc}
    </g>`
  }).join('')

  const edgeSvg = (spec.edges || []).map((e) => arrow(e.from, e.to, e.style)).join('')

  return `<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" role="img" style="max-width:${Math.round(scale * 100)}%">
    <defs>
      <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M0 0 L10 5 L0 10 z" fill="#a2937c"/>
      </marker>
    </defs>
    <rect x="0" y="0" width="${W}" height="${H}" fill="#fdfbf6"/>
    ${bandSvg}
    ${edgeSvg}
    ${nodeSvg}
  </svg>`
}

function openFigureModal(svgEl, title) {
  if (!svgEl) return
  const body = $('#fig-modal-body')
  body.innerHTML = ''
  const clone = svgEl.cloneNode(true)
  clone.removeAttribute('style')
  body.appendChild(clone)
  $('#fig-modal-title').textContent = title || '框架图'
  $('#fig-modal').hidden = false
}

function exportFigure(kind, svgEl = null) {
  const svg = svgEl || $('#fig-main')?.querySelector('svg')
  if (!svg) return
  if (kind === 'svg') {
    const blob = new Blob([svg.outerHTML], { type: 'image/svg+xml' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${(state.paper?.title || 'figure').slice(0, 40)}-${state.figures[0]?.kind || 'framework'}.svg`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 3000)
    return
  }
  const data = new XMLSerializer().serializeToString(svg)
  const image = new Image()
  const url = URL.createObjectURL(new Blob([data], { type: 'image/svg+xml' }))
  image.onload = () => {
    const ratio = 2
    const canvas = document.createElement('canvas')
    canvas.width = image.width * ratio
    canvas.height = image.height * ratio
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#fdfbf6'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
    const a = document.createElement('a')
    a.href = canvas.toDataURL('image/png')
    a.download = `${(state.paper?.title || 'figure').slice(0, 40)}.png`
    a.click()
    URL.revokeObjectURL(url)
  }
  image.src = url
}

// ── 10. wiring + boot ─────────────────────────────────────────────────────

/** Two-step delete: the first click arms the button, the second removes. */
async function requestDeletePaper(id, button) {
  if (!id) return
  const paper = state.papers.find((p) => p.id === id)
  if (button.dataset.armed === '1') {
    button.disabled = true
    button.textContent = '…'
    try {
      await api('/paper/' + id, { method: 'DELETE' })
      state.papers = state.papers.filter((p) => p.id !== id)
      if (state.activeId === id) {
        state.paper = null
        state.activeId = null
        state.text = null
        state.translations = {}
        state.messages = []
        state.notes = ''
        state.figures = []
        renderReader()
        renderChat()
      }
      renderLibrary()
      toast('已删除：' + (paper?.title || id))
      refreshLibrary().catch(() => {})
    } catch (err) {
      toast('删除失败：' + (err.message || err), 'error')
      button.disabled = false
      button.textContent = '删除'
      delete button.dataset.armed
    }
    return
  }
  button.dataset.armed = '1'
  button.classList.add('confirm')
  const label = button.querySelector('span.arm')
  if (label) label.textContent = '确认删除？'
  else button.insertAdjacentHTML('beforeend', '<span class="arm">确认删除？</span>')
  clearTimeout(button._armTimer)
  button._armTimer = setTimeout(() => {
    delete button.dataset.armed
    button.classList.remove('confirm')
    button.querySelector('span.arm')?.remove()
  }, 3500)
}

/**
 * Move one paper into a folder (or out of every folder when `folderId` is null).
 *
 * The server has always accepted `folderId` through POST /paper/:id/meta — only
 * the UI never sent it, which left folders impossible to fill and therefore
 * pointless. Optimistic update: the card moves immediately, and a failure rolls
 * the list back to whatever the server reports.
 *
 * @param paperId - paper to move.
 * @param folderId - destination folder id, or null for 全部文献.
 */
async function movePaperToFolder(paperId, folderId) {
  if (!paperId) return
  const paper = state.papers.find((p) => p.id === paperId)
  if (!paper) return
  const from = paper.folderId ?? null
  const to = folderId || null
  if (from === to) return
  const folderName = to ? (state.folders.find((f) => f.id === to)?.name || '专题') : '全部文献'
  // Optimistic: dragging should feel instant, not wait for a round trip.
  paper.folderId = to
  renderLibrary()
  try {
    await api(`/paper/${paperId}/meta`, {
      method: 'POST',
      body: JSON.stringify({ folderId: to }),
    })
    toast(`已移到「${folderName}」`)
    refreshLibrary().catch(() => {})
  } catch (err) {
    paper.folderId = from
    renderLibrary()
    toast('移动失败：' + (err.message || err), 'error')
  }
}

/** Delete a folder, with the same two-step arm/confirm as deleting a paper. */
async function requestDeleteFolder(id, button) {
  if (!id) return
  const folder = state.folders.find((f) => f.id === id)
  const count = state.papers.filter((p) => p.folderId === id).length
  if (button.dataset.armed !== '1') {
    button.dataset.armed = '1'
    button.classList.add('confirm')
    const label = button.querySelector('span.arm')
    const text = count ? `删除？${count} 篇将移出` : '确认删除？'
    if (label) label.textContent = text
    else button.insertAdjacentHTML('beforeend', `<span class="arm">${esc(text)}</span>`)
    clearTimeout(button._armTimer)
    button._armTimer = setTimeout(() => {
      delete button.dataset.armed
      button.classList.remove('confirm')
      button.querySelector('span.arm')?.remove()
    }, 4000)
    return
  }
  clearTimeout(button._armTimer)
  button.disabled = true
  try {
    await api(`/folders/${id}`, { method: 'DELETE' })
    // The server detaches the papers instead of deleting them: mirror that.
    for (const p of state.papers) if (p.folderId === id) p.folderId = null
    state.folders = state.folders.filter((f) => f.id !== id)
    const set = new Set(state.collapsed)
    set.delete(id)
    state.collapsed = [...set]
    STORE.set('collapsedFolders', state.collapsed)
    renderLibrary()
    toast('已删除专题' + (folder ? '：' + folder.name : '') + (count ? `，${count} 篇已移回全部文献` : ''))
    refreshLibrary().catch(() => {})
  } catch (err) {
    button.disabled = false
    toast('删除专题失败：' + (err.message || err), 'error')
  }
}

async function openPaper(id) {
  state.activeId = id
  STORE.set('lastPaper', id)
  renderLibrary()
  const data = await api(`/paper/${id}`)
  state.paper = data.paper
  state.notes = data.notes || ''
  state.translationModels = data.translationModels || []
  state.babeldoc = data.babeldoc || null
  state.pdfVariant = 'source'
  state.figures = data.figures?.items || []
  state.threads = data.chats?.threads || []
  state.suggestions = data.suggestions || []
  state.messages = (state.threads.find((t) => t.id === 'main')?.messages || []).map((m) => ({ ...m }))
  $('#notes-editor').value = state.notes
  $('#notes-preview').innerHTML = renderMarkdown(state.notes)
  state.text = null
  state.translations = {}
  state.discover = { loading: false, loaded: false, related: [], trending: [], at: 0, error: null }
  if (data.hasText) {
    const [text, zh] = await Promise.all([
      api(`/paper/${id}/text`),
      api(`/paper/${id}/zh?target=${encodeURIComponent(targetLang())}`).catch(() => ({ entries: {} })),
    ])
    state.text = text
    state.translations = zh.entries || {}
  }
  setMode(state.mode)
  renderReader()
  renderChat()
  renderFigures()
  switchTab(state.tab)
  // Each paper remembers its own last page, so switching A→B→A lands where you
  // left off in each. Restored after the sheets exist, which renderReader has
  // just done.
  const saved = Number(STORE.get(bookmarkKey(id), 0))
  if (saved > 0) {
    const tryRestore = (attempt) => {
      if (state.paper?.id !== id) return
      if (jumpToPage(saved, { smooth: false })) {
        toast(`已回到上次阅读的第 ${saved} 页`)
        return
      }
      if (attempt < 8) setTimeout(() => tryRestore(attempt + 1), 250)
    }
    setTimeout(() => tryRestore(0), 200)
  }
  if (!data.hasText) parsePaper(id)
}

function wire() {
  // top bar
  $('#btn-sidebar').onclick = () => {
    state.railHidden = !state.railHidden
    STORE.set('railHidden', state.railHidden)
    $('#rail').classList.toggle('collapsed', state.railHidden)
  }
  $$('#mode-switch button').forEach((b) => {
    b.onclick = () => { setMode(b.dataset.mode); applyModeVisibility() }
  })
  // One translate entry: the main button continues where the last run stopped,
  // the caret opens the other routes (full redo, BabelDOC re-layout, export).
  // They used to be three separate buttons whose labels all read "翻译…".
  $('#btn-translate-all').onclick = () => {
    // Mid-run the main button means "stop", exactly as its label says. Three
    // routes share one run slot, so starting a different kind of pass while one
    // is running would have to kill it — that belongs to the 停止 entry only.
    if (state.busy.translate) { translateAll({ stop: true }); return }
    translateAll({ onlyMissing: true })
  }
  const menu = $('#translate-menu')
  const menuCaret = $('#btn-translate-menu')
  const closeMenu = () => {
    if (!menu || menu.hidden) return
    menu.hidden = true
    menuCaret?.setAttribute('aria-expanded', 'false')
    $('#translate-split')?.classList.remove('open')
  }
  const openMenu = () => {
    if (!menu) return
    syncTranslateMenu()
    menu.hidden = false
    menuCaret?.setAttribute('aria-expanded', 'true')
    $('#translate-split')?.classList.add('open')
  }
  menuCaret?.addEventListener('click', (e) => {
    e.stopPropagation()
    if (menu?.hidden) openMenu()
    else closeMenu()
  })
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#translate-split')) closeMenu()
  })
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu() })
  menu?.addEventListener('click', (e) => {
    const row = e.target.closest('[data-translate]')
    if (!row) return
    closeMenu()
    const kind = row.dataset.translate
    if (kind === 'missing') translateAll({ onlyMissing: true })
    else if (kind === 'redo') translateAll({ force: true })
    else if (kind === 'retranslate') translateAll({ force: true })
    else if (kind === 'babeldoc') runBabeldoc()
    else if (kind === 'export') exportParallel()
    else if (kind === 'stop') translateAll({ stop: true })
  })
  $('#btn-settings').onclick = () => openSettings()
  $('#settings-close').onclick = () => { $('#settings').hidden = true }
  $$('#settings .settings-nav-item').forEach((button) => {
    button.onclick = () => showSettingsPane(button.dataset.settingsPane)
  })
  $('#settings').onclick = (e) => { if (e.target.id === 'settings') $('#settings').hidden = true }

  // library
  $('#search').oninput = debounce((e) => { state.query = e.target.value; renderLibrary() }, 120)
  $('#btn-import').onclick = () => {
    $('#import-dialog').hidden = false
    setTimeout(() => $('#import-url-input')?.focus(), 40)
  }
  $('#import-dialog-close').onclick = () => { $('#import-dialog').hidden = true }
  $('#import-dialog').addEventListener('mousedown', (e) => {
    if (e.target.id === 'import-dialog') $('#import-dialog').hidden = true
  })
  $('#import-url-form').onsubmit = (e) => {
    e.preventDefault()
    const value = $('#import-url-input').value.trim()
    if (!value) return
    $('#import-dialog').hidden = true
    $('#import-url-input').value = ''
    importUrl(value)
  }
  $('#import-pick-file').onclick = () => {
    $('#import-dialog').hidden = true
    $('#file-input').click()
  }
  $('#btn-browse').onclick = () => $('#file-input').click()
  $('#file-input').onchange = (e) => { importFiles(e.target.files); e.target.value = '' }
  $('#btn-new-folder').onclick = () => {
    const form = $('#new-folder-form')
    form.hidden = !form.hidden
    if (!form.hidden) setTimeout(() => $('#new-folder-name')?.focus(), 30)
  }
  $('#new-folder-cancel').onclick = () => {
    $('#new-folder-form').hidden = true
    $('#new-folder-name').value = ''
  }
  $('#new-folder-form').onsubmit = async (e) => {
    e.preventDefault()
    const name = $('#new-folder-name').value.trim()
    if (!name) return
    try {
      await api('/folders', { method: 'POST', body: JSON.stringify({ name }) })
      $('#new-folder-form').hidden = true
      $('#new-folder-name').value = ''
      await refreshLibrary()
      toast('已创建专题：' + name)
    } catch (err) {
      toast('创建失败：' + (err.message || err), 'error')
    }
  }
  $('#url-form').onsubmit = (e) => { e.preventDefault(); importUrl($('#url-input').value); $('#url-input').value = '' }

  // A folder row is role=button, so Enter and Space must toggle it like a click.
  // The rename form lives inside a clickable card, so its submit and cancel are
  // handled here and never bubble to the card.
  $('#library-list').addEventListener('submit', async (e) => {
    const form = e.target.closest('[data-rename-form]')
    if (!form) return
    e.preventDefault()
    e.stopPropagation()
    const id = form.dataset.renameForm
    const input = form.querySelector('[data-rename-input]')
    const title = String(input?.value || '').trim()
    if (!title) { toast('标题不能为空', 'error'); input?.focus(); return }
    try {
      await api(`/paper/${id}/meta`, { method: 'POST', body: JSON.stringify({ title }) })
      const paper = state.papers.find((p) => p.id === id)
      if (paper) paper.title = title
      if (state.paper?.id === id) state.paper.title = title
      state.renamingId = null
      renderLibrary()
      // The reader's breadcrumb shows the same title, so refresh it too.
      if (state.paper?.id === id) $('#crumb').innerHTML = `<b>${esc(state.paper.title || '')}</b>`
      toast('已重命名')
    } catch (err) {
      toast(`重命名失败：${err.message || err}`, 'error')
    }
  })

  $('#library-list').addEventListener('click', (e) => {
    const cancel = e.target.closest('[data-rename-cancel]')
    if (!cancel) return
    e.preventDefault()
    e.stopPropagation()
    state.renamingId = null
    renderLibrary()
  })

  $('#library-list').addEventListener('keydown', (e) => {
    // Escape abandons an in-place edit.
    if (e.key === 'Escape' && e.target.closest?.('[data-rename-input]')) {
      e.preventDefault()
      state.renamingId = null
      renderLibrary()
      return
    }
    // Enter inside the rename input belongs to the form, not to the folder row.
    if (e.target.closest?.('[data-rename-input]')) return
    if (e.key !== 'Enter' && e.key !== ' ') return
    const row = e.target.closest?.('[data-folder-toggle]')
    if (!row) return
    e.preventDefault()
    row.click()
  })

  $('#library-list').onclick = async (e) => {
    const delFolder = e.target.closest('[data-folder-delete]')
    if (delFolder) {
      e.stopPropagation()
      requestDeleteFolder(delFolder.dataset.folderDelete, delFolder)
      return
    }
    const rename = e.target.closest('[data-folder-rename]')
    if (rename) {
      e.stopPropagation()
      const name = prompt('新名称')
      if (name) { await api(`/folders/${rename.dataset.folderRename}`, { method: 'POST', body: JSON.stringify({ name }) }); await refreshLibrary() }
      return
    }
    const addChild = e.target.closest('[data-folder-add]')
    if (addChild) {
      e.stopPropagation()
      const name = prompt('子专题名称')
      if (!name) return
      try {
        await api('/folders', { method: 'POST', body: JSON.stringify({ name, parentId: addChild.dataset.folderAdd }) })
        // A new child under a collapsed parent would be invisible; open it.
        const parentId = addChild.dataset.folderAdd
        state.collapsed = state.collapsed.filter((id) => id !== String(parentId))
        STORE.set('collapsedFolders', state.collapsed)
        await refreshLibrary()
        toast(`已在下面建立「${name}」`)
      } catch (err) {
        toast(`新建子专题失败：${err.message || err}`, 'error')
      }
      return
    }
    const renameBtn = e.target.closest('[data-paper-rename]')
    if (renameBtn) {
      e.stopPropagation()
      state.renamingId = renameBtn.dataset.paperRename
      renderLibrary()
      // Focus after the re-render, with the text selected so a paste replaces it.
      requestAnimationFrame(() => {
        const input = document.querySelector('[data-rename-input]')
        if (input) { input.focus(); input.select() }
      })
      return
    }
    const unfile = e.target.closest('[data-paper-unfile]')
    if (unfile) {
      e.stopPropagation()
      movePaperToFolder(unfile.dataset.paperUnfile, null)
      return
    }
    const toggle = e.target.closest('[data-folder-toggle]')
    if (toggle) {
      const id = toggle.dataset.folderToggle
      const set = new Set(state.collapsed)
      if (set.has(id)) set.delete(id); else set.add(id)
      state.collapsed = [...set]
      STORE.set('collapsedFolders', state.collapsed)
      renderLibrary()
      return
    }
    const del = e.target.closest('[data-del-paper]')
    if (del) {
      e.stopPropagation()
      requestDeletePaper(del.dataset.delPaper, del)
      return
    }
    // A click inside the rename form belongs to the form. Without this the card
    // handler below opens the paper, which re-renders the library and destroys the
    // form *before* the browser applies the click's default action — so the submit
    // never fired and the reader appeared to reload instead.
    if (e.target.closest('.paper-rename')) return
    const card = e.target.closest('[data-paper]')
    if (card) openPaper(card.dataset.paper)
  }

  // ── drag a paper onto a folder row ──────────────────────────────────────
  // The window-level handlers below exist to import files dropped anywhere. A
  // dragged *paper card* carries no files, so it must be routed to the folder
  // drop target instead of being swallowed by the import path.
  const paperDragId = (e) => e.dataTransfer?.getData('text/x-ps-paper') || state.dragPaper || null
  $('#library-list').addEventListener('dragstart', (e) => {
    const card = e.target.closest('[data-paper]')
    if (!card) return
    state.dragPaper = card.dataset.paper
    e.dataTransfer.effectAllowed = 'move'
    // A private type so the window-level import handler can tell a paper drag
    // from a file drag; text/plain keeps it working across browsers.
    e.dataTransfer.setData('text/x-ps-paper', card.dataset.paper)
    e.dataTransfer.setData('text/plain', card.querySelector('.paper-title')?.textContent || '')
    card.classList.add('dragging')
  })
  $('#library-list').addEventListener('dragend', () => {
    state.dragPaper = null
    $$('#library-list .dragging').forEach((n) => n.classList.remove('dragging'))
    $$('#library-list .drop-on').forEach((n) => n.classList.remove('drop-on'))
  })
  $('#library-list').addEventListener('dragover', (e) => {
    if (!paperDragId(e)) return
    const target = e.target.closest('[data-drop-folder]')
    if (!target) return
    e.preventDefault()          // required to allow the drop
    e.stopPropagation()         // keep the window-level import handler out
    e.dataTransfer.dropEffect = 'move'
    $$('#library-list .drop-on').forEach((n) => { if (n !== target) n.classList.remove('drop-on') })
    target.classList.add('drop-on')
  })
  $('#library-list').addEventListener('dragleave', (e) => {
    const target = e.target.closest('[data-drop-folder]')
    if (target) target.classList.remove('drop-on')
  })
  $('#library-list').addEventListener('drop', (e) => {
    const paperId = paperDragId(e)
    const target = e.target.closest('[data-drop-folder]')
    if (!paperId || !target) return
    e.preventDefault()
    e.stopPropagation()
    target.classList.remove('drop-on')
    movePaperToFolder(paperId, target.dataset.dropFolder || null)
    state.dragPaper = null
  })

  // drop zone
  const drop = $('#drop')
  // A dragged paper card carries no files. Letting it reach these handlers used
  // to pop the import overlay and then scold the user with "只支持 PDF 文件".
  const isFileDrag = (e) => !paperDragId(e) && (e.dataTransfer?.types || []).includes('Files')
  ;['dragenter', 'dragover'].forEach((type) => drop.addEventListener(type, (e) => {
    if (!isFileDrag(e)) return
    e.preventDefault()
    drop.classList.add('over')
  }))
  ;['dragleave', 'drop'].forEach((type) => drop.addEventListener(type, (e) => { e.preventDefault(); drop.classList.remove('over') }))
  drop.addEventListener('drop', (e) => { if (isFileDrag(e)) importFiles(e.dataTransfer.files) })
  window.addEventListener('dragover', (e) => e.preventDefault())
  window.addEventListener('drop', (e) => {
    if (paperDragId(e)) { e.preventDefault(); return }
    e.preventDefault()
    if (e.dataTransfer?.files?.length) importFiles(e.dataTransfer.files)
  })

  // reader toolbar (delegated: the reader is re-rendered constantly)
  $('#reader-scroll').addEventListener('click', (e) => {
    const zoomBtn = e.target.closest('[data-zoom]')
    if (zoomBtn) {
      const action = zoomBtn.dataset.zoom
      if (action === 'in') setPdfZoom((state.pdf.zoom || 1) * 1.2)
      else if (action === 'out') setPdfZoom((state.pdf.zoom || 1) / 1.2)
      else if (action === 'fit') setPdfZoom(1)
      else setPdfZoom(1 / (state.pdf.fit || 1))
      return
    }
    if (e.target.closest('[data-reparse]')) { parsePaper(state.paper.id); return }
    const pageBtn = e.target.closest('[data-translate-page]')
    if (pageBtn) {
      const page = Number(pageBtn.dataset.translatePage)
      const ids = pageParagraphs(page).filter((p) => !translationOf(p)).map((p) => p.i)
      if (ids.length) translateAll({ ids })
      return
    }
    const variantBtn = e.target.closest('[data-variant]')
    if (variantBtn) {
      state.pdfVariant = variantBtn.dataset.variant
      renderReader({ anchor: captureScrollAnchor() })
      return
    }
    if (e.target.closest('[data-retry-pdf]')) {
      pdfCache.doc = null
      pdfCache.paperId = null
      renderReader()
      return
    }
    if (e.target.id === 'btn-parse') { parsePaper(state.paper.id); return }
    const cite = e.target.closest('.cite')
    if (cite) { if (!jumpToPage(Number(cite.dataset.page))) toast(`第 ${cite.dataset.page} 页的段落不在当前视图里`) }
  })


  // chat
  $('#chat-form').onsubmit = (e) => {
    e.preventDefault()
    const value = $('#chat-input').value
    $('#chat-input').value = ''
    ask(value)
  }
  $('#chat-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      $('#chat-form').requestSubmit()
    }
  })
  $('#chat-input').addEventListener('input', (e) => {
    e.target.style.height = 'auto'
    e.target.style.height = `${Math.min(140, e.target.scrollHeight)}px`
  })
  $('#chat-starters').onclick = (e) => {
    const btn = e.target.closest('[data-q]')
    if (btn) ask(btn.dataset.q)
  }
  $('#chat-log').onclick = async (e) => {
    const action = e.target.closest('[data-msg-act]')?.dataset.msgAct
    if (!action) {
      const cite = e.target.closest('.cite')
      if (cite) jumpToPage(Number(cite.dataset.page))
      return
    }
    if (action === 'copy') {
      const index = [...$$('.msg.assistant')].indexOf(e.target.closest('.msg'))
      const message = $$('.msg.assistant')[index]
      const text = message?.querySelector('.bubble')?.innerText || ''
      try { await navigator.clipboard.writeText(text); toast('已复制') } catch { toast('复制失败', 'error') }
      return
    }
    if (action === 'regen') {
      if (state.busy.chat) return
      // Regenerate the clicked answer from its own question, keeping the quote
      // and screenshots that question was asked with. The old code popped only
      // the trailing turn, so clicking an earlier answer rewrote the last one.
      const clicked = [...$('#chat-log').children].indexOf(e.target.closest('.msg'))
      let userIndex = -1
      for (let i = clicked >= 0 ? clicked : state.messages.length - 1; i >= 0; i--) {
        if (state.messages[i]?.role === 'user') { userIndex = i; break }
      }
      if (userIndex < 0) return
      const userMessage = state.messages[userIndex]
      state.messages.splice(userIndex)
      renderChat()
      // The stored text is the display placeholder when the question was a
      // picture; let ask() supply its usual fallback question instead.
      const question = userMessage.content === '（见截图）' ? '' : String(userMessage.content || '')
      ask(question, {
        selection: userMessage.selection || '',
        images: (userMessage.images || []).slice(),
      })
    }
  }

  // The send button is also the stop button: while a reply streams, clicking it
  // aborts instead of submitting.
  $('#chat-send').addEventListener('click', (e) => {
    if (!state.busy.chat) return
    e.preventDefault()
    state.chatController?.abort()
    toast('已停止生成')
  })

  $('#chat-clear').onclick = () => {
    state.messages = []
    saveThreads()
    renderChat()
  }

  // notes
  $('#notes-editor').addEventListener('input', (e) => {
    state.notes = e.target.value
    saveNotes()
    if (!$('#notes-preview').hidden) $('#notes-preview').innerHTML = renderMarkdown(state.notes)
  })
  $('#notes-preview-toggle').onclick = () => {
    const preview = $('#notes-preview')
    const editor = $('#notes-editor')
    preview.hidden = !preview.hidden
    editor.hidden = !editor.hidden
    preview.innerHTML = renderMarkdown(state.notes)
  }
  $('#notes-export').onclick = () => {
    const blob = new Blob([state.notes], { type: 'text/markdown;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${(state.paper?.title || 'paper').slice(0, 50)}-笔记.md`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 3000)
  }

  // figures
  $('#fig-generate').onclick = () => {
    const kind = $('#fig-kind')?.value || 'framework'
    generateFigure(kind)
  }
  $('#fig-kind').onchange = () => {
    // Keep the hint in step with the choice; a stale 框架图 hint under a
    // 论证地图 selection was the sort of small lie that made the panel feel
    // unreliable.
    const body = $('#fig-body')
    if (body && !state.figures?.length) {
      const hint = body.querySelector('.fig-hint')
      const kind = $('#fig-kind').value || 'framework'
      if (hint) hint.textContent = FIG_HINTS[kind] || FIG_HINTS.framework
    }
  }
  $('#fig-body').onclick = (e) => {
    const exportBtn = e.target.closest('[data-fig-export]')
    if (exportBtn) { exportFigure(exportBtn.dataset.figExport); return }
    const regen = e.target.closest('[data-fig-regen]')
    if (regen) { generateFigure(regen.dataset.figRegen); return }
    const svgHost = e.target.closest('.fig-svg')
    if (svgHost) {
      const svg = svgHost.querySelector('svg')
      const title = svgHost.closest('.fig-card')?.querySelector('h4')?.textContent || '框架图'
      openFigureModal(svg, title)
    }
  }

  // figure zoom modal
  $('#fig-modal-close').onclick = () => { $('#fig-modal').hidden = true }
  $('#fig-modal').onclick = (e) => { if (e.target.id === 'fig-modal') $('#fig-modal').hidden = true }
  $('#fig-modal-svg').onclick = () => exportFigure('svg', $('#fig-modal-body svg'))
  $('#fig-modal-png').onclick = () => exportFigure('png', $('#fig-modal-body svg'))

  // tabs
  $$('.side-tabs button').forEach((b) => { b.onclick = () => switchTab(b.dataset.tab) })

  // discovery
  wireModelPicker()
  $('#discover-refresh').onclick = () => loadDiscover(true)
  $('#discover-body').onclick = async (e) => {
    const btn = e.target.closest('[data-import]')
    if (!btn) return
    const id = btn.dataset.import
    btn.disabled = true
    const label = btn.textContent
    btn.textContent = '导入中…'
    try {
      await importUrl(`https://arxiv.org/pdf/${id}`)
    } finally {
      btn.disabled = false
      btn.textContent = label
    }
  }

  // keyboard
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const dialog = $('#import-dialog')
      if (dialog && !dialog.hidden) { dialog.hidden = true; return }
      if (document.activeElement?.id === 'search') { $('#search').value = ''; state.query = ''; renderLibrary(); return }
    }
    if ((e.key === 'Enter' || e.key === ' ') && document.activeElement?.classList?.contains('paper-card')) {
      e.preventDefault()
      openPaper(document.activeElement.dataset.paper)
      return
    }
    if (e.key === 'Escape') { $('#settings').hidden = true; $('#sel-card').hidden = true }
    if ((e.metaKey || e.ctrlKey) && e.key === 'k') { e.preventDefault(); $('#search').focus() }
  })
}

/** Switch the settings panel to one category.
    Called when the panel opens and whenever a nav item is clicked. Remembering
    the last category means reopening settings lands where you left off, which is
    what the DSH panel does. */
function showSettingsPane(name) {
  const wanted = name || STORE.get('settingsPane', 'model')
  const items = $$('#settings .settings-nav-item')
  const panes = $$('#settings .settings-pane')
  if (!items.length || !panes.length) return
  const exists = items.some((b) => b.dataset.settingsPane === wanted)
  const target = exists ? wanted : items[0].dataset.settingsPane
  items.forEach((b) => b.setAttribute('aria-selected', String(b.dataset.settingsPane === target)))
  panes.forEach((pane) => { pane.hidden = pane.dataset.paneFor !== target })
  STORE.set('settingsPane', target)
  // A pane that was hidden while its inputs were measured can leave the prompt
  // editor with stale widths; re-render it now that it is on screen.
  if (target === 'chat' || target === 'translate') renderPromptEditor()
}

/** Which prompts belong to which settings category.
    The three translation instructions live under 翻译 next to the style and
    discipline they depend on; the chat instruction lives under 对话 next to the
    memory setting. Putting all four in one list meant reading a translation
    prompt while looking for a chat setting. */
const PROMPT_PANES = {
  translate: { host: 'prompt-editor-translate', keys: ['translate', 'selection', 'glossary'] },
  chat: { host: 'prompt-editor-chat', keys: ['chat'] },
}

/** The prompt editors in settings.
    Each box holds the exact instruction text that reaches the model; an empty
    box means "use the built-in". Showing the default as the starting value means
    a small edit does not require retyping the whole prompt. */
function renderPromptEditor() {
  const cfg = state.config || {}
  const defaults = cfg.promptDefaults || {}
  const labels = cfg.promptLabels || {}
  const custom = cfg.prompts || {}

  for (const { host, keys } of Object.values(PROMPT_PANES)) {
    const box = $(`#${host}`)
    if (!box) continue
    const available = keys.filter((key) => defaults[key])
    if (!available.length) { box.innerHTML = '<p class="field-hint">提示词信息不可用。</p>'; continue }
    box.innerHTML = available.map((key) => {
      const meta = labels[key] || {}
      const changed = Boolean(custom[key] && custom[key].trim())
      const value = changed ? custom[key] : (defaults[key] || '')
      return `<details class="prompt-item" data-prompt-item="${key}"${changed ? ' open' : ''}>
        <summary>
          <span class="prompt-name">${esc(meta.label || key)}</span>
          <span class="prompt-badge"${changed ? '' : ' hidden'}>已修改</span>
        </summary>
        <p class="field-hint">${esc(meta.hint || '')}</p>
        <textarea data-prompt="${key}" rows="7" spellcheck="false">${esc(value)}</textarea>
        <div class="prompt-actions">
          <button type="button" class="ghost-btn sm" data-prompt-reset="${key}">恢复默认</button>
        </div>
      </details>`
    }).join('')

    box.querySelectorAll('[data-prompt-reset]').forEach((btn) => {
      btn.onclick = () => {
        const key = btn.dataset.promptReset
        const area = box.querySelector(`textarea[data-prompt="${key}"]`)
        if (area) area.value = defaults[key] || ''
        const badge = btn.closest('.prompt-item')?.querySelector('.prompt-badge')
        if (badge) badge.hidden = true
      }
    })
    box.querySelectorAll('textarea[data-prompt]').forEach((area) => {
      area.oninput = () => {
        const key = area.dataset.prompt
        const badge = area.closest('.prompt-item')?.querySelector('.prompt-badge')
        const isDefault = area.value.trim() === String(defaults[key] || '').trim()
        if (badge) badge.hidden = isDefault
      }
    })
  }
}

/** Collect the editor into the /config payload. A box that still matches the
    built-in is sent as an empty string, so shipping a better default later
    reaches users who never edited it. */
function collectPrompts() {
  const out = {}
  const cfg = state.config || {}
  const defaults = cfg.promptDefaults || {}
  $$('.prompt-editor textarea[data-prompt]').forEach((area) => {
    const key = area.dataset.prompt
    const value = area.value
    out[key] = value.trim() === String(defaults[key] || '').trim() ? '' : value
  })
  return out
}

// settings ---------------------------------------------------------------

async function openSettings() {
  const modal = $('#settings')
  $('#cfg-datadir').textContent = state.dataDir || '—'
  // Load before revealing. The dialog used to open immediately and fill in the
  // fields after /state came back, which overwrote anything typed in between:
  // a changed 记忆轮数 could snap back to its stored value before 保存.
  try {
    const data = await api('/state')
    state.config = data.config || {}
    state.selection = data.selection
  } catch { /* keep last */ }
  modal.hidden = false
  const cfg = state.config || {}
  // Only two sources are offered; an old 'auto' config means the DSH account.
  const mode = cfg.llm?.mode === 'http' ? 'http' : 'host'
  $$('#llm-mode button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode))
  $('#http-fields').hidden = mode === 'host'
  $('#cfg-baseurl').value = cfg.http?.baseUrl || ''
  $('#cfg-apikey').value = ''
  $('#cfg-apikey').placeholder = cfg.http?.hasKey
    ? (cfg.http?.fromEnv ? '已从环境变量读取，留空则继续使用' : '已保存，留空则不修改')
    : 'sk-…（只保存在本机，不会上传）'
  $('#cfg-model').value = cfg.http?.model || ''
  refreshBaiduLocal()
  $('#cfg-discipline').value = cfg.discipline || ''
  const turnsInput = $('#cfg-history-turns')
  if (turnsInput) turnsInput.value = Number.isFinite(cfg.historyTurns) ? String(cfg.historyTurns) : '16'
  const style = ['academic', 'plain', 'concise'].includes(cfg.translateStyle) ? cfg.translateStyle : 'academic'
  $$('#translate-style button').forEach((b) => b.classList.toggle('on', b.dataset.style === style))
  $$('#translate-style button').forEach((b) => {
    b.onclick = () => $$('#translate-style button').forEach((x) => x.classList.toggle('on', x === b))
  })
  // 'button' is the default: dragging over text must not spend tokens by itself.
  const selMode = cfg.selectionTranslate === 'auto' ? 'auto' : 'button'
  $$('#selection-mode button').forEach((b) => b.classList.toggle('on', b.dataset.selection === selMode))
  $$('#selection-mode button').forEach((b) => {
    b.onclick = () => $$('#selection-mode button').forEach((x) => x.classList.toggle('on', x === b))
  })
  const lang = cfg.targetLang || 'zh'
  $$('#target-lang button').forEach((b) => b.classList.toggle('on', b.dataset.lang === lang))
  $$('#target-lang button').forEach((b) => {
    b.onclick = () => $$('#target-lang button').forEach((x) => x.classList.toggle('on', x === b))
  })
  showSettingsPane()
  // NOTE: `cfg.version` is THIS PLUGIN's version (1.0.5), not the model's.
  // Glued onto the model line it read as "… / deepseek-flash · v1.0.5", which
  // everyone — reasonably — interprets as the model version. Keep the plugin
  // version in its own slot instead of inside the model label.
  const version = cfg.version ? 'v' + cfg.version : ''
  const versionEl = $('#plugin-version')
  if (versionEl) versionEl.textContent = version
  $('#llm-current').textContent = state.selection
    ? '当前使用：' + state.selection.provider + ' / ' + state.selection.model
    : '还没有可用的模型'
  $$('#llm-mode button').forEach((b) => {
    b.onclick = () => {
      $$('#llm-mode button').forEach((x) => x.classList.toggle('on', x === b))
      $('#http-fields').hidden = b.dataset.mode === 'host'
    }
  })
  const importKey = $('#settings-import-key')
  if (importKey) {
    importKey.onclick = async () => {
      const hint = $('#import-key-hint')
      hint.textContent = '正在查找…'
      try {
        const res = await api('/import-key', { method: 'POST' })
        hint.textContent = '已导入：' + res.http.baseUrl + ' / ' + res.http.model
        $('#cfg-baseurl').value = res.http.baseUrl
        $('#cfg-model').value = res.http.model
        $('#cfg-apikey').value = ''
        $('#cfg-apikey').placeholder = '已导入，留空则不修改'
        if (res.selection) {
          $('#llm-current').textContent = '当前使用：' + res.selection.provider + ' / ' + res.selection.model
        }
        toast('已从论文伴读导入 Key')
      } catch (err) {
        hint.textContent = String(err.message || err)
      }
    }
  }
  $('#settings-test').onclick = async () => {
    const button = $('#settings-test')
    const stateEl = $('#settings-test-state')
    button.disabled = true
    if (stateEl) { stateEl.textContent = '正在测试…'; stateEl.className = 'field-hint' }
    try {
      const res = await api('/ping')
      if (stateEl) {
        stateEl.textContent = res.ok
          ? `可用：${res.selection?.provider}/${res.selection?.model}`
          : `不可用：${res.error}`
        stateEl.className = 'field-hint ' + (res.ok ? 'is-ok' : 'is-bad')
      }
      toast(res.ok ? `模型就绪：${res.selection?.provider}/${res.selection?.model}` : `模型不可用：${res.error}`, res.ok ? '' : 'error')
    } catch (err) {
      if (stateEl) { stateEl.textContent = String(err.message || err); stateEl.className = 'field-hint is-bad' }
      toast(String(err.message || err), 'error')
    } finally { button.disabled = false }
  }
  $('#settings-save').onclick = async () => {
    const mode = $('#llm-mode button.on')?.dataset.mode === 'http' ? 'http' : 'host'
    // Deliberately NOT pinning provider/model here. In 账号/自动 mode the server
    // follows DSH's own model picker (see lib/llm.js → selectionFromHost), so
    // the plugin and the chat window always spend the same account. Pinning the
    // values we happen to see would freeze today's choice and silently keep
    // billing it after the user switches models in DSH.
    const payload = {
      llm: { mode },
      http: {
        baseUrl: $('#cfg-baseurl').value.trim(),
        model: $('#cfg-model').value.trim(),
        ...(($('#cfg-apikey').value || '').trim() ? { apiKey: $('#cfg-apikey').value.trim() } : {}),
      },
      discipline: $('#cfg-discipline').value.trim(),
      targetLang: $('#target-lang button.on')?.dataset.lang || 'zh',
      historyTurns: (() => {
        const raw = $('#cfg-history-turns')?.value
        const n = Number(raw)
        return Number.isFinite(n) && raw !== '' ? Math.max(8, Math.min(64, Math.round(n))) : 16
      })(),
      translateStyle: $$('#translate-style button.on')[0]?.dataset.style || 'academic',
      selectionTranslate: $$('#selection-mode button.on')[0]?.dataset.selection || 'button',
      prompts: collectPrompts(),
    }
    try {
      await saveSyncConfig()
      const res = await api('/config', { method: 'POST', body: JSON.stringify(payload) })
      state.config = res.config
      state.selection = res.selection
      renderLibrary()
      $('#llm-current').textContent = res.selection
        ? `当前使用：${res.selection.provider} / ${res.selection.model}`
        : '还没有可用的模型'
      toast('设置已保存')
      modal.hidden = true
    } catch (err) { toast(String(err.message || err), 'error') }
  }
  wireSyncSettings()
  loadSyncStatus()
}

// sync settings ---------------------------------------------------------

function syncKind() {
  return $('#sync-kind button.on')?.dataset.kind || 'folder'
}

function syncTargetPayload() {
  const kind = syncKind()
  if (kind === 'folder') return { root: $('#sync-root').value.trim() }
  if (kind === 'webdav') {
    return {
      baseUrl: $('#sync-webdav-url').value.trim(),
      username: $('#sync-webdav-user').value.trim(),
      password: $('#sync-webdav-pass').value,
    }
  }
  if (kind === 'gdrive') {
    return {
      clientId: $('#sync-gdrive-id').value.trim(),
      clientSecret: $('#sync-gdrive-secret').value,
    }
  }
  return {
    appKey: $('#sync-baidu-key').value.trim(),
    appSecret: $('#sync-baidu-secret').value,
  }
}

function toggleSyncFields(kind) {
  for (const k of ['folder', 'webdav', 'gdrive', 'baidu']) {
    const block = $(`#sync-fields-${k}`)
    if (block) block.hidden = k !== kind
  }
  $$('#sync-kind button').forEach((b) => b.classList.toggle('on', b.dataset.kind === kind))
}

async function saveSyncConfig() {
  const kind = syncKind()
  const res = await api('/sync/config', {
    method: 'POST',
    body: JSON.stringify({ kind, includePdf: $('#sync-pdf')?.checked, target: syncTargetPayload() }),
  })
  state.sync.config = res.config
  return res.config
}

function wireSyncSettings() {
  $$('#sync-kind button').forEach((b) => {
    b.onclick = () => {
      toggleSyncFields(b.dataset.kind)
      // No hint rewrite: each option card already says what that transport
      // needs, and the line under the grid says what gets synced.
    }
  })

  const connect = async (kind) => {
    try {
      await saveSyncConfig()
      const res = await api('/sync/connect', { method: 'POST', body: JSON.stringify({ kind }) })
      window.open(res.url, '_blank', 'noopener')
      setSyncState('已打开授权页，完成授权后这里会自动显示结果…', true)
      pollAuth()
    } catch (err) {
      setSyncState(String(err.message || err), false)
      toast(String(err.message || err), 'error')
    }
  }
  $('#sync-connect-gdrive').onclick = () => connect('gdrive')
  $('#sync-connect-baidu').onclick = () => connect('baidu')

  $('#sync-test').onclick = async () => {
    setSyncState('正在测试连接…', true)
    try {
      await saveSyncConfig()
      const res = await api('/sync/test', { method: 'POST' })
      setSyncState(res.ok ? `连接正常：${res.detail}` : `连接失败：${res.detail}`, res.ok)
    } catch (err) {
      setSyncState(String(err.message || err), false)
    }
  }

  $('#sync-run').onclick = async () => {
    if (state.sync.running) return
    state.sync.running = true
    $('#sync-run').disabled = true
    setSyncState('正在同步…', true)
    try {
      await saveSyncConfig()
      let last = null
      await streamApi('/sync/run', {}, (event) => {
        if (event.type === 'phase') setSyncState(event.text, true)
        if (event.type === 'file') setSyncState(`${event.action} ${event.key} · ${event.done}/${event.total}`, true)
        if (event.type === 'warn') toast(event.message, 'error')
        if (event.type === 'done') last = event
      })
      if (last) {
        const s = last.summary
        setSyncState(`同步完成：上传 ${s.upload} · 下载 ${s.download} · 删除 ${s.deleted}${s.conflicts ? ` · 冲突 ${s.conflicts}` : ''}`, true)
        toast('同步完成')
        await refreshLibrary()
        if (state.activeId) await openPaper(state.activeId).catch(() => {})
      }
    } catch (err) {
      setSyncState(`同步失败：${err.message || err}`, false)
      toast(`同步失败：${err.message || err}`, 'error')
    } finally {
      state.sync.running = false
      $('#sync-run').disabled = false
    }
  }
}

function setSyncState(text, ok = true) {
  const el = $('#sync-state')
  if (!el) return
  el.textContent = text
  el.className = `save-state${ok ? '' : ' error'}`
}

let authPollTimer = null
function pollAuth() {
  clearInterval(authPollTimer)
  let tries = 0
  authPollTimer = setInterval(async () => {
    tries++
    try {
      const status = await api('/sync/status')
      if (status.auth?.status === 'done') {
        clearInterval(authPollTimer)
        setSyncState('授权完成，可以点「立即同步」了', true)
        await loadSyncStatus()
      } else if (status.auth?.status === 'error') {
        clearInterval(authPollTimer)
        setSyncState(`授权失败：${status.auth.error}`, false)
      } else if (tries > 90) {
        clearInterval(authPollTimer)
      }
    } catch { /* keep polling */ }
  }, 2000)
}

async function loadSyncStatus() {
  try {
    const status = await api('/sync/status')
    state.sync.status = status
    const cfg = status.config || {}
    const kind = cfg.kind || 'folder'
    toggleSyncFields(kind)
    $('#sync-root').value = cfg.target?.root || ''
    $('#sync-webdav-url').value = cfg.target?.baseUrl || ''
    $('#sync-webdav-user').value = cfg.target?.username || ''
    $('#sync-gdrive-id').value = cfg.target?.clientId || ''
    $('#sync-baidu-key').value = cfg.target?.appKey || ''
    $('#sync-pdf').checked = Boolean(cfg.includePdf)
    if (status.redirectUri) {
      $('#sync-redirect').textContent = status.redirectUri
      $('#sync-redirect-baidu').textContent = status.redirectUri
    }
    const oauthKind = kind === 'gdrive' || kind === 'baidu'
    const linkState = oauthKind ? (cfg.connected ? '已授权' : '待授权') : '已配置'
    const when = status.lastSyncAt ? `上次同步 ${timeAgo(status.lastSyncAt)}` : '还没同步过'
    if (!status.kind) setSyncState('未配置', true)
    else setSyncState(`${kind} · ${linkState} · ${when}`, true)
  } catch { /* settings still usable */ }
}

/** Two vertical splitters: library rail on the left, side panel on the right. */
function initSplitters() {
  const side = $('#side')
  const rail = $('#rail')
  const savedSide = STORE.get('sideWidth', 0)
  if (savedSide) side.style.width = savedSide + 'px'
  const savedRail = STORE.get('railWidth', 0)
  if (savedRail) rail.style.width = savedRail + 'px'

  const attach = (handle, target, { min, max, key, growLeft }) => {
    if (!handle || !target) return
    const apply = (w) => {
      const width = Math.max(min, Math.min(max, Math.round(w)))
      target.style.width = width + 'px'
      target.style.flex = '0 0 auto'
      return width
    }
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return
      e.preventDefault()
      const startX = e.clientX
      const startWidth = target.getBoundingClientRect().width
      handle.classList.add('dragging')
      try { handle.setPointerCapture?.(e.pointerId) } catch { /* synthetic events have no capture */ }
      const move = (ev) => {
        const delta = growLeft ? startX - ev.clientX : ev.clientX - startX
        apply(startWidth + delta)
      }
      const stop = () => {
        handle.classList.remove('dragging')
        handle.removeEventListener('pointermove', move)
        handle.removeEventListener('pointerup', stop)
        handle.removeEventListener('pointercancel', stop)
        STORE.set(key, Math.round(target.getBoundingClientRect().width))
      }
      handle.addEventListener('pointermove', move)
      handle.addEventListener('pointerup', stop)
      handle.addEventListener('pointercancel', stop)
    })
    handle.addEventListener('dblclick', () => {
      target.style.width = ''
      STORE.set(key, 0)
    })
    handle.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 48 : 16
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      e.preventDefault()
      const current = target.getBoundingClientRect().width
      const towards = e.key === 'ArrowRight' ? 1 : -1
      apply(current + (growLeft ? -towards : towards) * step)
      STORE.set(key, Math.round(target.getBoundingClientRect().width))
    })
  }

  attach($('#split-side'), side, { min: 280, max: Math.max(420, Math.round(window.innerWidth * 0.55)), key: 'sideWidth', growLeft: true })
  attach($('#split-rail'), rail, { min: 200, max: 420, key: 'railWidth', growLeft: false })
}

/** Selectable text over a rendered page — pdf.js's own text layer, so
    dragging across a line selects naturally instead of word by word. */
async function buildTextLayer(pageEl, page, scale) {
  pageEl.querySelector('.textLayer')?.remove()
  const pdfjs = await getPdfjs()
  const layer = document.createElement('div')
  layer.className = 'textLayer'
  layer.style.setProperty('--scale-factor', String(scale))
  pageEl.appendChild(layer)
  try {
    if (pdfjs.TextLayer) {
      const textContent = await page.getTextContent()
      const task = new pdfjs.TextLayer({
        textContentSource: textContent,
        container: layer,
        viewport: page.getViewport({ scale }),
      })
      await task.render()
      return
    }
  } catch { /* fall back to plain spans */ }
  // Fallback: one span per run, still contiguous enough to drag across.
  const content = await page.getTextContent()
  const viewport = page.getViewport({ scale: 1 })
  for (const item of content.items) {
    if (!item.str || !item.str.trim()) continue
    const [, b, c, , e, f] = item.transform
    if (Math.abs(b) > 0.01 || Math.abs(c) > 0.01) continue
    const height = Math.hypot(c, item.transform[3]) || 10
    const span = document.createElement('span')
    span.textContent = item.str
    span.style.left = (e * scale).toFixed(1) + 'px'
    span.style.top = ((viewport.height - f - height) * scale).toFixed(1) + 'px'
    span.style.fontSize = (height * scale).toFixed(1) + 'px'
    layer.appendChild(span)
  }
}

let selCardTimer = null

/** Which selection behaviour the user picked in settings. Read lazily so a
    saved change applies to the next drag without a reload. */
function selectionMode() {
  return state.config?.selectionTranslate === 'auto' ? 'auto' : 'button'
}

/** Characters that end a word for the purpose of snapping a selection edge. */
const SEL_BREAK = /[\s\u3000-\u303f\uff00-\uffef.,;:!?()\[\]{}<>"'`/\\|~@#$%^&*+=_-]/
/** Scripts where one character is already a word: snapping would eat the sentence. */
const SEL_CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/

const isSelBreak = (ch) => !ch || SEL_BREAK.test(ch)
const isSelCJK = (ch) => Boolean(ch) && SEL_CJK.test(ch)

/** Grow the current selection out to whole words.
    The usual complaint is a drag that lands one character short ("atasheet"
    instead of "Datasheet"), which makes the translation wrong for no good
    reason. The browser already reports the exact text node and offset, so the
    fix is to walk that string to the nearest word edge. CJK stays at character
    granularity: every character is a word there.
    Returns true when the range moved. */
function applyWordSnap() {
  const sel = window.getSelection()
  if (!sel || !sel.rangeCount || sel.isCollapsed) return false
  const range = sel.getRangeAt(0)
  const startNode = range.startContainer
  const endNode = range.endContainer
  const sameNode = startNode === endNode

  let startAt = range.startOffset
  if (startNode.nodeType === 3) {
    const data = startNode.data
    let i = startAt
    while (i < data.length && isSelBreak(data[i])) i += 1
    while (i > 0 && !isSelBreak(data[i - 1]) && !isSelCJK(data[i - 1])) i -= 1
    startAt = i
  }

  let endAt = range.endOffset
  if (endNode.nodeType === 3) {
    const data = endNode.data
    let j = endAt
    while (j > 0 && isSelBreak(data[j - 1])) j -= 1
    while (j < data.length && !isSelBreak(data[j]) && !isSelCJK(data[j])) j += 1
    endAt = j
  }

  // Never let the snap invert the range.
  if (sameNode && startAt > endAt) return false
  let changed = false
  try {
    if (startNode.nodeType === 3 && startAt !== range.startOffset) {
      range.setStart(startNode, startAt)
      changed = true
    }
    if (endNode.nodeType === 3 && endAt !== range.endOffset) {
      range.setEnd(endNode, endAt)
      changed = true
    }
  } catch { return false }
  if (changed) sel.setBaseAndExtent(range.startContainer, range.startOffset, range.endContainer, range.endOffset)
  return changed
}

/** Position the floating translation card next to the selection.
    Prefers below-right of the mouse; flips above when the viewport bottom is
    too close, and clamps to both edges. Never covers the pointer itself. */
function placeSelCard(x, y) {
  const card = $('#sel-card')
  card.hidden = false
  const width = Math.min(340, window.innerWidth - 24)
  const height = card.offsetHeight || 180
  let left = x + 14
  if (left + width + 12 > window.innerWidth) left = x - width - 14
  left = Math.max(12, Math.min(window.innerWidth - width - 12, left))
  let top = y + 16
  if (top + height + 12 > window.innerHeight) top = y - height - 16
  top = Math.max(12, Math.min(window.innerHeight - height - 12, top))
  card.style.left = Math.round(left) + 'px'
  card.style.top = Math.round(top) + 'px'
}

/** Remember which page the current selection lives on, for the translate click. */
let selCardPage = null
/** Abort handle for the in-flight selection request: a new selection or a new
    translation must not leave the previous stream running. */
let selAbort = null

async function translateSelectionCard(text) {
  const zh = $('#sel-card-zh')
  // Cache by the whole selection, not a 160-char prefix: two long selections
  // that share a prefix are different text and must not collide.
  const cacheKey = await hashSelection(text)
  state.selCache = state.selCache || new Map()
  if (state.selCache.has(cacheKey)) {
    const hit = state.selCache.get(cacheKey)
    zh.classList.remove('loading')
    zh.textContent = hit
    state.selectionText = text
    state.selectionTranslation = hit
    return
  }
  selAbort?.abort()
  const controller = new AbortController()
  selAbort = controller
  zh.classList.remove('error')
  zh.classList.add('loading')
  zh.textContent = '翻译中…'
  // A selection call has no server-side deadline, and a stalled fetch never
  // settles on its own: the card sat on 翻译中… indefinitely with no way out.
  // Abort after a deadline scaled to the text (a 4000-character paragraph
  // legitimately takes a while) and say so, so "nothing happened" becomes
  // "it timed out".
  // A test can shorten the deadline through window.__psSelDeadlineMs so the
  // timeout path is exercised without waiting half a minute.
  const budgetMs = Number(globalThis.__psSelDeadlineMs) > 0
    ? Number(globalThis.__psSelDeadlineMs)
    : 25000 + Math.min(60000, text.length * 30)
  const budgetSecs = Math.round(budgetMs / 1000)
  const startedAt = Date.now()
  let settleTimer = null
  const watchdog = setTimeout(() => {
    if (selAbort === controller) {
      zh.classList.remove('loading')
      zh.textContent = `翻译超时（${budgetSecs} 秒没有响应）。可以重试，或先检查设置里的模型是否可用。`
      zh.classList.add('error')
      controller.abort()
    }
  }, budgetMs)
  // Show elapsed time once it is slow enough to look stuck.
  settleTimer = setTimeout(() => {
    if (selAbort === controller && zh.classList.contains('loading')) {
      const secs = Math.round((Date.now() - startedAt) / 1000)
      zh.textContent = `翻译中…已等待 ${secs} 秒`
    }
  }, 6000)
  let out = ''
  try {
    await streamApi(`/paper/${state.paper.id}/translate-selection`, { text, target: targetLang() }, (event) => {
      if (event.type === 'delta') {
        out += event.text
        zh.classList.remove('loading')
        zh.textContent = out
      }
      if (event.type === 'done' && event.text) {
        out = event.text
        zh.textContent = out
      }
    }, controller.signal)
  } catch (err) {
    zh.classList.remove('loading')
    // An abort we caused leaves its own message in place; an abort caused by a
    // new selection should show nothing at all.
    if (String(err?.name || '') !== 'AbortError') {
      zh.textContent = '翻译失败：' + (err.message || err)
      zh.classList.add('error')
    }
    return
  } finally {
    clearTimeout(watchdog)
    clearTimeout(settleTimer)
    if (selAbort === controller) selAbort = null
  }
  state.selectionText = text
  state.selectionTranslation = out
  if (out) state.selCache.set(cacheKey, out)
}

/** Stable cache key for a selection of any length (subtle.digest when present). */
async function hashSelection(text) {
  try {
    if (globalThis.crypto?.subtle) {
      const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text))
      return Array.from(new Uint8Array(buf).slice(0, 10), (b) => b.toString(16).padStart(2, '0')).join('')
    }
  } catch { /* fall through */ }
  // Deterministic fallback: length + both ends + a cheap rolling hash.
  let h = 0
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0
  return `${text.length}:${h}`
}

/** Fill and place the selection card for `text`.
    One place owns the card contents, the length guard and the auto-translate
    decision, so the mouseup path cannot drift from them. */
function updateSelCardFor(text, x, y) {
  if (!text || text.length < 2) { $('#sel-card').hidden = true; return }
  const selection = window.getSelection()
  const node = selection?.anchorNode
  const pageEl = (node?.nodeType === 1 ? node : node?.parentElement)?.closest?.('.pdf-page')
  if (pageEl) selCardPage = pageEl
  // Re-showing the card must not reuse the previous text or translation.
  if (text !== state.selectionText) state.selectionTranslation = ''
  $('#sel-card-src').textContent = text.slice(0, 400) + (text.length > 400 ? '…' : '')
  $('#sel-card-zh').textContent = ''
  $('#sel-card-zh').classList.remove('loading')
  state.selectionText = text
  if (Number.isFinite(x) && Number.isFinite(y)) placeSelCard(x, y)
  // One generous ceiling instead of a cheap one: the server now sizes its token
  // budget from the text, so a full paragraph fits. Only a genuinely oversized
  // selection (several pages) is refused.
  if (text.length > 4000) {
    $('#sel-card-zh').textContent = `选段 ${text.length} 字，超过 4000 字上限。请缩到一段以内再译。`
    return
  }
  if (selectionMode() === 'auto' && state.paper && hasText()) translateSelectionCard(text)
}

/** Group the spans of one text layer into visual lines.
    pdf.js emits one span per font run, so a single printed line is several
    spans at the same y. Two spans belong to the same line when their vertical
    centres differ by less than half a line height. Within a line, a horizontal
    gap wider than three line heights means a column break, not a space. */
function textLines(layer) {
  const spans = [...layer.querySelectorAll('span')].filter((s) => s.textContent.trim() && s.firstChild)
  const items = spans.map((span) => {
    const r = span.getBoundingClientRect()
    return { span, top: r.top, bottom: r.bottom, left: r.left, right: r.right, h: r.height || 1 }
  }).filter((it) => it.bottom > it.top)
  items.sort((a, b) => a.top - b.top || a.left - b.left)
  const lines = []
  for (const item of items) {
    const last = lines[lines.length - 1]
    const centre = item.top + item.h / 2
    const lastCentre = last ? last.centre : -Infinity
    const sameLine = last && Math.abs(centre - lastCentre) < Math.max(item.h, last.h) * 0.5
    if (sameLine) {
      last.items.push(item)
      last.centre = (last.centre * (last.items.length - 1) + centre) / last.items.length
    } else {
      lines.push({ items: [item], centre, h: item.h })
    }
  }
  for (const line of lines) line.items.sort((a, b) => a.left - b.left)
  return lines
}

/** Split a visual line into column blocks separated by a wide horizontal gap. */
function lineBlocks(line) {
  const blocks = []
  let current = []
  for (const item of line.items) {
    const prev = current[current.length - 1]
    if (prev && item.left - prev.right > Math.max(line.h, prev.h) * 3) {
      blocks.push(current)
      current = []
    }
    current.push(item)
  }
  if (current.length) blocks.push(current)
  return blocks
}

/** The paragraph around `span`: consecutive lines in the same column block whose
    leading gap looks like normal line spacing. A paragraph has no element in a
    PDF text layer, so the boundary must come from geometry. */
function paragraphRangeAt(span) {
  const layer = span.closest('.textLayer')
  if (!layer) return null
  const lines = textLines(layer)
  let targetLine = -1
  let targetBlock = -1
  let targetItem = -1
  for (let i = 0; i < lines.length; i++) {
    for (let b = 0; b < lineBlocks(lines[i]).length; b++) {
      const block = lineBlocks(lines[i])[b]
      const idx = block.findIndex((it) => it.span === span)
      if (idx >= 0) { targetLine = i; targetBlock = b; targetItem = idx }
    }
  }
  if (targetLine < 0) return null

  const blockAt = (i) => lineBlocks(lines[i])[targetBlock] || null
  const target = blockAt(targetLine)
  if (!target) return null

  // Extend while the next line keeps normal leading and overlaps horizontally.
  const within = (a, b) => a.left < b.right && b.left < a.right
  const leadingOk = (prev, next) => {
    const gap = next.items[0].top - prev.items[0].bottom
    const lh = Math.max(prev.h, next.h)
    return gap < lh * 0.9 && gap > -lh * 0.6
  }
  let first = targetLine
  for (let i = targetLine - 1; i >= 0; i--) {
    const block = blockAt(i)
    if (!block || !within(block[0], target[0]) || !leadingOk(lines[i], lines[first])) break
    first = i
  }
  let last = targetLine
  for (let i = targetLine + 1; i < lines.length; i++) {
    const block = blockAt(i)
    if (!block || !within(block[0], target[0]) || !leadingOk(lines[last], lines[i])) break
    last = i
  }

  const firstBlock = blockAt(first)
  const lastBlock = blockAt(last)
  if (!firstBlock || !lastBlock) return null
  const startSpan = firstBlock[0].span
  const endSpan = lastBlock[lastBlock.length - 1].span
  try {
    const range = document.createRange()
    range.setStart(startSpan.firstChild, 0)
    const endNode = endSpan.lastChild
    range.setEnd(endNode, endNode.nodeType === 3 ? endNode.textContent.length : endSpan.childNodes.length)
    return range
  } catch { return null }
}

/** Nearest text position to a point inside a text layer.
    Used when a drag starts in the blank space of a table cell: the layer has
    pointer-events:none and only the spans are hit-testable, so a mousedown in the
    gap lands on the canvas, the browser has no text anchor, and the selection
    comes back empty. Picking the closest span gives the drag a starting point. */
function nearestTextOffset(x, y) {
  const hit = document.elementFromPoint(x, y)
  const layer = hit?.closest?.('.textLayer')
    || hit?.closest?.('.pdf-page')?.querySelector('.textLayer')
  if (!layer) return null
  const spans = [...layer.querySelectorAll('span')].filter((s) => s.firstChild && s.textContent.trim())
  if (!spans.length) return null
  let best = null
  let bestScore = Infinity
  for (const span of spans) {
    const r = span.getBoundingClientRect()
    const centreY = (r.top + r.bottom) / 2
    const dy = Math.abs(centreY - y)
    const dx = x < r.left ? r.left - x : (x > r.right ? x - r.right : 0)
    // Vertical distance dominates: a cell on the right row beats a nearer span
    // on the row above, which is what a person aims at in a table.
    const score = dy * 3 + dx
    if (score < bestScore) { bestScore = score; best = { span, r, dy, dx } }
  }
  // Refuse a target that is nowhere near the pointer; better to do nothing than
  // to select a cell from the other side of the page.
  if (!best || (best.dy > 48 && best.dx > 48)) return null
  const node = best.span.firstChild
  const len = node.textContent.length
  const rect = best.r
  let offset
  if (x <= rect.left) offset = 0
  else if (x >= rect.right) offset = len
  else offset = Math.max(0, Math.min(len, Math.round(((x - rect.left) / Math.max(1, rect.width)) * len)))
  return { node, offset }
}

/** Let a drag start in the blank parts of a table and still select text.
    Only intercepts when the press misses every span: a press on a span keeps the
    browser's own selection, so double-click, shift-click and drag-scroll in the
    body text behave exactly as before. */
function wirePointerSelection() {
  let dragging = null
  const readerOwns = (el) => Boolean(el?.closest?.('.pdf-wrap, .pdf-page, .textLayer'))
  // Ending a drag must leave whatever the browser selected alone: a drag that
  // reached the edge auto-scrolled, and the release point can be over blank
  // canvas, which produced no position and would have wiped the selection.
  const end = () => { dragging = null }

  document.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.altKey || e.shiftKey) return
    if (!readerOwns(e.target)) return
    // A press on real text keeps the native path.
    if (e.target.closest?.('span')) return
    const pos = nearestTextOffset(e.clientX, e.clientY)
    if (!pos) return
    e.preventDefault()
    const selection = window.getSelection()
    selection.removeAllRanges()
    const range = document.createRange()
    range.setStart(pos.node, pos.offset)
    range.collapse(true)
    selection.addRange(range)
    dragging = { anchor: pos, selection }
  }, true)

  document.addEventListener('mousemove', (e) => {
    if (!dragging) return
    // Clamp the probe to the viewport: while auto-scrolling, the pointer parks on
    // the last row and the content underneath it keeps moving.
    const viewH = window.innerHeight || document.documentElement.clientHeight
    const pos = nearestTextOffset(e.clientX, Math.max(1, Math.min(viewH - 1, e.clientY)))
    if (!pos) return
    // setBaseAndExtent keeps the anchor where the press happened, so dragging
    // backwards selects backwards instead of collapsing.
    try {
      dragging.selection.setBaseAndExtent(
        dragging.anchor.node, dragging.anchor.offset, pos.node, pos.offset,
      )
    } catch { /* detached node mid-render */ }
  }, true)

  document.addEventListener('mouseup', () => { end() }, true)
  document.addEventListener('dragend', () => { end() }, true)
}

/** Alt+click a line to select the whole paragraph it belongs to.
    Selection across a full paragraph is the common case for translation and for
    quoting into the chat, and dragging over one in a PDF is fiddly: a slight
    vertical drift jumps to the neighbouring block. */
function wireParagraphPick() {
  document.addEventListener('mousedown', (e) => {
    if (!e.altKey || e.button !== 0) return
    const span = e.target.closest?.('.textLayer span')
    if (!span) return
    const range = paragraphRangeAt(span)
    if (!range) return
    e.preventDefault()
    const sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    applyWordSnap()
    const text = (sel.toString() || '').replace(/\s+/g, ' ').trim()
    if (text.length >= 2) updateSelCardFor(text, e.clientX, e.clientY)
  })
}

/** Select text on the PDF → float a translation card.
    The card appears for any selection; whether it starts translating at once
    depends on the 划词翻译 setting (default: wait for the 译 button). */
function wirePdfSelection() {
  document.addEventListener('mouseup', (e) => {
    if (e.target.closest('#sel-card') || e.target.closest('.side-tabs')) return
    clearTimeout(selCardTimer)
    selCardTimer = setTimeout(() => {
      // Snapping happens before the text is read, so the card shows the words
      // the user meant rather than the exact pixels they dragged over.
      applyWordSnap()
      const selection = window.getSelection()
      const text = selection?.toString().replace(/\s+/g, ' ').trim() || ''
      if (text.length < 2) { $('#sel-card').hidden = true; return }
      const node = selection.anchorNode
      const pageEl = (node?.nodeType === 1 ? node : node?.parentElement)?.closest?.('.pdf-page')
      if (!pageEl) { $('#sel-card').hidden = true; return }
      updateSelCardFor(text, e.clientX, e.clientY)
    }, 30)
  })

  $('#sel-card-close').onclick = () => {
    selAbort?.abort()
    selAbort = null
    $('#sel-card').hidden = true
  }
  $('#sel-card').onclick = async (e) => {
    const act = e.target.closest('[data-sel-act]')?.dataset.selAct
    if (!act) return
    const text = state.selectionText || ''
    if (act === 'translate') {
      if (!state.paper || !hasText()) { toast('先打开一篇论文再划词翻译', 'error'); return }
      if (!text) return
      // The button is the only thing that spends tokens in 'button' mode.
      translateSelectionCard(text)
    } else if (act === 'ask') {
      $('#sel-card').hidden = true
      switchTab('chat')
      setChatQuote(text)
      $('#chat-input').focus()
    } else if (act === 'note') {
      appendNote(text)
      $('#sel-card').hidden = true
    } else if (act === 'copy') {
      try {
        await navigator.clipboard.writeText(state.selectionTranslation || '')
        toast('已复制译文')
      } catch {
        toast('浏览器拒绝了剪贴板写入', 'error')
      }
    }
  }
}

/** Right-click inside the reading surface clears the current selection.
    Deliberately no menu: every action the old menu offered is already on the
    selection card that appears on mouseup, so a menu here was a second copy of
    the same functions. Suppressing the native menu still matters — on a PDF
    canvas Edge offers 将图像另存为 / 复制图像, which has nothing to do with
    reading. Inputs and the note editor keep the native menu, where paste and
    spellcheck are the useful entries. */
function wireContextMenu() {
  document.addEventListener('contextmenu', (e) => {
    const inReader = e.target.closest?.('#reader-scroll')
    const editable = e.target.closest?.('input, textarea, [contenteditable="true"]')
    if (!inReader || editable) return
    e.preventDefault()
    // Abort any reply that was streaming for the selection we are about to drop,
    // otherwise it lands in a card nobody is looking at any more.
    selAbort?.abort()
    selAbort = null
    window.getSelection()?.removeAllRanges()
    const card = $('#sel-card')
    if (card) card.hidden = true
    state.selectionText = ''
    state.selectionTranslation = ''
  })
}

async function boot() {
  // A throw in any wire() used to abort boot before the debug hook was attached,
  // which made the page look blank to every probe with no message anywhere.
  try {
    wire()
    initSplitters()
    wirePdfSelection()
    wireParagraphPick()
    wirePointerSelection()
    wireContextMenu()
    wireChatImages()
    wireChatQuote()
    wireBookmarks()
  } catch (err) {
    window.__bootError = String(err?.stack || err)
    console.error('[paper-studio] boot wiring failed', err)
  }
  // Debug hook: the probe scripts and the console rely on it. The selection
  // helpers are included because no CDP Runtime.evaluate can reach a module's
  // lexical scope, so anything a test needs to poke has to hang off the window.
  window.__ps = {
    state, renderReader, setPdfZoom, captureScrollAnchor, restoreScrollAnchor,
    applyWordSnap, updateSelCardFor, selectionMode,
    // The layout tests need the real message renderer, not a hand-written copy.
    messageHtml, renderChat, renderChatModels, applyModelChoice,
    refreshLibrary, renderLibrary, openPaper, translateSelectionCard, updateSendButton,
  }
  // Deep links: /paper-studio/?tab=figures&mode=source
  const params = new URLSearchParams(location.search)
  const tabParam = params.get('tab')
  if (['chat', 'notes', 'figures', 'discover'].includes(tabParam)) state.tab = tabParam
  const modeParam = params.get('mode')
  if (['source', 'dual', 'target'].includes(modeParam)) state.mode = modeParam === 'source' ? 'source' : 'dual'
  const themeParam = params.get('theme')
  const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches
  document.documentElement.dataset.theme = themeParam === 'dark' || (!themeParam && prefersDark) ? 'dark' : 'light'
  window.addEventListener('message', (event) => {
    if (event.data?.type !== 'ps:theme') return
    document.documentElement.dataset.theme = event.data.theme === 'dark' ? 'dark' : 'light'
  })
  setMode(state.mode)
  $('#rail').classList.toggle('collapsed', state.railHidden)
  switchTab(state.tab)
  try {
    await refreshLibrary()
    loadChatModels()
  } catch (err) {
    toast(`无法连接宿主：${err.message || err}`, 'error')
    return
  }
  const last = STORE.get('lastPaper', null)
  const target = last && state.papers.some((p) => p.id === last) ? last : state.papers[0]?.id
  if (target) {
    openPaper(target).then(() => {
      if (params.get('view') === 'pdf') { state.view = 'pdf'; renderReader() }
    }).catch((err) => toast(String(err.message || err), 'error'))
  }
}

boot()
