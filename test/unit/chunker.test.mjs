import assert from 'node:assert/strict';
import test from 'node:test';
import { joiner, normalizeRuns, packSentences, Plan, sentenceRanges, simplifySpeech, units } from '../../src/content/chunker.js';

const texts = (text, ranges) => ranges.map(([s, e]) => text.slice(s, e));

test('whitespace collapses and the map points back at the source', () => {
  const out = normalizeRuns([{ text: '  Hello \n\t world ' }, { text: 'again' }]);
  assert.equal(out.text, 'Hello world again');
  assert.deepEqual([...out.idx.slice(0, 5)], [0, 0, 0, 0, 0]);
  assert.deepEqual([...out.off.slice(0, 5)], [2, 3, 4, 5, 6]);
  assert.equal(out.idx[5], -1); // the single space that replaced " \n\t "
  assert.equal(out.off[6], 11); // "w"
  assert.equal(out.idx[12], 1); // "a" of the second run
  assert.equal(out.off[12], 0);
});

test('adjacent inline pieces are not glued apart or together wrongly', () => {
  assert.equal(normalizeRuns([{ text: 'Hel' }, { text: 'lo' }]).text, 'Hello');
  assert.equal(normalizeRuns([{ text: 'foo' }, { text: ' ' }, { text: 'bar' }]).text, 'foo bar');
  assert.equal(normalizeRuns([{ text: '标签甲' }, { text: '标签乙', sep: 1 }]).text, '标签甲 标签乙');
});

test('invisible and invalid characters are dropped', () => {
  const out = normalizeRuns([{ text: 'a​b­c﻿d\u0001ef' }]);
  assert.equal(out.text, 'abcdef');
  assert.equal(normalizeRuns([{ text: 'x\ud83dy' }]).text, 'xy'); // lone surrogate
  assert.equal(normalizeRuns([{ text: 'ok 😀 fine' }]).text, 'ok 😀 fine'); // real pair kept
  assert.equal(normalizeRuns([{ text: '中文　全角空格' }]).text, '中文 全角空格');
});

test('table cells are separated so a row reads like a list', () => {
  assert.equal(normalizeRuns([{ text: '苹果' }, { text: '三元', sep: 2 }]).text, '苹果，三元');
  assert.equal(normalizeRuns([{ text: 'Apple' }, { text: '3 dollars', sep: 2 }]).text, 'Apple, 3 dollars');
  assert.equal(normalizeRuns([{ text: 'Total:' }, { text: '42', sep: 2 }]).text, 'Total: 42');
});

test('a `base` shifts offsets for text that was clipped to a selection', () => {
  const out = normalizeRuns([{ text: 'world', base: 6 }]);
  assert.deepEqual([...out.off], [6, 7, 8, 9, 10]);
});

test('sentences are found for Chinese and English', () => {
  const zh = '第一句话。第二句话！第三句吗？';
  assert.deepEqual(texts(zh, sentenceRanges(zh, 'zh')), ['第一句话。', '第二句话！', '第三句吗？']);
  const en = 'First sentence here. Second one follows! And a third?';
  assert.deepEqual(texts(en, sentenceRanges(en, 'en')), ['First sentence here.', 'Second one follows!', 'And a third?']);
});

test('sentence search can start mid-text', () => {
  const en = 'First sentence here. Second one follows!';
  assert.deepEqual(texts(en, sentenceRanges(en, 'en', 6)), ['sentence here.', 'Second one follows!']);
});

test('an over-long sentence is cut at clause punctuation', () => {
  const clause = '这是一个很长的分句内容';
  const long = `${Array.from({ length: 30 }, () => clause).join('，')}。`;
  const parts = sentenceRanges(long, 'zh');
  assert.ok(parts.length > 1);
  for (const [s, e] of parts) assert.ok(units(long, s, e) <= 450, 'each part fits one request');
  assert.equal(texts(long, parts).join(''), long); // nothing lost
  assert.ok(texts(long, parts).slice(0, -1).every((t) => t.endsWith('，')));
});

