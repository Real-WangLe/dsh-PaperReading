// Settings is a two-column panel: a category list on the left, one category's
// fields on the right.
//
//   node dev/settings-panes-test.mjs
//
// It used to be nine stacked blocks in one scroll, so finding a setting meant
// scrolling past everything above it. The check is behavioural: which pane is
// visible, and does the choice survive closing and reopening the panel.
const { openPage } = await import('./_cdp.mjs')

const page = await openPage(`${process.env.BASE || 'http://127.0.0.1:7788'}/paper-studio/?t=${Date.now()}`)
const { ev } = page
process.on('exit', () => { void page.close() })

let failures = 0
const ok = (name, extra = '') => console.log(`PASS  ${name}${extra ? '  ' + extra : ''}`)
const bad = (name, detail) => { failures++; console.log(`FAIL  ${name}  ${detail}`) }

// 1. The panel opens on one pane only.
await ev(`(() => { localStorage.removeItem('paperstudio.settingsPane'); document.getElementById('btn-settings')?.click(); return true })()`)
await new Promise((r) => setTimeout(r, 1100))

{
  const state = await ev(`(() => {
    const items = [...document.querySelectorAll('#settings .settings-nav-item')]
    const panes = [...document.querySelectorAll('#settings .settings-pane')]
    return {
      navCount: items.length,
      paneCount: panes.length,
      names: items.map(b => b.textContent.trim()),
      visible: panes.filter(p => !p.hidden).map(p => p.dataset.paneFor),
      selected: items.filter(b => b.getAttribute('aria-selected') === 'true').map(b => b.dataset.settingsPane),
      card: (() => { const r = document.querySelector('.settings-card').getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)] })(),
    }
  })()`)
  if (state.navCount >= 4 && state.paneCount === state.navCount) ok('the panel has a category per pane', `${state.navCount}: ${state.names.join(' / ')}`)
  else bad('the panel has a category per pane', JSON.stringify(state))
  if (state.visible.length === 1) ok('exactly one pane is visible', state.visible[0])
  else bad('exactly one pane is visible', JSON.stringify(state.visible))
  if (state.selected.length === 1 && state.selected[0] === state.visible[0]) ok('the nav marks the open pane')
  else bad('the nav marks the open pane', JSON.stringify(state.selected))
  if (state.card[0] >= 600) ok('the card is wide enough for two columns', `${state.card[0]}×${state.card[1]}`)
  else bad('the card is wide enough for two columns', `${state.card[0]}×${state.card[1]}`)
}

// 2. Clicking a category swaps the pane.
for (const pane of ['translate', 'chat', 'sync', 'about', 'model']) {
  const result = await ev(`(async () => {
    document.querySelector('[data-settings-pane="${pane}"]').click()
    await new Promise(r => setTimeout(r, 120))
    const panes = [...document.querySelectorAll('#settings .settings-pane')]
    return {
      visible: panes.filter(p => !p.hidden).map(p => p.dataset.paneFor),
      selected: [...document.querySelectorAll('#settings .settings-nav-item')]
        .filter(b => b.getAttribute('aria-selected') === 'true').map(b => b.dataset.settingsPane),
      // The pane's own fields must be the ones on screen.
      hasFields: panes.find(p => p.dataset.paneFor === '${pane}')?.querySelectorAll('.field').length || 0,
    }
  })()`)
  if (result.visible.length === 1 && result.visible[0] === pane && result.selected[0] === pane && result.hasFields > 0) {
    ok(`clicking 设置 → ${pane} shows that pane`, `${result.hasFields} field(s)`)
  } else {
    bad(`clicking 设置 → ${pane} shows that pane`, JSON.stringify(result))
  }
}

