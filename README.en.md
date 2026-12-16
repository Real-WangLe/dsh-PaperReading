<p align="center">
  <img src="docs/logo.svg" width="92" alt="DSH-PaperReading" />
</p>

<h1 align="center">DSH-PaperReading</h1>

<p align="center">
  <b>Read papers inside DeepSeek Harness</b><br />
  Page-by-page translation · select to translate · reading companion · notes and sync
</p>

<p align="center">
  <b>English</b> · <a href="README.md">中文</a>
</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-1.0.2-b4565f" />
  <img alt="license" src="https://img.shields.io/badge/license-MIT-1f1c18" />
  <img alt="platform" src="https://img.shields.io/badge/DeepSeek%20Harness-plugin-2f6f4f" />
  <img alt="pdf" src="https://img.shields.io/badge/PDF-pdf.js-6b6455" />
</p>

## What it is

DSH-PaperReading is a paper-reading plugin for DeepSeek Harness. It keeps the PDF, its translation, your notes and an AI conversation in one screen: the library on the left, the original and translated pages side by side, the companion rail on the right. Selecting a passage translates it, and the model answers from the paper you are reading, with page citations.

The plugin runs in the `dsh web` browser UI. Data lives in `~/.dsh/paper-studio` on your machine and is never uploaded.

## Features

### Reading

- **Two-column layout**: the original page and the translated page share one scroll position.
- **Automatic bookmark**: every paper reopens at the page you left it on.
- **Zoom**: fit to width, actual size, step in and out.
- **Re-flowed translation**: a BabelDOC-reflowed bilingual PDF can be swapped for the original.

### Selection

- **Select to translate**: a passage only reaches the model after you click the floating 译 button, so a stray drag costs nothing. Can be switched to translate-on-select in settings.
- **Alt + left click**: selects the whole paragraph under the cursor.
- **Word snapping**: a drag aligns to whole words.
- **Right click clears**: cancels the current selection instead of opening a menu.
- **Table gaps**: a drag started in the gap between table cells still selects text.
- **Timeout reporting**: a selection request that times out says so instead of spinning.

### Translation

- **Target language**: Simplified Chinese, English, Japanese, Korean. Translations are stored per language, so switching back keeps them.
- **Three styles**: academic, plain, concise.
- **Editable prompts**: the four built-in instructions (full translation, selection translation, glossary, companion chat) are editable in settings, with placeholders filled in by the program.
- **Per-paragraph cache**: unchanged text translated by the same model is not requested twice.
- **Glossary**: terms are extracted from the paper and applied consistently.

### Companion chat

- **Page citations**: answers are grounded in the paper and cite pages that link back to the page.
- **History depth**: 8 to 64 turns, 16 by default.
- **Reuses your dsh model**: the plugin calls the model and account already configured in dsh, so there is no second key to enter.
- **Failures explain themselves**: a quota limit, an exceeded context window or an empty reply is written into the bubble instead of leaving it blank.

### Library

- **Import**: local PDF files, direct PDF links, arXiv links. Papers are named after the file, and can be renamed afterwards.
- **Rename**: the pencil button on a card edits the title in place; Escape cancels.
- **Topic tree**: nested folders, drag to move a paper, deleting a folder keeps the papers in it.

### Also included

- **Notes**: a Markdown panel per paper.
- **Figures**: tables and figures extracted from the paper.
- **Discover**: similar papers from alphaXiv and the daily HuggingFace list.
- **Sync**: a local folder, WebDAV, Google Drive, Baidu Netdisk sync space.
- **Token accounting**: cumulative usage per paper, split between chat and translation.

## Install

### From GitHub

```bash
dsh plugin add github:Real-WangLe/dsh-PaperReading
```

Restart `dsh web` afterwards; the library panel appears on the left.

### From a local clone

```bash
git clone https://github.com/Real-WangLe/dsh-PaperReading.git
cd dsh-PaperReading
dsh plugin add link:"$(pwd)"
```

`link:` creates a symlink, so edits take effect on page reload without reinstalling. Update with `git pull` in the repository, then restart `dsh web`.

### Uninstall

```bash
dsh plugin remove dsh-paperreading
```

## Getting started

Open `dsh web` and import a paper in any of these ways:

- click 导入 in the library and pick a local PDF;
- paste a direct PDF link or an arXiv link into the same dialog;
- drag a PDF onto the window.

Pick a paper in the left column to start reading. The first open parses the text, which takes longer for longer papers; progress shows on the card.

Model and translation style live behind the gear icon. The five settings sections are model, translation, chat, sync and data.

## Development

```bash
# static checks, no browser needed
node dev/static-check.mjs
node dev/client-test.mjs

# local server with a stub model, no API key needed
node dev/local-server.mjs &

# full suite, 23 groups
node dev/verify-all.mjs
```

## About the original project

This project is built on [wuke-luke/DSH-PaperReading](https://github.com/wuke-luke/DSH-PaperReading) (0.6.4) under the MIT license; the original copyright notice is kept in [LICENSE](LICENSE).

The original project provides the plugin skeleton, PDF rendering, BabelDOC bilingual reflow, sync and token accounting. This fork changes the following:

| Area | Original | This fork |
|---|---|---|
| Reading | Two-column layout, zoom, BabelDOC reflow | Adds page jumping with a page indicator, and an automatic bookmark per paper; the jump uses a fixed-duration animation, about 0.4s across 40 pages |
| Selection | Translate on select; the text layer does not match the printed glyphs, so hit boxes are offset | Fixes the text layer size chain; translation now triggers from a button; adds word snapping, Alt+click paragraph selection, right-click clearing, selection across table gaps, timeout reporting |
| Translation | Page-by-page translation with built-in prompts | Adds a target language (Chinese, English, Japanese, Korean, stored per language), editable prompts for all four instructions, a per-paragraph cache, and a glossary |
| Chat | Reading companion | Adds a quote strip, image messages, and a configurable history depth of 8 to 64 turns; the model now comes from the dsh configuration |
| Library | Topic tree, drag to move | Papers are named after the file and can be renamed in place; topics support nested folders; the 全部文献 row collapses the tree |
| Interface | Upstream | Settings split into five sections and rebuilt, library cards and their tool row redone, composer laid out like dsh's own |
