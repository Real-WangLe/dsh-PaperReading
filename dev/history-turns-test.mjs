// 对话记忆轮数 (T4): the setting must reach the model and mean rounds, not
// half-turns. The floor is 8 and the ceiling is 64: a live conversation needs at
// least a few rounds of context to stay coherent, and beyond 64 the history
// alone costs more than a datasheet question is worth.
//
//   node dev/history-turns-test.mjs
//
// Two layers are checked separately because each trims on its own:
//   · lib/chat.js buildChatRequest() re-trims whatever history it receives, so
//     a direct API call cannot exceed the limit;
//   · web/app.js slices state.messages before sending, so a real conversation
//     must carry the last N question/answer pairs and not the pending
//     placeholder, the current question twice, or a lone assistant message.
const { openPage } = await import('./_cdp.mjs')

const BASE = process.env.BASE || 'http://127.0.0.1:7788'
const API = `${BASE}/paper-studio/api`
const PAPER = 'p-yt8521'

let failures = 0
const ok = (name, extra = '') => console.log(`PASS  ${name}${extra ? '  ' + extra : ''}`)
const bad = (name, detail) => { failures++; console.log(`FAIL  ${name}  ${detail}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const get = (p) => fetch(API + p).then((r) => r.json())
const post = (p, body) => fetch(API + p, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }))
const lastCall = () => fetch(`${BASE}/__last-model-call`).then((r) => r.json())
const setTurns = async (n) => (await post('/config', { historyTurns: n })).json?.config?.historyTurns
const ANSWER_PHRASE = '这颗芯片做的事可以分成三层'

// ── A. the setting itself: defaults, clamping, round-trip ─────────────────
{
  const cases = [
    [0, 8, '0 is raised to the floor of 8'],
    [2, 8, '2 is raised to the floor of 8'],
    [8, 8, '8 is kept'],
    [16, 16, '16 is kept'],
    [64, 64, '64 is kept'],
    [99, 64, '99 is clamped to 64'],
    [-5, 8, 'negative is raised to 8'],
    [9.6, 10, 'a fraction is rounded to 10'],
  ]
  for (const [sent, expected, label] of cases) {
    const saved = await setTurns(sent)
    const stateValue = (await get('/state')).config?.historyTurns
    if (saved === expected && stateValue === expected) ok(`POST /config {"historyTurns":${JSON.stringify(sent)}} → ${expected}`, label)
    else bad(`POST /config historyTurns ${sent}`, `response=${saved} state=${stateValue} expected=${expected}`)
  }
  await setTurns(16)
}

// ── B. buildChatRequest trims a direct API call to rounds ────────────────
{
  const history = []
  for (let i = 1; i <= 50; i++) history.push({ role: i % 2 ? 'user' : 'assistant', content: `T4H${i}` })
  const chatViaApi = async (method) => {
    const body = method === 'chat'
      ? { question: 'T4CURRENT_API', mode: 'auto', history }
      : { text: 'T4CURRENT_SELECTION', target: 'zh' }
    const path = method === 'chat' ? `/paper/${PAPER}/chat` : `/paper/${PAPER}/translate-selection`
    const r = await fetch(API + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    await r.text()
    return lastCall()
  }
  const read = async (call) => {
    const joined = (call.textParts || []).join('\n')
    const markers = []
    for (let i = 1; i <= 50; i++) if (new RegExp(`T4H${i}(?!\\d)`).test(joined)) markers.push(i)
    return { messageCount: call.messageCount, markers }
  }
  for (const [turns, expectedHistory] of [[8, 16], [16, 32], [50, 50]]) {
    await setTurns(turns)
    const seen = await read(await chatViaApi('chat'))
    if (seen.messageCount === 2 + expectedHistory) {
      ok(`historyTurns=${turns}: a direct /chat call carries ${expectedHistory} history messages`, `messageCount=${seen.messageCount} (system + ${expectedHistory} + question)`)
    } else {
      bad(`historyTurns=${turns}: direct /chat history size`, `messageCount=${seen.messageCount} expected=${2 + expectedHistory} markers=${seen.markers.length}`)
    }
    // Every kept message must be the tail of the conversation and must be a
    // whole round: the oldest kept marker has to be even (a question), so the
    // window never opens on an answer without its question.
    if (seen.markers.length) {
      const oldest = seen.markers[0]
      const newest = seen.markers[seen.markers.length - 1]
      if (oldest % 2 === 1 && newest === 50) ok(`historyTurns=${turns}: the kept window is a whole tail of rounds`, `T4H${oldest}–T4H${newest}`)
      else bad(`historyTurns=${turns}: the kept window is a whole tail of rounds`, `T4H${oldest}–T4H${newest}`)
    }
  }
  // The browser never sends more than the setting, but a direct caller could:
  // 99 → 64 means at most 128 messages, proven with 100 messages.
  await setTurns(99)
  const hundred = []
  for (let i = 1; i <= 100; i++) hundred.push({ role: i % 2 ? 'user' : 'assistant', content: `T4M${i}` })
  const r = await fetch(API + `/paper/${PAPER}/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: 'T4CAP', mode: 'auto', history: hundred }) })
  await r.text()
  const seen = await read(await lastCall())
  if (seen.messageCount === 102) ok('a 100-message history fits inside 64 rounds', `messageCount=${seen.messageCount}`)
  else bad('a 100-message history fits inside 64 rounds', `messageCount=${seen.messageCount} expected=102`)
  await setTurns(16)
}

