// Local verification server: boots the Paper Studio host handler outside DSH with
// a stub model, so the whole UI can be exercised in a plain browser without the
// `dsh web` launch token.
//
//   node dev/local-server.mjs        → http://127.0.0.1:7788/paper-studio/
//
// Seeds one paper from research/paperreading-v2/tl-test/sample.pdf plus a
// hand-written text.json, so the PDF view, selection layer, translation and
// chat surfaces are all live.

import http from 'node:http'
import { mkdir, writeFile, copyFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Store, writeJson } from '../lib/store.js'
import { createHandler } from '../lib/index.js'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const DATA = join(ROOT, '.devdata', 'local')
const PORT = Number(process.env.PORT || 7788)
// A real PDF makes the reader tests meaningful. Not shipped: the fixture is
// usually a vendor datasheet. Drop any PDF at dev/fixtures/sample.pdf, or point
// SAMPLE_PDF at one. Without it the server still runs, minus the rendered pages.
const SAMPLE_PDF = process.env.SAMPLE_PDF
  || fileURLToPath(new URL('./fixtures/sample.pdf', import.meta.url))

const TITLE = 'YT8521SH-CA / YT8521SH-CA 10/100/1000M Ethernet Transceiver Datasheet'
const PARAS = [
  { page: 1, text: 'Motorcomm YT8521SH-CA / YT8521SH-CA is a single-port 10/100/1000M Ethernet PHY transceiver.', heading: 'h' },
  { page: 1, text: 'Motorcomm YT8521SH-CA / YT8521SH family integrates a 10/100/1000M Ethernet PHY with RGMII, SGMII and SerDes interfaces for automotive and industrial applications.' },
  { page: 1, text: 'Datasheet INTEGRATED 10/100/1000 GIGABIT ETHERNET TRANSCEIVER VERSION V1.06 DATE 2024-02-27.' },
  { page: 2, text: 'The device supports Energy Efficient Ethernet, Wake-on-LAN and cable diagnostics with a per-port link status indicator.' },
  { page: 2, text: '裕太微电子 YT8521SH-CA 是一款单口千兆以太网收发器，支持 RGMII 与 SGMII 接口。' },
]

const ZH = {
  academic: '（示例译文）Motorcomm YT8521SH-CA 是一款单端口 10/100/1000M 以太网 PHY 收发器，集成 RGMII、SGMII 与 SerDes 接口，面向车载与工业应用。',
  plain: '（示例译文·通俗）这颗芯片就是一个把网线信号和主板信号互相转换的千兆网口器件。',
}

const DEMO_ANSWER = `这颗芯片做的事可以分成三层：**物理层收发**、**接口转换**、**状态与诊断**。

- 物理层：单口 10/100/1000M，自动协商，支持 EEE 节能以太网 [p.1]。
- 接口：RGMII / SGMII / SerDes，面向车载与工业 [p.1]。
- 诊断：线缆诊断、链路状态指示、Wake-on-LAN [p.2]。

注意事项：这是数据手册，不是论文，结论以电气参数表为准。`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function* chunked(text, size = 24) {
  for (let i = 0; i < text.length; i += size) {
    await sleep(10)
    yield { type: 'text-delta', index: 0, text: text.slice(i, i + size) }
  }
}

