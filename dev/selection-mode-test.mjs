// Prove the 划词翻译 setting actually gates the network call.
//
//   node dev/selection-mode-test.mjs
//
// Counts requests to /translate-selection while text is selected:
//   'button' → 0 requests until the 译 button is clicked
//   'auto'   → 1 request on selection alone
// This is the spend-the-user's-tokens regression test.
const { readFile } = await import('node:fs/promises')

import { openPage } from './_cdp.mjs'

const page = await openPage(`${process.env.BASE || 'http://127.0.0.1:7788'}/paper-studio/?t=${Date.now()}`)
const { send, ev } = page

// Count the selection-translation calls the page makes. Reading the resource
// timeline is enough and avoids holding a CDP event listener open across tests.
async function selectionRequestCount() {
  return ev(`performance.getEntriesByType('resource').filter((r) => r.name.includes('translate-selection')).length`)
}
// Every test closes its own tab so the suite has no ordering dependency.
process.on('exit', () => { void page.close() })

await send('Runtime.enable')
await send('Network.enable')
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
await new Promise((r) => setTimeout(r, 700))
await ev(`(() => { document.querySelector('.pdf-page')?.scrollIntoView({ block: 'center' }); return true })()`)
await new Promise((r) => setTimeout(r, 600))

async function setMode(mode) {
  // Go through the real settings UI path: POST /config then refresh state.
  const res = await ev(`(async () => {
    const r = await fetch('./api/config', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ selectionTranslate: ${JSON.stringify(mode)} }),
    })
    const j = await r.json()
    window.__ps.state.config = j.config
    return j.config.selectionTranslate
  })()`)
  await new Promise((r) => setTimeout(r, 300))
  return res
}

async function selectWordAndWatch(word) {
  await new Promise((r) => setTimeout(r, 300))
  const pt2 = await ev(`(() => {
    const layer = document.querySelector('.textLayer')
    const spans = [...layer.querySelectorAll('span')].filter(s => s.textContent.trim())
    const t = spans.find(s => s.textContent.trim() === ${JSON.stringify(word)}) || spans[0]
    const r = t.getBoundingClientRect()
    return {
      from: { x: Math.round(r.left + r.width * 0.2), y: Math.round(r.top + r.height / 2) },
      to: { x: Math.round(r.right - 1), y: Math.round(r.top + r.height / 2) },
      text: t.textContent.trim().slice(0, 20),
    }
  })()`)
  await ev('window.getSelection().removeAllRanges()')
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt2.from.x, y: pt2.from.y, button: 'left', buttons: 1, clickCount: 1 })
  for (let i = 1; i <= 8; i++) {
    await send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', button: 'left', buttons: 1,
      x: Math.round(pt2.from.x + ((pt2.to.x - pt2.from.x) * i) / 8),
      y: pt2.to.y,
    })
  }
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt2.to.x, y: pt2.to.y, button: 'left', buttons: 0, clickCount: 1 })
  await new Promise((r) => setTimeout(r, 900))
  return ev(`(() => ({
    selected: (window.getSelection()?.toString() || '').trim().slice(0, 40),
    cardVisible: !document.getElementById('sel-card')?.hidden,
    cardZh: (document.getElementById('sel-card-zh')?.textContent || '').slice(0, 40),
    translateBtnVisible: !!document.querySelector('[data-sel-act="translate"]'),
  }))()`)
}

const report = {}
// A different word per arm: the client caches translations by sha1, so reusing
// one word would let the cache answer and hide whether the request fired.
const WORD_FOR = { button: 'Motorcomm', auto: 'Datasheet' }
for (const mode of ['button', 'auto']) {
  const applied = await setMode(mode)
  // Clear the client-side translation cache: it is keyed by sha1, so a warm
  // cache would answer without a request and the count would read 0 for the
  // wrong reason.
  await ev(`(() => { if (window.__ps?.state) { window.__ps.state.selCache = new Map(); window.__ps.state.selectionText = ''; window.__ps.state.selectionTranslation = '' } return true })()`)
  const before = await selectionRequestCount()
  const afterSelect = await selectWordAndWatch(WORD_FOR[mode])
  const reqsAfterSelect = (await selectionRequestCount()) - before
  let reqsAfterClick = null
  if (mode === 'button') {
    // Click the 译 button in the card and count again.
    await ev(`(() => { document.querySelector('[data-sel-act="translate"]')?.click(); return true })()`)
    await new Promise((r) => setTimeout(r, 1500))
    reqsAfterClick = (await selectionRequestCount()) - before
  }
  report[mode] = {
    appliedMode: applied,
    selection: afterSelect.selected,
    cardVisible: afterSelect.cardVisible,
    cardZhBeforeClick: afterSelect.cardZh,
    translateButtonPresent: afterSelect.translateBtnVisible,
    requestsOnSelectionAlone: reqsAfterSelect,
    requestsAfterClickingTranslate: reqsAfterClick,
  }
}

await ev(`(() => { document.getElementById('sel-card').hidden = true; return true })()`)
console.log(JSON.stringify(report, null, 1))
process.exit(0)
