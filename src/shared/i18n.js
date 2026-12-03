// The language of the extension's own interface: Chinese for a Chinese browser, English otherwise.
import { MESSAGES } from './messages.js';

let locale = '';

function detect() {
  let tag = '';
  try { tag = chrome.i18n.getUILanguage(); } catch { /* no chrome.i18n here (the audio document) */ }
  // Outside a browser (the unit tests) it is Chinese, the language the extension was written in.
  tag ||= typeof document === 'undefined' ? 'zh' : globalThis.navigator?.language ?? 'zh';
  return /^zh\b/i.test(tag) ? 'zh' : 'en';
}

/** @returns {'zh' | 'en'} */
export function uiLocale() {
  return (locale ||= detect());
}

/** For tests. */
export function setLocale(next) {
  locale = next;
}

/** The message `key` in the interface language, with {0}, {1}… replaced by `values`. */
export function t(key, ...values) {
  const text = MESSAGES[uiLocale()][key] ?? MESSAGES.zh[key] ?? key;
  return values.length ? text.replace(/\{(\d)\}/g, (_, i) => String(values[i] ?? '')) : text;
}

/** Fills in the text of a static page: every element with data-i18n="key". */
export function translatePage(doc = document) {
  doc.documentElement.lang = uiLocale() === 'zh' ? 'zh-CN' : 'en';
  for (const el of doc.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
}
