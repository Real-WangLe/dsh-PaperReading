// Screenshots for the selection handles and the chat image composer.
//
//   node dev/ui-shots2.mjs
const { writeFile, mkdir } = await import('node:fs/promises')

const { cdpPort } = await import('./_cdp.mjs')
const PORT = await cdpPort()
const OUT = process.env.OUT_DIR || new URL('../shots/', import.meta.url).pathname

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const page = list.find((t) => t.type === 'page' && t.url.includes('paper-studio'))
if (!page) { console.error('no paper-studio page'); process.exit(1) }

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
await send('Network.enable')
await send('Network.setCacheDisabled', { cacheDisabled: true })
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
await new Promise((r) => setTimeout(r, 800))
await mkdir(OUT, { recursive: true })

// 1. A selection with the two edge handles visible.
await ev(`(() => {
  document.querySelector('.pdf-page')?.scrollIntoView({ block: 'center' })
  const spans = [...document.querySelectorAll('.textLayer span')].filter(s => s.textContent.trim())
  const t = spans.find(s => s.textContent.trim() === 'Datasheet')
  const idx = spans.indexOf(t)
  const rg = document.createRange()
  rg.setStart(t.firstChild, 0)
  // Extend to the end of the same line so both handles are on real text.
  const chain = spans.slice(idx, idx + 4)
  const last = chain[chain.length - 1] || t
  rg.setEnd(last.firstChild, last.textContent.length)
  const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(rg)
  window.__ps.selectionHandles()?.refresh()
  window.__ps.updateSelCardFor ? window.__ps.updateSelCardFor(sel.toString().replace(/\\s+/g,' ').trim(), 620, 430) : null
  return true
})()`)
await new Promise((r) => setTimeout(r, 500))
{
  const box = await ev(`(() => {
    const pageEl = document.querySelector('.pdf-page')
    const r = pageEl.getBoundingClientRect()
    return { x: Math.max(0, Math.round(r.left) - 20), y: Math.max(0, Math.round(r.top) - 20), width: Math.min(760, Math.round(r.width) + 40), height: Math.min(560, Math.round(r.height) + 40) }
  })()`)
  await shot('ui-selection-handles', box)
}

// 2. The composer with an uploaded thumbnail.
await ev(`(() => {
  window.getSelection()?.removeAllRanges()
  document.getElementById('sel-card').hidden = true
  window.__ps.selectionHandles()?.hide()
  window.__ps.state.chatShots = [{
    attachmentId: 'att_demo', mediaType: 'image/png', bytes: 84213,
    width: 900, height: 320, name: 'formula.png',
    preview: (() => {
      // A small inline PNG so the shot is self-contained.
      const c = document.createElement('canvas'); c.width = 128; c.height = 96
      const x = c.getContext('2d')
      x.fillStyle = '#fff8ee'; x.fillRect(0, 0, 128, 96)
      x.strokeStyle = '#8c2f39'; x.lineWidth = 3
      x.strokeRect(14, 30, 100, 36)
      x.fillStyle = '#3a352e'; x.font = '16px serif'
      x.fillText('y = Wx + b', 20, 54)
      return c.toDataURL('image/png')
    })(),
  }]
  document.querySelector('[data-tab="chat"]').click()
  return true
})()`)
await new Promise((r) => setTimeout(r, 600))
{
  // Re-render the strip through the app's own function.
  await ev(`(() => {
    window.__ps.state.chatShots = window.__ps.state.chatShots
    document.getElementById('chat-shots').hidden = false
    const shot = window.__ps.state.chatShots[0]
    document.getElementById('chat-shots').innerHTML =
      '<figure class="shot"><img src="' + shot.preview + '" alt="formula.png" />'
      + '<button type="button" class="shot-x" aria-label="移除这张图">×</button></figure>'
    return true
  })()`)
  await new Promise((r) => setTimeout(r, 300))
  const box = await ev(`(() => {
    const box = document.querySelector('.composer-box').getBoundingClientRect()
    return { x: Math.max(0, Math.round(box.left) - 14), y: Math.max(0, Math.round(box.top) - 14), width: Math.round(box.width) + 28, height: Math.round(box.height) + 28 }
  })()`)
  await shot('ui-chat-image-composer', box)
}

await ev(`(() => { window.__ps.state.chatShots = []; document.getElementById('chat-shots').hidden = true; return true })()`)
process.exit(0)
