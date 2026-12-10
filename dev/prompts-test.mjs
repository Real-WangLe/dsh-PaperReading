// Editable prompts: the text the user writes must be the text the model gets.
//
//   node dev/prompts-test.mjs
//
// Each built-in prompt can be replaced from settings. The instruction block is
// the only part replaced — paper metadata, retrieved excerpts and the glossary
// are still assembled around it, which is why the placeholders have to expand.
const BASE = process.env.BASE || 'http://127.0.0.1:7788'
const API = `${BASE}/paper-studio/api`
const PAPER = 'p-yt8521'

let failures = 0
const ok = (name, extra = '') => console.log(`PASS  ${name}${extra ? '  ' + extra : ''}`)
const bad = (name, detail) => { failures++; console.log(`FAIL  ${name}  ${detail}`) }

const post = (path, body) => fetch(API + path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }))
const lastCall = () => fetch(`${BASE}/__last-model-call`).then((r) => r.json())
const callText = async () => {
  const call = await lastCall()
  return (call?.textParts || []).join('\n')
}

// Start from a known state: earlier runs (and manual poking) may have left
// overrides in place.
await post('/config', { prompts: { chat: '', translate: '', selection: '', glossary: '' } })

// 1. Settings expose the defaults and labels the editor needs.
{
  const state = await (await fetch(`${API}/state`)).json()
  const cfg = state.config || {}
  const defaults = cfg.promptDefaults || {}
  const labels = cfg.promptLabels || {}
  const keys = Object.keys(defaults)
  if (keys.includes('chat') && keys.includes('translate') && keys.includes('selection')) {
    ok('the config ships the built-in prompts', keys.join(', '))
  } else {
    bad('the config ships the built-in prompts', JSON.stringify(keys))
  }
  if (keys.every((k) => labels[k]?.label)) ok('every prompt has a label for the editor')
  else bad('every prompt has a label for the editor', JSON.stringify(labels).slice(0, 120))
  if (!cfg.prompts?.chat) ok('no override is set by default')
  else bad('no override is set by default', JSON.stringify(cfg.prompts.chat).slice(0, 60))
}

// 2. A chat override reaches the model, with its placeholders filled.
{
  const marker = `自定义伴读-${Date.now()}`
  await post('/config', { prompts: { chat: `${marker}：只用一句话回答。论文是{{title}}，作者{{authors}}。` } })
  await post(`/paper/${PAPER}/chat`, { question: '这一段说了什么' })
  const text = await callText()
  if (text.includes(marker)) ok('a custom chat prompt reaches the model', marker)
  else bad('a custom chat prompt reaches the model', text.slice(0, 120))
  if (!text.includes('{{title}}') && !text.includes('{{authors}}')) ok('chat placeholders expand')
  else bad('chat placeholders expand', 'unexpanded placeholder still present')
  // The retrieved context must still be appended: an override replaces the
  // instruction, not the paper.
  if (text.includes('原文片段') || text.includes('【第')) ok('retrieved excerpts are still appended after an override')
  else bad('retrieved excerpts are still appended after an override', text.slice(-160))
}

// 3. A selection override reaches the model.
{
  const marker = `自定义划词-${Date.now()}`
  await post('/config', { prompts: { selection: `${marker}：译成{{target}}，只输出译文。` } })
  await post(`/paper/${PAPER}/translate-selection`, { text: 'Datasheet', target: 'zh' })
  const text = await callText()
  if (text.includes(marker)) ok('a custom selection prompt reaches the model', marker)
  else bad('a custom selection prompt reaches the model', text.slice(0, 120))
  if (!text.includes('{{target}}')) ok('selection placeholder expands')
  else bad('selection placeholder expands', '{{target}} left in the prompt')
}

// 4. An empty string means "use the built-in", so a later default reaches
//    users who never edited the box.
{
  await post('/config', { prompts: { chat: '', selection: '' } })
  const state = await (await fetch(`${API}/state`)).json()
  const cfg = state.config || {}
  if (!cfg.prompts?.chat && !cfg.prompts?.selection) ok('clearing an override falls back to the default')
  else bad('clearing an override falls back to the default', JSON.stringify(cfg.prompts).slice(0, 80))

  await post(`/paper/${PAPER}/chat`, { question: '回退测试' })
  const text = await callText()
  if (text.includes('伴读助手')) ok('the built-in chat prompt is used again after clearing')
  else bad('the built-in chat prompt is used again after clearing', text.slice(0, 120))
}

console.log(failures ? `\n${failures} failed` : '\nall prompt checks passed')
process.exit(failures ? 1 : 0)
