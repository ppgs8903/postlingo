/* Pure helpers shared by content script, popup, background and node tests.
   No DOM, no network, no platform-specific calls in here. */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.PostLingoCore = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const DEFAULTS = {
    provider: 'openai-compatible',
    baseUrl: '',
    model: '',
    apiKey: '',
    engine: 'builtin', // builtin (default) | auto | own
    uiLang: 'en', // interface language: en (default) | zh | ja
    sourceLang: 'auto', // 'auto' or BCP 47 code
    targetLang: '', // display / free-text name for own-AI prompts
    targetCode: '', // BCP 47 code for built-in translator; '' = derive from browser
    targetCustom: '',
    displayMode: 'both', // orig | both | trans
    showButtons: true,
    bilingual: true,
    showSelection: true,
    dataConsent: '', // '' unset | 'granted' | 'declined' (first-run disclosure)
    autoTranslate: true, // auto-translate visible items (default ON; explicit off stays off)
    theme: 'auto', // auto | light | dark
    polishPrompt: '', // empty = localized default (polish.defaultPrompt)
    templateStyle: 'warm',
    templateRatio: '3:4',
  };

  const PRESETS = {
    'openai-compatible': { label: 'OpenAI-compatible', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    deepseek: { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    openrouter: { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: '' },
    ollama: { label: 'Ollama (local)', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5:7b' },
    custom: { label: 'Custom', baseUrl: '', model: '' },
  };
  /* Removed presets migrate to Custom (baseUrl/model/key kept as stored);
     the brief 'openai' preset maps back to 'openai-compatible' (same endpoint). */
  function normalizeProvider(provider) {
    if (!provider) return 'openai-compatible';
    if (provider === 'openai') return 'openai-compatible';
    return PRESETS[provider] ? provider : 'custom';
  }

  const LANG_PRESETS = [
    { code: 'zh', name: '简体中文' },
    { code: 'zh-Hant', name: '繁體中文' },
    { code: 'ja', name: '日本語' },
    { code: 'en', name: 'English' },
    { code: 'ko', name: '한국어' },
    { code: 'de', name: 'Deutsch' },
    { code: 'fr', name: 'Français' },
    { code: 'es', name: 'Español' },
    { code: 'ru', name: 'Русский' },
    { code: 'pt', name: 'Português' },
  ];
  const NAME_TO_CODE = Object.fromEntries(LANG_PRESETS.map(l => [l.name, l.code]));

  function isBCP47(code) {
    return /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(String(code || '').trim());
  }
  /* Resolve effective target: explicit code > preset name > browser language. */
  function resolveTarget(settings, browserLang) {
    const custom = String(settings.targetCustom || '').trim();
    if (custom && isBCP47(custom)) return { code: custom, name: custom };
    if (custom) return { code: settings.targetCode || '', name: custom };
    if (settings.targetCode) {
      const preset = LANG_PRESETS.find(l => l.code === settings.targetCode);
      return { code: settings.targetCode, name: preset ? preset.name : settings.targetCode };
    }
    if (settings.targetLang && NAME_TO_CODE[settings.targetLang]) {
      return { code: NAME_TO_CODE[settings.targetLang], name: settings.targetLang };
    }
    const nav = String(browserLang || 'en').trim();
    const low = nav.toLowerCase();
    // Browser UI language -> supported preset (zh-TW/HK/MO are Traditional).
    let mapped = '';
    if (/^zh-(tw|hk|mo|hant)/.test(low)) mapped = 'zh-Hant';
    else if (low.startsWith('zh')) mapped = 'zh';
    else mapped = (LANG_PRESETS.find(l => l.code.toLowerCase() === low) ||
      [...LANG_PRESETS].sort((a, b) => b.code.length - a.code.length)
        .find(l => low.startsWith(l.code.toLowerCase() + '-')) || {}).code || '';
    const preset = LANG_PRESETS.find(l => l.code === mapped);
    return preset ? { code: preset.code, name: preset.name } : { code: 'en', name: 'English' }; // unsupported browser lang -> English
  }
  /* Fresh-install UI language: browser language if en/zh/ja, else English. */
  function defaultUiLang(browserLang) {
    const low = String(browserLang || '').toLowerCase();
    if (low.startsWith('zh')) return 'zh';
    if (low.startsWith('ja')) return 'ja';
    return 'en';
  }
  /* Language tags from the detector (zh-Hans) and our presets (zh) name
     the same language: normalize before comparing or asking Chrome for
     a pair, or zh-Hans -> zh errors as "unsupported pair". */
  function normalizeLangTag(tag) {
    const raw = String(tag || '').trim().replace(/_/g, '-');
    if (!raw || raw.toLowerCase() === 'auto') return raw.toLowerCase();
    const low = raw.toLowerCase();
    if (/^zh-(hans|cn|sg|my)(-|$)/.test(low) || low === 'zh') return 'zh';
    if (/^zh-(hant|tw|hk|mo)(-|$)/.test(low)) return 'zh-Hant';
    const parts = raw.split('-');
    parts[0] = parts[0].toLowerCase();
    for (let i = 1; i < parts.length; i++) {
      parts[i] = parts[i].length === 4
        ? parts[i][0].toUpperCase() + parts[i].slice(1).toLowerCase()
        : parts[i].toUpperCase();
    }
    return parts.join('-');
  }
  function sameLang(a, b) {
    const na = normalizeLangTag(a), nb = normalizeLangTag(b);
    return !!na && !!nb && na === nb;
  }
  /* Emoji / punctuation / numbers only: nothing to translate. */
  function hasLetters(text) {
    return /\p{L}/u.test(String(text || ''));
  }
  function cacheKey(engine, sourceLang, target) {
    return [engine, sourceLang || 'auto', target.code || target.name].join('|');
  }

  function normalizeEndpoint(baseUrl, path) {
    const base = String(baseUrl || '').trim().replace(/\/+$/, '');
    if (!base) return '';
    if (base.endsWith('/chat/completions')) {
      return path === 'chat' ? base : base.replace(/\/chat\/completions$/, '/models');
    }
    return base + (path === 'chat' ? '/chat/completions' : '/models');
  }

  /* BYO AI endpoint policy (store compliance): https only, except plain
     http to a loopback host for local Ollama. Every other scheme
     (http to a public host, ws/ftp/file/javascript/data, ...) and URLs
     with embedded credentials are rejected. Empty means "not configured"
     and is allowed so users can clear the field. */
  function validateBaseUrl(baseUrl) {
    const raw = String(baseUrl || '').trim();
    if (!raw) return { ok: true, empty: true };
    let u;
    try { u = new URL(raw); } catch { return { ok: false, reason: 'bad' }; }
    if (u.username || u.password) return { ok: false, reason: 'bad' };
    const loopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    if (u.protocol === 'https:') return { ok: true, url: u };
    if (u.protocol === 'http:' && loopback) return { ok: true, url: u };
    return { ok: false, reason: 'https' };
  }

  /* Optional host permission is requested only for the exact origin the
     user typed, and only when that origin passes validateBaseUrl. */
  function originPattern(baseUrl) {
    const v = validateBaseUrl(baseUrl);
    if (!v.ok || v.empty) return '';
    return v.url.origin + '/*';
  }

  /* Parse one SSE line from an OpenAI-compatible streaming response.
     Returns {delta} | {done:true} | null */
  function parseSSELine(line) {
    const s = String(line || '').trim();
    if (!s.startsWith('data:')) return null;
    const data = s.slice(5).trim();
    if (data === '[DONE]') return { done: true };
    try {
      const json = JSON.parse(data);
      const delta = json?.choices?.[0]?.delta?.content ?? json?.choices?.[0]?.message?.content ?? '';
      return delta ? { delta } : null;
    } catch { return null; }
  }

  function buildCopyMarkdown(item, mode, sourceLabel) {
    // item: {kind,title,body,translationTitle,translation,polished,author,subreddit,permalink}
    const lines = [];
    const trTitle = item.polishedTitle || item.translationTitle || '';
    const trBody = item.polished || item.translation || '';
    if (mode === 'orig' || mode === 'both') {
      if (item.title) lines.push('# ' + item.title, '');
      if (item.body) lines.push(item.body, '');
    }
    if (mode === 'trans' || mode === 'both') {
      if (mode === 'both' && (trTitle || trBody)) lines.push('---', '');
      if (trTitle) lines.push('# ' + trTitle, '');
      if (trBody) lines.push(trBody, '');
    }
    const src = [];
    if (item.subreddit) src.push('r/' + item.subreddit.replace(/^r\//, ''));
    if (item.author) src.push('u/' + item.author.replace(/^u\//, ''));
    if (item.permalink) src.push(item.permalink);
    if (src.length) lines.push((sourceLabel || 'Source') + ': ' + src.join(' · '));
    return lines.join('\n').trim() + '\n';
  }

  /* Parse AI condense output into template slots. Tolerates code fences. */
  function parseSlots(text, fallback) {
    const raw = String(text || '').replace(/```(?:json)?/gi, '').trim();
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const j = JSON.parse(raw.slice(start, end + 1));
        return {
          title: String(j.title || fallback.title || '').trim(),
          intro: String(j.intro || fallback.intro || '').trim(),
          quotes: Array.isArray(j.quotes)
            ? j.quotes.filter(q => q && q.text).map(q => ({ text: String(q.text).trim(), author: String(q.author || '').trim() }))
            : (fallback.quotes || []),
        };
      } catch { /* fall through */ }
    }
    return { title: fallback.title || '', intro: raw || fallback.intro || '', quotes: fallback.quotes || [] };
  }

  /* Split post translation response on the marker we ask the model to keep. */
  const TITLE_MARK = '[[TITLE]]';
  const BODY_MARK = '[[BODY]]';
  function splitTitleBody(text) {
    const s = String(text || '');
    const bi = s.indexOf(BODY_MARK);
    if (bi >= 0) {
      return {
        title: s.slice(0, bi).replace(TITLE_MARK, '').trim(),
        body: s.slice(bi + BODY_MARK.length).trim(),
      };
    }
    return { title: '', body: s.replace(TITLE_MARK, '').trim() };
  }

  /* CJK-friendly wrapping given a measure(text)->width function. */
  function wrapText(text, maxWidth, measure) {
    const out = [];
    for (const para of String(text || '').split(/\n+/)) {
      if (!para.trim()) continue;
      let line = '';
      for (const ch of para) {
        if (line && measure(line + ch) > maxWidth) { out.push(line); line = ch; }
        else line += ch;
      }
      if (line) out.push(line);
    }
    return out;
  }

  /* Split long text into translation chunks (paragraph, then sentence,
     then hard cut) so no engine silently truncates the tail. Joining the
     translated chunks with blank lines preserves every part. */
  function chunkText(text, max) {
    const limit = max || 1500;
    const s = String(text || '');
    if (s.length <= limit) return s ? [s] : [];
    const chunks = [];
    let cur = '';
    const push = () => { if (cur.trim()) chunks.push(cur.trim()); cur = ''; };
    for (const para of s.split(/\n{2,}/)) {
      const pieces = para.length <= limit
        ? [para]
        : para.split(/(?<=[.!?。！？…])\s+/).flatMap((sent) => {
            if (sent.length <= limit) return [sent];
            const hard = [];
            for (let i = 0; i < sent.length; i += limit) hard.push(sent.slice(i, i + limit));
            return hard;
          });
      for (const piece of pieces) {
        if (cur && (cur + '\n\n' + piece).length > limit) push();
        cur = cur ? cur + '\n\n' + piece : piece;
        if (cur.length >= limit) push();
      }
    }
    push();
    return chunks;
  }

  return { DEFAULTS, defaultUiLang, PRESETS, normalizeProvider, LANG_PRESETS, isBCP47, resolveTarget, normalizeLangTag, sameLang, hasLetters, cacheKey, normalizeEndpoint, validateBaseUrl, originPattern, parseSSELine, buildCopyMarkdown, parseSlots, splitTitleBody, wrapText, chunkText, TITLE_MARK, BODY_MARK };
});
