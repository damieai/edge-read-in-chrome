import assert from 'node:assert/strict';
import test from 'node:test';
import { blockLanguage, detectByScript, detectLanguage, FALLBACK_VOICE, langKey, pickVoice } from '../../src/shared/lang.js';

test('language tags reduce to the key voices are remembered under', () => {
  assert.equal(langKey('zh-CN'), 'zh');
  assert.equal(langKey('zh-Hans'), 'zh');
  assert.equal(langKey('zh-Hant-TW'), 'zh-TW');
  assert.equal(langKey('zh_HK'), 'zh-HK');
  assert.equal(langKey('en-GB'), 'en');
  assert.equal(langKey(''), '');
});

test('the writing system decides the language where it can', () => {
  assert.equal(detectByScript('微软的大声朗读功能可以把网页内容读出来', ''), 'zh');
  assert.equal(detectByScript('微軟的大聲朗讀功能', 'zh-TW'), 'zh-TW');
  assert.equal(detectByScript('これは日本語のテキストです。漢字も含まれます。', 'en'), 'ja');
  assert.equal(detectByScript('한국어 텍스트입니다', ''), 'ko');
  assert.equal(detectByScript('Это русский текст', 'uk'), 'uk');
  assert.equal(detectByScript('Это русский текст', 'en'), 'ru');
  assert.equal(detectByScript('Plain English text', 'en'), null);
  assert.equal(detectByScript('Chrome 扩展 MV3 支持 offscreen 文档的 API', 'en'), 'zh'); // mostly Chinese despite the hint
  assert.equal(detectByScript('12345 !!!', ''), null);
});

test('Latin text uses the detector, falling back to the page hint', async () => {
  const french = async () => ({ isReliable: true, languages: [{ language: 'fr', percentage: 98 }] });
  const unsure = async () => ({ isReliable: false, languages: [{ language: 'fr', percentage: 40 }] });
  assert.equal(await detectLanguage('Bonjour tout le monde', 'en', french), 'fr');
  assert.equal(await detectLanguage('Bonjour', 'de', unsure), 'de');
  assert.equal(await detectLanguage('Bonjour', '', unsure), 'fr');
  assert.equal(await detectLanguage('Hello', 'zh-CN', null), 'en'); // a Chinese hint can't be right for Latin text
  assert.equal(await detectLanguage('你好，世界', 'en', french), 'zh');
});

test('voice choice: remembered, then default, then any voice of the language', () => {
  const voices = [
    { id: 'zh-CN-XiaoxiaoNeural', locale: 'zh-CN' }, { id: 'zh-CN-YunxiNeural', locale: 'zh-CN' },
    { id: 'en-US-AvaMultilingualNeural', locale: 'en-US' }, { id: 'sv-SE-SofieNeural', locale: 'sv-SE' },
  ];
  assert.equal(pickVoice('zh', { zh: 'zh-CN-YunxiNeural' }, voices), 'zh-CN-YunxiNeural');
  assert.equal(pickVoice('zh', {}, voices), 'zh-CN-XiaoxiaoNeural');
  assert.equal(pickVoice('zh', { zh: 'zh-CN-GoneNeural' }, voices), 'zh-CN-XiaoxiaoNeural'); // remembered voice no longer offered
  assert.equal(pickVoice('zh-TW', {}, voices), 'zh-CN-XiaoxiaoNeural'); // region default unavailable -> base language
  assert.equal(pickVoice('sv', {}, voices), 'sv-SE-SofieNeural');
  assert.equal(pickVoice('xx', {}, voices), FALLBACK_VOICE);
  assert.equal(pickVoice('ja', {}, null), 'ja-JP-NanamiNeural'); // list not loaded yet: trust the default
});

test('a paragraph clearly in another language is read in that language', () => {
  const english = 'This paragraph is written in English to check mixed language text.';
  assert.equal(blockLanguage(english, 'zh', ''), 'en');
  assert.equal(blockLanguage(english, 'zh', 'fr'), 'fr'); // the paragraph says what it is
  assert.equal(blockLanguage('这是一段夹在英文文章里的中文内容，足够长。', 'en', ''), 'zh');
  assert.equal(blockLanguage('これは日本語の段落です。十分な長さがあります。', 'zh', ''), 'ja');
});

test('a paragraph does not switch language without a good reason', () => {
  assert.equal(blockLanguage('Getting Started', 'zh', ''), 'zh'); // too short to be worth a change of voice
  assert.equal(blockLanguage('我们用 Chrome 的 offscreen 文档来播放声音，比较稳定。', 'zh', ''), 'zh'); // mixed, mostly Chinese
  assert.equal(blockLanguage('東京都渋谷区神宮前一丁目十四番三十号', 'ja', ''), 'ja'); // kanji only, still Japanese
  assert.equal(blockLanguage('這是一段繁體中文的文字內容，足夠長了。', 'zh', ''), 'zh'); // same language, other region
  const french = 'Ceci est un paragraphe en français, assez long pour compter.';
  assert.equal(blockLanguage(french, 'en', ''), 'en'); // Latin languages can't be told apart by script
  assert.equal(blockLanguage(french, 'en', 'fr-FR'), 'fr');
});
