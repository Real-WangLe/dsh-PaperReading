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
  <img alt="version" src="https://img.shields.io/badge/version-1.0.2-b4565f" />
  <img alt="license" src="https://img.shields.io/badge/license-MIT-1f1c18" />
  <img alt="platform" src="https://img.shields.io/badge/DeepSeek%20Harness-plugin-2f6f4f" />
  <img alt="pdf" src="https://img.shields.io/badge/PDF-pdf.js-6b6455" />
</p>

## 是什么

DSH-PaperReading 是 DeepSeek Harness 的论文阅读插件。它把 PDF 论文、翻译、笔记和 AI 对话放在同一个界面里：左边是文献库，中间是原文与译文对照，右边是伴读对话和笔记。选中一段就能翻译，提问时模型读的是当前这篇论文的正文，回答带页码引用。

插件运行在 `dsh web` 的浏览器界面里，数据存在本机 `~/.dsh/paper-studio`，不上传。

## 主要功能

### 阅读

- **双栏对照**：原文页与译文页并排，共享滚动位置。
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
- **记忆轮数**：8 到 64 轮可调，默认 16。
- **复用 dsh 模型配置**：直接使用 dsh 里已配好的模型与账号，不需要在插件里另填密钥。
- **失败有原因**：额度不足、上下文超限、模型没返回内容这些情况会直接写进对话气泡，不会留下一片空白。

### 文献库

- **导入**：本地 PDF 文件、PDF 直链、arXiv 链接。导入后以文件名命名，再按需改名。
- **重命名**：卡片上的铅笔按钮就地编辑标题，Esc 取消。
- **专题树**：支持子文件夹，拖拽移动文献，删除专题时保留其中文献。

### 其它

- **笔记**：每篇独立的 Markdown 笔记面板。
- **框架图**：从论文中提取图表。
- **发现**：alphaXiv 相似论文与 HuggingFace 每日热点。
- **同步**：本地文件夹、WebDAV、Google Drive、百度网盘同步空间。
- **Token 记账**：每篇论文的累计消耗，按对话与翻译分开统计。

## 安装

### 方式一：从 GitHub 安装

```bash
dsh plugin add github:Real-WangLe/dsh-PaperReading
```

装好后重启 `dsh web`，左栏会出现「文献库」面板。

### 方式二：拉源码到本地，按路径安装

```bash
git clone https://github.com/Real-WangLe/dsh-PaperReading.git
cd dsh-PaperReading
dsh plugin add link:"$(pwd)"
```

`link:` 是符号链接，改完源码刷新页面即生效，不用重装。需要更新时在仓库目录里 `git pull`，重启 `dsh web`。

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

## 关于原项目

本项目基于 [wuke-luke/DSH-PaperReading](https://github.com/wuke-luke/DSH-PaperReading)（0.6.4）二次开发，遵循 MIT 协议，原作者版权声明保留在 [LICENSE](LICENSE) 中。

原项目提供了插件骨架、PDF 渲染、BabelDOC 双语重排、同步与 token 记账这些基础能力，本仓库在此基础上做了下面这些改动：

| 方面 | 原项目 | 本仓库 |
|---|---|---|
| 阅读 | 双栏对照、缩放、BabelDOC 重排译版 | 增加页码跳转与页码指示、每篇自动书签；跳转改用固定时长动画，跨 40 页约 0.4 秒 |
| 划词 | 选中即翻译；文字层与印刷字形对不齐，命中框错位 | 修正文字层尺寸链；改为选中后点按钮翻译；增加词边界吸附、Alt+点击整段、右键清空、表格空隙选择、超时提示 |
| 翻译 | 整页对照，提示词内置不可改 | 增加目标语言（简中、英、日、韩，译文按语言分存）、四段可编辑提示词、按段缓存、术语表 |
| 对话 | 伴读对话 | 增加引用条、图片消息、记忆轮数可调（8 至 64）；模型改为复用 dsh 已配置的模型 |
| 文献库 | 专题树、拖拽移动 | 命名改为以文件名为准并支持就地重命名，专题支持子文件夹，「全部文献」可折叠 |
| 界面 | 上游原样 | 设置面板分五类重排，文献库卡片与工具行重做，输入框照 dsh 的排布重新布局 |
