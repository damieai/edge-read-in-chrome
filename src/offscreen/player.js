// Streams MP3 into one <audio> element through Media Source Extensions. Every piece of audio is
// appended in "sequence" mode, so pieces line up end to end on a single continuous timeline and
// the element's currentTime is the one clock everything else is measured against.
import { AUDIO_MIME } from '../shared/constants.js';

// Audio already played is dropped once it is this far behind the playhead.
const KEEP_BEHIND = 20;
const EVICT_WHEN_BEHIND = 40;

export class Player {
  /** @param {HTMLAudioElement} audio */
  constructor(audio) {
    this.audio = audio;
    this.audio.preservesPitch = true;
    this.epoch = 0;
    this.ms = null;
    this.sb = null;
    this.queue = [];
    this.url = null;
  }

  /** Throws away everything buffered and starts an empty timeline at 0. */
  async reset() {
    const epoch = ++this.epoch;
    for (const op of this.queue) op.resolve?.(null);
    this.queue = [];
    this.sb = null;
    this.audio.pause();
    if (this.url) URL.revokeObjectURL(this.url);
    const ms = new MediaSource();
    this.ms = ms;
    this.url = URL.createObjectURL(ms);
    this.audio.src = this.url;
    await new Promise((resolve) => ms.addEventListener('sourceopen', resolve, { once: true }));
    if (epoch !== this.epoch) return false;
    const sb = ms.addSourceBuffer(AUDIO_MIME);
    sb.mode = 'sequence';
    sb.addEventListener('updateend', () => this.#pump());
    this.sb = sb;
    return true;
  }

  get bufferedEnd() {
    const b = this.sb?.buffered;
    return b && b.length ? b.end(b.length - 1) : 0;
  }

  /** Whether the audio at `pos` is in the buffer, with a little after it to start playing from. */
  has(pos) {
    const b = this.sb?.buffered;
    for (let i = 0; i < (b?.length ?? 0); i++) {
      if (b.start(i) <= pos + 0.01 && pos < b.end(i) - 0.05) return true;
    }
    return false;
  }

  append(bytes) {
    this.queue.push({ kind: 'data', bytes });
    this.#pump();
  }

  /** Resolves with the timeline position reached once everything queued before it is appended. */
  mark() {
    return new Promise((resolve) => {
      this.queue.push({ kind: 'mark', resolve });
      this.#pump();
    });
  }

  /** Drops everything from `from` onward; later appends continue at `from`. */
  truncate(from) {
    // Queued audio that has not been appended yet belongs to the part being dropped.
    this.queue = this.queue.filter((op) => {
      if (op.kind === 'data') return false;
      if (op.kind === 'mark') { op.resolve(null); return false; }
      return op.kind !== 'end';
    });
    this.queue.push({ kind: 'truncate', from });
    this.#pump();
  }

  /** No more audio will follow: lets the element fire `ended` when it reaches the end. */
  end() {
    this.queue.push({ kind: 'end' });
    this.#pump();
  }

  #pump() {
    const { sb, ms } = this;
    while (sb && sb === this.sb && !sb.updating && this.queue.length && ms.readyState !== 'closed') {
      const op = this.queue[0];
      try {
        if (op.kind === 'data') {
          sb.appendBuffer(op.bytes);
        } else if (op.kind === 'mark') {
          op.resolve(this.bufferedEnd);
        } else if (op.kind === 'truncate') {
          // abort() resets the parser (a dropped piece may have ended mid-frame); it is only
          // allowed while the source is open, and remove()/timestampOffset reopen an ended one.
          if (ms.readyState === 'open') sb.abort();
          if (this.bufferedEnd > op.from && !op.removed) {
            op.removed = true;
            sb.remove(op.from, Infinity);
            return; // wait for updateend, then come back to set the offset
          }
          sb.timestampOffset = op.from;
        } else if (op.kind === 'evict') {
          if (!op.removed && sb.buffered.length && sb.buffered.start(0) < op.to) {
            op.removed = true;
            sb.remove(0, op.to);
            return;
          }
        } else if (op.kind === 'end') {
          if (ms.readyState === 'open') ms.endOfStream();
        }
      } catch (err) {
        if (op.kind === 'data' && err?.name === 'QuotaExceededError' && !op.retried) {
          // Buffer full: make room behind the playhead and try this piece again.
          op.retried = true;
          this.queue.unshift({ kind: 'evict', to: Math.max(0, this.audio.currentTime - 5) });
          continue;
        }
        console.warn('[read-aloud] media source operation failed', op.kind, err);
        op.resolve?.(null);
      }
      this.queue.shift();
      if (op.kind === 'data') return; // appendBuffer is asynchronous
    }
  }

  /** Called periodically: frees audio that was played long ago. */
  evictOld() {
    const b = this.sb?.buffered;
    if (!b || !b.length) return;
    const t = this.audio.currentTime;
    if (t - b.start(0) > EVICT_WHEN_BEHIND && !this.queue.some((op) => op.kind === 'evict')) {
      this.queue.push({ kind: 'evict', to: t - KEEP_BEHIND });
      this.#pump();
    }
  }

  stop() {
    this.epoch++;
    for (const op of this.queue) op.resolve?.(null);
    this.queue = [];
    this.sb = null;
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
    this.ms = null;
  }
}
