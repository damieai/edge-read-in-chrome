// The parts of the toolbar that are plain functions (the rest needs a page: see test/e2e).
import assert from 'node:assert/strict';
import test from 'node:test';
import { barInsets, errorText, expectedInsets, formatLeft, voiceName } from '../../src/content/bar/bar.js';

test('time left is shown in round figures', () => {
  assert.equal(formatLeft(20), '剩 <1 分钟');
  assert.equal(formatLeft(95), '剩 2 分钟');
  assert.equal(formatLeft(59 * 60), '剩 59 分钟');
  assert.equal(formatLeft(60 * 60), '剩 1 小时');
  assert.equal(formatLeft(65 * 60), '剩 1 小时 5 分');
});

test('errors are explained in Chinese, with what to do next', () => {
  assert.match(errorText('handshake', 'could not connect to the speech service', true), /检查网络.*README/);
  assert.match(errorText('no-audio', 'x', true), /限流/);
  assert.match(errorText('handshake', 'x', false), /网络已断开/); // being offline explains everything else
  assert.equal(errorText('unknown', 'something odd', true), 'something odd');
  assert.equal(errorText(undefined, '', true), '无法连接语音服务。');
});

test('the text is kept clear of the toolbar wherever it has been dragged', () => {
  assert.deepEqual(barInsets(12, 58, 800), { top: 72, bottom: 0 });
  assert.deepEqual(barInsets(740, 786, 800), { top: 24, bottom: 74 });
  assert.equal(barInsets(380, 426, 800).bottom, 280); // in the middle of the window: only up to a point
  assert.deepEqual(expectedInsets(null, 800), { top: 72, bottom: 0 }); // where it appears by default
  assert.deepEqual(expectedInsets({ cx: 0.5, top: 5000 }, 800), { top: 24, bottom: 68 }); // remembered position is clamped to the window
});

test('voices are shown by their short name', () => {
  assert.equal(voiceName('zh-CN-XiaoxiaoNeural'), '晓晓');
  assert.equal(voiceName('en-US-AvaMultilingualNeural'), 'Ava');
});