// 3. The choice survives closing and reopening.
{
  await ev(`(() => { document.querySelector('[data-settings-pane="sync"]').click(); return true })()`)
  await new Promise((r) => setTimeout(r, 200))
  await ev(`(() => { document.getElementById('settings-close').click(); return true })()`)
  await new Promise((r) => setTimeout(r, 300))
  await ev(`(() => { document.getElementById('btn-settings').click(); return true })()`)
  await new Promise((r) => setTimeout(r, 1100))
  const reopened = await ev(`(() => {
    const panes = [...document.querySelectorAll('#settings .settings-pane')]
    return { visible: panes.filter(p => !p.hidden).map(p => p.dataset.paneFor), stored: localStorage.getItem('paperstudio.settingsPane') }
  })()`)
  if (reopened.visible.length === 1 && reopened.visible[0] === 'sync') ok('reopening returns to the last category', reopened.visible[0])
  else bad('reopening returns to the last category', JSON.stringify(reopened))
}

// 4. Every setting that existed still exists, and still has its value loaded.
{
  const inventory = await ev(`(() => {
    const need = ['llm-mode', 'cfg-baseurl', 'cfg-apikey', 'cfg-model', 'translate-style',
      'selection-mode', 'cfg-history-turns', 'cfg-discipline', 'prompt-editor-translate', 'prompt-editor-chat',
      'sync-kind', 'sync-root', 'cfg-datadir', 'settings-save', 'settings-test']
    return {
      missing: need.filter(id => !document.getElementById(id)),
      // Each input should carry a value, not an empty box left behind by a pane
      // that was hidden when the settings were loaded.
      historyTurns: document.getElementById('cfg-history-turns')?.value,
      discipline: document.getElementById('cfg-discipline')?.value,
      promptItems: document.querySelectorAll('.prompt-editor .prompt-item').length,
    }
  })()`)
  if (!inventory.missing.length) ok('every setting survived the reorganisation')
  else bad('every setting survived the reorganisation', `missing: ${inventory.missing.join(', ')}`)
  if (inventory.historyTurns) ok('fields in a hidden pane are still filled in', `historyTurns=${inventory.historyTurns}`)
  else bad('fields in a hidden pane are still filled in', JSON.stringify(inventory.historyTurns))
  if (inventory.promptItems >= 4) ok('the prompt editor renders inside its pane', `${inventory.promptItems} prompts`)
  else bad('the prompt editor renders inside its pane', `${inventory.promptItems} prompts`)

  // Three translation instructions belong to 翻译, the chat one to 对话.
  const split = await ev(`(() => ({
    translate: [...document.querySelectorAll('#prompt-editor-translate .prompt-item')].map(d => d.dataset.promptItem),
    chat: [...document.querySelectorAll('#prompt-editor-chat .prompt-item')].map(d => d.dataset.promptItem),
  }))()`)
  if (split.translate.includes('translate') && split.translate.includes('selection') && split.translate.length === 3) {
    ok('the translation prompts live under 翻译', split.translate.join(', '))
  } else {
    bad('the translation prompts live under 翻译', JSON.stringify(split.translate))
  }
  if (split.chat.length === 1 && split.chat[0] === 'chat') ok('the chat prompt lives under 对话', split.chat[0])
  else bad('the chat prompt lives under 对话', JSON.stringify(split.chat))
}

// 4b. The sync pane offers four transports, each with its own fields.
{
  const sync = await ev(`(async () => {
    document.querySelector('[data-settings-pane="sync"]').click()
    await new Promise(r => setTimeout(r, 150))
    const options = [...document.querySelectorAll('.sync-option')]
    const shown = () => [...document.querySelectorAll('.sync-panel')].filter(p => !p.hidden).map(p => p.id)
    const start = { kinds: options.map(o => o.dataset.kind), shown: shown() }
    const results = {}
    for (const kind of ['webdav', 'gdrive', 'baidu', 'folder']) {
      document.querySelector('.sync-option[data-kind="' + kind + '"]').click()
      await new Promise(r => setTimeout(r, 100))
      results[kind] = {
        shown: shown(),
        active: [...document.querySelectorAll('.sync-option.on')].map(o => o.dataset.kind),
      }
    }
    return { start, results }
  })()`)
  if (sync.start.kinds.length === 4) ok('the sync pane lists four transports', sync.start.kinds.join(', '))
  else bad('the sync pane lists four transports', JSON.stringify(sync.start.kinds))
  const oneEach = ['webdav', 'gdrive', 'baidu', 'folder'].every((kind) => {
    const r = sync.results[kind]
    return r.shown.length === 1 && r.shown[0] === `sync-fields-${kind}` && r.active.length === 1 && r.active[0] === kind
  })
  if (oneEach) ok('each transport shows only its own fields')
  else bad('each transport shows only its own fields', JSON.stringify(sync.results))
}

