// What wirePointerSelection's capture-phase preventDefault does to the existing
// mouse gestures. Every check below dispatches real mouse events through CDP:
// a synthetic MouseEvent cannot produce a browser selection, so it cannot tell
// "the gesture still works" from "the handler swallowed it".
//
//   node dev/pointer-selection-sideeffects-test.mjs
//
// The change intercepts mousedown only when the press misses every text span
// (a table cell's blank part). A press on a span must still reach the browser's
// own selection path, or double-click, shift+click and drag-scroll all break.
const { openPage } = await import('./_cdp.mjs')

const BASE = process.env.BASE || 'http://127.0.0.1:7788'
// Dual mode first: the table rows that these checks need only exist in the
// dual-column layout. The body-text checks switch to source below, because in
// dual mode the PDF is wider than its column and a press can land under the rail.
const page = await openPage(`${BASE}/paper-studio/?t=${Date.now()}`, { paper: false })
// Zoom lives in localStorage and survives runs, so a previous run's ctrl+wheel
// left the page at 300% and spans fell outside the viewport. Start from 100%.
await page.ev(`(() => {
  try { localStorage.setItem('paperstudio.pdfZoom', '1') } catch {}
  return true
})()`)
await page.send('Page.reload', { ignoreCache: false })
await new Promise((r) => setTimeout(r, 7000))
await page.ev(`window.__ps.openPaper(window.__ps.state.papers.find(p => p.indexed)?.id)`).catch(() => {})
await new Promise((r) => setTimeout(r, 3500));
const { send, ev } = page
process.on('exit', () => { void page.close() })

