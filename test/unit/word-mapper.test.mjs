// Word boundary texts below were captured from the real service for these exact sentences.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createWordMapper } from '../../src/offscreen/tts/word-mapper.js';

const mapAll = (text, words) => { const map = createWordMapper(text); return words.map((w) => map(w)); };
const slices = (text, spans) => spans.map((s) => (s ? text.slice(s[0], s[1]) : null));

test('Chinese: words are found in order and punctuation is stepped over', () => {
  const text = '微软的大声朗读功能可以把网页内容读出来，并且逐词高亮。';
  const words = ['微软', '的', '大声朗', '读', '功能', '可以', '把', '网页', '内容', '读', '出来', '并且', '逐词', '高亮'];
  const spans = mapAll(text, words);
  assert.deepEqual(slices(text, spans), words);
  // the second "读" must be the later one, not the first again
  assert.equal(spans[9][0], text.lastIndexOf('读'));
  for (let i = 1; i < spans.length; i++) assert.ok(spans[i][0] >= spans[i - 1][1]);
});

test('English with spaces and punctuation', () => {
  const text = 'Read aloud highlights each word as it is spoken, which helps you follow along.';
  const words = ['Read', 'aloud', 'highlights', 'each', 'word', 'as', 'it', 'is', 'spoken', 'which', 'helps', 'you', 'follow', 'along'];
  assert.deepEqual(slices(text, mapAll(text, words)), words);
});

test('mixed text with symbols, brackets and numbers', () => {
  const text = 'Chrome 扩展（MV3）支持 offscreen 文档，价格是 $3.50，约 25% 的用户在用。';
  const words = ['Chrome', '扩展', 'MV', '3', '支持', 'offscreen', '文档', '价格', '是', '$3.50', '约', '25%', '的', '用户', '在', '用'];
  assert.deepEqual(slices(text, mapAll(text, words)), words);
});

test('a word the service rewrote is skipped without derailing the rest', () => {
  const text = 'It costs 5 dollars today and tomorrow.';
  const map = createWordMapper(text);
  assert.deepEqual(map('It'), [0, 2]);
  assert.equal(map('five'), null); // not in the text
  assert.deepEqual(map('dollars'), [11, 18]);
  assert.deepEqual(map('today'), [19, 24]);
});

test('escaped entities and case differences still match', () => {
  const text = 'R&D at AT&T is BIG';
  const map = createWordMapper(text);
  assert.deepEqual(map('R&amp;D'), [0, 3]);
  assert.deepEqual(map('at'), [4, 6]);
  assert.deepEqual(map('AT&T'), [7, 11]);
  assert.deepEqual(map('big'), [15, 18]);
});

test('a far-away occurrence is not accepted as a match', () => {
  const text = `start ${'x '.repeat(100)}target`;
  const map = createWordMapper(text);
  assert.deepEqual(map('start'), [0, 5]);
  assert.equal(map('target'), null);
});