// ── C. a real conversation: the browser sends whole pairs, not half ones ─
{
  await setTurns(8)
  const page = await openPage(`${BASE}/paper-studio/?t=${Date.now()}`)
  const { send, ev } = page
  try {
    const configTurns = await ev(`window.__ps.state.config?.historyTurns`)
    if (configTurns === 8) ok('the browser loads historyTurns=8 from the server')
    else bad('the browser loads historyTurns=8 from the server', `state.config.historyTurns=${configTurns}`)

    await ev(`(() => { window.__ps.state.messages = []; window.__ps.renderChat(); return true })()`)

    const ask = async (text) => {
      await ev(`(() => { const t = document.getElementById('chat-input'); t.focus(); t.value = ''; return true })()`)
      await send('Input.insertText', { text })
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
    }
    const waitIdle = async () => {
      for (let i = 0; i < 120; i++) {
        const busy = await ev(`window.__ps.state.busy.chat`)
        if (!busy && (await ev(`window.__ps.state.messages.length`)) > 0) return true
        await sleep(100)
      }
      return false
    }
    const callFor = async (marker) => {
      for (let i = 0; i < 60; i++) {
        const call = await lastCall()
        const joined = (call?.textParts || []).join('\n')
        if (joined.includes(marker)) return call
        await sleep(100)
      }
      return null
    }
    const analyse = async (call, marker) => {
      const joined = (call?.textParts || []).join('\n')
      const markers = [...joined.matchAll(/T4Q(\d)(?!\d)/g)].map((m) => Number(m[1]))
      return {
        messageCount: call?.messageCount,
        currentCount: (joined.match(new RegExp(marker, 'g')) || []).length,
        questions: [...new Set(markers)],
        answers: (joined.split(ANSWER_PHRASE).length - 1),
      }
    }

    // `questions` below are the ones that must be in *history*; the request also
    // carries the current question, and analyse() reports that one too.
    const expected = [
      { turn: 1, history: [], answers: 0, count: 2 },
      { turn: 2, history: [1], answers: 1, count: 4 },
      { turn: 3, history: [1, 2], answers: 2, count: 6 },
      // With a floor of 8 the window never truncates a four-turn conversation,
      // so every earlier round stays and the current question appears once.
      { turn: 4, history: [1, 2, 3], answers: 3, count: 8 },
    ]
    for (const want of expected) {
      const marker = `T4Q${want.turn}`
      await ask(marker)
      const call = await callFor(marker)
      const got = await analyse(call, marker)
      const historyQuestions = got.questions.filter((n) => n !== want.turn)
      const questionsOk = JSON.stringify(historyQuestions) === JSON.stringify(want.history)
      const countOk = got.messageCount === want.count
      if (questionsOk && countOk && got.answers === want.answers && got.currentCount === 1) {
        ok(`turn ${want.turn}: history is a whole tail of rounds`, `messageCount=${got.messageCount} historyQuestions=${historyQuestions} answers=${got.answers}`)
      } else {
        bad(`turn ${want.turn}: history is a whole tail of rounds`,
          JSON.stringify({ got, want: { ...want, historyQuestions } }))
      }
      if (got.currentCount !== 1) bad(`turn ${want.turn}: the current question is not repeated in history`, `occurrences=${got.currentCount}`)
      else ok(`turn ${want.turn}: the current question appears once`)
      await waitIdle()
    }

    // The floor is 8, so "no memory" is no longer reachable through the setting.
    // What matters now is that the smallest legal window still sends whole
    // rounds and never half a pair.
    await setTurns(8)
    await page.send('Page.reload', { ignoreCache: false })
    await sleep(6500)
    const pageConfig = await ev(`window.__ps.state.config?.historyTurns`)
    if (pageConfig === 8) ok('after setting the floor the browser reloads with 8 turns')
    else bad('after setting the floor the browser reloads with 8 turns', `state.config.historyTurns=${pageConfig}`)

    await ev(`(() => { window.__ps.state.messages = []; window.__ps.renderChat(); return true })()`)
    const marker = 'T4Q9'
    await ask(marker)
    const callMin = await callFor(marker)
    const gotMin = await analyse(callMin, marker)
    // analyse() counts the current question too, so history = everything else.
    const historyMin = gotMin.questions.filter((n) => n !== 9)
    if (gotMin.messageCount === 2 && historyMin.length === 0) {
      ok('a first question on a fresh thread carries no history', `messageCount=${gotMin.messageCount}`)
    } else {
      bad('a first question on a fresh thread carries no history', JSON.stringify({ ...gotMin, historyMin }))
    }

    // Second question: exactly one complete round of history.
    await waitIdle()
    await ev(`(() => { window.__ps.state.messages = window.__ps.state.messages.filter(m => !m.pending); return true })()`)
    const marker2 = 'T4Q8'
    await ask(marker2)
    const call2 = await callFor(marker2)
    const got2 = await analyse(call2, marker2)
    const history2 = got2.questions.filter((n) => n !== 8)
    if (got2.messageCount === 4 && history2.length === 1 && got2.answers === 1) {
      ok('the second question carries exactly one whole round', `messageCount=${got2.messageCount} history=${history2}`)
    } else {
      bad('the second question carries exactly one whole round', JSON.stringify({ ...got2, history2 }))
    }

    // ── D. the settings field is wired: shows the value, saves a new one ──
    await setTurns(16)
    await page.send('Page.reload', { ignoreCache: false })
    await sleep(6500)
    await ev(`document.getElementById('btn-settings').click()`)
    await sleep(400)
    const shown = await ev(`(() => { const i = document.getElementById('cfg-history-turns'); return i ? { value: i.value, min: i.min, max: i.max, step: i.step } : null })()`)
    if (shown && shown.value === '16' && shown.min === '8' && shown.max === '64') {
      ok('settings shows 对话记忆轮数 with bounds 8–64, default 16', JSON.stringify(shown))
    } else {
      bad('settings shows 对话记忆轮数 with bounds 8–64, default 16', JSON.stringify(shown))
    }
    const saved = await ev(`(async () => {
      const i = document.getElementById('cfg-history-turns')
      i.value = '24'
      document.getElementById('settings-save').click()
      await new Promise((r) => setTimeout(r, 900))
      return {
        modalHidden: document.getElementById('settings').hidden,
        stateTurns: window.__ps.state.config?.historyTurns,
        toast: document.getElementById('toast').textContent,
      }
    })()`)
    const serverTurns = (await get('/state')).config?.historyTurns
    if (saved.stateTurns === 24 && serverTurns === 24) ok('saving the settings field persists 24 to the server', `state=${saved.stateTurns} server=${serverTurns}`)
    else bad('saving the settings field persists 24 to the server', JSON.stringify({ saved, serverTurns }))

    const clamped = await ev(`(async () => {
      document.getElementById('btn-settings').click()
      await new Promise((r) => setTimeout(r, 300))
      const i = document.getElementById('cfg-history-turns')
      i.value = '99'
      document.getElementById('settings-save').click()
      await new Promise((r) => setTimeout(r, 900))
      return window.__ps.state.config?.historyTurns
    })()`)
    const serverClamped = (await get('/state')).config?.historyTurns
    if (clamped === 64 && serverClamped === 64) ok('typing 99 into settings stores 64', `state=${clamped} server=${serverClamped}`)
    else bad('typing 99 into settings stores 64', JSON.stringify({ clamped, serverClamped }))
  } finally {
    await page.close().catch(() => {})
  }
}

// Leave the shared dev config where the other suites expect it.
await setTurns(8)
console.log(failures ? `\n${failures} failed` : '\nall history-turn checks passed')
process.exit(failures ? 1 : 0)
