// The service reports each spoken word as text plus timing, but not where the word sits in the
// request. Words come back in order with punctuation skipped, so each one is located by
// searching forward from the end of the previous match.

// How far past the cursor a word may be found. Large enough to step over runs of punctuation,
// small enough that a word the service rewrote can't match a later occurrence far away.
const WINDOW = 80;

const unescapeXml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

export function createWordMapper(text) {
  let cursor = 0;
  const lower = text.toLowerCase();
  const foldable = lower.length === text.length;

  const find = (haystack, needle) => {
    if (!needle) return -1;
    const i = haystack.indexOf(needle, cursor);
    return i !== -1 && i - cursor <= WINDOW ? i : -1;
  };

  /** @returns {[number, number] | null} start/end offsets in `text`, or null when the word can't be placed */
  return function map(word) {
    const trimmed = (word ?? '').trim();
    if (!trimmed) return null;
    const candidates = [trimmed];
    const plain = unescapeXml(trimmed);
    if (plain !== trimmed) candidates.push(plain);
    for (const w of candidates) {
      let i = find(text, w);
      if (i === -1 && foldable) i = find(lower, w.toLowerCase());
      if (i !== -1) {
        cursor = i + w.length;
        return [i, cursor];
      }
    }
    return null;
  };
}
