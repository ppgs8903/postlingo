/* Offscreen document: the only place the built-in Translator API is called.
   Chrome 138+ desktop exposes global Translator / LanguageDetector here;
   they are unavailable in service workers, hence this document.
   Everything feature-detects and reports 'unavailable' so the caller can
   fall back to the user's own AI. */
'use strict';

/* Errors travel as i18n keys; the background worker localizes them. */
function unavailable(errorKey, errorVars, code) {
  return { ok: false, code: code || 'unavailable', errorKey, errorVars };
}
const normLang = (tag) => self.PostLingoCore
  ? self.PostLingoCore.normalizeLangTag(tag) : String(tag || '');

async function detectLanguage(text) {
  if (typeof LanguageDetector === 'undefined') return '';
  try {
    const availability = await LanguageDetector.availability();
    if (availability !== 'available') return '';
    const detector = await LanguageDetector.create();
    const results = await detector.detect(String(text || '').slice(0, 2000));
    if (detector.destroy) detector.destroy();
    const top = (results || []).find((r) => r.detectedLanguage && r.detectedLanguage !== 'und');
    return top ? top.detectedLanguage : '';
  } catch {
    return '';
  }
}

async function availabilityOf(sourceLanguage, targetLanguage, sampleText) {
  if (typeof Translator === 'undefined') {
    return { ok: true, status: 'unsupported', errorKey: 'errors.builtinUnsupported', targetLanguage };
  }
  let source = normLang(sourceLanguage);
  targetLanguage = normLang(targetLanguage);
  if ((!source || source === 'auto') && sampleText) {
    source = normLang(await detectLanguage(sampleText));
  }
  if (!source || source === 'auto') {
    return { ok: true, status: 'unknown-source', errorKey: 'errors.builtinUnknownSource', targetLanguage };
  }
  if (source === targetLanguage) {
    return { ok: true, status: 'available', sourceLanguage: source, targetLanguage };
  }
  try {
    const status = await Translator.availability({ sourceLanguage: source, targetLanguage });
    return { ok: true, status, sourceLanguage: source, targetLanguage };
  } catch {
    return { ok: true, status: 'unavailable', sourceLanguage: source, targetLanguage };
  }
}

async function translateBuiltin(payload, reportProgress) {
  if (typeof Translator === 'undefined') {
    return unavailable('errors.builtinUnsupported');
  }
  const targetLanguage = normLang(payload.targetCode);
  if (!targetLanguage) {
    return unavailable('errors.builtinNeedsCode');
  }
  let sourceLanguage = normLang(payload.sourceLang);
  if (!sourceLanguage || sourceLanguage === 'auto') {
    sourceLanguage = normLang(await detectLanguage(payload.text));
    if (!sourceLanguage) {
      return unavailable('errors.builtinDetectFailed');
    }
  }
  if (sourceLanguage === targetLanguage) {
    return { ok: true, text: payload.text, sourceLanguage };
  }
  let status;
  try {
    status = await Translator.availability({ sourceLanguage, targetLanguage });
  } catch {
    return unavailable('errors.builtinPairUnsupportedDetail',
      { source: sourceLanguage, target: targetLanguage }, 'unsupported-pair');
  }
  if (status === 'unavailable') {
    return unavailable('errors.builtinPairUnsupported', { source: sourceLanguage, target: targetLanguage }, 'unsupported-pair');
  }
  /* User activation does NOT propagate to this offscreen document, so
     Translator.create() here throws "Requires a user gesture..." while the
     pack is downloadable/downloading. Never attempt it: report a structured
     needs-download so the caller can offer a real download button in a
     document that has the click. */
  if (status === 'downloadable' || status === 'downloading') {
    return { ok: false, code: 'needs-download', sourceLanguage, targetLanguage };
  }
  let translator;
  try {
    translator = await Translator.create({
      sourceLanguage,
      targetLanguage,
      monitor(m) {
        m.addEventListener('downloadprogress', (e) => {
          if (reportProgress) reportProgress(e.loaded);
        });
      },
    });
  } catch (e) {
    if (/user gesture/i.test(String(e.message || e))) {
      return { ok: false, code: 'needs-download', sourceLanguage, targetLanguage };
    }
    return unavailable('errors.builtinCreateFailed');
  }
  try {
    // Chunk long bodies so the tail is never silently truncated.
    const chunks = self.PostLingoCore
      ? self.PostLingoCore.chunkText(payload.text) : [payload.text];
    const parts = [];
    for (const piece of chunks) {
      let text = '';
      if (translator.translateStreaming) {
        const stream = translator.translateStreaming(piece);
        for await (const chunk of stream) {
          // Some builds yield cumulative text, others deltas; handle both.
          text = chunk.startsWith(text) && text ? chunk : text + chunk;
          if (reportProgress) reportProgress(null, parts.concat(text).join('\n\n'));
        }
      } else {
        text = await translator.translate(piece);
      }
      parts.push(text);
    }
    return { ok: true, text: parts.join('\n\n'), sourceLanguage };
  } catch {
    return { ok: false, code: 'failed', errorKey: 'errors.builtinFailed' };
  } finally {
    if (translator.destroy) translator.destroy();
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'postlingo-offscreen') return;
  (async () => {
    if (msg.action === 'availability') {
      sendResponse(await availabilityOf(msg.sourceLang, msg.targetCode, msg.sampleText));
    } else if (msg.action === 'translate') {
      sendResponse(await translateBuiltin(msg.payload || {}, (loaded, partial) => {
        try {
          chrome.runtime.sendMessage({
            target: 'pl-background-progress', id: msg.id, loaded, partial,
          });
        } catch { /* background may not be listening */ }
      }));
    } else if (msg.action === 'detect') {
      sendResponse({ ok: true, language: await detectLanguage(msg.text) });
    }
  })();
  return true;
});
