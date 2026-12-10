// Table text must be selectable, and a drag must not jump back to the page top.
//
//   node dev/table-selection-test.mjs
//
// The reader sets `pointer-events: none` on the text layer and `auto` only on the
// spans. That is what makes hit-testing follow the glyphs instead of the layer's
// bounding box, but it also means a press in the blank part of a table cell lands
// on the canvas: the browser has no text anchor there, so the drag produced an
// empty selection. Datasheets are mostly table, so the bug showed up only there.
const { openPage } = await import('./_cdp.mjs')

const page = await openPage(`${process.env.BASE || 'http://127.0.0.1:7788'}/paper-studio/?t=${Date.now()}`)
const { send, ev } = page
process.on('exit', () => { void page.close() })

let failures = 0
const ok = (name, extra = '') => console.log(`PASS  ${name}${extra ? '  ' + extra : ''}`)
const bad = (name, detail) => { failures++; console.log(`FAIL  ${name}  ${detail}`) }

// Find a page region that looks like a table: several short spans on the same
// row, separated by gaps wide enough that a press between them lands on nothing.
const target = await ev(`(() => {
  const pages = [...document.querySelectorAll('.pdf-page')]
  for (let i = 0; i < pages.length; i++) {
    const spans = [...pages[i].querySelectorAll('.textLayer span')]
      .filter(s => s.textContent.trim())
      .map(s => ({ s, r: s.getBoundingClientRect() }))
    // group by rounded centre-y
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
          // scroll it into view and re-measure
          pages[i].scrollIntoView({ block: 'center' })
          return { pageIndex: i, page: pages[i].dataset.page, gap: Math.round(gap) }
        }
      }
    }
  }
  return { error: 'no table-like row found' }
})()`)

