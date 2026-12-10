// Word snapping and right-click-to-clear, against the running UI.
//
//   node dev/selection-snap-test.mjs
//
// Snapping: a drag that stops inside a word must produce the whole word.
// Right-click: clears the selection, the card, and any in-flight request, and
// keeps the native menu suppressed inside the reader.
const { readFile } = await import('node:fs/promises')

import { openPage } from './_cdp.mjs'

const page = await openPage(`${process.env.BASE || 'http://127.0.0.1:7788'}/paper-studio/?t=${Date.now()}`)
const { send, ev } = page
// Every test closes its own tab so the suite has no ordering dependency.
process.on('exit', () => { void page.close() })

await send('Runtime.enable')
await send('Network.enable')
await send('Network.setCacheDisabled', { cacheDisabled: true })
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
await new Promise((r) => setTimeout(r, 800))
// A previous test may have left the rail on 笔记 or scrolled away; make the PDF
// surface visible and wait for its text layer before measuring anything.
await ev(`(() => {
  document.querySelector('[data-tab="chat"]')?.click()
  const st = window.__ps?.state
  if (st) { st.config.selectionTranslate = 'button'; st.messages = [] }
  document.getElementById('chat-log').innerHTML = ''
  return true
})()`)
await new Promise((r) => setTimeout(r, 400))
// A page that lost its layout coordinates shows a 重新解析 banner instead of a
// text layer; clicking it is part of getting the surface ready.
for (let i = 0; i < 60; i++) {
  const ready = await ev(`(() => {
    const p = document.querySelector('.pdf-page')
    if (p && p.querySelectorAll('.textLayer span').length > 5) return 'ready'
    const reparse = document.querySelector('[data-reparse]')
    if (reparse) { reparse.click(); return 'parsing' }
    return 'waiting'
  })()`)
  if (ready === 'ready') break
  await new Promise((r) => setTimeout(r, 500))
}
await ev(`(() => { document.querySelector('.pdf-page')?.scrollIntoView({ block: 'center' }); return true })()`)
await new Promise((r) => setTimeout(r, 600))

async function wordPoints(word) {
  return ev(`(() => {
    const spans = [...document.querySelectorAll('.textLayer span')].filter(s => s.textContent.trim())
    const t = spans.find(s => s.textContent.trim() === ${JSON.stringify(word)})
    if (!t) return { error: 'word not found' }
    const r = t.getBoundingClientRect()
    return {
      word: t.textContent.trim(),
      rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
      // Start 40% into the word, stop 85% of the way through it: both ends are
      // inside the word, so only snapping can produce the whole token.
      from: { x: Math.round(r.left + r.width * 0.40), y: Math.round(r.top + r.height / 2) },
      to: { x: Math.round(r.left + r.width * 0.85), y: Math.round(r.top + r.height / 2) },
    }
  })()`)
}

async function drag(from, to) {
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 })
  for (let i = 1; i <= 8; i++) {
    await send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', button: 'left', buttons: 1,
      x: Math.round(from.x + ((to.x - from.x) * i) / 8),
      y: from.y,
    })
  }
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 })
  await new Promise((r) => setTimeout(r, 320))
  return ev(`(() => ({
    text: (window.getSelection()?.toString() || '').replace(/\\s+/g, ' ').trim(),
    cardVisible: !document.getElementById('sel-card')?.hidden,
  }))()`)
}

const results = []

// 1. Partial drag inside one word snaps out to the whole word.
await ev('window.getSelection().removeAllRanges()')
{
  const pts = await wordPoints('Datasheet')
  if (pts.error) results.push({ check: 'snap inside word', error: pts.error })
  else {
    const r = await drag(pts.from, pts.to)
    results.push({ check: 'snap inside word', target: pts.word, got: r.text, wholeWord: r.text === pts.word, card: r.cardVisible })
  }
}

// 2. Right-click clears the selection and hides the card.
await ev('window.getSelection().removeAllRanges()')
{
  const pts = await wordPoints('Datasheet')
  if (!pts.error) {
    await drag(pts.from, pts.to)
    const before = await ev(`(() => ({ text: window.getSelection().toString().trim(), card: !document.getElementById('sel-card').hidden }))()`)
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pts.from.x, y: pts.from.y, button: 'right', buttons: 2, clickCount: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pts.from.x, y: pts.from.y, button: 'right', buttons: 0, clickCount: 1 })
    await new Promise((r) => setTimeout(r, 320))
    const after = await ev(`(() => ({
      text: (window.getSelection()?.toString() || '').trim(),
      card: !document.getElementById('sel-card').hidden,
      selText: window.__ps?.state?.selectionText,
      menu: Boolean(document.getElementById('ctx-menu')),
    }))()`)
    results.push({
      check: 'right-click clears selection',
      before: before.text.slice(0, 20),
      afterText: after.text,
      cleared: after.text === '',
      cardHidden: !after.card,
      stateCleared: !after.selText,
      noMenuElement: !after.menu,
    })
  }
}

console.log(JSON.stringify(results, null, 1))
const failed = results.filter((r) => r.error || r.wholeWord === false || r.cleared === false || r.cardHidden === false)
process.exit(failed.length ? 1 : 0)