// 4c. The 测试模型 button lives with the model settings, and the version line no
//     longer explains what it is not.
{
  const layout = await ev(`(async () => {
    document.querySelector('[data-settings-pane="model"]').click()
    await new Promise(r => setTimeout(r, 150))
    document.querySelector('[data-settings-pane="about"]').click()
    await new Promise(r => setTimeout(r, 150))
    const about = document.querySelector('[data-pane-for="about"]')
    return {
      testInModelPane: Boolean(document.querySelector('[data-pane-for="model"] #settings-test')),
      footerHasTest: Boolean(document.querySelector('#settings .modal-foot #settings-test')),
      aboutText: about?.textContent || '',
      card: (() => { const r = document.querySelector('.settings-card').getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)] })(),
    }
  })()`)
  if (layout.testInModelPane) ok('测试模型 sits in the 模型 pane')
  else bad('测试模型 sits in the 模型 pane', 'not inside the model pane')
  if (!layout.footerHasTest) ok('测试模型 is no longer in the modal footer')
  else bad('测试模型 is no longer in the modal footer', 'still in footer')
  if (!layout.aboutText.includes('与模型版本无关')) ok('the version line drops the parenthetical')
  else bad('the version line drops the parenthetical', layout.aboutText.slice(0, 120))
  // Narrower and taller than the first two-column attempt: the columns had more
  // width than they needed and the prompt editors wanted the height.
  if (layout.card[0] >= 840 && layout.card[0] <= 920 && layout.card[1] >= 760) {
    ok('the settings card is narrow and tall', `${layout.card[0]}×${layout.card[1]}`)
  } else {
    bad('the settings card is narrow and tall', `${layout.card[0]}×${layout.card[1]}`)
  }
}

// 4d. The category column: centred labels a size up, and a selected fill that is
//     a chip around the word rather than a band across the column.
{
  const nav = await ev(`(() => {
    const items = [...document.querySelectorAll('#settings .settings-nav-item')]
    const col = document.querySelector('#settings .settings-nav')
    const colW = col.getBoundingClientRect().width
    return {
      columnWidth: Math.round(colW),
      sizes: items.map(b => getComputedStyle(b).fontSize),
      aligns: items.map(b => getComputedStyle(b).textAlign),
      widths: items.map(b => Math.round(b.getBoundingClientRect().width)),
      icons: items.map(b => Boolean(b.querySelector('svg'))),
    }
  })()`)
  if (Number.parseFloat(nav.sizes[0]) >= 14) ok('category labels are a readable size', nav.sizes[0])
  else bad('category labels are a readable size', JSON.stringify(nav.sizes))
  // DSH's settings nav: icon, then label, left-aligned, with the selected fill
  // running the full row.
  if (nav.icons.every(Boolean)) ok('every category carries an icon')
  else bad('every category carries an icon', JSON.stringify(nav.icons))
  if (nav.aligns.every((a) => a === 'left')) ok('category labels are left-aligned')
  else bad('category labels are left-aligned', JSON.stringify(nav.aligns))
  const widest = Math.max(...nav.widths)
  if (widest > nav.columnWidth * 0.8) ok('the selected fill spans the row', `${widest}px in a ${nav.columnWidth}px column`)
  else bad('the selected fill spans the row', `${widest}px in a ${nav.columnWidth}px column`)
}

