// Paper Studio — the reading companion behind the chat rail.
//
// Retrieval is deliberately small and dependency-free: paragraphs are scored
// with an IDF-weighted keyword overlap over the paper itself, then trimmed to
// whole pages. The answer prompt then forces page-anchored citations, which is
// what makes the chat feel like it belongs to *this* paper instead of being a
// generic chatbot with a long paste.

import { promptFor, renderPrompt } from './prompts.js'

const STOP = new Set(`
a an the and or but if then else of in on at to for from by with without into over under
is are was were be been being do does did done can could should would may might must will
this that these those it its they them their we our you your i he she his her as such than
not no nor so very more most much many few some any each every all both either neither
paper papers work works results result method methods approach approaches show shows shown
using used use also however therefore thus which what when where who whom whose how why
`.split(/\s+/).filter(Boolean))

export function tokenize(text) {
  const words = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff\s-]/g, ' ')
    // Chinese has no spaces: split a CJK run out of its neighbours before
    // tokenizing it, otherwise a whole Chinese question is one token and can
    // never match a paragraph.
    .replace(/([\u4e00-\u9fff]+)/g, ' $1 ')
    .split(/\s+/)
    .filter(Boolean)
  const out = []
  for (const word of words) {
    if (/^[\u4e00-\u9fff]+$/.test(word)) {
      if (word.length === 1) {
        out.push(word)
      } else {
        // Bigrams are the cheap, dependency-free stand-in for segmentation:
        // a question and a paragraph that share "方法" or "网络" both emit it.
        for (let i = 0; i < word.length - 1; i++) out.push(word.slice(i, i + 2))
      }
    } else if (word.length > 2 && !STOP.has(word)) {
      out.push(word)
    }
  }
  return out.slice(0, 400)
}

function buildIndex(paragraphs) {
  const df = new Map()
  const docs = paragraphs.map((p) => {
    const tokens = tokenize(p.text)
    const tf = new Map()
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1)
    for (const t of new Set(tokens)) df.set(t, (df.get(t) ?? 0) + 1)
    return { p, tf, len: tokens.length || 1 }
  })
  return { docs, df, n: docs.length || 1 }
}

/** The paper's opening, bounded by both the paragraph count and the character
    budget. A retrieval miss falls back to this; an unbounded copy of a datasheet
    prologue would blow the context window on its own. */
function openingFallback(paragraphs, k, maxChars) {
  const picked = []
  let chars = 0
  for (const p of paragraphs) {
    if (picked.length >= k || chars >= maxChars) break
    picked.push(p)
    chars += String(p.text || '').length
  }
  return picked
}

/** Top paragraphs for a question, ranked by IDF-weighted overlap.
    Returns `{ picked, fallback }`: fallback is true when the question shared no
    keywords with the paper, so `picked` is merely the paper's opening and must
    not be presented to the model as "the relevant passages". */
export function retrieve(paragraphs, question, { k = 8, maxChars = 9000 } = {}) {
  const q = [...new Set(tokenize(question))]
  if (!q.length) return { picked: openingFallback(paragraphs, k, maxChars), fallback: true }
  const { docs, df, n } = buildIndex(paragraphs)
  const idf = (t) => Math.log(1 + n / (1 + (df.get(t) ?? 0)))
  const scored = []
  for (const d of docs) {
    let score = 0
    for (const t of q) {
      const f = d.tf.get(t)
      if (f) score += (1 + Math.log(f)) * idf(t)
    }
    if (score > 0) {
      // Normalize a little by length so one enormous paragraph cannot dominate.
      score /= Math.sqrt(d.len / 120 + 1)
      if (d.p.heading) score *= 1.08
      scored.push({ ...d.p, score })
    }
  }
  scored.sort((a, b) => b.score - a.score)
  const picked = []
  let chars = 0
  const seenPages = new Map()
  for (const p of scored) {
    if (picked.length >= k || chars >= maxChars) break
    // At most three excerpts from any single page keeps the context diverse.
    const onPage = seenPages.get(p.page) ?? 0
    if (onPage >= 3) continue
    seenPages.set(p.page, onPage + 1)
    picked.push(p)
    chars += p.text.length
  }
  if (picked.length === 0) {
    return { picked: openingFallback(paragraphs, k, maxChars), fallback: true }
  }
  return { picked: picked.sort((a, b) => a.page - b.page || a.i - b.i), fallback: false }
}

