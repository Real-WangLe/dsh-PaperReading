// The fifth round of UI behaviour: quote strip, page jump, bookmarks, prompts.
//
//   node dev/round5-ui-test.mjs
//
//   1. 引用选区 is a visible strip now, not a checkbox; it disappears after the
//      message is sent and can be dropped with ×.
//   2. A page-number box in the reader toolbar jumps to that page.
//   3. Each paper remembers its own last page and reopens there.
//   4. Settings shows the built-in prompts as editable text with 恢复默认.
const { openPage } = await import('./_cdp.mjs')

const BASE = process.env.BASE || 'http://127.0.0.1:7788'
const page = await openPage(`${BASE}/paper-studio/?t=${Date.now()}`)
const { ev } = page
process.on('exit', () => { void page.close() })

let failures = 0
const ok = (name, extra = '') => console.log(`PASS  ${name}${extra ? '  ' + extra : ''}`)
const bad = (name, detail) => { failures++; console.log(`FAIL  ${name}  ${detail}`) }

// 1. Quote strip.
{
  const result = await ev(`(async () => {
    const st = window.__ps.state
    st.messages = []
    document.getElementById('chat-log').innerHTML = ''
    window.__ps.renderChat()
    const spans = [...document.querySelectorAll('.textLayer span')].filter(s => s.textContent.trim())
    const t = spans[3] || spans[0]
    const rg = document.createRange(); rg.selectNodeContents(t)
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(rg)
    const text = sel.toString().replace(/\\s+/g, ' ').trim()
    window.__ps.updateSelCardFor(text, 500, 400)
    document.querySelector('[data-sel-act="ask"]')?.click()
    await new Promise(r => setTimeout(r, 300))
    const strip = document.getElementById('chat-quote')
    return {
      stripVisible: !strip.hidden,
      stripText: document.getElementById('chat-quote-text')?.textContent || '',
      selected: text,
      hasCheckbox: Boolean(document.getElementById('chat-with-selection')),
    }
  })()`)
  if (result.stripVisible && result.stripText.startsWith(result.selected.slice(0, 20))) {
    ok('quoting a passage shows it above the composer', result.stripText.slice(0, 30))
  } else {
    bad('quoting a passage shows it above the composer', JSON.stringify(result).slice(0, 160))
  }
  if (!result.hasCheckbox) ok('the 引用选区 checkbox is gone')
  else bad('the 引用选区 checkbox is gone', 'still in the DOM')

  // Dropping it with ×.
  const cleared = await ev(`(() => {
    document.getElementById('chat-quote-clear')?.click()
    return { hidden: document.getElementById('chat-quote').hidden, quote: window.__ps.state.chatQuote }
  })()`)
  if (cleared.hidden && !cleared.quote) ok('× removes the quote')
  else bad('× removes the quote', JSON.stringify(cleared))
}

// 2. The sent message carries the quote, and the strip resets.
{
  const result = await ev(`(async () => {
    const st = window.__ps.state
    window.__ps.state.chatQuote = 'QUOTED-PASSAGE-FOR-TEST'
    window.__ps.state.chatMessages
    document.getElementById('chat-input').value = '这条问题带引用吗'
    document.getElementById('chat-form').requestSubmit()
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 250))
      const last = st.messages[st.messages.length - 1]
      if (last && last.role === 'assistant' && !last.pending && last.content) break
    }
    const user = [...st.messages].reverse().find(m => m.role === 'user')
    return {
      stored: user?.selection || '',
      rendered: document.querySelectorAll('.msg-quote').length,
      stripHidden: document.getElementById('chat-quote').hidden,
      busy: st.busy.chat,
    }
  })()`)
  if (result.stored === 'QUOTED-PASSAGE-FOR-TEST') ok('the message keeps the quoted passage')
  else bad('the message keeps the quoted passage', JSON.stringify(result.stored))
  if (result.rendered >= 1) ok('the transcript renders the quote', `${result.rendered} quote block(s)`)
  else bad('the transcript renders the quote', 'none found')
  if (result.stripHidden) ok('the quote strip resets after sending')
  else bad('the quote strip resets after sending', 'still visible')
  if (result.busy === false) ok('the composer is not left busy after a reply')
  else bad('the composer is not left busy after a reply', 'busy still true')
}

// 3. Consecutive questions all get answers (the "second message does nothing" bug).
{
  const result = await ev(`(async () => {
    const st = window.__ps.state
    const replies = []
    for (let n = 0; n < 3; n++) {
      document.getElementById('chat-input').value = '连续第' + (n + 1) + '问'
      document.getElementById('chat-form').requestSubmit()
      let answered = false
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 250))
        const last = st.messages[st.messages.length - 1]
        if (last && last.role === 'assistant' && !last.pending && last.content) { answered = true; break }
      }
      replies.push({ n: n + 1, answered })
    }
    return { replies, busy: st.busy.chat }
  })()`)
  if (result.replies.every((r) => r.answered)) ok('three questions in a row all get answers')
  else bad('three questions in a row all get answers', JSON.stringify(result.replies))
}

