<p align="center"><img src="docs/assets/icon.png" width="96" alt="PostLingo icon"></p>

<h1 align="center">PostLingo</h1>

<p align="center"><b>Read Reddit in your language.</b><br>
Translate &amp; collect Reddit posts and replies — inline, bilingual, automatic.</p>

<p align="center">
  <img alt="Version" src="https://img.shields.io/badge/version-1.0.0-f97316">
  <img alt="Chrome MV3" src="https://img.shields.io/badge/Chrome-Manifest%20V3-141413">
  <img alt="Interface languages" src="https://img.shields.io/badge/UI-English%20%C2%B7%20%E4%B8%AD%E6%96%87%20%C2%B7%20%E6%97%A5%E6%9C%AC%E8%AA%9E-e8e6dc">
  <img alt="No Reddit API" src="https://img.shields.io/badge/Reddit%20API-never%20called-5e5d59">
</p>

<p align="center">🌐 <a href="https://ppgs8903.github.io/postlingo/"><b>Website &amp; screenshots</b></a> · 📝 <a href="https://ppgs8903.github.io/postlingo/blog/"><b>Blog</b></a></p>

![PostLingo translating a Reddit feed inline](docs/assets/preview-feed.png)

A Chrome extension (Manifest V3) to translate, copy and collect Reddit
posts and replies. It only processes content already rendered and visible
on the page: translations are inserted inline below the original
(bilingual), items are collected into a floating Collection panel, then
copied/exported as Markdown, polished with your own AI, or merged into a
template image. Auto-translate is on by default and follows you as new
content loads — home, r/popular, search, profiles and post pages alike.
Ads are never translated.

Interface language defaults to **English**; 中文 and 日本語 are available
in Settings → Interface language and apply live to the popup and in-page UI.

## Download

