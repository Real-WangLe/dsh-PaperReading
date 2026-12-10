// The selection card must never sit on 翻译中… forever.
//
//   node dev/selection-timeout-test.mjs
//
// The reported symptom was "clicked translate, nothing happened, no error". The
// call had no deadline on either side: a stalled fetch leaves the promise
// pending and the card shows the loading text indefinitely. This drives that
// path by stalling the endpoint and shortening the deadline.
const { openPage } = await import('./_cdp.mjs')

const page = await openPage(`${process.env.BASE || 'http://127.0.0.1:7788'}/paper-studio/?t=${Date.now()}`)
const { ev } = page
process.on('exit', () => { void page.close() })

let failures = 0
const ok = (name, extra = '') => console.log(`PASS  ${name}${extra ? '  ' + extra : ''}`)
const bad = (name, detail) => { failures++; console.log(`FAIL  ${name}  ${detail}`) }

// 1. A stalled request must end in a timeout message, not a permanent spinner.
{
  const result = await ev(`(async () => {
    // Shorten the deadline so the test is fast.
    globalThis.__psSelDeadlineMs = 1500
    // Stall every selection call: never resolve.
    const realFetch = window.fetch
    window.fetch = (url, opts) => (String(url).includes('translate-selection')
      ? new Promise(() => {})
      : realFetch(url, opts))
    try {
      const st = window.__ps.state
      st.selectionText = ''
      // Call the translator directly: in 'button' mode updateSelCardFor only
      // fills the card and waits for a click, so it would never start a request.
      window.__ps.updateSelCardFor('Datasheet INTEGRATED', 500, 400)
      const card = document.getElementById('sel-card-zh')
      window.__ps.translateSelectionCard('Datasheet INTEGRATED')
      // The card text is set after the async cache-key step, so give the
      // microtask queue a turn before sampling it.
      await new Promise((r) => setTimeout(r, 120))
      const loadingAt = card.textContent
      await new Promise((r) => setTimeout(r, 2600))
      return {
        loadingAt,
        after: card.textContent,
        hasErrorClass: card.classList.contains('error'),
        stillLoading: card.classList.contains('loading'),
      }
    } finally {
      window.fetch = realFetch
      delete globalThis.__psSelDeadlineMs
    }
  })()`)

  if (result.loadingAt.includes('翻译中')) ok('the card starts in a loading state', result.loadingAt)
  else bad('the card starts in a loading state', JSON.stringify(result.loadingAt))

  if (result.after.includes('超时')) ok('a stalled call ends in a timeout message', result.after.slice(0, 40))
  else bad('a stalled call ends in a timeout message', JSON.stringify(result.after))

  if (result.hasErrorClass && !result.stillLoading) ok('the loading state is cleared')
  else bad('the loading state is cleared', JSON.stringify({ error: result.hasErrorClass, loading: result.stillLoading }))
}

// 2. Slow-but-alive calls show elapsed seconds instead of looking frozen.
{
  const result = await ev(`(async () => {
    globalThis.__psSelDeadlineMs = 20000
    const realFetch = window.fetch
    // A stream that emits nothing for a while: the card should start counting.
    window.fetch = (url, opts) => {
      if (!String(url).includes('translate-selection')) return realFetch(url, opts)
      const stream = new ReadableStream({ start() { /* never push */ } })
      return Promise.resolve(new Response(stream, { status: 200, headers: { 'content-type': 'application/x-ndjson' } }))
    }
    try {
      window.__ps.updateSelCardFor('Datasheet', 500, 400)
      window.__ps.translateSelectionCard('Datasheet')
      await new Promise((r) => setTimeout(r, 7000))
      return { text: document.getElementById('sel-card-zh').textContent }
    } finally {
      window.fetch = realFetch
      delete globalThis.__psSelDeadlineMs
      document.getElementById('sel-card').hidden = true
    }
  })()`)
  if (/已等待 \d+ 秒/.test(result.text)) ok('a slow call reports elapsed time', result.text.slice(0, 40))
  else bad('a slow call reports elapsed time', JSON.stringify(result.text))
}

// 3. A selection over the hard ceiling is refused before any request.
{
  const result = await ev(`(() => {
    const long = 'x'.repeat(4200)
    window.__ps.updateSelCardFor(long, 400, 300)
    const after = document.getElementById('sel-card-zh').textContent
    document.getElementById('sel-card').hidden = true
    return { after }
  })()`)
  if (result.after.includes('4000')) ok('a 4200-character selection is refused with the limit named', result.after.slice(0, 40))
  else bad('a 4200-character selection is refused with the limit named', JSON.stringify(result.after))
}

console.log(failures ? `\n${failures} failed` : '\nall selection timeout checks passed')
process.exit(failures ? 1 : 0)
