// The list of voices the service offers, cached for a week.
import { TRUSTED_CLIENT_TOKEN, VOICES_URL } from '../shared/constants.js';

const KEY = 'voiceList';
const MAX_AGE = 7 * 24 * 3600 * 1000;

export async function getVoices() {
  const cached = (await chrome.storage.local.get(KEY))[KEY];
  if (cached && Date.now() - cached.at < MAX_AGE && cached.list?.length) return cached.list;
  try {
    const res = await fetch(`${VOICES_URL}?trustedclienttoken=${TRUSTED_CLIENT_TOKEN}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list = (await res.json()).map((v) => ({ id: v.ShortName, locale: v.Locale, gender: v.Gender }));
    await chrome.storage.local.set({ [KEY]: { at: Date.now(), list } });
    return list;
  } catch (err) {
    console.warn('[read-aloud] could not load the voice list', err);
    return cached?.list ?? [];
  }
}
