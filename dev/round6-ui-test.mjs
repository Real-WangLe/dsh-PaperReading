// Round 6 UI acceptance: page indicator (T1), one send/stop button (T2), rail
// footer without a model name (T3).
//
//   node dev/round6-ui-test.mjs
//
// The checks read the same numbers a person sees in the toolbar and the same
// button the person clicks; the streaming state is held open by delaying the
// chat fetch's headers, otherwise the local stub answers in ~200 ms and the
// stop state is gone before it can be observed.
const { openPage } = await import('./_cdp.mjs')

const BASE = process.env.BASE || 'http://127.0.0.1:7788'
const page = await openPage(`${BASE}/paper-studio/?t=${Date.now()}`)
const { send, ev } = page
process.on('exit', () => { void page.close() })

let failures = 0
const ok = (name, extra = '') => console.log(`PASS  ${name}${extra ? '  ' + extra : ''}`)
const bad = (name, detail) => { failures++; console.log(`FAIL  ${name}  ${detail}`) }
const info = (name, extra = '') => console.log(`INFO  ${name}${extra ? '  ' + extra : ''}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, timeout = 12000, step = 100) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await fn()) return true
    await sleep(step)
  }
  return false
}

// Independent measurement of what the indicator should say: the page whose
// sheet covers the most of the reader viewport, and the highest page number
// that exists at all.
const measure = () => ev(`(() => {
  const sc = document.getElementById('reader-scroll')
  const box = sc.getBoundingClientRect()
  const sheets = [...sc.querySelectorAll('.pdf-pair[data-page], .pdf-page[data-page]')]
  let best = null, bestVisible = 0
  for (const s of sheets) {
    const r = s.getBoundingClientRect()
    const v = Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top)
    if (v > bestVisible) { bestVisible = v; best = s }
  }
  const distinct = new Set(sheets.map((s) => Number(s.dataset.page)))
  return {
    indicator: document.getElementById('page-indicator')?.textContent || '',
    current: best ? Number(best.dataset.page) : null,
    total: Math.max(0, ...distinct),
    distinctPages: distinct.size,
    sheetCount: sheets.length,
    paragraphs: window.__ps.state.text?.paragraphs?.length || 0,
    paperPages: window.__ps.state.paper?.pages || 0,
    moduleTotal: null,
  }
})()`)

function parseIndicator(text) {
  const m = String(text).match(/^(?:(\d+)\/)?(\d+) · (\d+) 段$/)
  if (!m) return null
  const [, here, total, paragraphs] = m
  return { here: here ? Number(here) : null, total: Number(total), paragraphs: Number(paragraphs) }
}

await waitFor(() => ev(`document.querySelectorAll('.pdf-page').length > 0`))

// ── T1: page indicator ────────────────────────────────────────────────────
{
  const m = await measure()
  const parsed = parseIndicator(m.indicator)
  if (parsed) ok('the toolbar shows 当前页/总页 · N 段', `"${m.indicator}"`)
  else bad('the toolbar shows 当前页/总页 · N 段', JSON.stringify(m.indicator))
  if (parsed && parsed.total === m.total) ok('the total equals the highest rendered page', `${parsed.total} = ${m.total}`)
  else bad('the total equals the highest rendered page', `label=${parsed?.total} dom=${m.total}`)
  if (parsed && parsed.paragraphs === m.paragraphs) ok('the paragraph count is the extracted one', `${parsed.paragraphs}`)
  else bad('the paragraph count is the extracted one', `label=${parsed?.paragraphs} state=${m.paragraphs}`)
  if (m.distinctPages === m.paperPages) ok('every page has a sheet in the DOM (nothing is missing)', `${m.distinctPages}/${m.paperPages}`)
  else bad('every page has a sheet in the DOM', `${m.distinctPages}/${m.paperPages}`)
  if (parsed && parsed.here === m.current) ok('the position equals the most visible page', `${parsed.here}`)
  else bad('the position equals the most visible page', `label=${parsed?.here} measured=${m.current}`)

  // Duplicate data-page under dual mode must not inflate the total.
  const dup = await ev(`(() => {
    const pages = [...document.querySelectorAll('.pdf-page[data-page]')]
    const firstPair = document.querySelector('.pdf-pair[data-page]')
    return {
      pagesPerPair: firstPair ? firstPair.querySelectorAll('.pdf-page[data-page]').length : 0,
      sameNumberTwice: firstPair ? [...firstPair.querySelectorAll('.pdf-page[data-page]')].map((e) => e.dataset.page) : [],
      pageCount: pages.length,
    }
  })()`)
  if (dup.pagesPerPair === 2 && parsed && parsed.total === m.paperPages) {
    ok('a data-page rendered twice (dual mode) does not change the total', `${dup.pageCount} sheets, ${m.paperPages} pages`)
  } else {
    bad('a data-page rendered twice (dual mode) does not change the total', JSON.stringify(dup))
  }
}

// ── T1: scrolling updates the number ─────────────────────────────────────
{
  const before = (await measure()).indicator
  const cx = await ev(`(() => { const r = document.getElementById('reader-scroll').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`)
  for (let i = 0; i < 6; i++) {
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: cx.x, y: cx.y, deltaX: 0, deltaY: 1400 })
    await sleep(180)
  }
  await sleep(500)
  const m = await measure()
  const parsed = parseIndicator(m.indicator)
  if (parsed && parsed.here === m.current && m.indicator !== before) {
    ok('scrolling the PDF moves the current-page number', `${before} → ${m.indicator}`)
  } else {
    bad('scrolling the PDF moves the current-page number', `before=${before} now=${m.indicator} measuredPage=${m.current}`)
  }
}

// ── T1: typed page number + Enter ─────────────────────────────────────────
{
  const target = 60
  await ev(`(() => { const i = document.getElementById('page-jump'); i.value = '${target}'; i.focus(); return true })()`)
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
  // scrollIntoView uses smooth behaviour; wait for the animation to settle.
  await waitFor(async () => {
    const x = parseIndicator((await measure()).indicator)
    return x && x.here === target
  }, 6000, 150)
  const m = await measure()
  const parsed = parseIndicator(m.indicator)
  const inputValue = await ev(`document.getElementById('page-jump')?.value`)
  if (parsed && parsed.here === target && parsed.here === m.current) {
    ok('Enter in the jump box moves to that page and the label follows', `"${m.indicator}"`)
  } else {
    bad('Enter in the jump box moves to that page and the label follows', `"${m.indicator}" measured=${m.current} target=${target}`)
  }
  if (inputValue === '') ok('the jump box clears after a successful jump')
  else bad('the jump box clears after a successful jump', JSON.stringify(inputValue))

  // Both ends of the range.
  for (const [page, expected] of [[81, '81/81'], [1, '1/81']]) {
    await ev(`(() => { const i = document.getElementById('page-jump'); i.value = '${page}'; i.focus(); return true })()`)
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
    await waitFor(async () => parseIndicator((await measure()).indicator)?.here === page, 6000, 150)
    const label = parseIndicator((await measure()).indicator)
    if (label && label.here === page && `${label.here}/${label.total}` === expected) {
      ok(`page ${page} is reachable from the jump box`, `${label.here}/${label.total}`)
    } else {
      bad(`page ${page} is reachable from the jump box`, JSON.stringify(label))
    }
  }

  // Out-of-range page: the label must not change and a toast must explain.
  const prev = (await measure()).indicator
  await ev(`(() => { const i = document.getElementById('page-jump'); i.value = '9999'; i.focus(); return true })()`)
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
  await sleep(600)
  const toast = await ev(`document.getElementById('toast').textContent`)
  const now = (await measure()).indicator
  if (/没有找到第 9999 页/.test(toast) && now === prev) ok('an out-of-range jump is refused and explained', toast)
  else bad('an out-of-range jump is refused and explained', `toast=${JSON.stringify(toast)} label ${prev}→${now}`)
}

// ── T1: totals hold in source mode too ────────────────────────────────────
{
  const expected = await ev(`window.__ps.state.paper.pages`)
  await ev(`document.querySelector('#mode-switch button[data-mode="source"]')?.click()`)
  await sleep(3000)
  const m = await measure()
  const parsed = parseIndicator(m.indicator)
  if (parsed && parsed.total === expected && m.distinctPages === expected) {
    ok('source mode shows the same total', `"${m.indicator}"`)
  } else {
    bad('source mode shows the same total', `"${m.indicator}" distinct=${m.distinctPages} expected=${expected}`)
  }
  await ev(`document.querySelector('#mode-switch button[data-mode="dual"]')?.click()`)
  await sleep(3000)
  const back = await measure()
  if (parseIndicator(back.indicator)?.total === expected) ok('switching back to dual keeps the total', `"${back.indicator}"`)
  else bad('switching back to dual keeps the total', `"${back.indicator}"`)
}

// The motivating bug: the text extractor's page count is not the document's.
// A datasheet that parsed fewer pages than it has used to report the parsed
// count and refuse the higher pages. The label must ignore the extract's count
// and the paper's metadata while page shells exist.
{
  const before = (await measure()).indicator
  const probe = await ev(`(() => {
    const st = window.__ps.state
    const saved = { textPages: st.text?.pages, paperPages: st.paper?.pages }
    st.text.pages = [{ page: 1 }, { page: 2 }, { page: 3 }]
    st.paper.pages = 3
    document.getElementById('reader-scroll').dispatchEvent(new Event('scroll'))
    return saved
  })()`)
  await sleep(400)
  const label = parseIndicator((await measure()).indicator)
  if (label && label.total === 81) ok('the total ignores the extractor/metadata page count', `still ${label.total} with text.pages=3, paper.pages=3`)
  else bad('the total ignores the extractor/metadata page count', `"${(await measure()).indicator}"`)
  await ev(`(() => {
    const st = window.__ps.state
    st.text.pages = ${JSON.stringify(probe.textPages)}
    st.paper.pages = ${JSON.stringify(probe.paperPages)}
    document.getElementById('reader-scroll').dispatchEvent(new Event('scroll'))
    return true
  })()`)
  await sleep(300)
  if ((await measure()).indicator === before) ok('the indicator is unchanged after restoring the metadata')
  else bad('the indicator is unchanged after restoring the metadata', `"${(await measure()).indicator}" vs "${before}"`)
}

// Latent weakness, recorded rather than failed: totalPages() reads the highest
// .pdf-page in the DOM. Today every page gets a shell, so this is equal to the
// document's page count; if a future change renders pages lazily, the number
// silently becomes the last *rendered* page. Removing the tail documents it.
{
  const expected = await ev(`window.__ps.state.paper.pages`)
  const removed = await ev(`(() => {
    const sc = document.getElementById('reader-scroll')
    const pairs = [...sc.querySelectorAll('.pdf-pair[data-page]')]
    const tail = pairs.slice(-20)
    for (const p of tail) p.remove()
    sc.dispatchEvent(new Event('scroll'))
    return tail.length
  })()`)
  await sleep(400)
  const m = await measure()
  const parsed = parseIndicator(m.indicator)
  info('totalPages() is derived from the DOM', `removed ${removed} page shells with no re-render → label total ${parsed?.total} (document has ${expected}); restored by the mode switch below`)
  await ev(`document.querySelector('#mode-switch button[data-mode="source"]')?.click()`)
  await sleep(2500)
  await ev(`document.querySelector('#mode-switch button[data-mode="dual"]')?.click()`)
  await sleep(2500)
}

// ── T2: one send/stop button ──────────────────────────────────────────────
const buttonState = () => ev(`(() => {
  const b = document.getElementById('chat-send')
  if (!b) return null
  const r = b.getBoundingClientRect()
  const stop = b.querySelector('.stop-icon')
  const sr = stop?.getBoundingClientRect() || null
  return {
    state: b.dataset.state, disabled: b.disabled, title: b.title, aria: b.getAttribute('aria-label'),
    cls: b.className, stopVisible: Boolean(stop), sendVisible: Boolean(b.querySelector('.send-icon')),
    stopSize: sr ? { w: Math.round(sr.width), h: Math.round(sr.height) } : null,
    rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
    busy: window.__ps.state.busy.chat,
    legacyStop: Boolean(document.getElementById('chat-stop')),
    messages: window.__ps.state.messages.length,
    toast: document.getElementById('toast').textContent,
  }
})()`)

{
  // Reset the conversation so the checks do not depend on a restored thread.
  await ev(`(() => { window.__ps.state.messages = []; window.__ps.renderChat(); return true })()`)
  const idle = await buttonState()
  if (idle && idle.state === 'send' && idle.sendVisible && !idle.stopVisible && !idle.disabled) {
    ok('idle: one arrow, enabled, titled 发送', JSON.stringify({ title: idle.title, aria: idle.aria }))
  } else {
    bad('idle: one arrow, enabled, titled 发送', JSON.stringify(idle))
  }
  if (idle && !idle.legacyStop) ok('the separate 停止 button is gone')
  else bad('the separate 停止 button is gone', 'chat-stop still in the DOM')

  // Hold the chat request open so the streaming state is observable.
  await ev(`(() => {
    window.__origFetch = window.fetch
    window.__held = 0
    window.fetch = function (...args) {
      const url = String(args[0] || '')
      if (url.includes('/chat')) {
        window.__held++
        return new Promise((resolve, reject) => {
          const t = setTimeout(() => window.__origFetch.apply(this, args).then(resolve, reject), 4000)
          const sig = args[1]?.signal
          if (sig) sig.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('aborted', 'AbortError')) })
        })
      }
      return window.__origFetch.apply(this, args)
    }
    return true
  })()`)

  const ask = async (text) => {
    await ev(`(() => { const t = document.getElementById('chat-input'); t.focus(); t.value = ''; return true })()`)
    await send('Input.insertText', { text })
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
  }

  const held = await ev(`(() => { window.__pd = [] })()`)
  await ask('T2 流式中：按钮应当变成方块')
  const wentBusy = await waitFor(async () => (await ev(`window.__ps.state.busy.chat`)) === true, 1500, 30)
  const busy = await buttonState()
  if (wentBusy && busy.state === 'stop' && busy.stopVisible && !busy.sendVisible && !busy.disabled) {
    ok('streaming: same button turns into a filled square', `${busy.rect.w}x${busy.rect.h} at ${busy.rect.x},${busy.rect.y}; glyph ${JSON.stringify(busy.stopSize)}`)
  } else {
    bad('streaming: same button turns into a filled square', JSON.stringify(busy))
  }
  if (busy.title === '停止生成' && busy.aria === '停止生成') ok('streaming: the button is announced as 停止生成', busy.title)
  else bad('streaming: the button is announced as 停止生成', JSON.stringify({ title: busy.title, aria: busy.aria }))
  if (busy.rect.x === idle.rect.x && busy.rect.y === idle.rect.y && busy.rect.w === idle.rect.w) {
    ok('the button does not move or resize between the two states')
  } else {
    bad('the button does not move or resize between the two states', `idle=${JSON.stringify(idle.rect)} busy=${JSON.stringify(busy.rect)}`)
  }

  // A real click on the same button must abort.
  const b = busy.rect
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: b.x + Math.round(b.w / 2), y: b.y + Math.round(b.h / 2), button: 'left', buttons: 1, clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x + Math.round(b.w / 2), y: b.y + Math.round(b.h / 2), button: 'left', buttons: 0, clickCount: 1 })
  const stoppedBusy = await waitFor(async () => (await ev(`window.__ps.state.busy.chat`)) === false, 3000, 50)
  await sleep(300)
  const stopped = await buttonState()
  const lastMsg = await ev(`(() => { const m = window.__ps.state.messages.at(-1); return m ? { role: m.role, pending: !!m.pending, content: String(m.content || '').slice(0, 20) } : null })()`)
  if (stoppedBusy && stopped.state === 'send' && stopped.sendVisible && !stopped.stopVisible) {
    ok('clicking the square interrupts and restores the arrow', stopped.toast)
  } else {
    bad('clicking the square interrupts and restores the arrow', JSON.stringify(stopped))
  }
  if (lastMsg && lastMsg.role === 'assistant' && !lastMsg.pending && lastMsg.content === '（已停止）') {
    ok('the interrupted answer is marked 已停止', lastMsg.content)
  } else {
    bad('the interrupted answer is marked 已停止', JSON.stringify(lastMsg))
  }
  if (stopped.toast === '已停止生成') ok('interrupting explains itself in a toast', stopped.toast)
  else bad('interrupting explains itself in a toast', JSON.stringify(stopped.toast))

  // The held fetch resolves/aborts late: it must not flip the button back on.
  await sleep(4200)
  const late = await buttonState()
  if (late.state === 'send' && !late.busy) ok('a late reply event after a stop does not turn the button back to stop', JSON.stringify({ state: late.state, busy: late.busy }))
  else bad('a late reply event after a stop does not turn the button back to stop', JSON.stringify(late))

  // Restore the real fetch and finish one normal turn.
  await ev(`(() => { window.fetch = window.__origFetch; return true })()`)
  const before = (await buttonState()).messages
  await ask('T2 正常完成')
  const done = await waitFor(async () => {
    const s = await ev(`(() => ({ busy: window.__ps.state.busy.chat, n: window.__ps.state.messages.length }))()`)
    return !s.busy && s.n > before + 0
  }, 8000, 100)
  await sleep(200)
  const finished = await buttonState()
  if (done && finished.state === 'send' && !finished.stopVisible) ok('after a completed answer the arrow is back', `messages=${finished.messages}`)
  else bad('after a completed answer the arrow is back', JSON.stringify(finished))
}

// ── T2 extra: the idle-disabled rule drops image-only questions ──────────
// ask() explicitly allows a picture with no parsed text ("Images are the one
// path that does not need parsed text") and the old renderChatShots did not
// require text; updateSendButton() now disables the button in that state, so an
// image-only question on a scanned/never-parsed paper cannot be sent by mouse.
{
  const probe = await ev(`(() => {
    const st = window.__ps.state
    const saved = { text: st.text, shots: st.chatShots }
    st.text = null
    st.chatShots = [{ uploading: false, attachmentId: 'att_probe', mediaType: 'image/png', bytes: 10, width: 2, height: 2, name: 'probe.png', preview: 'data:image/png;base64,iVBORw0KGgo=' }]
    window.__ps.updateSendButton()
    const b = document.getElementById('chat-send')
    const out = {
      hasText: Boolean(st.text?.paragraphs?.length),
      shotsReady: st.chatShots.every((s) => !s.uploading && !s.error),
      disabled: b.disabled,
    }
    st.text = saved.text
    st.chatShots = saved.shots
    window.__ps.updateSendButton()
    return out
  })()`)
  if (probe.disabled && probe.shotsReady && !probe.hasText) {
    bad('an uploaded image with no parsed text can still be sent (regression)',
      `button disabled=${probe.disabled} with a ready image and no text; ask() allows this path (web/app.js:1914) but updateSendButton() disables it (web/app.js:1748)`)
  } else {
    ok('an uploaded image with no parsed text can still be sent', JSON.stringify(probe))
  }
}

// ── T3: rail footer no longer carries the model name ─────────────────────
{
  const t3 = await ev(`(() => {
    const foot = document.querySelector('.rail-foot')
    return {
      modelEl: Boolean(document.getElementById('lib-model')),
      footText: foot?.textContent.replace(/\\s+/g, ' ').trim() || '',
      footDots: foot?.querySelectorAll('.dot').length ?? null,
      stat: document.getElementById('lib-stat')?.textContent || '',
    }
  })()`)
  if (!t3.modelEl) ok('#lib-model is removed from the DOM')
  else bad('#lib-model is removed from the DOM', 'still present')
  if (/^\d+ 篇$/.test(t3.footText)) ok('the rail footer shows only the paper count', JSON.stringify(t3.footText))
  else bad('the rail footer shows only the paper count', JSON.stringify(t3.footText))

  // The model picker still shows the model; the footer must not follow it.
  const before = t3.footText
  const after = await ev(`(async () => {
    const items = [...document.querySelectorAll('#model-menu .model-item')]
    const target = items.find((b) => !b.dataset.follow && !b.classList.contains('on'))
    if (!target) return { skipped: true }
    target.click()
    await new Promise((r) => setTimeout(r, 800))
    return { skipped: false, footText: document.querySelector('.rail-foot')?.textContent.replace(/\\s+/g, ' ').trim(), selection: window.__ps.state.config?.llm }
  })()`)
  if (after.skipped) info('footer-after-switch check skipped (no alternate model in the menu)')
  else if (after.footText === before) ok('switching the model does not write it into the footer', JSON.stringify(after.footText))
  else bad('switching the model does not write it into the footer', `${JSON.stringify(before)} → ${JSON.stringify(after.footText)}`)
}

// 6. The control row has DSH's two anchors: attach on the left edge, and the
//    model plus send pinned right. The send control is a filled circle.
{
  const layout = await ev(`(() => {
    const row = document.querySelector('.composer-actions')
    if (!row) return { error: 'no composer row' }
    const rb = row.getBoundingClientRect()
    const attach = document.getElementById('chat-attach').getBoundingClientRect()
    const send = document.getElementById('chat-send')
    const sb = send.getBoundingClientRect()
    const model = document.getElementById('model-trigger').getBoundingClientRect()
    const clear = document.getElementById('chat-clear').getBoundingClientRect()
    const cs = getComputedStyle(send)
    return {
      attachAtLeft: Math.round(attach.left - rb.left) <= 1,
      sendAtRight: Math.round(rb.right - sb.right) <= 1,
      sendIsCircle: cs.borderRadius === '50%' || parseFloat(cs.borderRadius) >= sb.height / 2,
      sendSize: [Math.round(sb.width), Math.round(sb.height)],
      // DSH's order: 新对话, then the model, then send at the edge.
      order: clear.right <= model.left && model.right <= sb.left,
      modelSharesBaseline: Math.abs((model.top + model.height / 2) - (sb.top + sb.height / 2)) <= 2,
      overflow: row.scrollWidth - row.clientWidth,
    }
  })()`)
  if (layout.error) bad('the control row has two anchors', layout.error)
  else {
    if (layout.attachAtLeft) ok('图片上传 sits on the left edge')
    else bad('图片上传 sits on the left edge', JSON.stringify(layout))
    if (layout.sendAtRight) ok('发送 sits on the right edge')
    else bad('发送 sits on the right edge', JSON.stringify(layout))
    if (layout.sendIsCircle && layout.sendSize[0] === layout.sendSize[1]) ok('发送 is a round control', `${layout.sendSize[0]}px circle`)
    else bad('发送 is a round control', JSON.stringify(layout))
    if (layout.order) ok('新对话 → 模型 → 发送 is the order')
    else bad('新对话 → 模型 → 发送 is the order', JSON.stringify(layout))
    if (layout.overflow === 0) ok('the control row does not overflow')
    else bad('the control row does not overflow', `overflow ${layout.overflow}px`)
  }
}

console.log(failures ? `\n${failures} failed` : '\nall round-6 UI checks passed')
process.exit(failures ? 1 : 0)