if (target.error) {
  bad('a table row is available to test', target.error)
} else {
  await new Promise((r) => setTimeout(r, 1200))

  // Re-locate the gap after scrolling: the first pass may have found the row on
  // a page that had not been painted yet.
  const spot = await ev(`(async () => {
    const page = document.querySelector('.pdf-page[data-page="${target.page}"]')
    if (!page) return { error: 'page gone' }
    const findGap = () => {
      const spans = [...page.querySelectorAll('.textLayer span')]
        .filter(s => s.textContent.trim())
        .map(s => ({ s, r: s.getBoundingClientRect() }))
      const rows = new Map()
      for (const o of spans) {
        if (!o.r.width) continue
        const key = Math.round((o.r.top + o.r.bottom) / 2 / 4)
        if (!rows.has(key)) rows.set(key, [])
        rows.get(key).push(o)
      }
      for (const row of rows.values()) {
        row.sort((a, b) => a.r.left - b.r.left)
        for (let k = 1; k < row.length; k++) {
          const gapPx = row[k].r.left - row[k - 1].r.right
          if (gapPx > 8 && gapPx < 40) {
            const left = row[k - 1]
            return {
              x: Math.round((left.r.right + row[k].r.left) / 2),
              y: Math.round((row[k].r.top + row[k].r.bottom) / 2),
              cellLeft: Math.round(left.r.left),
              cellRight: Math.round(left.r.right),
              cellText: left.s.textContent.trim().slice(0, 30),
            }
          }
        }
      }
      return null
    }
    // Bring the found row into the middle of the viewport, then measure again.
    for (let attempt = 0; attempt < 4; attempt++) {
      const found = findGap()
      if (found && found.y > 140 && found.y < innerHeight - 140) return found
      if (found) {
        const el = page.querySelector('.textLayer span')
        el?.scrollIntoView({ block: 'center' })
      }
      await new Promise(r => setTimeout(r, 900))
    }
    return { error: 'gap not in viewport after scrolling' }
  })()`)

  if (spot.error) {
    bad('the table gap is measurable', spot.error)
  } else {
    // 1. A drag that starts in the gap must select text, not nothing.
    await ev('window.getSelection().removeAllRanges()')
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: spot.x, y: spot.y, button: 'left', buttons: 1, clickCount: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: spot.x + 6, y: spot.y, button: 'left', buttons: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: spot.x + 40, y: spot.y, button: 'left', buttons: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: spot.x + 40, y: spot.y, button: 'left', buttons: 0, clickCount: 1 })
    await new Promise((r) => setTimeout(r, 400))

    const fromGap = await ev(`(() => ({
      chars: (window.getSelection()?.toString() || '').replace(/\\s+/g, ' ').trim().length,
      text: (window.getSelection()?.toString() || '').replace(/\\s+/g, ' ').trim().slice(0, 40),
      card: !document.getElementById('sel-card').hidden,
    }))()`)
    if (fromGap.chars > 0) ok('a drag starting in a table gap selects text', `${fromGap.chars} chars: ${fromGap.text}`)
    else bad('a drag starting in a table gap selects text', '0 characters selected')

    // 2. Starting inside a cell and dragging past its right edge must not snap
    //    back to the page header.
    await ev('window.getSelection().removeAllRanges()')
    const cellX = Math.round((spot.cellLeft + spot.cellRight) / 2)
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cellX, y: spot.y, button: 'left', buttons: 1, clickCount: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: spot.cellRight + 6, y: spot.y, button: 'left', buttons: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: spot.cellRight + 24, y: spot.y, button: 'left', buttons: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: spot.cellRight + 24, y: spot.y, button: 'left', buttons: 0, clickCount: 1 })
    await new Promise((r) => setTimeout(r, 400))

    const overshoot = await ev(`(() => {
      const t = (window.getSelection()?.toString() || '').replace(/\\s+/g, ' ').trim()
      return { chars: t.length, text: t.slice(0, 60) }
    })()`)
    const jumpedToHeader = /Datasheet|VERSION|DATE/i.test(overshoot.text) && overshoot.chars > 40
    if (!jumpedToHeader) ok('dragging past a cell edge does not jump to the page header', `${overshoot.chars} chars`)
    else bad('dragging past a cell edge does not jump to the page header', overshoot.text)

    // 3. Body text keeps working the way it did.
    const bodyScroll = await ev(`(() => {
      const page = document.querySelector('.pdf-page[data-page="2"]') || document.querySelector('.pdf-page')
      const spans = [...page.querySelectorAll('.textLayer span')]
        .filter(s => s.textContent.trim() && s.getBoundingClientRect().width > 60)
      const t = spans[0]
      if (!t) return { error: 'no wide span' }
      t.scrollIntoView({ block: 'center' })
      return { found: true }
    })()`)
    // Re-measure after the scroll settles: lazy page rendering changes layout, so
    // coordinates taken before it are stale and the drag lands on nothing.
    await new Promise((r) => setTimeout(r, 900))
    const body = await ev(`(() => {
      const page = document.querySelector('.pdf-page[data-page="2"]') || document.querySelector('.pdf-page')
      const spans = [...page.querySelectorAll('.textLayer span')]
        .filter(s => s.textContent.trim() && s.getBoundingClientRect().width > 60)
        .map(s => ({ s, r: s.getBoundingClientRect() }))
        .filter(o => o.r.top > 140 && o.r.bottom < innerHeight - 140)
      const t = spans[0]
      if (!t) return { error: 'no wide span in view' }
      return { x: Math.round(t.r.left + 6), y: Math.round(t.r.top + t.r.height / 2), right: Math.round(t.r.right - 6) }
    })()`)
    if (!bodyScroll.error && !body.error) {
      await ev('window.getSelection().removeAllRanges()')
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: body.x, y: body.y, button: 'left', buttons: 1, clickCount: 1 })
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round((body.x + body.right) / 2), y: body.y, button: 'left', buttons: 1 })
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: body.right, y: body.y, button: 'left', buttons: 0, clickCount: 1 })
      await new Promise((r) => setTimeout(r, 400))
      const bodySel = await ev(`(window.getSelection()?.toString() || '').trim().length`)
      if (bodySel > 20) ok('body-text drag still selects', `${bodySel} chars`)
      else bad('body-text drag still selects', `${bodySel} chars`)
    }
  }
}

// 4. The prompts mention how to answer about tables.
{
  const state = await (await fetch(`${process.env.BASE || 'http://127.0.0.1:7788'}/paper-studio/api/state`)).json()
  const chat = state.config?.promptDefaults?.chat || ''
  const selection = state.config?.promptDefaults?.selection || ''
  if (/表格/.test(chat) && /寄存器|引脚/.test(chat)) ok('the chat prompt covers datasheet tables')
  else bad('the chat prompt covers datasheet tables', chat.slice(-120))
  if (/单元格|表格/.test(selection)) ok('the selection prompt covers table cells')
  else bad('the selection prompt covers table cells', selection.slice(0, 120))
}

console.log(failures ? `\n${failures} failed` : '\nall table-selection checks passed')
process.exit(failures ? 1 : 0)
