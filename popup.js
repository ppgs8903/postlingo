'use strict';
const Core = window.PostLingoCore;
const I18n = window.PostLingoI18n;
const t = (key, vars) => I18n.t(key, vars);
const $ = (id) => document.getElementById(id);
let settings = { ...Core.DEFAULTS };
let collection = [];

const POLISH_PRESETS = [
  { label: () => t('polish.presetFaithful'), prompt: () => t('polish.presetFaithfulPrompt') },
  { label: () => t('polish.presetCasual'), prompt: () => t('polish.presetCasualPrompt') },
  { label: () => t('polish.presetCatchy'), prompt: () => t('polish.presetCatchyPrompt') },
];

function presetLabel(key) {
  if (key === 'ollama') return t('presets.ollamaLocal');
  if (key === 'custom') return t('presets.custom');
  return Core.PRESETS[key].label;
}
const ENGINES = {
  auto: { label: () => t('translateTab.engineAuto'), desc: () => t('translateTab.engineAutoDesc') },
  builtin: { label: () => t('translateTab.engineBuiltin'), desc: () => t('translateTab.engineBuiltinDesc') },
  own: { label: () => t('translateTab.engineOwn'), desc: () => t('translateTab.engineOwnDesc') },
};

function renderEngines() {
  const wrap = $('enginePresets');
  wrap.innerHTML = '';
  for (const [key, engine] of Object.entries(ENGINES)) {
    const b = document.createElement('button');
    b.className = 'preset card-opt' + (settings.engine === key ? ' on' : '');
    b.textContent = engine.label();
    b.onclick = async () => {
      settings.engine = key;
      renderEngines();
      collect();
      await chrome.storage.local.set({ settings });
      checkBuiltin();
    };
    wrap.appendChild(b);
  }
  $('engineNote').textContent = ENGINES[settings.engine] ? ENGINES[settings.engine].desc() : '';
  renderEngineExtras();
}

/* Built-in pack status/download/check only make sense for the built-in
   or auto engine. With "My AI" selected they are irrelevant noise —
   show the AI configuration state and a way to Settings instead. */
function renderEngineExtras() {
  const own = settings.engine === 'own';
  $('builtinStatus').hidden = own;
  $('checkBuiltin').hidden = own;
  if (own) $('downloadPack').hidden = true;
  const ai = $('aiEngineStatus');
  ai.hidden = !own;
  $('goAiSettings').hidden = !own;
  if (own) {
    const configured = !!(settings.baseUrl && settings.model);
    ai.textContent = configured
      ? t('translateTab.aiConfigured', { model: settings.model })
      : t('translateTab.aiNotConfigured');
    ai.className = 'status ' + (configured ? 'ok' : 'err');
  }
}

function renderLanguages() {
  const src = $('sourceLang');
  src.innerHTML = '<option value="auto">' + t('translateTab.autoDetect') + '</option>' +
    Core.LANG_PRESETS.map((l) => `<option value="${l.code}">${l.name} (${l.code})</option>`).join('');
  src.value = settings.sourceLang || 'auto';
  const tgt = $('targetLang');
  tgt.innerHTML = Core.LANG_PRESETS.map((l) => `<option value="${l.code}">${l.name} (${l.code})</option>`).join('');
  const resolved = Core.resolveTarget(settings, (typeof chrome!=='undefined'&&chrome.i18n?.getUILanguage?.())||navigator.language);
  tgt.value = resolved.code;
  if (!tgt.value) tgt.selectedIndex = 0;
  $('targetCustom').value = settings.targetCustom || '';
}

function builtinStatusText(status) {
  switch (status) {
    case 'available': return t('translateTab.builtinAvailable');
    case 'downloadable': return t('translateTab.builtinDownloadable');
    case 'downloading': return t('translateTab.builtinDownloading');
    case 'unavailable': return t('translateTab.builtinUnavailable');
    case 'unsupported': return t('translateTab.builtinUnsupported');
    case 'unknown-source': return t('translateTab.builtinUnknownSource');
    default: return status;
  }
}
let packInfo = { source: '', target: '' };
function checkBuiltin() {
  if (settings.engine === 'own') { renderEngineExtras(); return; }
  const el = $('builtinStatus');
  el.textContent = t('translateTab.checkingBuiltin');
  if (typeof chrome === 'undefined' || !chrome.runtime) { el.textContent = ''; return; }
  chrome.runtime.sendMessage({ type: 'postlingo-builtin-availability' }, (res) => {
    if (chrome.runtime.lastError || !res) {
      el.textContent = builtinStatusText('unsupported');
      el.className = 'status err';
      $('downloadPack').hidden = true;
      return;
    }
    packInfo = { source: res.sourceLanguage || '', target: res.targetLanguage || '' };
    el.textContent = res.status === 'available' && packInfo.source
      ? t('settings.packReady', { source: packInfo.source, target: packInfo.target })
      : builtinStatusText(res.status);
    el.className = 'status ' + (['available', 'downloadable', 'downloading', 'unknown-source'].includes(res.status) ? 'ok' : 'err');
    // One clear next action when the pack still needs its one-time download.
    $('downloadPack').hidden =
      !['downloadable', 'downloading', 'unknown-source'].includes(res.status);
  });
}

