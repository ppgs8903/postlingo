/* Content script: reads ONLY text already rendered and visible on the page.
   No requests to the host site, no auto-scroll, no auto-expanding, no
   account actions. AI calls happen only on explicit user clicks and go
   through the background worker to the user's own configured endpoint. */
'use strict';
(() => {
const Core = window.PostLingoCore;
const I18n = window.PostLingoI18n;
const t = (key, vars) => I18n.t(key, vars);

/* ---------- Adapter: every host-site selector lives here ---------- */
const Adapter = {
  post: 'shreddit-post',
  comment: 'shreddit-comment',
  postTitleEl: (el) => {
    // Detail page: h1 in title slot. Feed cards: title is a link (often
    // a[slot="title"] or inside [slot="title"]), sometimes h2/h3 > a.
    // Selector priority order (querySelectorAll alone is document order,
    // which would pick the [slot=title] container over the h1 inside it).
    for (const sel of ['[slot="title"] h1', 'a[slot="title"]', '[slot="title"] a',
      'h1', '[data-testid="post-title"]', '[slot="title"]', 'h2 a', 'h3 a',
      'a[href*="/comments/"]']) {
      for (const c of el.querySelectorAll(sel)) {
        if (c.closest('.pl-host')) continue;
        if (c.textContent.trim().length >= 2) return c;
      }
    }
    return null;
  },
  postBodyEl: (el) => bestBodyEl(el, ['[id$="-post-rtjson-content"]',
    '[slot="text-body"] .md', '[data-testid*="post-content"] .md',
    '[slot="text-body"]', '[data-testid*="post-content"]', '.md']),
  commentBodyEl: (el) => bestBodyEl(el, ['[id$="-comment-rtjson-content"]',
    '[slot="comment"] .md', '[slot="comment"]', '.md']),
  postData: (el) => ({
    title: el.getAttribute('post-title') || '',
    author: el.getAttribute('author') || '',
    subreddit: el.getAttribute('subreddit-name') || '',
    permalink: el.getAttribute('permalink') || '',
    score: el.getAttribute('score') || '',
  }),
  commentData: (el) => ({
    author: el.getAttribute('author') || '',
    permalink: el.getAttribute('permalink') || '',
    score: el.getAttribute('score') || '',
    depth: Number(el.getAttribute('depth') || 0),
  }),
  // Generic fallback for non-custom-element layouts.
  genericPost: 'article',
};

/* Feed/list surfaces: home, popular, all, subreddit listing, search.
   Post-detail URLs contain /comments/. */
function isFeedPath() {
  const path = location.pathname;
  if (/\/comments\//.test(path)) return false;
  return path === '/' || /^\/(hot|new|top|rising)\/?$/.test(path) ||
    /^\/r\/[^/]+\/?$/.test(path) || /^\/r\/[^/]+\/(hot|new|top|rising)\/?$/.test(path) ||
    /^\/search\/?$/.test(path) || /^\/user\/[^/]+\/?$/.test(path);
}

/* Pages we never inject into: settings, private messages, compose,
   account/auth. Translating private messages/forms is out of scope. */
function isSkippedPath() {
  return /^\/(settings|message|messages|chat|submit|compose|account|login|register|password|prefs|notifications)(\/|$)/.test(location.pathname);
}
/* Ads/promoted units: never bar, translate, or count them. */
function isAdElement(el) {
  if (!el || el.nodeType !== 1) return false;
  if (/^shreddit-ad/.test(el.tagName.toLowerCase())) return true;
  if (el.closest?.('shreddit-ad-post,shreddit-ad,[data-testid*="ad-unit"],[data-testid="promoted"]')) return true;
  if (el.hasAttribute?.('promoted') || el.getAttribute?.('post-type') === 'ad') return true;
  const cls = (el.className && String(el.className)) || '';
  if (/\b(promoted|ad-post|sponsored)\b/i.test(cls)) return true;
  if (el.querySelector?.('iframe[src*="ads"],a[href*="ads.reddit"]')) return true;
  // Exact promoted/sponsored label in a small meta element (not title).
  for (const n of el.querySelectorAll?.('span,div,faceplate-tracker') || []) {
    if (n.closest('.pl-host') || n.querySelector('a[href*="/comments/"]')) continue;
    const tx = n.children.length === 0 ? n.textContent.trim() : '';
    if (/^(promoted|sponsored|广告|贊助|スポンサー)$/i.test(tx)) return true;
  }
  return false;
}
/* Spoiler/NSFW blur or otherwise obscured: treat as hidden text. */
function isObscured(el) {
  let n = el;
  for (let i = 0; n && i < 5; i++, n = n.parentElement) {
    if (n.getAttribute?.('aria-hidden') === 'true') return true;
    const cls = (n.className && String(n.className)) || '';
    if (/\b(blurred|spoiler-blur|nsfw-blur)\b/i.test(cls)) return true;
    try {
      const f = getComputedStyle(n).filter || '';
      if (/blur\((?!0)/.test(f)) return true;
    } catch { /* noop */ }
    if (n.tagName && /^shreddit-(post|comment)$/i.test(n.tagName)) break;
  }
  return false;
}
/* Pick the real body element among selector candidates. The old
   first-match rule lost feed-card bodies: a hidden/empty rtjson node or
   a short stray .md matched first and shadowed the long visible snippet
   below it, so only the title got translated. Score every candidate by
   visible text length (earlier selectors get a small priority bonus),
   skip hidden/obscured/empty ones, prefer the deeper node on ties. */
function bestBodyEl(root, selectors) {
  const cands = [];
  selectors.forEach((sel, idx) => {
    for (const el of root.querySelectorAll(sel)) {
      if (el.closest('.pl-host')) continue;
      // Nested replies live INSIDE the parent shreddit-comment: without
      // an ownership check the parent picks the longest descendant body
      // (a child's), the scan then claims that body once and skips every
      // ancestor — middle replies got no bar and no translation.
      const ownerComment = el.closest('shreddit-comment');
      if (/^shreddit-comment$/i.test(root.tagName)) {
        if (ownerComment !== root) continue;
      } else if (ownerComment) continue;
      if (!isVisible(el) || isObscured(el)) continue;
      const text = extractText(el);
      if (text.length < 2) continue;
      cands.push({ el, score: text.length + (selectors.length - idx) * 8, len: text.length });
    }
  });
  // Dedupe (same element via several selectors), then drop outer
  // containers that merely wrap an inner candidate with most of the
  // text (slot container vs its .md): the inner node is the body, and
  // the container may also carry hidden/decoy siblings.
  const byEl = new Map();
  for (const c of cands) {
    if (!byEl.has(c.el) || byEl.get(c.el).score < c.score) byEl.set(c.el, c);
  }
  const uniq = [...byEl.values()];
  const leaf = uniq.filter((c) => !uniq.some((o) =>
    o.el !== c.el && c.el.contains(o.el) && o.len >= c.len * 0.6));
  leaf.sort((a, b) => b.score - a.score);
  return leaf.length ? leaf[0].el : null;
}
/* Cheap script check: title already in the target language. */
function looksLikeTarget(text, code) {
  const tx = String(text || '');
  const letters = tx.replace(/[^\p{L}]/gu, '');
  if (letters.length < 4) return false;
  const count = (re) => (tx.match(re) || []).length;
  const cjk = count(/[\u4e00-\u9fff]/g), kana = count(/[\u3040-\u30ff]/g);
  const hangul = count(/[\uac00-\ud7af]/g), latin = count(/[A-Za-z]/g);
  const base = String(code || '').split('-')[0];
  if (base === 'zh') return cjk / letters.length > 0.5;
  if (base === 'ja') return (kana + cjk) / letters.length > 0.5 && kana > 0;
  if (base === 'ko') return hangul / letters.length > 0.5;
  if (base === 'en') return latin / letters.length > 0.85 && cjk === 0;
  return false;
}

/* Short/ambiguous text ("same", "lol thanks"): language detection on a
   few characters misfires (same -> fr) and must never trigger a
   language-pack download card. Such items reuse the page's dominant
   source language, or skip silently in auto mode. */
function isShortText(text) {
  const tx = String(text || '').trim();
  const letters = (tx.match(/\p{L}/gu) || []).length;
  const words = tx.split(/\s+/).filter(Boolean).length;
  return letters < 12 || words <= 2;
}
function recordDominantSource(source, sampleText) {
  const norm = Core.normalizeLangTag(source || '');
  if (!norm || isShortText(sampleText)) return;
  // Majority wins: a couple of Spanish replies must not flip the page
  // language away from the English majority.
  state.dominantCounts[norm] = (state.dominantCounts[norm] || 0) + 1;
  if (!state.dominantSource ||
      state.dominantCounts[norm] > (state.dominantCounts[state.dominantSource] || 0)) {
    state.dominantSource = norm;
  }
}

const state = {
  settings: { ...Core.DEFAULTS },
  mode: 'both',
  items: new Map(),      // id -> item
  byElement: new WeakMap(),
  collection: [],            // collected entries (persisted, shared with popup)
  seq: 0,
  url: location.href,
  view: 'translate', // translate | collection | settings | polish | image
  builtinReady: new Set(), // "source>target" pairs known downloaded
  dominantSource: '', // page's main source lang (from longer items); short items reuse it
  dominantCounts: {},
  pendingRetries: [], // fns to run when a language pack finishes downloading
  pageStats: { posts: 0, comments: 0, updatedAt: 0 },
  packStatus: { state: 'unknown', source: '', target: '' },
  lastStatus: '',
  panelHeightUserSet: false,
  pageRun: null, // {done,total,cancelled} while Translate page runs
  autoQueue: Promise.resolve(),
  progress: { total: 0, done: 0, hideTimer: null }, // top 翻译中 x/y bar
  navGen: 0, // bumped on SPA navigation; stale queues abort
  packBlocked: false, // legacy flag, cleared on pack download
  packDeferred: [], // items waiting on a language pack; queue runs past them
  packCardShown: false, // ONE download card at a time, never per item
  panelMode: 'icon', // expanded | tucked | icon (collapsed draggable tab)
  panelRect: null,   // {left, top, width, height?} expanded geometry
  panelEdge: 'right', // edge the tucked strip sits on
  iconEdge: 'right',
  iconTop: null, // null = default 38% viewport height
};

/* ---------- Scoped styles (extension-owned nodes only) ---------- */
/* All injected UI lives in Shadow DOM (see shadowHost/overlay below):
   Reddit's CSS cannot cross the shadow boundary into our UI, and our
   styles cannot leak out into the page. PL_CSS is cloned into every
   shadow root we create. */
const PL_CSS = `
:host{color:#1c1917;font-family:"Avenir Next","PingFang SC","Microsoft YaHei",system-ui,sans-serif;
  font-size:13px;line-height:1.45;text-align:left;letter-spacing:normal;text-transform:none}
:host-context([data-pl-theme="dark"]){color:#f5f5f4}
/* UI tokens: orange-only accent (#f97316) on white/neutral surfaces;
   dark theme keeps the same orange accent. */
.pl-bar,.pl-tr,.pl-toast,.pl-selbar,.pl-selpop,.pl-langmenu,.pl-consent,#pl-panel,#pl-panel-tab{
  --pl-accent:#f97316;--pl-accent-dark:#ea580c;--pl-surface:#ffffff;--pl-bg:#f3f4f6;
  --pl-text:#1c1917;--pl-text-2:#44403c;--pl-muted:#6b7280;--pl-grip:#9ca3af;
  --pl-border:rgba(0,0,0,.18);--pl-border-soft:rgba(0,0,0,.14);
  --pl-tab-bg:linear-gradient(180deg,#ffffff,#fff7ed);--pl-mark-back:#57534e;--pl-mark-stroke:rgba(28,25,23,.38);
  --pl-mark-front:#ffffff;--pl-mark-line:#d1d5db;--pl-mark-title:#1c1917;
  font-family:"Avenir Next","PingFang SC","Microsoft YaHei",system-ui,sans-serif;
  font-size:13px;line-height:1.45;color:var(--pl-text);box-sizing:border-box;
  text-align:left;letter-spacing:normal;text-transform:none;pointer-events:auto}
.pl-bar *,.pl-tr *,.pl-toast *,.pl-selbar *,.pl-selpop *,.pl-langmenu *,#pl-panel *,#pl-panel-tab *{
  box-sizing:border-box}
/* Host-page button styles must never change our sizes (shadow DOM already
   blocks them; this reset is belt-and-braces inside the shadow tree).
   :where() keeps specificity at zero so component classes always win. */
:where(.pl-bar,.pl-tr,.pl-selbar,.pl-selpop,#pl-panel) button{
  all:unset;box-sizing:border-box;font-family:inherit;cursor:pointer}
#pl-panel input,#pl-panel select,#pl-panel textarea{
  font-family:inherit;line-height:1.4;max-width:100%}
:host-context([data-pl-theme="dark"]) .pl-consent,:host-context([data-pl-theme="dark"]) .pl-bar,:host-context([data-pl-theme="dark"]) .pl-tr,
:host-context([data-pl-theme="dark"]) .pl-selbar,:host-context([data-pl-theme="dark"]) .pl-selpop,:host-context([data-pl-theme="dark"]) .pl-langmenu,
:host-context([data-pl-theme="dark"]) #pl-panel,:host-context([data-pl-theme="dark"]) #pl-panel-tab{
  --pl-accent:#f97316;--pl-accent-dark:#fb923c;--pl-surface:#1c1917;--pl-bg:#0c0a09;
  --pl-text:#f5f5f4;--pl-text-2:#d6d3d1;--pl-muted:#a8a29e;--pl-grip:#a8a29e;
  --pl-border:#292524;--pl-border-soft:#292524;
  --pl-tab-bg:linear-gradient(180deg,#292524,#1c1917);--pl-mark-back:#78716c;--pl-mark-stroke:rgba(245,245,244,.45);
  --pl-mark-front:#f5f5f4;--pl-mark-line:#d6d3d1;--pl-mark-title:#44403c}
.pl-bar{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin:8px 0;
  width:fit-content;max-width:100%;flex:none}
.pl-pill{display:inline-flex;align-items:center;justify-content:center;flex:none;
  height:26px;border:1px solid var(--pl-border);background:var(--pl-surface);
  color:var(--pl-accent-dark);border-radius:999px;padding:0 10px;font-size:12px;
  font-weight:700;cursor:pointer;line-height:1;white-space:nowrap}
.pl-pill:hover{background:rgba(249,115,22,.10)}
:host-context([data-pl-theme="dark"]) .pl-pill:hover{background:rgba(249,115,22,.14)}
.pl-pill[disabled]{opacity:.55;cursor:default}
.pl-pill.pl-on{background:var(--pl-accent);color:#fff;border-color:var(--pl-accent)}
.pl-tr{border-left:3px solid var(--pl-accent);background:#fff7ed;
  border-radius:0 8px 8px 0;padding:7px 11px;margin:8px 0;font-size:14px;line-height:1.65;
  white-space:pre-wrap;overflow-wrap:anywhere;max-width:100%;color:var(--pl-text)}
:host-context([data-pl-theme="dark"]) .pl-tr{background:#292524;color:#f5f5f4}
.pl-tr .pl-tr-text{color:var(--pl-text)}
:host-context([data-pl-theme="dark"]) .pl-tr .pl-tr-text{color:#f5f5f4}
/* Title vs body/comment must be tellable apart at a glance:
   title = big bold text, orange bar, light orange tint, filled chip;
   body/comment = normal text in a neutral bordered box, outline chip,
   pushed down with clear top margin. */
.pl-tr-title{background:rgba(249,115,22,.08);border-left:4px solid var(--pl-accent);
  padding:8px 12px;margin:6px 0 10px}
:host-context([data-pl-theme="dark"]) .pl-tr-title{background:rgba(249,115,22,.14)}
.pl-tr-title .pl-tr-text{font-size:17px;font-weight:700;line-height:1.45}
.pl-tr-body,.pl-tr-comment{background:var(--pl-surface);border:1px solid var(--pl-border-soft);
  border-left:3px solid var(--pl-muted);border-radius:8px;
  padding:9px 12px;margin:14px 0 8px}
:host-context([data-pl-theme="dark"]) .pl-tr-body,
:host-context([data-pl-theme="dark"]) .pl-tr-comment{background:#1c1917}
.pl-tr-body .pl-tr-text,.pl-tr-comment .pl-tr-text{font-size:15px;font-weight:400;line-height:1.65}
.pl-tr .pl-lbl{display:block;width:fit-content;font-size:10px;font-weight:700;line-height:1.5;
  letter-spacing:.06em;margin-bottom:5px;padding:1px 8px;border-radius:999px;
  color:var(--pl-muted);border:1px solid var(--pl-border);background:transparent}
.pl-tr-title .pl-lbl{color:#fff;background:var(--pl-accent);border-color:var(--pl-accent)}
.pl-tr.pl-err{border-color:#ea580c;color:#ea580c;background:rgba(249,115,22,.07)}
.pl-hide{display:none!important}
.pl-toast{position:fixed;left:50%;bottom:32px;transform:translate(-50%,12px);opacity:0;
  transition:opacity 180ms ease,transform 180ms ease;z-index:2147483646;
  background:rgba(15,20,25,.92);color:#fff;padding:10px 16px;border-radius:10px;
  box-shadow:0 8px 24px rgba(0,0,0,.35);max-width:min(88vw,520px);pointer-events:none;
  font-size:13.5px;line-height:1.45;overflow-wrap:anywhere}
.pl-toast.pl-show{opacity:1;transform:translate(-50%,0)}
.pl-toast.pl-success{background:#f97316;border:1.5px solid rgba(255,255,255,.55);font-weight:600}
/* Floating collection collection panel */
#pl-panel{box-sizing:border-box;position:fixed;top:12px;right:12px;
  width:min(320px,calc(100vw - 24px));max-width:calc(100vw - 16px);
  height:min(88vh,calc(100vh - 24px));max-height:calc(100vh - 24px);display:flex;flex-direction:column;overflow:hidden;z-index:2147483646;
  background:var(--pl-surface);color:var(--pl-text);border:1px solid var(--pl-border);
  border-radius:14px;box-shadow:0 10px 28px rgba(0,0,0,.22),0 2px 6px rgba(0,0,0,.08);
  font-size:13px;transition:width .18s ease,height .18s ease,left .18s ease,top .18s ease,opacity .18s ease}
@media (min-width:1600px){#pl-panel{right:24px}}
#pl-panel.pl-dragging,#pl-panel.pl-resizing{transition:none;opacity:.96;
  box-shadow:0 16px 36px rgba(0,0,0,.32),0 2px 6px rgba(0,0,0,.12)}
#pl-panel .pl-pn-head{display:flex;align-items:center;gap:6px;padding:7px 10px 6px;
  border-bottom:1px solid var(--pl-border-soft);flex:none;
  background:linear-gradient(180deg,rgba(249,115,22,.06),rgba(249,115,22,0));
  cursor:grab;user-select:none;touch-action:none}
:host-context([data-pl-theme="dark"]) #pl-panel .pl-pn-head{
  background:linear-gradient(180deg,rgba(249,115,22,.08),rgba(249,115,22,0))}
#pl-panel .pl-pn-head:active,#pl-panel.pl-dragging .pl-pn-head{cursor:grabbing}
.pl-pn-grip{font-size:10px;color:var(--pl-grip);letter-spacing:-1px;flex:none}
#pl-panel .pl-pn-title{flex:1;min-width:0;font-size:11px;font-weight:700;color:var(--pl-muted);
  letter-spacing:.02em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pl-pn-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;flex:none;
  padding:0;border:none;border-radius:6px;background:rgba(249,115,22,.10);color:var(--pl-accent-dark);
  font-size:14px;font-weight:800;line-height:1;cursor:pointer;flex:none;font-family:inherit;
  transition:background .12s,color .12s}
.pl-pn-icon-btn:hover{background:rgba(249,115,22,.14);color:var(--pl-accent-dark)}
:host-context([data-pl-theme="dark"]) .pl-pn-icon-btn{background:rgba(249,115,22,.14)}
:host-context([data-pl-theme="dark"]) .pl-pn-icon-btn:hover{background:rgba(249,115,22,.22)}
.pl-pn-panes{flex:1;overflow-y:auto;padding:10px 12px;min-height:0;scrollbar-width:thin}
.pl-pn-panes::-webkit-scrollbar{width:5px}
.pl-pn-panes::-webkit-scrollbar-thumb{background:rgba(0,0,0,.2);border-radius:2px}
.pl-pn-view{display:none}
.pl-pn-view.pl-on{display:block}
.pl-pn-foot{display:flex;gap:7px;padding:10px 12px;border-top:1px solid var(--pl-border-soft);
  background:var(--pl-surface);flex:none}
/* Collection list rows */
.pl-pn-list{margin:0 -12px;padding:2px 0}
.pl-pn-row-item{padding:0 12px;cursor:pointer;user-select:none;transition:background .12s}
.pl-pn-row-item:hover{background:rgba(249,115,22,.10)}
:host-context([data-pl-theme="dark"]) .pl-pn-row-item:hover{background:rgba(249,115,22,.12)}
.pl-pn-row-item.pl-expanded{background:rgba(249,115,22,.14);
  box-shadow:inset 0 0 0 1.5px var(--pl-accent);border-radius:6px}
.pl-pn-row-line{display:flex;align-items:center;gap:6px;height:24px;font-size:12px}
.pl-pn-rank{width:14px;text-align:center;color:var(--pl-muted);font-variant-numeric:tabular-nums;
  font-size:11px;font-weight:600;flex:none}
.pl-pn-row-item .pl-who{flex:0 0 auto;max-width:104px;white-space:nowrap;overflow:hidden;
  text-overflow:ellipsis;color:var(--pl-text);font-weight:500;font-size:12px}
.pl-pn-row-item .pl-sum{flex:1;min-width:0;white-space:nowrap;overflow:hidden;
  text-overflow:ellipsis;color:var(--pl-text-2);font-size:11.5px}
.pl-pn-row-item .pl-ops{display:flex;gap:2px;flex:none}
.pl-pn-row-item .pl-ops button{display:inline-flex;align-items:center;justify-content:center;
  border:none;background:none;border-radius:6px;width:20px;height:20px;
  font-size:11px;cursor:pointer;color:var(--pl-muted);padding:0;font-family:inherit;line-height:1}
.pl-pn-row-item .pl-ops button:hover{background:rgba(249,115,22,.14);color:var(--pl-accent-dark)}
.pl-pn-full{font-size:12px;line-height:1.6;margin:2px 0 8px 20px;white-space:pre-wrap;overflow-wrap:anywhere}
.pl-pn-sec{margin:10px 0 5px;font-size:11.5px;font-weight:700;color:var(--pl-text-2)}
.pl-pn-sec:first-child{margin-top:0}
.pl-pn-panes textarea,.pl-pn-panes input,.pl-pn-panes select{display:block;width:100%;
  max-width:100%;height:auto;min-height:0;box-sizing:border-box;
  border:1px solid var(--pl-border);border-radius:8px;padding:7px 9px;font-size:12.5px;
  background:var(--pl-bg);color:var(--pl-text);font-family:inherit;margin:4px 0}
.pl-pn-panes textarea{resize:vertical}
.pl-pn-panes select{appearance:auto}
.pl-pn-selrow{display:flex;gap:7px}
.pl-pn-selrow select{flex:1;min-width:0}
details.pl-pn-edit{margin-top:10px;border:1px solid var(--pl-border);border-radius:10px;padding:8px 10px}
details.pl-pn-edit summary{cursor:pointer;font-size:12px;font-weight:700}
/* Resize handles */
.pl-resize-r{position:absolute;top:0;right:0;width:12px;height:100%;cursor:ew-resize;touch-action:none;z-index:3}
.pl-resize-r::before{content:"";position:absolute;top:50%;right:3px;width:3px;height:28px;
  border-radius:999px;background:rgba(0,0,0,.22);transform:translateY(-50%);transition:background .12s}
.pl-resize-b{position:absolute;bottom:0;left:0;width:100%;height:12px;cursor:ns-resize;touch-action:none;z-index:3}
.pl-resize-b::before{content:"";position:absolute;left:50%;bottom:3px;width:28px;height:3px;
  border-radius:999px;background:rgba(0,0,0,.22);transform:translateX(-50%);transition:background .12s}
#pl-panel:hover .pl-resize-r::before,#pl-panel:hover .pl-resize-b::before{
  background:rgba(249,115,22,.35)}
/* Edge-tucked panel: 34px strip, click to restore */
#pl-panel.pl-edge-hidden{box-shadow:0 8px 18px rgba(0,0,0,.24);cursor:pointer}
#pl-panel.pl-edge-hidden[data-edge="left"],#pl-panel.pl-edge-hidden[data-edge="right"]{width:56px!important;border-radius:50%}
#pl-panel.pl-edge-hidden[data-edge="top"],#pl-panel.pl-edge-hidden[data-edge="bottom"]{height:56px!important;border-radius:50%}
#pl-panel.pl-edge-hidden .pl-pn-head{border-bottom-color:transparent}
#pl-panel.pl-edge-hidden .pl-pn-title,#pl-panel.pl-edge-hidden .pl-pn-icon-btn,
#pl-panel.pl-edge-hidden .pl-pn-panes,
#pl-panel.pl-edge-hidden .pl-pn-foot,#pl-panel.pl-edge-hidden .pl-resize-r,
#pl-panel.pl-edge-hidden .pl-resize-b{pointer-events:none;visibility:hidden}
/* Collapsed floating round button (design A): 56px circle, orange
   ring, stacked-cards icon, count badge, no text. Draggable, snaps to
   nearest left/right edge resting 12px from it. Click opens the
   target-language menu; long-press / right-click opens the panel. */
#pl-panel-tab{all:unset;box-sizing:border-box;position:fixed;top:38%;right:12px;
  width:56px;height:56px;border-radius:50%;z-index:2147483647;display:flex;
  align-items:center;justify-content:center;pointer-events:auto;opacity:1;visibility:visible;
  background:var(--pl-tab-bg);color:var(--pl-muted);border:none;padding:0;
  font-family:"Avenir Next","PingFang SC","Microsoft YaHei",system-ui,sans-serif;
  cursor:grab;touch-action:none;user-select:none;
  box-shadow:0 10px 24px rgba(0,0,0,.22),0 2px 6px rgba(0,0,0,.14),inset 0 0 0 2px var(--pl-accent);
  transition:transform .15s ease,box-shadow .15s ease,left .18s ease,right .18s ease,top .18s ease}
#pl-panel-tab:hover{transform:scale(1.06);
  box-shadow:0 14px 30px rgba(0,0,0,.26),0 3px 8px rgba(0,0,0,.16),inset 0 0 0 2px var(--pl-accent)}
#pl-panel-tab.pl-dragging{transition:none;cursor:grabbing;transform:scale(1.06);
  box-shadow:0 16px 36px rgba(0,0,0,.32),0 4px 10px rgba(0,0,0,.18),inset 0 0 0 2px var(--pl-accent)}
#pl-panel-tab .pl-tab-mark{display:block;text-align:center;line-height:0;flex:none;pointer-events:none}
#pl-panel-tab .pl-tab-mark svg{display:block}
#pl-panel-tab .pl-tab-badge{position:absolute;top:-5px;right:-5px;display:inline-flex;
  align-items:center;justify-content:center;min-width:19px;height:19px;border-radius:999px;
  padding:0 5px;background:var(--pl-accent);color:#fff;font-size:11px;font-weight:700;
  letter-spacing:0;line-height:1;border:2px solid var(--pl-surface);
  box-shadow:0 2px 6px rgba(0,0,0,.3);pointer-events:none}
.pl-langmenu{position:fixed;z-index:2147483647;width:212px;max-width:calc(100vw - 24px);
  max-height:calc(100vh - 24px);overflow-y:auto;background:var(--pl-surface);
  color:var(--pl-text);border:1px solid var(--pl-border);border-radius:14px;
  box-shadow:0 16px 40px rgba(0,0,0,.28);padding:6px;pointer-events:auto}
.pl-langmenu .pl-lang-title{font-size:11px;font-weight:800;color:var(--pl-accent-dark);
  padding:6px 9px 5px;letter-spacing:.04em}
.pl-langmenu button{display:flex;align-items:center;gap:8px;width:100%;box-sizing:border-box;
  border:none;background:none;cursor:pointer;font-family:inherit;text-align:left;
  font-size:13px;color:var(--pl-text);padding:8px 9px;border-radius:9px;line-height:1.25}
.pl-langmenu button:hover,.pl-langmenu button:focus-visible{background:rgba(249,115,22,.12);outline:none}
.pl-langmenu button .pl-lang-check{flex:none;width:16px;color:var(--pl-accent);font-weight:900}
.pl-langmenu button .pl-lang-name{flex:1;font-weight:600}
.pl-langmenu button.pl-on .pl-lang-name{font-weight:800}
.pl-langmenu button .pl-lang-code{flex:none;font-size:10.5px;color:var(--pl-muted)}
.pl-pn-row{display:flex;gap:7px;margin-top:9px;flex-wrap:wrap}
.pl-btn{display:inline-flex;align-items:center;justify-content:center;flex:1;
  min-height:34px;border-radius:8px;padding:8px 6px;font-weight:700;cursor:pointer;
  font-size:12.5px;line-height:1.2;white-space:nowrap;border:1px solid var(--pl-border);
  background:var(--pl-surface);color:var(--pl-text);font-family:inherit}
.pl-btn:hover{background:rgba(249,115,22,.08)}
.pl-btn.pl-primary{background:var(--pl-accent);border-color:var(--pl-accent);color:#fff}
.pl-btn.pl-primary:hover{background:var(--pl-accent-dark)}
.pl-btn[disabled]{opacity:.55;cursor:default}
#pl-preview{width:100%;max-width:100%;height:auto;border-radius:10px;border:1px solid var(--pl-border);margin-top:9px}
.pl-pn-note{font-size:11px;color:var(--pl-muted);line-height:1.55;margin-top:8px}
.pl-empty{font-size:12px;color:var(--pl-muted);line-height:1.6;padding:4px 12px}
.pl-pn-list{max-height:300px;overflow-y:auto;scrollbar-width:thin}
.pl-pn-list::-webkit-scrollbar{width:5px}
.pl-pn-list::-webkit-scrollbar-thumb{background:rgba(0,0,0,.2);border-radius:2px}
.pl-pn-row-item .pl-score{font-variant-numeric:tabular-nums;font-size:10px;color:var(--pl-muted);flex:none}
.pl-tr .pl-relink{display:inline-block;margin-top:4px;background:none;border:none;padding:0;
  font-size:11px;font-weight:700;color:var(--pl-accent);cursor:pointer;font-family:inherit}
.pl-tr .pl-relink:hover{text-decoration:underline}
/* Selection toolbar + translation popover */
.pl-selbar{position:fixed;z-index:2147483646;display:flex;gap:2px;background:var(--pl-surface);
  border:1px solid var(--pl-border);border-radius:999px;padding:3px;
  box-shadow:0 10px 28px rgba(0,0,0,.22),0 2px 6px rgba(0,0,0,.08)}
.pl-selbar button{display:inline-flex;align-items:center;height:26px;border:none;background:none;
  color:var(--pl-accent-dark);border-radius:999px;padding:0 11px;font-size:12px;
  font-weight:700;cursor:pointer;font-family:inherit;line-height:1;white-space:nowrap}
.pl-selbar button:hover{background:rgba(249,115,22,.10)}
:host-context([data-pl-theme="dark"]) .pl-selbar button:hover{background:rgba(249,115,22,.14)}
.pl-selpop{position:fixed;z-index:2147483646;width:min(300px,88vw);max-width:88vw;background:var(--pl-surface);
  color:var(--pl-text);border:1px solid var(--pl-border);border-radius:12px;padding:10px 12px;
  box-shadow:0 10px 28px rgba(0,0,0,.22),0 2px 6px rgba(0,0,0,.08);
  font-size:13px;line-height:1.65;white-space:pre-wrap;overflow-wrap:anywhere}
.pl-selpop .pl-lbl{display:block;font-size:10px;font-weight:700;color:var(--pl-accent);
  letter-spacing:.06em;margin-bottom:3px}
.pl-selpop .pl-relink{display:inline-block;margin-top:5px;background:none;border:none;padding:0;
  font-size:11px;font-weight:700;color:var(--pl-accent);cursor:pointer;font-family:inherit}
/* Language-pack download card (inside translation box / panel) */
.pl-tr.pl-dlcard{white-space:normal;padding:8px 12px;margin:8px 0}
.pl-dlcard .pl-lbl{margin-bottom:3px}
.pl-dlcard .pl-dl-title{font-weight:800;font-size:13.5px;color:var(--pl-text)}
.pl-dlcard .pl-dl-desc{font-size:12px;line-height:1.55;color:var(--pl-muted);margin-top:3px}
.pl-dlcard .pl-dl-row{display:flex;gap:7px;margin-top:9px;flex-wrap:wrap}
.pl-dlcard .pl-dl-row .pl-btn{flex:0 1 auto;padding:5px 12px;font-size:12px}
.pl-dl-frame{display:block;width:100%;height:308px;border:1px solid var(--pl-border);
  border-radius:12px;margin-top:9px;background:var(--pl-bg)}
.pl-set-dlslot:empty{display:none}
/* Panel tab bar: Translate | Collection | Settings, orange underline */
.pl-pn-tabs{display:flex;flex:none;border-bottom:1px solid var(--pl-border-soft);
  background:var(--pl-surface);padding:0 6px}
.pl-pn-tabs button{flex:1;position:relative;border:none;background:none;cursor:pointer;
  font-family:inherit;font-size:12.5px;font-weight:600;color:var(--pl-muted);
  padding:9px 2px 8px;line-height:1.2;white-space:nowrap}
.pl-pn-tabs button:hover{color:var(--pl-accent-dark)}
.pl-pn-tabs button.pl-on{color:var(--pl-text);font-weight:800}
.pl-pn-tabs button.pl-on::after{content:"";position:absolute;left:12px;right:12px;bottom:-1px;
  height:3px;border-radius:2px;background:var(--pl-accent)}
/* Translate tab: Translate page + mode switch + detected/status lines */
.pl-translate-top .pl-btn{width:100%;padding:11px 6px;font-size:13.5px}
.pl-translate-mode{margin-top:8px}
.pl-pn-status{font-size:11.5px;color:var(--pl-text-2);line-height:1.6;margin-top:9px;
  background:#fff7ed;border:1px solid rgba(249,115,22,.35);border-radius:8px;padding:7px 9px;
  overflow-wrap:anywhere}
:host-context([data-pl-theme="dark"]) .pl-pn-status{background:#292524}
.pl-pn-status:empty{display:none}
.pl-pn-summary{font-size:11px;color:var(--pl-muted);margin-top:7px;text-align:center;
  font-variant-numeric:tabular-nums}
.pl-pn-progress{display:none;gap:7px;margin-top:7px;align-items:center}
.pl-pn-progress.pl-on{display:flex}
.pl-pn-progress .pl-pn-bar{flex:1;height:7px;border-radius:999px;background:var(--pl-border-soft);overflow:hidden}
.pl-pn-progress .pl-pn-bar i{display:block;height:100%;width:0;background:var(--pl-accent);
  border-radius:999px;transition:width .2s}
.pl-pn-progress .pl-pn-count{font-size:11.5px;font-weight:700;color:var(--pl-muted);
  font-variant-numeric:tabular-nums;flex:none}
.pl-pn-progress .pl-btn{flex:none;width:auto;padding:5px 12px;font-size:12px}
.pl-pn-icon-btn.pl-on{background:var(--pl-accent);color:#fff}
:host-context([data-pl-theme="dark"]) .pl-pn-icon-btn.pl-on{background:var(--pl-accent);color:#ffffff}
/* Panel settings view */
.pl-set-field{margin:9px 0}
.pl-set-field>span{display:block;font-size:11px;font-weight:700;color:var(--pl-muted);margin-bottom:4px}
.pl-seg{display:flex;border:1px solid var(--pl-border);border-radius:999px;padding:3px;background:var(--pl-bg)}
.pl-seg button{display:inline-flex;align-items:center;justify-content:center;flex:1;
  min-height:28px;border:none;background:none;color:var(--pl-muted);border-radius:999px;
  padding:5px 2px;font-size:12px;line-height:1.2;cursor:pointer;font-family:inherit;white-space:nowrap}
.pl-seg button.pl-on{background:var(--pl-accent);color:#fff;font-weight:700}
.pl-set-row{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px 0}
.pl-set-row .pl-set-t{font-size:12.5px;font-weight:600;color:var(--pl-text)}
.pl-set-row .pl-set-d{font-size:10.5px;color:var(--pl-muted);margin-top:2px;line-height:1.45}
.pl-switch{position:relative;width:38px;height:22px;flex:none;display:inline-block}
.pl-switch input{position:absolute;opacity:0;width:0;height:0;margin:0;padding:0;min-height:0}
.pl-switch i{position:absolute;inset:0;border-radius:999px;background:var(--pl-bg);
  border:1px solid var(--pl-border);cursor:pointer;transition:.15s}
.pl-switch i::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;
  border-radius:50%;background:var(--pl-muted);transition:.15s}
.pl-switch input:checked + i{background:var(--pl-accent);border-color:var(--pl-accent)}
.pl-switch input:checked + i::after{left:18px;background:#fff}
.pl-set-status{font-size:11.5px;color:var(--pl-muted);margin-top:6px;line-height:1.5;min-height:16px}
.pl-set-status.pl-ok{color:#ea580c}
.pl-set-status.pl-err{color:#ea580c}
.pl-dl-float{position:fixed;right:84px;bottom:20px;width:min(392px,calc(100vw - 116px));z-index:2147483000}
.pl-top-progress{position:fixed;top:12px;left:50%;transform:translate(-50%,-8px);
  display:flex;align-items:center;gap:10px;min-width:min(340px,calc(100vw - 32px));
  background:var(--pl-surface,#fff);color:var(--pl-text,#1c1917);
  border:1px solid var(--pl-border,rgba(0,0,0,.18));border-radius:999px;
  box-shadow:0 10px 28px rgba(0,0,0,.22);padding:8px 14px;pointer-events:none;
  z-index:2147483001;opacity:0;transition:opacity .18s,transform .18s;
  --pl-accent:#f97316;--pl-surface:#ffffff;--pl-text:#1c1917;--pl-border:rgba(0,0,0,.18);
  --pl-border-soft:rgba(0,0,0,.14);--pl-muted:#6b7280;
  font-family:"Avenir Next","PingFang SC","Microsoft YaHei",system-ui,sans-serif;font-size:12.5px;font-weight:700}
:host-context([data-pl-theme="dark"]) .pl-top-progress{--pl-surface:#1c1917;--pl-text:#f5f5f4;
  --pl-border:rgba(255,255,255,.22);--pl-border-soft:rgba(255,255,255,.16);--pl-muted:#a8a29e}
.pl-top-progress.pl-on{opacity:1;transform:translate(-50%,0)}
.pl-top-progress .pl-tp-track{flex:1;height:7px;border-radius:999px;
  background:var(--pl-border-soft);overflow:hidden}
.pl-top-progress .pl-tp-track i{display:block;height:100%;width:0;background:var(--pl-accent);
  border-radius:999px;transition:width .25s}
.pl-top-progress .pl-tp-label{white-space:nowrap}
.pl-consent{position:fixed;right:84px;bottom:20px;width:min(392px,calc(100vw - 116px));
  background:var(--pl-surface);border:1px solid var(--pl-border);border-radius:16px;
  box-shadow:0 18px 48px rgba(0,0,0,.28);padding:20px 22px;pointer-events:auto;z-index:10}
.pl-consent h2{margin:0 0 8px;font-size:17px;line-height:1.3;color:var(--pl-text)}
.pl-consent p{margin:0 0 10px;font-size:13px;line-height:1.6;color:var(--pl-text-2)}
.pl-consent ul{margin:0 0 14px;padding-left:18px}
.pl-consent li{font-size:13px;line-height:1.6;color:var(--pl-text-2);margin-bottom:7px}
.pl-consent .pl-consent-row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.pl-consent .pl-consent-agree{background:var(--pl-accent);color:#fff;border:1px solid var(--pl-accent);
  border-radius:999px;padding:10px 18px;font-size:13.5px;font-weight:700;cursor:pointer}
.pl-consent .pl-consent-agree:hover{background:var(--pl-accent-dark)}
.pl-consent .pl-consent-decline{background:transparent;color:var(--pl-text-2);
  border:1px solid var(--pl-border);border-radius:999px;padding:10px 16px;font-size:13.5px;cursor:pointer}
.pl-consent a{color:var(--pl-accent-dark);font-size:12.5px}
@media (max-width:640px){.pl-consent{right:16px;bottom:88px;width:calc(100vw - 32px)}}
`;

/* ---------- Shadow DOM isolation ----------
   Every piece of injected UI lives in a shadow root: panel + edge tab +
   toast + selection UI in one fixed overlay host, each in-page bar /
   translation box in its own host next to the original text. Host
   elements carry only minimal inline styles (all:initial + position /
   display / fit-content), so Reddit CSS cannot restyle our internals
   and our CSS cannot leak into the page. */
function shadowHost(inline) {
  const host = document.createElement('div');
  host.className = 'pl-host';
  const dark = document.documentElement.dataset.plTheme === 'dark';
  host.style.cssText = 'all:initial;display:block;color:' +
    (dark ? '#f5f5f4' : '#1c1917') + ';' + (inline || '');
  /* Our UI must never trigger card navigation: preventDefault in the
     capture phase (kills anchor activation even if a host ever ends up
     inside a link, without blocking our own button handlers), and
     stopPropagation on the way up so card click handlers never fire. */
  host.addEventListener('click', (e) => {
    // Only cancel anchor activation (never checkbox/select defaults).
    const path = e.composedPath ? e.composedPath() : [];
    const hostIdx = path.indexOf(host);
    if (path.slice(hostIdx + 1).some((n) => n.tagName === 'A' && n.href)) {
      e.preventDefault();
    }
  }, true);
  host.addEventListener('click', (e) => e.stopPropagation());
  for (const type of ['mousedown', 'pointerdown', 'mouseup', 'pointerup',
    'auxclick', 'dblclick', 'keydown', 'keyup']) {
    host.addEventListener(type, (e) => e.stopPropagation());
  }
  const root = host.attachShadow({ mode: 'open' });
  const st = document.createElement('style');
  st.textContent = PL_CSS;
  root.appendChild(st);
  return { host, root };
}
/* Card navigation guard, capture phase at window — the earliest point
   in the event path. Reddit's card handler can run in the capture phase
   on the card/shadow article and, seeing our retargeted host div (not a
   button), treat the click as a card click and navigate to the detail
   page before our host-level bubble stopPropagation ever runs. So for
   clicks on in-page UI (bar / translation box / retranslate / inline
   download card — hosts tagged data-pl-item; the fixed overlay panel,
   edge button and consent card are NOT tagged and pass through):
   swallow the original click entirely (no anchor activation, no card
   handler in either phase), then re-dispatch it on the actual button
   so Copy/Translate/Collect/hide/retranslate still work. The re-click
   runs synchronously inside the real click, so transient user
   activation (language-pack download gesture) is preserved. Clicks on
   non-button parts (translation text) are simply swallowed — selecting
   text still works, it starts on pointerdown which we don't block. */
let plReclicking = false;
function plInPageHost(e) {
  const path = e.composedPath ? e.composedPath() : [];
  return path.some((n) => n?.classList?.contains?.('pl-host') &&
    n.dataset?.plItem) ? path : null;
}
addEventListener('click', (e) => {
  if (plReclicking) return;
  const path = plInPageHost(e);
  if (!path) return;
  e.preventDefault();
  e.stopPropagation();
  const target = path.find((n) => n?.tagName === 'BUTTON' ||
    (n?.tagName === 'A' && n.classList?.contains('pl-relink')));
  if (target && !target.disabled) {
    // Not target.click(): HTMLElement.click() is a no-op while a click
    // on that element is already being dispatched (click-in-progress).
    plReclicking = true;
    try {
      // composed:false keeps the re-click inside our shadow root, so
      // it never re-enters the card's capture/bubble handlers.
      target.dispatchEvent(new MouseEvent('click',
        { bubbles: true, composed: false, cancelable: true, view: window }));
    } finally { plReclicking = false; }
  }
}, true);
/* Middle-click / ctrl-click on our UI must not open the wrapping card
   link in a new tab; pointerup/mouseup card handlers likewise. */
for (const type of ['auxclick', 'pointerup', 'mouseup']) {
  addEventListener(type, (e) => {
    if (!plInPageHost(e)) return;
    if (type === 'auxclick') e.preventDefault();
    e.stopPropagation();
  }, true);
}
let overlayRoot = null;
let overlayHost = null;
let panel = null;
let collectionTab = null;
function overlay() {
  if (overlayRoot && overlayHost && overlayHost.isConnected) return overlayRoot;
  const { host, root } = shadowHost(
    'position:fixed;inset:0;pointer-events:none;z-index:2147483647;');
  host.id = 'pl-overlay-host';
  (document.body || document.documentElement).appendChild(host);
  overlayRoot = root;
  overlayHost = host;
  // Re-home surviving UI nodes (panel state/listeners preserved) if the
  // host site removed our overlay host during an SPA re-render.
  if (panel) root.appendChild(panel);
  if (collectionTab) root.appendChild(collectionTab);
  if (typeof consentCard !== 'undefined' && consentCard) root.appendChild(consentCard);
  if (typeof topProgressEl !== 'undefined' && topProgressEl) root.appendChild(topProgressEl);
  return root;
}
/* The edge tab must never disappear: if Reddit's re-render removes our
   overlay host (or replaces <body>), put it back immediately with the
   panel/tab state intact. Called by a MutationObserver + interval. */
let lastEnsureAt = 0;
function ensureOverlay() {
  const now = Date.now();
  if (now - lastEnsureAt < 100) return;
  lastEnsureAt = now;
  const host = document.getElementById('pl-overlay-host');
  if (!host || !host.isConnected || host !== overlayHost) {
    overlayRoot = null; overlayHost = null;
    overlay();
  }
  // First run (not yet consented): the consent card shows directly on
  // page entry and comes back if Reddit's SPA removed our overlay host.
  if (consentChecked && !state.settings.dataConsent &&
      (!consentCard || !consentCard.isConnected)) showConsentCard();
  if (panel && !panel.isConnected) overlay().appendChild(panel);
  if (collectionTab && !collectionTab.isConnected) {
    overlay().appendChild(collectionTab);
  }
  if (state.panelMode !== 'expanded') updateEdgeTab();
  else if (panel && panel.style.display === 'none') {
    panel.style.display = 'flex'; // panel open but hidden: restore it
  }
}
/* Remove an inner UI element together with its shadow host (if any). */
function removeUI(el) { if (el) (el.plHost || el).remove(); }
/* True when a (possibly shadow-retargeted) event came from inside sel. */
function eventInside(e, sel) {
  const path = e.composedPath ? e.composedPath() : [e.target];
  return path.some((n) => n && n.nodeType === 1 && n.closest && n.closest(sel));
}

/* ---------- Helpers ---------- */
function toast(text, ms = 2600, success = false) {
  const root = overlay();
  root.querySelectorAll('.pl-toast').forEach((n) => n.remove());
  const t = document.createElement('div');
  t.className = 'pl-toast' + (success ? ' pl-success' : '');
  t.textContent = text;
  root.appendChild(t);
  requestAnimationFrame(() => t.classList.add('pl-show'));
  setTimeout(() => { t.classList.remove('pl-show'); setTimeout(() => t.remove(), 200); }, ms);
}

/* ---------- Top translation progress （翻译中 x/y) ----------
   Translation runs as a queue, so the page must SAY so: a fixed bar at
   the top counts every queued item (auto-translate + Translate page
   share one counter) and hides itself when the queue drains. */
let topProgressEl = null;
function renderTopProgress() {
  const pr = state.progress;
  if (!topProgressEl || !topProgressEl.isConnected) {
    topProgressEl = document.createElement('div');
    topProgressEl.className = 'pl-top-progress';
    topProgressEl.setAttribute('role', 'status');
    topProgressEl.innerHTML =
      '<span class="pl-tp-label"></span><span class="pl-tp-track"><i></i></span>';
    overlay().appendChild(topProgressEl);
  }
  const active = pr.total > 0 && pr.done < pr.total;
  topProgressEl.querySelector('.pl-tp-label').textContent =
    t('panel.translatingPage', { done: Math.min(pr.done, pr.total), total: pr.total });
  topProgressEl.querySelector('.pl-tp-track i').style.width =
    (pr.total ? Math.round(pr.done / pr.total * 100) : 0) + '%';
  topProgressEl.classList.toggle('pl-on', active || pr.total > 0);
  if (!active && pr.total > 0 && !pr.hideTimer) {
    pr.hideTimer = setTimeout(() => {
      pr.hideTimer = null; pr.total = 0; pr.done = 0;
      topProgressEl?.classList.remove('pl-on');
    }, 700);
  }
}
function progressAdd(n) {
  if (n <= 0) return;
  const pr = state.progress;
  if (pr.hideTimer) { clearTimeout(pr.hideTimer); pr.hideTimer = null; }
  if (pr.done >= pr.total) { pr.total = 0; pr.done = 0; }
  pr.total += n;
  renderTopProgress();
}
function progressDone() {
  state.progress.done++;
  renderTopProgress();
}
/* Bounded-concurrency pool: 3 at a time instead of strict sequence
   (kind enough to rate limits, ~3x faster on comment threads). */
async function runPool(items, worker, concurrency = 3) {
  let idx = 0;
  const lanes = Array.from(
    { length: Math.min(concurrency, items.length) }, async () => {
      while (idx < items.length) {
        const item = items[idx++];
        await worker(item);
      }
    });
  await Promise.all(lanes);
}

/* ---------- First-run data disclosure / consent ----------
   Chrome Web Store policy: data handling must be prominently disclosed
   in the extension UI and agreed to BEFORE any collection — including
   local-only processing. Until the user agrees, PostLingo is inactive:
   no scanning, no bars, no translation, no collection. Declining keeps
   it off; the edge circle reopens this card. */
let consentCard = null;
let consentChecked = false; // settings loaded; safe to auto-show the card
function hasConsent() { return state.settings.dataConsent === 'granted'; }
function browserLang() {
  try { return chrome.i18n?.getUILanguage?.() || navigator.language; }
  catch { return navigator.language; }
}
function hideConsentCard() { if (consentCard) { consentCard.remove(); consentCard = null; } }
function showConsentCard() {
  if (hasConsent() || consentCard?.isConnected) return;
  const root = overlay();
  const card = document.createElement('div');
  card.className = 'pl-consent';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', t('consent.title'));
  const h = document.createElement('h2'); h.textContent = t('consent.title');
  const intro = document.createElement('p'); intro.textContent = t('consent.intro');
  const ul = document.createElement('ul');
  for (const k of ['default', 'read', 'builtin', 'ownAi', 'local', 'noTrack']) {
    const li = document.createElement('li');
    li.textContent = t('consent.' + k);
    ul.appendChild(li);
  }
  const row = document.createElement('div'); row.className = 'pl-consent-row';
  const agree = document.createElement('button');
  agree.className = 'pl-consent-agree'; agree.textContent = t('consent.agree');
  agree.addEventListener('click', async () => {
    await saveSettings({ dataConsent: 'granted' });
    hideConsentCard();
    // Agreeing only dismisses the card and starts translating — it must
    // never open the panel (and never land on Settings).
    if (state.panelMode === 'expanded') collapseCollection();
    scan(); refreshCollectButtons(); updateEdgeTab();
    if (state.settings.autoTranslate) translatePage({ silent: true });
  });
  const decline = document.createElement('button');
  decline.className = 'pl-consent-decline'; decline.textContent = t('consent.decline');
  decline.addEventListener('click', async () => {
    await saveSettings({ dataConsent: 'declined' });
    hideConsentCard();
    toast(t('consent.declined'), 4200);
    updateEdgeTab();
  });
  const priv = document.createElement('a');
  priv.href = 'https://ppgs8903.github.io/postlingo/privacy.html';
  priv.target = '_blank'; priv.rel = 'noopener';
  priv.textContent = t('consent.privacy');
  row.append(agree, decline, priv);
  card.append(h, intro, ul, row);
  root.appendChild(card);
  consentCard = card;
}

function isVisible(el) {
  if (!el || !el.isConnected) return false;
  if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
  const cs = getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden') return false;
  return el.getClientRects().length > 0;
}

function extractText(el) {
  if (!el) return '';
  const clone = el.cloneNode(true);
  // Never extract hidden/obscured subtrees (collapsed, spoiler/NSFW blur,
  // aria-hidden, display:none decoys) even via a visible container.
  clone.querySelectorAll('script,style,.pl-host,.pl-bar,.pl-tr,button,' +
    '[hidden],[aria-hidden="true"],.blurred,.spoiler-blur,.nsfw-blur')
    .forEach((n) => n.remove());
  clone.querySelectorAll('[style*="display:none"],[style*="display: none"],' +
    '[style*="visibility:hidden"],[style*="visibility: hidden"],[style*="blur("]')
    .forEach((n) => n.remove());
  clone.querySelectorAll('a[href]').forEach((a) => {
    const href = a.getAttribute('href') || '';
    const label = a.textContent.trim();
    if (label && href && !href.startsWith('#')) a.textContent = `[${label}](${new URL(href, location.origin).href})`;
  });
  clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
  clone.querySelectorAll('p,div,li,blockquote,pre,h1,h2,h3,h4').forEach((n) => n.append('\n\n'));
  return clone.textContent.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function absPermalink(p) {
  if (!p) return location.href.split('#')[0];
  try { return new URL(p, location.origin).href; } catch { return p; }
}

async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast(okMsg || t('copy.copied'), 2600, true);
}

/* AI call via background port. onDelta streams; returns full text.
   The returned promise has .cancel(). */
function aiCall(task, payload, onDelta, onStatus) {
  const port = chrome.runtime.connect({ name: 'postlingo-ai' });
  const id = ++state.seq;
  let settled = false;
  const promise = new Promise((resolve, reject) => {
    port.onMessage.addListener((msg) => {
      if (msg.id !== id) return;
      if (msg.type === 'delta' && onDelta) onDelta(msg.delta);
      else if (msg.type === 'status' && onStatus) onStatus(msg.text);
      else if (msg.type === 'done') { settled = true; port.disconnect(); resolve({ text: msg.text, engineUsed: msg.engineUsed || 'own', sourceLanguage: msg.sourceLanguage || '' }); }
      else if (msg.type === 'cancelled') { settled = true; port.disconnect(); reject(Object.assign(new Error(t('errors.cancelled')), { code: 'cancelled' })); }
      else if (msg.type === 'error') {
        settled = true; port.disconnect();
        reject(Object.assign(new Error(msg.error), {
          code: msg.code || '', sourceLanguage: msg.sourceLanguage || '',
          targetLanguage: msg.targetLanguage || '', hasOwnAI: !!msg.hasOwnAI,
        }));
      }
    });
    port.onDisconnect.addListener(() => {
      if (!settled) reject(new Error(t('translation.disconnected')));
    });
    port.postMessage({ type: 'ai', id, task, payload });
  });
  promise.cancel = () => { try { port.postMessage({ type: 'cancel' }); } catch { /* noop */ } };
  return promise;
}


/* ---------- Generic extraction fallback ----------
   If the shreddit-* custom elements are absent (layout change, new
   surface), fall back to plain visible DOM: h1 title, text-body/.md
   blocks, common comment containers. Visible text only — hidden or
   collapsed bodies are never extracted, and no API is ever called. */
function genericAuthor(root) {
  const a = root.querySelector?.('a[href*="/user/"],a[href*="/u/"]');
  if (a) {
    const m = (a.getAttribute('href') || '').match(/\/(?:user|u)\/([^/?#]+)/);
    if (m) return decodeURIComponent(m[1]);
    const tx = a.textContent.trim().replace(/^u\//, '');
    if (tx) return tx;
  }
  const m = (root.textContent || '').slice(0, 300).match(/\bu\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : '';
}
function genericBody(root, kind, mdOnly) {
  if (!root?.querySelectorAll) return null;
  const sels = kind === 'post'
    ? ['[id$="-post-rtjson-content"]', '[slot="text-body"] .md', '[slot="text-body"]',
       '[data-testid*="post-content"]', '[class*="post-content"]', '.md']
    : ['[id$="-comment-rtjson-content"]', '[slot="comment"] .md', '[slot="comment"]',
       '[data-testid*="comment-content"]', '[class*="comment-content"]', '.md'];
  for (const sel of sels) {
    for (const el of root.querySelectorAll(sel)) {
      if (!isVisible(el) || el.closest('.pl-host,nav,header,footer,aside,form')) continue;
      const oc = el.closest('shreddit-comment');
      if (/^shreddit-comment$/i.test(root.tagName) ? oc !== root : !!oc) continue;
      if (kind === 'post' && el.querySelector('h1')) continue;
      const text = extractText(el);
      if (text.length >= 2) return el;
    }
  }
  if (mdOnly) return null;
  // Plain paragraphs: use their shared parent when siblings, else the <p>.
  const ps = [...root.querySelectorAll('p')].filter((el) =>
    isVisible(el) && !el.closest('.pl-host,nav,header,footer,aside,form,button') &&
    extractText(el).length >= 20);
  if (!ps.length) return null;
  const parent = ps[0].parentElement;
  if (parent && parent !== root && ps.filter((el) => el.parentElement === parent).length > 1 &&
      !parent.querySelector('h1')) return parent;
  return ps[0];
}
function discoverGeneric() {
  const out = [];
  const h1 = [...document.querySelectorAll('h1')].find((el) =>
    isVisible(el) && el.textContent.trim() &&
    !el.closest('.pl-host,nav,header,footer,aside'));
  let postBody = null;
  if (h1) {
    let container = h1.closest('article,main,[data-testid*="post"],section') || h1.parentElement;
    for (let i = 0; i < 6 && container && container !== document.body; i++) {
      postBody = genericBody(container, 'post');
      if (postBody && !postBody.contains(h1)) break;
      postBody = null;
      container = container.parentElement;
    }
    if (container && container !== document.body) {
      const sub = (location.pathname.match(/\/r\/([^/]+)/) || [])[1] || '';
      out.push({ el: container, kind: 'post', opts: {
        generic: true, titleEl: h1, bodyEl: postBody,
        data: { title: h1.textContent.trim(), author: genericAuthor(container),
          subreddit: sub, permalink: location.href.split('#')[0], score: '' },
      } });
    }
  }
  const candSel = '[data-testid="comment"],[data-testid*="comment"],.comment,' +
    '[class*="comment"],[slot="comment"]';
  const seenBodies = new Set();
  const comments = [];
  for (const el of document.querySelectorAll(candSel)) {
    if (!isVisible(el) || el.closest('.pl-host,nav,header,footer,aside,form')) continue;
    // Never re-discover content already covered by a shreddit element:
    // that was the duplicate-bar bug (post body found again as a
    // generic "comment" when no real comments had loaded yet).
    if (el.closest('shreddit-post,shreddit-comment')) continue;
    if (h1 && el.contains(h1)) continue;
    const bodyEl = el.matches('.md,[slot="comment"]') && extractText(el).length >= 2
      ? el : genericBody(el, 'comment');
    if (!bodyEl || bodyEl === postBody || seenBodies.has(bodyEl)) continue;
    if (postBody && postBody.contains(bodyEl)) continue;
    seenBodies.add(bodyEl);
    comments.push({ el, kind: 'comment', opts: {
      generic: true, bodyEl,
      data: { author: genericAuthor(el), permalink: '', score: '', depth: 0 },
    } });
  }
  if (!comments.length) {
    for (const el of document.querySelectorAll('.md')) {
      if (!isVisible(el) || el === postBody || seenBodies.has(el)) continue;
      if (el.closest('shreddit-post,shreddit-comment')) continue;
      if (postBody && postBody.contains(el)) continue;
      if (extractText(el).length < 2) continue;
      seenBodies.add(el);
      const wrap = el.closest('article,li,section,div') || el;
      comments.push({ el: wrap, kind: 'comment', opts: {
        generic: true, bodyEl: el,
        data: { author: genericAuthor(wrap), permalink: '', score: '', depth: 0 },
      } });
    }
  }
  return out.concat(comments);
}
/* Generic feed cards (no shreddit-post): article/card containers whose
   title links to a post permalink. One entry per permalink. */
function discoverGenericFeed() {
  const out = [];
  const seen = new Set();
  const links = document.querySelectorAll('a[href*="/comments/"]');
  for (const a of links) {
    const title = a.textContent.trim();
    if (title.length < 2 || !isVisible(a)) continue;
    if (a.closest('.pl-host,nav,header,footer,aside,shreddit-post,shreddit-comment')) continue;
    const href = a.getAttribute('href') || '';
    const key = href.split('#')[0].split('?')[0];
    if (seen.has(key)) continue;
    const card = a.closest('article,[data-testid*="post"],[class*="post"],li,section') || a.parentElement;
    if (!card || card === document.body || isAdElement(card)) continue;
    seen.add(key);
    const snippet = [...card.querySelectorAll('[slot="text-body"] .md,[slot="text-body"],.md')]
      .find((el) => isVisible(el) && extractText(el).length >= 2) || null;
    const sub = (href.match(/\/r\/([^/]+)\//) || [])[1] || '';
    out.push({ el: card, kind: 'post', opts: {
      generic: true, feed: true, titleEl: a,
      bodyEl: snippet && isVisible(snippet) ? snippet : null,
      data: { title, author: genericAuthor(card), subreddit: sub,
        permalink: href, score: '' },
    } });
  }
  return out;
}
function discoverWiki() {
  // Community wiki / text pages: each visible text block is an item.
  const out = [];
  const blocks = document.querySelectorAll(
    'main .md, [data-testid*="wiki"] .md, article .md, main p, article p');
  const seen = new Set();
  for (const el of blocks) {
    if (!isVisible(el) || el.closest('.pl-host,nav,header,footer,aside,form')) continue;
    if (isAdElement(el) || isObscured(el)) continue;
    const text = extractText(el);
    if (text.length < 40 || seen.has(el)) continue;
    if ([...seen].some((b) => b.contains(el))) continue;
    seen.add(el);
    out.push({ el, kind: 'post', opts: {
      generic: true, bodyEl: el,
      data: { title: '', author: '', subreddit:
        (location.pathname.match(/\/r\/([^/]+)/) || [])[1] || '',
        permalink: '', score: '' },
    } });
  }
  return out;
}
function discoverEntries() {
  if (isSkippedPath()) return [];
  const feed = isFeedPath();
  const postEls = [...document.querySelectorAll(Adapter.post)]
    .filter((el) => !isAdElement(el));
  const posts = postEls.map((el) => ({ el, kind: 'post',
    opts: { feed: feed || postEls.length > 1 } }));
  const comments = [...document.querySelectorAll(Adapter.comment)]
    .filter((el) => !isAdElement(el))
    .map((el) => ({ el, kind: 'comment', opts: {} }));
  if (posts.length && comments.length) return posts.concat(comments);
  if (posts.length) {
    // Mixed feed surfaces: most cards are shreddit-post, but some cards
    // render as plain article/card markup. Those must be discovered as
    // POSTS too (title + snippet) — previously they were only found as
    // generic "comments" (body only, no title) or missed entirely.
    const genericFeed = discoverGenericFeed().filter((e) =>
      !e.el.querySelector('shreddit-post') &&
      !postEls.some((p) => p.contains(e.el) || e.el.contains(p)));
    // Generic comments only OUTSIDE shreddit posts and outside the
    // generic feed cards (discoverGeneric enforces the former).
    const generic = discoverGeneric().filter((e) =>
      e.kind === 'comment' && !isAdElement(e.el) &&
      !genericFeed.some((f) => f.el.contains(e.el)));
    return posts.concat(genericFeed, generic);
  }
  if (comments.length) {
    const genericFeed = discoverGenericFeed();
    return genericFeed.concat(comments);
  }
  if (/\/wiki(\/|$)/.test(location.pathname)) {
    const wiki = discoverWiki();
    if (wiki.length) return wiki;
  }
  // No shreddit elements: mixed generic surfaces (search results,
  // profile overview, saved/upvoted, multireddit) = post cards +
  // comment cards outside those cards; detail page = post + comments.
  const genericFeed = discoverGenericFeed();
  const generic = discoverGeneric();
  const genericComments = generic.filter((e) => e.kind === 'comment' &&
    !isAdElement(e.el) && !genericFeed.some((f) => f.el.contains(e.el)));
  if (genericFeed.length) return genericFeed.concat(genericComments);
  return generic.filter((e) => !isAdElement(e.el));
}

/* ---------- Items & in-page insertion ---------- */
function registerItem(el, kind, opts = {}) {
  const data0 = opts.data ||
    (kind === 'post' ? Adapter.postData(el) : Adapter.commentData(el));
  const link0 = data0.permalink ? absPermalink(data0.permalink) : '';
  let item = state.byElement.get(el);
  // Virtualized feed RECYCLES elements: same node, different post now.
  // The old item (bar/translation/autoSeen) must not stick to new content.
  if (item && link0 && item.permalink && link0 !== item.permalink) {
    removeHostsFor(item);
    state.items.delete(item.id);
    state.byElement.delete(el);
    item = null;
  }
  if (!item && link0) {
    // Same content re-rendered as a new element (SPA/virtual list):
    // reuse the existing item instead of minting a second bar for it.
    // (No isConnected requirement: the old element is usually gone, and
    // requiring it minted a fresh item whose autoSeen reset was fine but
    // whose duplicate could fight the old one; el is re-pointed below.)
    item = [...state.items.values()].find((i) =>
      i.kind === kind && i.permalink === link0 &&
      (i.el === el || !i.el.isConnected));
    if (item) state.byElement.set(el, item);
  }
  if (item) {
    if (item.el !== el) {
      // Re-point at the live element; stale anchors/hosts from the old
      // element would attach UI where nobody can see it.
      item.el = el;
      if (!item.titleEl?.isConnected || !el.contains(item.titleEl)) item.titleEl = null;
      if (!item.bodyEl?.isConnected || !el.contains(item.bodyEl)) item.bodyEl = null;
      if (item.barHost && !el.contains(item.barHost)) {
        item.barHost.remove(); item.bar = null; item.barHost = null;
      }
      item.trBoxes = (item.trBoxes || []).filter((b) => b.isConnected && el.contains(b.plHost || b));
      try { el.dataset.plItemId = item.id; } catch { /* frozen node */ }
    }
    if (opts.feed) item.feed = true;
    if (opts.bodyEl) item.bodyEl = opts.bodyEl;
    if (opts.titleEl) item.titleEl = opts.titleEl;
    if (opts.generic) item.generic = true;
    if (opts.data?.title) item.title = opts.data.title;
    if (opts.data?.author && !item.author) item.author = opts.data.author;
    return item;
  }
  const data = opts.data ||
    (kind === 'post' ? Adapter.postData(el) : Adapter.commentData(el));
  const bodyEl = opts.bodyEl ||
    (kind === 'post' ? Adapter.postBodyEl(el) : Adapter.commentBodyEl(el));
  const titleEl = opts.titleEl || (kind === 'post' ? Adapter.postTitleEl(el) : null);
  item = {
    id: 'i' + (++state.seq), kind, el, bodyEl, titleEl, generic: !!opts.generic,
    title: data.title || (titleEl ? titleEl.textContent.trim() : ''),
    body: '',
    author: data.author || '', subreddit: data.subreddit || '',
    permalink: absPermalink(data.permalink), score: data.score || '',
    depth: data.depth || 0, feed: !!opts.feed,
    translationTitle: '', translation: '', polishedTitle: '', polished: '',
    cache: {}, engineUsed: '',
    busy: null,
  };
  state.byElement.set(el, item);
  state.items.set(item.id, item);
  try { el.dataset.plItemId = item.id; } catch { /* frozen node */ }
  return item;
}

/* Read the body fresh at click time, and only if it is actually visible.
   Collapsed/hidden content is never extracted. */
function readBody(item) {
  const attrTitle = item.kind === 'post'
    ? (item.el.getAttribute?.('post-title') || '').trim() : '';
  if (attrTitle.length >= 2) item.title = attrTitle;
  else if (item.titleEl?.isConnected) item.title = item.titleEl.textContent.trim() || item.title;
  if (item.kind === 'post' && !item.titleEl?.isConnected) {
    item.titleEl = Adapter.postTitleEl(item.el) || item.titleEl;
    if (item.titleEl) item.title = item.titleEl.textContent.trim() || item.title;
  }
  // Keep the element we hid for Translation mode; re-picking while it is
  // display:none would orphan it (never restored, selection breaks).
  const kept = item.bodyEl?.isConnected &&
    (item.bodyEl.dataset.plPrevDisplay !== undefined ||
     item.bodyEl.dataset.plPrevFont !== undefined) ? item.bodyEl : null;
  let bodyEl = kept || (item.kind === 'post' ? Adapter.postBodyEl(item.el) : Adapter.commentBodyEl(item.el));
  if (!bodyEl && item.bodyEl?.isConnected && isVisible(item.bodyEl) &&
      extractText(item.bodyEl).length >= 2) bodyEl = item.bodyEl;
  // Feed cards: the visible snippet is a real .md/text-body block —
  // capture it (mdOnly, so meta/action text is never grabbed). This was
  // the "only the title translated" omission on feed cards.
  if (!bodyEl) bodyEl = genericBody(item.el, item.kind, item.feed);
  item.bodyEl = bodyEl;
  if (!bodyEl || !isVisible(bodyEl) || isObscured(bodyEl)) return '';
  const text = extractText(bodyEl);
  // Media/link posts sometimes echo the title as body: title-only then.
  if (item.kind === 'post' && text && text === (item.title || '').trim()) return '';
  return text;
}

/* Insert host BELOW the original, never inside an anchor (clicking
   Translate used to navigate to the detail page), and without a slot
   attribute that lets the host site's shadow DOM reorder it (the title
   translation rendered ABOVE the title when it carried slot="title").
   - Original inside a plain container: sibling right after it.
   - Original is itself a slot-assigned container (div[slot=text-body]
     / [slot=comment]): append inside it, after its text.
   - Original is a slot-assigned link/title whose parent is the custom
     element: sibling after it assigned to the text-body slot, which
     renders below the title (media/link posts with no body container). */
function insertBelow(refEl, node, fallbackParent, slotIfCustomParent) {
  node.removeAttribute('slot');
  if (!refEl || !refEl.isConnected) {
    if (fallbackParent) fallbackParent.appendChild(node);
    else document.body.appendChild(node);
    return node;
  }
  const anchor = refEl.closest?.('a[href]');
  // Whole-card link wrap: stay inside the card (host click guard stops
  // navigation); only escape links that wrap just the original element.
  const wholeCardWrap = anchor && fallbackParent && anchor.contains(fallbackParent);
  const target = wholeCardWrap ? refEl : (anchor || refEl);
  const parent = target.parentElement;
  if (parent && !/^shreddit-/i.test(parent.tagName)) {
    parent.insertBefore(node, target.nextSibling);
  } else if (parent && refEl !== anchor && refEl.getAttribute?.('slot')) {
    refEl.appendChild(node);
  } else if (parent) {
    node.setAttribute('slot', slotIfCustomParent || 'text-body');
    parent.insertBefore(node, target.nextSibling);
  } else if (fallbackParent) fallbackParent.appendChild(node);
  return node;
}
/* Title translation: directly under the English title, above the bar.
   Preferred home is the top of the text-body container (renders below
   the title, outside the title link); detail pages use the title slot
   container after the h1. */
/* The text-body container, unless it sits inside a link that does not
   wrap the whole card (then hosts would nest in that link). A whole-card
   link wrap is fine: the host click guard prevents navigation. */
function bodyContainerOf(item) {
  // Only a VISIBLE container: some feed cards carry a hidden duplicate
  // [slot="text-body"] (hydration/SEO variant) before the rendered one,
  // and hosts inserted into it never show — the card looks unrecognized
  // while link posts (no body container, slot fallback) work fine.
  const cands = [...item.el.querySelectorAll('[slot="text-body"]')]
    .filter((el) => {
      if (el.closest('.pl-host')) return false;
      if (!isVisible(el)) return false;
      const a = el.closest('a[href]');
      return !a || a.contains(item.el);
    });
  // Prefer the container that actually holds the visible body.
  return cands.find((el) => item.bodyEl && el.contains(item.bodyEl)) ||
    cands[0] || null;
}
/* A host counts as rendered only if it has layout AND overlaps the card
   (a host inside a hidden/clamped container has no box, or a box the
   card's overflow clips away). */
function hostRendered(item, host) {
  if (!host?.isConnected) return false;
  const r = host.getBoundingClientRect();
  if (r.height === 0 || r.width === 0) return false;
  const card = item.el.getBoundingClientRect();
  if (card.height === 0) return true; // card itself unlaid-out: don't churn
  return r.bottom > card.top + 1 && r.top < card.bottom - 1;
}
/* Search-result cards are grids (thumbnail | content): a host that
   lands in the thumbnail column renders, but in the LEFT column while
   the title sits in the right one (two stacked title boxes + bar on
   the left, original on the right). Detect that geometry: host starts
   well left of the title/body and does not span the card. */
function hostInLeftColumn(item, host) {
  if (!host?.isConnected || !item.el?.isConnected) return false;
  const ref = (item.titleEl?.isConnected && item.titleEl) ||
    (item.bodyEl?.isConnected && item.bodyEl) || null;
  if (!ref) return false;
  const hr = host.getBoundingClientRect();
  const rr = ref.getBoundingClientRect();
  const card = item.el.getBoundingClientRect();
  if (!hr.height || !rr.height || !card.width) return false;
  return rr.left - hr.left > 60 && hr.width < card.width * 0.75;
}
/* Last-resort placement guarantee: if the preferred home did not render
   (hidden container, unrendered slot), move the host to the text-body
   slot after the title, and if even that does not render, as a sibling
   right after the card — visible beats perfectly placed. A host stuck
   in a search card's left column is relocated the same way: first to
   a full-width row inside the card, then right after the card. */
/* Host must sit in the content column, not clipped at the thread-line
   left edge behind the translation box: indent it to the body/title. */
function indentHostToContent(item, host) {
  if (item.kind !== 'comment') return; // search/feed rows span full width
  const ref = (item.bodyEl?.isConnected && isVisible(item.bodyEl) && item.bodyEl) ||
    (item.titleEl?.isConnected && isVisible(item.titleEl) && item.titleEl) || null;
  if (!ref || !host?.isConnected) return;
  const diff = ref.getBoundingClientRect().left - host.getBoundingClientRect().left;
  if (diff <= 24) return;
  const cur = parseFloat(host.style.marginLeft) || 0;
  host.style.marginLeft = (cur + diff) + 'px';
  host.style.boxSizing = 'border-box';
  host.style.maxWidth = 'calc(100% - ' + (cur + diff) + 'px)';
}
function ensureHostRendered(item, host) {
  if (!isVisible(item.el)) return;
  if (hostRendered(item, host) && !hostInLeftColumn(item, host)) {
    indentHostToContent(item, host);
    return;
  }
  if (hostInLeftColumn(item, host)) {
    placeGenericHost(item, host, host.dataset.plKind || '');
    if (hostRendered(item, host) && !hostInLeftColumn(item, host)) return;
  } else {
    insertBelow(titleAnchor(item) || item.bodyEl, host, item.el, 'text-body');
    if (hostRendered(item, host) && !hostInLeftColumn(item, host)) return;
  }
  const parent = item.el.parentElement;
  if (parent && !/^shreddit-/i.test(parent.tagName)) {
    host.removeAttribute('slot');
    host.style.width = '100%';
    host.style.maxWidth = '100%';
    host.style.gridColumn = '1 / -1';
    host.style.flex = '1 1 100%';
    parent.insertBefore(host, item.el.nextSibling);
  }
}
/* Generic/search cards are CSS grids (thumbnail | content): a host
   inserted after the title link becomes a grid item and lands in the
   LEFT column, wrapping the buttons. Generic hosts therefore go at
   card level as a full-width row below the content (grid-column
   1 / -1), ordered title-box, bar, body-box. */
function placeGenericHost(item, host, kind) {
  host.removeAttribute('slot');
  host.style.width = '100%';
  host.style.maxWidth = '100%';
  host.style.gridColumn = '1 / -1';
  host.style.flex = '1 1 100%'; // flex-row cards: own row, not a column
  const card = item.el;
  const bar = item.barHost?.parentElement === card ? item.barHost : null;
  if (kind === 'tr-title' && bar) card.insertBefore(host, bar);
  else if (kind === 'tr-body' && bar) card.insertBefore(host, bar.nextSibling);
  else card.appendChild(host);
}
/* Search results: every host (bar/title/body) is a full-width row
   below the card content, whatever element type the card is — slot
   placement there lands in the thumbnail column. */
function isSearchPath() { return /^\/search\/?$/.test(location.pathname); }
function placeTitleBox(item, host) {
  if (item.generic || isSearchPath()) {
    placeGenericHost(item, host, 'tr-title');
    ensureHostRendered(item, host);
    return;
  }
  const titleEl = item.titleEl;
  const titleBox = titleEl?.closest?.('[slot="title"]');
  if (titleBox && titleBox !== titleEl && !titleBox.closest('a[href]') &&
      isVisible(titleBox)) {
    host.removeAttribute('slot');
    const barIn = item.barHost?.parentElement === titleBox ? item.barHost : null;
    titleBox.insertBefore(host, barIn || titleEl.nextSibling);
  } else {
    const bodyBox = bodyContainerOf(item);
    if (bodyBox) {
      host.removeAttribute('slot');
      bodyBox.insertBefore(host, bodyBox.firstChild);
    } else {
      insertBelow(titleAnchor(item) || item.bodyEl, host, item.el, 'text-body');
    }
  }
  ensureHostRendered(item, host);
}
/* Where in-page UI anchors: after the title container (feed title links
   sit inside [slot="title"]; inserting inside the link's parent chain
   at the wrong level breaks card layout). */
function titleAnchor(item) {
  const el = item.titleEl;
  if (!el) return null;
  return el.closest?.('[slot="title"]') || el;
}
function tagHost(host, item, kind) {
  host.dataset.plItem = item.id;
  host.dataset.plKind = kind;
}
/* Idempotent injection: remove every existing host for this item+kind
   (wherever a previous scan/SPA render left it) before inserting, and
   sweep duplicates keeping the first. */
function removeHostsFor(item, kinds) {
  document.querySelectorAll('.pl-host[data-pl-item="' + item.id + '"]')
    .forEach((h) => { if (!kinds || kinds.includes(h.dataset.plKind)) h.remove(); });
}
function dedupeHosts() {
  const seen = new Set();
  const seenInCard = new Map();
  document.querySelectorAll('.pl-host[data-pl-item]').forEach((h) => {
    // Orphan from a previous content-script instance (extension updated
    // without a page reload) or a deleted item: its id is unknown to
    // this instance, and keying dedupe by id alone kept BOTH copies —
    // two identical title boxes stacked in the search card.
    if (!state.items.has(h.dataset.plItem)) { h.remove(); return; }
    const key = h.dataset.plItem + '|' + h.dataset.plKind;
    if (seen.has(key)) { h.remove(); return; }
    seen.add(key);
    // Same card discovered as two items (shreddit + generic twin):
    // identical translation box text twice inside one card = duplicate.
    // Bars are excluded (their labels are identical on every card).
    if (h.dataset.plKind === 'tr-title' || h.dataset.plKind === 'tr-body') {
      const card = h.closest('shreddit-post,shreddit-comment,article');
      const text = (h.shadowRoot?.textContent || '').replace(/\s+/g, ' ').trim();
      if (card && text) {
        const cardKey = h.dataset.plKind + '|' + text;
        let perCard = seenInCard.get(card);
        if (!perCard) { perCard = new Set(); seenInCard.set(card, perCard); }
        if (perCard.has(cardKey)) { h.remove(); return; }
        perCard.add(cardKey);
      }
    }
  });
}

const TR_LABEL_KEYS = {
  title: 'translation.titleLabel',
  body: 'translation.bodyLabel',
  comment: 'translation.commentLabel',
};
function trLabel(kind) { return t(TR_LABEL_KEYS[kind] || 'translation.label'); }

function makeTrBox(kind) {
  const { host, root } = shadowHost('display:block;max-width:100%;');
  const box = document.createElement('div');
  box.className = 'pl-tr pl-tr-' + kind;
  box.dataset.labelKind = kind;
  box.plHost = host;
  const lbl = document.createElement('span');
  lbl.className = 'pl-lbl';
  lbl.textContent = trLabel(kind);
  const text = document.createElement('span');
  text.className = 'pl-tr-text';
  box.append(lbl, text);
  root.appendChild(box);
  return { box, text, host };
}

/* Display mode lives in ONE place: the segmented switch in the panel
   home area (under Translate page), mirrored in the popup. There is no
   floating mode bar on the page anymore. */
function applyMode() {
  for (const item of state.items.values()) {
    (item.trBoxes || []).forEach((n) =>
      n.classList.toggle('pl-hide', state.mode === 'orig' || item.trHidden));
    for (const el of [item.titleEl, item.bodyEl]) {
      if (!el) continue;
      const hide = state.mode === 'trans' && !!(item.translation || item.translationTitle);
      if (hide && el.querySelector?.('.pl-host')) {
        // Our boxes live inside this container: collapse the original
        // text only (shadow text uses explicit px sizes, unaffected).
        if (el.dataset.plPrevFont === undefined) {
          el.dataset.plPrevFont = el.style.fontSize;
          el.dataset.plPrevLine = el.style.lineHeight;
        }
        el.style.fontSize = '0';
        el.style.lineHeight = '0';
      } else if (hide && el.style.display !== 'none') {
        el.dataset.plPrevDisplay = el.style.display;
        el.style.display = 'none';
      } else if (!hide) {
        if (el.dataset.plPrevDisplay !== undefined) {
          el.style.display = el.dataset.plPrevDisplay;
          delete el.dataset.plPrevDisplay;
        }
        if (el.dataset.plPrevFont !== undefined) {
          el.style.fontSize = el.dataset.plPrevFont;
          el.style.lineHeight = el.dataset.plPrevLine;
          delete el.dataset.plPrevFont;
          delete el.dataset.plPrevLine;
        }
      }
    }
  }
  if (state.mode !== 'trans') {
    // Safety sweep: restore anything we hid, even if its item moved on.
    document.querySelectorAll('[data-pl-prev-display]').forEach((el) => {
      el.style.display = el.dataset.plPrevDisplay;
      delete el.dataset.plPrevDisplay;
    });
    document.querySelectorAll('[data-pl-prev-font]').forEach((el) => {
      el.style.fontSize = el.dataset.plPrevFont;
      el.style.lineHeight = el.dataset.plPrevLine;
      delete el.dataset.plPrevFont;
      delete el.dataset.plPrevLine;
    });
  }
  if (panel) panel.querySelectorAll('[data-mode]').forEach((b) =>
    b.classList.toggle('pl-on', b.dataset.mode === state.mode));
}

/* ---------- Built-in translation: gesture-safe download flow ----------
   Chrome only starts a language-pack download from a document with a real
   user gesture. The offscreen document never has one (that was the
   "Requires a user gesture..." dead end). Order of attempts:
   1. Translator global right here in the click handler, if exposed.
   2. Preflight via background/offscreen; if the pack is downloadable,
      show an inline download card whose button opens a small extension
      window — the click there starts the download, and the pending
      translation retries automatically when the pack lands. */
function pairKey(source, target) { return (source || '*') + '>' + (target || ''); }
function hasOwnAI() { return !!(state.settings.baseUrl && state.settings.model); }

async function detectSourceLocal(text) {
  if (state.settings.sourceLang && state.settings.sourceLang !== 'auto') {
    return Core.normalizeLangTag(state.settings.sourceLang);
  }
  if (typeof LanguageDetector === 'undefined') return '';
  try {
    // Only use an already-downloaded detector model; never trigger its
    // download implicitly (that needs a gesture too).
    if (await LanguageDetector.availability() !== 'available') return '';
    const detector = await LanguageDetector.create();
    const results = await detector.detect(String(text || '').slice(0, 2000));
    if (detector.destroy) detector.destroy();
    const top = (results || []).find((r) => r.detectedLanguage && r.detectedLanguage !== 'und');
    return top ? Core.normalizeLangTag(top.detectedLanguage) : '';
  } catch { return ''; }
}

/* Try translating with the Translator global in THIS document (the click
   that called us supplies the gesture). Returns {result} on success,
   {needsDownload:{source,target}} if create() still demands a gesture,
   or null when this path doesn't apply (fall through to background). */
async function tryDirectBuiltin(item, body, onProgress, sourceOverride) {
  if (typeof Translator === 'undefined') return null;
  const target = Core.normalizeLangTag(Core.resolveTarget(state.settings, browserLang()).code);
  if (!target) return null;
  const sample = item.kind === 'post' ? (item.title || body) : body;
  const source = sourceOverride || await detectSourceLocal(sample);
  recordDominantSource(source, sample);
  if (!source) return null; // background/offscreen can detect instead
  if (source === target) {
    return { result: { title: item.title || '', body } };
  }
  let status;
  try {
    status = await Translator.availability({ sourceLanguage: source, targetLanguage: target });
  } catch { return null; }
  if (status === 'unavailable') return null;
  let translator;
  try {
    translator = await Translator.create({
      sourceLanguage: source, targetLanguage: target,
      monitor(m) {
        m.addEventListener('downloadprogress', (e) => {
          if (onProgress) onProgress(Math.round((e.loaded || 0) * 100));
        });
      },
    });
  } catch (e) {
    if (/user gesture/i.test(String(e.message || e))) {
      return { needsDownload: { source, target } };
    }
    return null;
  }
  try {
    const translateLong = async (text) => {
      const parts = [];
      for (const chunk of Core.chunkText(text)) parts.push(await translator.translate(chunk));
      return parts.join('\n\n');
    };
    const title = item.kind === 'post' && item.title
      ? await translateLong(item.title) : '';
    const translatedBody = body ? await translateLong(body) : '';
    state.builtinReady.add(pairKey(source, target));
    state.builtinReady.add(pairKey('*', target));
    return { result: { title, body: translatedBody } };
  } catch {
    return null;
  } finally {
    if (translator.destroy) translator.destroy();
  }
}

function sendRuntimeMessage(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) resolve(null);
        else resolve(res || null);
      });
    } catch { resolve(null); }
  });
}

/* Plain-language status for the Translate tab: detected count, engine,
   pack state and the last result/error. No silent failures. */
function setLastStatus(text) {
  state.lastStatus = text || '';
  updateSummary();
}
function engineStatusLabel() {
  const engine = state.settings.engine || 'auto';
  if (engine === 'own') return t('translateTab.engineOwn');
  if (engine === 'builtin') return t('translateTab.engineBuiltin');
  return t(hasOwnAI() ? 'panel.engineAutoAi' : 'panel.engineAutoBuiltin');
}
function packStatusLabel() {
  const pre = state.packStatus || {};
  if (pre.state === 'ready') return t('panel.packReadyShort');
  if (pre.state === 'needs-download') {
    return t('panel.packNeedsDownload', { source: pre.source || 'auto', target: pre.target || '' });
  }
  if (pre.status === 'unsupported' || pre.status === 'unavailable') {
    return t('panel.packUnavailableShort');
  }
  return t('panel.packUnknownShort');
}

/* Is the built-in pack ready, or does it need the one-time download?
   Returns {state:'ready'|'needs-download'|'unknown', source, target}. */
async function builtinPreflight(sampleText, sourceOverride) {
  const target = Core.normalizeLangTag(Core.resolveTarget(state.settings, browserLang()).code);
  const done = (o) => { state.packStatus = o; updateSummary(); return o; };
  if (!target) return done({ state: 'unknown', source: '', target });
  if (state.builtinReady.has(pairKey('*', target))) {
    return done({ state: 'ready', source: '', target });
  }
  if (typeof Translator !== 'undefined') {
    const source = sourceOverride || await detectSourceLocal(sampleText);
    recordDominantSource(source, sampleText);
    if (source) {
      if (source === target) return done({ state: 'ready', source, target });
      try {
        const status = await Translator.availability({ sourceLanguage: source, targetLanguage: target });
        if (status === 'downloadable' || status === 'downloading') {
          return done({ state: 'needs-download', source, target });
        }
        if (status === 'available') {
          state.builtinReady.add(pairKey('*', target));
          return done({ state: 'ready', source, target });
        }
        if (status === 'unavailable') {
          return done({ state: 'unknown', source, target, status });
        }
      } catch { /* fall through to background check */ }
    }
  }
  const res = await sendRuntimeMessage({
    type: 'postlingo-builtin-availability', sampleText: sampleText || '',
    sourceLang: sourceOverride || undefined,
  });
  if (res?.sourceLanguage) recordDominantSource(res.sourceLanguage, sampleText);
  if (!res) return done({ state: 'unknown', source: '', target });
  const source = res.sourceLanguage || '';
  if (res.status === 'downloadable' || res.status === 'downloading') {
    return done({ state: 'needs-download', source, target: res.targetLanguage || target });
  }
  if (res.status === 'available') {
    state.builtinReady.add(pairKey('*', target));
    return done({ state: 'ready', source, target });
  }
  return done({ state: 'unknown', source, target, status: res.status });
}

/* Language-pack download, embedded: download.html runs in an iframe
   inside the download card / panel (extension page; the user's click
   inside it is the gesture Translator.create needs). Progress shows
   inline, success auto-retries pending work, iframe is removed.
   NO new tab, NO new window — if the iframe cannot load (CSP), fall
   back to the anchored extension popup with the download button. */
const downloadFrames = new Set();
let downloadMsgWired = false;
function wireDownloadMessages() {
  if (downloadMsgWired) return;
  downloadMsgWired = true;
  addEventListener('message', (e) => {
    const msg = e.data;
    if (!msg || typeof msg.type !== 'string') return;
    for (const frame of downloadFrames) {
      if (frame.contentWindow !== e.source) continue;
      if (msg.type === 'postlingo-download-ready') {
        frame.dataset.plReady = '1';
        clearTimeout(frame.plTimer);
      } else if (msg.type === 'postlingo-pack-downloaded') {
        onPackDownloaded(msg.sourceLanguage, msg.targetLanguage);
      } else if (msg.type === 'postlingo-download-progress') {
        setLastStatus(t('download.downloading', { percent: msg.percent || 0 }));
      } else if (msg.type === 'postlingo-download-failed') {
        setLastStatus(t('download.failed'));
      } else if (msg.type === 'postlingo-download-unavailable') {
        setLastStatus(t('panel.noEngineStatus'));
      }
    }
  });
}
function embedDownloadFrame(slot, source, target) {
  wireDownloadMessages();
  slot.querySelectorAll('.pl-dl-frame').forEach((f) => { downloadFrames.delete(f); f.remove(); });
  const frame = document.createElement('iframe');
  frame.className = 'pl-dl-frame';
  frame.title = t('download.title');
  const params = new URLSearchParams({
    source: source || 'auto', target: target || '', embed: '1',
  });
  let url = 'download.html?' + params.toString();
  try { url = chrome.runtime.getURL('download.html') + '?' + params.toString(); } catch { /* fixture */ }
  frame.src = url;
  slot.appendChild(frame);
  downloadFrames.add(frame);
  frame.plTimer = setTimeout(() => {
    if (frame.dataset.plReady || !frame.isConnected) return;
    // Iframe blocked (CSP): anchored extension popup fallback, never a tab.
    downloadFrames.delete(frame);
    frame.remove();
    const note = document.createElement('div');
    note.className = 'pl-dl-desc';
    note.textContent = t('download.popupFallback');
    slot.appendChild(note);
    setLastStatus(t('panel.popupStatus'));
    sendRuntimeMessage({
      type: 'postlingo-open-popup', pendingDownload: true,
      sourceLanguage: source, targetLanguage: target,
    }).then((res) => { if (!res?.ok) setLastStatus(t('panel.popupStatus')); });
  }, 4000);
  return frame;
}
let packPollTimer = null;
function pollPackReady(source, target) {
  // Fallback if the completion signal is missed: poll availability
  // until the pack is ready, then run the same completion path.
  clearInterval(packPollTimer);
  let tries = 0;
  packPollTimer = setInterval(async () => {
    if (++tries > 60 || state.builtinReady.has(pairKey('*', target))) {
      clearInterval(packPollTimer); return;
    }
    try {
      if (typeof Translator !== 'undefined' && source && source !== 'auto') {
        const st = await Translator.availability({ sourceLanguage: source, targetLanguage: target });
        if (st === 'available') { clearInterval(packPollTimer); onPackDownloaded(source, target); }
      }
    } catch { /* keep polling */ }
  }, 2000);
}
function requestPackDownload(source, target, retryFn, hostEl) {
  if (retryFn) state.pendingRetries.push(retryFn);
  pollPackReady(source, target);
  const slot = hostEl ||
    (panel && panel.querySelector('.pl-pn-dlslot')) ||
    (panel && panel.querySelector('.pl-set-dlslot'));
  if (slot) { embedDownloadFrame(slot, source, target); return; }
  // No card/panel to embed in: anchored popup fallback (never a tab/window).
  setLastStatus(t('panel.popupStatus'));
  sendRuntimeMessage({
    type: 'postlingo-open-popup', pendingDownload: true,
    sourceLanguage: source, targetLanguage: target,
  }).then((res) => { if (!res?.ok) setLastStatus(t('panel.popupStatus')); });
}

/* A missing language pack (e.g. one es comment in an en thread) must
   never block the queue: that item is deferred, everything after it
   keeps translating, and onPackDownloaded retries the deferred set. */
function deferForPack(item) {
  item.autoSeen = true; // rescan must not re-queue it into a loop
  if (!state.packDeferred.includes(item)) state.packDeferred.push(item);
}
function onPackDownloaded(source, target) {
  state.packBlocked = false;
  for (const frame of [...downloadFrames]) {
    clearTimeout(frame.plTimer);
    frame.remove();
    downloadFrames.delete(frame);
  }
  if (target) {
    state.builtinReady.add(pairKey(source, target));
    state.builtinReady.add(pairKey('*', target));
  }
  state.packCardShown = false;
  const deferred = state.packDeferred.splice(0)
    .filter((i) => i.el.isConnected && !i.translation && !i.translationTitle);
  if (deferred.length) queueAutoTranslate(deferred);
  const retries = state.pendingRetries.splice(0);
  retries.forEach((fn) => { try { fn(); } catch { /* item may be gone */ } });
  setLastStatus(t('download.done'));
  refreshPackStatus();
  // Pack landed: translations must appear on their own — rescan and
  // translate visible items even if no retry was queued (download may
  // have started from Settings/popup). No panel opening, no refresh.
  if (hasConsent()) {
    scan(); refreshCollectButtons();
    if (state.settings.autoTranslate) translatePage({ silent: true });
  }
}

/* Inline download card — never a raw error. hostEl gets filled with the
   explanation + one clear next action (+ "Use my AI" when configured). */
function showDownloadCard(hostEl, info, retryFn, useAiFn) {
  setLastStatus(t('panel.downloadStatus'));
  pollPackReady(info?.source, info?.target);
  if (!hostEl) return;
  hostEl.classList.remove('pl-err');
  hostEl.classList.add('pl-dlcard');
  const label = hostEl.querySelector('.pl-lbl');
  hostEl.innerHTML = '';
  if (label) { label.textContent = t('download.title'); hostEl.appendChild(label); }
  const title = document.createElement('div');
  title.className = 'pl-dl-title';
  title.textContent = t('download.needed', { source: info.source || 'auto', target: info.target || '' });
  const desc = document.createElement('div');
  desc.className = 'pl-dl-desc';
  desc.textContent = t('download.neededDesc');
  const row = document.createElement('div');
  row.className = 'pl-dl-row';
  const dlBtn = document.createElement('button');
  dlBtn.className = 'pl-btn pl-primary';
  dlBtn.textContent = t('download.button');
  dlBtn.onclick = (e) => {
    e.preventDefault(); e.stopPropagation();
    dlBtn.disabled = true;
    dlBtn.textContent = t('download.waiting');
    requestPackDownload(info.source, info.target, retryFn, hostEl);
  };
  row.appendChild(dlBtn);
  if (useAiFn && hasOwnAI()) {
    const aiBtn = document.createElement('button');
    aiBtn.className = 'pl-btn';
    aiBtn.textContent = t('download.useAi');
    aiBtn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); useAiFn(); };
    row.appendChild(aiBtn);
  }
  hostEl.append(title, desc, row);
}

async function translateItem(item, btn, engineOverride, opts = {}) {
  // Only an explicit user click on the item's own pill (labelled Cancel
  // while busy) cancels. Programmatic callers — auto-translate queue,
  // Translate page, language/engine re-translate, rescan restore — must
  // never cancel an in-flight translation: that sprayed a per-item
  // "已取消翻译" box across the feed. They skip; the in-flight call lands.
  if (item.busy) {
    if (opts.userCancel) item.busy.cancel();
    return { ok: false, busy: true, skipped: true };
  }
  if (item.starting) return { ok: false, busy: true };
  item.starting = true;
  try { return await translateItemInner(item, btn, engineOverride, opts); }
  finally { item.starting = false; }
}

async function translateItemInner(item, btn, engineOverride, opts = {}) {
  // After translating, the pill toggles hide/show translation (first design).
  if (!engineOverride && !opts.force && (item.translation || item.translationTitle) && item.trBoxes?.length) {
    item.trHidden = !item.trHidden;
    item.trBoxes.forEach((n) => n.classList.toggle('pl-hide', item.trHidden));
    btn.textContent = item.trHidden ? t('actions.showTranslation') : t('actions.hideTranslation');
    return { ok: true, skipped: true };
  }
  item.trHidden = false;
  const body = readBody(item);
  item.body = body;
  if (item.kind === 'comment' && !body) {
    setLastStatus(t('translation.notExpanded'));
    if (!opts.quiet) toast(t('translation.notExpanded'));
    return { ok: false, error: t('translation.notExpanded') };
  }
  if (item.kind === 'post' && !item.title && !body) {
    setLastStatus(t('translation.noContent'));
    if (!opts.quiet) toast(t('translation.noContent'));
    return { ok: false, error: t('translation.noContent') };
  }
  // Emoji / punctuation / numbers only (a 👍 comment): nothing to
  // translate. Skip silently — no box, no error, never sent anywhere.
  const titleHasLetters = item.kind === 'post' && Core.hasLetters(item.title);
  const bodyHasLetters = Core.hasLetters(body);
  if (!titleHasLetters && !bodyHasLetters) {
    return { ok: true, skipped: true };
  }
  // Short/ambiguous ("same"): detection misfires and must not trigger
  // a pack download card. Reuse the page's dominant source language;
  // in auto mode with none known yet, defer silently (queue retries
  // once longer items have established it, then skips for good).
  const sampleText = item.kind === 'post'
    ? ((item.title || '') + ' ' + body).trim() : body;
  const shortItem = isShortText(sampleText);
  const sourceOverride = shortItem &&
      (!state.settings.sourceLang || state.settings.sourceLang === 'auto')
    ? state.dominantSource : '';
  if (shortItem && opts.quiet && !sourceOverride &&
      (!state.settings.sourceLang || state.settings.sourceLang === 'auto') &&
      (state.settings.engine || 'auto') !== 'own' && !engineOverride) {
    return { ok: true, skipped: true, deferredShort: true };
  }

  const requestedEngine = engineOverride || state.settings.engine || 'auto';
  const target = Core.resolveTarget(state.settings, browserLang());
  const key = Core.cacheKey(requestedEngine, state.settings.sourceLang, target);
  if (item.trBoxes) item.trBoxes.forEach(removeUI);
  removeHostsFor(item, ['tr-title', 'tr-body']); // no stacked duplicates
  let titleBox = null;
  if (titleHasLetters) {
    titleBox = makeTrBox('title');
    tagHost(titleBox.host, item, 'tr-title');
    placeTitleBox(item, titleBox.host); // below the English title
    titleBox.text.textContent = t('translation.translating');
  }
  let bodyBox = bodyHasLetters ? makeTrBox(item.kind === 'comment' ? 'comment' : 'body') : null;
  if (bodyBox) {
    tagHost(bodyBox.host, item, 'tr-body');
    if (item.generic || isSearchPath()) placeGenericHost(item, bodyBox.host, 'tr-body');
    else insertBelow(item.bodyEl, bodyBox.host, item.el,
      item.kind === 'post' ? 'text-body' : 'comment'); // below the body
    bodyBox.text.textContent = t('translation.translating');
    ensureHostRendered(item, bodyBox.host);
  }

  const setLabels = (e) => {
    const engine = t(e === 'builtin' ? 'translation.engineBuiltin' : 'translation.engineAi');
    if (titleBox) titleBox.box.querySelector('.pl-lbl').textContent =
      t('translation.withEngine', { label: t('translation.titleLabel'), engine });
    if (bodyBox) bodyBox.box.querySelector('.pl-lbl').textContent =
      t('translation.withEngine', { label: trLabel(bodyBox.box.dataset.labelKind), engine });
    item.engineUsed = e;
  };
  const finish = (result, usedEngine) => {
    item.engineUsed = usedEngine;
    item.cache[key] = { ...result, engineUsed: usedEngine };
    item.cache[Core.cacheKey(usedEngine, state.settings.sourceLang, target)] = { ...result, engineUsed: usedEngine };
    // Translation came back identical to the original (short title the
    // engine left alone, already-target text): showing it in a
    // "标题 · 内置" box reads as a bug. Drop that part, mark skipped.
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const titleUnchanged = item.kind === 'post' && !!norm(result.title) &&
      norm(result.title) === norm(item.title);
    const bodyUnchanged = !!norm(result.body) && norm(result.body) === norm(body);
    if (titleUnchanged) result = { ...result, title: '' };
    if (bodyUnchanged) result = { ...result, body: '' };
    if (item.kind === 'post') {
      item.translationTitle = result.title;
      item.translation = result.body;
      if (titleBox) titleBox.text.textContent = result.title;
      if (bodyBox) bodyBox.text.textContent = result.body;
    } else {
      item.translation = result.body;
      if (bodyBox) bodyBox.text.textContent = result.body;
    }
    // Title box placed into a slot Reddit doesn't render for this post
    // type would be invisible: if it has no layout box, move it next to
    // the (rendered) body box / bar so the title translation shows.
    if (titleBox && result.title?.trim() &&
        titleBox.host.getBoundingClientRect().height === 0) {
      const anchor = bodyBox?.host?.isConnected ? bodyBox.host
        : (item.barHost?.isConnected ? item.barHost : null);
      if (anchor?.parentElement) {
        titleBox.host.removeAttribute('slot');
        anchor.parentElement.insertBefore(titleBox.host,
          bodyBox?.host === anchor ? anchor : anchor.nextSibling);
      }
    }
    // Never leave an empty translation box (media/link posts).
    if (titleBox && !(result.title || '').trim()) { removeUI(titleBox.box); titleBox = null; }
    if (bodyBox && !(result.body || '').trim()) { removeUI(bodyBox.box); }
    item.trBoxes = [titleBox?.box, bodyBox?.box].filter((b) => b && b.isConnected);
    setLabels(usedEngine);
    // Small per-translation retranslate link: swap engine for this item only.
    const lastBox = item.trBoxes[item.trBoxes.length - 1];
    if (lastBox && !lastBox.querySelector('.pl-relink')) {
      const link = document.createElement('button');
      link.className = 'pl-relink';
      link.onclick = (e) => {
        e.preventDefault(); e.stopPropagation();
        translateItem(item, item.translateBtn || btn, item.engineUsed === 'builtin' ? 'own' : 'builtin');
      };
      lastBox.appendChild(link);
    }
    const relink = lastBox?.querySelector('.pl-relink');
    if (relink) relink.textContent = t(usedEngine === 'builtin' ? 'translation.retranslateAi' : 'translation.retranslateBuiltin');
    const parts = (result.title?.trim() ? 1 : 0) + (result.body?.trim() ? 1 : 0);
    btn.textContent = parts ? t('actions.hideTranslation') : t('actions.translate');
    setLastStatus(parts ? t('panel.translatedPartsStatus', {
      engine: t(usedEngine === 'builtin' ? 'translation.engineBuiltin' : 'translation.engineAi'),
      parts,
    }) : t('panel.alreadyTargetStatus', { total: 1 }));
    dedupeHosts(); // twin-item duplicate boxes: keep one per card
    applyMode();
    syncCollectionFromItem(item);
  };
  const cached = item.cache[key];
  if (cached) { finish(cached, cached.engineUsed); return { ok: true }; }

  const oldLabel = btn.textContent;
  const cardHost = bodyBox?.box || titleBox?.box;
  const showCard = (info) => {
    if (shortItem || (opts.quiet && state.packCardShown)) {
      // Short text never earns a download card; one card at a time in
      // auto mode. Defer silently, no box, queue continues.
      if (titleBox) removeUI(titleBox.box);
      if (bodyBox) removeUI(bodyBox.box);
      item.trBoxes = [];
      btn.textContent = t('actions.translate');
      return { ok: false, needsDownload: true, deferred: true, ...info };
    }
    state.packCardShown = true;
    if (titleBox && cardHost !== titleBox.box) removeUI(titleBox.box);
    showDownloadCard(cardHost, info,
      () => translateItem(item, btn, engineOverride, { ...opts, force: true }),
      () => translateItem(item, btn, 'own', { ...opts, force: true }));
    item.trBoxes = [cardHost].filter(Boolean);
    btn.textContent = t('actions.translate');
    return { ok: false, needsDownload: true, ...info };
  };

  /* Built-in path: try the Translator global in this click first; if it
     isn't exposed here, preflight so a downloadable pack becomes a
     download card instead of the old gesture dead-end error. */
  if (requestedEngine === 'builtin' || requestedEngine === 'auto') {
    btn.textContent = t('translation.translating');
    const direct = await tryDirectBuiltin(item, body, (percent) => {
      const text = t('download.downloading', { percent });
      if (bodyBox) bodyBox.text.textContent = text;
      else if (titleBox) titleBox.text.textContent = text;
    }, sourceOverride);
    if (direct?.result) { finish(direct.result, 'builtin'); return { ok: true }; }
    if (direct?.needsDownload) {
      if (requestedEngine === 'auto' && hasOwnAI()) {
        setLastStatus(t('panel.fallbackAiStatus'));
      } else return showCard(direct.needsDownload);
    } else {
      const pre = await builtinPreflight(item.kind === 'post' ? (item.title || body) : body, sourceOverride);
      if (pre.state === 'needs-download') {
        if (requestedEngine === 'auto' && hasOwnAI()) {
          setLastStatus(t('panel.fallbackAiStatus'));
        } else return showCard(pre);
      } else if ((pre.status === 'unsupported' || pre.status === 'unavailable') &&
          requestedEngine === 'auto' && !hasOwnAI()) {
        setLastStatus(t('panel.noEngineStatus'));
      }
    }
  }

  btn.textContent = t('actions.cancel');
  let acc = '';
  const onStatus = (text) => { if (bodyBox) bodyBox.text.textContent = text; };
  const call = item.kind === 'post'
    ? aiCall('translate-post', { title: item.title, body, engineOverride, sourceLangOverride: sourceOverride }, (d) => {
        acc += d;
        const parts = Core.splitTitleBody(acc);
        if (titleBox && parts.title) titleBox.text.textContent = parts.title;
        if (bodyBox && parts.body) bodyBox.text.textContent = parts.body;
      }, onStatus)
    : aiCall('translate', { text: body, engineOverride, sourceLangOverride: sourceOverride }, (d) => { acc += d; if (bodyBox) bodyBox.text.textContent = acc; }, onStatus);
  item.busy = call;
  try {
    const { text: full, engineUsed, sourceLanguage } = await call;
    recordDominantSource(sourceLanguage, sampleText);
    const result = item.kind === 'post'
      ? Core.splitTitleBody(full)
      : { title: '', body: full.trim() };
    // Body sent but omitted from the result (model dropped it): retry
    // the body alone once instead of silently showing title-only.
    // Title sent but dropped from the result (or returned verbatim while
    // the body translated): retry the title alone once — body-only
    // translation with an English title is the bug users report.
    const targetNow = Core.resolveTarget(state.settings, browserLang());
    if (item.kind === 'post' && item.title &&
        (!result.title.trim() ||
         (result.title.trim() === item.title.trim() &&
          !looksLikeTarget(item.title, targetNow.code)))) {
      try {
        const retry = await aiCall('translate', { text: item.title, engineOverride },
          null, onStatus);
        if (retry.text.trim() && retry.text.trim() !== item.title.trim()) {
          result.title = retry.text.trim();
        }
      } catch { /* keep result; title box shows what we have */ }
    }
    if (item.kind === 'post' && body && !result.body.trim()) {
      try {
        const retry = await aiCall('translate', { text: body, engineOverride },
          null, onStatus);
        result.body = retry.text.trim();
      } catch { /* keep title result; status parts count shows 1 */ }
    }
    if (engineUsed === 'builtin') {
      state.builtinReady.add(pairKey('*', target.code));
    }
    finish(result, engineUsed);
    return { ok: true };
  } catch (e) {
    if (e.code === 'needs-download') {
      return showCard({ source: e.sourceLanguage, target: e.targetLanguage });
    }
    if (e.code === 'cancelled') {
      // Cancellation is silent per item: drop the placeholder boxes, no
      // error text, no toast, no status spam. A page-run cancel sets ONE
      // aggregated status in translatePageWithEngine.
      for (const b of [titleBox, bodyBox]) if (b) removeUI(b.box);
      item.trBoxes = [];
      btn.textContent = t('actions.translate');
      return { ok: false, cancelled: true, skipped: true };
    }
    // Unsupported language pair (or built-in unavailable) during
    // auto-translate: skip this item silently, no error box per item.
    // A manual click (not quiet) still gets the hint box below.
    if (opts.quiet && (e.code === 'unsupported-pair' || e.code === 'unavailable')) {
      for (const b of [titleBox, bodyBox]) if (b) removeUI(b.box);
      item.trBoxes = [];
      btn.textContent = t('actions.translate');
      return { ok: true, skipped: true };
    }
    const msg = t('translation.failed', { error: e.message });
    setLastStatus(msg);
    for (const b of [titleBox, bodyBox]) if (b) { b.box.classList.add('pl-err'); b.text.textContent = msg; }
    btn.textContent = oldLabel;
    if (!opts.quiet) toast(msg, 4200);
    return { ok: false, error: msg };
  } finally {
    item.busy = null;
  }
}

/* ---------- Collection model (persisted, shared with popup) ---------- */
function collectionKeyOf(item) {
  return [item.kind, item.permalink || '', item.author || '',
    (item.title || item.body || '').slice(0, 80)].join('|');
}
function snapshotOf(item) {
  return {
    bid: 'b' + Date.now().toString(36) + (++state.seq),
    key: collectionKeyOf(item), kind: item.kind,
    title: item.title || '', body: item.body || '',
    translationTitle: item.translationTitle || '', translation: item.translation || '',
    polishedTitle: item.polishedTitle || '', polished: item.polished || '',
    author: item.author || '', subreddit: item.subreddit || '',
    permalink: item.permalink || '', score: item.score || '',
    pageUrl: location.href.split('#')[0],
  };
}
function isCollected(item) {
  const key = collectionKeyOf(item);
  return state.collection.some((e) => e.key === key);
}
function persistCollection() {
  try { chrome.storage.local.set({ collection: state.collection }); } catch { /* fixture stub */ }
}
function refreshCollectButtons() {
  for (const item of state.items.values()) {
    if (!item.collectBtn) continue;
    const on = isCollected(item);
    item.collectBtn.textContent = on ? t('actions.collected') : t('actions.collect');
    item.collectBtn.classList.toggle('pl-on', on);
  }
}
/* Keep a collected entry in sync when its translation/polish changes. */
function syncCollectionFromItem(item) {
  const entry = state.collection.find((e) => e.key === collectionKeyOf(item));
  if (!entry) return;
  Object.assign(entry, {
    title: item.title || entry.title, body: item.body || entry.body,
    translationTitle: item.translationTitle, translation: item.translation,
    polishedTitle: item.polishedTitle, polished: item.polished,
    score: item.score || entry.score,
  });
  persistCollection();
  renderCollection();
}
function toggleCollect(item) {
  const key = collectionKeyOf(item);
  const idx = state.collection.findIndex((e) => e.key === key);
  if (idx >= 0) {
    state.collection.splice(idx, 1);
    toast(t('collection.removed'));
  } else {
    item.body = readBody(item) || item.body;
    state.collection.push(snapshotOf(item));
    toast(t('collection.added', { total: state.collection.length }), 2600, true);
  }
  persistCollection();
  refreshCollectButtons();
  renderCollection();
  updateEdgeTab();
}
function copyItem(item) {
  item.body = readBody(item) || item.body;
  const hasTr = !!(item.translation || item.translationTitle);
  copyText(Core.buildCopyMarkdown(item, hasTr ? 'both' : 'orig', t('copy.source')),
    hasTr ? t('copy.copiedBilingual') : t('copy.copiedOriginal'));
}

function pill(label, onclick) {
  const b = document.createElement('button');
  b.className = 'pl-pill';
  b.textContent = label;
  b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); onclick(b); };
  return b;
}

function attachToolbar(item) {
  if (item.barHost?.isConnected) {
    // Connected but not rendered (hidden container / unrendered slot):
    // relocate instead of leaving the card looking unrecognized.
    if (isVisible(item.el) && !hostRendered(item, item.barHost)) {
      ensureHostRendered(item, item.barHost);
    }
    dedupeHosts(); return;
  }
  removeHostsFor(item, ['bar']);
  readBody(item);
  const bodyEl = item.bodyEl;
  if (item.kind === 'comment' && (!bodyEl || !isVisible(bodyEl))) return; // collapsed: wait until expanded
  const { host, root } = shadowHost('width:fit-content;max-width:100%;');
  tagHost(host, item, 'bar');
  const bar = document.createElement('div');
  bar.className = 'pl-bar';
  bar.plHost = host;
  root.appendChild(bar);
  // First design: Copy / Translate / + Collect, nothing else.
  item.copyBtn = pill(t('actions.copy'), () => copyItem(item));
  bar.appendChild(item.copyBtn);
  item.translateBtn = pill(
    item.translation || item.translationTitle
      ? (item.trHidden ? t('actions.showTranslation') : t('actions.hideTranslation'))
      : t('actions.translate'),
    (b) => translateItem(item, b, undefined, { userCancel: true }));
  bar.appendChild(item.translateBtn);
  item.collectBtn = pill(isCollected(item) ? t('actions.collected') : t('actions.collect'), () => toggleCollect(item));
  if (isCollected(item)) item.collectBtn.classList.add('pl-on');
  bar.appendChild(item.collectBtn);
  // Feed card order: title / title translation / bar / body / body
  // translation. Bar lives at the top of the text-body container (below
  // the title, above the snippet, never inside the title link); media
  // cards without a body container get it after the title assigned to
  // the text-body slot. Detail/comment: under the body.
  const bodyContainer = item.feed && !item.generic ? bodyContainerOf(item) : null;
  if (item.generic || isSearchPath()) {
    placeGenericHost(item, host, 'bar');
  } else if (bodyContainer) {
    host.removeAttribute('slot');
    const ref = bodyEl && bodyEl.parentElement === bodyContainer
      ? bodyEl : bodyContainer.firstChild;
    bodyContainer.insertBefore(host, ref);
  } else if (item.feed) {
    insertBelow(titleAnchor(item) || bodyEl, host, item.el, 'text-body');
  } else {
    insertBelow(bodyEl || titleAnchor(item), host, item.el,
      item.kind === 'post' ? 'text-body' : 'comment');
  }
  item.bar = bar;
  item.barHost = host;
  ensureHostRendered(item, host);
}

/* ---------- Collection panel (draggable floating panel) ---------- */
let slots = { title: '', intro: '', quotes: [] };
let lastCanvas = null;

function collectionItems() { return state.collection; }
function itemDisplayText(item) {
  return item.polished || item.translation || item.body || item.title || '';
}
function sourceLine() {
  const post = collectionItems().find((i) => i.kind === 'post') ||
    [...state.items.values()].find((i) => i.kind === 'post');
  if (!post) return t('copy.source') + ': Reddit';
  const parts = [];
  if (post.subreddit) parts.push('r/' + post.subreddit.replace(/^r\//, ''));
  if (post.author) parts.push('u/' + post.author.replace(/^u\//, ''));
  if (post.permalink) parts.push(post.permalink);
  return t('copy.source') + ': Reddit ' + parts.join(' · ');
}

/* Panel geometry + collapse state persist in storage.local (panelState),
   mirroring the reference panel remembering position/size/edge. */
function persistCollectionState() {
  try {
    chrome.storage.local.set({ panelState: {
      mode: state.panelMode, rect: state.panelRect, edge: state.panelEdge,
      iconEdge: state.iconEdge, iconTop: state.iconTop, view: state.view,
      heightUserSet: state.panelHeightUserSet,
    } });
  } catch { /* fixture stub */ }
}
function clampRect(r) {
  const maxW = Math.max(220, innerWidth - 24);
  const width = Math.max(240, Math.min(r.width || 320, 560, maxW));
  const rightGap = innerWidth >= 1600 ? 24 : 12;
  // Default expanded height ~88vh; a height the user set by resizing
  // (panelHeightUserSet) is respected, older saved heights are not.
  const wanted = (r.height && state.panelHeightUserSet)
    ? r.height : Math.round(innerHeight * 0.88);
  const height = Math.max(240, Math.min(innerHeight - 24, wanted));
  return {
    width, height,
    left: Math.max(8, Math.min(innerWidth - width - 8,
      r.left ?? innerWidth - width - rightGap)),
    top: Math.max(12, Math.min(Math.max(12, innerHeight - height - 12), r.top ?? 12)),
  };
}
function applyRect(r) {
  panel.style.left = r.left + 'px';
  panel.style.top = r.top + 'px';
  panel.style.right = 'auto';
  panel.style.width = r.width + 'px';
  panel.style.height = r.height ? r.height + 'px' : 'min(88vh,calc(100vh - 24px))';
}
function currentRect() {
  const b = panel.getBoundingClientRect();
  return { left: b.left, top: b.top, width: b.width, height: b.height };
}

function openCollection(view) {
  if (!hasConsent()) { showConsentCard(); return; }
  closeLangMenu();
  if (!panel) buildCollection();
  const wasIcon = state.panelMode !== 'expanded';
  state.panelMode = 'expanded';
  panel.classList.remove('pl-edge-hidden');
  delete panel.dataset.edge;
  const rect = clampRect(state.panelRect || {});
  state.panelRect = rect;
  panel.style.display = 'flex';
  if (wasIcon) {
    // Expand from the circle's position/size, then transition to full geometry.
    const tb = collectionTab?.getBoundingClientRect();
    applyRect(tb ? { left: tb.left, top: tb.top, width: 56, height: 56 }
      : { ...rect, width: 56, height: 56 });
    panel.style.opacity = '.6';
    setTimeout(() => { applyRect(rect); panel.style.opacity = ''; }, 40);
  } else {
    applyRect(rect);
  }
  renderCollection();
  showView(view || state.view || 'translate');
  updateEdgeTab();
  persistCollectionState();
}

/* Collapse to the draggable edge icon (animated shrink first). */
function collapseCollection() {
  if (panel && state.panelMode === 'expanded') state.panelRect = clampRect(currentRect());
  state.panelMode = 'icon';
  updateEdgeTab();
  persistCollectionState();
  if (!panel) return;
  const rect = state.panelRect;
  panel.style.width = '56px';
  panel.style.height = '56px';
  panel.style.borderRadius = '50%';
  panel.style.opacity = '.5';
  setTimeout(() => {
    if (state.panelMode !== 'icon') return;
    panel.style.display = 'none';
    panel.style.opacity = '';
    panel.style.borderRadius = '';
    if (rect) applyRect(rect); // ready for next expand
  }, 190);
}

/* Edge snap/tuck: collapse to the floating round button (56px circle).
   Never a blank or invisible strip — the tab is always fully visible. */
function tuckCollection(edge) {
  if (panel && state.panelMode === 'expanded') state.panelRect = clampRect(currentRect());
  state.panelEdge = edge;
  if (edge === 'left' || edge === 'right') state.iconEdge = edge;
  if (state.panelRect) state.iconTop = state.panelRect.top;
  state.panelMode = 'icon';
  if (panel) {
    panel.classList.remove('pl-edge-hidden');
    delete panel.dataset.edge;
    panel.style.display = 'none';
    panel.style.opacity = '';
    if (state.panelRect) applyRect(state.panelRect);
  }
  updateEdgeTab();
  persistCollectionState();
}
function nearestEdge(rect) {
  const d = {
    left: rect.left, right: innerWidth - (rect.left + rect.width),
    top: rect.top, bottom: innerHeight - (rect.top + rect.height),
  };
  return Object.entries(d).sort((a, b) => a[1] - b[1])[0];
}

/* Collapsed icon/tab: draggable, snaps to nearest left/right edge on
   release (edge snap), plain click (no drag) expands the panel. */
let tabDraggedAt = 0;
function placeIcon() {
  if (!collectionTab) return;
  collectionTab.dataset.edge = state.iconEdge;
  const top = typeof state.iconTop === 'number'
    ? state.iconTop : Math.round(innerHeight * 0.38);
  collectionTab.style.top =
    Math.max(8, Math.min(Math.max(8, innerHeight - 64), top)) + 'px';
  if (state.iconEdge === 'left') {
    collectionTab.style.left = '12px';
    collectionTab.style.right = 'auto';
  } else {
    collectionTab.style.left = 'auto';
    collectionTab.style.right = '12px';
  }
}
let langMenu = null;
let suppressTabClickAt = 0;
function closeLangMenu() {
  if (langMenu) { langMenu.remove(); langMenu = null; }
  if (collectionTab) collectionTab.setAttribute('aria-expanded', 'false');
  removeEventListener('pointerdown', langMenuOutside, true);
  removeEventListener('keydown', langMenuKeys, true);
}
function langMenuOutside(e) {
  if (!eventInside(e, '.pl-langmenu,#pl-panel-tab')) closeLangMenu();
}
function langMenuKeys(e) {
  if (e.key === 'Escape') { e.preventDefault(); closeLangMenu(); collectionTab?.focus(); }
}
async function selectTargetLanguage(preset) {
  closeLangMenu();
  const cur = Core.resolveTarget(state.settings, browserLang());
  if (cur.code === preset.code) return;
  await saveSettings({ targetCode: preset.code, targetLang: preset.name, targetCustom: '' });
  state.packStatus = { state: 'unknown', source: '', target: preset.code };
  setLastStatus(t('panel.langChanged', { name: preset.name }));
  const translated = visibleItems().filter((i) => i.translation || i.translationTitle);
  if (!translated.length) { translatePage(); return; }
  for (const item of translated) {
    await translateItem(item, item.translateBtn,
      item.engineUsed || undefined, { force: true, quiet: true });
  }
}
function openLangMenu() {
  if (!hasConsent()) { showConsentCard(); return; }
  if (langMenu?.isConnected) { closeLangMenu(); return; }
  closeLangMenu();
  const menu = document.createElement('div');
  menu.className = 'pl-langmenu';
  menu.setAttribute('role', 'menu');
  const title = document.createElement('div');
  title.className = 'pl-lang-title';
  title.textContent = t('panel.langMenuTitle');
  menu.appendChild(title);
  const cur = Core.resolveTarget(state.settings, browserLang());
  for (const preset of Core.LANG_PRESETS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitemradio');
    b.setAttribute('aria-checked', preset.code === cur.code ? 'true' : 'false');
    if (preset.code === cur.code) b.classList.add('pl-on');
    b.dataset.langCode = preset.code;
    const check = document.createElement('span');
    check.className = 'pl-lang-check';
    check.textContent = preset.code === cur.code ? '✓' : '';
    const name = document.createElement('span');
    name.className = 'pl-lang-name';
    name.textContent = preset.name;
    const code = document.createElement('span');
    code.className = 'pl-lang-code';
    code.textContent = preset.code;
    b.append(check, name, code);
    b.addEventListener('click', () => selectTargetLanguage(preset));
    menu.appendChild(b);
  }
  overlay().appendChild(menu);
  langMenu = menu;
  const rect = collectionTab.getBoundingClientRect();
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  const left = state.iconEdge === 'left'
    ? Math.min(innerWidth - mw - 12, rect.right + 10)
    : Math.max(12, rect.left - mw - 10);
  menu.style.left = left + 'px';
  menu.style.top = Math.max(12, Math.min(innerHeight - mh - 12, rect.top - 8)) + 'px';
  collectionTab.setAttribute('aria-expanded', 'true');
  addEventListener('pointerdown', langMenuOutside, true);
  addEventListener('keydown', langMenuKeys, true);
  (menu.querySelector('button.pl-on') || menu.querySelector('button'))?.focus();
}
function updateEdgeTab() {
  // The edge icon is the way into the panel (Collection + Settings), so it
  // is always there while the panel is collapsed.
  const show = state.panelMode !== 'expanded';
  if (!show) { if (collectionTab) collectionTab.style.display = 'none'; return; }
  if (collectionTab && !collectionTab.isConnected) overlay().appendChild(collectionTab);
  if (!collectionTab) {
    collectionTab = document.createElement('button');
    collectionTab.id = 'pl-panel-tab';
    collectionTab.title = t('panel.expandHint');
    collectionTab.setAttribute('aria-label', t('panel.expandHint'));
    collectionTab.setAttribute('aria-haspopup', 'menu');
    collectionTab.setAttribute('aria-expanded', 'false');
    collectionTab.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      suppressTabClickAt = Date.now();
      closeLangMenu();
      openCollection();
    });
    collectionTab.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      suppressTabClickAt = Date.now();
      if (e.shiftKey) { closeLangMenu(); openCollection(); }
      else openLangMenu();
    });
    collectionTab.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const startX = e.clientX, startY = e.clientY;
      const rect = collectionTab.getBoundingClientRect();
      let lastX = startX, lastY = startY;
      let dragging = false;
      let longPressed = false;
      let raf = 0;
      // Long-press opens the panel ONLY if the pointer stayed put:
      // crossing the drag threshold cancels it, so dragging can never
      // pop Settings open mid-drag.
      const longTimer = setTimeout(() => {
        if (dragging || Math.hypot(lastX - startX, lastY - startY) > 6) return;
        longPressed = true;
        suppressTabClickAt = Date.now();
        closeLangMenu();
        openCollection();
      }, 600);
      try { collectionTab.setPointerCapture(e.pointerId); } catch { /* synthetic */ }
      const applyTransform = () => {
        raf = 0;
        const tx = Math.max(-rect.left, Math.min(innerWidth - 56 - rect.left, lastX - startX));
        const ty = Math.max(-rect.top, Math.min(innerHeight - 56 - rect.top, lastY - startY));
        collectionTab.style.transform =
          'translate(' + tx + 'px,' + ty + 'px) scale(1.06)';
      };
      const move = (ev) => {
        lastX = ev.clientX; lastY = ev.clientY;
        if (!dragging) {
          if (Math.hypot(lastX - startX, lastY - startY) <= 6) return;
          dragging = true;
          clearTimeout(longTimer);
          closeLangMenu();
          // No transition during drag; move by transform only (no
          // left/top layout thrash), throttled to animation frames.
          collectionTab.classList.add('pl-dragging');
          collectionTab.style.willChange = 'transform';
        }
        if (!raf) raf = requestAnimationFrame(applyTransform);
      };
      const up = (ev) => {
        clearTimeout(longTimer);
        if (raf) cancelAnimationFrame(raf);
        collectionTab.removeEventListener('pointermove', move);
        collectionTab.removeEventListener('pointerup', up);
        collectionTab.removeEventListener('pointercancel', up);
        if (longPressed || !dragging) {
          collectionTab.classList.remove('pl-dragging');
          collectionTab.style.transform = '';
          collectionTab.style.willChange = '';
          return; // click handler opens language menu
        }
        // Release after drag: snap to nearest edge (transition back on
        // for the snap only), and suppress the click/language menu.
        tabDraggedAt = Date.now();
        suppressTabClickAt = Date.now();
        const finalTop = Math.max(8, Math.min(innerHeight - 64,
          rect.top + Math.max(-rect.top,
            Math.min(innerHeight - 56 - rect.top, ev.clientY - startY))));
        state.iconEdge = ev.clientX < innerWidth / 2 ? 'left' : 'right';
        state.iconTop = finalTop;
        collectionTab.classList.remove('pl-dragging');
        collectionTab.style.transform = '';
        collectionTab.style.willChange = '';
        placeIcon();
        persistCollectionState();
      };
      collectionTab.addEventListener('pointermove', move);
      collectionTab.addEventListener('pointerup', up);
      collectionTab.addEventListener('pointercancel', up);
    });
    collectionTab.addEventListener('click', () => {
      if (Date.now() - tabDraggedAt < 250) return; // was a drag, not a click
      if (Date.now() - suppressTabClickAt < 400) return; // long-press/right-click/keyboard
      openLangMenu();
    });
    overlay().appendChild(collectionTab);
  }
  if (langMenu && !langMenu.isConnected) langMenu = null;
  collectionTab.title = t('panel.expandHint');
  collectionTab.setAttribute('aria-label', t('panel.expandHint'));
  collectionTab.innerHTML = '';
  const mark = document.createElement('span');
  mark.className = 'pl-tab-mark';
  mark.innerHTML = '<svg viewBox="52 42 406 466" width="30" height="34" aria-hidden="true">' +
    '<rect x="158" y="72" width="272" height="368" rx="38" fill="var(--pl-mark-back)"/>' +
    '<rect x="82" y="112" width="272" height="368" rx="38" fill="var(--pl-mark-front)" stroke="var(--pl-mark-stroke)" stroke-width="14"/>' +
    '<path d="M282 112 h52 v104 l-26 -22 l-26 22 z" fill="var(--pl-accent)"/>' +
    '<rect x="120" y="172" width="128" height="28" rx="14" fill="var(--pl-mark-title)"/>' +
    '<rect x="120" y="240" width="196" height="21" rx="10.5" fill="var(--pl-mark-line)"/>' +
    '<rect x="120" y="284" width="196" height="21" rx="10.5" fill="var(--pl-mark-line)"/>' +
    '<rect x="120" y="328" width="128" height="21" rx="10.5" fill="var(--pl-mark-line)"/>' +
    '<rect x="120" y="392" width="92" height="34" rx="17" fill="var(--pl-accent)"/>' +
    '<circle cx="142" cy="409" r="7" fill="#fff7ed"/></svg>';
  collectionTab.append(mark);
  if (state.collection.length) {
    const badge = document.createElement('span');
    badge.className = 'pl-tab-badge';
    badge.textContent = String(state.collection.length);
    collectionTab.appendChild(badge);
  }
  collectionTab.style.display = 'flex';
  collectionTab.style.opacity = '1';
  collectionTab.style.visibility = 'visible';
  collectionTab.style.pointerEvents = 'auto';
  placeIcon();
}

