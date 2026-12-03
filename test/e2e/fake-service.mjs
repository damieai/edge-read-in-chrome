// A local stand-in for Microsoft's read-aloud service, so the end-to-end tests do not depend on
// the real one being reachable and quick. It speaks the same protocol (voice list over HTTP,
// synthesis over a WebSocket) and "speaks" at a realistic pace; what it returns is silence
// (valid MP3 frames with nothing in them), timed word by word like the real audio.
//
// Tests can make it misbehave: see `down`, `faults` and `latency` on the object start() returns.
import http from 'node:http';
import { WebSocketServer } from 'ws';

const PATH = '/consumer/speech/synthesize/readaloud';
const TICKS_PER_SECOND = 1e7;
// One MPEG-2 Layer III frame, 24 kHz mono at 48 kbit/s (the format the extension asks for):
// a header and nothing else, which decodes to 24 ms of silence.
const FRAME_SECONDS = 576 / 24000;
const FRAME = Buffer.alloc(144);
FRAME.set([0xff, 0xf3, 0x64, 0xc0]);
const SLICE_SECONDS = 0.5; // audio goes out in pieces this long, far faster than it plays

const VOICES = Object.entries({
  'zh-CN': 'Xiaoxiao:F Xiaoyi:F Yunjian:M Yunxi:M Yunxia:M Yunyang:M liaoning-Xiaobei:F shaanxi-Xiaoni:F',
  'zh-HK': 'HiuGaai:F HiuMaan:F WanLung:M',
  'zh-TW': 'HsiaoChen:F YunJhe:M HsiaoYu:F',
  'en-US': 'AvaMultilingual:F AndrewMultilingual:M EmmaMultilingual:F BrianMultilingual:M Aria:F Guy:M Jenny:F Christopher:M Eric:M Michelle:F Roger:M Steffan:M Ana:F',
  'en-GB': 'Sonia:F Ryan:M Libby:F Maisie:F Thomas:M',
  'en-AU': 'Natasha:F William:M',
  'en-IN': 'Neerja:F Prabhat:M',
  'en-CA': 'Clara:F Liam:M',
  'ja-JP': 'Nanami:F Keita:M',
  'ko-KR': 'SunHi:F InJoon:M HyunsuMultilingual:M',
  'fr-FR': 'Denise:F Henri:M Eloise:F VivienneMultilingual:F RemyMultilingual:M',
  'de-DE': 'Katja:F Conrad:M Amala:F Killian:M SeraphinaMultilingual:F FlorianMultilingual:M',
  'es-ES': 'Elvira:F Alvaro:M',
  'es-MX': 'Dalia:F Jorge:M',
  'it-IT': 'Elsa:F Diego:M Isabella:F GiuseppeMultilingual:M',
  'pt-BR': 'Francisca:F Antonio:M ThalitaMultilingual:F',
  'pt-PT': 'Raquel:F Duarte:M',
  'ru-RU': 'Svetlana:F Dmitry:M',
  'ar-SA': 'Zariyah:F Hamed:M',
  'hi-IN': 'Swara:F Madhur:M',
  'th-TH': 'Premwadee:F Niwat:M',
  'vi-VN': 'HoaiMy:F NamMinh:M',
  'nl-NL': 'Colette:F Fenna:F Maarten:M',
  'pl-PL': 'Zofia:F Marek:M',
  'tr-TR': 'Emel:F Ahmet:M',
  'sv-SE': 'Sofie:F Mattias:M',
  'id-ID': 'Gadis:F Ardi:M',
}).flatMap(([locale, names]) => names.split(' ').map((entry) => {
  const [name, gender] = entry.split(':');
  return { ShortName: `${locale}-${name}Neural`, Locale: locale, Gender: gender === 'F' ? 'Female' : 'Male' };
}));

const unescapeXml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const isCjk = (ch) => /[぀-ヿ㐀-鿿가-힯]/.test(ch);

/** Word timings (seconds) for a text read at `rate`, and how long the whole of it takes. */
export function timeWords(text, locale, rate) {
  const words = [];
  let t = 0.1, last = 0;
  for (const { segment, index, isWordLike } of new Intl.Segmenter(locale, { granularity: 'word' }).segment(text)) {
    if (!isWordLike) continue;
    const between = text.slice(last, index);
    if (/[。！？.!?…]/.test(between)) t += 0.45;
    else if (/[，,、;；:：]/.test(between)) t += 0.2;
    else if (between) t += 0.03;
    const length = [...segment].reduce((sum, ch) => sum + (isCjk(ch) ? 0.21 : 0.07), 0);
    const duration = Math.min(0.9, Math.max(0.18, length));
    words.push({ text: segment, start: t / rate, end: (t + duration) / rate });
    t += duration;
    last = index + segment.length;
  }
  return { words, duration: words.length ? (t + 0.3) / rate : 0 };
}

