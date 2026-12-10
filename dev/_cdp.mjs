// Shared CDP plumbing for the browser tests.
//
// Each test opens its own tab and closes it again. They used to attach to
// whatever page happened to be open, which made the suite order-dependent: a
// test that closed its tab made the next one fail with "no paper-studio page",
// and one that left a stale tab made the next one measure an old bundle.
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

// The port of a running CDP browser. `CDP_PORT` wins; otherwise a state file
// written by whatever launched the browser is read. That file lives in different
// places on different machines, so the path is configurable rather than baked in:
//   CDP_STATE=/path/to/state.json node dev/verify-all.mjs
const STATE_PATH = process.env.CDP_STATE
  || join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'cdp-data', 'state.json')

export async function cdpPort() {
  if (process.env.CDP_PORT) return process.env.CDP_PORT
  try {
    const state = JSON.parse(await readFile(STATE_PATH, 'utf8'))
    return state.port
  } catch {
    throw new Error(
      `no CDP port: start a browser with --remote-debugging-port and set CDP_PORT, `
      + `or point CDP_STATE at its state.json (tried ${STATE_PATH})`,
    )
  }
}

/** Open a fresh tab, navigate to `url`, and return a small client. */
export async function openPage(url, { width = 1440, height = 900, settle = 6500, paper = true } = {}) {
  const port = await cdpPort()
  const created = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json()
  const ws = new WebSocket(created.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve)
    ws.addEventListener('error', reject)
    setTimeout(() => reject(new Error('ws open timeout')), 10000)
  })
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
  const send = (method, params = {}, ms = 30000) => Promise.race([
    new Promise((resolve, reject) => {
      const mid = ++id
      pending.set(mid, { resolve, reject })
      ws.send(JSON.stringify({ id: mid, method, params }))
    }),
    new Promise((_, reject) => setTimeout(() => reject(new Error(method + ' timeout')), ms)),
  ])
  async function ev(expression) {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails).slice(0, 600))
    return res.result.value
  }

  await send('Page.enable')
  await send('Runtime.enable')
  await send('Network.enable')
  await send('Network.setCacheDisabled', { cacheDisabled: true })
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  if (url) {
    await send('Page.navigate', { url }, 45000)
    await new Promise((r) => setTimeout(r, settle))
    // Zoom and the reading layout both live in localStorage, so one test leaks
    // into every test after it: a ctrl+wheel left the page at 300% and a mode
    // switch left it single-column, where `.pdf-pair` does not exist. Pin both
    // and reload once so the app boots from a known state.
    const drifted = await ev(`(() => {
      const zoom = localStorage.getItem('paperstudio.pdfZoom')
      const mode = localStorage.getItem('paperstudio.mode')
      try {
        localStorage.setItem('paperstudio.pdfZoom', '1')
        localStorage.setItem('paperstudio.mode', 'dual')
      } catch {}
      return (zoom && zoom !== '1') || (mode && mode !== 'dual')
    })()`).catch(() => false)
    if (drifted) {
      await send('Page.reload', { ignoreCache: false }, 45000)
      await new Promise((r) => setTimeout(r, settle))
    }
  }

  // Most of these tests need a paper open with a text layer. Doing it here keeps
  // each test from re-deriving the same three steps, and keeps the failures
  // about the behaviour under test rather than about setup.
  if (url && paper) {
    // Pick a paper that has text: an upload test can leave blank PDFs behind, and
    // opening one gives a reader with no text layer and no way to see why.
    // Papers that never parsed (blank uploads from other tests) are removed:
    // they are what "the first card" resolves to, and opening one produces a
    // reader with no text layer and a very confusing failure downstream.
    await ev(`(async () => {
      const st = await fetch('./api/state').then((r) => r.json())
      for (const p of st.papers || []) {
        if (!p.indexed || !p.paragraphs) {
          await fetch('./api/paper/' + p.id, { method: 'DELETE' }).catch(() => {})
        }
      }
      return true
    })()`).catch(() => {})

    const wantedId = await ev(`(() => {
      const papers = window.__ps?.state?.papers || []
      const target = papers.find((p) => p.indexed && p.paragraphs > 0) || papers[0]
      return target ? target.id : null
    })()`).catch(() => null)

    if (wantedId) {
      // boot() restores `paperstudio.lastPaper` with an un-awaited openPaper(),
      // and that restore can land after ours and win — which is why a test could
      // start on a stale one-page PDF. Pointing lastPaper at the target before
      // the page boots removes the race instead of retrying against it.
      await ev(`(() => { try { localStorage.setItem('paperstudio.lastPaper', JSON.stringify(${JSON.stringify(wantedId)})) } catch {} return true })()`).catch(() => {})
      await send('Page.reload', { ignoreCache: false }, 45000)
      await new Promise((r) => setTimeout(r, 6000))

      for (let i = 0; i < 20; i++) {
        const snapshot = await ev(`(() => ({
          paper: window.__ps?.state?.paper?.id || null,
          pages: document.querySelectorAll('.pdf-page').length,
        }))()`).catch(() => null)
        if (process.env.DEBUG_CDP && i === 0) console.error('[cdp] after reload', JSON.stringify(snapshot))
        if (snapshot && snapshot.paper === wantedId && snapshot.pages > 0) break
        // Not there yet (or still the wrong one): ask again, then wait.
        await ev(`window.__ps?.openPaper?.(${JSON.stringify(wantedId)})?.catch?.(() => {})`).catch(() => {})
        await new Promise((r) => setTimeout(r, 1000))
      }
    }
    await waitForTextLayer(ev)
  }

  return {
    send, ev, port, tabId: created.id,
    async close() {
      await fetch(`http://127.0.0.1:${port}/json/close/${created.id}`).catch(() => {})
      try { ws.close() } catch { /* already gone */ }
    },
  }
}

/** Wait until the PDF text layer of some page has spans, re-parsing if needed. */
export async function waitForTextLayer(ev, tries = 60) {
  for (let i = 0; i < tries; i++) {
    const status = await ev(`(() => {
      const page = document.querySelector('.pdf-page')
      if (page && page.querySelectorAll('.textLayer span').length > 5) return 'ready'
      const reparse = document.querySelector('[data-reparse]')
      if (reparse) { reparse.click(); return 'parsing' }
      return 'waiting'
    })()`)
    if (status === 'ready') return true
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}
