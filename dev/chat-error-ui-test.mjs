// A failed chat turn must say why, not leave an empty bubble.
//
//   node dev/chat-error-ui-test.mjs
//
// dev/local-server.mjs can answer with the failure shapes a real host produces:
//   __fail_quota__     a terminal finish chunk with an ACCOUNT_QUOTA failure
//   __empty_answer__   reasoning only, then a normal stop, no text
// Both used to end the stream successfully with nothing to show. The point of
// this check is the part the reader sees: the bubble must carry a readable
// reason, not blank space.
const { openPage } = await import('./_cdp.mjs')

const BASE = process.env.BASE || 'http://127.0.0.1:7788'
const page = await openPage(`${BASE}/paper-studio/?t=${Date.now()}`)
const { ev } = page
process.on('exit', () => { void page.close() })

let failures = 0
const ok = (name, extra = '') => console.log(`PASS  ${name}${extra ? '  ' + extra : ''}`)
const bad = (name, detail) => { failures++; console.log(`FAIL  ${name}  ${detail}`) }

const ask = async (question, waitMs = 2500) => {
  return ev(`(async () => {
    // Count the bubbles first: the previous turn's bubble is still the last
    // one until the new pending bubble renders, and reading it early returns
    // the wrong turn's text.
    const before = document.querySelectorAll('#chat-log .msg.assistant').length
    const input = document.getElementById('chat-input')
    input.value = ${JSON.stringify(question)}
    document.getElementById('chat-form').requestSubmit()
    const t0 = Date.now()
    let bubble = null
    while (Date.now() - t0 < ${waitMs + 4000}) {
      await new Promise(r => setTimeout(r, 120))
      const all = document.querySelectorAll('#chat-log .msg.assistant')
      if (all.length <= before) continue
      const text = all[all.length - 1].querySelector('.bubble')?.textContent.trim() || ''
      if (text) { bubble = text; break }
      if (document.getElementById('chat-send')?.dataset.state === 'send') { bubble = text; break }
    }
    return {
      bubble: bubble ?? '',
      toast: document.getElementById('toast')?.textContent || '',
      busy: window.__ps?.state?.busy?.chat,
    }
  })()`)
}

// 1. Quota failure: the code in the failure maps to an actionable sentence.
{
  const r = await ask('__fail_quota__')
  if (/额度/.test(r.bubble)) ok('a quota failure is shown in the chat bubble', r.bubble)
  else bad('a quota failure is shown in the chat bubble', JSON.stringify(r))
  if (!r.busy) ok('the composer is released after a failure')
  else bad('the composer is released after a failure', JSON.stringify(r))
}

// 2. Thinking without an answer says so.
{
  const r = await ask('__empty_answer__')
  if (/思考过程/.test(r.bubble)) ok('a thinking-only reply is explained', r.bubble)
  else bad('a thinking-only reply is explained', JSON.stringify(r))
}

// 3. No blank assistant message is written to the saved thread.
{
  const saved = await ev(`(async () => {
    await new Promise(r => setTimeout(r, 800))
    const id = window.__ps.state.paper.id
    const data = await fetch('./api/paper/' + id).then(r => r.json())
    const main = (data.chats?.threads || []).find(t => t.id === 'main')
    const blanks = (main?.messages || []).filter(m => m.role === 'assistant' && !String(m.content || '').trim())
    return { count: (main?.messages || []).length, blanks: blanks.length }
  })()`)
  if (saved.blanks === 0) ok('no empty assistant message is persisted', `${saved.count} messages`)
  else bad('no empty assistant message is persisted', JSON.stringify(saved))
}

// 4. A normal question still answers in full afterwards.
{
  const r = await ask('这颗芯片做什么')
  if (r.bubble.length > 20 && !/失败/.test(r.bubble)) ok('a normal question still answers', `len=${r.bubble.length}`)
  else bad('a normal question still answers', JSON.stringify(r))
}

console.log(failures ? `\n${failures} failed` : '\nall chat error checks passed')
process.exit(failures ? 1 : 0)
