/* Fallback i18n parity check (also runs without i18next-cli installed):
   every locale must have exactly the English key set, no empty values,
   and identical {{placeholders}}. Exit 1 on any mismatch. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const langs = ['en', 'zh', 'ja'];
const flat = {};
for (const lang of langs) {
  const data = JSON.parse(readFileSync(join(root, 'src/locales', lang + '.json'), 'utf8'));
  flat[lang] = {};
  (function walk(node, prefix) {
    for (const [k, v] of Object.entries(node)) {
      const key = prefix ? prefix + '.' + k : k;
      if (v && typeof v === 'object') walk(v, key);
      else flat[lang][key] = String(v);
    }
  })(data, '');
}
const enKeys = Object.keys(flat.en).sort();
let failed = false;
for (const lang of langs) {
  const keys = Object.keys(flat[lang]).sort();
  const missing = enKeys.filter((k) => !(k in flat[lang]));
  const extra = keys.filter((k) => !(k in flat.en));
  const empty = keys.filter((k) => !flat[lang][k].trim());
  const ph = (s) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort().join(',');
  const phMismatch = enKeys.filter((k) => k in flat[lang] && ph(flat.en[k]) !== ph(flat[lang][k]));
  const ok = !missing.length && !extra.length && !empty.length && !phMismatch.length;
  console.log(`${lang}: ${keys.length}/${enKeys.length} keys (${Math.round(keys.length / enKeys.length * 100)}%)` +
    (ok ? ' OK' : ` missing=[${missing}] extra=[${extra}] empty=[${empty}] placeholders=[${phMismatch}]`));
  if (!ok) failed = true;
}
if (failed) process.exit(1);
console.log('i18n-check: all locales at parity with en');
