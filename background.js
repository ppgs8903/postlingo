/* Background service worker.
   The ONLY network traffic this extension ever makes is to the AI endpoint
   the user configured themselves, and only after an explicit user click.
   It never contacts the host site. */
importScripts('lib/core.js', 'lib/vendor/i18next.min.js', 'lib/i18n.js');
const Core = self.PostLingoCore;
const I18n = self.PostLingoI18n;
const t = (key, vars) => I18n.t(key, vars);

async function getSettings() {
  const stored = await chrome.storage.local.get('settings');
  return { ...Core.DEFAULTS, ...(stored.settings || {}) };
}

function aiHeaders(settings) {
  const h = { 'Content-Type': 'application/json' };
  if (settings.apiKey) h.Authorization = 'Bearer ' + settings.apiKey;
  return h;
}

function hasOwnAI(settings) { return !!(settings.baseUrl && settings.model); }

function validate(settings) {
  if (!settings.baseUrl) throw new Error(t('errors.noBaseUrl'));
  if (!settings.model) throw new Error(t('errors.noModel'));
  const v = Core.validateBaseUrl(settings.baseUrl);
  if (!v.ok) throw new Error(t(v.reason === 'https' ? 'errors.httpsRequired' : 'errors.badBaseUrl'));
}

async function streamChat(settings, messages, signal, onDelta) {
  const url = Core.normalizeEndpoint(settings.baseUrl, 'chat');
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: aiHeaders(settings),
      signal,
      body: JSON.stringify({ model: settings.model, messages, temperature: 0.3, stream: true }),
    });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new Error(t('errors.connectFailed', { url }));
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 300);
    throw new Error(t('errors.aiReturned', {
      status: res.status,
      detail: detail ? t('errors.aiReturnedDetail', { detail }) : '',
    }));
  }
  const ctype = res.headers.get('content-type') || '';
  if (!res.body || !ctype.includes('text/event-stream')) {
    // Non-streaming fallback: some compatible endpoints ignore stream:true.
    const json = await res.json().catch(() => null);
    const text = json?.choices?.[0]?.message?.content || '';
    if (!text) throw new Error(t('errors.emptyResponse'));
    onDelta(text);
    return text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let full = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const parsed = Core.parseSSELine(line);
      if (parsed?.delta) { full += parsed.delta; onDelta(parsed.delta); }
      if (parsed?.done) return full;
    }
  }
  if (buf.trim()) {
    const parsed = Core.parseSSELine(buf);
    if (parsed?.delta) { full += parsed.delta; onDelta(parsed.delta); }
  }
  return full;
}

function buildMessages(task, payload, settings) {
  const lang = Core.resolveTarget(settings, settings.browserLang).name;
  if (task === 'translate-post') {
    return [
      { role: 'system', content: `You are a translator. Translate the post title and body the user gives you into ${lang}. Keep paragraphs, links, code, usernames and subreddit names as-is; add no explanation. Output exactly in this format:
${Core.TITLE_MARK}
<translated title>
${Core.BODY_MARK}
<translated body>` },
      { role: 'user', content: `Title: ${payload.title || ''}\n\nBody:\n${payload.body || ''}` },
    ];
  }
  if (task === 'translate') {
    return [
      { role: 'system', content: `You are a translator. Translate the text the user gives you into ${lang}. Keep paragraphs, links, code, usernames and subreddit names as-is; output only the translation, no explanation.` },
      { role: 'user', content: payload.text || '' },
    ];
  }
  if (task === 'polish') {
    return [
      { role: 'system', content: `You are an editor. Polish the user's translated text following this instruction: ${payload.style || settings.polishPrompt || t('polish.defaultPrompt')} Output only the polished text, no explanation.` },
      { role: 'user', content: payload.text || '' },
    ];
  }
  if (task === 'condense') {
    return [
      { role: 'system', content: `You turn one post plus picked replies into copy for an image card. Output only JSON, no code fences, in this format: {"title":"title, max 30 chars","intro":"body summary, max 120 chars","quotes":[{"text":"the essence of one reply, max 80 chars","author":"u/author"}]}. At most 4 quotes. Never invent information that isn't in the original, and never drop authors. Language: ${lang}.` },
      { role: 'user', content: payload.text || '' },
    ];
  }
  throw new Error(t('errors.unknownTask', { task }));
}

/* ---- Built-in translator via offscreen document ---- */
let offscreenReady = null;
async function ensureOffscreen() {
  if (!chrome.offscreen) throw new Error(t('errors.offscreenUnsupported'));
  if (!offscreenReady) {
    offscreenReady = (async () => {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
      }).catch(() => []);
      if (!contexts.length) {
        await chrome.offscreen.createDocument({
          url: 'offscreen.html',
          reasons: ['WORKERS'],
          justification: 'Host Chrome built-in Translator API, unavailable in service workers.',
        });
      }
    })().catch((e) => { offscreenReady = null; throw e; });
  }
  return offscreenReady;
}

