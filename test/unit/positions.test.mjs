import assert from 'node:assert/strict';
import test from 'node:test';
import { describePosition, matchPosition, pageKey, prune } from '../../src/shared/positions.js';

test('pages are told apart by address without the fragment', () => {
  assert.equal(pageKey('https://example.com/a/b?id=3#part-2'), 'https://example.com/a/b?id=3');
  assert.equal(pageKey('file:///home/me/notes.html#x'), 'file:///home/me/notes.html');
  assert.equal(pageKey('about:blank'), '');
  assert.equal(pageKey('not a url'), '');
});

test('a saved position is found again in the same text', () => {
  const block = '第一句话在这里。第二句话是上次读到的地方。第三句话。';
  const saved = describePosition(block, 8, 21);
  assert.deepEqual(saved, { block, sentence: '第二句话是上次读到的地方。', offset: 8 });
  assert.deepEqual(matchPosition(block, saved), { offset: 8, exact: true });
  assert.equal(matchPosition('完全不同的另一段文字，和保存的位置没有关系。', saved), null);
});

test('a sentence that moved inside an edited paragraph is still recognised', () => {
  const saved = describePosition('Intro sentence. The sentence we stopped at last time. More.', 16, 53);
  const edited = 'A new intro was added here. Intro sentence. The sentence we stopped at last time. More.';
  assert.deepEqual(matchPosition(edited, saved), { offset: 44, exact: false });
  // too little text to recognise anywhere but in its exact place
  assert.equal(matchPosition('Well, yes. Yes.', { block: 'Yes.', sentence: 'Yes.', offset: 0 }), null);
});

test('old positions are dropped, and the oldest beyond the cap', () => {
  const day = 24 * 3600 * 1000, now = 1000 * day;
  const all = { fresh: { at: now - day }, stale: { at: now - 91 * day }, broken: null };
  assert.deepEqual(Object.keys(prune(all, now)), ['fresh']);
  const many = Object.fromEntries(Array.from({ length: 230 }, (_, i) => [`p${i}`, { at: now - i * 1000 }]));
  const kept = Object.keys(prune(many, now));
  assert.equal(kept.length, 200);
  assert.ok(kept.includes('p0') && !kept.includes('p229'));
});
