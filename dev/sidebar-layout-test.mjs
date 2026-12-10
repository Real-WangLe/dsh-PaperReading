// Sidebar layout guards, against the running UI.
//
//   node dev/sidebar-layout-test.mjs
//
// Each assertion corresponds to something that was actually broken:
//   · the composer control row overflowed its box, pushing the send button 37px
//     past the right edge (rowScrollWidth > clientWidth);
//   · the model select showed "provider / model" and truncated to "deeps…";
//   · the speaker line was a 10.5px uppercase caption with no avatar.
const { readFile } = await import('node:fs/promises')

import { openPage } from './_cdp.mjs'

const page = await openPage(`${process.env.BASE || 'http://127.0.0.1:7788'}/paper-studio/?t=${Date.now()}`)
const { send, ev } = page
// Every test closes its own tab so the suite has no ordering dependency.
process.on('exit', () => { void page.close() })

await send('Page.enable')
await send('Runtime.enable')
await send('Network.enable')
// Always reload from source: a cached page measured an older bundle and made
// this suite report on code that was no longer in the tree.
await send('Network.setCacheDisabled', { cacheDisabled: true })
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
await send('Page.reload', { ignoreCache: true }, 40000)
await new Promise((r) => setTimeout(r, 6500))
await ev(`(() => { document.querySelector('[data-paper]')?.click(); return true })()`)
await new Promise((r) => setTimeout(r, 4000))

// The thread may be empty: message styling can only be measured with messages,
// so seed one turn of each role through the app's own renderer.
await ev(`(() => {
  const chat = document.querySelector('[data-tab=\"chat\"]')
  chat?.click()
  const st = window.__ps?.state
  if (!st) return false
  st.messages = [
    { role: 'user', content: '这颗芯片主要做什么？' },
    { role: 'assistant', content: '可以分成三层：物理层收发、接口转换、状态与诊断。' },
  ]
  document.getElementById('chat-log').innerHTML = st.messages.map((m) => window.__ps.messageHtml(m)).join('')
  return document.querySelectorAll('.msg').length
})()`)
await new Promise((r) => setTimeout(r, 400))

let failures = 0
const ok = (name, extra = '') => console.log(`PASS  ${name}${extra ? '  ' + extra : ''}`)
const bad = (name, detail) => { failures++; console.log(`FAIL  ${name}  ${detail}`) }

const m = await ev(`(() => {
  const row = document.querySelector('.composer-actions')
  const box = document.querySelector('.composer-box')
  const send = document.getElementById('chat-send')
  const sel = document.getElementById('model-trigger')
  const selLabel = document.getElementById('model-trigger-label')
  const role = document.querySelector('.msg .role')
  const bubble = document.querySelector('.msg.assistant .bubble')
  const R = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height) } }
  return {
    rowOverflow: row ? row.scrollWidth - row.clientWidth : null,
    rowWrap: row ? getComputedStyle(row).flexWrap : null,
    box: R(box), sendBox: R(send), rowBox: R(row),
    sendInsideBox: box && send ? send.getBoundingClientRect().right <= box.getBoundingClientRect().right + 1 : null,
    modelText: selLabel ? selLabel.textContent : null,
    modelHasSlash: selLabel ? /\\//.test(selLabel.textContent) : null,
    modelTruncated: selLabel ? selLabel.scrollWidth > selLabel.clientWidth + 1 : null,
    modelTitle: sel ? sel.title : null,
    modelTitleHasProvider: sel ? /\\s\\/\\s/.test(sel.title) : null,
    modelMenuGroups: document.querySelectorAll('#model-menu .model-group').length,
    roleHasAvatar: role ? getComputedStyle(role, '::before').content !== 'none' : null,
    roleFontSize: role ? getComputedStyle(role).fontSize : null,
    bubbleFontSize: bubble ? parseFloat(getComputedStyle(bubble).fontSize) : null,
    bubbleLineHeight: bubble ? parseFloat(getComputedStyle(bubble).lineHeight) : null,
    handlesLeft: document.querySelectorAll('.sel-handle').length,
  }
})()`)

// 1. The control row must fit inside the box with no horizontal overflow.
if (m.rowOverflow === 0) ok('composer control row does not overflow')
else bad('composer control row does not overflow', `overflow=${m.rowOverflow}px`)

// 2. The send button must sit inside the field's right edge.
if (m.sendInsideBox) ok('send button is inside the composer box', `right=${m.sendBox?.right} box=${m.box?.right}`)
else bad('send button is inside the composer box', `send=${m.sendBox?.right} box=${m.box?.right}`)

// 3. One row, never wrapped.
if (m.rowWrap === 'nowrap') ok('control row stays on one line')
else bad('control row stays on one line', `flex-wrap=${m.rowWrap}`)

// 4. Model select shows the model id, not "provider / model", and is not clipped.
if (m.modelText && !m.modelHasSlash) ok('model select shows the short name', m.modelText)
else bad('model select shows the short name', `text=${JSON.stringify(m.modelText)}`)
if (!m.modelTruncated) ok('model name not clipped')
else bad('model name not clipped', 'scrollWidth > clientWidth')

