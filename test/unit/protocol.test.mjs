import assert from 'node:assert/strict';
import test from 'node:test';
import { edgeUserAgent } from '../../src/shared/constants.js';
import { buildMessages, escapeXml, parseBinaryFrame, parseMetadata, parseTextFrame, rateToProsody } from '../../src/offscreen/tts/edge-client.js';

test('rate is sent as a signed whole percentage', () => {
  assert.equal(rateToProsody(1), '+0%');
  assert.equal(rateToProsody(1.5), '+50%');
  assert.equal(rateToProsody(2), '+100%');
  assert.equal(rateToProsody(0.5), '-50%');
  assert.equal(rateToProsody(1.1), '+10%');
});

test('text is escaped for the SSML body', () => {
  assert.equal(escapeXml('a < b && c > d'), 'a &lt; b &amp;&amp; c &gt; d');
  const [config, ssml] = buildMessages({ text: 'R&D <b>', voice: 'zh-CN-XiaoxiaoNeural', rate: 1.2 });
  assert.match(config, /Path:speech\.config\r\n\r\n\{/);
  assert.match(config, /"wordBoundaryEnabled":"true"/);
  assert.match(ssml, /Path:ssml\r\n\r\n<speak /);
  assert.match(ssml, /<voice name='zh-CN-XiaoxiaoNeural'><prosody pitch='\+0Hz' rate='\+20%' volume='\+0%'>R&amp;D &lt;b&gt;<\/prosody>/);
});

test('text frames split into headers and body', () => {
  const { headers, body } = parseTextFrame('X-RequestId:abc\r\nContent-Type:application/json; charset=utf-8\r\nPath:audio.metadata\r\n\r\n{"a":1}');
  assert.equal(headers.Path, 'audio.metadata');
  assert.equal(headers['Content-Type'], 'application/json; charset=utf-8');
  assert.equal(body, '{"a":1}');
  assert.equal(parseTextFrame('Path:turn.end').headers.Path, 'turn.end');
});

test('binary frames carry a length-prefixed header before the audio', () => {
  const head = new TextEncoder().encode('X-RequestId:abc\r\nContent-Type:audio/mpeg\r\nPath:audio\r\n');
  const frame = new Uint8Array(2 + head.length + 3);
  frame[0] = head.length >> 8; frame[1] = head.length & 0xff;
  frame.set(head, 2);
  frame.set([1, 2, 3], 2 + head.length);
  const { path, audio } = parseBinaryFrame(frame.buffer);
  assert.equal(path, 'audio');
  assert.deepEqual([...audio], [1, 2, 3]);
  assert.equal(parseBinaryFrame(new Uint8Array([0]).buffer).path, null);
  assert.equal(parseBinaryFrame(new Uint8Array([0xff, 0xff, 1]).buffer).audio.length, 0);
});

test('word timings are converted from 100 ns ticks to seconds', () => {
  const body = JSON.stringify({ Metadata: [
    { Type: 'WordBoundary', Data: { Offset: 1000000, Duration: 4125000, text: { Text: '微软', Length: 2, BoundaryType: 'WordBoundary' } } },
    { Type: 'SentenceBoundary', Data: { Offset: 1000000, Duration: 9000000, text: { Text: 'ignored' } } },
  ] });
  assert.deepEqual(parseMetadata(body), [{ text: '微软', start: 0.1, end: 0.5125 }]);
  assert.deepEqual(parseMetadata('not json'), []);
});

test('the User-Agent is rewritten to look like Edge of the same Chromium version', () => {
  const chrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
  assert.equal(edgeUserAgent(chrome), `${chrome} Edg/158.0.0.0`);
  assert.equal(edgeUserAgent(`${chrome} Edg/120.0.0.0`), `${chrome} Edg/158.0.0.0`);
});