async function* stubStream(options) {
  const messages = options.messages || []
  // Record the exact content the model would see. A test asserts the image
  // block arrives here rather than being flattened away upstream.
  const flat = messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
  globalThis.__lastModelCall = {
    // Which route the call actually went to. Tests assert that switching the
    // picker moves 划词翻译 and chat onto the same provider/model.
    provider: options.provider,
    model: options.model,
    messageCount: messages.length,
    imageBlocks: flat.filter((c) => c?.type === 'image').map((c) => c.attachment?.attachmentId),
    // Long enough to see both the instruction and the appended context; the
    // tests assert on either end of the assembled prompt.
    textParts: flat.filter((c) => c?.type === 'text').map((c) => String(c.text).slice(0, 4000)),
  }
  const flatten = (m) => (Array.isArray(m.content) ? m.content.map((c) => c.text || '').join('') : String(m.content || ''))
  const system = messages.filter((m) => m.role === 'system').map(flatten).join('\n')
  const user = messages.filter((m) => m.role === 'user').map(flatten).join('\n')

  if (system.includes('只输出译文')) {
    yield* chunked(ZH.academic)
    return
  }
  if (system.includes('译者')) {
    if (user.includes('"paragraphs"')) {
      const ids = [...user.matchAll(/"id":(\d+)/g)].map((m) => Number(m[1]))
      yield* chunked(JSON.stringify({
        translations: ids.map((id) => ({ id, text: `（示例译文）第 ${id} 段，演示模式固定样例。` })),
      }), 60)
      return
    }
    yield* chunked('（示例译文）这一段在演示模式下没有预置译文。')
    return
  }
  if (system.includes('可视化编辑')) {
    yield* chunked(JSON.stringify({
      kind: 'framework',
      title: '器件结构',
      subtitle: '从接口到物理层',
      groups: [{ id: 'g1', label: '接口' }, { id: 'g2', label: 'PHY' }, { id: 'g3', label: '线路' }],
      nodes: [
        { id: 'n1', group: 'g1', label: 'RGMII / SGMII', desc: 'MAC 侧', kind: 'data' },
        { id: 'n2', group: 'g2', label: '10/100/1000M PHY', desc: '收发与协商', kind: 'module' },
        { id: 'n3', group: 'g3', label: '双绞线', desc: '1000BASE-T', kind: 'result' },
      ],
      edges: [{ from: 'n1', to: 'n2', style: 'solid' }, { from: 'n2', to: 'n3', style: 'solid' }],
    }), 80)
    return
  }
  // Failure shapes the host can produce, reachable from the UI by asking for
  // them. The real providers answer with a terminal `finish` chunk; before
  // streamHost read those, both of these ended as a silent empty bubble.
  // Only the newest question triggers these; earlier turns in the history may
  // carry the same marker and must not make every later turn fail too.
  const lastUserMsgs = messages.filter((m) => m.role === 'user')
  const newest = lastUserMsgs.length ? flatten(lastUserMsgs[lastUserMsgs.length - 1]) : ''
  if (newest.includes('__fail_quota__')) {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'ACCOUNT_QUOTA', message: 'quota exceeded' } } }
    return
  }
  if (newest.includes('__empty_answer__')) {
    yield { type: 'reasoning-delta', index: 0, text: '先想一下……' }
    yield { type: 'finish', reason: { kind: 'stop' } }
    return
  }
  if (system.includes('伴读助手')) {
    yield* chunked(DEMO_ANSWER, 18)
    return
  }
  yield* chunked('（演示模式）这里是模型的回答。')
}

