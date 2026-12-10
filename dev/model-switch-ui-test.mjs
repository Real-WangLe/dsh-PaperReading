// Model switching, verified through the live UI.
//
//   node dev/model-switch-ui-test.mjs
//
// The backend behaviour is covered by model-switch-test.mjs. This one checks the
// part the user actually looks at: after clicking a model, the sidebar footer
// and the settings panel must both name the new route, and the server must have
// persisted it. They used to keep showing the old one because both render the
// server's selection and the picker never wrote to the server.

const { cdpPort } = await import('./_cdp.mjs')
const PORT = await cdpPort()
const BASE = process.env.BASE || 'http://127.0.0.1:7788'

// A fresh target: an old tab can be wedged by a stalled worker, and reusing it
// makes Page.navigate hang instead of failing loudly.
const created = await (await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' })).json()
const ws = new WebSocket(created.webSocketDebuggerUrl)
await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j) })
let id = 0
const pending = new Map()
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data)
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id)
    pending.delete(m.id)
    m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result)
  }
})
const send = (method, params = {}, ms = 25000) => Promise.race([
  new Promise((resolve, reject) => {
    const mid = ++id
    pending.set(mid, { resolve, reject })
    ws.send(JSON.stringify({ id: mid, method, params }))
  }),
  new Promise((_, reject) => setTimeout(() => reject(new Error(method + ' timeout')), ms)),
])
async function ev(expression) {
  const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails).slice(0, 500))
  return res.result.value
}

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

if (!(await ev('typeof window.__ps === "object"'))) {
  console.error('page did not boot'); process.exit(2)
}
await ev(`(() => { document.querySelector('[data-paper]')?.click(); return true })()`)
await new Promise((r) => setTimeout(r, 4000))

// Start from a known state: no pin, so the footer shows whatever the host says.
await ev(`(async () => {
  await fetch('./api/config', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ llm: { mode: 'auto', provider: '', model: '' } }) })
  const st = await (await fetch('./api/state')).json()
  window.__ps.state.config = st.config
  window.__ps.state.selection = st.selection
  window.__ps.state.selectionLabel = st.selection ? st.selection.provider + '/' + st.selection.model : null
  return true
})()`)
await ev(`(async () => {
  const r = await fetch('./api/models').then((x) => x.json())
  window.__ps.state.models = r.items
  window.__ps.state.chatModel = r.current
  window.__ps.renderChatModels ? window.__ps.renderChatModels() : null
  return true
})()`)
await new Promise((r) => setTimeout(r, 500))

// Pick a model from a provider the host picker is not on.
const picked = await ev(`(async () => {
  const st = window.__ps.state
  const before = st.selection ? st.selection.provider : null
  const target = st.models.find((m) => m.provider !== before) || st.models[0]
  if (!target) return { error: 'no models' }
  document.getElementById('model-trigger').click()
  const value = target.provider + '/' + target.model
  const item = document.querySelector('[data-model="' + value + '"]')
  if (!item) return { error: 'menu item missing', value }
  item.click()
  await new Promise((r) => setTimeout(r, 1500))
  return { value, provider: target.provider, model: target.model, label: target.name || target.model }
})()`)

if (picked.error) {
  bad('pick a model from another provider', JSON.stringify(picked))
} else {
  ok('picked a model from another provider', picked.value)

  const after = await ev(`(() => ({
    // The footer element itself outlives the model label that used to sit there.
    footer: (document.querySelector('.rail-foot')?.textContent || '').trim(),
    trigger: document.getElementById('model-trigger-label')?.textContent || '',
    triggerTitle: document.getElementById('model-trigger')?.title || '',
    selection: window.__ps.state.selection ? window.__ps.state.selection.provider + '/' + window.__ps.state.selection.model : null,
  }))()`)

  // 1. The server is the source of truth, so read it back independently.
  const server = await (await fetch(`${BASE}/paper-studio/api/state`)).json()
  const serverSel = server.selection ? `${server.selection.provider}/${server.selection.model}` : null
  if (serverSel === picked.value) ok('the choice is persisted server-side', serverSel)
  else bad('the choice is persisted server-side', `server says ${serverSel}`)

  // 2. The rail footer no longer carries the model (it wrapped onto two lines
  //    for long route ids and duplicated what the chat picker shows). Assert it
  //    stays out of there rather than that it matches.
  // The footer keeps the paper count and nothing else. Asserting on the count
  // rather than on an empty string keeps the check meaningful: the element still
  // exists, it just stopped carrying the model.
  const footerText = (after.footer || '').trim()
  if (/^\d+\s*篇$/.test(footerText)) ok('the rail footer carries the paper count only', footerText)
  else bad('the rail footer carries the paper count only', `footer=${JSON.stringify(after.footer)}`)

  // 3. The trigger shows the vendor label of the new model.
  if (after.trigger === picked.label) ok('picker trigger shows the new model', after.trigger)
  else bad('picker trigger shows the new model', `trigger=${after.trigger} expected=${picked.label}`)

  // 4. The settings panel shows it too.
  await ev(`(() => { document.getElementById('btn-settings')?.click(); return true })()`)
  await new Promise((r) => setTimeout(r, 700))
  const llmLine = await ev(`document.getElementById('llm-current')?.textContent || ''`)
  if (llmLine.includes(serverSel.replace('/', ' / ')) || llmLine.includes(serverSel.split('/')[0])) {
    ok('settings panel shows the new model', llmLine.slice(0, 60))
  } else {
    bad('settings panel shows the new model', llmLine.slice(0, 80))
  }
  await ev(`(() => { document.getElementById('settings-close')?.click(); return true })()`)

  // 5. "Follow DSH" clears the pin.
  const unpinned = await ev(`(async () => {
    document.getElementById('model-trigger').click()
    const item = document.querySelector('[data-model=""]')
    if (!item) return { error: 'follow-dsh entry missing' }
    item.click()
    await new Promise((r) => setTimeout(r, 1200))
    const st = window.__ps.state
    return { pinned: Boolean(st.config?.llm?.provider && st.config?.llm?.model), footer: document.getElementById('lib-model')?.textContent }
  })()`)
  if (!unpinned.error && unpinned.pinned === false) ok('跟随 DSH clears the pin', unpinned.footer)
  else bad('跟随 DSH clears the pin', JSON.stringify(unpinned))
}

await fetch(`http://127.0.0.1:${PORT}/json/close/${created.id}`).catch(() => {})
console.log(failures ? `\n${failures} failed` : '\nall UI model-switch checks passed')
process.exit(failures ? 1 : 0)