let failures = 0
// The reading layout this run started in; restored on the way out.
let originalMode = 'dual'
const ok = (name, extra = '') => console.log(`PASS  ${name}${extra ? '  ' + extra : ''}`)
const bad = (name, detail) => { failures++; console.log(`FAIL  ${name}  ${detail}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// The reader's horizontal bounds. In dual mode the PDF is wider than its column,
// so a span can render under the library rail; a press there hits the rail and
// the test would fail for the wrong reason.
// Intersection of the reader's box with the viewport. The PDF is wider than its
// column in dual mode, so its sheets are clipped by the reader and a point has to
// be inside both. Using the reader box alone let a press land on the rail.
const readerBounds = () => ev(`(() => {
  const r = document.getElementById('reader-scroll')
  if (!r) return null
  const b = r.getBoundingClientRect()
  const clip = { left: Math.max(b.left, 0), right: Math.min(b.right, innerWidth) }
  return { left: Math.round(clip.left) + 6, right: Math.round(clip.right) - 6 }
})()`)

const rect = (r) => r && {
  x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height),
  right: Math.round(r.right), bottom: Math.round(r.bottom),
}
const mouse = (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', {
  type, x: Math.round(x), y: Math.round(y), button: 'left', ...extra,
})
const scrollTop = () => ev(`Math.round(document.getElementById('reader-scroll').scrollTop)`)
const selection = () => ev(`(() => ({
  text: (window.getSelection()?.toString() || '').replace(/\\s+/g, ' ').trim(),
  card: !document.getElementById('sel-card').hidden,
}))()`)

// Record, from a capture listener registered after the app's own, whether the
// app's mousedown handler called preventDefault().
await ev(`(() => {
  window.__pd = []
  document.addEventListener('mousedown', (e) => {
    window.__pd.push({ prevented: e.defaultPrevented, target: (e.target.className || e.target.tagName || '').toString().slice(0, 30), shift: e.shiftKey })
  }, true)
  return true
})()`)

// ── locate a table row with a real gap between cells ──────────────────────
async function findTableSpot() {
  return ev(`(async () => {
    const pages = [...document.querySelectorAll('.pdf-page')]
    for (let i = 0; i < pages.length; i++) {
      pages[i].scrollIntoView({ block: 'center' })
      await new Promise(r => setTimeout(r, 250))
      const spans = [...pages[i].querySelectorAll('.textLayer span')]
        .filter(s => s.textContent.trim())
        .map(s => ({ s, r: s.getBoundingClientRect() }))
        .filter(o => o.r.width > 1 && o.r.top > 80 && o.r.bottom < innerHeight - 80)
      const rows = new Map()
      for (const o of spans) {
        const key = Math.round((o.r.top + o.r.bottom) / 2 / 4)
        if (!rows.has(key)) rows.set(key, [])
        rows.get(key).push(o)
      }
      for (const row of rows.values()) {
        row.sort((a, b) => a.r.left - b.r.left)
        for (let k = 1; k < row.length; k++) {
          const gap = row[k].r.left - row[k - 1].r.right
          if (gap > 8 && gap < 40) {
            const l = row[k - 1], rt = row[k]
            return {
              page: Number(pages[i].dataset.page),
              x: Math.round((l.r.right + rt.r.left) / 2), y: Math.round((l.r.top + l.r.bottom) / 2),
              cell: { left: Math.round(l.r.left), right: Math.round(l.r.right), y: Math.round((l.r.top + l.r.bottom) / 2), text: l.s.textContent.trim().slice(0, 30) },
              next: { x: Math.round(rt.r.left + 3), y: Math.round((rt.r.top + rt.r.bottom) / 2), text: rt.s.textContent.trim().slice(0, 20) },
            }
          }
        }
      }
    }
    return null
  })()`)
}

const spot = await findTableSpot()
if (!spot) {
  bad('a table gap is available to test', 'no row with an 8–40px gap found')
} else {
  console.log(`      (table page ${spot.page}, gap at ${spot.x},${spot.y})`)

  // ── A. press on a span must not be intercepted ──────────────────────────
  {
    await ev('window.getSelection().removeAllRanges(); window.__pd = []')
    // Re-measure: findTableSpot() scrolled while searching, so the coordinates it
    // recorded earlier no longer point at that cell.
    const cellPoint = await ev(`(() => {
      const page = document.querySelector('.pdf-page[data-page="${spot.page}"]') || document.querySelector('.pdf-page')
      const spans = [...page.querySelectorAll('.textLayer span')]
        .filter(s => s.textContent.trim())
        .map(s => ({ s, r: s.getBoundingClientRect() }))
        .filter(o => o.r.width > 20 && o.r.top > 100 && o.r.bottom < innerHeight - 100)
      if (!spans.length) return null
      spans.sort((a, b) => b.r.width - a.r.width)
      const o = spans[0]
      return { x: Math.round(o.r.left + 4), y: Math.round((o.r.top + o.r.bottom) / 2) }
    })()`)
    if (!cellPoint) { bad('a press on a table cell span keeps the native path', 'no span in view') }
    const cy = cellPoint ? cellPoint.y : spot.cell.y
    const cx = cellPoint ? cellPoint.x : spot.cell.left + 4
    await mouse('mousePressed', cx, cy, { buttons: 1, clickCount: 1 })
    await mouse('mouseReleased', cx, cy, { buttons: 0, clickCount: 1 })
    await sleep(200)
    const pd = await ev('window.__pd')
    const preventedOnSpan = pd.some((e) => e.prevented)
    if (!preventedOnSpan) ok('a press on a table cell span keeps the native path (no preventDefault)')
    else bad('a press on a table cell span keeps the native path', JSON.stringify(pd))
  }

  // The body-text checks need a fill-width column: switch to source mode, which
// strips the second column and gives each page the reader's full width. The mode
// is persisted, so `originalMode` (declared at module scope) is put back at the
// end of the run.
originalMode = await ev(`(() => {
  try { return localStorage.getItem('paperstudio.mode') || 'dual' } catch { return 'dual' }
})()`)
await ev(`(() => { document.querySelector('#mode-switch [data-mode="source"]')?.click(); return true })()`)
await new Promise((r) => setTimeout(r, 2200))
// Switching modes keeps the reader's scroll offset, which can leave the viewport
// between pages. Bring a real page back into view before sampling.
await ev(`(() => {
  const first = document.querySelector('.pdf-page')
  first?.scrollIntoView({ block: 'start' })
  return true
})()`)
await new Promise((r) => setTimeout(r, 1600))
const bounds = await readerBounds()

// ── B. double-click still selects a word ────────────────────────────────
  {
    await ev('window.getSelection().removeAllRanges(); window.__pd = []')
    // A span with a word-like content and room to the right.
    const word = await ev(`(() => {
      const page = document.querySelector('.pdf-page[data-page="${spot.page}"]')
      const spans = [...page.querySelectorAll('.textLayer span')]
        .map(s => ({ s, r: s.getBoundingClientRect(), t: s.textContent.trim() }))
        .filter(o => o.r.width > 30 && o.r.top > 80 && o.r.bottom < innerHeight - 80
          && o.r.left >= ${bounds.left} && o.r.right <= ${bounds.right})
      for (const o of spans) {
        const m = o.t.match(/[A-Za-z0-9_]{3,}/)
        if (!m) continue
        // offset of the word inside the span, in the middle
        const frac = (o.t.indexOf(m[0]) + m[0].length / 2) / Math.max(1, o.t.length)
        return { x: Math.round(o.r.left + o.r.width * frac), y: Math.round((o.r.top + o.r.bottom) / 2), word: m[0], full: o.t.slice(0, 40) }
      }
      return null
    })()`)
    if (!word) {
      bad('a word is available to double-click', 'no word-like span found')
    } else {
      const y = word.y
      await mouse('mousePressed', word.x, y, { buttons: 1, clickCount: 1 })
      await mouse('mouseReleased', word.x, y, { buttons: 0, clickCount: 1 })
      await mouse('mousePressed', word.x, y, { buttons: 1, clickCount: 2 })
      await mouse('mouseReleased', word.x, y, { buttons: 0, clickCount: 2 })
      await sleep(300)
      const sel = await selection()
      const dbl = await ev('window.__pd')
      const prevented = dbl.some((e) => e.prevented)
      // A word selection is short and contains the word under the pointer.
      if (!prevented && sel.text.length > 0 && sel.text.length <= word.full.length + 10) {
        ok('double-click selects a word', `${sel.text.length} chars: ${sel.text.slice(0, 40)}`)
      } else {
        bad('double-click selects a word', `prevented=${prevented} text=${JSON.stringify(sel.text.slice(0, 60))}`)
      }
      if (sel.card) ok('the selection card appears after a double-click')
      else bad('the selection card appears after a double-click', `text=${JSON.stringify(sel.text)}`)

      // ── C. shift+click extends the selection ────────────────────────────
      {
        const before = sel.text
        await ev('window.__pd = []')
        // shift+click on the next cell to the right, further away than a word.
        await mouse('mousePressed', spot.next.x, spot.next.y, { buttons: 1, clickCount: 1, modifiers: 8 })
        await mouse('mouseReleased', spot.next.x, spot.next.y, { buttons: 0, clickCount: 1, modifiers: 8 })
        await sleep(300)
        const after = await selection()
        const pd = await ev('window.__pd')
        const prevented = pd.some((e) => e.prevented)
        // The extension point may land in the next cell; the range must grow or
        // move to include it, never collapse to nothing.
        if (!prevented && after.text.length > 0) {
          ok('shift+click extends the selection', `"${before.slice(0, 12)}" → ${after.text.length} chars: ${after.text.slice(0, 50)}`)
        } else {
          bad('shift+click extends the selection', `prevented=${prevented} before=${JSON.stringify(before.slice(0, 30))} after=${JSON.stringify(after.text.slice(0, 60))}`)
        }
      }
    }
  }

  // ── D. drag from body text to the bottom edge auto-scrolls ─────────────
  {
    // Find a wide body span comfortably in view.
    const target = await ev(`(() => {
      // "Wide" is relative to the reader: in dual mode each column is only a few
      // hundred pixels, so an absolute 120px threshold found nothing.
      const span = ${bounds.right} - ${bounds.left}
      const pages = [...document.querySelectorAll('.pdf-page')]
      const candidates = []
      for (const page of pages) {
        for (const o of page.querySelectorAll('.textLayer span')) {
          const r = o.getBoundingClientRect()
          const text = o.textContent.trim()
          if (text.length < 8) continue
          if (r.top < 120 || r.bottom > innerHeight - 140) continue
          if (r.left < ${bounds.left} || r.right > ${bounds.right}) continue
          if (r.width < span * 0.3) continue
          candidates.push({ r, text })
        }
      }
      if (!candidates.length) return null
      candidates.sort((a, b) => b.r.width - a.r.width)
      const t = candidates[0]
      return { x: Math.round(t.r.left + 8), y: Math.round((t.r.top + t.r.bottom) / 2), text: t.text.slice(0, 20) }
    })()`)
    if (!target) {
      bad('a body span is available for the edge-scroll drag', 'no wide span in view')
    } else {
      await ev('window.getSelection().removeAllRanges()')
      const sc = await scrollTop()
      const edgeY = Math.round(await ev('innerHeight')) - 6
      await mouse('mousePressed', target.x, target.y, { buttons: 1, clickCount: 1 })
      await mouse('mouseMoved', target.x + 40, target.y + 40, { buttons: 1 })
      await mouse('mouseMoved', target.x + 40, edgeY, { buttons: 1 })
      for (let i = 0; i < 8; i++) {
        await mouse('mouseMoved', target.x + 40, edgeY, { buttons: 1 })
        await sleep(80)
      }
      const during = await scrollTop()
      await mouse('mouseReleased', target.x + 40, edgeY, { buttons: 0, clickCount: 1 })
      await sleep(200)
      const sel = await selection()
      if (during > sc + 20) ok('dragging body text to the bottom edge auto-scrolls', `scrollTop ${sc} → ${during}`)
      else bad('dragging body text to the bottom edge auto-scrolls', `scrollTop ${sc} → ${during}`)
      if (sel.text.length > 0) ok('the edge-scroll drag still produces a selection', `${sel.text.length} chars`)
      else bad('the edge-scroll drag still produces a selection', JSON.stringify(sel))
    }
  }

  // ── E. drag from the blank part of a cell: selects, card shows ─────────
  {
    // The selection card from the previous drag floats over the table and would
    // swallow the press; hide it and clear the selection first. The scroll
    // position also changed since `spot` was measured, so re-locate the gap.
    await ev(`(() => {
      document.getElementById('sel-card').hidden = true
      window.getSelection().removeAllRanges()
      window.__pd = []
      return true
    })()`)
    const fresh = await ev(`(() => {
      const page = document.querySelector('.pdf-page[data-page="${spot.page}"]') || document.querySelector('.pdf-page')
      const spans = [...page.querySelectorAll('.textLayer span')]
        .filter(s => s.textContent.trim())
        .map(s => ({ s, r: s.getBoundingClientRect() }))
        .filter(o => o.r.top > 120 && o.r.bottom < innerHeight - 120 && o.r.width > 0)
      const rows = new Map()
      for (const o of spans) {
        const key = Math.round((o.r.top + o.r.bottom) / 2 / 4)
        if (!rows.has(key)) rows.set(key, [])
        rows.get(key).push(o)
      }
      for (const row of rows.values()) {
        row.sort((a, b) => a.r.left - b.r.left)
        for (let k = 1; k < row.length; k++) {
          const gapPx = row[k].r.left - row[k - 1].r.right
          if (gapPx > 8 && gapPx < 40) {
            return { x: Math.round((row[k - 1].r.right + row[k].r.left) / 2), y: Math.round((row[k].r.top + row[k].r.bottom) / 2) }
          }
        }
      }
      return null
    })()`)
    if (fresh) { spot.x = fresh.x; spot.y = fresh.y }
    await mouse('mousePressed', spot.x, spot.y, { buttons: 1, clickCount: 1 })
    await mouse('mouseMoved', spot.x + 8, spot.y, { buttons: 1 })
    await mouse('mouseMoved', spot.x + 60, spot.y, { buttons: 1 })
    await mouse('mouseReleased', spot.x + 60, spot.y, { buttons: 0, clickCount: 1 })
    await sleep(400)
    const sel = await selection()
    const pd = await ev('window.__pd')
    if (pd.some((e) => e.prevented)) ok('the gap press is intercepted (the fix is active)')
    else bad('the gap press is intercepted', JSON.stringify(pd))
    if (sel.text.length > 0) ok('a gap-started drag selects text', `${sel.text.length} chars: ${sel.text.slice(0, 40)}`)
    else bad('a gap-started drag selects text', '0 chars')
    if (sel.card) ok('the selection card appears after a gap-started drag')
    else bad('the selection card appears after a gap-started drag', JSON.stringify(sel))
  }

  // ── F. gap-started drag to the bottom edge: does it auto-scroll? ───────
  {
    await ev('window.getSelection().removeAllRanges()')
    const sc = await scrollTop()
    const edgeY = Math.round(await ev('innerHeight')) - 6
    await mouse('mousePressed', spot.x, spot.y, { buttons: 1, clickCount: 1 })
    await mouse('mouseMoved', spot.x + 20, spot.y + 30, { buttons: 1 })
    await mouse('mouseMoved', spot.x + 20, edgeY, { buttons: 1 })
    for (let i = 0; i < 8; i++) {
      await mouse('mouseMoved', spot.x + 20, edgeY, { buttons: 1 })
      await sleep(80)
    }
    const during = await scrollTop()
    await mouse('mouseReleased', spot.x + 20, edgeY, { buttons: 0, clickCount: 1 })
    await sleep(200)
    // Informational: the custom selection path has no autoscroll of its own, so
    // a drag starting in a gap cannot extend past the viewport. It is a new path
    // with no prior behaviour to regress; record the measured fact.
    console.log(`INFO  gap-started drag to the bottom edge: scrollTop ${sc} → ${during}` +
      (during > sc + 20 ? ' (auto-scrolls)' : ' (no auto-scroll)'))
  }

  // ── G. wirePdfPan: drag-pan must not exist, and must not be introduced ──
  {
    const pan = await ev(`(() => {
      const src = String(document.querySelector('script[src*="app.js"]') ? 'x' : 'x')
      const wrap = document.getElementById('pdf-wrap')
      return { wired: wrap?.dataset.panWired || null }
    })()`)
    const sc = await ev(`(() => { const s = document.getElementById('reader-scroll'); return { top: Math.round(s.scrollTop), left: Math.round(s.scrollLeft) } })()`)
    await ev('window.getSelection().removeAllRanges()')
    // Press far from any text: the left margin of the page body, then drag.
    await mouse('mousePressed', 40, 300, { buttons: 1, clickCount: 1 })
    await mouse('mouseMoved', 140, 340, { buttons: 1 })
    await mouse('mouseMoved', 260, 420, { buttons: 1 })
    await mouse('mouseReleased', 260, 420, { buttons: 0, clickCount: 1 })
    await sleep(250)
    const after = await ev(`(() => { const s = document.getElementById('reader-scroll'); return { top: Math.round(s.scrollTop), left: Math.round(s.scrollLeft), sel: (window.getSelection()?.toString() || '').trim().length } })()`)
    if (after.top === sc.top && after.left === sc.left) {
      ok('a drag on the page background does not pan (no drag-pan exists)', `panWired=${pan.wired}`)
    } else {
      bad('a drag on the page background does not pan', JSON.stringify({ sc, after }))
    }
  }

  // ── H. ctrl+wheel zoom (the only thing wirePdfPan wires) still works ───
  {
    const before = await ev(`document.getElementById('zoom-label')?.textContent`)
    await send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: spot.x, y: spot.y, deltaX: 0, deltaY: -120,
      modifiers: 2, // ctrl
    })
    await sleep(700)
    const after = await ev(`document.getElementById('zoom-label')?.textContent`)
    if (before && after && before !== after) ok('ctrl+wheel still zooms the page', `${before} → ${after}`)
    else bad('ctrl+wheel still zooms the page', `before=${before} after=${after}`)
  }
}

// ── I. boot wiring is intact and did not throw ───────────────────────────
{
  const boot = await ev(`({ error: window.__bootError || null, hook: Boolean(window.__ps), pointer: typeof window.__ps?.updateSendButton })`)
  if (!boot.error && boot.hook) ok('boot finished without a wiring exception')
  else bad('boot finished without a wiring exception', JSON.stringify(boot))
}

// Leave the profile in the layout it was found in.
await ev(`(() => {
  try { localStorage.setItem('paperstudio.mode', ${JSON.stringify(originalMode)}) } catch {}
  return true
})()`)

console.log(failures ? `\n${failures} failed` : '\nall pointer-selection side-effect checks passed')
process.exit(failures ? 1 : 0)
