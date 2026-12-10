// Model switching: one choice must drive every model call.
//
//   node dev/model-switch-test.mjs
//
// The bug this guards: the picker wrote localStorage and attached provider/model
// to the chat request only. 划词翻译 resolved its own model server-side, so
// after switching channels the chat answered on the new one while selection
// translation stayed on the old (rate-limited) one — with the status line still
// showing the old model, because it renders the server's selection.
//
// Everything here goes through the HTTP API and the dev server's
// __last-model-call seam, so it needs no browser.
const BASE = process.env.BASE || 'http://127.0.0.1:7788'
const API = `${BASE}/paper-studio/api`
const PAPER = 'p-yt8521'

let failures = 0
const ok = (name, extra = '') => console.log(`PASS  ${name}${extra ? '  ' + extra : ''}`)
const bad = (name, detail) => { failures++; console.log(`FAIL  ${name}  ${detail}`) }

const get = (path) => fetch(API + path).then((r) => r.json())
const post = (path, body) => fetch(API + path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }))
const lastCall = () => fetch(`${BASE}/__last-model-call`).then((r) => r.json())

async function selection() {
  return (await get('/state')).selection
}

// 1. Pin a model the host picker is not on.
const TARGET = { provider: 'commandcode', model: 'kimi-k3-pro' }
{
  const r = await post('/config', { llm: TARGET })
  const sel = r.json?.selection
  if (sel?.provider === TARGET.provider && sel?.model === TARGET.model) {
    ok('pinning a model updates the reported selection', `${sel.provider}/${sel.model}`)
  } else {
    bad('pinning a model updates the reported selection', JSON.stringify(sel))
  }
  if ((await selection())?.provider === TARGET.provider) ok('the pin survives a fresh /state read')
  else bad('the pin survives a fresh /state read', JSON.stringify(await selection()))
}

// 2. The pin must not reset the model-source mode. The picker sends only
//    { provider, model }; rebuilding the llm object used to force mode to auto
//    and silently undo a "host"/"http" choice.
{
  await post('/config', { llm: { mode: 'host' } })
  const r = await post('/config', { llm: TARGET })
  const mode = r.json?.config?.llm?.mode
  if (mode === 'host') ok('pinning keeps the model-source mode', mode)
  else bad('pinning keeps the model-source mode', `expected host, got ${mode}`)
}

// 3. 划词翻译 must call the pinned route.
{
  await post('/config', { llm: { mode: 'auto', ...TARGET } })
  await post(`/paper/${PAPER}/translate-selection`, { text: 'Datasheet', target: 'zh' })
  const call = await lastCall()
  if (call?.provider === TARGET.provider && call?.model === TARGET.model) {
    ok('划词翻译 uses the pinned model', `${call.provider}/${call.model}`)
  } else {
    bad('划词翻译 uses the pinned model', `call went to ${call?.provider}/${call?.model}`)
  }
}

// 4. Chat must agree. These two drifting apart is the whole bug.
{
  await post(`/paper/${PAPER}/chat`, { question: '模型一致吗？' })
  const call = await lastCall()
  if (call?.provider === TARGET.provider && call?.model === TARGET.model) {
    ok('聊天 uses the same pinned model', `${call.provider}/${call.model}`)
  } else {
    bad('聊天 uses the same pinned model', `call went to ${call?.provider}/${call?.model}`)
  }
}

// 5. Clearing the pin hands control back to DSH's own picker, for every call.
{
  const r = await post('/config', { llm: { mode: 'auto', provider: '', model: '' } })
  const pinned = r.json?.config?.llm || {}
  if (!pinned.provider && !pinned.model) ok('clearing the pin removes provider and model')
  else bad('clearing the pin removes provider and model', JSON.stringify(pinned))
  await post(`/paper/${PAPER}/translate-selection`, { text: 'Datasheet', target: 'zh' })
  const call = await lastCall()
  if (call?.provider && call.provider !== TARGET.provider) {
    ok('after clearing, 划词翻译 follows the host again', `${call.provider}/${call.model}`)
  } else {
    bad('after clearing, 划词翻译 follows the host again', `still ${call?.provider}/${call?.model}`)
  }
}

console.log(failures ? `\n${failures} failed` : '\nall model-switch checks passed')
process.exit(failures ? 1 : 0)