function showView(name) {
  if (!panel) return;
  if (state.view === 'polish' && name !== 'polish') applyPolishedResult();
  state.view = ['translate', 'collection', 'settings', 'polish', 'image'].includes(name) ? name : 'translate';
  panel.querySelectorAll('.pl-pn-view').forEach((v) =>
    v.classList.toggle('pl-on', v.dataset.view === state.view));
  panel.querySelector('[data-act="back"]').style.visibility =
    (state.view === 'polish' || state.view === 'image') ? 'visible' : 'hidden';
  const activeTab = (state.view === 'polish' || state.view === 'image')
    ? 'collection' : state.view;
  panel.querySelectorAll('[data-nav]').forEach((b) => {
    b.classList.toggle('pl-on', b.dataset.nav === activeTab);
    b.setAttribute('aria-selected', b.dataset.nav === activeTab ? 'true' : 'false');
  });
  const title = panel.querySelector('.pl-pn-title');
  title.textContent = state.view === 'polish' ? t('polish.title')
    : state.view === 'image' ? t('image.title')
    : state.view === 'settings' ? t('panel.settings')
    : state.view === 'translate' ? 'PostLingo'
    : t('panel.title', { total: state.collection.length });
  if (state.view === 'polish') syncPolishedResult();
  if (state.view === 'settings') { renderSettings(); refreshPackStatus(); }
  if (state.view === 'translate') { renderEngineSegs(); scan(); refreshPackStatus(); }
  updateSummary();
  persistCollectionState();
}

