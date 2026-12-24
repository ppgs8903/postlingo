/** i18next-cli configuration.
 * English keys, English is the primary/default language.
 * Locale files in src/locales/{en,zh,ja}.json are the single source of
 * truth, loaded at runtime by lib/i18n.js (vendored i18next).
 *   npm run i18n:extract   # scan t('...') calls, update locale files
 *   npm run i18n:status    # per-language coverage report
 */
export default {
  locales: ['en', 'zh', 'ja'],
  extract: {
    input: ['content.js', 'popup.js', 'background.js', 'offscreen.js', 'download.js', 'lib/i18n.js', 'lib/core.js'],
    output: 'src/locales/{{language}}.json',
    defaultNS: false,
    keySeparator: '.',
    nsSeparator: false,
    functions: ['t'],
    sort: true,
    // Keys referenced dynamically (offscreen error keys, data-i18n attrs).
    preservePatterns: [
      // Referenced from popup.html data-i18n attributes (no HTML plugin):
      'app.*', 'popup.tabs.*', 'reading.*', 'mode.*', 'collectionTab.*',
      'panel.*', 'download.*',
      'translateTab.engine', 'translateTab.language', 'translateTab.sourceLanguage',
      'translateTab.targetLanguage', 'translateTab.customTarget',
      'translateTab.customTargetPlaceholder', 'translateTab.languageNote',
      'translateTab.checkBuiltin', 'settings.*',
      'image.warm', 'image.dark', 'image.ratio*',
      'actions.copyAll', 'actions.exportMd', 'actions.clear', 'actions.save',
      // Referenced dynamically as error keys from offscreen.js:
      'errors.builtin*',
    ],
  },
};
