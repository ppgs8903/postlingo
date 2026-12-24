/* Language-pack download page, embedded as an iframe inside the panel /
   download card (never a new tab or window). Chrome only lets
   Translator.create() start a pack download from a document that has a
   real user gesture; the click inside this iframe is that gesture.
   Progress shows inline here; on success we notify the parent page and
   the background, pending translation retries, parent removes iframe. */
'use strict';
const Core = window.PostLingoCore;
const I18n = window.PostLingoI18n;
const t = (key, vars) => I18n.t(key, vars);
const $ = (id) => document.getElementById(id);

const params = new URLSearchParams(location.search);
let source = params.get('source') || 'auto';
let target = params.get('target') || '';
const tabId = params.get('tabId') || '';
const embedded = params.get('embed') === '1';
if (embedded) document.body.classList.add('embed');
function postParent(msg) {
  try { parent.postMessage(msg, '*'); } catch { /* standalone */ }
}

function setStatus(text, err) {
  const el = $('status');
  el.textContent = text;
  el.className = 'status' + (err ? ' err' : '');
}

async function init() {
  let settings = { ...Core.DEFAULTS };
  try {
    const stored = await chrome.storage.local.get('settings');
    settings = { ...Core.DEFAULTS, ...(stored.settings || {}) };
  } catch { /* defaults */ }
  await I18n.init(settings.uiLang || 'en');
  document.title = t('download.windowTitle');
  document.documentElement.lang = I18n.language === 'zh' ? 'zh-CN' : I18n.language;
  if (!target) target = Core.resolveTarget(settings, navigator.language).code;
  if (!source || source === 'auto') source = settings.sourceLang || 'auto';

  $('kicker').textContent = t('download.title');
  $('desc').textContent = t('download.neededDesc');
  $('sourceLabel').textContent = t('download.sourceLabel');
  $('downloadBtn').textContent = t('download.button');

  const sel = $('sourceSel');
  sel.innerHTML = Core.LANG_PRESETS
    .map((l) => `<option value="${l.code}">${l.name} (${l.code})</option>`).join('');
  if (source && source !== 'auto' && Core.LANG_PRESETS.some((l) => l.code === source)) {
    sel.value = source;
    $('sourceWrap').hidden = true;
  } else {
    // Source unknown (auto-detect): let the user pick, defaulting to English.
    sel.value = 'en';
    $('sourceWrap').hidden = false;
    source = sel.value;
    sel.addEventListener('change', () => { source = sel.value; renderTitle(); });
  }
  renderTitle();

  if (typeof Translator === 'undefined') {
    $('downloadBtn').disabled = true;
    setStatus(t('errors.builtinUnsupported'), true);
    postParent({ type: 'postlingo-download-unavailable' });
  }
  postParent({ type: 'postlingo-download-ready', sourceLanguage: source, targetLanguage: target });
}

function renderTitle() {
  $('title').textContent = t('download.needed', { source, target });
}

$('downloadBtn').addEventListener('click', async () => {
  // This click is the user gesture Chrome requires to start the download.
  const btn = $('downloadBtn');
  btn.disabled = true;
  $('bar').style.display = 'block';
  setStatus(t('download.downloading', { percent: 0 }));
  try {
    const translator = await Translator.create({
      sourceLanguage: source,
      targetLanguage: target,
      monitor(m) {
        m.addEventListener('downloadprogress', (e) => {
          const percent = Math.round((e.loaded || 0) * 100);
          $('barFill').style.width = percent + '%';
          setStatus(t('download.downloading', { percent }));
          postParent({ type: 'postlingo-download-progress', percent });
        });
      },
    });
    if (translator.destroy) translator.destroy();
    $('barFill').style.width = '100%';
    setStatus(t('download.done'));
    try {
      await chrome.runtime.sendMessage({
        type: 'postlingo-pack-downloaded',
        sourceLanguage: source, targetLanguage: target, tabId,
      });
    } catch { /* background also records packReady in storage */ }
    postParent({
      type: 'postlingo-pack-downloaded',
      sourceLanguage: source, targetLanguage: target,
    });
  } catch {
    // Never show raw Chrome error strings.
    btn.disabled = false;
    $('bar').style.display = 'none';
    setStatus(t('download.failed'), true);
    postParent({ type: 'postlingo-download-failed' });
  }
});

init();
