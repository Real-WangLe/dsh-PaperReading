// One command that runs every browser-side check and prints a summary.
//
//   node dev/verify-all.mjs
//
// Requires dev/local-server.mjs on :7788 and a CDP browser with the plugin UI
// open. Each check is its own process so one failure does not hide the rest.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))

// Some checks read rendered text out of a real PDF: they need pages on screen to
// select from. The fixture is not shipped (it is usually a vendor datasheet), so
// those checks are skipped with a note instead of failing on a clone that has
// none. Point SAMPLE_PDF at any PDF to include them.
const FIXTURE = process.env.SAMPLE_PDF || join(here, 'fixtures', 'sample.pdf')
const hasPdf = existsSync(FIXTURE)

// [label, script, timeout, needsPdf]
const checks = [
  ['static markers in the shipped tree', 'static-check.mjs', 30000],
  ['client contract (loader id, slot registrations, panel flex)', 'client-test.mjs', 30000],
  ['chat stream turns empty answers into readable errors', 'chat-stream-test.mjs', 30000],
  ['chat request keeps quoted passages and labels retrieval misses', 'chat-request-test.mjs', 30000],
  ['chat memory survives reloads: quotes, screenshots, failed turns, regenerate', 'chat-memory-test.mjs', 300000],
  ['selection precision at 75/100/125%', 'select-test.mjs', 150000],
  ['size chain A/B (hit box vs zoom)', 'select-ab.mjs', 150000],
  ['划词翻译 mode gates the request', 'selection-mode-test.mjs', 120000, true],
  ['word snapping + right-click clears', 'selection-snap-test.mjs', 120000, true],
  ['chat image upload reaches the model', 'chat-image-test.mjs', 120000],
  ['a failed chat turn shows why in the bubble', 'chat-error-ui-test.mjs', 150000],
  ['sidebar layout (row fits, model name, speaker line)', 'sidebar-layout-test.mjs', 90000],
  ['model switch drives every call', 'model-switch-test.mjs', 90000],
  ['model switch updates footer + settings', 'model-switch-ui-test.mjs', 120000],
  ['uploaded file keeps its name; long selection accepted', 'library-naming-test.mjs', 60000],
  ['nested folders create/delete/move', 'folder-tree-test.mjs', 60000],
  ['folder tree, alt+click paragraph, quoted selection', 'selection-ui-test.mjs', 180000, true],
  ['selection translation times out instead of hanging', 'selection-timeout-test.mjs', 120000],
  ['editable prompts reach the model', 'prompts-test.mjs', 90000],
  ['quote strip, page jump, bookmarks, prompt editor', 'round5-ui-test.mjs', 240000, true],
  ['table text selectable, prompts cover datasheets', 'table-selection-test.mjs', 180000, true],
  ['settings split into categories', 'settings-panes-test.mjs', 120000],
  ['library rail tree and card actions', 'rail-ux-test.mjs', 120000],
  ['target language setting + fast page jump', 'target-lang-jump-test.mjs', 150000, true],
  ['page indicator, one send/stop button, rail footer', 'round6-ui-test.mjs', 240000, true],
  ['history turns reach the model as full rounds', 'history-turns-test.mjs', 300000],
  ['table-gap selection side effects (double-click, shift, autoscroll, pan)', 'pointer-selection-sideeffects-test.mjs', 200000, true],
]

function run(script, timeout) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(here, script)], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, out, err })
    })
  })
}

let failures = 0
let skipped = 0
for (const [label, script, timeout, needsPdf] of checks) {
  if (needsPdf && !hasPdf) {
    skipped++
    console.log(`· ${label} … skipped (needs a PDF at ${FIXTURE})`)
    continue
  }
  process.stdout.write(`· ${label} … `)
  const { code, out, err } = await run(script, timeout)
  const ok = code === 0 && !/\bFAIL\b/.test(out)
  if (!ok) failures++
  console.log(ok ? 'ok' : `FAILED (exit ${code})`)
  if (!ok) {
    console.log('  stdout:', out.trim().split('\n').slice(-6).join('\n  '))
    if (err.trim()) console.log('  stderr:', err.trim().split('\n').slice(-4).join('\n  '))
  }
}
if (skipped) {
  console.log(`\n${skipped} check(s) skipped: put any PDF at dev/fixtures/sample.pdf,`
    + ' or set SAMPLE_PDF, to run the ones that read rendered pages.')
}
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed')
process.exit(failures ? 1 : 0)