const THEME_META = {
  auto: ['◐', () => t('popup.themeAuto')],
  light: ['☀', () => t('popup.themeLight')],
  dark: ['☾', () => t('popup.themeDark')],
};
function applyPopupTheme() {
  const theme = settings.theme || 'auto';
  document.documentElement.dataset.theme = theme;
  const btn = $('themeToggle');
  if (btn) { btn.textContent = THEME_META[theme][0]; btn.title = THEME_META[theme][1](); }
}
let toastTimer = null;
function showToast(text, success = true) {
  const t = $('toast');
  if (!t) return;
  t.textContent = text;
  t.className = 'toast show' + (success ? ' success' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = 'toast'; }, 2400);
}


/* First-run data disclosure: prominent in-UI consent before any
   translation/collection (Chrome Web Store disclosure policy). */
function renderConsent() {
  const box = $('consentBox');
  if (!box) return;
  const granted = settings.dataConsent === 'granted';
  box.hidden = granted;
  $('consentDeclinedNote').hidden = settings.dataConsent !== 'declined';
}
async function setConsent(value) {
  settings.dataConsent = value;
  await chrome.storage.local.set({ settings });
  renderConsent();
}

async function load() {
  const stored = typeof chrome !== 'undefined' && chrome.storage
    ? await chrome.storage.local.get(['settings', 'collection', 'basket']) : {};
  // Migrate pre-PostLingo storage key (basket).
  if (!Array.isArray(stored.collection) && Array.isArray(stored.basket)) {
    stored.collection = stored.basket;
    chrome.storage.local.set({ collection: stored.collection });
    chrome.storage.local.remove?.(['basket']);
  }
  collection = Array.isArray(stored.collection) ? stored.collection : [];
  settings = { ...Core.DEFAULTS, ...(stored.settings || {}) };
  settings.provider = Core.normalizeProvider(settings.provider);
  if (!stored.settings?.uiLang) settings.uiLang = Core.defaultUiLang(
    (typeof chrome !== 'undefined' && chrome.i18n?.getUILanguage?.()) || navigator.language);
  await I18n.init(settings.uiLang || 'en');
  applyI18n();
  renderConsent();
  renderCollection();
  settings.browserLang = navigator.language;
  applyPopupTheme();
  renderPresets();
  renderEngines();
  renderLanguages();
  checkBuiltin();
  // Restore the last tab left open (pending-pack jump below overrides).
  try {
    const lastTab = (await chrome.storage.local.get('popupTab')).popupTab;
    if (['read', 'collection', 'translate', 'settings'].includes(lastTab)) {
      showPopupTab(lastTab, false);
    }
  } catch { /* first open: Reading */ }
  // A download was pending (iframe fallback): jump to Translate tab and
  // surface the download button for that exact pair.
  try {
    const pend = (await chrome.storage.local.get('pendingPack')).pendingPack;
    if (pend && Date.now() - (pend.at || 0) < 10 * 60 * 1000) {
      packInfo = { source: pend.sourceLanguage || '', target: pend.targetLanguage || '' };
      document.querySelector('[data-tab="translate"]')?.click();
      $('downloadPack').hidden = false;
      $('builtinStatus').textContent = t('download.needed',
        { source: packInfo.source || 'auto', target: packInfo.target });
      $('builtinStatus').className = 'status ok';
    }
  } catch { /* no pending download */ }
  $('baseUrl').value = settings.baseUrl;
  $('model').value = settings.model;
  $('apiKey').value = settings.apiKey;
  renderDisplayMode();
  $('showButtons').checked = settings.showButtons;
  $('bilingual').checked = settings.bilingual !== false;
  $('showSelection').checked = settings.showSelection !== false;
  $('autoTranslate').checked = !!settings.autoTranslate;
  $('themeSel').value = settings.theme || 'auto';
  $('polishPrompt').value = settings.polishPrompt || t('polish.defaultPrompt');
  $('uiLang').value = settings.uiLang || 'en';
  $('templateStyle').value = settings.templateStyle;
  $('templateRatio').value = settings.templateRatio;
}