const ctx = {
  llm: {
    // Two providers with different display names, so the grouped model picker
    // has something real to group.
    listProviders: () => [
      { id: 'deepseek-official', name: 'DeepSeek 账号' },
      { id: 'commandcode', name: 'Command code' },
    ],
    // Mirrors the host: id is the wire name, name is the vendor label.
    listModels: async (provider) => (provider === 'commandcode'
      ? [{ id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash (latest)' }, { id: 'kimi-k3-pro', name: 'Kimi K3.1 Pro' }]
      : [{ id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' }, { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' }]),
    stream: (options) => stubStream(options),
  },
  logger: { info: () => {} },
}

async function seed(store) {
  const paperId = 'p-yt8521'
  const dir = store.paperDir(paperId)
  await mkdir(dir, { recursive: true })
  if (existsSync(SAMPLE_PDF)) await copyFile(SAMPLE_PDF, join(dir, 'paper.pdf'))

  const paragraphs = PARAS.map((p, i) => ({ i, page: p.page, text: p.text, ...(p.heading ? { heading: p.heading } : {}) }))
  const text = { version: 1, pages: [1, 2], paragraphs, abstract: PARAS[1].text }
  await writeJson(join(dir, 'text.json'), text)

  const entries = {}
  const putZh = (index, zh) => {
    entries[index] = {
      src: createHash('sha1').update(paragraphs[index].text).digest('hex').slice(0, 16),
      text: zh, at: Date.now(), target: 'zh',
    }
  }
  putZh(1, ZH.academic)
  putZh(2, ZH.plain)
  await writeJson(join(dir, 'zh.json'), { version: 1, target: 'zh', entries })
  await writeFile(join(dir, 'notes.md'), [
    '# 阅读笔记',
    '',
    '## 一句话',
    '单口千兆 PHY，接口、物理层、诊断三块。',
  ].join('\n'), 'utf8')

  const meta = {
    id: paperId,
    title: TITLE,
    authors: ['Motorcomm'],
    year: 2024,
    venue: 'Datasheet',
    arxivId: null,
    source: 'upload',
    sourceUrl: null,
    folderId: 'f-local',
    tags: ['datasheet'],
    abstract: text.abstract.slice(0, 400),
    sizeBytes: 0,
    pages: 2,
    paragraphs: paragraphs.length,
    indexed: true,
    progress: 0,
    translatedCount: 2,
    addedAt: Date.now() - 86400000,
    updatedAt: Date.now() - 3600000,
  }
  await writeJson(join(dir, 'meta.json'), meta)
  await writeJson(join(dir, 'chats.json'), {
    version: 1,
    threads: [{
      id: 'main',
      title: '这颗芯片做什么？',
      updatedAt: Date.now(),
      messages: [
        { role: 'user', content: '这颗芯片主要做什么？它的接口有哪些？' },
        { role: 'assistant', content: DEMO_ANSWER },
      ],
    }],
  })
  await writeJson(join(dir, 'figures.json'), { version: 1, items: [] })

  await writeJson(store.libraryFile, {
    version: 1,
    folders: [{ id: 'f-local', name: '本地样例', createdAt: Date.now() }],
    papers: [meta],
  })
  await writeJson(store.configFile, { discipline: '芯片 / 网络 PHY' })
  return paperId
}

const store = new Store(DATA)
await store.init()
const existing = await readFile(store.libraryFile, 'utf8').then((raw) => JSON.parse(raw)).catch(() => null)
if (!existing?.papers?.length || process.env.RESEED === '1') {
  const id = await seed(store)
  console.log('seeded demo library at', DATA, '→ paper', id)
}

// Minimal in-memory stand-in for the host's durable attachment store, so the
// image path can be exercised without a `dsh web` session. Only the two methods
// the plugin calls are implemented.
const imageStore = new Map()
const fakeAttachments = {
  imageLimits: { maxImageBytes: 20 * 1024 * 1024, maxImagesPerMessage: 20, maxMessageImageBytes: 200 * 1024 * 1024, maxImagePixels: 64e6, maxImageDimension: 8192 },
  async saveImage({ data, mediaType, name }) {
    const id = `att_fake_${imageStore.size + 1}_${Date.now()}`
    // Real dimensions are not needed for the plugin's own logic; the model
    // adapter would compute them, and this harness has no adapter.
    const ref = { attachmentId: id, mediaType, bytes: data.length, width: 0, height: 0, ...(name ? { name } : {}) }
    imageStore.set(id, { ref, data: Buffer.from(data) })
    return ref
  },
  async readImage(ref) {
    const hit = imageStore.get(String(ref.attachmentId))
    if (!hit) throw new Error(`unknown attachment ${ref.attachmentId}`)
    return hit
  },
}

// Test seam: what the last model call actually received.
const debugHandler = (req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(globalThis.__lastModelCall || null))
}

const handler = createHandler({
  ctx: {
    // The stub model service: resolveSelection() calls listProviders/listModels,
    // and streamHost() iterates stream(). Image resolution asks
    // ctx.get('attachments').
    llm: ctx.llm,
    get(name) { return name === 'attachments' ? fakeAttachments : undefined },
  },
  store,
  config: {},
  attachments: () => fakeAttachments,
})
const server = http.createServer((req, res) => {
  if (req.url === '/__last-model-call') return debugHandler(req, res)
  handler(req, res).catch((err) => {
    if (res.headersSent) { try { res.end() } catch { /* ignore */ } return }
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: String(err?.message || err) }))
  })
})
server.listen(PORT, '127.0.0.1', () => {
  console.log(`paper-studio local server → http://127.0.0.1:${PORT}/paper-studio/`)
})
