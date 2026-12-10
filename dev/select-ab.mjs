// A/B: the same drags with the pdf.js size chain enabled vs disabled.
//
//   node dev/select-ab.mjs [width] [height]
//
// "before" reproduces the shipped 0.6.4 behaviour by neutralising the size
// chain (every span falls back to the inherited font-size), "after" is what the
// fork ships. Both arms run in the same session so the viewport override holds.
const { readFile } = await import('node:fs/promises')

import { openPage } from './_cdp.mjs'

const page = await openPage(`${process.env.BASE || 'http://127.0.0.1:7788'}/paper-studio/?t=${Date.now()}`)
const { send, ev } = page
// Every test closes its own tab so the suite has no ordering dependency.
process.on('exit', () => { void page.close() })

await send('Runtime.enable')
// The viewport is already set by openPage from the [width] [height] arguments.
await new Promise((r) => setTimeout(r, 700))

const BEFORE_CSS = `
  .textLayer { --total-scale-factor: initial !important; --text-scale-factor: initial !important; --min-font-size: initial !important; --min-font-size-inv: initial !important; }
  .textLayer > :not(.markedContent),
  .textLayer .markedContent span:not(.markedContent) { font-size: 14px !important; transform: translate(var(--tx, 0), var(--ty, 0)) !important; }
  .textLayer span { pointer-events: auto !important; }
  .textLayer { pointer-events: none !important; }
`

async function setArm(arm) {
  await ev(`(() => {
    let el = document.getElementById('__ab');
    if (!el) { el = document.createElement('style'); el.id = '__ab'; document.head.appendChild(el) }
    el.textContent = ${JSON.stringify(arm === 'before' ? BEFORE_CSS : '')};
    return true
  })()`)
  await new Promise((r) => setTimeout(r, 500))
}

async function measure(zoom) {
  await ev(`(() => { if (window.__ps?.setPdfZoom) window.__ps.setPdfZoom(${zoom}); return true })()`)
  await new Promise((r) => setTimeout(r, 800))
  await ev(`(() => { document.querySelector('.pdf-page')?.scrollIntoView({ block: 'center' }); return true })()`)
  await new Promise((r) => setTimeout(r, 400))

  return ev(`(() => {
    const pageEl = [...document.querySelectorAll('.pdf-page')].find(p => p.querySelector('.textLayer'))
    if (!pageEl) return { error: 'no page' }
    const canvas = pageEl.querySelector('canvas')
    const layer = pageEl.querySelector('.textLayer')
    const spans = [...layer.querySelectorAll('span')].filter(s => s.textContent.trim())
    if (!spans.length) return { error: 'no spans' }
    const target = spans.find(s => s.textContent.trim() === 'Datasheet') || spans[0]
    const r = target.getBoundingClientRect()
    const pageRect = pageEl.getBoundingClientRect()
    const scale = Number(layer.style.getPropertyValue('--scale-factor')) || 1
    return {
      fontSize: parseFloat(getComputedStyle(target).fontSize),
      box: [Math.round(r.width * 10) / 10, Math.round(r.height * 10) / 10],
      pageW: Math.round(pageRect.width),
      pageH: Math.round(pageRect.height),
      canvasW: canvas ? canvas.width : null,
      scale,
      mid: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) },
      from: { x: Math.round(r.left + r.width * 0.35), y: Math.round(r.top + r.height / 2) },
      to: { x: Math.round(r.right - 1), y: Math.round(r.top + r.height / 2) },
      fromGap: { x: Math.round(r.left + 2), y: Math.round(r.top) - 1 },
      hit: (() => { const el = document.elementFromPoint(Math.round(r.left + r.width/2), Math.round(r.top + r.height/2)); return el ? el.tagName : null })(),
      word: target.textContent.trim().slice(0, 20),
    }
  })()`)
}

async function drag(from, to) {
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 })
  for (let i = 1; i <= 10; i++) {
    await send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', button: 'left', buttons: 1,
      x: Math.round(from.x + ((to.x - from.x) * i) / 10),
      y: Math.round(from.y + ((to.y - from.y) * i) / 10),
    })
  }
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 })
  await new Promise((r) => setTimeout(r, 280))
  return ev(`(() => { const s = window.getSelection(); const t = s ? s.toString().replace(/\\s+/g,' ').trim() : ''; return { chars: t.length, text: t.slice(0, 50) } })()`)
}

const out = []
for (const arm of ['before', 'after']) {
  await setArm(arm)
  for (const zoom of [0.75, 1, 1.25]) {
    const info = await measure(zoom)
    if (info.error) { out.push({ arm, zoom, ...info }); continue }
    await ev('window.getSelection().removeAllRanges()')
    const inside = await drag(info.from, info.to)
    await ev('window.getSelection().removeAllRanges()')
    const gap = await drag(info.fromGap, info.to)
    out.push({
      arm, zoom,
      fontSizePx: info.fontSize,
      boxW: info.box[0], boxH: info.box[1],
      hit: info.hit,
      wordInside: inside.chars,
      gapAbove: gap.chars,
    })
  }
}

console.log(JSON.stringify(out, null, 1))
process.exit(0)