function renderPresets() {
  const wrap = $('presets');
  wrap.innerHTML = '';
  for (const [key, preset] of Object.entries(Core.PRESETS)) {
    const b = document.createElement('button');
    b.className = 'preset card-opt' + (settings.provider === key ? ' on' : '');
    b.textContent = presetLabel(key);
    b.onclick = () => {
      settings.provider = key;
      if (preset.baseUrl) $('baseUrl').value = preset.baseUrl;
      if (preset.model) $('model').value = preset.model;
      renderPresets();
    };
    wrap.appendChild(b);
  }
  const pw = $('polishPresets');
  pw.innerHTML = '';
  for (const preset of POLISH_PRESETS) {
    const b = document.createElement('button');
    b.className = 'preset';
    b.textContent = preset.label();
    b.onclick = () => { $('polishPrompt').value = preset.prompt(); };
    pw.appendChild(b);
  }
}

function collect() {
  settings.baseUrl = $('baseUrl').value.trim();
  settings.model = $('model').value.trim();
  settings.apiKey = $('apiKey').value.trim();
  settings.browserLang = navigator.language;
  settings.sourceLang = $('sourceLang').value;
  settings.targetCode = $('targetLang').value;
  settings.targetCustom = $('targetCustom').value.trim();
  settings.targetLang = Core.resolveTarget(settings, (typeof chrome!=='undefined'&&chrome.i18n?.getUILanguage?.())||navigator.language).name;
  settings.showButtons = $('showButtons').checked;
  settings.bilingual = $('bilingual').checked;
  settings.showSelection = $('showSelection').checked;
  settings.autoTranslate = $('autoTranslate').checked;
  settings.theme = $('themeSel').value;
  settings.uiLang = $('uiLang').value;
  const pp = $('polishPrompt').value.trim();
  settings.polishPrompt = pp === t('polish.defaultPrompt') ? '' : pp;
  settings.templateStyle = $('templateStyle').value;
  settings.templateRatio = $('templateRatio').value;
}

async function save(statusEl) {
  collect();
  const v = Core.validateBaseUrl(settings.baseUrl);
  if (!v.ok) {
    setStatus(statusEl, t(v.reason === 'https' ? 'errors.httpsRequired' : 'errors.badBaseUrl'), false);
    return false;
  }
  const pattern = Core.originPattern(settings.baseUrl);
  if (pattern && chrome.permissions) {
    try {
      const granted = await chrome.permissions.request({ origins: [pattern] });
      if (!granted) {
        setStatus(statusEl, t('settings.permissionDenied'), false);
      }
    } catch { /* already granted or unsupported */ }
  }
  await chrome.storage.local.set({ settings });
  setStatus(statusEl, t('settings.saved'), true);
  showToast(t('settings.saved'));
  return true;
}

function setStatus(el, text, ok) {
  el.textContent = text;
  el.className = 'status ' + (ok ? 'ok' : 'err');
}

function showPopupTab(name, remember = true) {
  document.querySelectorAll('.tab-btn').forEach((b) =>
    b.setAttribute('aria-selected', String(b.dataset.tab === name)));
  document.querySelectorAll('.panel').forEach((p) => { p.hidden = p.dataset.panel !== name; });
  // Remember the last tab left open, restored on next popup open.
  if (remember && typeof chrome !== 'undefined' && chrome.storage) {
    chrome.storage.local.set({ popupTab: name }).catch?.(() => {});
  }
}
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.onclick = () => showPopupTab(btn.dataset.tab);
});

