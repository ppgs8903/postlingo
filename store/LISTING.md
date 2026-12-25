# PostLingo — Chrome Web Store listing package

Everything to paste into the Developer Dashboard. Recommendation: submit as
**Unlisted** first (installable by link, not publicly searchable), keep it
free, and watch the first review before going public.

## Name

PostLingo — Translate & Collect Reddit Posts

## Short summary (132 characters max)

Translate Reddit posts and replies in place, below the original. On-device option, no Reddit API, your key stays local. (121 chars)

## Category

Productivity (secondary fit: Accessibility / Language)

## Full description

Read Reddit in your language — without copy-pasting into a translation site.

PostLingo translates post titles, body text, and replies right on the page,
directly below the original text. You always see both: the original stays
exactly as it was, and the translation is clearly labeled. Open a post, and
the translation is already there.

WHAT IT DOES
• Auto-translate: visible posts and replies translate as they load. It never
  scrolls for you and never expands collapsed comments.
• Original / Bilingual / Translation display modes, switched in the panel.
• One-tap language switching from the orange circle button; long-press opens
  the full panel (Translate · Collection · Settings).
• Read-later collection: save a post or reply to your personal collection,
  stored only in your browser, and jump back to the original any time.
• Works on the home feed, subreddit listings, post pages, search results,
  and profiles. Ads and promoted posts are left alone.

TWO TRANSLATION ENGINES — YOUR CHOICE
• Chrome's built-in translator: translation happens on your device.
• Your own AI service: bring your own OpenAI-compatible endpoint and key for
  higher-quality translation and optional AI polish of collected items. Your
  key is stored only in your browser and sent only to your endpoint.

PRIVATE BY DESIGN
• No Reddit API calls. PostLingo only reads text already visible on the page
  you opened — never hidden, collapsed, or spoiler-blurred text.
• No server, no accounts, no telemetry, no analytics, no ads.
• A clear data disclosure is shown before anything runs; nothing is read or
  translated until you agree.
• Interface in English, 中文, and 日本語; translation target language is
  selectable and separate from the interface language.

PostLingo is an independent tool and is not affiliated with Reddit, Inc.

## Single purpose statement (Privacy practices tab)

PostLingo has one purpose: helping the user read Reddit posts and replies in
their own language, by translating the visible text of the Reddit page they
are viewing in place, below the original. The read-later collection and
optional AI polish exist only to organize and re-read that same translated
content. The extension runs only on reddit.com pages, reads only text
already rendered and visible, and never calls the Reddit API.

## Permission justifications

- `storage` — Stores the user's settings (languages, engine choice), their
  read-later collection, panel position, and — only if the user adds one —
  their own AI API key, all in chrome.storage.local on their device.
- `offscreen` — Chrome's built-in Translator API is not available in service
  workers; an offscreen document hosts the on-device translator so
  translation can run locally without sending text anywhere.
- `activeTab` — Lets the popup read/copy the already-loaded visible content
  of the current Reddit tab when the user explicitly clicks "Copy loaded
  content". No background tab access.
- Optional host permissions (`https://*/*`, `http://localhost/*`,
  `http://127.0.0.1/*`) — Requested at runtime, per-origin, only when the
  user configures their own AI endpoint (e.g. an OpenAI-compatible API or a
  local Ollama server) and saves/tests it. Used solely to send the text the
  user chose to translate/polish to that endpoint. Nothing is granted by
  default.
- Content scripts on `https://www.reddit.com/*` and
  `https://sh.reddit.com/*` only — The extension's single purpose is
  in-page translation of Reddit posts; it must read the visible post/reply
  text and insert the translation below it. It runs on no other sites.

## Remote code

No. The extension executes no remote code. All JavaScript is packaged in the
extension (including a vendored, unmodified i18next UMD build). The only
network requests are: (1) to the user's own configured AI endpoint, with
text the user chose to translate/polish; (2) loading its own packaged
locale files. No eval, no remotely hosted scripts, no remote rules/config.

## Data usage disclosures (checkbox answers)

Data types collected/handled — declare:
- ☑ Website content — visible post/reply text on reddit.com pages the user
  opens, processed to translate it in place and to store items the user
  collects. Handled locally with the built-in translator; sent only to the
  user's own configured AI endpoint if they set one up.
