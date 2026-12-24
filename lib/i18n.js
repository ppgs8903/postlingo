/* i18n runtime: vendored i18next (lib/vendor/i18next.min.js, MIT) with
   locale JSON from src/locales/{en,zh,ja}.json as the single source of
   truth. English keys, English is the default UI language.
   Keys are managed with i18next-cli: npm run i18n:extract / i18n:status. */
(function (root) {
  'use strict';
  const SUPPORTED = ['en', 'zh', 'ja'];
  const scriptSrc = (typeof document !== 'undefined' && document.currentScript)
    ? document.currentScript.src : '';

  function normalize(lang) {
    const l = String(lang || 'en').toLowerCase();
    if (l.startsWith('zh')) return 'zh';
    if (l.startsWith('ja')) return 'ja';
    return 'en';
  }
  function localeUrl(lang) {
    const path = 'src/locales/' + lang + '.json';
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL) {
      return chrome.runtime.getURL(path);
    }
    if (scriptSrc) return new URL('../' + path, scriptSrc).href;
    return path;
  }
  const cache = {};
  async function loadResource(lang) {
    if (!cache[lang]) {
      const res = await fetch(localeUrl(lang));
      if (!res.ok) throw new Error('locale load failed: ' + lang);
      cache[lang] = await res.json();
    }
    return cache[lang];
  }

  let ready = null;
  let current = 'en';
  async function init(lang) {
    current = normalize(lang);
    const [en, target] = await Promise.all([
      loadResource('en'),
      current === 'en' ? null : loadResource(current),
    ]);
    const resources = { en: { translation: en } };
    if (target) resources[current] = { translation: target };
    if (!root.i18next.isInitialized) {
      await root.i18next.init({
        lng: current,
        fallbackLng: 'en',
        resources,
        keySeparator: '.',
        nsSeparator: false,
        interpolation: { escapeValue: false },
        returnEmptyString: false,
      });
    } else {
      for (const [lng, res] of Object.entries(resources)) {
        root.i18next.addResourceBundle(lng, 'translation', res.translation, true, true);
      }
      await root.i18next.changeLanguage(current);
    }
    return current;
  }
  function ensure(lang) {
    const want = normalize(lang);
    if (!ready || want !== current) ready = init(want);
    return ready;
  }
  function t(key, vars) {
    return root.i18next.t(key, vars || {});
  }

  root.PostLingoI18n = {
    SUPPORTED,
    normalize,
    init: ensure,
    setLanguage: ensure,
    t,
    get language() { return current; },
  };
})(typeof self !== 'undefined' ? self : globalThis);
