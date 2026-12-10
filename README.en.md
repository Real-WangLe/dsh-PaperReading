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
  <img alt="version" src="https://img.shields.io/badge/version-1.0.0-b4565f" />
  <img alt="license" src="https://img.shields.io/badge/license-MIT-1f1c18" />
  <img alt="platform" src="https://img.shields.io/badge/DeepSeek%20Harness-plugin-2f6f4f" />
  <img alt="pdf" src="https://img.shields.io/badge/PDF-pdf.js-6b6455" />
</p>

<p align="center">
  <img src="docs/screenshot-overview.png" width="100%" alt="DSH-PaperReading: library rail, bilingual pages, reading companion" />
</p>

## What it is

DSH-PaperReading is a paper-reading plugin for DeepSeek Harness. It keeps the PDF, its translation, your notes and an AI conversation in one screen: the library on the left, the original and translated pages side by side, the companion rail on the right. Selecting a passage translates it, and the model answers from the paper you are reading, with page citations.

The plugin runs in the `dsh web` browser UI. Data lives in `~/.dsh/paper-studio` on your machine and is never uploaded.

## Features

### Reading

- **Two-column layout**: the original page and the translated page share one scroll position.
- **Page jump**: type a number and press Enter. The toolbar shows `current/total · paragraphs`. The jump is a fixed-duration animation, about 0.4s across 40 pages.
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
- **Quote strip**: the selected passage appears above the input, travels with the message, and stays in the transcript.
- **History depth**: 8 to 64 turns, 16 by default.
- **Image messages**: paste, drop or pick a screenshot and it goes to the model with the question.
- **Model switching applies everywhere**: one switch drives chat, full translation and selection translation.

### Library

- **Import**: local PDF files, direct PDF links, arXiv links. Papers are named after the file, and can be renamed afterwards.
- **Rename**: the pencil button on a card edits the title in place; Escape cancels.
- **Topic tree**: nested folders, drag to move a paper, deleting a folder keeps the papers in it.
- **Collapse**: the 全部文献 row collapses or expands the whole tree.

### Also included

- **Notes**: a Markdown panel per paper.
- **Figures**: tables and figures extracted from the paper.
- **Discover**: similar papers from alphaXiv and the daily HuggingFace list.
- **Sync**: a local folder, WebDAV, Google Drive, Baidu Netdisk sync space.
- **Token accounting**: cumulative usage per paper, split between chat and translation.

## Install

There is no build step. `lib/` and `web/` contain the code that runs, so the plugin works right after install without compiling or running `pnpm install`.

### From GitHub

```bash
dsh plugin add github:Real-WangLe/DSH-PaperReading
```

Pin a commit when you want the installed code to be fixed:

```bash
dsh plugin add github:Real-WangLe/DSH-PaperReading#<commit-sha>
```

Restart `dsh web` afterwards; the library panel appears on the left.

### From a local clone

```bash
git clone https://github.com/Real-WangLe/DSH-PaperReading.git
cd DSH-PaperReading
dsh plugin add link:"$(pwd)"
```

`link:` creates a symlink, so edits take effect on page reload without reinstalling. Use this when working on the source.

Update with `git pull` in the repository, then restart `dsh web`.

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

`dev/local-server.mjs` drives the real handlers with a stub model, so the whole UI path runs without spending quota. Checks that need a real PDF read `dev/fixtures/sample.pdf`, which is not shipped; drop any paper there or point `SAMPLE_PDF` at one.

Browser tests drive a real browser over CDP and need either of:

```bash
CDP_PORT=9222 node dev/verify-all.mjs
CDP_STATE=/path/to/state.json node dev/verify-all.mjs   # a file containing {"port": N}
```

Selection checks must dispatch real mouse events through CDP's `Input.dispatchMouseEvent`. A synthetic `MouseEvent` cannot create a text selection, so testing selection with one always yields 0 characters.

### Three constraints

1. The loader id in `lib/client.js` must equal `name` in `package.json`. A mismatch makes `dsh web` fail at startup with `bundle <url> loaded without registering`, taking the whole Web UI down. `dev/client-test.mjs` asserts this.

2. All three parts of the textLayer size chain must exist together: `--user-unit` on `.pdf-page`, `--total-scale-factor` and `--text-scale-factor` on `.textLayer`, and `font-size: calc(...)` on the spans. Drop any of them and `calc()` fails, the font size falls back to the inherited 14px, and hit boxes stop matching the printed glyphs. The failure is silent and looks like the fix did not apply.

3. Do not add a `::before` hit tolerance to spans. Measured: with a pseudo-element carrying `content` inside a span, caret resolution across the x axis collapses to offset 0 and a drag starting inside a word selects nothing. The tolerance you need comes from `.textLayer{pointer-events:none}` plus `span{pointer-events:auto}`.

## About the original project

This project is built on [wuke-luke/DSH-PaperReading](https://github.com/wuke-luke/DSH-PaperReading) (0.6.4) under the MIT license; the original copyright notice is kept in [LICENSE](LICENSE).

The original project provides the plugin skeleton, PDF rendering, BabelDOC bilingual reflow, sync and token accounting. On top of that this fork fixed the misaligned selection caused by the PDF text layer not matching the printed glyphs, made selection translation trigger on a button so a stray drag costs nothing, added word snapping, Alt+click paragraph selection, right-click clearing and selection across table gaps, rebuilt page jumping and automatic bookmarks, added a target-language setting and editable prompts, switched paper naming to the file name and added renaming, gave topics nested folders, made model switching apply everywhere, and redesigned the settings panel, the library rail and the composer.
