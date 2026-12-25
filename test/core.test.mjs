import assert from 'node:assert';
import { readFileSync } from 'node:fs';
// lib/core.js is a UMD script for the extension; evaluate it with a
// CommonJS shim (package.json is type:module for i18next-cli config).
const coreModule = { exports: {} };
new Function('module', 'exports', readFileSync(new URL('../lib/core.js', import.meta.url), 'utf8'))(
  coreModule, coreModule.exports);
const Core = coreModule.exports;

// endpoint normalization
assert.equal(Core.normalizeEndpoint('https://api.example.com/v1/', 'chat'), 'https://api.example.com/v1/chat/completions');
assert.equal(Core.normalizeEndpoint('https://api.example.com/v1/chat/completions', 'models'), 'https://api.example.com/v1/models');
assert.equal(Core.originPattern('https://api.example.com/v1'), 'https://api.example.com/*');
assert.equal(Core.originPattern('not a url'), '');
// BYO endpoint policy: https only, http loopback only, rest rejected
assert.equal(Core.validateBaseUrl('').ok, true);
assert.equal(Core.validateBaseUrl('https://api.example.com/v1').ok, true);
assert.equal(Core.validateBaseUrl('http://localhost:11434/v1').ok, true);
assert.equal(Core.validateBaseUrl('http://127.0.0.1:11434/v1').ok, true);
for (const bad of ['http://api.example.com/v1', 'http://192.168.1.5:11434/v1',
  'ftp://localhost/v1', 'ws://localhost/v1', 'file:///etc/passwd',
  'javascript:alert(1)', 'data:text/plain,x', 'https://user:pass@api.example.com/v1',
  'api.example.com/v1', '//api.example.com/v1']) {
  assert.equal(Core.validateBaseUrl(bad).ok, false, bad);
  assert.equal(Core.originPattern(bad), '', bad);
}
assert.equal(Core.originPattern('http://localhost:11434/v1'), 'http://localhost:11434/*');
assert.equal(Core.originPattern('https://api.example.com:8443/v1'), 'https://api.example.com:8443/*');

// SSE parsing
assert.deepEqual(Core.parseSSELine('data: {"choices":[{"delta":{"content":"你好"}}]}'), { delta: '你好' });
assert.deepEqual(Core.parseSSELine('data: [DONE]'), { done: true });
assert.equal(Core.parseSSELine(': keep-alive'), null);
assert.equal(Core.parseSSELine('data: {broken'), null);

// copy markdown keeps attribution
const md = Core.buildCopyMarkdown({
  title: 'Hello', body: 'Body', translationTitle: '你好', translation: '正文',
  author: 'example', subreddit: 'gamedev', permalink: 'https://example.com/p/1',
}, 'both');
assert.ok(md.includes('# Hello') && md.includes('# 你好'));
assert.ok(md.includes('Source: r/gamedev · u/example · https://example.com/p/1'));
assert.ok(!Core.buildCopyMarkdown({ title: 'T', body: 'B' }, 'orig').includes('Source'));

// title/body split
assert.deepEqual(Core.splitTitleBody('[[TITLE]]\n标题译文\n[[BODY]]\n正文译文'), { title: '标题译文', body: '正文译文' });
assert.deepEqual(Core.splitTitleBody('只有正文'), { title: '', body: '只有正文' });

// slots parsing tolerates fences, falls back safely
const slots = Core.parseSlots('```json\n{"title":"T","intro":"I","quotes":[{"text":"Q","author":"u/a"}]}\n```', {});
assert.equal(slots.title, 'T');
assert.equal(slots.quotes[0].author, 'u/a');
assert.equal(Core.parseSlots('not json', { title: 'FB', intro: '', quotes: [] }).title, 'FB');

// wrapping respects width (measure = char count)
const lines = Core.wrapText('一二三四五六七', 3, (t) => t.length);
assert.deepEqual(lines, ['一二三', '四五六', '七']);

console.log('core.test: all assertions passed');

// language resolution: not hardcoded, browser default, custom handling
assert.deepEqual(Core.resolveTarget({}, 'zh-CN'), { code: 'zh', name: '简体中文' });
assert.deepEqual(Core.resolveTarget({}, 'ja-JP'), { code: 'ja', name: '日本語' });
assert.deepEqual(Core.resolveTarget({ targetCode: 'ko' }, 'zh-CN'), { code: 'ko', name: '한국어' });
assert.deepEqual(Core.resolveTarget({ targetCustom: 'vi' }, 'zh-CN'), { code: 'vi', name: 'vi' });
assert.equal(Core.resolveTarget({ targetCustom: '越南语' }, 'zh-CN').name, '越南语');
assert.ok(Core.isBCP47('zh-Hant') && !Core.isBCP47('越南语'));
assert.notEqual(
  Core.cacheKey('builtin', 'auto', { code: 'zh' }),
  Core.cacheKey('own', 'auto', { code: 'zh' }));
