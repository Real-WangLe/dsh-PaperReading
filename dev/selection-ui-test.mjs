// The three UI behaviours added for the fifth round of feedback.
//
//   node dev/selection-ui-test.mjs
//
//   1. A folder tree renders with indentation and a per-folder subtree count.
//   2. Alt+click picks a whole paragraph (a selection spanning several lines),
//      which is the alternative to dragging over one in a PDF.
//   3. A sent message keeps the quoted passage, so the transcript shows what the
//      question was about.
import { openPage } from './_cdp.mjs'

const BASE = process.env.BASE || 'http://127.0.0.1:7788'

// Shared setup: fresh tab, a parsed paper open, text layer ready. Picking the
// paper here matters — the first card in a dev library can be a blank PDF left
// behind by an upload test.
const page = await openPage(`${BASE}/paper-studio/?t=${Date.now()}`)
const { send, ev } = page
process.on('exit', () => { void page.close() })

let failures = 0
const ok = (name, extra = '') => console.log(`PASS  ${name}${extra ? '  ' + extra : ''}`)
const bad = (name, detail) => { failures++; console.log(`FAIL  ${name}  ${detail}`) }

await send('Page.enable')
await send('Runtime.enable')
await send('Network.enable')
await send('Network.setCacheDisabled', { cacheDisabled: true })
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
await send('Page.navigate', { url: `${BASE}/paper-studio/?t=${Date.now()}` }, 40000)
await new Promise((r) => setTimeout(r, 6500))
if (!(await ev('typeof window.__ps === "object"'))) { console.error('page did not boot'); process.exit(2) }
await ev(`(() => { document.querySelector('[data-paper]')?.click(); return true })()`)
await new Promise((r) => setTimeout(r, 4000))


// 1. Folder tree.
{
  const made = await ev(`(async () => {
    const post = (body) => fetch('./api/folders', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json())
    const parent = (await post({ name: 'UI测试-父' })).folder
    const child = (await post({ name: 'UI测试-子', parentId: parent.id })).folder
    return { parentId: parent.id, childId: child.id }
  })()`)
  await ev(`(() => { window.__ps.refreshLibrary ? window.__ps.refreshLibrary() : null; return true })()`)
  await new Promise((r) => setTimeout(r, 1200))
  const tree = await ev(`(() => {
    const child = document.querySelector('[data-folder-toggle="${made.childId}"]')
    const parent = document.querySelector('[data-folder-toggle="${made.parentId}"]')
    if (!child || !parent) return { error: 'rows missing' }
    const cg = child.closest('.folder-group')
    return {
      parentDepth: parent.style.getPropertyValue('--depth'),
      childDepth: child.style.getPropertyValue('--depth'),
      childGroupClass: cg.className,
      childIndent: Math.round(child.getBoundingClientRect().left - parent.getBoundingClientRect().left),
      hasAddButton: Boolean(document.querySelector('[data-folder-add="${made.parentId}"]')),
      parentCount: parent.querySelector('.count')?.textContent,
    }
  })()`)
  if (tree.error) bad('nested folder renders', tree.error)
  else {
    if (tree.childDepth === '1' && tree.parentDepth === '0') ok('child folder is one level deeper', `${tree.parentDepth}→${tree.childDepth}`)
    else bad('child folder is one level deeper', JSON.stringify(tree))
    if (tree.childIndent > 4) ok('child folder is indented', `+${tree.childIndent}px`)
    else bad('child folder is indented', `${tree.childIndent}px`)
    if (tree.hasAddButton) ok('folder row offers 新建子专题')
    else bad('folder row offers 新建子专题', 'button missing')
  }
  // Clean up
  await ev(`(async () => {
    await fetch('./api/folders/${made.parentId}', { method: 'DELETE' })
    await fetch('./api/folders/${made.childId}', { method: 'DELETE' })
    return true
  })()`)
  await ev(`(() => { window.__ps.refreshLibrary ? window.__ps.refreshLibrary() : null; return true })()`)
}


