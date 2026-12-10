// End-to-end selection test against the running plugin UI.
//
//   node dev/select-test.mjs [width] [height]
//
// A CDP viewport override only lives as long as one DevTools session, so the
// resize, the geometry probe and every drag share a single connection here.
// Synthetic MouseEvents cannot create a text selection (they always yield 0
// characters), so the drags go through Input.dispatchMouseEvent.
//
// Reads the paper text from the live DOM: the first page is scrolled into view,
// then a word is picked and dragged over from three starting points.
const { readFile } = await import('node:fs/promises')

import { openPage } from './_cdp.mjs'

const page = await openPage(`${process.env.BASE || 'http://127.0.0.1:7788'}/paper-studio/?t=${Date.now()}`)
const { send, ev } = page
// Every test closes its own tab so the suite has no ordering dependency.
process.on('exit', () => { void page.close() })

await send('Runtime.enable')
// The viewport is set by openPage from the [width] [height] arguments.
await new Promise((r) => setTimeout(r, 700))

const layout = await ev(`(() => {
  const R = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) } }
  return {
    win: [innerWidth, innerHeight],
    railOverlay: getComputedStyle(document.querySelector('.rail')).position === 'absolute',
    rail: R(document.querySelector('.rail')),
    reader: R(document.querySelector('.reader')),
  }
})()`)
console.error('layout:', JSON.stringify(layout))

// Scroll the first PDF page into view so the word is inside the viewport.
await ev(`(() => { const p = document.querySelector('.pdf-page'); p?.scrollIntoView({ block: 'center' }); return true })()`)
await new Promise((r) => setTimeout(r, 600))

async function pickWordAndPoints(word) {
  return ev(`(() => {
    const pages = [...document.querySelectorAll('.pdf-page')]
    for (const pageEl of pages) {
      const layer = pageEl.querySelector('.textLayer')
      if (!layer) continue
      const spans = [...layer.querySelectorAll('span')].filter(s => s.textContent.trim())
      const t = spans.find(s => s.textContent.trim() === ${JSON.stringify(word)})
      if (!t) continue
      const r = t.getBoundingClientRect()
      if (r.bottom < 0 || r.top > innerHeight) continue
      const midY = Math.round(r.top + r.height / 2)
      const hitCheck = (x, y) => { const el = document.elementFromPoint(x, y); return el ? el.tagName + '.' + String(el.className).slice(0,30) : null }
      return {
        word: t.textContent.trim(),
        fontSize: getComputedStyle(t).fontSize,
        rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
        hitAtMid: hitCheck(Math.round(r.left + r.width/2), midY),
        from: { x: Math.round(r.left + r.width * 0.35), y: midY },
        to: { x: Math.round(r.right - 1), y: midY },
        fromGap: { x: Math.round(r.left + 2), y: Math.round(r.top) - 1 },
        fromRight: { x: Math.round(r.right + 20), y: midY },
        fromAbove: { x: Math.round(r.left + 2), y: Math.round(r.top) - 4 },
      }
    }
    const anyLayer = document.querySelector('.textLayer')
    return { error: 'word not visible', spanCount: anyLayer ? anyLayer.querySelectorAll('span').length : 0 }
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
  await new Promise((r) => setTimeout(r, 300))
  return ev(`(() => {
    const s = window.getSelection()
    const text = s ? s.toString().replace(/\\s+/g, ' ').trim() : ''
    return { chars: text.length, text: text.slice(0, 60), cardVisible: !document.getElementById('sel-card')?.hidden }
  })()`)
}

const results = []
for (const zoom of [1, 0.75, 1.25]) {
  await ev(`(() => { if (window.__ps?.setPdfZoom) window.__ps.setPdfZoom(${zoom}); return true })()`)
  await new Promise((r) => setTimeout(r, 900))
  await ev(`(() => { const p = document.querySelector('.pdf-page'); p?.scrollIntoView({ block: 'center' }); return true })()`)
  await new Promise((r) => setTimeout(r, 500))

  const info = await pickWordAndPoints('Datasheet')
  if (info.error) { results.push({ zoom, ...info }); continue }
  await ev('window.getSelection().removeAllRanges()')
  const wordInside = await drag(info.from, info.to)
  await ev('window.getSelection().removeAllRanges()')
  const gapAbove = await drag(info.fromGap, info.to)
  await ev('window.getSelection().removeAllRanges()')
  const rightOfWord = await drag(info.fromRight, info.to)
  results.push({ zoom, word: info.word, fontSize: info.fontSize, rect: info.rect, hitAtMid: info.hitAtMid, wordInside, gapAbove, rightOfWord })
}

console.log(JSON.stringify(results, null, 1))
process.exit(0)