$('downloadPack').onclick = async () => {
  collect();
  await chrome.storage.local.set({ settings });
  // Download right here in the anchored popup: this click is the user
  // gesture Translator.create needs. No new tab, no new window.
  const btn = $('downloadPack');
  const el = $('builtinStatus');
  const source = (packInfo.source && packInfo.source !== 'auto') ? packInfo.source
    : (settings.sourceLang && settings.sourceLang !== 'auto' ? settings.sourceLang : 'en');
  const target = packInfo.target || Core.resolveTarget(settings, (typeof chrome!=='undefined'&&chrome.i18n?.getUILanguage?.())||navigator.language).code;
  if (typeof Translator === 'undefined') {
    el.textContent = t('errors.builtinUnsupported');
    el.className = 'status err';
    return;
  }
  btn.disabled = true;
  el.textContent = t('download.downloading', { percent: 0 });
  el.className = 'status ok';
  try {
    const translator = await Translator.create({
      sourceLanguage: source,
      targetLanguage: target,
      monitor(m) {
        m.addEventListener('downloadprogress', (e) => {
          el.textContent = t('download.downloading',
            { percent: Math.round((e.loaded || 0) * 100) });
        });
      },
    });
    if (translator.destroy) translator.destroy();
    el.textContent = t('download.done');
    showToast(t('download.done'));
    chrome.runtime.sendMessage({
      type: 'postlingo-pack-downloaded', sourceLanguage: source, targetLanguage: target,
    });
    checkBuiltin();
  } catch {
    el.textContent = t('download.failed');
    el.className = 'status err';
  } finally {
    btn.disabled = false;
  }
};
$('targetCustom').addEventListener('change', async () => { collect(); await chrome.storage.local.set({ settings }); checkBuiltin(); });
$('checkBuiltin').onclick = async () => { collect(); await chrome.storage.local.set({ settings }); checkBuiltin(); };
$('goAiSettings').onclick = () => document.querySelector('[data-tab="settings"]')?.click();
$('saveBtn').onclick = () => save($('aiStatus'));
$('savePolish').onclick = () => save($('polishStatus'));
for (const id of ['sourceLang', 'targetLang', 'showButtons', 'showSelection', 'autoTranslate', 'templateStyle', 'templateRatio']) {
  $(id).addEventListener('change', async () => { collect(); await chrome.storage.local.set({ settings }); checkBuiltin(); });
}
$('testBtn').onclick = async () => {
  if (!(await save($('aiStatus')))) return;
  setStatus($('aiStatus'), t('settings.testing'), true);
  chrome.runtime.sendMessage({ type: 'postlingo-test' }, (res) => {
    if (chrome.runtime.lastError) setStatus($('aiStatus'), chrome.runtime.lastError.message, false);
    else if (res?.ok) setStatus($('aiStatus'), t('settings.connected'), true);
    else setStatus($('aiStatus'), res?.error || t('settings.connectFailed'), false);
  });
};

$('themeToggle').onclick = async () => {
  const order = ['auto', 'light', 'dark'];
  settings.theme = order[(order.indexOf(settings.theme || 'auto') + 1) % order.length];
  applyPopupTheme();
  $('themeSel').value = settings.theme;
  collect();
  if (typeof chrome !== 'undefined' && chrome.storage) {
    await chrome.storage.local.set({ settings });
  }
};

/* ---------- Reading tab ---------- */
function renderDisplayMode() {
  document.querySelectorAll('#displayModeSeg button').forEach((b) =>
    b.classList.toggle('on', b.dataset.mode === (settings.displayMode || 'both')));
  $('bilingual').checked = settings.displayMode !== 'orig';
}
document.querySelectorAll('#displayModeSeg button').forEach((b) => {
  b.onclick = async () => {
    settings.displayMode = b.dataset.mode;
    settings.bilingual = b.dataset.mode !== 'orig';
    renderDisplayMode();
    collect();
    settings.displayMode = b.dataset.mode;
    if (typeof chrome !== 'undefined' && chrome.storage) {
      await chrome.storage.local.set({ settings });
    }
  };
});
$('bilingual').addEventListener('change', async () => {
  settings.displayMode = $('bilingual').checked ? 'both' : 'orig';
  renderDisplayMode();
  collect();
  settings.displayMode = $('bilingual').checked ? 'both' : 'orig';
  if (typeof chrome !== 'undefined' && chrome.storage) {
    await chrome.storage.local.set({ settings });
  }
});
async function copyToClipboard(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fallback */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  return ok;
}
$('copyLoaded').onclick = async () => {
  if (typeof chrome === 'undefined' || !chrome.tabs) {
    showToast(t('reading.useOnPostPage'), false);
    return;
  }
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error('no tab');
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'postlingo-copy-loaded' });
    if (!res?.ok || !res.markdown) throw new Error('empty');
    await copyToClipboard(res.markdown);
    showToast(t('reading.copyLoadedDone'));
  } catch {
    showToast(t('reading.useOnPostPage'), false);
  }
};