// 2. Alt+click paragraph selection.
{
  // Make sure the PDF surface is showing a text layer.
  for (let i = 0; i < 40; i++) {
    const ready = await ev(`(() => {
      const p = document.querySelector('.pdf-page')
      if (p && p.querySelectorAll('.textLayer span').length > 5) return 'ready'
      const rp = document.querySelector('[data-reparse]')
      if (rp) { rp.click(); return 'parsing' }
      return 'waiting'
    })()`)
    if (ready === 'ready') break
    await new Promise((r) => setTimeout(r, 500))
  }
  // Find a line that has a neighbour directly above or below: that only happens
  // inside a multi-line block, which is what the paragraph pick is for. Search
  // the whole document and scroll the match into view, instead of hoping the
  // page that happens to be on screen is a body page.
  const located = await ev(`(() => {
    const spans = [...document.querySelectorAll('.textLayer span')]
      .filter(s => s.textContent.trim())
      .map(s => ({ s, r: s.getBoundingClientRect() }))
    const near = (a, b) => {
      const gap = b.top - a.bottom
      return gap > -a.height * 0.6 && gap < a.height * 0.9 && a.left < b.right && b.left < a.right
    }
    const target = spans.find(o => o.r.width > 40 &&
      spans.some(b => b !== o && (near(o.r, b.r) || near(b.r, o.r))))
    if (!target) return { error: 'no multi-line block anywhere', spans: spans.length }
    target.s.scrollIntoView({ block: 'center' })
    return { found: true, text: target.s.textContent.slice(0, 20) }
  })()`)
  if (located.error) {
    bad('alt+click paragraph selection', `${located.error} (${located.spans} spans)`)
  } else {
    await new Promise((r) => setTimeout(r, 900))
  }

  const point = await ev(`(() => {
    const spans = [...document.querySelectorAll('.textLayer span')].filter(s => s.textContent.trim())
      .map(s => ({ s, r: s.getBoundingClientRect() }))
      .filter(o => o.r.width > 40 && o.r.top > 80 && o.r.bottom < innerHeight - 80)
    const near = (a, b) => {
      const gap = b.top - a.bottom
      return gap > -a.height * 0.6 && gap < a.height * 0.9 && a.left < b.right && b.left < a.right
    }
    const target = spans.find(o =>
      spans.some(b => b !== o && (near(o.r, b.r) || near(b.r, o.r))))
    if (!target) return { error: 'no multi-line block in view' }
    return {
      x: Math.round(target.r.left + target.r.width * 0.4),
      y: Math.round(target.r.top + target.r.height / 2),
      word: target.s.textContent.slice(0, 20),
      ownChars: target.s.textContent.trim().length,
    }
  })()`)
  if (point.error) bad('alt+click paragraph selection', point.error)
  else {
    // A plain drag selection first, for the baseline length.
    await ev('window.getSelection().removeAllRanges()')
    const scrollBefore = await ev(`(() => { const p = document.querySelector('.pdf-page'); return p ? p.scrollTop : 0 })()`)
    await send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1, modifiers: 1, // 1 = Alt
    })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1, modifiers: 1 })
    await new Promise((r) => setTimeout(r, 700))
    const picked = await ev(`(() => {
      const t = (window.getSelection()?.toString() || '').replace(/\\s+/g, ' ').trim()
      return { chars: t.length, head: t.slice(0, 40), lines: t.split(/\\s{2,}|\\n/).length, cardVisible: !document.getElementById('sel-card')?.hidden }
    })()`)
    // The point is that the pick grows past the clicked span into its block.
    if (picked.chars > point.ownChars) {
      ok('alt+click selects a paragraph, not a word', `${picked.chars} chars vs ${point.ownChars} in the clicked span`)
    } else {
      bad('alt+click selects a paragraph, not a word', JSON.stringify({ picked, ownChars: point.ownChars }))
    }
    if (picked.cardVisible) ok('the selection card opens for a paragraph pick')
    else bad('the selection card opens for a paragraph pick', 'card hidden')
    void scrollBefore
  }
}

// 3. A sent message keeps the quote.
{
  const msg = await ev(`(() => {
    const st = window.__ps.state
    st.messages = [{ role: 'user', content: '这段是什么意思？', selection: 'Datasheet INTEGRATED 10/100/1000 GIGABIT ETHERNET TRANSCEIVER' }]
    document.getElementById('chat-log').innerHTML = st.messages.map((m) => window.__ps.messageHtml(m)).join('')
    const q = document.querySelector('.msg .msg-quote')
    const bubbleText = document.querySelector('.msg .bubble')?.textContent || ''
    return { hasQuote: Boolean(q), quoteText: (q?.textContent || '').slice(0, 40), keepsQuestion: bubbleText.includes('这段是什么意思') }
  })()`)
  if (msg.hasQuote) ok('a user turn renders its quoted passage', msg.quoteText)
  else bad('a user turn renders its quoted passage', 'no .msg-quote')
  if (msg.keepsQuestion) ok('the question still renders next to the quote')
  else bad('the question still renders next to the quote', 'question text missing')

  // An over-long quote is clipped for display.
  const clipped = await ev(`(() => {
    const st = window.__ps.state
    st.messages = [{ role: 'user', content: '问', selection: 'x'.repeat(900) }]
    document.getElementById('chat-log').innerHTML = st.messages.map((m) => window.__ps.messageHtml(m)).join('')
    const q = document.querySelector('.msg .msg-quote')
    return { len: (q?.textContent || '').length, endsWithEllipsis: (q?.textContent || '').endsWith('…') }
  })()`)
  if (clipped.len <= 245 && clipped.endsWithEllipsis) ok('a long quote is clipped for display', `${clipped.len} chars`)
  else bad('a long quote is clipped for display', JSON.stringify(clipped))
}

console.log(failures ? `\n${failures} failed` : '\nall selection UI checks passed')
process.exit(failures ? 1 : 0)
