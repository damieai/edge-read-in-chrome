// WebSocket client for the Edge read-aloud service: one request synthesizes one piece of text
// and streams back MP3 audio plus word timing metadata.
import { OUTPUT_FORMAT, SEC_MS_GEC_VERSION, TRUSTED_CLIENT_TOKEN, VOICES_URL, WSS_URL } from '../../shared/constants.js';
import { generateSecMsGecV2 } from './gec.js';

const TICKS_PER_SECOND = 1e7;
const IDLE_TIMEOUT_MS = 12000;

// Difference between the server's clock and ours, in seconds. The token is time based, so a
// wrong local clock makes every handshake fail until this is corrected.
let clockSkew = 0;

export class TtsError extends Error {
  /**
   * handshake: the connection was refused; no-audio: it dropped before any audio; incomplete: it
   * dropped mid-audio; empty: the request finished normally but there was nothing to say.
   * @param {'handshake'|'no-audio'|'incomplete'|'empty'|'timeout'|'aborted'} kind
   */
  constructor(kind, message) {
    super(message);
    this.name = 'TtsError';
    this.kind = kind;
  }
}

const uuid = () => crypto.randomUUID().replaceAll('-', '');

export function escapeXml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function rateToProsody(rate) {
  const pct = Math.round((rate - 1) * 100);
  return `${pct < 0 ? '-' : '+'}${Math.abs(pct)}%`;
}

export function buildMessages({ text, voice, rate }) {
  const ts = new Date().toString();
  const config = `X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
    JSON.stringify({ context: { synthesis: { audio: { metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'true' }, outputFormat: OUTPUT_FORMAT } } } });
  // The stray "Z" after the timestamp is what Edge itself sends.
  const ssml = `X-RequestId:${uuid()}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}Z\r\nPath:ssml\r\n\r\n` +
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>` +
    `<voice name='${voice}'><prosody pitch='+0Hz' rate='${rateToProsody(rate)}' volume='+0%'>${escapeXml(text)}</prosody></voice></speak>`;
  return [config, ssml];
}

/** Text frame: "Header:value\r\n...\r\n\r\nbody". */
export function parseTextFrame(data) {
  const split = data.indexOf('\r\n\r\n');
  const head = split === -1 ? data : data.slice(0, split);
  const headers = {};
  for (const line of head.split('\r\n')) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i)] = line.slice(i + 1);
  }
  return { headers, body: split === -1 ? '' : data.slice(split + 4) };
}

/** Binary frame: 2-byte big-endian header length, headers, then audio bytes. */
export function parseBinaryFrame(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 2) return { path: null, audio: new Uint8Array(0) };
  const headerLength = (bytes[0] << 8) | bytes[1];
  if (headerLength + 2 > bytes.length) return { path: null, audio: new Uint8Array(0) };
  const head = new TextDecoder().decode(bytes.subarray(2, 2 + headerLength));
  const path = /(?:^|\r\n)Path:([^\r\n]*)/.exec(head)?.[1] ?? null;
  return { path, audio: bytes.subarray(2 + headerLength) };
}

/** Extracts word timings (seconds) from an audio.metadata body. */
export function parseMetadata(body) {
  const out = [];
  let json;
  try { json = JSON.parse(body); } catch { return out; }
  for (const m of json.Metadata ?? []) {
    if (m.Type !== 'WordBoundary' || !m.Data) continue;
    out.push({ text: m.Data.text?.Text ?? '', start: m.Data.Offset / TICKS_PER_SECOND, end: (m.Data.Offset + m.Data.Duration) / TICKS_PER_SECOND });
  }
  return out;
}

function connectUrl() {
  return `${WSS_URL}?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}&ConnectionId=${uuid()}` +
    `&Sec-MS-GEC=${generateSecMsGecV2(Date.now() / 1000 + clockSkew)}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;
}

/**
 * One synthesis request. Resolves when the service signals the end of the turn.
 * `wsOptions` is only used outside the browser (Node lets a client set headers).
 */
export function synthesizeOnce({ text, voice, rate = 1, signal, onAudio, onWords, wsOptions }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new TtsError('aborted', 'aborted'));
    let opened = false, gotAudio = false, settled = false, idle;
    const ws = new WebSocket(connectUrl(), wsOptions);
    ws.binaryType = 'arraybuffer';
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(idle);
      signal?.removeEventListener('abort', onAbort);
      try { ws.close(); } catch { /* already closed */ }
      if (err) reject(err); else resolve();
    };
    const onAbort = () => finish(new TtsError('aborted', 'aborted'));
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(() => finish(new TtsError(gotAudio ? 'incomplete' : opened ? 'no-audio' : 'timeout', 'the speech service stopped responding')), IDLE_TIMEOUT_MS);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    arm();
    ws.addEventListener('open', () => {
      opened = true;
      arm();
      for (const m of buildMessages({ text, voice, rate })) ws.send(m);
    });
    ws.addEventListener('message', (ev) => {
      arm();
      if (typeof ev.data === 'string') {
        const { headers, body } = parseTextFrame(ev.data);
        if (headers.Path === 'audio.metadata') {
          const words = parseMetadata(body);
          if (words.length) onWords?.(words);
        } else if (headers.Path === 'turn.end') {
          finish(gotAudio ? null : new TtsError('empty', 'the speech service returned no audio for this text'));
        }
      } else {
        const { path, audio } = parseBinaryFrame(ev.data);
        if (path === 'audio' && audio.length) {
          gotAudio = true;
          onAudio?.(audio);
        }
      }
    });
    ws.addEventListener('close', (ev) => {
      if (!opened) finish(new TtsError('handshake', 'could not connect to the speech service'));
      else finish(new TtsError(gotAudio ? 'incomplete' : 'no-audio', `the speech service closed the connection (${ev.code}${ev.reason ? ` ${ev.reason}` : ''})`));
    });
    ws.addEventListener('error', () => { /* a close event always follows */ });
  });
}

/** Measures the server clock from an HTTP Date header so the next token is computed correctly. */
export async function syncClock(fetchOptions) {
  try {
    const res = await fetch(`${VOICES_URL}?trustedclienttoken=${TRUSTED_CLIENT_TOKEN}`, { method: 'GET', cache: 'no-store', ...fetchOptions });
    const date = Date.parse(res.headers.get('date') ?? '');
    res.body?.cancel().catch(() => {});
    if (!Number.isNaN(date)) clockSkew = (date - Date.now()) / 1000;
  } catch { /* offline: the retry will fail on its own */ }
  return clockSkew;
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(new TtsError('aborted', 'aborted')); }, { once: true });
});

/**
 * Synthesis with retries. Failures before any audio arrived are retried (after re-syncing the
 * clock if the handshake itself failed). Once audio has been handed out the request can not be
 * transparently repeated, so an 'incomplete' error is passed up for the caller to continue from
 * the last word it received.
 */
export async function synthesize(opts, { retries = 2, baseDelay = 1000 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await synthesizeOnce(opts);
    } catch (err) {
      if (!(err instanceof TtsError) || ['aborted', 'incomplete', 'empty'].includes(err.kind) || attempt >= retries) throw err;
      if (err.kind === 'handshake' || err.kind === 'timeout') await syncClock(opts.fetchOptions);
      await sleep(baseDelay * 2 ** attempt, opts.signal);
    }
  }
}
