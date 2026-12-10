<p align="center">
  <img src="docs/logo.svg" width="92" alt="DSH-PaperReading" />
</p>

<h1 align="center">DSH-PaperReading</h1>

<p align="center">
  <b>在 DeepSeek Harness 里读论文</b><br />
  整页对照翻译 · 划词即译 · 伴读对话 · 笔记与同步
</p>

<p align="center">
  <a href="README.en.md">English</a> · <b>中文</b>
</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-1.0.0-b4565f" />
  <img alt="license" src="https://img.shields.io/badge/license-MIT-1f1c18" />
  <img alt="platform" src="https://img.shields.io/badge/DeepSeek%20Harness-plugin-2f6f4f" />
  <img alt="pdf" src="https://img.shields.io/badge/PDF-pdf.js-6b6455" />
</p>

<p align="center">
  <img src="docs/screenshot-overview.png" width="100%" alt="DSH-PaperReading 界面：左栏文献库、中间中英对照、右栏伴读对话" />
</p>

## 是什么

DSH-PaperReading 是 DeepSeek Harness 的论文阅读插件。它把 PDF 论文、翻译、笔记和 AI 对话放在同一个界面里：左边是文献库，中间是原文与译文对照，右边是伴读对话和笔记。选中一段就能翻译，提问时模型读的是当前这篇论文的正文，回答带页码引用。

插件运行在 `dsh web` 的浏览器界面里，数据存在本机 `~/.dsh/paper-studio`，不上传。

## 主要功能

### 阅读

- **双栏对照**：原文页与译文页并排，共享滚动位置。
- **页码跳转**：输入页码回车即到，工具栏实时显示「当前页/总页 · 段数」。跳转走固定时长的动画，跨 40 页约 0.4 秒。
- **自动书签**：每篇论文记住上次读到哪儿，重新打开回到原页。
- **缩放**：适应宽度、实际大小、手动加减。
- **重排译版**：BabelDOC 重排后的双语 PDF 可与原始 PDF 切换。

### 划词与选区

- **划词翻译**：选中文字后点浮出的「译」按钮才发请求，误拖不会白花额度。也可以在设置里改成「选中即翻译」。
- **Alt + 鼠标左键**：按住 Alt 点一下，直接选中整个段落。
- **词边界吸附**：拖选自动对齐到完整的词。
- **右键清空**：右键点击取消当前选区，不弹菜单。
- **表格可选**：在表格单元格之间的空隙起拖也能选中文本。
- **超时提示**：划词请求超时会明确报错，不会一直转圈。

### 翻译

- **目标语言**：简体中文、English、日本語、한국어。译文按语言分开保存，切回来还在。
- **三档风格**：学术、通俗、简洁。
- **提示词可改**：整篇翻译、划词翻译、术语表、伴读对话四段指令都能在设置里编辑，占位符由程序替换。
- **按段缓存**：译文按段落缓存，内容与模型都没变时不再重复请求。
- **术语表**：自动从论文抽取术语，全文翻译时统一译法。

### 伴读对话

- **带页码引用**：回答依据原文，并标出出处页码，点页码跳到对应页。
- **引用条**：选中的原文显示在输入框上方，随消息一起发出去，对话记录里也保留。
- **记忆轮数**：8 到 64 轮可调，默认 16。
- **图片消息**：截图可以粘贴、拖入或选择上传，随提问一起发给模型。
- **模型切换统一**：换模型同时作用于对话、全文翻译、划词翻译三处。

### 文献库

- **导入**：本地 PDF 文件、PDF 直链、arXiv 链接。导入后以文件名命名，再按需改名。
- **重命名**：卡片上的铅笔按钮就地编辑标题，Esc 取消。
- **专题树**：支持子文件夹，拖拽移动文献，删除专题时保留其中文献。
- **折叠**：点「全部文献」收起或展开整棵树。

### 其它

- **笔记**：每篇独立的 Markdown 笔记面板。
- **框架图**：从论文中提取图表。
- **发现**：alphaXiv 相似论文与 HuggingFace 每日热点。
- **同步**：本地文件夹、WebDAV、Google Drive、百度网盘同步空间。
- **Token 记账**：每篇论文的累计消耗，按对话与翻译分开统计。

## 安装

插件没有构建步骤。`lib/` 与 `web/` 目录里就是运行时代的代码，装完直接可用，不需要编译或 `pnpm install`。

