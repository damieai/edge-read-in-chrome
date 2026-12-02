// Language detection and the choice of a voice for a language.

export const FALLBACK_VOICE = 'en-US-AvaMultilingualNeural';
export const DEFAULT_VOICES = {
  zh: 'zh-CN-XiaoxiaoNeural', 'zh-TW': 'zh-TW-HsiaoChenNeural', 'zh-HK': 'zh-HK-HiuMaanNeural',
  en: 'en-US-AvaMultilingualNeural', ja: 'ja-JP-NanamiNeural', ko: 'ko-KR-SunHiNeural',
  fr: 'fr-FR-DeniseNeural', de: 'de-DE-KatjaNeural', es: 'es-ES-ElviraNeural', it: 'it-IT-ElsaNeural',
  pt: 'pt-BR-FranciscaNeural', ru: 'ru-RU-SvetlanaNeural',
};

/** 'zh-Hant-TW' -> 'zh-TW', 'zh-CN' -> 'zh', 'en-GB' -> 'en'. The key voices are remembered under. */
export function langKey(tag) {
  const t = (tag || '').trim().toLowerCase().replace(/_/g, '-');
  if (!t) return '';
  const parts = t.split('-');
  if (parts[0] === 'zh') {
    if (parts.includes('hk') || parts.includes('mo') || parts[0] === 'yue') return 'zh-HK';
    if (parts.includes('tw') || parts.includes('hant')) return 'zh-TW';
    return 'zh';
  }
  if (parts[0] === 'yue') return 'zh-HK';
  return parts[0];
}

const CYRILLIC = ['ru', 'uk', 'bg', 'sr', 'be', 'kk', 'mk', 'mn'];
const ARABIC = ['ar', 'fa', 'ur', 'ps'];
const DEVANAGARI = ['hi', 'mr', 'ne'];
const NON_LATIN = new Set(['zh', 'zh-TW', 'zh-HK', 'ja', 'ko', 'he', 'th', 'el', ...CYRILLIC, ...ARABIC, ...DEVANAGARI]);

function countScripts(sample) {
  const n = { han: 0, kana: 0, hangul: 0, cyrillic: 0, arabic: 0, hebrew: 0, thai: 0, deva: 0, greek: 0, latin: 0 };
  let total = 0;
  for (const ch of sample) {
    const c = ch.codePointAt(0);
    let k = null;
    if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x20000 && c <= 0x2ffff)) k = 'han';
    else if (c >= 0x3040 && c <= 0x30ff) k = 'kana';
    else if ((c >= 0xac00 && c <= 0xd7af) || (c >= 0x1100 && c <= 0x11ff)) k = 'hangul';
    else if (c >= 0x0400 && c <= 0x04ff) k = 'cyrillic';
    else if (c >= 0x0600 && c <= 0x06ff) k = 'arabic';
    else if (c >= 0x0590 && c <= 0x05ff) k = 'hebrew';
    else if (c >= 0x0e00 && c <= 0x0e7f) k = 'thai';
    else if (c >= 0x0900 && c <= 0x097f) k = 'deva';
    else if (c >= 0x0370 && c <= 0x03ff) k = 'greek';
    else if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || (c >= 0xc0 && c <= 0x24f)) k = 'latin';
    if (k) { n[k]++; total++; }
  }
  return { n, total };
}

function scriptLanguage({ n, total }, hint) {
  if (!total) return null;
  const share = (k) => n[k] / total;
  if (share('kana') > 0.06) return 'ja';
  if (share('hangul') > 0.25) return 'ko';
  if (share('han') > 0.25) return hint.startsWith('zh') ? hint : 'zh';
  if (share('cyrillic') > 0.4) return CYRILLIC.includes(hint) ? hint : 'ru';
  if (share('arabic') > 0.4) return ARABIC.includes(hint) ? hint : 'ar';
  if (share('hebrew') > 0.4) return 'he';
  if (share('thai') > 0.4) return 'th';
  if (share('deva') > 0.4) return DEVANAGARI.includes(hint) ? hint : 'hi';
  if (share('greek') > 0.4) return 'el';
  return null;
}

/**
 * Decides the language from the writing system where that is unambiguous.
 * Returns null for Latin-script text, which needs a statistical detector.
 */
export function detectByScript(sample, hintTag) {
  return scriptLanguage(countScripts(sample), langKey(hintTag));
}

// A paragraph needs about this much text before it is worth changing voice for: roughly five
// English words or a dozen Chinese characters.
const SWITCH_WEIGHT = 30;
const baseOf = (key) => key.split('-')[0];

/**
 * The language to read one paragraph in, inside a text that as a whole is in `sessionLang`.
 * Only switches when the paragraph is clearly in another language: a different writing system,
 * or Latin script inside a non-Latin text. Latin-script languages can't be told apart here, so
 * for those it relies on `attrTag`, a lang attribute set on the paragraph or close to it.
 */
export function blockLanguage(text, sessionLang, attrTag) {
  const counts = countScripts(text);
  const { n, total } = counts;
  if (n.latin + 2.5 * (total - n.latin) < SWITCH_WEIGHT) return sessionLang;
  const attr = langKey(attrTag);
  const byScript = scriptLanguage(counts, attr || sessionLang);
  if (byScript) {
    if (baseOf(byScript) === baseOf(sessionLang)) return sessionLang;
    // A line of kanji without kana inside a Japanese text is still Japanese.
    if (sessionLang === 'ja' && baseOf(byScript) === 'zh' && baseOf(attr) !== 'zh') return sessionLang;
    return byScript;
  }
  if (n.latin / total < 0.9) return sessionLang;
  const latinAttr = attr && !NON_LATIN.has(attr) ? attr : '';
  if (NON_LATIN.has(sessionLang)) return latinAttr || 'en';
  return latinAttr || sessionLang;
}

/** Full detection; `detector` is chrome.i18n.detectLanguage where available. */
export async function detectLanguage(sample, hintTag, detector) {
  const byScript = detectByScript(sample, hintTag);
  if (byScript) return byScript;
  const hint = langKey(hintTag);
  const usableHint = hint && !NON_LATIN.has(hint) ? hint : '';
  try {
    const res = detector ? await detector(sample.slice(0, 2000)) : null;
    const top = res?.languages?.[0];
    if (top && top.language !== 'und' && (res.isReliable || !usableHint)) return langKey(top.language) || usableHint || 'en';
  } catch { /* fall through to the hint */ }
  return usableHint || 'en';
}

/** The voice to use for a language: the user's choice, else a default, else any voice for that language. */
export function pickVoice(key, remembered, voices) {
  const known = (id) => !voices?.length || voices.some((v) => v.id === id);
  const base = key.split('-')[0];
  for (const id of [remembered?.[key], remembered?.[base], DEFAULT_VOICES[key], DEFAULT_VOICES[base]]) {
    if (id && known(id)) return id;
  }
  const match = voices?.find((v) => v.locale.toLowerCase().startsWith(`${base}-`));
  return match?.id ?? FALLBACK_VOICE;
}
