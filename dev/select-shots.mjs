// Paint the text layer so the hit boxes are visible, then screenshot before/after.
//
//   node dev/select-shots.mjs [width] [height]
//
// In the shipped 0.6.4 CSS every span keeps font-size 14px, so the red boxes
// neither match the printed glyphs nor scale with zoom. With the size chain the
// boxes sit exactly on the words. The screenshots are the visual proof.
const { mkdir } = await import('node:fs/promises')

const { cdpPort } = await import('./_cdp.mjs')
const PORT = await cdpPort()
const WIDTH = Number(process.argv[2] || 1440)
const HEIGHT = Number(process.argv[3] || 900)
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

await send('Runtime.enable')
await send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false })
await new Promise((r) => setTimeout(r, 700))
await mkdir(OUT, { recursive: true })

const PAINT = `
  .textLayer span { color: transparent !important; background: rgba(200, 30, 40, .28) !important; outline: 1px solid rgba(160, 20, 30, .55) !important; }
`
const BEFORE = `
  .textLayer { --total-scale-factor: initial !important; --text-scale-factor: initial !important; }
  .textLayer > :not(.markedContent),
  .textLayer .markedContent span:not(.markedContent) { font-size: 14px !important; }
`

async function setCss(css) {
  await ev(`(() => {
    let el = document.getElementById('__shot');
    if (!el) { el = document.createElement('style'); el.id = '__shot'; document.head.appendChild(el) }
    el.textContent = ${JSON.stringify(css)};
    return true
  })()`)
  await new Promise((r) => setTimeout(r, 400))
}

async function shot(name) {
  const res = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  const { writeFile } = await import('node:fs/promises')
  await writeFile(`${OUT}/${name}.png`, Buffer.from(res.data, 'base64'))
  console.log('wrote', `${OUT}/${name}.png`)
}

await ev(`(() => { if (window.__ps?.setPdfZoom) window.__ps.setPdfZoom(1.25); return true })()`)
await new Promise((r) => setTimeout(r, 900))
await ev(`(() => { document.querySelector('.pdf-page')?.scrollIntoView({ block: 'start' }); return true })()`)
await new Promise((r) => setTimeout(r, 500))

await setCss(PAINT + BEFORE)
await shot('tl-before-125')
await setCss(PAINT)
await shot('tl-after-125')
await setCss('')
process.exit(0)
