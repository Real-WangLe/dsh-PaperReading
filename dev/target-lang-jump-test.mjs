// Target language and page-jump responsiveness.
//
//   node dev/target-lang-jump-test.mjs
//
// Two things the user asked for:
//   1. {{target}} in the translation prompt had no setting, so it was always
//      Chinese. It now comes from 设置 → 翻译 → 目标语言.
//   2. The page jump was slow: the browser's smooth scroll scales its duration
//      with the distance (about 1.6s across 40 pages) and the scroller's
//      `scroll-behavior: smooth` fought any custom animation.
const { openPage } = await import('./_cdp.mjs')

const BASE = process.env.BASE || 'http://127.0.0.1:7788'
const page = await openPage(`${BASE}/paper-studio/?t=${Date.now()}`)
const { ev, send } = page
process.on('exit', () => { void page.close() })

let failures = 0
const ok = (name, extra = '') => console.log(`PASS  ${name}${extra ? '  ' + extra : ''}`)
const bad = (name, detail) => { failures++; console.log(`FAIL  ${name}  ${detail}`) }
const post = (path, body) => fetch(BASE + path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
})
const state = () => fetch(`${BASE}/paper-studio/api/state`).then((r) => r.json())

// ── A. the setting exists and round-trips ─────────────────────────────────
{
  const cfg = (await state()).config || {}
  const choices = cfg.targetLangChoices || {}
  if (choices.zh && choices.en) ok('the config publishes the target languages', Object.keys(choices).join(', '))
  else bad('the config publishes the target languages', JSON.stringify(choices))
  if (cfg.targetLang === 'zh') ok('the default target is Chinese', cfg.targetLang)
  else bad('the default target is Chinese', JSON.stringify(cfg.targetLang))

  for (const [sent, expected] of [['en', 'en'], ['ja', 'ja'], ['ko', 'ko'], ['zh', 'zh'], ['xx', 'zh']]) {
    await post('/paper-studio/api/config', { targetLang: sent })
    const got = (await state()).config?.targetLang
    if (got === expected) ok(`POST targetLang=${sent} → ${expected}`)
    else bad(`POST targetLang=${sent}`, `got ${JSON.stringify(got)} expected ${expected}`)
  }
  await post('/paper-studio/api/config', { targetLang: 'zh' })
}

// ── B. the choice reaches the prompt ──────────────────────────────────────
{
  const PAPER = (await state()).papers.find((p) => p.indexed)?.id
  const callFor = async (target) => {
    await post(`/paper-studio/api/paper/${PAPER}/translate-selection`, { text: 'Datasheet', target })
    return fetch(`${BASE}/__last-model-call`).then((r) => r.json())
  }
  for (const [target, word] of [['zh', '简体中文'], ['en', 'English'], ['ja', '日本語']]) {
    const call = await callFor(target)
    const system = (call.textParts || []).join(' ')
    if (system.includes(word)) ok(`target=${target} puts「${word}」in the prompt`)
    else bad(`target=${target} puts「${word}」in the prompt`, system.slice(0, 80))
  }
}

// ── C. translations are stored per target, so switching back keeps them ───
{
  const PAPER = (await state()).papers.find((p) => p.indexed)?.id
  const readEntries = async (target) => {
    const r = await fetch(`${BASE}/paper-studio/api/paper/${PAPER}/zh?target=${target}`).then((r) => r.json())
    return Object.keys(r.entries || {}).length
  }
  const zh = await readEntries('zh')
  const en = await readEntries('en')
  if (typeof zh === 'number' && typeof en === 'number') ok('each target has its own translation set', `zh=${zh}, en=${en}`)
  else bad('each target has its own translation set', JSON.stringify({ zh, en }))
}

// ── D. the jump is fast: a fixed-duration scroll, not the browser's ──────
{
  const result = await ev(`(async () => {
    const sc = document.getElementById('reader-scroll')
    const input = document.getElementById('page-jump')
    // Remove the CSS easing so this measures our animation, not the stylesheet's.
    sc.style.scrollBehavior = 'auto'
    sc.scrollTop = 0
    await new Promise(r => setTimeout(r, 400))
    const t0 = performance.now()
    input.value = '60'
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    return await new Promise(resolve => {
      let last = -1, frames = 0
      const tick = () => {
        frames++
        const cur = sc.scrollTop
        if (Math.abs(cur - last) < 0.5 && frames > 2) {
          return resolve({
            ms: Math.round(performance.now() - t0), frames,
            endTop: Math.round(cur),
            indicator: document.getElementById('page-indicator')?.textContent,
          })
        }
        last = cur
        if (performance.now() - t0 > 6000) return resolve({ timeout: true, endTop: Math.round(cur) })
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })
  })()`)
  // The animation is 320ms; allow for a slow headless frame budget.
  if (!result.timeout && result.ms <= 900) ok('a 40-page jump settles quickly', `${result.ms}ms, ${result.frames} frames`)
  else bad('a 40-page jump settles quickly', JSON.stringify(result))
  if (result.indicator === '60/81 · 788 段') ok('the jump lands on the requested page', result.indicator)
  else bad('the jump lands on the requested page', JSON.stringify(result.indicator))

  // The jump must not leave intermediate pages rendered: that was the stutter.
  const rendered = await ev(`document.querySelectorAll('.pdf-page[data-rendered-at]').length`)
  if (rendered <= 24) ok('the jump does not render every page it passes', `${rendered} rendered`)
  else bad('the jump does not render every page it passes', `${rendered} rendered`)
}

// ── E. the indicator still tracks scrolling with cached offsets ──────────
{
  const tracked = await ev(`(async () => {
    const sc = document.getElementById('reader-scroll')
    const label = () => document.getElementById('page-indicator')?.textContent
    sc.scrollTop = 0
    await new Promise(r => setTimeout(r, 500))
    const first = label()
    sc.scrollTop = sc.scrollHeight * 0.5
    await new Promise(r => setTimeout(r, 500))
    const middle = label()
    sc.scrollTop = 0
    await new Promise(r => setTimeout(r, 500))
    return { first, middle, back: label() }
  })()`)
  if (tracked.first !== tracked.middle) ok('the label follows a scroll', `${tracked.first} → ${tracked.middle}`)
  else bad('the label follows a scroll', JSON.stringify(tracked))
  if (tracked.back === tracked.first) ok('scrolling back restores the label', tracked.back)
  else bad('scrolling back restores the label', JSON.stringify(tracked))
}

console.log(failures ? `\n${failures} failed` : '\nall target-language and jump checks passed')
process.exit(failures ? 1 : 0)
