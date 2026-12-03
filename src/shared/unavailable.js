// Why a page can't be read aloud.
import { t } from './i18n.js';

const KEYS = { internal: 'unavailableInternal', store: 'unavailableStore', file: 'unavailableFile', pdf: 'unavailablePdf', other: 'unavailableOther' };

/** The reason in words for the user. */
export function unavailableText(why) {
  return t(KEYS[why] ?? KEYS.other);
}

/** Picks the reason from the address of the tab (unknown for pages the extension may not even see). */
export function whyUnavailable(url) {
  if (!url || /^(chrome|edge|about|devtools|view-source|chrome-extension|chrome-untrusted|chrome-search):/i.test(url)) return 'internal';
  if (/^https?:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url)) return 'store';
  if (/^file:/i.test(url)) return /\.pdf$/i.test(url) ? 'pdf' : 'file';
  if (/\.pdf($|[?#])/i.test(url)) return 'pdf';
  return 'other';
}