### 方式一：从 GitHub 安装

```bash
dsh plugin add github:Real-WangLe/DSH-PaperReading
```

需要锁定到某个提交时加 `#<sha>`：

```bash
dsh plugin add github:Real-WangLe/DSH-PaperReading#<commit-sha>
```

装好后重启 `dsh web`，左栏会出现「文献库」面板。

### 方式二：拉源码到本地，按路径安装

```bash
git clone https://github.com/Real-WangLe/DSH-PaperReading.git
cd DSH-PaperReading
dsh plugin add link:"$(pwd)"
```

`link:` 是符号链接，改完源码刷新页面即生效，不用重装。适合作者在本地迭代。

需要更新时在仓库目录里 `git pull`，重启 `dsh web`。

### 卸载

```bash
dsh plugin remove dsh-paperreading
```

## 上手

打开 `dsh web`，执行下面任意一步导入一篇论文：

- 点左栏「导入」，选本地 PDF；
- 点「导入」粘贴 PDF 直链或 arXiv 链接；
- 直接把 PDF 文件拖到窗口里。

导入后左侧选一篇文献开始读。首次打开一篇论文会解析正文，论文越长耗时越久，状态显示在卡片上。

想改模型或翻译风格，点右上角齿轮进设置，五个分类分别是模型、翻译、对话、同步、数据。

## 开发与测试

```bash
# 静态检查，不需要浏览器
node dev/static-check.mjs
node dev/client-test.mjs

# 起本地服务器（带 stub 模型，不需要 API Key）
node dev/local-server.mjs &

# 完整套件，23 组检查
node dev/verify-all.mjs
```

`dev/local-server.mjs` 用 stub 模型跑真实 handler，整条 UI 链路都能跑通，不需要额度。需要真实 PDF 的检查读 `dev/fixtures/sample.pdf`，这个文件不随仓库分发，可以放任意一篇论文进去，或用 `SAMPLE_PDF` 指定路径。

浏览器测试通过 CDP 驱动真实浏览器，需要下面任一条件：

```bash
CDP_PORT=9222 node dev/verify-all.mjs          # 直接给端口
CDP_STATE=/path/to/state.json node dev/verify-all.mjs   # 给含 {"port": N} 的状态文件
```

选区的检查必须用 CDP 的 `Input.dispatchMouseEvent` 发真实鼠标事件。合成的 `MouseEvent` 产生不了文本选区，用它测划词永远得到 0 个字符。

### 三条约束

1. `lib/client.js` 的 loader id 必须等于 `package.json` 的 `name`。不一致会让 `dsh web` 启动时报 `bundle <url> loaded without registering`，整个 Web UI 起不来。`dev/client-test.mjs` 断言的正是这一条。

2. textLayer 尺寸链三段必须同时存在：`.pdf-page` 上的 `--user-unit`、`.textLayer` 上的 `--total-scale-factor` / `--text-scale-factor`、span 上的 `font-size: calc(...)`。少任何一段，`calc()` 失效，字号退回继承值 14px，划词命中框和印刷字形脱钩。这种失败是静默的，看起来像「修复没生效」。

3. 不要给 span 加 `::before` 命中容差。实测 span 内有带 `content` 的伪元素时，整条 x 轴的 caret 解析会塌到 offset 0，从词内起拖选中 0 个字符。需要的容差由 `.textLayer{pointer-events:none}` 与 `span{pointer-events:auto}` 提供。

## 关于原项目

本项目基于 [wuke-luke/DSH-PaperReading](https://github.com/wuke-luke/DSH-PaperReading)（0.6.4）二次开发，遵循 MIT 协议，原作者版权声明保留在 [LICENSE](LICENSE) 中。

原项目提供了插件骨架、PDF 渲染、BabelDOC 双语重排、同步与 token 记账这些基础能力。本仓库在此基础上补齐了 PDF 文字层与印刷字形对不齐导致的划词错位，把划词改成选中后点按钮触发以节省额度，增加了词边界吸附、Alt+点击整段、右键清空、表格空隙选择这些选区操作，重做了页码跳转与自动书签，加入了目标语言设置与可编辑的提示词，把文献命名改成以文件名为准并支持重命名，专题支持了子文件夹，统一了模型切换的作用范围，并重新设计了设置面板、文献库与输入框的界面。