function parseRequest(ssml) {
  const voice = /<voice name='([^']+)'/.exec(ssml)?.[1] ?? '';
  const percent = Number(/rate='([+-]\d+)%'/.exec(ssml)?.[1] ?? 0);
  const text = unescapeXml(/<prosody[^>]*>([\s\S]*)<\/prosody>/.exec(ssml)?.[1] ?? '');
  return { voice, rate: 1 + percent / 100, text };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function startFakeService() {
  const service = {
    origin: '',
    /** Every synthesis request received: { voice, rate, text }. */
    requests: [],
    /** While true nothing can be reached, as when the network is gone. */
    down: false,
    /**
     * What happens to the next requests, one entry each: 'ok' (nothing wrong), 'refuse' (no
     * connection), 'drop' (connected, then closed without audio) or 'cut' (closed halfway
     * through the audio).
     */
    faults: [],
    /** Milliseconds before the first audio of a request, like a slow network. */
    latency: 0,
    reset() { this.down = false; this.faults = []; this.latency = 0; this.requests = []; },
    close: () => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(resolve); }),
  };

  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (service.down) return req.socket.destroy();
    if (!req.url.startsWith(`${PATH}/voices/list`)) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify(VOICES));
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const refused = service.down || !req.url.startsWith(`${PATH}/edge/v1`) || (service.faults[0] === 'refuse' && service.faults.shift());
    if (refused) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => serve(ws));
  });

  function serve(ws) {
    ws.on('error', () => {});
    ws.on('message', async (data, isBinary) => {
      const message = isBinary ? '' : data.toString();
      if (!/\r\nPath:ssml\r\n/.test(message)) return; // speech.config: nothing to do
      const id = /X-RequestId:(\w+)/.exec(message)?.[1] ?? '';
      const request = parseRequest(message);
      service.requests.push(request);
      const fault = ['ok', 'drop', 'cut'].includes(service.faults[0]) ? service.faults.shift() : '';
      const open = () => ws.readyState === ws.OPEN;
      const text = (path, body) => `X-RequestId:${id}\r\nContent-Type:application/json; charset=utf-8\r\nPath:${path}\r\n\r\n${body}`;
      if (service.latency) await sleep(service.latency);
      if (!open()) return;
      if (fault === 'drop') return ws.terminate();
      ws.send(text('turn.start', '{}'));

      const { words, duration } = timeWords(request.text, request.voice.split('-').slice(0, 2).join('-'), request.rate);
      const header = Buffer.from(`X-RequestId:${id}\r\nContent-Type:audio/mpeg\r\nPath:audio\r\n`);
      const prefix = Buffer.alloc(2);
      prefix.writeUInt16BE(header.length);
      const frames = Math.ceil(duration / FRAME_SECONDS), perSlice = Math.round(SLICE_SECONDS / FRAME_SECONDS);
      let sentWords = 0;
      for (let sent = 0; sent < frames; sent += perSlice) {
        if (fault === 'cut' && sent >= frames / 2) return ws.terminate();
        const count = Math.min(perSlice, frames - sent), until = (sent + count) * FRAME_SECONDS;
        for (; sentWords < words.length && words[sentWords].start < until; sentWords++) {
          const w = words[sentWords];
          const Data = { Offset: Math.round(w.start * TICKS_PER_SECOND), Duration: Math.round((w.end - w.start) * TICKS_PER_SECOND), text: { Text: w.text, Length: w.text.length, BoundaryType: 'WordBoundary' } };
          ws.send(text('audio.metadata', JSON.stringify({ Metadata: [{ Type: 'WordBoundary', Data }] })));
        }
        ws.send(Buffer.concat([prefix, header, ...Array.from({ length: count }, () => FRAME)]));
        await sleep(8);
        if (!open()) return;
      }
      ws.send(text('turn.end', '{}'));
    });
  }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  service.origin = `http://127.0.0.1:${server.address().port}`;
  return service;
}
