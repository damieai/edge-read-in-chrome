// User settings, stored locally. `voices` remembers the chosen voice per language.
export const HIGHLIGHT_COLORS = ['yellow', 'green', 'blue', 'pink'];
export const HIGHLIGHT_MODES = ['both', 'sentence', 'word', 'off'];
export const MAX_RECENT_VOICES = 5;

export const DEFAULT_SETTINGS = {
  rate: 1,
  volume: 1,
  voices: {},
  recentVoices: [], // most recently chosen first
  autoScroll: true,
  readCode: false,
  autoLang: true, // paragraphs in another language are read by a voice for that language
  cleanText: true, // links are shortened to their site name, emoji and rows of symbols are skipped
  hlColor: 'yellow',
  hlMode: 'both',
  rememberPosition: true, // where reading stopped on a page is kept for the next visit (see positions.js)
  barPos: null,
};

export async function loadSettings() {
  try {
    const stored = (await chrome.storage.local.get('settings')).settings ?? {};
    return { ...DEFAULT_SETTINGS, ...stored, voices: { ...stored.voices }, recentVoices: [...(stored.recentVoices ?? [])] };
  } catch {
    return { ...DEFAULT_SETTINGS, voices: {}, recentVoices: [] };
  }
}

export async function saveSettings(patch) {
  const next = { ...(await loadSettings()), ...patch };
  try { await chrome.storage.local.set({ settings: next }); } catch { /* extension reloaded */ }
  return next;
}
