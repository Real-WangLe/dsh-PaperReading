// The chat request builder, exercised without a browser or a model.
//
//   node dev/chat-request-test.mjs
//
// Two bugs lived here: history dropped the quoted passage a turn was about (so
// the model later disowned what it had just read), and a meta-question with no
// keyword overlap served the paper's opening as "most relevant fragments".
import { buildChatRequest, retrieve } from '../lib/chat.js'

let failures = 0
const ok = (name, extra = '') => console.log(`PASS  ${name}${extra ? '  ' + extra : ''}`)
const bad = (name, detail) => { failures++; console.log(`FAIL  ${name}  ${detail}`) }

const paper = [
  { page: 1, i: 0, text: 'This paper proposes TSNBench, a benchmark for LLMs on time-sensitive networking.' },
  { page: 1, i: 1, text: 'Worst-case delay analysis matters for safety-critical networks.' },
  { page: 3, i: 0, heading: 'Related Work', text: 'General LLM Benchmarks: benchmarking and datasets measure LLM progress via MMLU and multiple-choice evaluation.' },
  { page: 3, i: 1, heading: 'Related Work', text: 'LLMs for TSN and Real-Time Networks: Windmann et al. explored configuring hybrid 5G-TSN networks.' },
  { page: 4, i: 0, text: '我们提出了基于时间敏感网络的最坏时延分析方法。' },
]

// 1. History folds a quoted passage back into the message content.
{
  const history = [
    { role: 'user', content: '那翻译这段', selection: 'LLMs for TSN: Windmann et al. explored configuring hybrid networks.' },
    { role: 'assistant', content: '好的，翻译如下……' },
  ]
  const r = buildChatRequest({ paragraphs: paper, question: '你是自己翻译的吗', history, selection: '', imageCount: 0, config: {} })
  const h = r.messages[0]
  if (h.role === 'user' && h.content.includes('我选中了这段原文')
    && h.content.includes('"""LLMs for TSN: Windmann')
    && h.content.includes('我的问题：那翻译这段')) {
    ok('history keeps the quoted passage', h.content.slice(0, 60) + '…')
  } else bad('history keeps the quoted passage', JSON.stringify(h))
}

// 2. History without a selection stays untouched.
{
  const r = buildChatRequest({ paragraphs: paper, question: '总结全文', history: [{ role: 'user', content: '你好' }], selection: '', imageCount: 0, config: {} })
  if (r.messages[0].content === '你好') ok('plain history is not rewritten')
  else bad('plain history is not rewritten', JSON.stringify(r.messages[0]))
}

// 3. A meta-question with no keyword overlap is labelled as a retrieval miss.
{
  const r = buildChatRequest({ paragraphs: paper, question: '你是自己翻译的吗', history: [], selection: '', imageCount: 0, config: {} })
  if (r.system.includes('没有检索到与用词明显相关')) ok('a retrieval miss is labelled', r.system.slice(-80))
  else bad('a retrieval miss is labelled', r.system.slice(-120))
}

// 4. A question that hits the paper gets no such label.
{
  const r = buildChatRequest({ paragraphs: paper, question: '什么是 worst-case delay 分析', history: [], selection: '', imageCount: 0, config: {} })
  if (!r.system.includes('没有检索到与用词明显相关') && r.system.includes('Worst-case delay')) ok('a keyword hit is served unlabeled')
  else bad('a keyword hit is served unlabeled', r.system.slice(-120))
}

// 5. A selection always produces hits, so a translate request keeps its target.
{
  const sel = paper[3].text
  const r = buildChatRequest({ paragraphs: paper, question: '那翻译这段', history: [], selection: sel, imageCount: 0, config: {} })
  if (!r.system.includes('没有检索到与用词明显相关') && r.system.includes('Windmann')) ok('a selection pins its own fragments')
  else bad('a selection pins its own fragments', r.system.slice(-120))
}

// 6. retrieve() reports its fallback honestly.
{
  const a = retrieve(paper, '你是自己翻译的吗')
  const b = retrieve(paper, 'worst-case delay benchmark')
  if (a.fallback === true && b.fallback === false) ok('retrieve exposes fallback')
  else bad('retrieve exposes fallback', JSON.stringify({ a: a.fallback, b: b.fallback }))
}

// 7. An empty query is a retrieval miss, not a bare array that crashes the route.
{
  for (const q of ['why?', '???', '3.14?']) {
    let mapped = null
    try { mapped = retrieve(paper, q) } catch (err) { bad(`retrieve(${JSON.stringify(q)}) does not throw`, String(err)) }
    if (mapped && Array.isArray(mapped.picked) && mapped.fallback === true) ok(`retrieve(${JSON.stringify(q)}) is a labelled miss`)
    else bad(`retrieve(${JSON.stringify(q)}) is a labelled miss`, JSON.stringify(mapped))
  }
}

// 8. Chinese questions segment into bigrams and hit a Chinese paragraph.
{
  const r = buildChatRequest({ paragraphs: paper, question: '这篇论文的方法主要解决什么问题', history: [], selection: '', imageCount: 0, config: {} })
  if (!r.system.includes('没有检索到与用词明显相关') && r.system.includes('最坏时延分析方法')) ok('a Chinese question finds its paragraph')
  else bad('a Chinese question finds its paragraph', r.system.slice(-160))
}

// 9. A failed turn never re-enters the model's history.
{
  const history = [
    { role: 'user', content: 'QOK', error: true },
    { role: 'assistant', content: '生成失败：boom', error: true },
    { role: 'assistant', content: '生成失败：legacy without a flag' },
    { role: 'user', content: 'QGOOD' },
    { role: 'assistant', content: 'AGOOD' },
  ]
  const r = buildChatRequest({ paragraphs: paper, question: 'next', history, selection: '', imageCount: 0, config: {} })
  const seen = JSON.stringify(r.messages)
  if (!seen.includes('生成失败') && !seen.includes('QOK') && seen.includes('QGOOD') && seen.includes('AGOOD')) ok('a failed turn stays out of history')
  else bad('a failed turn stays out of history', seen.slice(0, 250))
}

// 10. A history screenshot is rebuilt as an image block, with its hint.
{
  const ref = { attachmentId: 'img-history-1', mediaType: 'image/png', bytes: 120, width: 4, height: 4, name: 'shot.png' }
  const r = buildChatRequest({
    paragraphs: paper,
    question: 'follow up',
    history: [{ role: 'user', content: 'what is in this picture?', images: [ref] }],
    selection: '',
    imageCount: 0,
    config: {},
  })
  const msg = r.messages[0]
  const block = Array.isArray(msg.content) ? msg.content.find((c) => c?.type === 'image') : null
  const text = Array.isArray(msg.content) ? msg.content.find((c) => c?.type === 'text')?.text : ''
  if (Array.isArray(msg.content) && block?.attachment?.attachmentId === ref.attachmentId
    && text.includes('附带 1 张') && text.includes('what is in this picture?')) {
    ok('history image becomes an image block', JSON.stringify(block))
  } else bad('history image becomes an image block', JSON.stringify(msg))
}

// 11. The opening fallback respects the character budget.
{
  const r = retrieve(paper, 'why?', { k: 12, maxChars: 20 })
  if (r.fallback === true && r.picked.length === 1 && r.picked[0].page === 1) ok('the opening fallback respects maxChars')
  else bad('the opening fallback respects maxChars', JSON.stringify({ fallback: r.fallback, n: r.picked.length }))
}

console.log(failures ? `\n${failures} failed` : '\nall chat request checks passed')
process.exit(failures ? 1 : 0)
