// Checks the speech service from the command line, independent of the browser:
//   npm run probe
// When reading aloud stops working, this tells apart "the service changed" from "the extension broke".
import { edgeUserAgent, EDGE_FULL_VERSION, SEC_MS_GEC_VERSION, TRUSTED_CLIENT_TOKEN, VOICES_URL } from '../src/shared/constants.js';
import { synthesizeOnce } from '../src/offscreen/tts/edge-client.js';

const chromeMajor = EDGE_FULL_VERSION.split('.')[0];
const userAgent = edgeUserAgent(`Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor}.0.0.0 Safari/537.36`);
// Node's WebSocket accepts request headers; in the extension a declarativeNetRequest rule sets this one.
const wsOptions = { headers: { 'User-Agent': userAgent } };

let failed = false;
const step = async (name, fn) => {
  const t0 = performance.now();
  try {
    console.log(`✔ ${name}: ${await fn()} (${Math.round(performance.now() - t0)} ms)`);
  } catch (err) {
    failed = true;
    console.log(`✖ ${name}: ${err.kind ? `[${err.kind}] ` : ''}${err.message}`);
  }
};

console.log(`token version ${SEC_MS_GEC_VERSION}\n`);

await step('voice list', async () => {
  const res = await fetch(`${VOICES_URL}?trustedclienttoken=${TRUSTED_CLIENT_TOKEN}`, { headers: { 'User-Agent': userAgent } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const skew = (Date.parse(res.headers.get('date')) - Date.now()) / 1000;
  const voices = await res.json();
  return `${voices.length} voices, ${voices.filter((v) => v.Locale.startsWith('zh-')).length} Chinese; clock differs from the server by ${skew.toFixed(1)} s`;
});

for (const [voice, text] of [['zh-CN-XiaoxiaoNeural', '微软的大声朗读功能可以把网页内容读出来。'], ['en-US-AvaMultilingualNeural', 'Read aloud highlights each word as it is spoken.']]) {
  await step(`synthesis ${voice}`, async () => {
    let bytes = 0, words = 0;
    await synthesizeOnce({ text, voice, rate: 1, wsOptions, onAudio: (b) => { bytes += b.length; }, onWords: (w) => { words += w.length; } });
    return `${bytes} bytes of audio, ${words} word timings`;
  });
}

if (failed) {
  console.log(`
Something failed. What the error kinds mean:
  handshake  The service refused the connection. Most likely the token algorithm or its version
             changed: compare src/offscreen/tts/gec.js and src/shared/constants.js with drm.py and
             constants.py of https://github.com/rany2/edge-tts. A clock that is minutes off also does this.
  no-audio   Connected, then dropped before any audio: usually temporary overload or rate limiting.
             Wait a few minutes or try another network.
  empty      The voice had nothing to say for this text.`);
  process.exit(1);
}
console.log('\nThe service works from this machine. If the extension still fails, the problem is on the extension side.');