/* Persist a settings patch (shared with popup via storage) and apply
   live. Serialized: rapid toggles (Original→Bilingual) must not let an
   earlier async save overwrite a later one. */
let saveChain = Promise.resolve();
function saveSettings(patch) {
  state.settings = { ...state.settings, ...patch };
  saveChain = saveChain.then(async () => {
    try {
      const stored = await chrome.storage.local.get('settings');
      await chrome.storage.local.set({
        settings: { ...Core.DEFAULTS, ...(stored.settings || {}), ...patch },
      });
    } catch { /* fixture stub */ }
  });
  return saveChain;
}

function presetLabel(key) {
  if (key === 'openai-compatible') return t('presets.openaiCompatible');
  if (key === 'ollama') return t('presets.ollamaLocal');
  if (key === 'custom') return t('presets.custom');
  return Core.PRESETS[key].label;
}

/* Engine choice lives at the top of the Translate tab (and mirrored in
   Settings); keep every copy's selected state in sync. */
function renderEngineSegs() {
  if (!panel) return;
  panel.querySelectorAll('.pl-set-engine button').forEach((b) =>
    b.classList.toggle('pl-on', b.dataset.engine === (state.settings.engine || 'auto')));
}

/* Fill the in-panel Settings view from current settings. */
function renderSettings() {
  if (!panel) return;
  const s = state.settings;
  const q = (sel) => panel.querySelector(sel);
  q('.pl-set-uilang').value = s.uiLang || 'en';
  const target = q('.pl-set-target');
  target.innerHTML = Core.LANG_PRESETS
    .map((l) => `<option value="${l.code}">${l.name} (${l.code})</option>`).join('');
  target.value = Core.resolveTarget(s, browserLang()).code;
  if (!target.value) target.selectedIndex = 0;
  const source = q('.pl-set-source');
  source.innerHTML = '<option value="auto">' + t('translateTab.autoDetect') + '</option>' +
    Core.LANG_PRESETS.map((l) => `<option value="${l.code}">${l.name} (${l.code})</option>`).join('');
  source.value = s.sourceLang || 'auto';
  renderEngineSegs();
  panel.querySelectorAll('[data-mode]').forEach((b) =>
    b.classList.toggle('pl-on', b.dataset.mode === state.mode));
  const autoEl = q('.pl-set-auto');
  if (autoEl) autoEl.checked = !!s.autoTranslate;
  const provider = q('.pl-set-provider');
  provider.innerHTML = Object.keys(Core.PRESETS)
    .map((k) => `<option value="${k}">${presetLabel(k)}</option>`).join('');
  provider.value = Core.normalizeProvider(s.provider);
  if (document.activeElement !== q('.pl-set-baseurl')) q('.pl-set-baseurl').value = s.baseUrl || '';
  if (document.activeElement !== q('.pl-set-model')) q('.pl-set-model').value = s.model || '';
  if (document.activeElement !== q('.pl-set-apikey')) q('.pl-set-apikey').value = s.apiKey || '';
}