// 4e. In the 数据 pane the path and the version line start at the same left edge.
{
  const align = await ev(`(async () => {
    document.querySelector('[data-settings-pane="about"]').click()
    await new Promise(r => setTimeout(r, 150))
    const pane = document.querySelector('[data-pane-for="about"]')
    const path = document.getElementById('cfg-datadir').getBoundingClientRect()
    const hint = pane.querySelector('.field-hint').getBoundingClientRect()
    const label = pane.querySelector('.field > label').getBoundingClientRect()
    return {
      sameLeft: Math.round(path.left) === Math.round(hint.left),
      pathLeft: Math.round(path.left),
      hintLeft: Math.round(hint.left),
      labelLeft: Math.round(label.left),
      // A block field puts the label above the value, so its left edge matches too.
      labelMatches: Math.round(label.left) === Math.round(path.left),
    }
  })()`)
  if (align.sameLeft) ok('the path and the version line share a left edge', `${align.pathLeft}px`)
  else bad('the path and the version line share a left edge', JSON.stringify(align))
  if (align.labelMatches) ok('the 数据目录 label sits above its value')
  else bad('the 数据目录 label sits above its value', JSON.stringify(align))
}

// 4f. The title and the field labels stay at the body's left edge; the controls
//     are one block centred in the space to the right of the labels.
{
  const laid = await ev(`(async () => {
    document.querySelector('[data-settings-pane="translate"]').click()
    await new Promise(r => setTimeout(r, 160))
    const body = document.querySelector('.settings-body').getBoundingClientRect()
    const pane = document.querySelector('.settings-pane:not([hidden])')
    const head = pane.querySelector('.settings-pane-head').getBoundingClientRect()
    const field = pane.querySelector('.field')
    const fr = field.getBoundingClientRect()
    const label = field.querySelector('label').getBoundingClientRect()
    const cs = getComputedStyle(field)
    const gap = parseFloat(cs.columnGap)
    const labelW = parseFloat(cs.gridTemplateColumns.split(' ')[0])
    const seg = pane.querySelector('#translate-style').getBoundingClientRect()
    const controlStart = fr.left + labelW + gap
    return {
      bodyLeft: Math.round(body.left),
      headLeft: Math.round(head.left),
      labelLeft: Math.round(label.left),
      leftPad: Math.round(seg.left - controlStart),
      rightPad: Math.round(fr.right - seg.right),
    }
  })()`)
  if (Math.abs(laid.headLeft - laid.labelLeft) <= 2) ok('the title and the labels share a left edge', `${laid.headLeft}px`)
  else bad('the title and the labels share a left edge', JSON.stringify(laid))
  if (laid.headLeft - laid.bodyLeft < 40) ok('that edge is the body\'s left edge', `${laid.headLeft - laid.bodyLeft}px in`)
  else bad('that edge is the body\'s left edge', JSON.stringify(laid))
  // Centred within the control area: equal padding either side of the control.
  if (Math.abs(laid.leftPad - laid.rightPad) <= 4 && laid.leftPad > 10) {
    ok('the control block is centred in the right area', `${laid.leftPad}px left, ${laid.rightPad}px right`)
  } else {
    bad('the control block is centred in the right area', JSON.stringify(laid))
  }
}

// 5. Saving from any pane still writes the whole config.
{
  const saved = await ev(`(async () => {
    document.querySelector('[data-settings-pane="chat"]').click()
    await new Promise(r => setTimeout(r, 150))
    const turns = document.getElementById('cfg-history-turns')
    turns.value = '24'
    document.getElementById('settings-save').click()
    await new Promise(r => setTimeout(r, 900))
    const st = await fetch('./api/state').then(r => r.json())
    return { historyTurns: st.config?.historyTurns }
  })()`)
  if (saved.historyTurns === 24) ok('saving from a non-default pane persists', `historyTurns=${saved.historyTurns}`)
  else bad('saving from a non-default pane persists', JSON.stringify(saved))
  await ev(`(async () => { await fetch('./api/config', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ historyTurns: 16 }) }); return true })()`)
}

console.log(failures ? `\n${failures} failed` : '\nall settings-pane checks passed')
process.exit(failures ? 1 : 0)