console.log('language tests passed');

// auto-translate default ON (explicit stored off still wins via merge)
assert.equal(Core.DEFAULTS.autoTranslate, true);
assert.equal({ ...Core.DEFAULTS, ...{} }.autoTranslate, true);
assert.equal({ ...Core.DEFAULTS, ...{ autoTranslate: false } }.autoTranslate, false);

// chunking: long body split, nothing lost, each chunk within limit
const longBody = Array.from({ length: 40 }, (_, i) =>
  `Paragraph ${i} has some English text that must all be translated. ` +
  'It keeps going with more detail here.').join('\n\n');
const chunks = Core.chunkText(longBody, 500);
assert.ok(chunks.length > 3);
assert.ok(chunks.every((c) => c.length <= 500));
assert.equal(chunks.join('\n\n').replace(/\s+/g, ' '), longBody.replace(/\s+/g, ' '));
assert.deepEqual(Core.chunkText('short'), ['short']);
assert.deepEqual(Core.chunkText(''), []);
console.log('chunk/default tests passed');

// Fresh-install defaults: engine built-in, auto-translate on, UI/target from browser
assert.ok(Core.DEFAULTS.engine === 'builtin', 'default engine builtin');
assert.ok(Core.DEFAULTS.autoTranslate === true, 'default auto-translate on');
assert.ok(Core.defaultUiLang('ja-JP') === 'ja', 'ui ja');
assert.ok(Core.defaultUiLang('zh-CN') === 'zh', 'ui zh');
assert.ok(Core.defaultUiLang('fr-FR') === 'en', 'ui fr->en');
assert.ok(Core.resolveTarget({}, 'ja-JP').code === 'ja', 'target ja');
assert.ok(Core.resolveTarget({}, 'zh-TW').code === 'zh-Hant', 'target zh-Hant');
assert.ok(Core.resolveTarget({}, 'zh-CN').code === 'zh', 'target zh');
assert.ok(Core.resolveTarget({}, 'fr-FR').code === 'fr', 'target fr');
assert.ok(Core.resolveTarget({}, 'xx-YY').code === 'en', 'target unsupported->en');
assert.ok(Core.resolveTarget({ targetCode: 'ko' }, 'ja-JP').code === 'ko', 'explicit target preserved');
console.log('defaults/locale tests passed');

// Provider presets: previous set only; removed presets migrate to custom
assert.deepEqual(Object.keys(Core.PRESETS), ['openai-compatible','deepseek','openrouter','ollama','custom']);
assert.equal(Core.normalizeProvider('anthropic'), 'custom');
assert.equal(Core.normalizeProvider('gemini'), 'custom');
assert.equal(Core.normalizeProvider('xai'), 'custom');
assert.equal(Core.normalizeProvider('groq'), 'custom');
assert.equal(Core.normalizeProvider('mistral'), 'custom');
assert.equal(Core.normalizeProvider('openai'), 'openai-compatible');
assert.equal(Core.normalizeProvider('deepseek'), 'deepseek');
assert.equal(Core.normalizeProvider(''), 'openai-compatible');
console.log('provider preset tests passed');

// Language tag normalization: detector zh-Hans == preset zh (no fake pair error)
assert.equal(Core.normalizeLangTag('zh-Hans'), 'zh');
assert.equal(Core.normalizeLangTag('zh-CN'), 'zh');
assert.equal(Core.normalizeLangTag('zh-Hant'), 'zh-Hant');
assert.equal(Core.normalizeLangTag('zh-TW'), 'zh-Hant');
assert.equal(Core.normalizeLangTag('EN-us'), 'en-US');
assert.ok(Core.sameLang('zh-Hans', 'zh'));
assert.ok(Core.sameLang('zh-TW', 'zh-Hant'));
assert.ok(!Core.sameLang('zh-Hans', 'zh-Hant'));
assert.ok(!Core.sameLang('en', 'zh'));
assert.equal(Core.hasLetters('👍'), false);
assert.equal(Core.hasLetters('123 !!!'), false);
assert.equal(Core.hasLetters('👍 nice'), true);
assert.equal(Core.hasLetters('中文'), true);
console.log('lang normalize/hasLetters tests passed');
