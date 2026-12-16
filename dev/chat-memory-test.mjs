// The chat rail's memory across reloads and regenerations.
//
//   node dev/chat-memory-test.mjs
//
// What must survive, and be sent to the model on the next question:
//   · the quoted passage a turn was asked about (selection);
//   · screenshots from earlier turns (attachment references);
//   · a failed turn must not come back as a real assistant answer.
// It also checks that "重写" keeps the quote and screenshots of the turn it
// rewrites.
const { openPage } = await import('./_cdp.mjs')

const BASE = process.env.BASE || 'http://127.0.0.1:7788'
const API = `${BASE}/paper-studio/api`
const PAPER = 'p-yt8521'
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

let failures = 0
const ok = (name, extra = '') => console.log(`PASS  ${name}${extra ? '  ' + extra : ''}`)
const bad = (name, detail) => { failures++; console.log(`FAIL  ${name}  ${detail}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const lastCall = () => fetch(`${BASE}/__last-model-call`).then((r) => r.json())
const paperData = () => fetch(`${API}/paper/${PAPER}`).then((r) => r.json())
const post = async (path, body) => {
  const res = await fetch(API + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}

const chat = await post(`/paper/${PAPER}/chat-image`, { dataUrl: `data:image/png;base64,${PNG}`, name: 'shot.png' })
const img = chat.json?.image
if (!img?.attachmentId) {
  console.error('could not upload the fixture image:', JSON.stringify(chat))
  process.exit(1)
}

const page = await openPage(`${BASE}/paper-studio/?t=${Date.now()}`)
const { send, ev } = page
const waitIdle = async () => {
  for (let i = 0; i < 160; i++) {
    const busy = await ev(`window.__ps.state.busy.chat`)
    if (!busy) return true
    await sleep(100)
  }
  return false
}
const ask = async (text) => {
  await ev(`(() => { const t = document.getElementById('chat-input'); t.focus(); t.value = ''; return true })()`)
  await send('Input.insertText', { text })
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
  const idle = await waitIdle()
  await sleep(500)
  return idle
}
const reload = async () => {
  await page.send('Page.reload', { ignoreCache: false })
  await sleep(6500)
}

try {
  // Start from a clean thread.
  await ev(`(() => {
    const m = window.__ps.state.messages
    m.splice(0)
    document.getElementById('chat-clear').click()
    return true
  })()`)
  await sleep(400)

  // 1. A quoted question is persisted with its selection.
  const REF = 'T5REF 这是上一轮引用的原文：time-sensitive networking worst-case delay.'
  await ev(`window.__ps.state.chatQuote = ${JSON.stringify(REF)}`)
  await ask('T5Q1 翻译这段')
  const saved1 = (await paperData()).chats?.threads?.find((t) => t.id === 'main')?.messages || []
  const q1 = saved1.find((m) => m.content?.includes('T5Q1'))
  if (q1?.selection === REF) ok('quote is stored with the user turn', `selection=${q1.selection.slice(0, 24)}…`)
  else bad('quote is stored with the user turn', JSON.stringify(q1))

  // 2. After a reload the quote is still there and reaches the next request.
  await reload()
  const restored = await ev(`(() => {
    const m = window.__ps.state.messages.find((x) => String(x.content || '').includes('T5Q1'))
    return m ? { selection: m.selection || '', images: (m.images || []).length } : null
  })()`)
  if (restored?.selection === REF) ok('quote survives a reload', `images=${restored.images}`)
  else bad('quote survives a reload', JSON.stringify(restored))

  await ask('T5Q2 继续')
  const call2 = await lastCall()
  const parts2 = (call2?.textParts || []).join('\n')
  if (parts2.includes('T5REF') && parts2.includes('T5Q1')) ok('the restored quote reaches the model in history')
  else bad('the restored quote reaches the model in history', JSON.stringify(call2?.textParts || []))

  // 3. A screenshot is persisted, restored and replayed on the next turn.
  await ev(`window.__ps.state.chatShots = [${JSON.stringify({ ...img, preview: '' })}]`)
  await ask('T5Q3 这张图')
  const saved3 = (await paperData()).chats?.threads?.find((t) => t.id === 'main')?.messages || []
  const q3 = saved3.find((m) => m.content?.includes('T5Q3'))
  const savedImage = q3?.images?.find((x) => x.attachmentId === img.attachmentId)
  if (savedImage) ok('screenshot reference is stored with the user turn', img.attachmentId)
  else bad('screenshot reference is stored with the user turn', JSON.stringify(q3))

  await reload()
  const restoredImage = await ev(`(() => {
    const m = window.__ps.state.messages.find((x) => String(x.content || '').includes('T5Q3'))
    return m ? (m.images || []).find((x) => x.attachmentId === ${JSON.stringify(img.attachmentId)}) || null : null
  })()`)
  if (restoredImage) ok('screenshot reference survives a reload')
  else bad('screenshot reference survives a reload', JSON.stringify(restoredImage))

  await ask('T5Q4 追问')
  const call4 = await lastCall()
  if ((call4?.imageBlocks || []).includes(img.attachmentId)) ok('a historical screenshot reaches the model', `blocks=${call4.imageBlocks.length}`)
  else bad('a historical screenshot reaches the model', JSON.stringify(call4))

  // 4. A failed turn is saved for display but never re-sent as model memory.
  await ev(`(() => {
    const m = window.__ps.state.messages
    m.push({ role: 'user', content: 'T5FAILQ', error: true })
    m.push({ role: 'assistant', content: '生成失败：boom', error: true })
    window.__ps.renderChat()
    return true
  })()`)
  await ask('T5Q5 下一问')
  const call5 = await lastCall()
  const parts5 = (call5?.textParts || []).join('\n')
  if (!parts5.includes('T5FAILQ') && !parts5.includes('生成失败') && parts5.includes('T5Q5')) {
    ok('a failed turn stays out of the next request')
  } else bad('a failed turn stays out of the next request', parts5.slice(-400))

  await reload()
  const errorFlag = await ev(`(() => {
    const m = window.__ps.state.messages.find((x) => String(x.content || '') === 'T5FAILQ')
    return m ? { error: m.error === true } : null
  })()`)
  if (errorFlag?.error) ok('the failed-turn marker survives a reload')
  else bad('the failed-turn marker survives a reload', JSON.stringify(errorFlag))

  await ask('T5Q6 再问')
  const call6 = await lastCall()
  const parts6 = (call6?.textParts || []).join('\n')
  if (!parts6.includes('T5FAILQ') && !parts6.includes('生成失败')) ok('a reloaded failed turn is still kept out')
  else bad('a reloaded failed turn is still kept out', parts6.slice(-400))

  // 5. "重写" re-asks the clicked turn with its quote and screenshot.
  const REF2 = 'T5REF2 重写时要保留的原文：benchmark evaluation.'
  await ev(`(() => {
    window.__ps.state.chatQuote = ${JSON.stringify(REF2)}
    window.__ps.state.chatShots = [${JSON.stringify({ ...img, preview: '' })}]
    return true
  })()`)
  await ask('T5Q7 重写我')
  const lastAssistant = await ev(`(() => {
    const msgs = window.__ps.state.messages
    for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'assistant' && !msgs[i].error && !msgs[i].pending) return i
    return -1
  })()`)
  const clicked = await ev(`(() => {
    const nodes = [...document.getElementById('chat-log').children]
    const node = nodes[${lastAssistant}]
    node.querySelector('[data-msg-act="regen"]').click()
    return ${lastAssistant}
  })()`)
  await sleep(300)
  await waitIdle()
  await sleep(500)
  const call7 = await lastCall()
  const parts7 = (call7?.textParts || []).join('\n')
  if ((call7?.imageBlocks || []).includes(img.attachmentId) && parts7.includes('T5REF2') && parts7.includes('T5Q7')) {
    ok('regenerate keeps the quote and the screenshot', `clicked=${clicked}`)
  } else {
    bad('regenerate keeps the quote and the screenshot',
      JSON.stringify({ imageBlocks: call7?.imageBlocks, hasRef: parts7.includes('T5REF2'), hasQ: parts7.includes('T5Q7') }))
  }
} finally {
  await page.close().catch(() => {})
}

console.log(failures ? `\n${failures} failed` : '\nall chat memory checks passed')
process.exit(failures ? 1 : 0)
