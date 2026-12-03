// The interface texts: both languages have to say the same things.
import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { errorText, formatLeft, voiceName } from '../../src/content/bar/bar.js';
import { setLocale, t } from '../../src/shared/i18n.js';
import { MESSAGES } from '../../src/shared/messages.js';
import { unavailableText } from '../../src/shared/unavailable.js';

afterEach(() => setLocale('zh'));

test('every message exists in both languages, with the same values to fill in', () => {
  assert.deepEqual(Object.keys(MESSAGES.en).sort(), Object.keys(MESSAGES.zh).sort());
  const slots = (text) => [...text.matchAll(/\{\d\}/g)].map((m) => m[0]).sort().join();
  for (const key of Object.keys(MESSAGES.zh)) {
    assert.equal(slots(MESSAGES.en[key]), slots(MESSAGES.zh[key]), key);
    assert.ok(MESSAGES.en[key].trim() && MESSAGES.zh[key].trim(), key);
  }
});

test('messages are filled in and follow the interface language', () => {
  assert.equal(t('noticeResume', '第二段'), '上次读到：“第二段”');
  assert.equal(t('durHoursMinutes', 1, 5), '1 小时 5 分');
  setLocale('en');
  assert.equal(t('noticeResume', 'second'), 'Last time you stopped at: “second”');
  assert.equal(formatLeft(95), '2 min left');
  assert.equal(formatLeft(65 * 60), '1 h 5 min left');
  assert.match(errorText('no-audio', 'x', true, true), /temporary limit\. Trying again automatically…$/);
  assert.equal(voiceName('zh-CN-XiaoxiaoNeural'), 'Xiaoxiao'); // the Chinese names are for a Chinese interface
  assert.match(unavailableText('pdf'), /PDF viewer/);
  assert.equal(unavailableText('no such reason'), unavailableText('other'));
});

test('a message that is missing shows its key rather than nothing', () => {
  assert.equal(t('noSuchMessage'), 'noSuchMessage');
});