/** The chat instruction, with the user's override applied. Paper metadata is
    substituted here so an edited template can place it wherever it reads best. */
function baseSystem(config, meta) {
  return renderPrompt(promptFor(config, 'chat'), {
    title: meta?.title || '（未知）',
    authors: meta?.authors?.join(', ') || '（未知）',
    year: `${meta?.year || '未知'}${meta?.arxivId ? ` / arXiv:${meta.arxivId}` : ''}`,
  })
}

const MODE_HINTS = {
  overview: '用户要的是一篇论文的全局把握：从「解决什么问题 / 关键洞察 / 怎么做 / 结果如何 / 局限在哪」五个角度组织回答。',
  method: '用户关注方法细节：讲清输入输出、关键模块、训练或推理流程，以及每个设计选择解决什么问题。',
  experiment: '用户关注实验：数据集、基线、指标、消融，以及作者用来支撑结论的关键数字。',
  critique: '用户要审稿人视角：指出假设是否成立、实验是否充分、结论是否被数据支撑，给出可执行的改进方向。',
  math: '用户关注公式与推导：逐个符号解释，说明公式在方法中的位置，必要时给出直觉解释。',
  relate: '用户想把这篇文章放进领域脉络：相关工作、与前作的关系、可能的新方向。',
}

/** A compact map of the whole paper so answers are anchored beyond the excerpts. */
export function buildOutline(paragraphs) {
  const heads = paragraphs.filter((p) => p.heading === 'h').slice(0, 48)
  const lines = heads.map((p) => '- 第 ' + p.page + ' 页 · ' + String(p.text).slice(0, 60))
  const opening = paragraphs.filter((p) => p.page === 1 && p.heading !== 'h').map((p) => p.text).join(' ').slice(0, 700)
  const parts = []
  if (lines.length) parts.push('章节结构：\n' + lines.join('\n'))
  if (opening) parts.push('首页摘要/导言：\n' + opening)
  return parts.join('\n\n')
}

/** Turn attachment references into the host's image blocks. Shared by the
    current turn and historical turns: a screenshot that rode along two turns ago
    must still be visible now. */
export function imageBlocks(images) {
  return (Array.isArray(images) ? images : [])
    .map((img) => ({
      type: 'image',
      attachment: {
        attachmentId: String(img?.attachmentId || ''),
        mediaType: String(img?.mediaType || 'image/png'),
        bytes: Number(img?.bytes) || 0,
        width: Number(img?.width) || 0,
        height: Number(img?.height) || 0,
        ...(img?.name === undefined ? {} : { name: String(img.name).slice(0, 120) }),
      },
    }))
    .filter((block) => block.attachment.attachmentId)
}

/** The sentence that tells the model a message carries pictures. */
export function imageHint(count) {
  return count > 0
    ? `\n\n（这条消息附带 ${count} 张论文截图。截图里的公式、图表、表格请直接看图回答；看不清的地方明确说不清，不要凭上下文猜。文字片段只作为定位辅助。）`
    : ''
}

/** A failed or stopped reply is display text, not model memory. Accepts the
    explicit flag and the older unflagged notices already on disk. */
function isFailedTurn(turn) {
  if (turn?.error) return true
  if (turn?.role !== 'assistant') return false
  const text = String(turn.content || '')
  return text.startsWith('生成失败：')
    || text === '（已停止）'
    || text === '模型没有返回任何内容。再问一次，或换个模型试试。'
}