/* Built-in pack status line + download button state in Settings. */
async function refreshPackStatus() {
  if (!panel) return;
  const el = panel.querySelector('.pl-set-pack');
  const btn = panel.querySelector('[data-act="download-pack"]');
  if (!el || !btn) return;
  const sample = pageSampleText();
  const pre = await builtinPreflight(sample);
  panel.dataset.packSource = pre.source || '';
  panel.dataset.packTarget = pre.target || '';
  if (pre.state === 'ready') {
    el.textContent = pre.source
      ? t('settings.packReady', { source: pre.source, target: pre.target })
      : t('translateTab.builtinAvailable');
    el.className = 'pl-set-status pl-set-pack pl-ok';
    btn.disabled = true;
  } else if (pre.state === 'needs-download') {
    el.textContent = t('download.needed', { source: pre.source || 'auto', target: pre.target });
    el.className = 'pl-set-status pl-set-pack';
    btn.disabled = false;
  } else if (pre.status === 'unsupported' || pre.status === 'unavailable') {
    el.textContent = t(pre.status === 'unsupported'
      ? 'translateTab.builtinUnsupported' : 'translateTab.builtinUnavailable');
    el.className = 'pl-set-status pl-set-pack pl-err';
    btn.disabled = true;
  } else {
    el.textContent = t('settings.packUnknown');
    el.className = 'pl-set-status pl-set-pack';
    btn.disabled = false;
  }
}

