// Capture the two selection modes and the top bar for the report.
//
//   node dev/ui-shots.mjs
const { mkdir, writeFile } = await import('node:fs/promises')

const { cdpPort } = await import('./_cdp.mjs')
const PORT = await cdpPort()
const OUT = process.env.OUT_DIR || new URL('../shots/', import.meta.url).pathname

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const page = list.find((t) => t.type === 'page' && t.url.includes('paper-studio'))
if (!page) { console.error('no paper-studio page open'); process.exit(1) }

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j) })
let id = 0
const pending = new Map()
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data)
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id)
    pending.delete(m.id)
    m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result)
  }
})
const send = (method, params = {}, ms = 25000) => Promise.race([
  new Promise((resolve, reject) => {
    const mid = ++id
    pending.set(mid, { resolve, reject })
    ws.send(JSON.stringify({ id: mid, method, params }))
  }),
  new Promise((_, reject) => setTimeout(() => reject(new Error(method + ' timeout')), ms)),
])
async function ev(expression) {
  const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails).slice(0, 400))
  return res.result.value
}
async function shot(name, clip) {
  const params = { format: 'png', captureBeyondViewport: false }
  if (clip) params.clip = { ...clip, scale: 2 }
  const res = await send('Page.captureScreenshot', params)
  await writeFile(`${OUT}/${name}.png`, Buffer.from(res.data, 'base64'))
  console.log('wrote', name)
}

await send('Runtime.enable')
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
await new Promise((r) => setTimeout(r, 700))
await mkdir(OUT, { recursive: true })

// 1. Pure top bar, 2x, to show the single translate entry.
const bar = await ev(`(() => { const r = document.querySelector('.topbar')?.getBoundingClientRect(); return r ? { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) } : null })()`)
if (bar) await shot('ui-topbar-2x', bar)

// 2. The open translate dropdown.
await ev(`(() => { document.getElementById('btn-translate-menu')?.click(); return true })()`)
await new Promise((r) => setTimeout(r, 400))
await shot('ui-translate-menu')
await ev(`(() => { document.body.click(); return true })()`)
await new Promise((r) => setTimeout(r, 250))

// 3. Settings: the 划词翻译 control.
await ev(`(() => { window.__ps.state.paper && null; document.getElementById('btn-settings')?.click(); return true })()`)
await new Promise((r) => setTimeout(r, 700))
const selRow = await ev(`(() => {
  const el = document.getElementById('selection-mode')
  if (!el) return null
  el.scrollIntoView({ block: 'center' })
  const r = el.closest('.field')?.getBoundingClientRect()
  return r ? { x: Math.max(0, Math.round(r.left) - 16), y: Math.max(0, Math.round(r.top) - 16), width: Math.round(r.width) + 32, height: Math.round(r.height) + 32 } : null
})()`)
await new Promise((r) => setTimeout(r, 400))
await shot('ui-settings-selection', selRow)
await ev(`(() => { document.getElementById('settings-close')?.click(); return true })()`)
await new Promise((r) => setTimeout(r, 300))

// 4. The selection card in button mode (no translation until clicked).
await ev(`(() => {
  const card = document.getElementById('sel-card')
  document.getElementById('sel-card-src').textContent = 'Datasheet INTEGRATED 10/100/1000 GIGABIT ETHERNET TRANSCEIVER'
  const zh = document.getElementById('sel-card-zh'); zh.textContent = ''; zh.classList.remove('loading')
  card.hidden = false
  card.style.left = '620px'; card.style.top = '430px'
  return true
})()`)
await new Promise((r) => setTimeout(r, 300))
const cardBox = await ev(`(() => { const r = document.getElementById('sel-card').getBoundingClientRect(); return { x: Math.round(r.left) - 12, y: Math.round(r.top) - 12, width: Math.round(r.width) + 24, height: Math.round(r.height) + 24 } })()`)
await shot('ui-sel-card-button', cardBox)

// 5. Same card after the 译 button produced a translation.
await ev(`(() => {
  document.getElementById('sel-card-zh').textContent = '（示例译文）数据手册：集成式 10/100/1000 千兆以太网收发器，版本 V1.06，日期 2024-02-27。'
  return true
})()`)
await new Promise((r) => setTimeout(r, 250))
await shot('ui-sel-card-translated', cardBox)
await ev(`(() => { document.getElementById('sel-card').hidden = true; return true })()`)

process.exit(0)
