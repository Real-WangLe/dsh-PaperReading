# FORK.md —— 这个仓库与上游的差别

上游：[wuke-luke/DSH-PaperReading](https://github.com/wuke-luke/DSH-PaperReading) 0.6.4
（commit `ff091bd`）。本仓库以该版本为基线（`cb79499` = 上游 0.6.4 + 原有 601 行补丁），
在此基础上继续修改，相对基线约 8000 行新增。

上游源码没有构建步骤：`web/app.js`、`web/app.css`、`web/index.html` 就是运行产物，
`lib/client.js` 由 `window.__ModuleLoader__` 直接加载。改完刷新页面即可，不需要打包。

## 安装

```bash
# 从本地目录安装（符号链接，改源码后刷新页面即生效）
dsh plugin add link:/absolute/path/to/dsh-paperreading
```

`/paper-studio/` 的入口注册在 `cordis.patch.yml`，插件名 `dsh-paperreading`。

## 改了什么

### 划词与选区

| 项 | 改动 |
|---|---|
| 划词精度 | 补全 pdf.js 6.5.438 的 textLayer 尺寸链（`--user-unit` / `--total-scale-factor` / `--text-scale-factor` / `font-size: calc(...)`），命中框与印刷字形对齐并按缩放变化 |
| 触发方式 | 划词翻译默认「选中后点按钮」，可在设置里改成「选中即翻译」 |
| 词边界 | 拖选自动吸附到整词 |
| 段落选择 | Alt+点击直接选中整段 |
| 右键 | 清空选区，不弹菜单 |
| 表格空隙 | 在表格单元格之间的空隙起拖也能选中文本 |
| 超时 | 划词超过阈值返回失败提示，不再无限等待 |

### 阅读与导航

| 项 | 改动 |
|---|---|
| 页码跳转 | 固定 320ms 动画，跳转期间暂停页面渲染；跨 40 页从约 2s 降到 0.4s |
| 页码指示 | 缓存每页绝对偏移，判断当前页不再逐帧量 162 个元素 |
| 自动书签 | 每篇论文记住上次位置，重开回到原页 |
| 翻译加速 | 全文翻译按段缓存（内容 sha1 + 模型作为缓存键），换模型时失效 |

### 翻译

| 项 | 改动 |
|---|---|
| 目标语言 | 新增 `targetLang` 配置（简体中文 / English / 日本語 / 한국어），译文稿按语言分文件保存 |
| 提示词可编辑 | 四段内置提示词（整篇翻译 / 划词翻译 / 术语表 / 伴读对话）都能在设置里改，占位符 `{{target}}` `{{style}}` `{{discipline}}` `{{glossary}}` 由程序替换 |
| 翻译风格 | 学术 / 通俗 / 简洁三档 |

### 伴读对话

| 项 | 改动 |
|---|---|
| 模型切换 | 切换后全文翻译、划词翻译、对话三处一起跟随，不再只改对话 |
| 记忆轮数 | 可配置 8–64 轮，默认 16 |
| 图片 | 支持粘贴 / 拖入 / 选择图片，随消息发给模型 |
| 引用 | 引用条显示当前选中的原文，替代原来的勾选框；对话记录里保留引用原文 |
| 发送/停止 | 同一个按钮两态，生成中不变宽 |

### 文献库

| 项 | 改动 |
|---|---|
| 命名 | 导入以本地文件名为准（上游会猜标题，对数据手册这类文档猜得很差） |
| 重命名 | 卡片上的铅笔按钮就地编辑标题，Esc 取消 |
| 专题 | 支持子文件夹（`parentId`），拖拽移动，删除专题保留内容 |
| 折叠 | 「全部文献」可整体收起，Enter / 空格都能切 |

### 设置面板

五个分类（模型 / 翻译 / 对话 / 同步 / 数据），左侧带图标、选中铺满整行；右侧字段为「标签列 + 控件列」，控件块在标签右侧居中。

## 三条硬约束（改动前必读）

1. **`lib/client.js` 的 loader id 必须等于 `package.json` 的 `name`**
   （`dsh-paperreading`）。不一致会让 `dsh web` 启动时报
   `bundle <url> loaded without registering`，整个 Web UI 起不来。
   `dev/client-test.mjs` 断言的正是这一条。

2. **textLayer 尺寸链三段必须同时存在**：`.pdf-page` 上的 `--user-unit`、
   `.textLayer` 上的 `--total-scale-factor` / `--text-scale-factor`、
   span 上的 `font-size: calc(...)`。少任何一段，`calc()` 失效，字号退回继承值
   14px，划词命中和印刷字形脱钩，也就是这个 fork 要修的原始 bug。
   这种失败是静默的，看起来像「修复没生效」。

3. **不要给 span 加 `::before` 命中容差**。实测：span 内有带 `content` 的伪元素
   时，整条 x 轴的 caret 解析会塌到 offset 0，从词内起拖会选中 0 个字符。
   需要的容差由 `.textLayer{pointer-events:none}` + `span{pointer-events:auto}`
   提供，实测无回归。

## 开发与测试

```bash
# 静态检查，不需要浏览器
node dev/static-check.mjs
node dev/client-test.mjs

# 完整套件：先起本地服务器（带 stub 模型，不需要 API Key）
node dev/local-server.mjs &
node dev/verify-all.mjs
```

`dev/verify-all.mjs` 跑 23 组检查，覆盖契约、划词精度、模式门控、表格选区、
设置分页、重命名、目标语言与跳转性能。

浏览器测试走 CDP，需要 `CDP_PORT`，或用 `CDP_STATE` 指向一个含 `{"port": N}`
的 state 文件。

`dev/local-server.mjs` 用 stub 模型跑真实 handler，所以不需要 API Key 就能把整条
UI 链路跑通。`dev/select-test.mjs` 用 CDP 的 `Input.dispatchMouseEvent` 发真实鼠标
事件；合成的 `MouseEvent` 产生不了文本选区，用它测划词会永远得到 0 字。

需要真实 PDF 的检查读 `dev/fixtures/sample.pdf`（不随仓库分发，通常是厂商手册），
或用 `SAMPLE_PDF` 指一个。缺这个文件时服务器照常启动，只是没有渲染出的页面。