test('sentences are packed into pieces up to the size limit', () => {
  const text = 'One. Two. Three. Four.';
  const sentences = sentenceRanges(text, 'en');
  assert.deepEqual(packSentences(text, sentences, 1000).map((p) => text.slice(p.from, p.to)), [text]);
  const small = packSentences(text, sentences, 10);
  assert.deepEqual(small.map((p) => text.slice(p.from, p.to)), ['One. Two.', 'Three.', 'Four.']);
  assert.equal(small[0].sentences.length, 2);
});

test('blocks are joined with a pause where the text has no ending punctuation', () => {
  assert.equal(joiner('大声朗读功能测试'), '。');
  assert.equal(joiner('Heading'), '. ');
  assert.equal(joiner('已经有句号了。'), ' ');
  assert.equal(joiner('He said "stop."'), ' ');
  assert.equal(joiner('列表：'), ' ');
});

test('CJK counts for more speech time than Latin letters', () => {
  assert.equal(units('abcd'), 4);
  assert.ok(Math.abs(units('中文') - 4.4) < 1e-9);
});

const tidy = (text) => simplifySpeech(normalizeRuns([{ text }]));

test('of a web address only the site name is read', () => {
  assert.equal(tidy('See https://github.com/rany2/edge-tts/blob/master/drm.py, then go on.').text, 'See github.com, then go on.');
  assert.equal(tidy('官网是 www.example.com。').text, '官网是 example.com。');
  assert.equal(tidy('Run it at http://localhost:3000/app first').text, 'Run it at http://localhost:3000/app first'); // no site name to speak of
  // what is kept still points at its own place in the source, so the highlight lands on it
  const out = tidy('See https://github.com/x ok');
  assert.equal(out.text, 'See github.com ok');
  assert.deepEqual([...out.off.slice(4, 14)], [12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
});

test('emoji, rows of symbols and repeated punctuation are tidied away', () => {
  assert.equal(tidy('好的😀👍🏽再见').text, '好的再见');
  assert.equal(tidy('ok 😀 fine').text, 'ok fine');
  assert.equal(tidy('标题=====正文').text, '标题 正文');
  assert.equal(tidy('***** note -----').text, 'note');
  assert.equal(tidy('Really!!!!! 真的？？？ 等等......好。。。。').text, 'Really! 真的？ 等等...好。');
  assert.equal(tidy('a -- b ... c ——').text, 'a -- b ... c ——'); // ordinary dashes and ellipses stay
});

test('text with nothing to tidy is returned as it is', () => {
  const src = normalizeRuns([{ text: 'Nothing special here. 普通的文字。' }]);
  assert.equal(simplifySpeech(src), src);
});

// A stand-in for the page: blocks are plain strings.
function fakeSource(texts) {
  const blocks = texts.map((text, i) => ({ i, nodes: [{ isConnected: true }], bt: { text, nodes: [], idx: new Int32Array(text.length), off: new Int32Array(text.length) } }));
  return { blocks, next: (b) => blocks[b.i + 1] ?? null, text: (b) => b.bt };
}

test('short neighbouring blocks share a request, but never across a change of language', () => {
  const texts = ['第一段中文。', '第二段中文。', 'An English paragraph in between.', '最后一段中文。'];
  const source = fakeSource(texts);
  const chunksOf = (plan) => Array.from({ length: 9 }, (_, i) => plan.chunk(i)).filter(Boolean);

  const one = chunksOf(new Plan(source, { block: source.blocks[0] }, 'zh'));
  assert.deepEqual(one.map((c) => c.text), ['第一段中文。 第二段中文。 An English paragraph in between. 最后一段中文。']);
  assert.equal(one[0].lang, 'zh');

  const langOf = (_block, text) => (/^[\x20-\x7e]+$/.test(text) ? 'en' : 'zh');
  const split = chunksOf(new Plan(source, { block: source.blocks[0] }, 'zh', langOf));
  assert.deepEqual(split.map((c) => [c.lang, c.text]), [['zh', '第一段中文。 第二段中文。'], ['en', 'An English paragraph in between.'], ['zh', '最后一段中文。']]);
});