export function buildChatRequest({ meta, paragraphs, question, history = [], mode = 'auto', selection = '', imageCount = 0, config = null }) {
  const { picked: excerpts, fallback: retrievalMissed } =
    retrieve(paragraphs, selection ? `${selection}\n${question}` : question, { k: 12, maxChars: 14000 })
  const context = excerpts
    .map((p) => `【第 ${p.page} 页${p.heading ? ` · ${p.heading}` : ''}】\n${p.text}`)
    .join('\n\n')
  const hint = MODE_HINTS[mode] ? `\n\n本次回答侧重：${MODE_HINTS[mode]}` : ''
  const outline = buildOutline(paragraphs)
  // A question about the conversation itself ("你是自己翻译的吗") shares no
  // keywords with the paper, so retrieval returns the paper's opening. Labelled
  // "最相关" as-is, that made the model treat pages 1–2 as the whole of what it
  // had been given — and disown what it had read in earlier turns. Say plainly
  // what this selection is.
  const fragmentNote = retrievalMissed
    ? '\n\n（这个问题没有检索到与用词明显相关的段落；上面只是论文开头的节选，不是全部内容，也不代表与问题相关的部分不存在。）'
    : ''
  const system = `${baseSystem(config, meta)}${hint}${outline ? `\n\n全文概览（用于定位，不是全部内容）：\n${outline}` : ''}\n\n与问题最相关的原文片段：\n${context}${fragmentNote}`
  const messages = []
  // How many past turns to include is a setting: a long conversation costs
  // tokens on every question, and on a datasheet you often do not need the
  // earlier Q&A at all.
  // 8 is the practical floor: fewer turns than that and the model loses the
  // thread of a multi-part question. 64 is the ceiling — beyond it the history
  // alone outgrows what a datasheet question is worth paying for.
  const turns = Number.isFinite(config?.historyTurns) ? Math.max(8, Math.min(64, config.historyTurns)) : 16
  // history arrives already trimmed by the browser, but re-trimming here keeps a
  // direct API call to the same limit: turns are two messages, not one.
  const keptHistory = turns
    ? history.filter((turn) => turn?.content && !isFailedTurn(turn)).slice(-(turns * 2))
    : []
  for (const turn of keptHistory) {
    // A quoted passage rides beside the content; fold it in with the same
    // template the current turn uses, so the model sees every turn whole.
    let content = turn.selection && turn.role !== 'assistant'
      ? `我选中了这段原文：\n"""${turn.selection}"""\n\n我的问题：${turn.content}`
      : String(turn.content)
    const role = turn.role === 'assistant' ? 'assistant' : 'user'
    // Screenshots from earlier turns ride along as durable attachment
    // references rather than disappearing after the turn they were sent in.
    const imageBlocksForTurn = role === 'user' ? imageBlocks(turn.images) : []
    if (imageBlocksForTurn.length) {
      content = [{ type: 'text', text: content + imageHint(imageBlocksForTurn.length) }, ...imageBlocksForTurn]
    }
    messages.push({ role, content })
  }
  const asked = selection
    ? `我选中了这段原文：\n"""${selection}"""\n\n我的问题：${question}${imageHint(imageCount)}`
    : `${question}${imageHint(imageCount)}`
  messages.push({ role: 'user', content: asked })
  return { system, messages, excerpts }
}

export const SUGGESTED = [
  { id: 'tldr', label: '一句话总结', prompt: '用一句话说清这篇论文做了什么，再用三句话展开核心贡献。' },
  { id: 'problem', label: '它要解决什么问题', prompt: '这篇论文针对的是哪个具体问题？为什么这个问题重要、别人没解决好？' },
  { id: 'insight', label: '关键洞察', prompt: '作者最核心的那个洞察或假设是什么？它为什么能让方法奏效？' },
  { id: 'method', label: '方法拆解', prompt: '把方法拆成清晰的几步讲给我听，说明每一步的输入、输出和作用。' },
  { id: 'experiment', label: '实验与证据', prompt: '作者用什么实验支撑结论？关键数字是多少？哪些消融最能说明问题？' },
  { id: 'limits', label: '局限与质疑', prompt: '以审稿人的视角指出这篇论文最薄弱的地方，并给出可执行的改进方向。' },
]

/** Deterministic opener questions: they always work, even before any model call. */
export function suggestQuestions() {
  return SUGGESTED
}
