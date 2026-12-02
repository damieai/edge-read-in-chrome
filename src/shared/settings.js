// User settings, stored locally. `voices` remembers the chosen voice per language.
export const DEFAULT_SETTINGS = { rate: 1, voices: {}, autoScroll: true, readCode: false, barPos: null };

export async function loadSettings() {
  try {
    const stored = (await chrome.storage.local.get('settings')).settings ?? {};
    return { ...DEFAULT_SETTINGS, ...stored, voices: { ...stored.voices } };
  } catch {
    return { ...DEFAULT_SETTINGS, voices: {} };
  }
}

export async function saveSettings(patch) {
  const next = { ...(await loadSettings()), ...patch };
  try { await chrome.storage.local.set({ settings: next }); } catch { /* extension reloaded */ }
  return next;
}
