// One command that runs every browser-side check and prints a summary.
//
//   node dev/verify-all.mjs
//
// Requires dev/local-server.mjs on :7788 and a CDP browser with the plugin UI
// open. Each check is its own process so one failure does not hide the rest.
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const checks = [
  ['static markers in the shipped tree', 'static-check.mjs', 30000],
  ['client contract (loader id, slot registrations, panel flex)', 'client-test.mjs', 30000],
  ['selection precision at 75/100/125%', 'select-test.mjs', 150000],
  ['size chain A/B (hit box vs zoom)', 'select-ab.mjs', 150000],
  ['划词翻译 mode gates the request', 'selection-mode-test.mjs', 120000],
  ['word snapping + right-click clears', 'selection-snap-test.mjs', 120000],
  ['chat image upload reaches the model', 'chat-image-test.mjs', 120000],
  ['sidebar layout (row fits, model name, speaker line)', 'sidebar-layout-test.mjs', 90000],
  ['model switch drives every call', 'model-switch-test.mjs', 90000],
  ['model switch updates footer + settings', 'model-switch-ui-test.mjs', 120000],
  ['uploaded file keeps its name; long selection accepted', 'library-naming-test.mjs', 60000],
  ['nested folders create/delete/move', 'folder-tree-test.mjs', 60000],
  ['folder tree, alt+click paragraph, quoted selection', 'selection-ui-test.mjs', 180000],
  ['selection translation times out instead of hanging', 'selection-timeout-test.mjs', 120000],
  ['editable prompts reach the model', 'prompts-test.mjs', 90000],
  ['quote strip, page jump, bookmarks, prompt editor', 'round5-ui-test.mjs', 240000],
  ['table text selectable, prompts cover datasheets', 'table-selection-test.mjs', 180000],
  ['settings split into categories', 'settings-panes-test.mjs', 120000],
  ['library rail tree and card actions', 'rail-ux-test.mjs', 120000],
  ['target language setting + fast page jump', 'target-lang-jump-test.mjs', 150000],
  ['page indicator, one send/stop button, rail footer', 'round6-ui-test.mjs', 240000],
  ['history turns reach the model as full rounds', 'history-turns-test.mjs', 300000],
  ['table-gap selection side effects (double-click, shift, autoscroll, pan)', 'pointer-selection-sideeffects-test.mjs', 200000],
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
for (const [label, script, timeout] of checks) {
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
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed')
process.exit(failures ? 1 : 0)