- ☑ Authentication information — only the user's own AI API key, if they
  enter one; stored locally, sent only to their endpoint as its credential.
- ☐ Personally identifiable information — not collected.
- ☐ Health / financial / payment information — not collected.
- ☐ Personal communications — not collected (private messages, compose, and
  account pages are explicitly excluded from injection).
- ☐ Location — not collected.
- ☐ Web history — not collected. The extension only sees the current
  reddit.com page the user is viewing.
- ☐ User activity (clicks, keystrokes, mouse) — not collected.

Certifications — all true, check them:
- ☑ Data is not sold to third parties.
- ☑ Data is not used or transferred for purposes unrelated to the single
  purpose.
- ☑ Data is not used or transferred to determine creditworthiness or for
  lending purposes.

## Privacy policy URL

https://ppgs8903.github.io/postlingo/privacy.html

## Homepage / support

- Homepage: https://ppgs8903.github.io/postlingo/
- Support: https://github.com/ppgs8903/postlingo/issues

## Assets (in store/assets/)

- icon-128.png (128×128)
- screenshot-1-feed-1280x800.png … screenshot-5-consent-1280x800.png
  (1280×800, real extension UI)
- promo-small-440x280.png (440×280 small promo tile)

## Reviewer notes (paste into "Notes for reviewer")

PostLingo translates visible Reddit post/reply text in place. No account,
login, or payment is needed to test it, and no Reddit API is called.

Test steps:
1. Install and open any public Reddit post, e.g. https://www.reddit.com/r/gamedev/
   (no Reddit account needed).
2. A data-disclosure card appears first ("Before PostLingo starts"). Until
   you click "I agree", the extension is inactive: no buttons, no
   translation, no data read. Clicking "Not now" keeps it off; the orange
   circle button reopens the card.
3. After agreeing, visible posts/replies are translated below the original
   (bilingual by default) using Chrome's built-in on-device translator. If
   the language pack is not downloaded yet, an in-page card offers
   "Download & translate"; the download happens in-page with progress.
4. Click the orange circle (bottom/right edge) to switch the target
   language. Long-press it (or right-click) to open the panel:
   Translate (translate page, display mode, auto-translate toggle),
   Collection (personal read-later list, local only), Settings (interface
   language en/zh/ja, target language, engine, optional own-AI config).
5. Optional own-AI (bring your own endpoint): PostLingo has no AI server
   of its own. In Settings the user may pick a provider preset (OpenAI, Anthropic
   Claude, Google Gemini, xAI Grok, Groq, Mistral, DeepSeek, OpenRouter,
   local Ollama, or Custom — presets only fill an editable base URL and
   suggested model) or enter their own OpenAI-compatible base URL, model,
   and API key, then "Save"/"Test connection". The base
   URL is validated before saving: https only, except http://localhost or
   http://127.0.0.1 for a local Ollama server; every other scheme/host
   combination is rejected with an error and nothing is saved or requested.
   Chrome then asks for optional host permission for that exact origin
   only (e.g. https://api.example.com/*) — never a wildcard grant beyond
   the origin the user typed, and nothing is granted by default. The
   endpoint response is parsed as JSON/SSE text and displayed as plain
   text; it is never executed (no eval, no remote code, no remote
   rules/config). The API key is stored only in chrome.storage.local,
   shown masked, and sent only to that endpoint as its credential.
   Without this optional step, nothing ever leaves the device.
6. Ads/promoted posts, private messages, compose, and account pages are
   never touched. Collapsed/hidden/spoiler text is never read.

## Dashboard checklist (what only you can do)

1. Register a Chrome Web Store developer account ($5 one-time) with your
   Google account, enable 2-Step Verification, declare trader/non-trader.
2. "New item" → upload `postlingo-store-v1.0.0.zip`.
3. Store listing tab: paste name, summary, description, category; upload
   icon, 5 screenshots, promo tile; set homepage + support URLs.
4. Privacy practices tab: paste the single purpose, permission
   justifications, remote-code answer, data-usage checkboxes, and the
   privacy policy URL from this file.
5. Distribution: **Unlisted**, free, all regions (or your choice).
6. Submit for review. If the reviewer asks questions, the reviewer notes
   above cover the consent gate and the optional-AI permission.

Default: Chrome built-in translation into your browser language; engine and target language can be changed anytime in Settings or via the orange circle.
