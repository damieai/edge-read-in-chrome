// Where reading stopped on each page, so it can be picked up there next time. A position is a
// few characters of the text that was being read (the DOM itself is gone by then); it never
// leaves this browser profile.
const KEY = 'positions';
const MAX_PAGES = 200;
const MAX_AGE = 90 * 24 * 3600 * 1000;
const SNIPPET = 48;

/** Pages are told apart by their address without the fragment. '' for pages that are not remembered. */
export function pageKey(href) {
  try {
    const u = new URL(href);
    if (!['http:', 'https:', 'file:'].includes(u.protocol)) return '';
    return `${u.protocol}//${u.host}${u.pathname}${u.search}`;
  } catch {
    return '';
  }
}

/** Drops positions that are too old, and the oldest ones beyond the cap. */
export function prune(all, now = Date.now()) {
  return Object.fromEntries(Object.entries(all)
    .filter(([, p]) => p && now - p.at < MAX_AGE)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_PAGES));
}

/**
 * Describes the sentence at [offset, end) of a block's text.
 * @returns {{ block: string, sentence: string, offset: number }}
 */
export function describePosition(blockText, offset, end = blockText.length) {
  return { block: blockText.slice(0, SNIPPET), sentence: blockText.slice(offset, Math.min(end, offset + SNIPPET)), offset };
}

/**
 * Whether a block is the one a saved position describes.
 * @returns {{ offset: number, exact: boolean } | null} `exact` when the whole block still reads the same
 */
export function matchPosition(blockText, saved) {
  if (!saved?.sentence) return null;
  if (blockText.startsWith(saved.block) && blockText.startsWith(saved.sentence, saved.offset)) return { offset: saved.offset, exact: true };
  // The page may have changed around the sentence; a long enough sentence is still recognisable.
  if (saved.sentence.length < 8) return null;
  const at = blockText.indexOf(saved.sentence);
  return at === -1 ? null : { offset: at, exact: false };
}

const readAll = async () => (await chrome.storage.local.get(KEY))[KEY] ?? {};

export async function loadPosition(href) {
  const key = pageKey(href);
  if (!key) return null;
  try { return (await readAll())[key] ?? null; } catch { return null; }
}

export async function savePosition(href, position) {
  const key = pageKey(href);
  if (!key) return;
  try {
    const all = await readAll();
    all[key] = { ...position, at: Date.now() };
    await chrome.storage.local.set({ [KEY]: prune(all) });
  } catch { /* extension reloaded */ }
}

export async function clearPosition(href) {
  const key = pageKey(href);
  if (!key) return;
  try {
    const all = await readAll();
    if (!(key in all)) return;
    delete all[key];
    await chrome.storage.local.set({ [KEY]: all });
  } catch { /* extension reloaded */ }
}

/** How many pages have a remembered position. */
export async function countPositions() {
  try { return Object.keys(prune(await readAll())).length; } catch { return 0; }
}

export async function clearAllPositions() {
  try { await chrome.storage.local.remove(KEY); } catch { /* extension reloaded */ }
}
