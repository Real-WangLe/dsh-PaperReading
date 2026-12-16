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

console.log(failures ? `\n${failures} failed` : '\nall chat request checks passed')
process.exit(failures ? 1 : 0)