async function builtinTranslateOne(settings, text, onStatus, sourceOverride) {
  await ensureOffscreen();
  const target = Core.resolveTarget(settings, settings.browserLang);
  const res = await chrome.runtime.sendMessage({
    target: 'postlingo-offscreen', action: 'translate',
    payload: { text, sourceLang: sourceOverride || settings.sourceLang || 'auto', targetCode: target.code },
  });
  if (!res) return { ok: false, code: 'unavailable', error: t('errors.builtinNoResponse') };
  if (res.errorKey) res.error = t(res.errorKey, res.errorVars);
  return res;
}

/* Returns {text, engineUsed} or throws. Engine: auto|builtin|own (+override). */
async function runTranslation(task, payload, settings, onDelta, onStatus) {
  const engine = payload.engineOverride || settings.engine || 'auto';
  const ownAI = async () => {
    validate(settings);
    const messages = buildMessages(task, payload, settings);
    return streamChat(settings, messages, payload.signal, onDelta);
  };
  if (engine === 'own') return { text: await ownAI(), engineUsed: 'own' };

  const builtin = async () => {
    if (task === 'translate-post') {
      const parts = [];
      // Detect the source language ONCE from title+body: detecting the
      // short title alone misfires (names/numbers) and can return the
      // title untranslated while the body translates fine.
      let sharedSource = payload.sourceLangOverride || '';
      if (!sharedSource && (!settings.sourceLang || settings.sourceLang === 'auto') &&
          payload.title && payload.body) {
        await ensureOffscreen();
        const det = await chrome.runtime.sendMessage({
          target: 'postlingo-offscreen', action: 'detect',
          text: (payload.title + '\n' + payload.body).slice(0, 2000),
        }).catch(() => null);
        if (!sharedSource && det?.language) sharedSource = det.language;
      }
      if (payload.title) {
        const t = await builtinTranslateOne(settings, payload.title, onStatus, sharedSource);
        if (!t.ok) return t;
        parts.push(Core.TITLE_MARK + '\n' + t.text);
      }
      if (payload.body) {
        const b = await builtinTranslateOne(settings, payload.body, onStatus, sharedSource);
        if (!b.ok) return b;
        parts.push(Core.BODY_MARK + '\n' + b.text);
        if (onDelta) onDelta(parts.join('\n'));
      }
      return { ok: true, text: parts.join('\n'), sourceLanguage: sharedSource };
    }
    const r = await builtinTranslateOne(settings, payload.text || '', onStatus, payload.sourceLangOverride || '');
    if (r.ok && onDelta) onDelta(r.text);
    return r;
  };

  let res;
  try { res = await builtin(); }
  catch { res = { ok: false, code: 'unavailable', error: t('errors.builtinUnavailable') }; }
  if (res.ok) return { text: res.text, engineUsed: 'builtin', sourceLanguage: res.sourceLanguage || '' };
  // Auto + configured AI: never stall on the built-in pack — use the AI.
  if (engine === 'auto' && hasOwnAI(settings)) {
    if (onStatus) onStatus(t('errors.builtinFallback'));
    return { text: await ownAI(), engineUsed: 'own' };
  }
  if (res.code === 'needs-download') {
    // Not a dead end: caller shows a download card; pending work retries
    // automatically once the pack lands.
    throw Object.assign(new Error(t('download.needed', {
      source: res.sourceLanguage, target: res.targetLanguage,
    })), {
      code: 'needs-download',
      sourceLanguage: res.sourceLanguage,
      targetLanguage: res.targetLanguage,
      hasOwnAI: hasOwnAI(settings),
    });
  }
  const err = new Error(engine === 'builtin'
    ? res.error : res.error + t('errors.configureAiHint'));
  err.code = res.code || '';
  err.sourceLanguage = res.sourceLanguage || '';
  err.targetLanguage = res.targetLanguage || '';
  throw err;
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'postlingo-ai') return;
  let controller = null;
  port.onDisconnect.addListener(() => { if (controller) controller.abort(); });
  port.onMessage.addListener(async (msg) => {
    if (msg.type === 'cancel') { if (controller) controller.abort(); return; }
    if (msg.type !== 'ai') return;
    controller = new AbortController();
    try {
      const settings = await getSettings();
      await I18n.init(settings.uiLang || 'en');
      const payload = { ...(msg.payload || {}), signal: controller.signal };
      const onDelta = (delta) => {
        try { port.postMessage({ type: 'delta', id: msg.id, delta }); } catch { /* port closed */ }
      };
      const onStatus = (text) => {
        try { port.postMessage({ type: 'status', id: msg.id, text }); } catch { /* port closed */ }
      };
      let full, engineUsed = 'own', sourceLanguage = '';
      if (msg.task === 'translate' || msg.task === 'translate-post') {
        ({ text: full, engineUsed, sourceLanguage } = await runTranslation(msg.task, payload, settings, onDelta, onStatus));
      } else {
        // Polish / condense always use the user's own AI.
        validate(settings);
        const messages = buildMessages(msg.task, payload, settings);
        full = await streamChat(settings, messages, controller.signal, onDelta);
      }
      try { port.postMessage({ type: 'done', id: msg.id, text: full, engineUsed, sourceLanguage }); } catch { /* port closed */ }
    } catch (e) {
      const aborted = e.name === 'AbortError';
      try {
        port.postMessage({
          type: aborted ? 'cancelled' : 'error', id: msg.id,
          error: aborted ? t('errors.cancelled') : String(e.message || e),
          code: e.code || '', sourceLanguage: e.sourceLanguage || '',
          targetLanguage: e.targetLanguage || '', hasOwnAI: !!e.hasOwnAI,
        });
      } catch { /* port closed */ }
    }
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'postlingo-builtin-availability') {
    (async () => {
      try {
        const settings = await getSettings();
        await I18n.init(settings.uiLang || 'en');
        await ensureOffscreen();
        const target = Core.resolveTarget(settings, settings.browserLang);
        const res = await chrome.runtime.sendMessage({
          target: 'postlingo-offscreen', action: 'availability',
          sourceLang: msg.sourceLang || settings.sourceLang || 'auto',
          targetCode: msg.targetCode || target.code,
          sampleText: msg.sampleText || '',
        });
        if (res && res.errorKey) res.error = t(res.errorKey, res.errorVars);
        sendResponse(res || { ok: false, status: 'unsupported' });
      } catch {
        sendResponse({ ok: false, status: 'unsupported' });
      }
    })();
    return true;
  }
  if (msg.type === 'postlingo-pack-downloaded') {
    (async () => {
      const pair = (msg.sourceLanguage || '') + '>' + (msg.targetLanguage || '');
      try {
        const stored = await chrome.storage.local.get('packReady');
        await chrome.storage.local.set({
          packReady: { ...(stored.packReady || {}), [pair]: Date.now() },
        });
      } catch { /* storage unavailable */ }
      let tabId = msg.tabId;
      try {
        const pend = await chrome.storage.local.get('pendingPack');
        if ((tabId == null || tabId === '') && pend.pendingPack?.tabId != null) {
          tabId = pend.pendingPack.tabId;
        }
        await chrome.storage.local.remove('pendingPack');
      } catch { /* storage unavailable */ }
      if (tabId != null && tabId !== '') {
        try {
          await chrome.tabs.sendMessage(Number(tabId), {
            type: 'postlingo-pack-downloaded',
            sourceLanguage: msg.sourceLanguage, targetLanguage: msg.targetLanguage,
          });
        } catch { /* tab may be gone; storage flag still notifies listeners */ }
      }
      sendResponse({ ok: true });
    })();
    return true;
  }
  if (msg.type === 'postlingo-open-popup') {
    // Anchored extension popup only — never a new tab or window. When a
    // language-pack download is pending, remember it so the popup shows
    // the download button (the click there is the required gesture).
    (async () => {
      try {
        if (msg.pendingDownload) {
          await chrome.storage.local.set({ pendingPack: {
            sourceLanguage: msg.sourceLanguage || '',
            targetLanguage: msg.targetLanguage || '',
            tabId: sender.tab?.id ?? null, at: Date.now(),
          } });
        }
        if (chrome.action?.openPopup) { await chrome.action.openPopup(); sendResponse({ ok: true }); }
        else sendResponse({ ok: false });
      } catch { sendResponse({ ok: false }); }
    })();
    return true;
  }
  if (msg.type !== 'postlingo-test') return;
  (async () => {
    try {
      const settings = await getSettings();
      await I18n.init(settings.uiLang || 'en');
      validate(settings);
      const url = Core.normalizeEndpoint(settings.baseUrl, 'models');
      const res = await fetch(url, { headers: aiHeaders(settings) });
      if (!res.ok) throw new Error(t('errors.testReturned', { status: res.status }));
      sendResponse({ ok: true });
    } catch (e) {
      sendResponse({ ok: false, error: String(e.message || e) });
    }
  })();
  return true;
});