function pageSampleText() {
  const post = [...state.items.values()].find((i) => i.kind === 'post');
  if (post && (post.title || post.body)) return post.title || post.body;
  const first = [...state.items.values()].find((i) => i.body);
  return first ? first.body : '';
}

/* Live status on the Translate tab: detected count, engine, pack
   state and the last result/error in plain language. */
function updateSummary() {
  if (!panel) return;
  const el = panel.querySelector('.pl-pn-summary');
  const statusEl = panel.querySelector('.pl-pn-status');
  const { posts, comments, updatedAt } = state.pageStats;
  if (el) {
    const when = !updatedAt || Date.now() - updatedAt < 45000
      ? t('panel.justNow')
      : new Date(updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const text = /\/wiki(\/|$)/.test(location.pathname)
      ? t('panel.wikiSummary', { posts, when })
      : comments === 0 && posts !== 1
      ? t('panel.feedSummary', { posts, when })
      : t(posts === 1 ? 'panel.pageSummary' : 'panel.pageSummaryPlural',
          { posts, comments, when });
    if (el.textContent !== text) el.textContent = text;
  }
  if (statusEl) {
    const lines = [
      t('panel.engineStatus', { engine: engineStatusLabel() }),
      packStatusLabel(),
      t('panel.lastStatus', { text: state.lastStatus || t('panel.readyStatus') }),
    ];
    const text = lines.join(' · ');
    if (statusEl.textContent !== text) statusEl.textContent = text;
  }
  const laterBtn = panel.querySelector('[data-act="download-pack-later"]');
  if (laterBtn) laterBtn.hidden = state.packStatus?.state !== 'needs-download';
}

function visibleItems() {
  scan();
  const items = [...state.items.values()].filter((item) => {
    if (!item.el.isConnected || !isVisible(item.el)) return false;
    const body = readBody(item);
    if (item.kind === 'comment' && !body) return false; // collapsed/hidden
    if (item.kind === 'post' && !item.title && !body) return false;
    return true;
  });
  items.sort((a, b) =>
    (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);
  return items;
}

/* One click: translate the post + every currently visible comment.
   Sequential (kind to rate limits), with progress + cancel. If the
   built-in pack needs its one-time download, pause on a download card
   and resume automatically when the pack lands. */
async function translatePage(opts = {}) {
  if (state.pageRun) return;
  if (!panel) buildCollection();
  const all = visibleItems();
  const items = all.filter((i) =>
    !i.translation && !i.translationTitle && !i.queued && !i.busy && !i.starting);
  if (!all.length) {
    setLastStatus(t('panel.noItemsStatus'));
    if (!opts.silent) toast(t('panel.noItemsStatus'), 4200);
    if (!opts.silent) openCollection('translate');
    return;
  }
  if (!items.length) {
    // Silent entry run: everything is already queued/translated by
    // scan's auto-translate — that is success, not a toast.
    setLastStatus(t('panel.alreadyTranslatedStatus', { total: all.length }));
    if (!opts.silent) toast(t('panel.alreadyTranslatedStatus', { total: all.length }));
    return;
  }
  if ((state.settings.engine || 'auto') !== 'own') {
    const sample = items[0].kind === 'post' ? (items[0].title || items[0].body) : items[0].body;
    const pre = await builtinPreflight(sample);
    if (pre.state === 'needs-download') {
      // One sample needing a pack (es in an en thread) must not block
      // the whole page: show the card once, then translate the rest;
      // pack-needing items defer and retry after download.
      if (state.packCardShown) {
        return translatePageWithEngine(null, items);
      }
      state.packCardShown = true;
      if (opts.silent) {
        // Auto-translate after consent: floating download card, panel stays shut.
        const card = document.createElement('div');
        card.className = 'pl-tr pl-dl-float';
        overlay().appendChild(card);
        showDownloadCard(card, pre,
          () => { card.remove(); translatePage({ silent: true }); },
          () => { card.remove(); translatePageWithEngine('own'); });
        const dismiss = document.createElement('button');
        dismiss.className = 'pl-pill'; dismiss.textContent = '✕';
        dismiss.title = t('actions.cancel');
        dismiss.addEventListener('click', () => {
          card.remove();
          setLastStatus(t('panel.downloadStatus')); // status line keeps the way back
          toast(t('panel.downloadStatus'), 4200);
        });
        dismiss.addEventListener('click', () => { state.packCardShown = false; });
        card.appendChild(dismiss);
        return translatePageWithEngine(null, items);
      }
      const slot = panel.querySelector('.pl-pn-dlslot');
      const card = document.createElement('div');
      card.className = 'pl-tr';
      slot.innerHTML = '';
      slot.appendChild(card);
      showDownloadCard(card, pre,
        () => { slot.innerHTML = ''; translatePage(); },
        () => { slot.innerHTML = ''; translatePageWithEngine('own'); });
      openCollection('translate');
      return translatePageWithEngine(null, items);
    }
    if ((pre.status === 'unsupported' || pre.status === 'unavailable') &&
        (state.settings.engine || 'auto') === 'auto' && !hasOwnAI()) {
      setLastStatus(t('panel.noEngineStatus'));
    }
  }
  return translatePageWithEngine(null, items);
}

async function translatePageWithEngine(engineOverride, preItems) {
  if (state.pageRun) return;
  const target = Core.resolveTarget(state.settings, browserLang());
  const allItems = preItems || visibleItems().filter((i) => !i.translation && !i.translationTitle);
  const items = allItems.filter((i) => {
    const text = i.kind === 'post' ? (i.title || i.body) : i.body;
    const bodyText = i.kind === 'post' ? i.body : '';
    // Already in target language (and no foreign body): skip, no box.
    return !(looksLikeTarget(text, target.code) &&
      (!bodyText || looksLikeTarget(bodyText, target.code)));
  });
  const skippedTarget = allItems.length - items.length;
  if (!items.length && skippedTarget) {
    const msg = t('panel.alreadyTargetStatus', { total: skippedTarget });
    setLastStatus(msg); toast(msg);
    return;
  }
  if (!items.length) {
    setLastStatus(t('panel.noItemsStatus'));
    toast(t('panel.noItemsStatus'), 4200);
    return;
  }
  const run = { done: 0, total: items.length, cancelled: false, currents: new Set() };
  state.pageRun = run;
  const btn = panel.querySelector('[data-act="translate-page"]');
  const progress = panel.querySelector('.pl-pn-progress');
  const barFill = progress.querySelector('.pl-pn-bar i');
  const count = progress.querySelector('.pl-pn-count');
  btn.disabled = true;
  progress.classList.add('pl-on');
  const render = () => {
    btn.textContent = t('panel.translatingPage', { done: run.done, total: run.total });
    count.textContent = run.done + '/' + run.total;
    barFill.style.width = Math.round(run.done / run.total * 100) + '%';
  };
  render();
  let needsDownload = false;
  let failures = 0;
  let lastError = '';
  progressAdd(items.length);
  await runPool(items, async (item) => {
    try {
      if (run.cancelled) return;
      if (!item.el.isConnected) return;
      run.currents.add(item);
      const res = await translateItem(item, item.translateBtn || btn, engineOverride,
        { force: true, quiet: true });
      if (res?.needsDownload) { needsDownload = true; deferForPack(item); return; }
      if (!res?.ok && !res?.skipped && !res?.busy && !res?.cancelled) { failures++; lastError = res?.error || lastError; }
    } finally {
      run.currents.delete(item);
      run.done++;
      render();
      progressDone();
    }
  });
  state.pageRun = null;
  btn.disabled = false;
  btn.textContent = t('panel.translatePage');
  progress.classList.remove('pl-on');
  if (needsDownload) {
    // Rest of the page already translated; deferred items retry from
    // onPackDownloaded once the pack lands.
    setLastStatus(t('panel.downloadStatus'));
  } else if (run.cancelled) {
    setLastStatus(t('translation.cancelled'));
  } else if (failures && failures >= run.done) {
    setLastStatus(lastError || t('panel.noEngineStatus'));
    toast(lastError || t('panel.noEngineStatus'), 4200);
  } else if (!run.cancelled) {
    const msg = skippedTarget
      ? t('panel.translatePageDoneSkipped',
          { total: run.done - failures, skipped: skippedTarget })
      : t('panel.translatePageDone', { total: run.done - failures });
    setLastStatus(msg);
    toast(msg, 2600, true);
  }
}

function buildCollection() {
  panel = document.createElement('div');
  panel.id = 'pl-panel';
  panel.innerHTML = `
    <div class="pl-pn-head" title="${t('panel.dragHint')}">
      <button class="pl-pn-icon-btn" data-act="back" title="${t('actions.back')}" style="visibility:hidden">←</button>
      <span class="pl-pn-grip">⋮⋮</span>
      <span class="pl-pn-title"></span>
      <button class="pl-pn-icon-btn" data-act="tuck" title="${t('panel.tuckHint')}">⇤</button>
      <button class="pl-pn-icon-btn" data-act="collapse" title="${t('panel.collapseHint')}">»</button>
    </div>
    <div class="pl-pn-tabs" role="tablist">
      <button data-nav="translate" role="tab">${t('panel.tabTranslate')}</button>
      <button data-nav="collection" role="tab">${t('panel.collection')}</button>
      <button data-nav="settings" role="tab">${t('panel.settings')}</button>
    </div>
    <div class="pl-pn-panes">
      <section class="pl-pn-view" data-view="translate">
        <div class="pl-translate-top">
          <div class="pl-set-field"><span>${t('translateTab.engine')}</span>
            <div class="pl-seg pl-set-engine pl-translate-engine">
              <button data-engine="auto">${t('translateTab.engineAuto')}</button>
              <button data-engine="builtin">${t('translateTab.engineBuiltin')}</button>
              <button data-engine="own">${t('translateTab.engineOwn')}</button>
            </div></div>
          <button class="pl-btn pl-primary" data-act="translate-page">${t('panel.translatePage')}</button>
          <div class="pl-seg pl-translate-mode" role="group" aria-label="${t('settings.displayMode')}">
            <button data-mode="orig">${t('mode.original')}</button>
            <button data-mode="both">${t('mode.bilingual')}</button>
            <button data-mode="trans">${t('mode.translation')}</button>
          </div>
          <div class="pl-pn-progress">
            <span class="pl-pn-bar"><i></i></span>
            <span class="pl-pn-count"></span>
            <button class="pl-btn" data-act="cancel-page">${t('actions.cancel')}</button>
          </div>
          <div class="pl-pn-summary"></div>
          <div class="pl-pn-status" aria-live="polite"></div>
          <div class="pl-pn-dlslot"></div>
          <button class="pl-btn" data-act="download-pack-later" hidden>${t('download.button')}</button>
          <div class="pl-set-row">
            <div><div class="pl-set-t">${t('panel.autoTranslate')}</div>
            <div class="pl-set-d">${t('panel.autoTranslateDesc')}</div></div>
            <label class="pl-switch"><input type="checkbox" class="pl-set-auto"><i></i></label>
          </div>
        </div>
      </section>
      <section class="pl-pn-view" data-view="collection">
        <div class="pl-pn-list"></div>
        <div class="pl-pn-row">
          <button class="pl-btn pl-primary" data-act="copy-all">${t('actions.copyAll')}</button>
          <button class="pl-btn" data-act="export">${t('actions.exportMd')}</button>
          <button class="pl-btn" data-act="clear">${t('actions.clear')}</button>
        </div>
        <div class="pl-pn-row">
          <button class="pl-btn" data-act="go-polish">${t('actions.polish')}</button>
          <button class="pl-btn" data-act="go-image">${t('actions.makeImage')}</button>
        </div>
        <p class="pl-pn-note">${t('panel.note')}</p>
      </section>
      <section class="pl-pn-view" data-view="settings">
        <div class="pl-set-field"><span>${t('settings.uiLanguage')}</span>
          <select class="pl-set-uilang">
            <option value="en">English</option><option value="zh">中文</option><option value="ja">日本語</option>
          </select></div>
        <div class="pl-set-field"><span>${t('settings.targetLanguage')}</span>
          <select class="pl-set-target"></select></div>
        <div class="pl-set-field"><span>${t('settings.sourceLanguage')}</span>
          <select class="pl-set-source"></select></div>
        <div class="pl-set-field"><span>${t('settings.engine')}</span>
          <div class="pl-seg pl-set-engine">
            <button data-engine="auto">${t('translateTab.engineAuto')}</button>
            <button data-engine="builtin">${t('translateTab.engineBuiltin')}</button>
            <button data-engine="own">${t('translateTab.engineOwn')}</button>
          </div></div>
        <div class="pl-pn-sec">${t('settings.packStatus')}</div>
        <div class="pl-set-status pl-set-pack"></div>
        <div class="pl-pn-row">
          <button class="pl-btn" data-act="download-pack">${t('settings.packDownload')}</button>
        </div>
        <div class="pl-set-dlslot"></div>
        <div class="pl-pn-sec">${t('settings.aiService')}</div>
        <div class="pl-set-field"><span>${t('settings.aiService')}</span>
          <select class="pl-set-provider"></select></div>
        <div class="pl-set-field"><span>Base URL</span>
          <input class="pl-set-baseurl" type="text" spellcheck="false" placeholder="https://api.example.com/v1"></div>
        <div class="pl-set-field"><span>${t('settings.model')}</span>
          <input class="pl-set-model" type="text" spellcheck="false" placeholder="${t('settings.modelPlaceholder')}"></div>
        <div class="pl-set-field"><span>API Key</span>
          <input class="pl-set-apikey" type="password" spellcheck="false" autocomplete="off" placeholder="${t('settings.apiKeyPlaceholder')}"></div>
        <div class="pl-pn-row">
          <button class="pl-btn" data-act="test-ai">${t('settings.testConnection')}</button>
          <button class="pl-btn pl-primary" data-act="save-ai">${t('actions.save')}</button>
        </div>
        <div class="pl-set-status pl-set-aistatus"></div>
        <p class="pl-pn-note">${t('settings.aiQuickNote')}</p>
        <div class="pl-pn-row">
          <button class="pl-btn" data-act="open-popup">${t('settings.openPopup')}</button>
        </div>
      </section>
      <section class="pl-pn-view" data-view="polish">
        <div class="pl-pn-sec">${t('polish.style')}</div>
        <textarea class="pl-pn-style" rows="3"></textarea>
        <div class="pl-pn-row">
          <button class="pl-btn pl-primary" data-act="polish-all">${t('polish.run')}</button>
        </div>
        <div class="pl-pn-sec">${t('polish.result')}</div>
        <textarea class="pl-pn-polished" rows="8" placeholder="${t('polish.resultPlaceholder')}"></textarea>
        <div class="pl-pn-row">
          <button class="pl-btn" data-act="copy-polished">${t('polish.copy')}</button>
        </div>
        <p class="pl-pn-note">${t('polish.note')}</p>
      </section>
      <section class="pl-pn-view" data-view="image">
        <div class="pl-pn-sec">${t('image.templateSize')}</div>
        <div class="pl-pn-selrow">
          <select class="pl-pn-style-sel">
            <option value="warm">${t('image.warm')}</option><option value="dark">${t('image.dark')}</option>
          </select>
          <select class="pl-pn-ratio-sel">
            <option value="3:4">${t('image.ratio34')}</option><option value="1:1">${t('image.ratio11')}</option><option value="long">${t('image.ratioLong')}</option>
          </select>
        </div>
        <div class="pl-pn-row">
          <button class="pl-btn" data-act="condense">${t('image.condense')}</button>
          <button class="pl-btn" data-act="direct">${t('image.direct')}</button>
        </div>
        <canvas id="pl-preview" hidden></canvas>
        <details class="pl-pn-edit">
          <summary>${t('image.editText')}</summary>
          <input class="pl-pn-imgtitle" placeholder="${t('image.titlePlaceholder')}">
          <textarea class="pl-pn-intro" rows="3" placeholder="${t('image.bodyPlaceholder')}"></textarea>
          <textarea class="pl-pn-quotes" rows="4" placeholder="${t('image.quotesPlaceholder')}"></textarea>
          <div class="pl-pn-row"><button class="pl-btn" data-act="rerender">${t('image.rerender')}</button></div>
        </details>
        <div class="pl-pn-row">
          <button class="pl-btn" data-act="copy-img" disabled>${t('image.copyImage')}</button>
          <button class="pl-btn pl-primary" data-act="download" disabled>${t('image.downloadPng')}</button>
        </div>
        <p class="pl-pn-note">${t('image.note')}</p>
      </section>
    </div>`;
  panel.style.display = 'none'; // built hidden; only openCollection shows it
  overlay().appendChild(panel);
  panel.querySelector('.pl-pn-style').value =
    state.settings.polishPrompt || t('polish.defaultPrompt');
  panel.querySelector('.pl-pn-style-sel').value = state.settings.templateStyle;
  panel.querySelector('.pl-pn-ratio-sel').value = state.settings.templateRatio;

  // Persist polish style as it is edited (settings themselves stay in popup).
  panel.querySelector('.pl-pn-style').addEventListener('change', (e) => {
    state.settings.polishPrompt = e.target.value;
    try {
      chrome.storage.local.get('settings').then((stored) =>
        chrome.storage.local.set({ settings: { ...(stored.settings || {}), polishPrompt: e.target.value } }));
    } catch { /* fixture stub */ }
  });

  // Settings view wiring: everything applies live via storage.
  const q = (sel) => panel.querySelector(sel);
  q('.pl-set-uilang').addEventListener('change', (e) => saveSettings({ uiLang: e.target.value }));
  q('.pl-set-target').addEventListener('change', (e) => {
    const code = e.target.value;
    const preset = Core.LANG_PRESETS.find((l) => l.code === code);
    saveSettings({ targetCode: code, targetCustom: '', targetLang: preset ? preset.name : code });
    state.builtinReady.clear();
    refreshPackStatus();
  });
  q('.pl-set-source').addEventListener('change', (e) => {
    saveSettings({ sourceLang: e.target.value });
    state.builtinReady.clear();
    refreshPackStatus();
  });
  panel.querySelectorAll('.pl-set-engine button').forEach((b) => {
    b.onclick = () => { saveSettings({ engine: b.dataset.engine }); renderEngineSegs(); renderSettings(); };
  });
  panel.querySelectorAll('.pl-translate-mode button').forEach((b) => {
    b.onclick = () => {
      state.mode = b.dataset.mode;
      saveSettings({ displayMode: b.dataset.mode, bilingual: b.dataset.mode !== 'orig' });
      applyMode();
    };
  });
  applyMode();
  q('.pl-set-auto').addEventListener('change', (e) => {
    saveSettings({ autoTranslate: e.target.checked });
    if (e.target.checked) translatePage(); // catch up on what's already here
  });
  q('.pl-set-provider').addEventListener('change', (e) => {
    const preset = Core.PRESETS[e.target.value];
    if (preset?.baseUrl) q('.pl-set-baseurl').value = preset.baseUrl;
    if (preset?.model) q('.pl-set-model').value = preset.model;
    saveSettings({ provider: e.target.value });
  });

  panel.addEventListener('click', async (e) => {
    const nav = e.target.closest('[data-nav]');
    if (nav) { showView(nav.dataset.nav); return; }
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'translate-page') translatePage();
    else if (act === 'cancel-page') {
      if (state.pageRun) {
        state.pageRun.cancelled = true;
        state.pageRun.currents?.forEach((i) => i.busy?.cancel());
      }
    }
    else if (act === 'download-pack') {
      const source = panel.dataset.packSource || state.settings.sourceLang || 'auto';
      const target = panel.dataset.packTarget ||
        Core.resolveTarget(state.settings, browserLang()).code;
      requestPackDownload(source, target, () => refreshPackStatus(), panel.querySelector('.pl-set-dlslot'));
    }
    else if (act === 'save-ai' || act === 'test-ai') {
      const v = Core.validateBaseUrl(q('.pl-set-baseurl').value.trim());
      if (!v.ok) {
        const status = q('.pl-set-aistatus');
        status.textContent = t(v.reason === 'https' ? 'errors.httpsRequired' : 'errors.badBaseUrl');
        status.className = 'pl-set-status pl-set-aistatus pl-err';
        return;
      }
      await saveSettings({
        provider: q('.pl-set-provider').value,
        baseUrl: q('.pl-set-baseurl').value.trim(),
        model: q('.pl-set-model').value.trim(),
        apiKey: q('.pl-set-apikey').value.trim(),
      });
      const status = q('.pl-set-aistatus');
      if (act === 'save-ai') {
        status.textContent = t('settings.saved');
        status.className = 'pl-set-status pl-set-aistatus pl-ok';
      } else {
        status.textContent = t('settings.testing');
        status.className = 'pl-set-status pl-set-aistatus';
        const res = await sendRuntimeMessage({ type: 'postlingo-test' });
        status.textContent = res?.ok ? t('settings.connected')
          : (res?.error || t('settings.connectFailed'));
        status.className = 'pl-set-status pl-set-aistatus ' + (res?.ok ? 'pl-ok' : 'pl-err');
      }
    }
    else if (act === 'open-popup') {
      const res = await sendRuntimeMessage({ type: 'postlingo-open-popup' });
      if (!res?.ok) toast(t('settings.aiQuickNote'), 4200);
    }
    else if (act === 'collapse') collapseCollection();
    else if (act === 'back') showView('collection');
    else if (act === 'tuck') tuckCollection(nearestEdge(currentRect())[0]);
    else if (act === 'go-polish') showView('polish');
    else if (act === 'go-image') showView('image');
    else if (act === 'polish-all') polishCollection(btn);
    else if (act === 'copy-polished') copyPolished();
    else if (act === 'copy-all') copyAllCollection();
    else if (act === 'export') exportCollection();
    else if (act === 'clear') clearCollection();
    else if (act === 'condense') condenseAndRender(btn, true);
    else if (act === 'direct') condenseAndRender(btn, false);
    else if (act === 'rerender') { readSlotsFromEditor(); renderImage(); }
    else if (act === 'download') downloadImage();
    else if (act === 'copy-img') copyImage();
  });

  // Drag by header (reference leaderboard): release near an edge tucks
  // the panel to a 34px strip on that edge; click strip to restore.
  // Double-click head collapses to the draggable edge icon.
  const head = panel.querySelector('.pl-pn-head');
  head.addEventListener('dblclick', (e) => {
    if (e.target.closest('button')) return;
    if (state.panelMode === 'expanded') collapseCollection();
    else openCollection();
  });
  head.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    const startX = e.clientX, startY = e.clientY;
    const rect = panel.getBoundingClientRect();
    const dx = e.clientX - rect.left, dy = e.clientY - rect.top;
    let moved = false;
    const move = (ev) => {
      if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return;
      moved = true;
      panel.classList.add('pl-dragging');
      panel.style.left = Math.max(0, Math.min(Math.max(0, innerWidth - rect.width), ev.clientX - dx)) + 'px';
      panel.style.top = Math.max(0, Math.min(Math.max(0, innerHeight - 60), ev.clientY - dy)) + 'px';
      panel.style.right = 'auto';
    };
    const up = () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      panel.classList.remove('pl-dragging');
      if (!moved) {
        if (state.panelMode === 'tucked') openCollection(); // click strip restores
        return;
      }
      if (state.panelMode === 'tucked') {
        // Dragging the strip: re-tuck to whichever edge it ends nearest.
        const b = panel.getBoundingClientRect();
        const fake = { left: b.left, top: b.top, width: state.panelRect.width, height: state.panelRect.height };
        state.panelRect = clampRect({ ...state.panelRect, left: b.left, top: b.top });
        tuckCollection(nearestEdge(fake)[0]);
        return;
      }
      const cur = currentRect();
      // Tuck only at left/right edges: a tall panel is always near
      // the top/bottom, so those must never trigger a tuck.
      const edge = cur.left < innerWidth - (cur.left + cur.width) ? 'left' : 'right';
      const dist = Math.min(cur.left, innerWidth - (cur.left + cur.width));
      if (dist < 28) tuckCollection(edge); // released near edge: snap/tuck (edge snap)
      else { state.panelRect = clampRect(cur); applyRect(state.panelRect); persistCollectionState(); }
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
  });

  // Resize handles on right/bottom edges (reference style).
  for (const dir of ['r', 'b']) {
    const handle = document.createElement('div');
    handle.className = 'pl-resize-' + dir;
    handle.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX, startY = e.clientY;
      const rect = panel.getBoundingClientRect();
      panel.classList.add('pl-resizing');
      const move = (ev) => {
        if (dir === 'r') {
          // Grow leftwards when docked at the right edge: never overflow.
          const w = Math.max(260, Math.min(560, innerWidth - 16,
            rect.width + ev.clientX - startX));
          panel.style.width = w + 'px';
          if (rect.left + w > innerWidth - 8) {
            panel.style.left = Math.max(8, innerWidth - 8 - w) + 'px';
          }
        } else {
          const h = Math.max(240, Math.min(innerHeight - 24,
            rect.height + ev.clientY - startY));
          panel.style.height = h + 'px';
          if (rect.top + h > innerHeight - 8) {
            panel.style.top = Math.max(8, innerHeight - 8 - h) + 'px';
          }
        }
      };
      const up = () => {
        removeEventListener('pointermove', move);
        removeEventListener('pointerup', up);
        panel.classList.remove('pl-resizing');
        if (dir === 'b') state.panelHeightUserSet = true;
        state.panelRect = clampRect(currentRect());
        persistCollectionState();
      };
      addEventListener('pointermove', move);
      addEventListener('pointerup', up);
    });
    panel.appendChild(handle);
  }
}