**[Download PostLingo v1.0.0 (zip)](https://github.com/ppgs8903/postlingo/releases/download/v1.0.0/postlingo-v1.0.0.zip)** · [Release notes](https://github.com/ppgs8903/postlingo/releases/tag/v1.0.0) · [Website](https://ppgs8903.github.io/postlingo/)

Unzip, open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the unzipped folder. Then open Reddit — translation starts automatically. See [How to use](https://ppgs8903.github.io/postlingo/#how).

## Install (developer mode)

1. Open `chrome://extensions/` and enable Developer mode.
2. Click "Load unpacked" and select this folder (or unzip the release zip first).
3. Open any Reddit post page — Copy / Translate / + Collect buttons appear
   next to the post and each reply.

## Features

- **Translate tab** (panel, opens by default): **Translate page** translates
  the post and every currently visible reply, with progress (n/total) and
  cancel; Original / Bilingual / Translation switch; a live detected line
  (posts · comments · updated just now) plus a status line (engine ·
  language-pack state · last result/error in plain language — nothing
  fails silently, including "0 detected"). **Auto-translate** is on by
  default: visible posts (title + body) and replies translate on load and
  as new content appears, with each translation directly below its
  original; the toggle in Settings turns it off (an explicit off is
  remembered). It never scrolls or expands anything, and clicking
  Copy / Translate / + Collect never navigates the card. If the page layout has no
  `shreddit-*` elements, a generic visible-DOM fallback (h1, text blocks,
  comment containers) still detects the post and replies.
- **Language pack download**: if Chrome's built-in pack for a pair is not
  downloaded yet, you get an inline card with one "Download & translate"
  button. The download box is embedded right in the card/panel (no new
  tab, no new window); the click inside it starts the one-time download
  with the user gesture Chrome requires (progress inline), and when the
  pack lands your translation retries by itself. If the embedded box
  cannot load, the anchored extension popup is the fallback. The same download button + pack status live in the
  popup Translate tab and the panel Settings view.
- **All content pages**: home, r/popular, r/all, subreddit listings,
  search results (posts + comments), user profiles, saved/upvoted lists,
  multireddits, post detail, single-comment permalinks, and community
  wiki text blocks. Feed cards translate title (+ visible text snippet);
  image/video/gallery/link posts translate the title only — no OCR, no
  empty translation boxes, media untouched. Titles already in the target
  language are skipped by Translate page and counted in the status line.
  Ads/promoted posts are never given buttons, translated, or counted.
  Settings, private messages, compose and account pages are never
  injected. Spoiler/NSFW-blurred text is treated as hidden and is not
  extracted.
- **Quick buttons**: Copy / Translate / + Collect on the post and every
  reply. Copy is Markdown (bilingual once translated) with author,
  subreddit and original link. Translations stream in below the original;
  the button then toggles Hide/Show translation. Each translation is
  labelled with its engine (built-in / your AI) and can be retranslated
  with the other engine individually.
- **Selection toolbar**: select page text to get Copy / Translate / Collect.
- **Panel tabs**: Translate | Collection | Settings (orange underline on
  the active tab); the panel is tall (~88vh) and each tab scrolls inside.
  Settings inside the panel covers interface/target/source language, engine,
  display mode, language-pack status/download and your AI service fields;
  everything applies live. The whole UI uses a single orange accent. Collection list "Collection · N"
  with compact rows
  (rank + author + summary + score); click a row to locate and highlight
  the original, × removes it. Footer: Copy all / Export .md / Clear, plus
  AI Polish and Make image as secondary views (← back to Collection).
  - **AI Polish**: editable style prompt, batch-polish collected
    translations, edit the result, copy with source. Needs your own AI.
  - **Make image**: light/dark template × 3:4 / 1:1 / long; "AI pick &
    make image" lets the AI choose and condense, "Make image directly"
    skips AI; text editing is folded away; copy image or download PNG
    (1080px wide). Source attribution is always kept in the image.
  The collection is stored locally (`storage.local`) and kept across
  pages; the popup Collection tab shows the same list. The panel is
  draggable, resizable from the right/bottom edges, and collapses/snaps
  to a floating round button (56px circle, icon + count badge, no text,
  always fully visible — a watchdog restores it if the page re-render
  removes it) resting 12px from the left/right edge. **Clicking the
  circle opens a target-language menu** (current language checked;
  picking one retranslates what's already translated, or translates the
  page); **long-press (600ms), right-click, or Shift+Enter opens the
  panel**; Esc/outside click closes the menu. State persists.
- **Popup** (Reading / Collection / Translate / Settings):
  - Reading: quick buttons / bilingual view / selection toolbar switches,
    display mode Original / Bilingual / Translation, and "Copy loaded
    content on this page (Markdown)" — only what is already loaded and
    visible.
  - Collection: count, list, Copy all / Export .md / Clear (confirm first).
  - Translate: engine Auto (built-in first, fall back to your AI) /
    Browser built-in (Chrome 138+ desktop, free, no key, on-device; first
    use of a language pair downloads a language pack) / My AI. Source
    language auto-detect or manual; target language from a list
    (简体中文 / 繁體中文 / 日本語 / English / 한국어 …) or custom input —
    the built-in engine needs a BCP 47 code, your AI accepts any language
    name. Defaults to the browser language. Built-in availability is
    shown in the popup; it runs through an offscreen document because the
    API is unavailable in service workers.
  - Settings: interface language (English default / 中文 / 日本語), your AI
    service (OpenAI / Anthropic Claude / Google Gemini / xAI Grok / Groq /
    Mistral / DeepSeek / OpenRouter / Ollama (local) /
    Custom presets, or Base URL + model + API key; saving requests
    permission for that AI domain; Test connection hits `/models` and
    costs nothing), polish prompt, image template, theme
    (system/light/dark, panel follows). The API key stays in this browser
    (`storage.local`, never synced).
    Translation alone needs no AI configuration; polish and AI picking do.

## Privacy and red lines (design constraints)

- **Only text already rendered and visible on the page is extracted.**
  Collapsed/hidden replies are never read or sent, even if present in the
  DOM; quick buttons appear once a reply is expanded.
- **No Reddit API calls**, no `.json` endpoints, no network requests to
  reddit.com from extension code; no auto-scrolling, no auto-expanding
  comments, no bulk scraping.
- **No automated voting/commenting/posting**; every AI call is triggered
  by your click.
- The only network requests go to the AI service you configured (when
  translating/polishing/making images with your AI; built-in translation
  runs on-device). That text is sent to that service — check its privacy
  policy yourself.
- No analytics, no remote code, no remote rules. Permissions are only
  `storage`, `offscreen` (hosts built-in translation), `activeTab` (popup
  copy-loaded) plus the AI domain you grant at save time; content scripts
  match only `www.reddit.com` and `sh.reddit.com`. Locale JSON files are
  exposed to those two hosts so the content script can load UI strings.
- Unofficial tool, not affiliated with Reddit. If you publish generated
  images, keep the attribution and respect the original authors' rights.

## Internationalization

- English keys, English default; `src/locales/en.json`, `zh.json`,
  `ja.json` are the single source of truth, loaded at runtime by
  `lib/i18n.js` on top of vendored i18next (`lib/vendor/`, MIT).
- Managed with **i18next-cli** (`i18next.config.js`):
  - `npm install` (dev tooling only; the extension itself has no build step)
  - `npm run i18n:extract` — scan `t('...')` calls, update locale files
  - `npm run i18n:status` — per-language coverage report
  - `npm test` — unit tests + locale parity check (`scripts/i18n-check.mjs`)
- Keys referenced from `popup.html` `data-i18n` attributes and dynamic
  offscreen error keys are listed in `preservePatterns` in the config.
- Chrome manifest strings use `default_locale: "en"` with
  `_locales/{en,zh_CN,ja}/messages.json`.

## Development and verification

- `lib/core.js`: pure logic (endpoint building, SSE parsing, copy
  Markdown, template slot parsing, text wrapping, language resolution);
  `node test/core.test.mjs` runs the unit tests.
- `test/fixture.html`: simulated `shreddit-post` / `shreddit-comment` DOM
  with stubbed `chrome.*` and AI endpoints, driving the real `content.js`
  through translate (built-in) → retranslate with AI → back to built-in →
  hide/show → collect → Collection panel (copy all/export/locate) →
  polish view → image view → selection toolbar → clear → drag/resize/
  edge-snap/collapse/expand → live UI-language switch to 中文.
  Serve the repo root over HTTP (locale JSON is fetched):
  `python3 -m http.server` then open `/test/fixture.html`.
  `preview.png` is the Collection panel (`?shot=collection`),
  `preview-popup.png` the popup, `preview-edge.png` the snapped icon
  (`?shot=edge`), `preview-icon.png` the icon at all sizes.
- `test/offscreen-fixture.html`: stubbed `Translator` / `LanguageDetector`
  globals verifying the real `offscreen.js` (availability, detection,
  streaming translation, unsupported-pair degradation). Errors travel as
  i18n keys and are localized by the background worker.
- All Reddit selectors live in the `Adapter` object at the top of
  `content.js`; if the page structure changes, only that object changes.

---

## 中文简介

PostLingo：翻译、复制、收集 Reddit 帖子与回复的 Chrome 插件。
只处理页面上已经显示的内容，译文双语对照插入原文下方，收集到右侧
Collection 面板后可复制全部 / 导出 .md / AI 润色 / 合并成图。
界面默认英文，可在设置里切换中文/日文。安装：`chrome://extensions/`
打开开发者模式，加载已解压的扩展程序。隐私红线见英文部分：
不调用 Reddit API、不读折叠内容、唯一的网络请求发往你自己配置的 AI。

## 日本語概要

PostLingo：Reddit の投稿と返信を翻訳・コピー・収集する Chrome 拡張機能。
ページに表示済みの内容だけを処理し、翻訳は原文の下に対訳表示、
コレクションパネルからコピー / .md 書き出し / AI 推敲 / 画像化ができます。
表示言語は英語がデフォルトで、設定から日本語・中文に切り替えられます。
Reddit API は呼ばず、折りたたまれた内容は読みません。通信先は
あなたが設定した AI サービスのみです。

## License

All Rights Reserved. PostLingo is a personal project; the source is
published for transparency and personal use. Vendored i18next
(`lib/vendor/`) remains under its MIT license.

## Development note

Version stays at 1.0.0 until launch. Do not bump the version number before the Chrome Web Store launch without the owner's explicit say-so; pre-launch fixes ship under 1.0.0.