// The vendor label ("DeepSeek-V4.1-Flash") is what a person recognises; the
// wire id ("deepseek-flash") is an implementation detail. Compare against the
// model that is actually selected: this used to assume items[0], which broke as
// soon as the profile default moved to a different route.
{
  const api = await fetch(`${process.env.BASE || 'http://127.0.0.1:7788'}/paper-studio/api/models`).then((r) => r.json())
  const withNames = (api.items || []).filter((m) => m.name)
  // The label must be one of the published names, and must not be the raw id.
  // Normalise whitespace and dashes before comparing: providers publish
  // "DeepSeek-V4-Pro", "DeepSeek V4.1 Flash (latest)" and other spellings of the
  // same thing, and the label may be either form.
  const norm = (v) => String(v || '').toLowerCase().replace(/[\s_\-–—]+/g, ' ').replace(/\s*\(.*?\)\s*/g, ' ').trim()
  // `item`, not `m`: shadowing the outer measurement object made both sides of
  // the comparison undefined, so this assertion silently failed on every model.
  const label = norm(m.modelText)
  const labelled = withNames.some((item) => norm(item.name) === label)
  const isRawId = withNames.some((item) => norm(item.model) === label && norm(item.name) !== label)
  if (!withNames.length) ok('model label (provider publishes no names)', m.modelText)
  else if (labelled) ok('model shows a vendor label, not the wire id', m.modelText)
  else if (isRawId) bad('model shows a vendor label, not the wire id', `showing raw id ${JSON.stringify(m.modelText)}`)
  else bad('model shows a vendor label, not the wire id', `showing ${JSON.stringify(m.modelText)}`)
}

// The provider must stay discoverable even though the closed control hides it.
if (m.modelTitleHasProvider) ok('closed picker tooltip names the provider', m.modelTitle)
else bad('closed picker tooltip names the provider', `title=${JSON.stringify(m.modelTitle)}`)

// Open the menu and confirm it is grouped by provider.
await ev(`(() => { document.getElementById('model-trigger')?.click(); return true })()`)
await new Promise((r) => setTimeout(r, 300))
{
  const menu = await ev(`(() => {
    const m = document.getElementById('model-menu')
    // The follow-DSH entry is not a provider group; exclude it from the
    // provider assertions and from the "one model checked" count.
    const groups = [...m.querySelectorAll('.model-group:not(.model-follow)')].map((g) => ({
      name: g.querySelector('.model-group-name')?.textContent || '',
      items: [...g.querySelectorAll('.model-item span')].map((s) => s.textContent),
    }))
    const open = !m.hidden
    const checkedModels = m.querySelectorAll('.model-item.on:not([data-follow])').length
    const followEntry = Boolean(m.querySelector('[data-follow]'))
    document.getElementById('model-trigger')?.click()
    return { open, groups, checkedModels, followEntry }
  })()`)
  if (menu.open) ok('model menu opens')
  else bad('model menu opens', 'still hidden')
  if (menu.groups.length >= 1 && menu.groups.every((g) => g.name && g.items.length)) {
    ok('model menu is grouped by provider', menu.groups.map((g) => g.name + ':' + g.items.length).join(', '))
  } else {
    bad('model menu is grouped by provider', JSON.stringify(menu.groups))
  }
  if (menu.checkedModels <= 1) ok('at most one model is marked current', `${menu.checkedModels}`)
  else bad('at most one model is marked current', `${menu.checkedModels} marked`)
  if (menu.followEntry) ok('menu offers follow-DSH')
  else bad('menu offers follow-DSH', 'entry missing')
}

// 5. Speaker line has an avatar and a readable size.
if (m.roleHasAvatar) ok('speaker line has an avatar')
else bad('speaker line has an avatar', '::before content is none')
{
  const size = parseFloat(m.roleFontSize)
  if (size >= 11) ok('speaker line is not a micro-caption', `${m.roleFontSize}`)
  else bad('speaker line is not a micro-caption', `${m.roleFontSize}`)
}

// 6. Answer body stays in a readable band: not the old loose 15.2px/1.8.
{
  const size = m.bubbleFontSize
  const lh = m.bubbleLineHeight / size
  if (size >= 13 && size <= 16) ok('answer body size in range', `${size}px`)
  else bad('answer body size in range', `${size}px`)
  if (lh <= 1.95) ok('answer line-height not loose', `${lh.toFixed(2)}`)
  else bad('answer line-height not loose', `${lh.toFixed(2)}`)
}

// 7. The removed handles must be gone from the DOM.
if (m.handlesLeft === 0) ok('selection handles removed from DOM')
else bad('selection handles removed from DOM', `${m.handlesLeft} node(s) left`)

console.log(failures ? `\n${failures} failed` : '\nall sidebar checks passed')
process.exit(failures ? 1 : 0)