function locateEntry(entry) {
  const item = [...state.items.values()].find((i) => collectionKeyOf(i) === entry.key) ||
    [...state.items.values()].find((i) => i.permalink && i.permalink === entry.permalink && i.kind === entry.kind);
  if (!item || !item.el.isConnected) { toast(t('panel.locateMissing')); return; }
  item.el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  item.el.dataset.plHighlight = '1';
  item.el.style.outline = '2px solid #f97316';
  item.el.style.outlineOffset = '-1px';
  setTimeout(() => {
    delete item.el.dataset.plHighlight;
    item.el.style.outline = '';
    item.el.style.outlineOffset = '';
  }, 1800);
}
function renderCollection() {
  if (!panel) { updateEdgeTab(); return; }
  const items = collectionItems();
  if (state.view === 'collection') {
    panel.querySelector('.pl-pn-title').textContent = t('panel.title', { total: items.length });
  }
  const list = panel.querySelector('.pl-pn-list');
  list.innerHTML = '';
  if (!items.length) {
    list.innerHTML = '<div class="pl-empty"></div>';
    list.firstChild.textContent = t('panel.empty');
  }
  items.forEach((entry, idx) => {
    const div = document.createElement('div');
    div.className = 'pl-pn-row-item';
    const line = document.createElement('div');
    line.className = 'pl-pn-row-line';
    const rank = document.createElement('span');
    rank.className = 'pl-pn-rank';
    rank.textContent = String(idx + 1);
    const who = document.createElement('span');
    who.className = 'pl-who';
    who.textContent = entry.kind === 'post'
      ? t('panel.post') + (entry.subreddit ? ' r/' + entry.subreddit.replace(/^r\//, '') : '')
      : entry.kind === 'selection' ? t('panel.selection')
      : (entry.author ? 'u/' + entry.author.replace(/^u\//, '') : t('panel.reply'));
    const sum = document.createElement('span');
    sum.className = 'pl-sum';
    sum.textContent = [entry.polishedTitle || entry.translationTitle || entry.title,
      itemDisplayText(entry)].filter(Boolean).join(' ').replace(/\s+/g, ' ');
    const score = document.createElement('span');
    score.className = 'pl-score';
    score.textContent = entry.score ? '↑' + entry.score : '';
    const ops = document.createElement('span');
    ops.className = 'pl-ops';
    const rm = document.createElement('button');
    rm.textContent = '×'; rm.title = t('actions.remove');
    rm.onclick = (e) => {
      e.stopPropagation();
      state.collection.splice(idx, 1);
      persistCollection(); refreshCollectButtons(); renderCollection(); updateEdgeTab();
    };
    ops.appendChild(rm);
    line.append(rank, who, sum, score, ops);
    div.appendChild(line);
    div.onclick = () => locateEntry(entry);
    list.appendChild(div);
  });
  updateEdgeTab();
}

function polishedBlocks() {
  return collectionItems()
    .filter((i) => i.polished || i.polishedTitle)
    .map((i) => [i.polishedTitle, i.polished].filter(Boolean).join('\n\n'));
}
function syncPolishedResult() {
  const ta = panel?.querySelector('.pl-pn-polished');
  if (!ta) return;
  const blocks = polishedBlocks();
  if (blocks.length && document.activeElement !== ta) ta.value = blocks.join('\n---\n');
}
/* Apply edits from the step-2 result textarea back onto items (in order). */
function applyPolishedResult() {
  const ta = panel?.querySelector('.pl-pn-polished');
  if (!ta || !ta.value.trim()) return;
  const items = collectionItems().filter((i) => i.polished || i.polishedTitle || i.translation || i.translationTitle);
  const blocks = ta.value.split(/\n-{3,}\n/).map((b) => b.trim()).filter(Boolean);
  if (blocks.length !== items.length) return; // ambiguous edit: keep item state
  items.forEach((item, i) => {
    const parts = blocks[i].split(/\n{2,}/);
    if (item.translationTitle && parts.length > 1) {
      item.polishedTitle = parts[0].trim();
      item.polished = parts.slice(1).join('\n\n').trim();
    } else {
      item.polished = blocks[i];
    }
  });
  persistCollection();
}

async function polishCollection(btn) {
  const items = collectionItems().filter((i) => i.translation || i.translationTitle);
  if (!items.length) { toast(t('polish.noTranslation')); return; }
  const styleText = panel.querySelector('.pl-pn-style').value.trim();
  btn.disabled = true;
  try {
    for (const item of items) {
      const text = [item.translationTitle, item.translation].filter(Boolean).join('\n\n');
      const full = (await aiCall('polish', { text, style: styleText })).text.trim();
      const parts = full.split(/\n{2,}/);
      if (item.translationTitle && parts.length > 1) {
        item.polishedTitle = parts[0].trim();
        item.polished = parts.slice(1).join('\n\n').trim();
      } else item.polished = full;
    }
    toast(t('polish.done', { total: items.length }));
    persistCollection();
    renderCollection();
    const ta = panel.querySelector('.pl-pn-polished');
    if (ta) ta.value = polishedBlocks().join('\n---\n');
  } catch (e) {
    toast(t('polish.failed', { error: e.message }), 4200);
  } finally { btn.disabled = false; }
}

function collectionMarkdown() {
  return collectionItems().map((i) => Core.buildCopyMarkdown(i, 'both', t('copy.source'))).join('\n---\n\n');
}
function copyAllCollection() {
  if (!collectionItems().length) { toast(t('collection.emptyFirst')); return; }
  copyText(collectionMarkdown(), t('collection.copyAllDone', { total: collectionItems().length }));
}
function exportCollection() {
  if (!collectionItems().length) { toast(t('collection.emptyFirst')); return; }
  const blob = new Blob([collectionMarkdown()], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'postlingo-export.md';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast(t('collection.exported', { total: collectionItems().length }), 2600, true);
}
function clearCollection() {
  if (!collectionItems().length) { toast(t('collection.alreadyEmpty')); return; }
  if (!confirm(t('collection.clearConfirm', { total: collectionItems().length }))) return;
  state.collection = [];
  persistCollection();
  refreshCollectButtons();
  renderCollection();
  updateEdgeTab();
  toast(t('collection.cleared'));
}
function copyPolished() {
  applyPolishedResult();
  const blocks = polishedBlocks();
  if (!blocks.length) { toast(t('polish.noDraft')); return; }
  copyText(blocks.join('\n\n---\n\n') + '\n\n' + sourceLine(), t('polish.copied'));
}

function fallbackSlots() {
  const items = collectionItems();
  const post = items.find((i) => i.kind === 'post');
  const comments = items.filter((i) => i.kind === 'comment');
  return {
    title: post ? (post.polishedTitle || post.translationTitle || post.title) : t('image.pickedReplies'),
    intro: post ? itemDisplayText(post).slice(0, 300) : '',
    quotes: comments.map((c) => ({
      text: itemDisplayText(c).slice(0, 200),
      author: c.author ? 'u/' + c.author.replace(/^u\//, '') + (c.score ? ' · ↑ ' + c.score : '') : '',
    })),
  };
}

async function condenseAndRender(btn, useAI) {
  if (!collectionItems().length) { toast(t('image.emptyFirst')); return; }
  applyPolishedResult();
  const fb = fallbackSlots();
  if (!useAI) { slots = fb; syncEditor(); renderImage(); return; }
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = t('image.condensing');
  try {
    const text = collectionItems().map((i) =>
      (i.kind === 'post' ? t('image.postTag') : t('image.replyTag')) +
      (i.author ? ' u/' + i.author.replace(/^u\//, '') : '') + '\n' +
      [i.polishedTitle || i.translationTitle || i.title, itemDisplayText(i)].filter(Boolean).join('\n')
    ).join('\n\n');
    const { text: full } = await aiCall('condense', { text });
    slots = Core.parseSlots(full, fb);
    syncEditor();
    renderImage();
  } catch (e) {
    toast(t('image.condenseFailed', { error: e.message }), 4200);
    slots = fb; syncEditor(); renderImage();
  } finally { btn.disabled = false; btn.textContent = old; }
}

function syncEditor() {
  // Edit-text stays collapsed by default; values are filled for when it opens.
  panel.querySelector('.pl-pn-imgtitle').value = slots.title;
  panel.querySelector('.pl-pn-intro').value = slots.intro;
  panel.querySelector('.pl-pn-quotes').value = slots.quotes.map((q) => q.text + (q.author ? ' — ' + q.author : '')).join('\n');
}
function readSlotsFromEditor() {
  slots = {
    title: panel.querySelector('.pl-pn-imgtitle').value.trim(),
    intro: panel.querySelector('.pl-pn-intro').value.trim(),
    quotes: panel.querySelector('.pl-pn-quotes').value.split('\n').filter(Boolean).map((line) => {
      const [text, author] = line.split(' — ');
      return { text: (text || '').trim(), author: (author || '').trim() };
    }),
  };
}

/* ---------- Canvas image rendering (programmatic, text stays exact) ---------- */
function renderImage() {
  const styleName = panel.querySelector('.pl-pn-style-sel').value;
  const ratio = panel.querySelector('.pl-pn-ratio-sel').value;
  const dark = styleName === 'dark';
  const W = 1080, pad = 72, innerW = W - pad * 2;
  const canvas = panel.querySelector('#pl-preview');
  const ctx = canvas.getContext('2d');
  const font = (size, weight) => `${weight || 400} ${size}px "PingFang SC","Microsoft YaHei","Noto Sans CJK SC",system-ui,sans-serif`;
  const measure = (size, weight) => (t) => { ctx.font = font(size, weight); return ctx.measureText(t).width; };

  const post = collectionItems().find((i) => i.kind === 'post');
  const kicker = post?.subreddit
    ? t('image.kickerSub', { subreddit: post.subreddit.replace(/^r\//, '') })
    : t('image.kicker');
  const titleLines = Core.wrapText(slots.title, innerW, measure(52, 800));
  const introLines = Core.wrapText(slots.intro, innerW, measure(34));
  const quoteBlocks = slots.quotes.map((q) => ({
    lines: Core.wrapText(q.text, innerW - 36, measure(34)),
    author: q.author,
  }));
  const contentH = 60 + titleLines.length * 70 + 24 + introLines.length * 52 +
    quoteBlocks.reduce((s, q) => s + 28 + q.lines.length * 50 + (q.author ? 40 : 0), 0) + 110;
  const H = ratio === '3:4' ? 1440 : ratio === '1:1' ? 1080 : Math.max(720, Math.min(4000, pad * 2 + contentH));
  canvas.width = W; canvas.height = H;

  ctx.fillStyle = dark ? '#111827' : '#fff7ed';
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#f97316';
  ctx.fillRect(0, 0, W, 14);
  let y = pad + 10;
  ctx.fillStyle = '#ea580c'; ctx.font = font(28, 750);
  ctx.fillText(kicker, pad, y); y += 58;
  ctx.fillStyle = dark ? '#f9fafb' : '#1c1917'; ctx.font = font(52, 800);
  for (const line of titleLines) { ctx.fillText(line, pad, y); y += 70; }
  y += 16;
  ctx.font = font(34);
  ctx.fillStyle = dark ? '#e5e7eb' : '#292524';
  for (const line of introLines) { ctx.fillText(line, pad, y); y += 52; }
  for (const q of quoteBlocks) {
    y += 30;
    const blockH = q.lines.length * 50 + (q.author ? 42 : 0);
    ctx.fillStyle = '#f97316';
    ctx.fillRect(pad, y - 34, 7, blockH);
    ctx.font = font(34);
    ctx.fillStyle = dark ? '#f3f4f6' : '#1c1917';
    for (const line of q.lines) { ctx.fillText(line, pad + 36, y); y += 50; }
    if (q.author) {
      ctx.font = font(26);
      ctx.fillStyle = dark ? '#9ca3af' : '#78716c';
      ctx.fillText('— ' + q.author, pad + 36, y); y += 42;
    }
  }
  // Source attribution footer: always present, not editable away.
  ctx.strokeStyle = dark ? 'rgba(255,255,255,.18)' : 'rgba(0,0,0,.14)';
  ctx.beginPath(); ctx.moveTo(pad, H - pad - 44); ctx.lineTo(W - pad, H - pad - 44); ctx.stroke();
  ctx.font = font(25);
  ctx.fillStyle = dark ? '#9ca3af' : '#78716c';
  const footerLines = Core.wrapText(sourceLine(), innerW, measure(25));
  footerLines.slice(0, 2).forEach((line, i) => ctx.fillText(line, pad, H - pad - 4 + i * 32));

  canvas.hidden = false;
  lastCanvas = canvas;
  panel.querySelector('[data-act="download"]').disabled = false;
  panel.querySelector('[data-act="copy-img"]').disabled = false;
}

function downloadImage() {
  if (!lastCanvas) return;
  lastCanvas.toBlob((blob) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'postlingo.png';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }, 'image/png');
}

async function copyImage() {
  if (!lastCanvas) return;
  try {
    const blob = await new Promise((r) => lastCanvas.toBlob(r, 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    toast(t('image.copied'));
  } catch {
    toast(t('image.copyFailed'));
  }
}

/* ---------- Selection toolbar: Copy / Translate / Collect ---------- */
let selBar = null;
let selPop = null;
function dismissSelectionUI() {
  selBar?.remove(); selBar = null;
  selPop?.remove(); selPop = null;
}
function currentSelection() {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const text = sel.toString().trim();
  if (text.length < 2) return null;
  const node = sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement;
  if (node?.closest('#pl-panel,#pl-panel-tab,.pl-selbar,.pl-selpop,.pl-bar,.pl-host')) return null;
  return { text, rect: sel.getRangeAt(0).getBoundingClientRect() };
}
function showSelectionBar() {
  if (state.settings.showSelection === false) return;
  const cur = currentSelection();
  if (!cur) { dismissSelectionUI(); return; }
  dismissSelectionUI();
  const bar = document.createElement('div');
  bar.className = 'pl-selbar';
  const mk = (label, fn) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
    b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); fn(); });
    bar.appendChild(b);
  };
  mk(t('actions.copy'), () => { copyText(cur.text, t('copy.copiedSelection')); dismissSelectionUI(); });
  mk(t('actions.translate'), () => translateSelection(cur));
  mk(t('actions.collect').replace(/^\+ /, ''), () => {
    const post = [...state.items.values()].find((i) => i.kind === 'post');
    state.collection.push({
      bid: 'b' + Date.now().toString(36) + (++state.seq),
      key: 'selection|' + location.href.split('#')[0] + '|' + cur.text.slice(0, 80),
      kind: 'selection', title: '', body: cur.text,
      translationTitle: '', translation: '', polishedTitle: '', polished: '',
      author: post?.author || '', subreddit: post?.subreddit || '',
      permalink: post?.permalink || location.href.split('#')[0], score: '',
      pageUrl: location.href.split('#')[0],
    });
    persistCollection(); renderCollection(); updateEdgeTab();
    toast(t('collection.selectionAdded', { total: state.collection.length }), 2600, true);
    dismissSelectionUI();
  });
  overlay().appendChild(bar);
  selBar = bar;
  const bw = bar.offsetWidth || 180;
  bar.style.left = Math.max(6, Math.min(innerWidth - bw - 6,
    cur.rect.left + cur.rect.width / 2 - bw / 2)) + 'px';
  bar.style.top = Math.max(6, cur.rect.top - 42) + 'px';
}
async function translateSelection(cur, engineOverride) {
  selBar?.remove(); selBar = null;
  selPop?.remove();
  const pop = document.createElement('div');
  pop.className = 'pl-selpop';
  const lbl = document.createElement('span');
  lbl.className = 'pl-lbl';
  lbl.textContent = t('translation.label');
  const text = document.createElement('span');
  text.textContent = t('translation.translating');
  pop.append(lbl, text);
  overlay().appendChild(pop);
  selPop = pop;
  pop.style.left = Math.max(6, Math.min(innerWidth - 312, cur.rect.left)) + 'px';
  pop.style.top = Math.min(innerHeight - 140, cur.rect.bottom + 8) + 'px';
  let acc = '';
  try {
    const { text: full, engineUsed } = await aiCall('translate',
      { text: cur.text, engineOverride },
      (d) => { acc += d; text.textContent = acc; },
      (status) => { text.textContent = status; });
    text.textContent = full.trim();
    lbl.textContent = t('translation.withEngine', {
      label: t('translation.label'),
      engine: t(engineUsed === 'builtin' ? 'translation.engineBuiltin' : 'translation.engineAi'),
    });
    const link = document.createElement('button');
    link.className = 'pl-relink';
    link.textContent = t(engineUsed === 'builtin' ? 'translation.retranslateAi' : 'translation.retranslateBuiltin');
    link.onclick = () => translateSelection(cur, engineUsed === 'builtin' ? 'own' : 'builtin');
    pop.appendChild(link);
  } catch (e) {
    if (e.code === 'needs-download') {
      showDownloadCard(pop, { source: e.sourceLanguage, target: e.targetLanguage },
        () => translateSelection(cur, engineOverride),
        () => translateSelection(cur, 'own'));
    } else {
      text.textContent = t('translation.failed', { error: e.message });
      setLastStatus(text.textContent);
    }
  }
}
function initSelectionToolbar() {
  document.addEventListener('mouseup', (e) => {
    if (eventInside(e, '.pl-selbar,.pl-selpop,#pl-panel,#pl-panel-tab')) return;
    setTimeout(showSelectionBar, 10);
  });
  document.addEventListener('mousedown', (e) => {
    if (!eventInside(e, '.pl-selbar,.pl-selpop')) dismissSelectionUI();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') dismissSelectionUI(); });
  addEventListener('scroll', () => dismissSelectionUI(), { capture: true, passive: true });
}

/* Copy only what is already loaded and visible on this page (popup Reading). */
function loadedMarkdown() {
  return visibleItems().map((item) => Core.buildCopyMarkdown(item,
    item.translation || item.translationTitle ? 'both' : 'orig',
    t('copy.source'))).join('\n---\n\n');
}

/* Collapsed comment: Reddit hides the body but our bar/translation
   hosts can sit outside the hidden area and stay visible, overlapping
   the thread line. Hide every host of the item while its body is
   hidden; expanding restores them. Hidden text is never extracted. */
function commentCollapsed(item) {
  const b = item.bodyEl;
  if (!b || !b.isConnected) return true;
  // Translation-only mode hides the original ourselves (plPrev*): that
  // is not a collapse unless an ancestor container is hidden too.
  let n = b.parentElement;
  while (n) {
    if (n.hidden || getComputedStyle(n).display === 'none') return true;
    if (n === item.el) break;
    n = n.parentElement;
  }
  const hiddenByUs = b.dataset.plPrevDisplay !== undefined ||
    b.dataset.plPrevFont !== undefined;
  return !hiddenByUs && !isVisible(b);
}
function setItemHostsHidden(item, hidden) {
  document.querySelectorAll('.pl-host[data-pl-item="' + item.id + '"]')
    .forEach((h) => {
      if (hidden) {
        h.dataset.plCollapsedHide = '1';
        h.style.display = 'none';
      } else if (h.dataset.plCollapsedHide) {
        delete h.dataset.plCollapsedHide;
        h.style.display = 'block';
      }
    });
}

/* ---------- Scanning: only attach buttons to rendered, visible items.
   Returns items that just got buttons (newly loaded/expanded content),
   which is what auto-translate and the live summary feed on. ---------- */
function scan() {
  if (!hasConsent()) return []; // inactive until first-run consent
  if (isSkippedPath()) {
    document.querySelectorAll('.pl-host:not(#pl-overlay-host)').forEach((n) => n.remove());
    if (state.pageStats.posts || state.pageStats.comments) {
      state.pageStats = { posts: 0, comments: 0, updatedAt: Date.now() };
    }
    updateSummary();
    return [];
  }
  dedupeHosts();
  const fresh = [];
  let posts = 0, comments = 0;
  const claimed = new Set();
  for (const entry of discoverEntries()) {
    // One malformed card must never abort the scan for every card after
    // it — that reads exactly like "some posts aren't recognized".
    try {
      const { el, kind } = entry;
      if (!isVisible(el)) continue;
      const item = registerItem(el, kind, entry.opts);
      const body = readBody(item);
      if (kind === 'comment' && !body) {
        if (commentCollapsed(item)) setItemHostsHidden(item, true);
        continue; // collapsed/hidden: not counted, never extracted
      }
      if (kind === 'comment') setItemHostsHidden(item, false); // expanded: restore
      if (kind === 'post' && !item.title && !body) continue;
      // One bar per content block: if another item already owns this
      // body/title element, this entry is a duplicate discovery.
      const claimEl = item.bodyEl || item.titleEl;
      if (claimEl && claimed.has(claimEl)) continue;
      if (claimEl) claimed.add(claimEl);
      if (kind === 'post') posts++; else comments++;
      if (state.settings.showButtons) attachToolbar(item);
      // Reddit hydration/virtualization can wipe our hosts after we
      // translated: restore the boxes from cache instead of leaving a
      // bar that says "hide translation" over nothing.
      const boxesAlive = (item.trBoxes || []).some((b) => b.isConnected);
      if ((item.translation || item.translationTitle) && !boxesAlive &&
          !item.busy && !item.starting && Object.keys(item.cache || {}).length) {
        translateItem(item, item.translateBtn || document.createElement('button'),
          null, { force: true, quiet: true }).catch(() => { /* rescan retries */ });
      }
      // Auto-translate is default ON: every newly seen visible item is
      // queued once, whether or not the button bar is shown. A failed
      // or skipped attempt clears autoSeen (with a retry throttle), so
      // a card missed once is not missed forever.
      if (!item.autoSeen && !item.translation && !item.translationTitle &&
          Date.now() >= (item.autoRetryAt || 0)) {
        item.autoSeen = true;
        fresh.push(item);
      }
    } catch { /* skip this card, keep scanning the rest */ }
  }
  // Collapsed comments that discovery no longer returns (generic
  // surfaces): their hosts must not linger visible either.
  for (const item of state.items.values()) {
    if (item.kind !== 'comment' || !item.el?.isConnected || item.busy) continue;
    if (!readBody(item) && commentCollapsed(item)) setItemHostsHidden(item, true);
  }
  if (!state.settings.showButtons) {
    for (const item of state.items.values()) { removeUI(item.bar); item.bar = null; }
  }
  if (posts !== state.pageStats.posts || comments !== state.pageStats.comments) {
    state.pageStats = { posts, comments, updatedAt: Date.now() };
  }
  dedupeHosts();
  updateSummary();
  if (fresh.length && state.settings.autoTranslate) {
    // Queue even while Translate page runs: gating on !pageRun dropped
    // this batch after autoSeen was already set, so comments discovered
    // during the run were never translated ("stops on page entry").
    queueAutoTranslate(fresh);
  }
  return fresh;
}

/* Auto-translate visible items (default ON; explicit off stays off).
   Sequential queue; a needed pack download pauses on ONE item's card
   (packBlocked — never a card per item) and resumes via pendingRetries
   once the pack lands. Never scrolls, never expands collapsed. */
function queueAutoTranslate(items) {
  // Dedupe across overlapping batches (scan + Translate page + retries
  // used to race the same item; the loser saw "busy" and the item was
  // marked seen, so nothing ever translated it).
  const batch = items.filter((i) => !i.queued && !i.translation && !i.translationTitle);
  if (!batch.length) return;
  batch.forEach((i) => { i.queued = true; });
  const gen = state.navGen;
  progressAdd(batch.length);
  state.autoQueue = state.autoQueue.then(async () => {
    const requeue = [];
    await runPool(batch, async (item) => {
      try {
        if (gen !== state.navGen) return; // SPA moved on; new page rescans
        if (!state.settings.autoTranslate) { item.autoSeen = false; return; }
        if (item.translation || item.translationTitle) return;
        if (!item.el.isConnected || !isVisible(item.el)) {
          item.autoSeen = false; // virtualized away: retry when it returns
          return;
        }
        const bodyText = readBody(item);
        if (!bodyText && !(item.kind === 'post' && item.title)) {
          item.autoSeen = false; // content not filled in yet: retry later
          item.autoRetryAt = Date.now() + 5000;
          setTimeout(scheduleScan, 5200);
          return;
        }
        const target = Core.resolveTarget(state.settings, browserLang());
        const headText = item.kind === 'post' ? (item.title || bodyText) : bodyText;
        if (looksLikeTarget(headText, target.code) &&
            (!bodyText || looksLikeTarget(bodyText, target.code))) return;
        const btn = item.translateBtn || document.createElement('button');
        const res = await translateItem(item, btn, null,
          { force: true, quiet: true });
        if (res?.needsDownload) {
          deferForPack(item); // skip this one, keep translating the rest
          return;
        }
        if (res?.deferredShort && !item.shortRetried) {
          // Short item before the page language is known: retry once
          // after longer items land, then skip silently for good.
          item.shortRetried = true;
          item.autoSeen = false;
          item.autoRetryAt = Date.now() + 4000;
          setTimeout(scheduleScan, 4200);
          return;
        }
        if (res?.busy || res?.cancelled) {
          // Someone else is translating it (or user cancelled): not a
          // failure, but do not mark it seen forever either.
          item.autoSeen = false;
          item.autoRetryAt = Date.now() + 1500;
          setTimeout(scheduleScan, 1600);
          return;
        }
        if (!res?.ok && !res?.skipped) {
          item.autoSeen = false;
          item.autoRetryAt = Date.now() + 60000;
          setTimeout(scheduleScan, 60500);
        }
      } catch {
        item.autoSeen = false;
        item.autoRetryAt = Date.now() + 60000;
        setTimeout(scheduleScan, 60500);
      } finally {
        item.queued = false;
        progressDone();
      }
    });
    if (requeue.length && gen === state.navGen) {
      requeue.forEach((i) => { i.autoSeen = true; });
      state.pendingRetries.push(() => queueAutoTranslate(requeue));
    }
  }).catch(() => { /* keep queue alive */ });
}
let scanTimer = null;
function scheduleScan() {
  if (scanTimer) return;
  scanTimer = setTimeout(() => { scanTimer = null; scan(); }, 300);
}

function resetForNavigation() {
  state.navGen++;
  if (state.pageRun) {
    state.pageRun.cancelled = true;
    state.pageRun.currents?.forEach((i) => i.busy?.cancel());
    state.pageRun = null;
  }
  state.progress.total = 0; state.progress.done = 0;
  state.packDeferred = []; state.packCardShown = false;
  state.dominantSource = ''; state.dominantCounts = {};
  topProgressEl?.classList.remove('pl-on');
  state.items.clear();
  state.byElement = new WeakMap();
  state.pendingRetries = [];
  state.pageStats = { posts: 0, comments: 0, updatedAt: 0 };
  state.lastStatus = '';
  document.querySelectorAll('.pl-host:not(#pl-overlay-host)').forEach((n) => n.remove());
  dismissSelectionUI();
  ensureOverlay();
  if (consentChecked && !state.settings.dataConsent) showConsentCard();
  // Collection, panel geometry and icon edge persist across navigation.
  renderCollection();
  updateEdgeTab();
  scheduleScan();
}

function applyTheme() {
  const pref = state.settings.theme || 'auto';
  const dark = pref === 'dark' ||
    (pref === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.plTheme = dark ? 'dark' : 'light';
  document.querySelectorAll('.pl-host').forEach((h) => {
    h.style.color = dark ? '#f5f5f4' : '#1c1917';
  });
}

/* Re-render every extension-owned label after a UI-language change. */
async function relabelUI() {
  await I18n.setLanguage(state.settings.uiLang || 'en');
  for (const item of state.items.values()) {
    if (item.copyBtn) item.copyBtn.textContent = t('actions.copy');
    if (item.translateBtn && !item.busy) {
      item.translateBtn.textContent = item.translation || item.translationTitle
        ? (item.trHidden ? t('actions.showTranslation') : t('actions.hideTranslation'))
        : t('actions.translate');
    }
    for (const box of item.trBoxes || []) {
      const lbl = box.querySelector('.pl-lbl');
      if (lbl) {
        const label = trLabel(box.dataset.labelKind);
        lbl.textContent = item.engineUsed
          ? t('translation.withEngine', {
              label,
              engine: t(item.engineUsed === 'builtin'
                ? 'translation.engineBuiltin' : 'translation.engineAi'),
            })
          : label;
      }
      const link = box.querySelector('.pl-relink');
      if (link) {
        link.textContent = t(item.engineUsed === 'builtin'
          ? 'translation.retranslateAi' : 'translation.retranslateBuiltin');
      }
    }
  }
  refreshCollectButtons();
  dismissSelectionUI();
  const wasOpen = panel && state.panelMode === 'expanded';
  const view = state.view;
  if (panel) { panel.remove(); panel = null; }
  if (collectionTab) { collectionTab.remove(); collectionTab = null; }
  if (wasOpen) openCollection(view);
  else updateEdgeTab();
}

async function init() {
  try {
    const stored = await chrome.storage.local.get(
      ['settings', 'panelState', 'collection', 'basket', 'basketState',
       'autoDefaultMigrated']);
    state.settings = { ...Core.DEFAULTS, ...(stored.settings || {}) };
    state.settings.provider = Core.normalizeProvider(state.settings.provider);
    if (!stored.settings?.uiLang) state.settings.uiLang = Core.defaultUiLang(browserLang()); // fresh install only
    // Auto-translate became default ON in v0.5.6. Older saves persisted
    // autoTranslate:false even for users who never touched the toggle,
    // so flip it on once; an explicit off after this stays off.
    if (!stored.autoDefaultMigrated) {
      state.settings.autoTranslate = true;
      chrome.storage.local.set({
        autoDefaultMigrated: true,
        settings: { ...state.settings },
      });
    }
    // Migrate pre-PostLingo storage keys (basket/basketState).
    const legacyCollection = !Array.isArray(stored.collection) && Array.isArray(stored.basket);
    if (legacyCollection) stored.collection = stored.basket;
    const w = stored.panelState || stored.basketState || {};
    if (legacyCollection || stored.basketState) {
      chrome.storage.local.set({ collection: stored.collection || [], panelState: w });
      chrome.storage.local.remove?.(['basket', 'basketState']);
    }
    // Sanitize persisted geometry: old/corrupt state must never put the
    // tab or panel offscreen or hidden.
    if (w.rect && typeof w.rect === 'object') {
      const r = {};
      for (const k of ['left', 'top', 'width', 'height']) {
        if (Number.isFinite(w.rect[k])) r[k] = w.rect[k];
      }
      state.panelRect = clampRect(r);
    }
    if (['left', 'right', 'top', 'bottom'].includes(w.edge)) state.panelEdge = w.edge;
    state.iconEdge = w.iconEdge === 'left' ? 'left' : 'right';
    state.iconTop = Number.isFinite(w.iconTop)
      ? Math.max(8, Math.min(Math.max(8, innerHeight - 64), w.iconTop)) : null;
    // Remember the last tab the user left the panel on (polish/image are
    // Collection sub-views, so they restore as Collection).
    state.view = ['translate', 'collection', 'settings'].includes(w.view)
      ? w.view : 'translate';
    state.panelHeightUserSet = !!w.heightUserSet;
    if (Array.isArray(stored.collection)) state.collection = stored.collection;
    state.panelMode = 'icon'; // start collapsed to the edge icon; click expands
  } catch { /* defaults */ }
  await I18n.init(state.settings.uiLang || 'en');
  applyTheme();
  matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', applyTheme);
  state.mode = state.settings.displayMode || 'both';
  consentChecked = true;
  if (!state.settings.dataConsent) showConsentCard();
  scan();
  if (hasConsent() && state.settings.autoTranslate) translatePage({ silent: true });
  refreshCollectButtons();
  updateEdgeTab();
  initSelectionToolbar();
  if (chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (msg?.type === 'postlingo-copy-loaded') {
        const md = loadedMarkdown();
        sendResponse({ ok: !!md, markdown: md });
        return true;
      }
      if (msg?.type === 'postlingo-pack-downloaded') {
        onPackDownloaded(msg.sourceLanguage, msg.targetLanguage);
        return false;
      }
      return false;
    });
  }
  /* Auto-detect the latest page data: watch for newly loaded/expanded
     content (childList + visibility attributes), ignore mutations inside
     our own UI, debounce, and rescan. SPA route changes reset state. */
  const OURS = '#pl-overlay-host,.pl-host';
  const observer = new MutationObserver((mutations) => {
    if (location.href !== state.url) {
      state.url = location.href;
      resetForNavigation();
      return;
    }
    const relevant = mutations.some((m) => {
      const node = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      return node && !node.closest?.(OURS);
    });
    if (relevant) scheduleScan();
  });
  let observedBody = null;
  const observeBody = () => {
    if (!document.body || document.body === observedBody) return;
    observer.disconnect();
    observedBody = document.body;
    observer.observe(document.body, {
      childList: true, subtree: true,
      attributes: true, attributeFilter: ['hidden', 'style', 'class', 'aria-hidden'],
    });
  };
  observeBody();
  /* Watchdog: the edge tab must never disappear. If Reddit's SPA
     re-render removes our overlay host or replaces <body>, restore it
     immediately (state preserved); interval is the belt-and-braces. */
  const watchdog = new MutationObserver(() => {
    if (!overlayHost || !overlayHost.isConnected || document.body !== observedBody) {
      ensureOverlay();
      observeBody();
      scheduleScan();
    }
  });
  watchdog.observe(document.documentElement, { childList: true, subtree: true });
  setInterval(() => { ensureOverlay(); observeBody(); }, 1000);
  // Virtualized feed swaps cards on scroll; rescan (debounced) so cards
  // that enter the viewport always get their bar + auto-translate.
  addEventListener('scroll', scheduleScan, { passive: true });
  addEventListener('focus', ensureOverlay);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) ensureOverlay();
  });
  addEventListener('resize', () => {
    if (panel && state.panelMode === 'expanded') {
      state.panelRect = clampRect(currentRect());
      applyRect(state.panelRect);
    }
    placeIcon();
  });
  addEventListener('popstate', () => {
    if (location.href !== state.url) {
      state.url = location.href;
      resetForNavigation();
    }
  });
  if (chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.collection) {
        state.collection = Array.isArray(changes.collection.newValue) ? changes.collection.newValue : [];
        refreshCollectButtons();
        renderCollection();
        updateEdgeTab();
      }
      if (changes.packReady) {
        // Belt and braces: even if the tab message was missed, the storage
        // flag wakes pending translations.
        const pairs = Object.keys(changes.packReady.newValue || {});
        const last = pairs[pairs.length - 1] || '';
        const [source, target] = last.split('>');
        onPackDownloaded(source, target);
      }
      if (!changes.settings) return;
      const prevLang = state.settings.uiLang || 'en';
      const prevAuto = !!state.settings.autoTranslate;
      state.settings = { ...Core.DEFAULTS, ...(changes.settings.newValue || {}) };
      state.settings.provider = Core.normalizeProvider(state.settings.provider);
      if ((state.settings.uiLang || 'en') !== prevLang) relabelUI();
      state.mode = state.settings.displayMode || state.mode;
      applyTheme();
      applyMode();
      scan();
      refreshCollectButtons();
      renderEngineSegs();
      if (panel && state.view === 'settings') renderSettings();
      if (state.settings.dataConsent === 'granted') hideConsentCard();
      else if (consentChecked && !state.settings.dataConsent) showConsentCard();
      if (!prevAuto && state.settings.autoTranslate && hasConsent()) translatePage({ silent: true });
    });
  }
}

if (document.body) init();
else document.addEventListener('DOMContentLoaded', init);
})();