/* ---------- Collection tab (same collection as the page panel, via storage) ---------- */
function collectionMarkdown() {
  return collection.map((i) => Core.buildCopyMarkdown(i, 'both', t('copy.source'))).join('\n---\n\n');
}
function renderCollection() {
  $('collectionTitle').textContent = t('panel.title', { total: collection.length });
  const badge = $('collectionBadge');
  badge.textContent = String(collection.length);
  badge.hidden = collection.length === 0;
  const list = $('collectionList');
  list.innerHTML = '';
  if (!collection.length) {
    list.innerHTML = '<div class="collection-empty"></div>';
    list.firstChild.textContent = t('collectionTab.empty');
    return;
  }
  collection.forEach((entry, idx) => {
    const row = document.createElement('div');
    row.className = 'collection-row';
    const rank = document.createElement('span');
    rank.className = 'collection-rank';
    rank.textContent = String(idx + 1);
    const who = document.createElement('span');
    who.className = 'collection-who';
    who.textContent = entry.kind === 'post' ? t('panel.post')
      : entry.kind === 'selection' ? t('panel.selection')
      : (entry.author ? 'u/' + entry.author.replace(/^u\//, '') : t('panel.reply'));
    const sum = document.createElement('span');
    sum.className = 'collection-sum';
    sum.textContent = [entry.polishedTitle || entry.translationTitle || entry.title,
      entry.polished || entry.translation || entry.body || ''].filter(Boolean).join(' ').replace(/\s+/g, ' ');
    row.append(rank, who, sum);
    list.appendChild(row);
  });
}
async function persistCollection() {
  if (typeof chrome !== 'undefined' && chrome.storage) {
    await chrome.storage.local.set({ collection });
  }
  renderCollection();
}
$('collectionCopyAll').onclick = async () => {
  if (!collection.length) { showToast(t('collection.emptyFirst'), false); return; }
  await copyToClipboard(collectionMarkdown());
  showToast(t('collection.copyAllDone', { total: collection.length }));
};
$('collectionExport').onclick = () => {
  if (!collection.length) { showToast(t('collection.emptyFirst'), false); return; }
  const blob = new Blob([collectionMarkdown()], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'postlingo-export.md';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  showToast(t('collection.exported', { total: collection.length }));
};
$('collectionClear').onclick = async () => {
  if (!collection.length) { showToast(t('collection.alreadyEmpty'), false); return; }
  if (!confirm(t('collection.clearConfirm', { total: collection.length }))) return;
  collection = [];
  await persistCollection();
  showToast(t('collection.cleared'));
};
if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.collection) {
      collection = Array.isArray(changes.collection.newValue) ? changes.collection.newValue : [];
      renderCollection();
    }
    if (changes.packReady) checkBuiltin();
  });
}
$('themeSel').addEventListener('change', async () => {
  settings.theme = $('themeSel').value;
  applyPopupTheme();
  collect();
  settings.theme = $('themeSel').value;
  if (typeof chrome !== 'undefined' && chrome.storage) {
    await chrome.storage.local.set({ settings });
  }
});

/* Apply locale to static [data-i18n] nodes + re-render dynamic parts. */
function applyI18n() {
  document.documentElement.lang = I18n.language === 'zh' ? 'zh-CN' : I18n.language;
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    el.textContent = t(el.dataset.i18n);
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  });
  applyPopupTheme();
  renderPresets();
  renderEngines();
  renderLanguages();
  renderCollection();
  if (!$('polishPrompt').value ||
      POLISH_PRESETS.some((p) => $('polishPrompt').value === p.prompt())) {
    $('polishPrompt').value = settings.polishPrompt || t('polish.defaultPrompt');
  }
}
$('uiLang').addEventListener('change', async () => {
  settings.uiLang = $('uiLang').value;
  await I18n.setLanguage(settings.uiLang);
  applyI18n();
  collect();
  settings.uiLang = $('uiLang').value;
  if (typeof chrome !== 'undefined' && chrome.storage) {
    await chrome.storage.local.set({ settings });
  }
  checkBuiltin();
});

load();

$('consentAgree')?.addEventListener('click', async () => {
  await setConsent('granted');
  // Agreeing dismisses the disclosure and lands on Reading — never Settings.
  document.querySelector('[data-tab="read"]')?.click();
});
$('consentDecline')?.addEventListener('click', () => setConsent('declined'));