// 4. Page jump box.
{
  const jumped = await ev(`(async () => {
    const input = document.getElementById('page-jump')
    if (!input) return { error: 'no page-jump input' }
    input.value = '20'
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    // The scroll is smooth and the target page renders lazily, so poll for it
    // instead of assuming a fixed delay.
    let sheet = null
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 150))
      sheet = document.querySelector('.pdf-pair[data-page="20"]')
      if (sheet) {
        const b = document.getElementById('reader-scroll').getBoundingClientRect()
        const rr = sheet.getBoundingClientRect()
        if (rr.top < b.bottom && rr.bottom > b.top) break
      }
    }
    const box = document.getElementById('reader-scroll').getBoundingClientRect()
    const r = sheet?.getBoundingClientRect()
    return {
      found: Boolean(sheet),
      inView: r ? r.top < box.bottom && r.bottom > box.top : false,
      bookmark: localStorage.getItem('paperstudio.bookmark.' + window.__ps.state.paper.id),
    }
  })()`)
  if (jumped.found && jumped.inView) ok('the page box jumps to the page', 'page 20 in view')
  else bad('the page box jumps to the page', JSON.stringify(jumped).slice(0, 160))
  if (jumped.bookmark) ok('jumping updates the bookmark', jumped.bookmark)
  else bad('jumping updates the bookmark', JSON.stringify(jumped.bookmark))
}

// 5. Bookmark restores on reload.
// Written the way a person produces it: scroll to a page, leave, come back.
// (Setting localStorage by hand does not work here — the beforeunload handler
// saves the page that is actually on screen and would overwrite it.)
{
  await new Promise((r) => setTimeout(r, 1600))
  const before = await ev(`(async () => {
    const input = document.getElementById('page-jump')
    input.value = '30'
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await new Promise(r => setTimeout(r, 1500))
    return {
      id: window.__ps.state.paper.id,
      bookmark: localStorage.getItem('paperstudio.bookmark.' + window.__ps.state.paper.id),
    }
  })()`)

  await ev('location.reload()').catch(() => {})
  await new Promise((r) => setTimeout(r, 8000))
  // The restore scrolls and renders lazily; wait for the sheet to be in view.
  await ev(`(async () => {
    for (let i = 0; i < 40; i++) {
      const sheet = document.querySelector('.pdf-pair[data-page="30"]')
      if (sheet) {
        const b = document.getElementById('reader-scroll')?.getBoundingClientRect()
        const r = sheet.getBoundingClientRect()
        if (b && r.top < b.bottom && r.bottom > b.top) return true
      }
      await new Promise(r => setTimeout(r, 150))
    }
    return false
  })()`)

  const after = await ev(`(() => {
    const sheet = document.querySelector('.pdf-pair[data-page="30"]')
    const box = document.getElementById('reader-scroll')?.getBoundingClientRect()
    const r = sheet?.getBoundingClientRect()
    return {
      paper: window.__ps?.state?.paper?.id || null,
      bookmark: localStorage.getItem('paperstudio.bookmark.' + (window.__ps?.state?.paper?.id || '')),
      found: Boolean(sheet),
      inView: r && box ? r.top < box.bottom && r.bottom > box.top : false,
    }
  })()`)

  if (before.bookmark === '30') ok('scrolling to page 30 records it', before.bookmark)
  else bad('scrolling to page 30 records it', JSON.stringify(before))

  if (after.paper === before.id && after.found && after.inView) {
    ok('reopening the paper returns to its saved page', `page 30, bookmark=${after.bookmark}`)
  } else {
    bad('reopening the paper returns to its saved page', JSON.stringify(after).slice(0, 180))
  }
}

// 6. Prompt editor in settings.
{
  // openSettings() awaits /state before rendering the editor. The prompts live
  // in the 翻译 and 对话 panes now, so open one of those first.
  await ev(`(() => { document.getElementById('btn-settings')?.click(); return true })()`)
  await new Promise((r) => setTimeout(r, 900))
  await ev(`(() => { document.querySelector('[data-settings-pane="translate"]').click(); return true })()`)
  await new Promise((r) => setTimeout(r, 200))
  const editor = await ev(`(() => {
    const items = [...document.querySelectorAll('.prompt-editor .prompt-item')]
    const first = items[0]
    const area = first?.querySelector('textarea[data-prompt]')
    return {
      count: items.length,
      names: items.map(i => i.querySelector('.prompt-name')?.textContent || ''),
      firstLen: (area?.value || '').length,
      hasReset: Boolean(first?.querySelector('[data-prompt-reset]')),
    }
  })()`)
  if (editor.count >= 3) ok('settings lists the translation prompts', editor.names.join(', '))
  else bad('settings lists the translation prompts', JSON.stringify(editor).slice(0, 160))
  if (editor.firstLen > 80) ok('the editor is pre-filled with the default text', `${editor.firstLen} chars`)
  else bad('the editor is pre-filled with the default text', `${editor.firstLen} chars`)
  if (editor.hasReset) ok('each prompt offers 恢复默认')
  else bad('each prompt offers 恢复默认', 'button missing')

  const reset = await ev(`(() => {
    const area = document.querySelector('.prompt-editor textarea[data-prompt]')
    const original = area.value
    area.value = '临时改动'
    area.dispatchEvent(new Event('input', { bubbles: true }))
    const badgeShown = !area.closest('.prompt-item').querySelector('.prompt-badge').hidden
    area.closest('.prompt-item').querySelector('[data-prompt-reset]').click()
    return { badgeShown, restored: area.value === original, after: area.value.slice(0, 20) }
  })()`)
  if (reset.badgeShown) ok('editing a prompt marks it as changed')
  else bad('editing a prompt marks it as changed', 'badge stayed hidden')
  if (reset.restored) ok('恢复默认 puts the built-in text back')
  else bad('恢复默认 puts the built-in text back', JSON.stringify(reset.after))
  await ev(`(() => { document.getElementById('settings-close')?.click(); return true })()`)
}

// 7. The 依据 chips are gone from the transcript.
{
  const cites = await ev(`document.querySelectorAll('.msg-cites').length`)
  if (cites === 0) ok('the 依据 page chips are no longer rendered')
  else bad('the 依据 page chips are no longer rendered', `${cites} row(s) present`)
}

console.log(failures ? `\n${failures} failed` : '\nall round-5 UI checks passed')
process.exit(failures ? 1 : 0)
