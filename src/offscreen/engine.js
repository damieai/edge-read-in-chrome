// The reading engine. It pulls chunks of text from the page that is being read, turns them into
// audio ahead of the playhead, and tells the page where every word sits on the audio timeline.
// It holds no reading position of its own: the page can always start it again from any chunk.
import { MAX_NATIVE_RATE, MAX_RATE, MIN_NATIVE_RATE, MIN_RATE } from '../shared/constants.js';
import { Player } from './player.js';
import { synthesize, TtsError } from './tts/edge-client.js';
import { createWordMapper } from './tts/word-mapper.js';

const MAX_AHEAD_SECONDS = 60; // stop prefetching once this much audio is waiting
const MAX_SEGMENTS_AHEAD = 2; // ...or this many pieces have not started playing
const MAX_CONTINUATIONS = 2; // times a piece cut off by the service is resumed mid-text
const CACHE_ENTRIES = 6;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The part of a speed the service renders itself, in whole percent like the wire format. */
const nativeRate = (rate) => Math.round(clamp(rate, MIN_NATIVE_RATE, MAX_NATIVE_RATE) * 100) / 100;

export class Engine {
  /**
   * @param {HTMLAudioElement} audio
   * @param {(msg: object) => Promise<any>} send delivers a message to the service worker
   */
  constructor(audio, send) {
    this.audio = audio;
    this.send = send;
    this.player = new Player(audio);
    this.s = null;
    this.waiting = true;
    this.cache = new Map();
    this.rateTimer = 0;
    for (const type of ['playing', 'waiting', 'pause', 'ended', 'ratechange', 'seeked', 'canplay', 'stalled']) {
      audio.addEventListener(type, () => this.#onMedia(type));
    }
    setInterval(() => this.#tick(), 1000);
    this.#setupMediaKeys();
  }

  // ---- messages from the page (through the service worker)

  async handle(msg) {
    if (msg.type === 'play') {
      await this.#play(msg);
      return { alive: true };
    }
    const s = this.s;
    if (!s || s.gen !== msg.gen) return { alive: false };
    switch (msg.type) {
      case 'pause':
        s.userPaused = true;
        this.audio.pause();
        break;
      case 'resume':
        s.userPaused = false;
        s.slept = false;
        this.audio.play().catch(() => {});
        break;
      case 'rate':
        this.#setRate(s, msg.rate, msg.final !== false);
        break;
      case 'volume':
        this.audio.volume = clamp(msg.volume ?? 1, 0, 1);
        break;
      case 'sleep':
        s.sleepAt = msg.at || 0;
        s.slept = false;
        break;
      case 'stop':
        this.#stop();
        return { alive: false };
      case 'ping':
        break;
    }
    this.#emitClock(s);
    return { alive: true };
  }

  // ---- session

  async #play(p) {
    this.#stop();
    const s = {
      tabId: p.tabId, frameId: p.frameId, gen: p.gen, voice: p.voice, title: p.title, site: p.site,
      targetRate: clamp(p.rate ?? 1, MIN_RATE, MAX_RATE),
      nextIndex: p.index ?? 0, nextOffset: 0,
      segs: [], segSeq: 0,
      token: 0, // bumped whenever queued work is invalidated
      inflight: null, ctl: null,
      done: false, ended: false, userPaused: false, failure: null,
      sleepAt: p.sleepAt || 0, // wall-clock time at which to pause (the sleep timer)
      slept: false,
    };
    this.s = s;
    this.waiting = true;
    this.audio.volume = clamp(p.volume ?? 1, 0, 1);
    if (!(await this.player.reset()) || this.s !== s) return;
    this.#applyRate(s);
    this.audio.play().catch(() => {});
    this.#updateMediaSession(s);
    this.#emitClock(s);
    this.#loop(s);
  }

  #stop() {
    const s = this.s;
    if (!s) return;
    this.s = null;
    s.ctl?.abort();
    clearTimeout(this.rateTimer);
    this.player.stop();
    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = 'none';
    }
  }

  async #loop(s) {
    while (this.s === s) {
      if (s.done || s.failure || !this.#hasRoom(s)) {
        await sleep(250);
        continue;
      }
      const token = s.token, index = s.nextIndex, offset = s.nextOffset;
      let chunk;
      try { chunk = await this.#toTab(s, { type: 'getChunk', index }); } catch { chunk = { error: 'gone' }; }
      if (this.s !== s) return;
      if (token !== s.token) continue;
      if (!chunk || chunk.error || chunk.stale) {
        // The page is gone or has moved on to a newer session; nothing left to read for this one.
        this.#stop();
        return;
      }
      if (chunk.done) {
        s.done = true;
        this.player.end();
        continue;
      }
      try {
        // A chunk in another language than the rest comes with a voice of its own.
        await this.#speak(s, index, chunk.text, offset, token, 0, chunk.voice || s.voice);
        if (this.s === s && token === s.token) { s.nextIndex = index + 1; s.nextOffset = 0; }
      } catch (err) {
        if (this.s !== s) return;
        if (token !== s.token) continue; // dropped on purpose (speed change)
        if (err?.kind === 'empty') {
          // Nothing pronounceable in this piece (symbols only, or a script the voice can't read).
          s.segs = s.segs.filter((g) => g.base !== null && g.end !== null);
          s.nextIndex = index + 1;
          s.nextOffset = 0;
          continue;
        }
        s.failure = { message: err instanceof TtsError ? err.message : String(err?.message ?? err), kind: err?.kind ?? 'unknown' };
        this.#emitClock(s);
      }
    }
  }

  #hasRoom(s) {
    const t = this.audio.currentTime;
    const unstarted = s.segs.filter((g) => g.base === null || g.base > t).length;
    return this.player.bufferedEnd - t < MAX_AHEAD_SECONDS && unstarted < MAX_SEGMENTS_AHEAD;
  }

  /** Synthesizes chunk text from `charOffset` on and appends it to the timeline as one segment. */
  async #speak(s, index, text, charOffset, token, continuation, voice) {
    const body = text.slice(charOffset);
    if (!body.trim()) return;
    const rate = nativeRate(s.targetRate);
    const seg = { id: ++s.segSeq, index, charOffset, rate, voice, base: null, end: null, words: [], sent: 0, dropped: false };
    s.segs.push(seg);
    const live = () => this.s === s && !seg.dropped;

    // Word timings trickle in one at a time; hand them to the page in small batches.
    let flushTimer = 0;
    const flushNow = () => {
      flushTimer = 0;
      if (seg.base === null || seg.sent >= seg.words.length || !live()) return;
      const words = seg.words.slice(seg.sent);
      seg.sent = seg.words.length;
      this.#toTab(s, { type: 'tl.words', id: seg.id, words }).catch(() => {});
    };
    const flushWords = () => { flushTimer ||= setTimeout(flushNow, 40); };
    this.player.mark().then((base) => {
      if (base === null || !live()) return;
      seg.base = base;
      this.#toTab(s, { type: 'tl.seg', seg: { id: seg.id, index, charOffset, base, rate } }).catch(() => {});
      flushWords();
      this.#applyRate(s);
    });

    const map = createWordMapper(body);
    const onWords = (words) => {
      for (const w of words) {
        const at = map(w.text);
        if (at) seg.words.push([at[0] + charOffset, at[1] + charOffset, w.start, w.end]);
      }
      flushWords();
    };
    const finish = async () => {
      const end = await this.player.mark();
      if (end === null || !live()) return;
      clearTimeout(flushTimer);
      flushNow();
      seg.end = end;
      this.#toTab(s, { type: 'tl.segEnd', id: seg.id, end }).catch(() => {});
    };

    const key = `${voice}|${rate}|${body}`;
    const cached = this.cache.get(key);
    const ctl = new AbortController();
    s.ctl = ctl;
    s.inflight = seg;
    try {
      if (cached) {
        this.cache.delete(key);
        this.cache.set(key, cached); // refresh recency
        for (const bytes of cached.audio) this.player.append(bytes);
        onWords(cached.words);
      } else {
        const audio = [], rawWords = [];
        await synthesize({
          text: body, voice, rate, signal: ctl.signal,
          onAudio: (bytes) => { if (live()) { audio.push(bytes); this.player.append(bytes); } },
          onWords: (words) => { rawWords.push(...words); onWords(words); },
        });
        this.cache.set(key, { audio, words: rawWords });
        if (this.cache.size > CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value);
      }
    } catch (err) {
      if (err?.kind === 'incomplete' && continuation < MAX_CONTINUATIONS && live() && token === s.token) {
        // The service hung up mid-piece. Keep what was received and ask for the rest,
        // starting after the last word we know was spoken.
        await finish();
        const last = seg.words.at(-1);
        return this.#speak(s, index, text, last ? last[1] : charOffset, token, continuation + 1, voice);
      }
      throw err;
    } finally {
      if (s.ctl === ctl) { s.ctl = null; s.inflight = null; }
    }
    await finish();
  }

  // ---- speed

  #currentSeg(s) {
    const t = this.audio.currentTime + 0.02;
    let cur = null;
    for (const g of s.segs) if (g.base !== null && g.base <= t) cur = g;
    return cur ?? s.segs[0] ?? null;
  }

  /** The element's playbackRate makes up the difference between the wanted speed and what a segment was synthesized at. */
  #applyRate(s) {
    const cur = this.#currentSeg(s);
    const wanted = s.targetRate / (cur ? cur.rate : nativeRate(s.targetRate));
    if (Math.abs(this.audio.playbackRate - wanted) > 0.001) this.audio.playbackRate = wanted;
    clearTimeout(this.rateTimer);
    const next = cur && s.segs.find((g) => g.base !== null && g.base > cur.base);
    if (next && next.rate !== cur.rate && !this.audio.paused) {
      const wait = ((next.base - this.audio.currentTime) / this.audio.playbackRate) * 1000;
      this.rateTimer = setTimeout(() => { if (this.s === s) this.#applyRate(s); }, Math.max(0, wait) + 4);
    }
  }

  #setRate(s, rate, final) {
    s.targetRate = clamp(rate, MIN_RATE, MAX_RATE);
    if (final) this.#resynthesizeAhead(s);
    this.#applyRate(s);
  }

  /**
   * After a speed change the piece being played keeps going (compensated by playbackRate), but
   * anything prefetched at the old speed is thrown away and requested again at the new one.
   */
  #resynthesizeAhead(s) {
    const cur = this.#currentSeg(s);
    if (!cur) return;
    const rate = nativeRate(s.targetRate);
    const later = s.segs.filter((g) => g.id > cur.id);
    if (!later.some((g) => g.rate !== rate)) return;
    const first = later[0];
    for (const g of later) g.dropped = true;
    s.segs = s.segs.filter((g) => g.id <= cur.id);
    s.token++;
    if (s.inflight && s.inflight !== cur) s.ctl?.abort();
    s.nextIndex = first.index;
    s.nextOffset = first.charOffset;
    s.done = false;
    if (cur.end !== null) this.player.truncate(cur.end);
    this.#toTab(s, { type: 'tl.trunc', after: cur.id }).catch(() => {});
  }

  // ---- state reporting

  #state(s) {
    if (s.ended) return 'ended';
    if (s.userPaused) return 'paused';
    const starving = this.waiting || this.audio.readyState < 3;
    if (starving && s.failure) return 'error';
    return starving || this.audio.paused ? 'buffering' : 'playing';
  }

  #emitClock(s) {
    const state = this.#state(s);
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = state === 'playing' || state === 'buffering' ? 'playing' : 'paused';
    this.#toTab(s, {
      type: 'clock', state,
      pos: this.audio.currentTime, rate: this.audio.playbackRate, wall: Date.now(),
      targetRate: s.targetRate, slept: s.slept || undefined,
      error: state === 'error' ? s.failure.message : undefined, errorKind: state === 'error' ? s.failure.kind : undefined,
    }).catch(() => {});
  }

  #onMedia(type) {
    const s = this.s;
    if (!s) return;
    if (type === 'waiting') this.waiting = true;
    else if (type === 'playing' || type === 'canplay') this.waiting = false;
    else if (type === 'ended') s.ended = true;
    if (type === 'playing' || type === 'seeked') this.#applyRate(s);
    this.#emitClock(s);
  }

  #tick() {
    const s = this.s;
    if (!s) return;
    if (s.sleepAt && Date.now() >= s.sleepAt) {
      // The sleep timer ran out. It lives here because this document keeps exact time while it
      // plays, unlike a page in a background tab.
      s.sleepAt = 0;
      s.slept = true;
      s.userPaused = true;
      this.audio.pause();
    }
    this.player.evictOld();
    if (s.segs.length > 40) s.segs = s.segs.filter((g) => g.end === null || g.end > this.audio.currentTime - 30);
    this.#applyRate(s);
    this.#emitClock(s);
  }

  #toTab(s, msg) {
    return this.send({ to: 'tab', tabId: s.tabId, frameId: s.frameId, msg: { ...msg, gen: s.gen } });
  }

  // ---- hardware media keys / browser media controls

  #setupMediaKeys() {
    if (!('mediaSession' in navigator)) return;
    for (const action of ['play', 'pause', 'previoustrack', 'nexttrack', 'seekbackward', 'seekforward', 'stop']) {
      try {
        navigator.mediaSession.setActionHandler(action, () => {
          if (this.s) this.#toTab(this.s, { type: 'media', action }).catch(() => {});
        });
      } catch { /* action not supported by this browser version */ }
    }
  }

  #updateMediaSession(s) {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({ title: s.title || '大声朗读', artist: s.site || '', album: '大声朗读' });
  }
}
