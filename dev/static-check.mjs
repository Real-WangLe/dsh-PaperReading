// Static markers that must hold in the shipped tree. Runs without a browser, so it
// is the cheapest guard against a regression slipping into a commit.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
// Resolve from this file so the script works from any checkout location.
const FORK = join(dirname(fileURLToPath(import.meta.url)), '..')
const app = await readFile(`${FORK}/web/app.js`, 'utf8')
const css = await readFile(`${FORK}/web/app.css`, 'utf8')
const client = await readFile(`${FORK}/lib/client.js`, 'utf8')
const llm = await readFile(`${FORK}/lib/llm.js`, 'utf8')
const idx = await readFile(`${FORK}/web/index.html`, 'utf8')
const chat = await readFile(`${FORK}/lib/chat.js`, 'utf8')
const server = await readFile(`${FORK}/lib/index.js`, 'utf8')
const checks = {
  'app.js: 划词模式门控': app.includes('function selectionMode()'),
  'app.js: 译 按钮走点击': app.includes("act === 'translate'"),
  'app.js: 右键清空选区（无菜单）': app.includes('function wireContextMenu()') && !app.includes('data-ctx'),
  'app.js: 选区吸附到词边界': app.includes('function applyWordSnap()'),
  'app.js: 手柄逻辑已删': !app.includes('wireSelectionHandles') && !app.includes('sel-handle'),
  'app.js: 图片随消息发送': app.includes('chatShots') && app.includes('chat-image'),
  'app.js: 选模型写回服务端': app.includes('async function applyModelChoice') && app.includes("api('/config'"),
  'app.js: 可清除模型 pin': app.includes('modelIsPinned') && app.includes('跟随 DSH'),
  'app.js: 子专题树': app.includes('subtreeCount') && app.includes('data-folder-add'),
  'app.js: Alt+点击整段选中': app.includes('function paragraphRangeAt') && app.includes('function wireParagraphPick'),
  'app.js: 对话里显示选区原文': app.includes('msg-quote'),
  'app.js: 划词有超时': app.includes('翻译超时'),
  'app.js: 引用条取代勾选框': app.includes('chat-quote') && !app.includes('chat-with-selection'),
  'app.js: 提示词按分类拆分': app.includes('PROMPT_PANES') && app.includes('prompt-editor-translate'),
  'app.js: 文献可重命名': app.includes('data-paper-rename') && app.includes('data-rename-form'),
  'app.js: 目标语言可配': app.includes('function targetLang()') && idx.includes('id="target-lang"'),
  'app.js: 工具栏标注划词与 Alt 选段': app.includes('reader-hint')
    && app.includes('支持划词翻译，Alt+鼠标左键选中整段')
    && css.includes('.reader-hint'),
  'app.js: 跳转用固定时长动画': app.includes('function smoothScrollTo') && app.includes("scrollBehavior = 'auto'"),
  'llm.js: 读 finish 原因': llm.includes("reason.kind === 'error'")
    && llm.includes("reason.kind === 'max-tokens'") && llm.includes('reasoning-delta'),
  'index.js: 对话不再写死 3000 token': !/maxTokens: 3000,\n\s+usage: \{ paperId: id, kind: 'chat' \}/.test(server),
  'app.js: 设置弹窗先取数据再显示': /const modal = \$\('#settings'\)[\s\S]{0,400}await api\('\/state'\)[\s\S]{0,200}modal\.hidden = false/.test(app),
  'app.js: 页码偏移有缓存': app.includes('pageOffsetTable') && app.includes('invalidatePageOffsets'),
  'index.html: 设置侧栏有图标': idx.includes('settings-nav-item') && idx.includes('data-settings-pane="model"')
    && /data-settings-pane="model"[\s\S]{0,200}<svg/.test(idx),
  'index.html: 同步用选项卡': idx.includes('sync-option') && idx.includes('sync-panel'),
  'index.html: 输入框照 DSH 排布': idx.includes('composer-right') && idx.includes('attach-btn')
    && idx.indexOf('attach-btn') < idx.indexOf('composer-right'),
  'app.css: 发送是圆形黑底': css.includes('.send-btn') && /\.send-btn \{[^}]*border-radius: 50%/.test(css),
  'app.js: 发送箭头朝上': app.includes('M12 19V5.5'),
  'app.js: 页码跳转与书签': app.includes('function doPageJump') && app.includes('bookmark.'),
  'app.js: 依据页不再渲染': !app.includes('msg-cites'),
  'lib: 提示词可覆盖': llm.includes('promptFor') || app.includes('renderPromptEditor'),
  'llm.js: 直连模式保留图片': llm.includes('projectionBlocks'),
  'app.js: 忙碌态不覆写 textContent': !/button\.textContent = '翻译中…'/.test(app),
  'app.js: 停止项': app.includes("kind === 'stop'"),
  'app.js: 孤儿函数已删': !app.includes('function renderPaperHead') && !app.includes('function frontMatterSkips'),
  'app.css: 尺寸链三件套': (css.match(/--total-scale-factor|--text-scale-factor|--min-font-size-inv/g) || []).length >= 3,
  'app.css: 无 ::before 容差': !/textLayer span::before/.test(css),
  'app.css: 指针隔离': /\.textLayer \{[^}]*pointer-events: none/.test(css),
  'app.css: endOfContent 死规则已删': !/\.endOfContent\s*\{/.test(css),
  'client.js: 无 innerHeight 兜底': !client.includes('innerHeight - 56'),
  'client.js: flex 撑满': client.includes("flex: '1 1 auto'"),
  'index.html: 翻译主按钮+下拉': idx.includes('btn-translate-menu') && idx.includes('translate-menu'),
  'index.html: 划词模式设置': idx.includes('selection-mode'),
  'index.html: 画图合一': idx.includes('fig-kind') && !idx.includes('data-fig="framework"'),
  'index.html: PDF 来源下拉': idx.includes('variant-slot'),
  // Round 6: page indicator, one send/stop button, no model in the rail, the
  // history window in turns (two messages each), and table-gap selection.
  'app.js: 页码指示器存在': app.includes('function updatePageIndicator') && app.includes("id=\"page-indicator\""),
  'app.js: 总页取已渲染页的最大 data-page': app.includes("'.pdf-pair[data-page], .pdf-page[data-page]'"),
  'app.js: 滚动时更新页码': /scroller\.addEventListener\('scroll', \(\) => \{[\s\S]{0,400}updatePageIndicator\(\)/.test(app),
  'index.html: 旧「停止」按钮已删': !idx.includes('chat-stop'),
  'app.js: 旧「停止」按钮已删': !app.includes('chat-stop'),
  'app.js: 发送按钮由一个绘制函数控制': app.includes('function updateSendButton()') && !/\$\('#chat-send'\)\.disabled\s*=/.test(app),
  'app.js: renderChat 走 updateSendButton': /function renderChat\(\)[\s\S]{0,900}updateSendButton\(\)/.test(app),
  'app.js: 发送/停止图标由 innerHTML 整体替换': app.includes('const STOP_GLYPH') && app.includes('button.innerHTML = busy ? STOP_GLYPH : SEND_GLYPH'),
  'index.html: 左栏不再有模型名': !idx.includes('lib-model'),
  'app.js: 左栏不再写模型名': !app.includes('lib-model'),
  'app.css: 左栏模型名样式已删': !css.includes('lib-model'),
  'index.html: 记忆轮数设置项': idx.includes('cfg-history-turns'),
  'app.js: 设置读写记忆轮数': app.includes("$('#cfg-history-turns')"),
  'app.js: 前端历史窗口按轮对切': app.includes('turns * 2 + 2'),
  'lib/chat.js: 服务端历史上限按轮对切': chat.includes('turns * 2'),
  'app.js: 表格空隙起拖有最近文本点': app.includes('function nearestTextOffset')
    && app.includes('function wirePointerSelection') && app.includes('wirePointerSelection()'),
  'app.js: 表格起拖用 capture 拦截': app.includes("document.addEventListener('mousedown', (e) =>")
    && app.includes('nearestTextOffset(e.clientX, e.clientY)')
    && app.includes("if (e.target.closest?.('span')) return"),
  'app.js: boot 的每个 wire 函数都还在': ['wire', 'initSplitters', 'wirePdfSelection', 'wireParagraphPick',
    'wirePointerSelection', 'wireContextMenu', 'wireChatImages', 'wireChatQuote', 'wireBookmarks']
    .every((n) => app.includes(`function ${n}(`) && app.includes(`${n}()`)),
}
let bad = 0
for (const [k, v] of Object.entries(checks)) {
  if (!v) bad++
  console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`)
}
console.log(bad ? `\n${bad} failed` : '\nall static checks passed')
process.exit(bad ? 1 : 0)
